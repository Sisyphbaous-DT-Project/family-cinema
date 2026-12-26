import test from 'node:test'
import assert from 'node:assert/strict'
import { FrameClock } from '../src/composables/frameClock.ts'
import { defaultFrames, frameSettings, motionSize, pictureSize, resolutionPlan } from '../src/composables/videoEnhancement.ts'

const hd = { width: 1280, height: 720 }
const full = { width: 1920, height: 1080 }
const qhd = { width: 2560, height: 1440 }

test('原始比例排除黑边，裁切和拉伸按实际绘制区域计算', () => {
  const phone = { width: 2400, height: 1080 }
  assert.deepEqual(pictureSize(hd, phone, 'contain'), full)
  assert.deepEqual(pictureSize(hd, phone, 'cover'), { width: 2400, height: 1350 })
  assert.deepEqual(pictureSize(hd, phone, 'fill'), phone)
})

test('缩小窗口自动退回修复，手动目标保持比例，1080p 不再默认生成 8K', () => {
  const small = { width: 960, height: 540 }
  for (const mode of ['efficiency', 'quality']) {
    assert.deepEqual(resolutionPlan(hd, qhd, mode, 'auto'), { ...qhd, factor: 2 })
    assert.deepEqual(resolutionPlan(hd, small, mode, 'auto'), { ...hd, factor: 1 })
    assert.deepEqual(resolutionPlan(hd, small, mode, 1440), { ...qhd, factor: 2 })
    assert.deepEqual(resolutionPlan(full, qhd, mode, 'auto'), { width: 3840, height: 2160, factor: 2 })
    assert.equal(resolutionPlan({ width: 640, height: 480 }, hd, mode, 1080).width, 1440)
  }
})

test('固定帧率和整数、小数倍数按时间均匀采样，达到目标时保留原帧', () => {
  for (const [mode, value, expected] of [
    ['fps', 20, 24], ['fps', 30, 30], ['fps', 60, 60], ['fps', 90, 90], ['fps', 120, 120],
    ['factor', 2, 48], ['factor', 2.5, 60], ['factor', 3, 72], ['factor', 4, 96], ['factor', 5, 120],
  ]) {
    const clock = new FrameClock()
    const settings = { ...defaultFrames(), mode, [mode]: value }
    let count = 0
    for (let tick = 0; tick < 720; tick++) {
      if (tick % 10 === 0) clock.push(tick / 240, tick / 10)
      const sample = clock.sample(tick / 240, 1, settings)
      if (!sample) continue
      assert.ok(sample.phase >= 0 && sample.phase <= 1)
      if (tick >= 240) count++
    }
    assert.equal(count, 2 * expected)
  }
})

test('高刷新率不受取整误差影响，目标超过屏幕时按刷新时刻均匀取样', () => {
  for (const [hz, mode, value] of [[120, 'fps', 120], [120, 'factor', 5], [60, 'factor', 3]]) {
    const settings = { ...defaultFrames(), mode, [mode]: value }
    const clock = new FrameClock()
    const pts = []
    let serial = 0, last = 0
    for (let tick = 0; tick < hz * 4; tick++) {
      const t = tick / hz
      if (serial / 24 <= t) {
        const slot = clock.push(570.123 + serial / 24, serial)
        pts[slot] = serial / 24
        serial++
      }
      const sample = clock.sample(570.123 + t + (tick % 2 ? 0.001 : -0.001), 1, settings, 1000 + t * 1000)
      if (tick < hz) continue
      assert.ok(sample)
      const { from, to, phase } = sample
      const at = pts[from] + (pts[to] - pts[from]) * phase
      if (last) assert.ok(Math.abs(at - last - 1 / hz) < 0.0003)
      last = at
    }
  }
})

test('慢放或视频回调持续早到、晚到时，不跳过两张原画之间的采样点', () => {
  for (const [fps, hz, speed, offset, mode, value] of [
    [24000 / 1001, 100, 0.5, 0, 'fps', 90],
    [24, 144, 1, 0.030, 'factor', 4],
    [30, 144, 1, -0.030, 'fps', 60],
  ]) {
    const clock = new FrameClock()
    const settings = { ...defaultFrames(), mode, [mode]: value }
    const target = mode === 'fps' ? value : fps * speed * value
    const pts = []
    let serial = 0, last, count = 0
    for (let tick = 0; tick < hz * 7; tick++) {
      const t = tick / hz
      if (serial / fps <= (t - offset) * speed) {
        const time = serial / fps
        pts[clock.push(time, serial++)] = time
      }
      const sample = clock.sample(t * speed, speed, settings, 1000 + t * 1000)
      if (!sample || tick < hz) continue
      const { from, to, phase } = sample
      const at = pts[from] + (pts[to] - pts[from]) * phase
      if (last != null) assert.ok(Math.abs(at - last - speed / target) < 1e-6)
      assert.ok(t * speed - at <= 0.08 + speed / target)
      last = at
      count++
    }
    assert.ok(Math.abs(count - 6 * target) <= 1)
  }
})

test('加速时区分连续回调跨两格和回调断序', () => {
  const clock = new FrameClock()
  const settings = { ...defaultFrames(), mode: 'factor', factor: 3 }
  const pts = []
  let serial = 0, last, count = 0
  for (let tick = 0; tick < 144 * 4; tick++) {
    const t = tick / 144
    if (tick % 6 === 0) {
      const ptsNow = Math.floor(serial * 1.5) / 24
      pts[clock.push(ptsNow, serial++, 1.5)] = ptsNow
    }
    const sample = clock.sample(t * 1.5, 1.5, settings, 1000 + t * 1000)
    if (!sample || tick < 144) continue
    const { from, to, phase } = sample
    const at = pts[from] + (pts[to] - pts[from]) * phase
    if (last != null) assert.ok(Math.abs(at - last - 1 / 72) < 1e-6)
    last = at
    count++
  }
  assert.ok(Math.abs(count - 3 * 108) <= 1)
  clock.push(6, serial + 1, 1.5)
  assert.equal(clock.sourceRate, 0)
})

test('掉帧、换集和跳转丢弃旧画面，损坏的设置回到默认值', () => {
  const clock = new FrameClock()
  const settings = { ...defaultFrames(), mode: 'factor' }
  clock.push(0, 1)
  clock.push(1 / 24, 2)
  for (const [time, serial] of [[0.2, 6], [0, 7], [80, 8]]) {
    clock.push(time, serial)
    const shot = clock.sample(time, 1, settings)
    assert.equal(shot.phase, 0)
    assert.equal(shot.from, shot.to)
  }
  assert.deepEqual(frameSettings({ mode: 'bad', factor: 0, fps: Infinity }), defaultFrames())
})

test('旧作品不自动开节奏优化，分析精度取原片，节奏不改目标帧率', () => {
  assert.equal(frameSettings({ mode: 'factor', factor: 3 }).cadence, 'off')
  assert.equal(frameSettings({ cadence: 'bad' }).cadence, 'off')
  assert.deepEqual(motionSize(full), { width: 960, height: 540 })
  assert.deepEqual(motionSize(hd), { width: 640, height: 360 })
  const clock = new FrameClock()
  for (const cadence of ['auto', 'strong']) {
    const settings = frameSettings({ mode: 'factor', factor: 3, cadence })
    assert.equal(settings.cadence, cadence)
    clock.reset()
    clock.push(0, 1)
    assert.equal(clock.tracksMotion(settings, 1), false)
    clock.push(1 / 24, 2)
    assert.equal(clock.tracksMotion(settings, 1), true)
    assert.equal(clock.target(settings, 1), 72)
    assert.equal(clock.tracksMotion({ ...settings, mode: 'fps', fps: 24 }, 1), false)
    clock.push(3 / 24, 3, 1.5)
    assert.equal(clock.tracksMotion(settings, 1.5), false)
    clock.push(4 / 24, 5)
    assert.equal(clock.tracksMotion(settings, 1), false)
  }
})

test('毫秒时间戳下按整倍刷新输出，连续跨格不重置，原画点仍能找到对应帧对', () => {
  for (const speed of [1, 1.5]) for (const offset of [0, 0.0001, 0.004, 0.0082]) {
    const clock = new FrameClock()
    const settings = frameSettings({ mode: 'fps', fps: 60, cadence: 'auto' })
    let count = 0, previous, endpoints = 0
    const pts = []
    for (let tick = 0; tick < 480; tick++) {
      if (tick % 5 === 0) {
        const serial = tick / 5
        const time = Math.round(Math.floor(serial * speed) * 1000 / 24) / 1000
        pts[clock.push(time, serial, speed)] = time
        if (serial > 0) assert.ok(clock.sourceRate)
      }
      const sample = clock.sample(tick / 120 * speed + offset, speed, settings, 1000 + tick * 1000 / 120)
      if (!sample || tick < 120) continue
      if (previous != null) assert.equal(tick - previous, 2)
      previous = tick
      assert.ok(pts[sample.to] > pts[sample.from])
      if (sample.phase === 0 || sample.phase === 1) endpoints++
      count++
    }
    assert.equal(count, 180)
    assert.ok(endpoints > 0)
  }
})
