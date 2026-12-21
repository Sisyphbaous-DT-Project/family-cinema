import type { Road } from '../api/types'

export interface Quality {
  width: number
  height: number
  kbps?: number
}

// 只作来源提示，站点会换供应商。按面板标识或站点原名匹配，不能按列表位置推断。
const fantuan: Record<string, string> = {
  'line-10': 'czzyplay', 'line-2': 'yzzy', 'line-1': 'modujx', 'line-3': 'ffzy',
  'line-4': 'fengbao', 'line-5': 'cctvoss', 'line-6': 'kuaioss',
}
const blbl: Record<string, string> = { '囧动漫': 'dyttm3u8', '线路4': 'lzm3u8', '线路3': 'ffm3u8' }

function lineNote(road: Road, notes?: ReadonlyMap<string, string>) {
  const note = (road.id && notes?.get(road.id)) || notes?.get(road.name.trim())
  if (note) return note
  const episodes = road.episodes
  if (!episodes.length) return '这里还没有列出剧集，可以试试其他线路。'
  if (episodes.length === 1) return `目前只列出了「${episodes[0].name}」，想看其他集可以换个片源。`
  return `这条线路列了 ${episodes.length} 集，从「${episodes[0].name}」到「${episodes[episodes.length - 1].name}」。`
}

function describe(site: string, road: Road, notes?: ReadonlyMap<string, string>) {
  const name = road.name.trim()
  const code = name.toLowerCase()
  const hint = site === 'Fantuan' ? fantuan[road.id ?? ''] : site === 'blbl' ? blbl[name] : ''
  const simple = /^(chs|zh[-_]?(cn|hans)|sc)$/.test(code) || /简体|簡體|简中|簡中/.test(name)
  const traditional = /^(cht|zh[-_]?(tw|hant|hk)|tc)$/.test(code) || /繁体|繁體|繁中/.test(name)
  const offline = /已下线|已下線|已停用/.test(name)
  const adSeen = road.id === 'playlist-source-ffm3u8' || code === 'ffm3u8' || (site === 'AGE' && name === '非凡')
  const adRelated = hint === 'ffm3u8' || hint === 'ffzy'
  // 无限云遇到过错片，快看云有时只播报错短片，非凡云和柚子云有片中插播。
  const mifunBackup = site === 'mifun' && ['无限云', '快看云', '非凡云', '柚子云'].includes(name)
  let title = name
  if (site === 'lzizy' && code === 'liangzi') title = '量子'
  else if (site === 'lzizy' && code === 'lzm3u8') title = '量子直连'
  else if (simple && !/简体/.test(name)) title = '简体 · ' + name
  else if (traditional && !/繁体/.test(name)) title = '繁体 · ' + name
  return {
    title,
    note: offline ? '站点已经停用这条线路，请选其他线路播放。' : lineNote(road, notes),
    hint: typeof hint === 'string' && hint ? '曾用 ' + hint : '',
    warning: adSeen ? '曾见画内广告' : adRelated ? '同源广告风险' : '',
    risk: offline ? 2 : adSeen || adRelated || mifunBackup ? 1 : 0,
    language: simple ? 0 : traditional ? 2 : 1,
    direct: site === 'lzizy' && code === 'lzm3u8',
  }
}

// 用站点标识或唯一原名恢复选择，保留数字下标供旧进度和下载使用。
export function roadKey(roads: Road[], i: number) {
  const key = roads[i].id || roads[i].name
  return roads.filter((r) => (r.id || r.name) === key).length === 1 ? key : key + '#' + i
}

export function episodeKey(name: string) {
  const text = name.trim()
  const match = /^(?:第\s*|ep\s*)?(\d+(?:\.\d+)?)\s*(?:话|話|集)?$/i.exec(text)
  return match ? String(Number(match[1])) : text
}

export function episodeIndex(road: Road, name: string) {
  const key = episodeKey(name)
  return road.episodes.findIndex((ep) => episodeKey(ep.name) === key)
}

// 排序只在载入线路时做一次，播放途中测到新码率不移动用户正在点的按钮。
export function rankRoads(site: string, roads: Road[], previous: Record<string, Quality>, notes?: ReadonlyMap<string, string>) {
  return roads.map((road, index) => {
    const key = roadKey(roads, index)
    const quality = previous[key]
    const info = describe(site, road, notes)
    if (roads.some((r, i) => i !== index && r.name === road.name)) {
      info.title += ' ' + (index + 1)
      info.hint = road.episodes.length + ' 集'
    }
    return { ...info, index, key, quality }
  }).sort((a, b) => a.risk - b.risk || a.language - b.language ||
    (b.quality?.height ?? 0) - (a.quality?.height ?? 0) ||
    (b.quality?.kbps ?? 0) - (a.quality?.kbps ?? 0) ||
    Number(b.direct) - Number(a.direct) || a.index - b.index)
}

export function qualityText(q?: Quality) {
  if (!q?.height) return ''
  const rate = q.kbps ? ' · 约 ' + (q.kbps / 1000).toFixed(2) + '\u00a0Mbps' : ''
  return q.height + 'p' + rate
}
