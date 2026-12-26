import type { FrameSettings } from './videoEnhancement'

interface Anchor {
  slot: number
  pts: number
  serial: number
  index: number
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
  private lastOutput = 0
  private displayPeriod = 0
  private playhead = 0
  private delay = 0
  private sparse = false

  get sourceRate() {
    return this.period ? 1 / this.period : 0
  }

  // 断序、跨格或目标不高于原速时，不把缺失的输入当成重复作画。
  tracksMotion(settings: FrameSettings, speed: number) {
    const n = this.frames.length
    return n >= 2 && this.frames[n - 1].index === this.frames[n - 2].index + 1 &&
      (settings.mode === 'factor' || settings.fps > this.sourceRate * speed * 1.01)
  }

  reset() {
    this.frames.length = 0
    this.period = 0
    this.ordinal = 0
    this.lastTime = -Infinity
    this.lastTick = 0
    this.lastOutput = 0
    this.displayPeriod = 0
    this.delay = 0
    this.sparse = false
  }

  push(pts: number, serial: number, speed = 1) {
    let span = 1
    const prev = this.frames[this.frames.length - 1]
    if (prev) {
      const delta = pts - prev.pts
      // 部分浏览器在加速播放时仍按片源帧率回调，连续回调间可能跨过两格原画。
      // 只在序号连续、时间差能对上整倍周期时识别这种节奏。真正断序仍然重置。
      if (speed > 1 && this.period && serial === prev.serial + 1) {
        const ratio = delta / this.period
        // 毫秒时间基下 42、83 也可能是正常的一格、两格组合。
        const tolerance = Math.min(0.0021, this.period * 0.08)
        if (Math.abs(ratio - 2) < 0.02 || Math.abs(delta - 2 * this.period) <= tolerance) span = 2
        else if (Math.abs(ratio - 0.5) < 0.005 || Math.abs(delta * 2 - this.period) <= tolerance) this.period = delta
      }
      const step = delta / span
      // seek、循环、掉帧或变帧率突变时不跨越断点合成。
      if (serial !== prev.serial + 1 || delta <= 0 || delta > 0.25 ||
        (this.period && Math.abs(step - this.period) > this.period * 0.45)) {
        this.reset()
      } else {
        if (span > 1) this.sparse = true
        this.period = this.period ? this.period + (step - this.period) * 0.12 : step
      }
    }
    if (!this.frames.length) this.origin = pts
    const slot = this.ordinal++ % FRAME_SLOTS
    if (this.frames.length === FRAME_SLOTS) this.frames.shift()
    const index = prev && this.frames.length ? prev.index + span : 0
    this.frames.push({ slot, pts, serial, index })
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
    const native = settings.mode === 'fps' && settings.fps <= this.sourceRate * speed * 1.01
    if (frames.length < 2 || (native && !this.sparse)) return original(newest)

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
    // 正常等一帧再留两成余量。半速 24 帧的两帧间隔约 83 ms，慢放按媒体时间限延迟。
    // 视频回调可能持续早到或晚到。采样碰到缓冲区边界时挪动时钟，避免每对都漏掉
    // 同一张补帧。回调恢复后每秒向正常延迟靠近 3 ms，避免一次性跳动。
    const target = this.target(settings, speed)
    const limit = 0.08 * Math.max(1, speed)
    const normal = Math.min(this.period * 1.2, limit)
    if (frames.length < FRAME_SLOTS || !elapsed) {
      this.delay = normal
    } else {
      const step = elapsed * speed * 0.003
      const next = Math.min(this.delay + step, Math.max(this.delay - step, normal))
      // 向下取整时还可能用到前一个采样点，给最早的原画留出余量。
      const margin = Math.min(this.period * 0.5, speed / target)
      const minDelay = this.playhead - newest.pts
      const maxDelay = this.playhead - frames[0].pts - margin
      this.delay = Math.max(0, Math.min(limit, maxDelay, Math.max(minDelay, next)))
    }
    let time = Math.min(newest.pts, this.playhead - this.delay)
    // 120 Hz → 60 等整除关系，只在取整边界附近防止一次早发、一次晚发。
    // 需要校正漂移时仍以媒体时钟为准，不能预支还没收到的画面。
    if (now && this.lastOutput && this.displayPeriod && settings.mode === 'fps' && !native) {
      const ticks = 1 / (target * this.displayPeriod)
      const next = this.lastTime + speed / target
      if (ticks > 1.5 && Math.abs(ticks - Math.round(ticks)) < 0.02 &&
          Math.abs(time - next) < this.displayPeriod * speed * 0.24 &&
          next <= newest.pts && next >= frames[0].pts) {
        if ((now - this.lastOutput) * 0.001 / this.displayPeriod < Math.round(ticks) - 0.5) return
        time = next
      }
    }
    if (time <= this.lastTime || time < frames[0].pts) return
    let i = 0
    while (i + 1 < frames.length - 1 && time >= frames[i + 1].pts) i++
    let a = frames[i], b = frames[i + 1]
    let phase: number
    if (this.displayPeriod * target >= 0.995) {
      // 例如在 60 Hz 屏幕上选 72 帧，按屏幕时刻合成，避免每五次刷新跳过一个采样点。
      phase = (time - a.pts) / (b.pts - a.pts)
    } else if (settings.mode === 'factor' || native) {
      // 用原帧序号做倍数的时基，23.976 等非整数片源也能保留每张原帧。
      // 加速时按片源格数计步。目标接近原速时只补浏览器没有交付的格子。
      const factor = native ? 1 : settings.factor
      const position = a.index + (b.index - a.index) * (time - a.pts) / (b.pts - a.pts)
      const at = Math.floor(position * factor + 1e-7) / factor
      if (at < a.index && i === 0) return
      if (at < a.index) { b = a; a = frames[i - 1] }
      phase = (at - a.index) / (b.index - a.index)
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
    const at = a.pts + phase * (b.pts - a.pts)
    const shot = this.emit(at, a.slot, b.slot, phase)
    if (!shot) return
    this.lastOutput = now ?? 0
    // 节奏补偿可能延续到精确原画点，保留这对画面的身份。暂停静帧仍走单帧路径。
    if (settings.cadence && settings.cadence !== 'off' && !native && shot.from === shot.to) {
      return { from: a.slot, to: b.slot, phase: shot.from === b.slot ? 1 : 0 }
    }
    return shot
  }

  private emit(time: number, from: number, to: number, phase: number) {
    if (time <= this.lastTime + 0.00001) return
    this.lastTime = time
    if (phase < 1e-6) return { from, to: from, phase: 0 }
    if (phase > 1 - 1e-6) return { from: to, to, phase: 0 }
    return { from, to, phase }
  }
}
