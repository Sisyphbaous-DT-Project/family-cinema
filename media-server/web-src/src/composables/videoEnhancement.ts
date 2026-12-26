import type { PlayerPrefs } from './playerPrefs'

export type SuperResolutionMode = 'off' | 'efficiency' | 'quality'
export type OutputSize = 'auto' | 1080 | 1440 | 2160
export type FrameMode = 'off' | 'fps' | 'factor'
export type CadenceMode = 'off' | 'auto' | 'strong'
export interface FrameSettings {
  mode: FrameMode
  fps: number
  factor: number
  cadence: CadenceMode
}
export interface Size { width: number; height: number }

export const defaultFrames = (): FrameSettings => ({ mode: 'off', fps: 60, factor: 2, cadence: 'off' })

export function validRate(mode: FrameMode, value: number) {
  return Number.isFinite(value) && value <= Number.MAX_SAFE_INTEGER && (mode === 'factor' ? value > 1 : value >= 1)
}

export function frameSettings(saved?: Partial<FrameSettings>): FrameSettings {
  const { mode, fps, factor, cadence } = { ...defaultFrames(), ...saved }
  return {
    mode: mode === 'fps' || mode === 'factor' ? mode : 'off',
    fps: validRate('fps', fps) ? fps : defaultFrames().fps,
    factor: validRate('factor', factor) ? factor : defaultFrames().factor,
    cadence: cadence === 'auto' || cadence === 'strong' ? cadence : 'off',
  }
}

function scaled(size: Size, scale: number): Size {
  return { width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) }
}

// 运动网格跟原片走。超分只改变最终取色精度，不随输出档位反复切换分析尺度。
export function motionSize(source: Size): Size {
  const level = Math.max(0, Math.round(Math.log2(Math.max(source.width, source.height) / 720)))
  return scaled(source, 2 ** -level)
}

// contain 排除黑边。cover 先等比放大再裁切，不能只取裁切后剩下的宽高。
export function pictureSize(source: Size, box: Size, fit: PlayerPrefs['fit']): Size {
  if (fit === 'fill') return box
  const choose = fit === 'cover' ? Math.max : Math.min
  return scaled(source, choose(box.width / source.width, box.height / source.height))
}

export function resolutionPlan(source: Size, picture: Size, mode: SuperResolutionMode, target: OutputSize) {
  const long = Math.max(source.width, source.height)
  const short = Math.min(source.width, source.height)
  const limit = (height: number) => Math.min(height / short, Math.round(height * 16 / 9) / long)
  const demand = Math.max(picture.width / source.width, picture.height / source.height)
  const auto = target === 'auto'
  const scale = auto ? Math.min(demand, limit(2160)) : limit(target)
  // Anime4K 的卷积放大按 2 倍逐级执行。轻微缩放只修复线条，避免为了很小的窗口分配大纹理。
  const twice = scale > 3 && (!auto || mode === 'quality')
  const factor = mode === 'off' || scale <= 1.2 ? 1 : twice ? 4 : 2
  const ratio = mode === 'off' ? 1 : Math.max(1, auto ? Math.min(factor, limit(2160)) : scale)
  return { ...scaled(source, ratio), factor }
}

export interface PictureInfo {
  source: Size
  picture: Size
  output: Size | null
}

export interface FrameInfo {
  input: number
  target: number
  drawn: number
}
