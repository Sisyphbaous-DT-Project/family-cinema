import { computed, onBeforeUnmount, reactive, ref, type Ref } from 'vue'
import { api } from '../api/client'
import type { Road, RuleInfo, SourceItem, Subject } from '../api/types'
import { isRuleEnabled } from './settings'
import { loadSiteGuide, rankItems, searchTitles, seasonOf, titleSeason, type SiteGuide } from './useSources'
import { readJSON, writeJSON } from './storage'
import { playerPrefs } from './playerPrefs'
import { toast } from './snackbar'
import { episodeIndex, rankRoads, roadKey, type Quality } from './roads'
import { useManualSearch } from './verification'

export interface SourceState {
  rule: RuleInfo
  guide?: SiteGuide
  status: 'loading' | 'done' | 'error'
  items: SourceItem[]
  error: string
  /** 只搜到季数对不上的（比如要第二季、站上只有第一季） */
  offSeason?: boolean
}

/** 每部番记住看到哪（片源、线路、集、秒） */
interface Watch {
  rule: string
  src: string
  itemName?: string
  road: number
  roadKey?: string
  ep: number
  epName?: string
  pos: number
}

const LAST_RULE_KEY = 'fc.lastRule'
const errMsg = (e: unknown, fb: string) => (e instanceof Error ? e.message : fb)

/**
 * 播放页的核心流程：
 * 搜索各片源 → 选一个源和作品 → 取线路/选集 → 点某集解析播放地址 → 交给播放器。
 */
export function usePlayback(subjectId: number, subject: Ref<Subject | null>) {
  const sources = ref<SourceState[]>([])
  const sel = reactive({ rule: '', item: 0, road: 0, ep: 0 })
  const roads = ref<Road[]>([])
  const roadOptions = ref<ReturnType<typeof rankRoads>>([])
  const measured = ref<Quality>()
  let qualityKey = ''
  let sizeBytes = 0
  const roadsLoading = ref(false)
  const roadsError = ref('')
  const play = reactive({ src: '', kind: 'hls' as 'hls' | 'mp4', startAt: 0, resolving: false, message: '', via: '' })

  const WATCH_KEY = `fc.watch.${subjectId}`
  let saved = readJSON<Watch | null>(WATCH_KEY, null)
  const guidePromise = loadSiteGuide()
  let lastRule = (playerPrefs.resume && saved?.rule) || readJSON<string>(LAST_RULE_KEY, '')
  let userPicked = false
  let searchEpoch = 0
  let chaptersSeq = 0
  let resolveSeq = 0
  let terms: string[] = []
  let wantsManual = false
  let requestedEpisode = ''
  const verification = useManualSearch((items) => {
    const st = sources.value.find((s) => s.rule.manualSearch)
    if (!st) return
    st.items = rankItems(items, terms)
    st.status = 'done'
    st.error = ''
    st.offSeason = seasonOf(st.items[0].name) !== titleSeason(terms)
    if (wantsManual && !st.offSeason) chooseRule(st.rule.name, true)
    else toast('LMM 已有结果，点片源可查看')
  })
  onBeforeUnmount(() => {
    searchEpoch++
    chaptersSeq++
    resolveSeq++
  })

  const currentSource = computed(() => sources.value.find((s) => s.rule.name === sel.rule))
  const currentItem = computed(() => currentSource.value?.items[sel.item])
  const currentRoad = computed(() => roads.value[sel.road])
  const currentEp = computed(() => currentRoad.value?.episodes[sel.ep])
  const hasNext = computed(() => !!currentRoad.value && sel.ep >= 0 && sel.ep + 1 < currentRoad.value.episodes.length)
  const hasPrev = computed(() => sel.ep > 0)
  const searching = computed(() => sources.value.some((s) => s.status === 'loading'))
  const nothingFound = computed(
    () => sources.value.length > 0 && !searching.value && sources.value.every((s) => !s.items.length && !s.rule.manualSearch),
  )

  // ---------- 搜索各片源 ----------
  async function searchAll(titles: string[]) {
    const epoch = ++searchEpoch
    terms = titles
    verification.stop()
    wantsManual = false
    let rules: RuleInfo[] = []
    try {
      rules = (await api.rules()).filter((r) => !r.unsupported && isRuleEnabled(r.name))
    } catch (e) {
      toast('获取片源列表失败：' + errMsg(e, ''))
    }
    const guide = await guidePromise
    if (epoch !== searchEpoch) return
    // 只排当前启用的站。下架站的说明留在文件里，新站按规则列表的原顺序排在后面。
    const preferredSites = guide.size ? [...guide.keys()] : ['giriGiriLove']
    lastRule ||= preferredSites.find((name) => rules.some((r) => r.name === name)) ?? ''
    const rank = (r: RuleInfo) => {
      const i = preferredSites.indexOf(r.name)
      return i === -1 ? preferredSites.length : i
    }
    rules.sort((a, b) => rank(a) - rank(b))
    sources.value = rules.map((rule) => ({ rule, guide: guide.get(rule.name), status: 'loading', items: [], error: '' }))
    // 最多同时搜 4 个站，别把盒子和站点都压垮
    const queue = [...sources.value].sort((a, b) => Number(b.rule.name === lastRule) - Number(a.rule.name === lastRule))
    let next = 0
    const worker = async () => {
      while (epoch === searchEpoch && next < queue.length) {
        const st = queue[next++]
        await searchOne(st, titles, epoch)
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, sources.value.length) }, worker))
    // 所有站都只有季数对不上的：退而求其次，选第一个搜到东西的
    if (epoch === searchEpoch && !sel.rule) {
      const st = sources.value.find((x) => x.items.length)
      if (st) chooseRule(st.rule.name, false)
    }
  }

  async function searchOne(st: SourceState, titles: string[], epoch: number) {
    const season = titleSeason(titles)
    try {
      if (st.rule.manualSearch && playerPrefs.resume && saved?.rule === st.rule.name &&
          /^https:\/\/www\.lmm21\.com\/detail\/\d+\.html$/.test(saved.src) && titles[0] === subject.value?.name_cn) {
        st.items = [{ name: saved.itemName || titles[0], src: saved.src }]
        st.status = 'done'
        onSourceDone(st)
        return
      }
      for (const t of st.rule.manualSearch ? titles.slice(0, 1) : titles) {
        const r = await api.sourceSearch(st.rule.name, t)
        if (epoch !== searchEpoch) return
        if (r.error) st.error = r.error
        if (r.items.length) {
          const ranked = rankItems(r.items, titles)
          st.error = ''
          if (seasonOf(ranked[0].name) === season) {
            st.items = ranked
            st.offSeason = false
            break
          }
          // 季数对不上（比如只搜到第一季）：先记着，换下一个关键词再试
          if (!st.items.length) {
            st.items = ranked
            st.offSeason = true
          }
        }
      }
      st.status = !st.items.length && st.error ? 'error' : 'done'
    } catch (e) {
      st.status = 'error'
      st.error = errMsg(e, '搜索失败')
    }
    if (epoch === searchEpoch) onSourceDone(st)
  }

  // 第一个搜到结果（且季数对得上）的源自动选中；如果之前用过的源也搜到了，且用户还没自己选，就换成它
  function onSourceDone(st: SourceState) {
    if (!st.items.length || st.offSeason) return // 季数对不上的站不自动选
    if (!sel.rule || (!userPicked && st.rule.name === lastRule && sel.rule !== lastRule)) {
      chooseRule(st.rule.name, false)
    }
  }

  /** 首次进入：用 Bangumi 的名字搜 */
  function start() {
    if (!subject.value) return
    return searchAll(searchTitles(subject.value.name_cn, subject.value.name))
  }

  /** 手动换关键词重搜 */
  function searchManual(kw: string) {
    const k = kw.trim()
    if (!k) return
    userPicked = false
    sel.rule = ''
    chaptersSeq++
    roadsLoading.value = false
    roadsError.value = ''
    roads.value = []
    roadOptions.value = []
    resetPlay()
    return searchAll([k])
  }

  // ---------- 选源 / 选作品 ----------
  function chooseRule(name: string, byUser: boolean) {
    const st = sources.value.find((s) => s.rule.name === name)
    if (!st) return
    if (byUser && st.rule.manualSearch && !st.items.length && st.status !== 'loading') {
      userPicked = true
      wantsManual = true
      return verification.request(terms[0])
    }
    if (!st.items.length) return
    if (byUser) {
      userPicked = true
      wantsManual = false
    }
    sel.rule = name
    sel.item = saved && saved.rule === name ? Math.max(0, st.items.findIndex((i) => i.src === saved!.src)) : 0
    return loadChapters()
  }

  function chooseItem(i: number) {
    wantsManual = false
    userPicked = true
    sel.item = i
    saved = null
    return loadChapters()
  }

  async function loadChapters() {
    const item = currentItem.value
    if (!item) return
    const my = ++chaptersSeq
    roadsLoading.value = true
    roadsError.value = ''
    roads.value = []
    roadOptions.value = []
    requestedEpisode = ''
    sel.road = sel.ep = 0
    resetPlay()
    try {
      const r = await api.sourceChapters(sel.rule, item.src)
      if (my !== chaptersSeq) return
      if (r.error) throw new Error(r.error)
      roads.value = r.roads
      if (!r.roads.length) {
        roadsError.value = '这个片源里没有找到剧集，换个片源或作品试试'
        return
      }
      // 每部作品、站点与匹配条目单独记画质，不存带签名的播放地址。
      qualityKey = `fc.quality.${subjectId}.${sel.rule}.${item.name}`
      roadOptions.value = rankRoads(sel.rule, r.roads, readJSON(qualityKey, {}) ?? {}, currentSource.value?.guide?.roads)
      const w = playerPrefs.resume ? saved : null
      if (w && w.rule === sel.rule && w.src === item.src) {
        saved = null
        // 旧版 mifun 只存了「线路 N」，首次识别站内名称时仍按原始下标续播。
        const numbered = w.rule === 'mifun' && w.roadKey === `线路 ${w.road + 1}`
        const ri = w.roadKey && !numbered ? roadOptions.value.find((o) => o.key === w.roadKey)?.index : w.road
        if (ri != null && r.roads[ri]) {
          const ei = w.epName ? episodeIndex(r.roads[ri], w.epName) : w.ep
          if (r.roads[ri].episodes[ei]) return playEpisode(ri, ei, w.pos, false)
        }
        // 原线路下架或缺集时保留集号，切到其他版本不套用旧时间点。
        if (w.epName) {
          for (const o of roadOptions.value) {
            const ei = episodeIndex(r.roads[o.index], w.epName)
            if (ei >= 0) return playEpisode(o.index, ei, 0, false)
          }
        }
      }
      playEpisode(roadOptions.value[0].index, 0, 0, false)
    } catch (e) {
      if (my === chaptersSeq) roadsError.value = errMsg(e, '获取剧集失败')
    } finally {
      if (my === chaptersSeq) roadsLoading.value = false
    }
  }

  function chooseRoad(i: number) {
    const road = roads.value[i]
    if (!road) return
    wantsManual = false
    userPicked = true
    const next = requestedEpisode ? episodeIndex(road, requestedEpisode) : 0
    if (next < 0) {
      resetPlay()
      sel.road = i
      sel.ep = -1
      play.message = '这条线路没有匹配到当前集，请在下方选集'
      return
    }
    playEpisode(i, next, 0)
  }

  // ---------- 解析并播放 ----------
  function resetPlay() {
    resolveSeq++
    measured.value = undefined
    sizeBytes = 0
    play.src = ''
    play.message = ''
    play.resolving = false
    play.via = ''
  }

  async function playEpisode(ri: number, ei: number, pos = 0, byUser = true) {
    const ep = roads.value[ri]?.episodes[ei]
    const item = currentItem.value
    if (!ep || !item) return
    if (byUser) {
      wantsManual = false
      userPicked = true
    }
    resetPlay()
    const my = resolveSeq
    requestedEpisode = ep.name
    sel.road = ri
    sel.ep = ei
    play.startAt = pos
    play.resolving = true
    try {
      const r = await api.resolve(sel.rule, ep.url, item.src)
      if (my !== resolveSeq) return
      if (r.status === 'ok' && r.playUrl) {
        sizeBytes = r.sizeBytes ?? 0
        play.kind = r.kind ?? 'hls'
        play.via = r.via ?? ''
        play.src = r.playUrl
        writeJSON(LAST_RULE_KEY, sel.rule)
      } else {
        play.message = r.reason || (r.status === 'need-worker' ? '这个站需要手机 App 帮忙解析，请先打开手机 App' : '解析失败，换个片源试试')
      }
    } catch (e) {
      if (my === resolveSeq) play.message = errMsg(e, '解析失败')
    } finally {
      if (my === resolveSeq) play.resolving = false
    }
  }

  const next = () => hasNext.value && playEpisode(sel.road, sel.ep + 1)
  const prev = () => hasPrev.value && playEpisode(sel.road, sel.ep - 1)

  function reportQuality(src: string, q: Quality, duration: number) {
    if (!src || src !== play.src || !currentRoad.value) return
    if (play.kind === 'mp4' && sizeBytes > 0 && duration > 0 && Number.isFinite(duration)) {
      q.kbps = Math.round(sizeBytes * 8 / duration / 1000)
    }
    const option = roadOptions.value.find((o) => o.index === sel.road)
    if (!option) return
    measured.value = q
    option.quality = q
    writeJSON(qualityKey, Object.fromEntries(roadOptions.value.filter((o) => o.quality).map((o) => [o.key, o.quality])))
  }

  /** 播放器每隔几秒上报进度：记住看到哪 */
  function saveProgress(pos: number, dur: number) {
    if (!playerPrefs.resume) return
    const item = currentItem.value
    if (!item || !sel.rule || !currentEp.value || !play.src) return
    const w: Watch = {
      rule: sel.rule,
      src: item.src,
      itemName: item.name,
      road: sel.road,
      roadKey: roadKey(roads.value, sel.road),
      ep: sel.ep,
      epName: currentEp.value.name,
      pos: dur > 0 && pos > dur * 0.95 ? 0 : Math.floor(pos),
    }
    writeJSON(WATCH_KEY, w)
  }

  /** 看完了：标记本集已看完（pos=0，下次从头），连播与否由调用方按设置决定 */
  function markEnded() {
    saveProgress(0, 0)
  }

  return {
    sources, sel, roads, verification, roadOptions, measured, reportQuality, roadsLoading, roadsError, play,
    currentSource, currentItem, currentRoad, currentEp,
    hasNext, hasPrev, searching, nothingFound,
    start, searchManual, chooseRule, chooseItem, chooseRoad, playEpisode, next, prev, saveProgress, markEnded,
  }
}
