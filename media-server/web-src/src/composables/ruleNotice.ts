import { computed, shallowRef } from 'vue'
import { api } from '../api/client'
import type { RuleSyncStatus } from '../api/types'

// 导航栏与设置页共享同一份结果，避免长时间停留在设置页时两处提示不一致。
export const ruleSync = shallowRef<RuleSyncStatus | null>(null)
export const ruleNotice = computed(() => !!ruleSync.value && needsUpgrade(ruleSync.value))
let lastRead = 0

export function needsUpgrade(st: RuleSyncStatus) {
  return st.enabled && (!!st.engineApi && (st.upstreamApi ?? 0) > st.engineApi ||
    !!st.skipped?.some((s) => s.kind === 'engine' && (!s.requiredApi || s.requiredApi > (st.engineApi ?? 0))))
}

export async function refreshRuleNotice() {
  if (document.hidden || Date.now() - lastRead < 60000) return
  lastRead = Date.now()
  const previous = ruleSync.value
  const st = await api.ruleSync().catch(() => null)
  // 不覆盖请求途中设置页手动检查的新结果。
  if (st && previous === ruleSync.value) ruleSync.value = st
}
