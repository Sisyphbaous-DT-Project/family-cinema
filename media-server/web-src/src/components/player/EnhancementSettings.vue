<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { EnhancementControls } from '../../composables/useSuperResolution'
import {
  defaultFrames, validRate,
  type CadenceMode, type FrameMode, type OutputSize, type Size, type SuperResolutionMode,
} from '../../composables/videoEnhancement'
import Icon from '../m3/Icon.vue'

const props = defineProps<{ effects: EnhancementControls }>()
const modes: [SuperResolutionMode, string][] = [['off', '关闭'], ['efficiency', '效率'], ['quality', '质量']]
const targets: [OutputSize, string][] = [['auto', '自动'], [1080, '1080p'], [1440, '2K'], [2160, '4K']]
const methods: [FrameMode, string][] = [['off', '关闭'], ['fps', '目标帧率'], ['factor', '插帧倍数']]
const cadenceModes: [CadenceMode, string][] = [['off', '关闭'], ['auto', '自动'], ['strong', '强化']]
const frames = computed(() => props.effects.frames)
const fixed = computed(() => frames.value.mode === 'fps')
const values = computed(() => fixed.value ? [30, 60, 90, 120] : [2, 3, 4, 5])
const selected = computed(() => fixed.value ? frames.value.fps : frames.value.factor)
const unit = computed(() => fixed.value ? '帧/秒' : '倍')
const draft = ref('')
const error = ref('')
const size = (s?: Size | null) => s ? s.width + '×' + s.height : '—'
const rate = (n: number) => Number(n.toFixed(1))
const picture = computed(() => props.effects.picture)
const meter = computed(() => props.effects.meter)

watch(frames, () => {
  draft.value = values.value.includes(selected.value) ? '' : String(selected.value)
  error.value = ''
}, { immediate: true })

function choose(value: number) {
  props.effects.setFrames({ ...frames.value, [frames.value.mode]: value })
}
function apply() {
  const value = Number(draft.value)
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(draft.value.trim()) || !validRate(frames.value.mode, value)) {
    error.value = fixed.value ? '请输入不小于 1 的帧率' : '请输入大于 1 的倍数'
    return
  }
  choose(value)
}
</script>

<template>
  <div class="enhance">
    <div class="head t-label-l">
      <span>超分辨率</span>
      <button type="button" class="reset" aria-label="重置超分" @click="effects.setResolution('off', 'auto')">
        <Icon name="refresh" :size="16" />重置
      </button>
    </div>
    <div class="options" role="group" aria-label="超分档位">
      <button v-for="[mode, label] in modes" :key="mode" v-ripple type="button"
        :aria-pressed="effects.mode === mode" @click="effects.setResolution(mode, effects.target)">{{ label }}</button>
    </div>
    <div v-if="effects.mode !== 'off'" class="options" role="group" aria-label="超分目标分辨率">
      <button v-for="[target, label] in targets" :key="target" v-ripple type="button"
        :aria-pressed="effects.target === target" @click="effects.setResolution(effects.mode, target)">{{ label }}</button>
    </div>
    <div class="sizes t-body-s">
      <div><span>原始片源</span><strong>{{ size(picture?.source) }}</strong></div>
      <span>→</span>
      <div><span>超分输出</span><strong>{{ effects.srFailed ? '不可用' : effects.mode === 'off' ? '关闭' : size(picture?.output) }}</strong></div>
      <span>→</span>
      <div><span>画面显示</span><strong>{{ size(picture?.picture) }}</strong></div>
    </div>
    <div v-if="effects.mode !== 'off'" class="note t-body-s">
      <template v-if="effects.srFailed">当前无法超分，已使用原画。</template>
      <template v-else-if="effects.target === 'auto'">跟随播放窗口调整倍率，原片尺寸足够时只修复线条。</template>
      <template v-else>保持片源比例，目标不高于原片时只修复线条。</template>
    </div>

    <div class="head t-label-l">
      <span>实时插帧</span>
      <span class="source-rate t-body-s">片源 {{ effects.sourceRate ? rate(effects.sourceRate) + ' 帧/秒' : '待测' }}</span>
      <button type="button" class="reset" aria-label="重置插帧" @click="effects.setFrames(defaultFrames())">
        <Icon name="refresh" :size="16" />重置
      </button>
    </div>
    <div class="options" role="group" aria-label="插帧方式">
      <button v-for="[mode, label] in methods" :key="mode" v-ripple type="button"
        :aria-pressed="frames.mode === mode" @click="effects.setFrames({ ...frames, mode })">{{ label }}</button>
    </div>
    <template v-if="frames.mode !== 'off'">
      <div class="options" role="group" :aria-label="fixed ? '目标帧率' : '插帧倍数'">
        <button v-for="value in values" :key="value" v-ripple type="button"
          :aria-pressed="selected === value" @click="choose(value)">{{ value }}{{ fixed ? ' 帧' : '×' }}</button>
      </div>
      <form class="custom" novalidate @submit.prevent="apply">
        <label><input v-model="draft" :aria-label="fixed ? '自定义帧率' : '自定义插帧倍数'" type="text"
          inputmode="decimal" placeholder="自定义" autocomplete="off" @input="error = ''" /><span>{{ unit }}</span></label>
        <button v-ripple type="submit">应用</button>
      </form>
      <div v-if="error" role="alert" class="error t-body-s">{{ error }}</div>
      <div class="note t-body-s">
        <template v-if="effects.motionFailed">此设备或片源无法插帧，已恢复原帧率。</template>
        <template v-else-if="meter">
          目标 {{ rate(meter.target) }} 帧/秒<span v-if="meter.drawn"> · 绘制约 {{ meter.drawn }} 帧/秒</span>
        </template>
        <template v-else>播放后显示帧率，实际效果取决于设备和刷新率。</template>
      </div>
      <div class="head t-label-l"><span>动画节奏优化</span></div>
      <div class="options" role="group" aria-label="动画节奏优化">
        <button v-for="[cadence, label] in cadenceModes" :key="cadence" v-ripple type="button"
          :aria-pressed="frames.cadence === cadence"
          @click="effects.setFrames({ ...frames, cadence })">{{ label }}</button>
      </div>
      <div v-if="!effects.motionFailed" class="note t-body-s">
        <template v-if="effects.cadenceFailed">节奏优化不可用，已恢复普通插帧。</template>
        <template v-else-if="frames.cadence === 'strong'">扩大重复作画的补偿范围，快速动作可能稍晚或出现残影。</template>
        <template v-else-if="frames.cadence === 'auto'">分区域识别一拍二、一拍三，让重复作画的动作更均匀。</template>
        <template v-else>保留原来的动作节奏。看动画时可试试自动。</template>
      </div>
    </template>
    <div class="note t-body-s">超分和插帧按作品记忆，不改变播放速度。</div>
  </div>
</template>

<style scoped>
.enhance { display: flex; flex-direction: column; gap: 8px; }
.head { display: flex; align-items: center; justify-content: space-between; }
.head:not(:first-child) { margin-top: 6px; }
.source-rate { flex: 1; margin-left: 10px; opacity: .75; font-variant-numeric: tabular-nums; }
.reset { display: inline-flex; align-items: center; gap: 3px; padding: 5px; color: var(--ps-accent); font-size: 13px; }
.options { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 6px; }
.options button, .custom button, .custom label {
  min-width: 0; border-radius: var(--md-shape-md); padding: 8px 3px;
  background: var(--ps-chip); color: var(--ps-fg); font-size: 14px; line-height: 20px;
}
.options button[aria-pressed=true] { background: var(--md-sys-color-primary-container); color: var(--md-sys-color-on-primary-container); font-weight: 600; }
.sizes { display: grid; grid-template-columns: 1fr auto 1fr auto 1fr; align-items: center; text-align: center; padding: 6px 0; font-variant-numeric: tabular-nums; }
.sizes span, .note, .custom label span { opacity: .75; }
.sizes strong { display: block; margin-top: 3px; font-size: clamp(11px, 3.4vw, 13px); font-weight: 600; }
.custom { display: flex; gap: 8px; }
.custom label { flex: 1; display: flex; align-items: center; gap: 6px; padding: 6px 12px; }
.custom label:focus-within { outline: 2px solid var(--ps-accent); }
.custom input { min-width: 0; width: 100%; background: transparent; border: none; outline: none; color: inherit; font-size: 16px; }
.custom input::placeholder { color: inherit; opacity: .62; font-size: 14px; }
.custom label span { flex: none; }
.custom button { padding-inline: 18px; color: var(--ps-accent); font-weight: 600; }
.note { line-height: 1.45; }
.error { color: var(--md-sys-color-error); }
</style>
