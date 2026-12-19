import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { api } from '../api/client'
import type { SourceItem, Verification } from '../api/types'
import { bcall } from './bridge'
import { isOffline } from './cache'
import { isRuleEnabled } from './settings'
import { toast } from './snackbar'

export const canVerify = !!bcall((b) => typeof b.verifyLmm === 'function')
export const pending = ref<Verification[]>([])
let current = ''
let refreshSeq = 0

export function openVerification(job: Verification) {
  if (!canVerify) return
  current = job.id
  if (!bcall((b) => b.verifyLmm?.(job.id, job.q))) {
    current = ''
    toast('打开验证失败，请检查 App 连接')
  }
}

export async function cancelVerification(job: Verification) {
  try {
    await api.finishVerification({ id: job.id, cancel: true })
  } catch (e) {
    toast(e instanceof Error ? e.message : '取消失败')
  } finally {
    forget(job.id)
  }
}

function forget(id: string) {
  refreshSeq++
  pending.value = pending.value.filter((job) => job.id !== id)
}

async function receive(event: Event) {
  const { id, result } = (event as CustomEvent).detail ?? {}
  if (!current || current !== id) return
  current = ''
  if (!result) return
  try {
    const items: SourceItem[] = JSON.parse(result)
    await api.finishVerification({ id, items })
    forget(id)
    toast('LMM 搜索结果已送回盒子')
  } catch (e) {
    toast(e instanceof Error ? e.message : '发送失败，请重试')
  }
}

// 仅在 App 的一级页查询红点，播放页、后台、旧版 App 和普通浏览器都不轮询。
export function useVerificationNotice() {
  const route = useRoute()
  if (!canVerify) return
  async function refresh() {
    if (document.hidden || !route.meta.tab || isOffline()) return
    const seq = ++refreshSeq
    try {
      const list = isRuleEnabled('LMM') ? await api.verifications() : []
      if (seq === refreshSeq) pending.value = list
    } catch {
      if (seq === refreshSeq) pending.value = []
    }
  }
  let timer: ReturnType<typeof setInterval>
  watch(() => route.path, refresh)
  onMounted(() => {
    window.addEventListener('fc-lmm-result', receive)
    document.addEventListener('visibilitychange', refresh)
    refresh()
    timer = setInterval(refresh, 12000)
  })
  onBeforeUnmount(() => {
    window.removeEventListener('fc-lmm-result', receive)
    document.removeEventListener('visibilitychange', refresh)
    clearInterval(timer)
  })
}

// 只有发起方短时等结果。离开播放页或换关键词后，迟到的回报不再影响本页。
export function useManualSearch(receiveItems: (items: SourceItem[]) => void) {
  const waiting = ref<Verification>()
  const busy = ref(false)
  let seq = 0
  let timer: ReturnType<typeof setTimeout>
  function stop() {
    ++seq
    clearTimeout(timer)
    waiting.value = undefined
    busy.value = false
  }
  onBeforeUnmount(stop)

  async function request(q: string) {
    if (busy.value || !q) return
    if (waiting.value) return openVerification(waiting.value)
    const mine = ++seq
    busy.value = true
    try {
      const job = await api.requestVerification(q)
      if (mine !== seq) return
      waiting.value = job
      if (canVerify && !document.hidden) openVerification(job)
      const until = Date.now() + 305000
      async function check() {
        if (mine !== seq) return
        try {
          const jobs = await api.verifications()
          if (mine !== seq) return
          if (!jobs.some((v) => v.id === job.id)) {
            const result = await api.sourceSearch('LMM', job.q)
            if (mine !== seq) return
            stop()
            if (result.items.length) receiveItems(result.items)
            else toast('LMM 验证已取消或过期')
            return
          }
        } catch {
          // 切换网络时稍后再试，最多等到本次请求过期。
        }
        if (mine !== seq) return
        if (Date.now() >= until) {
          stop()
          toast('LMM 验证等待超时，请重新选择')
        } else timer = setTimeout(check, 2000)
      }
      timer = setTimeout(check, 1200)
    } catch (e) {
      if (mine === seq) toast(e instanceof Error ? e.message : '发起验证失败')
    } finally {
      if (mine === seq) busy.value = false
    }
  }
  function cancel() {
    if (waiting.value) void cancelVerification(waiting.value)
    stop()
  }
  return { waiting, request, cancel, stop }
}
