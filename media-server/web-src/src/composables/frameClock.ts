import type { FrameSettings } from './videoEnhancement'

interface Anchor {
  slot: number
  pts: number
  serial: number
}

export interface Sample {
  from: number
  to: number
  phase: number
}

// 只保留屏幕将要用的相邻帧。每次刷新最多合成一张，不按用户输入的倍数预分配帧。
export const FRAME_SLOTS = 3

export class FrameClock {
  private frames: Anchor[] = []
  private period = 0
  private origin = 0
  private lastTime = -Infinity
  private ordinal = 0
  private lastTick = 0
  private displayPeriod = 0
  private playhead = 0

  get sourceRate() {
    return this.period ? 1 / this.period : 0
  }

  reset() {
    this.frames.length = 0
    this.period = 0
    this.ordinal = 0
    this.lastTime = -Infinity
    this.lastTick = 0
    this.displayPeriod = 0
  }

  push(pts: number, serial: number) {
    const prev = this.frames[this.frames.length - 1]
    if (prev) {
      const delta = pts - prev.pts
      // seek、循环、掉帧或变帧率突变时不跨越断点合成。
      if (serial !== prev.serial + 1 || delta <= 0 || delta > 0.25 ||
        (this.period && Math.abs(delta - this.period) > this.period * 0.45)) {
        this.reset()
      } else {
        this.period = this.period ? this.period + (delta - this.period) * 0.12 : delta
      }
    }
    if (!this.frames.length) this.origin = pts
    const slot = this.ordinal++ % FRAME_SLOTS
    if (this.frames.length === FRAME_SLOTS) this.frames.shift()
    this.frames.push({ slot, pts, serial })
    return slot
  }

  target(settings: FrameSettings, speed: number) {
    const input = this.sourceRate * speed
    return settings.mode === 'factor' ? input * settings.factor : Math.max(input, settings.fps)
  }

  sample(mediaTime: number, speed: number, settings: FrameSettings, now?: number): Sample | undefined {
    const frames = this.frames
    const newest = frames[frames.length - 1]
    if (!newest) return
    const original = (a: Anchor) => this.emit(a.pts, a.slot, a.slot, 0)
    // 选到低于当前播放帧率的目标时保持原帧，不丢帧去凑目标。
    if (frames.length < 2 || (settings.mode === 'fps' && settings.fps <= this.sourceRate * speed * 1.01)) {
      return original(newest)
    }

    // 用刷新时间推进画面，逐步校准回媒体时钟，避免 currentTime 在量化边界抖动。
    // 卡顿或跳转直接重新对齐，不在主线程补跑错过的帧。
    const elapsed = now && this.lastTick ? (now - this.lastTick) / 1000 : 0
    this.lastTick = now ?? 0
    const predicted = this.playhead + elapsed * speed
    const drift = mediaTime - predicted
    this.playhead = elapsed > 0 && elapsed < 0.05 && Math.abs(drift) < 0.018 * speed
      ? predicted + drift * 0.08 : mediaTime
    if (elapsed > 0.002 && elapsed < 0.05) {
      if (!this.displayPeriod) this.displayPeriod = elapsed
      else this.displayPeriod += (Math.min(elapsed, this.displayPeriod * 1.25) - this.displayPeriod) * 0.1
    }
    // 保留一帧和少量调度余量，最多等 80 ms。三个槽位即可覆盖当前和上一对原帧。
    const time = Math.min(newest.pts, this.playhead - Math.min(this.period * 1.2, 0.08 * speed))
    if (time <= this.lastTime || time < frames[0].pts) return
    let i = 0
    while (i + 1 < frames.length - 1 && time >= frames[i + 1].pts) i++
    let a = frames[i], b = frames[i + 1]
    let phase: number
    if (this.displayPeriod * this.target(settings, speed) >= 0.995) {
      // 例如在 60 Hz 屏幕上选 72 帧，按屏幕时刻合成，避免每五次刷新跳过一个采样点。
      phase = (time - a.pts) / (b.pts - a.pts)
    } else if (settings.mode === 'factor') {
      // 用原帧序号做倍数的时基，23.976 等非整数片源也能保留每张原帧。
      const index = this.ordinal - frames.length + i
      const position = index + (time - a.pts) / (b.pts - a.pts)
      const at = Math.floor(position * settings.factor + 1e-7) / settings.factor
      if (at < index && i === 0) return
      if (at < index) { b = a; a = frames[i - 1] }
      phase = at < index ? at - index + 1 : at - index
    } else {
      // 24 → 60 等非整数倍关系用等间隔时间点，不交替播放整段 2× / 3×。
      const step = speed / settings.fps
      const at = this.origin + Math.floor((time - this.origin) / step + 1e-7) * step
      if (at < frames[0].pts) return
      while (i > 0 && at < frames[i].pts) i--
      a = frames[i]
      b = frames[i + 1]
      phase = (at - a.pts) / (b.pts - a.pts)
    }
    return this.emit(a.pts + phase * (b.pts - a.pts), a.slot, b.slot, phase)
  }

  private emit(time: number, from: number, to: number, phase: number) {
    if (time <= this.lastTime + 0.00001) return
    this.lastTime = time
    if (phase < 1e-6) return { from, to: from, phase: 0 }
    if (phase > 1 - 1e-6) return { from: to, to, phase: 0 }
    return { from, to, phase }
  }
}
