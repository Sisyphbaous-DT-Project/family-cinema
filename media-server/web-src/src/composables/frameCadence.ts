import { FRAME_SLOTS, type Sample } from './frameClock'
import type { FrameGPU } from './frameGPU'
import {
  HISTORY, recordMotion, detectCadence, settleCadence, refineBoundary, rememberBackground, rememberInk,
  projectVertex, projectFragment,
} from './frameCadenceShaders'

const neutral = new Float32Array([128 / 255, 128 / 255, 0, 0])
const empty = new Float32Array(4)
const emptyProjection = new Float32Array([128 / 255, 128 / 255, 128 / 255, 0])

/** 每对输入沿轨迹更新一次；每次刷新只投影对应时间点。所有判定留在显卡上。 */
export function createCadence(gpu: FrameGPU, strong: boolean, frames: WebGLTexture[]) {
  const { gl, program, setTarget, bind, triangle, layer } = gpu
  const flow = Array.from({ length: HISTORY }, () => layer(2))
  const endpoints = Array.from({ length: FRAME_SLOTS }, () => ({
    debt: layer(2), background: layer(2),
    ink: gpu.target(Math.ceil(gl.drawingBufferWidth / 4), Math.ceil(gl.drawingBufferHeight / 4)),
  }))
  const candidate = layer(2)
  const interior = layer(2)
  const { w, h } = candidate
  const projection = gpu.target(2 * w, h)
  const record = program(recordMotion)
  const detect = program(detectCadence)
  flow.forEach((_, i) => gl.uniform1i(detect.loc('step' + i), i))
  gl.uniform1i(detect.loc('strong'), +strong)
  const count = detect.loc('count')
  const settle = program(settleCadence)
  gl.uniform1i(settle.loc('strong'), +strong)
  const refine = program(refineBoundary)
  const remember = program(rememberBackground)
  const protect = program(rememberInk)
  const project = program(projectFragment, projectVertex)
  const strength = project.loc('strength')
  let length = 0, head = 0

  function reset() {
    length = 0
    head = 0
  }

  // 调用时已绑定当前两张分析图、运动图、相机和风险图。
  function advance(from: number, to: number, a: WebGLTexture, b: WebGLTexture) {
    const prev = endpoints[from], next = endpoints[to]
    if (!length) {
      setTarget(prev.debt)
      gl.clearBufferfv(gl.COLOR, 0, neutral)
      setTarget(prev.background)
      gl.clearBufferfv(gl.COLOR, 0, empty)
      setTarget(prev.ink)
      gl.clearBufferfv(gl.COLOR, 0, empty)
    }
    head = (head + HISTORY - 1) % HISTORY
    length = Math.min(HISTORY, length + 1)
    gl.useProgram(record.p)
    setTarget(flow[head])
    triangle()

    // 收集足够的输入后才匹配。此前的端点也要显式清空，避免拖动后复用旧数据。
    if (length < 6) {
      setTarget(next.debt)
      gl.clearBufferfv(gl.COLOR, 0, neutral)
      setTarget(next.background)
      gl.clearBufferfv(gl.COLOR, 0, empty)
      setTarget(next.ink)
      gl.clearBufferfv(gl.COLOR, 0, empty)
      return false
    }
    gl.useProgram(detect.p)
    gl.uniform1i(count, length)
    flow.forEach((_, i) => bind(i, flow[(head + i) % HISTORY].t))
    setTarget(candidate)
    triangle()

    bind(0, a)
    bind(1, b)
    bind(2, candidate.t)
    bind(3, flow[head].t)
    bind(8, prev.debt.t)
    gl.useProgram(settle.p)
    setTarget(interior)
    triangle()
    gl.useProgram(refine.p)
    bind(2, interior.t)
    setTarget(next.debt)
    triangle()

    gl.useProgram(remember.p)
    bind(2, next.debt.t)
    bind(8, prev.background.t)
    setTarget(next.background)
    triangle()
    gl.useProgram(protect.p)
    bind(0, frames[from])
    bind(1, frames[to])
    bind(8, prev.ink.t)
    setTarget(next.ink)
    triangle()
    return true
  }

  function projectAt({ from, to, phase }: Sample, fps: number) {
    const a = endpoints[from], b = endpoints[to]
    setTarget(projection)
    gl.clearBufferfv(gl.COLOR, 0, emptyProjection)
    bind(9, a.debt.t)
    bind(10, b.debt.t)
    gl.useProgram(project.p)
    gl.uniform1f(project.phase, phase)
    // 慢放时限制动作中点的额外延后。倍速和声音仍由原生 video 控制。
    gl.uniform1f(strength, Math.min(1, fps / (strong ? 18 : 24)))
    gl.drawArrays(gl.POINTS, 0, w * h * 2)
    bind(11, projection.t)
    bind(12, a.background.t)
    bind(13, b.background.t)
    bind(14, b.ink.t)
  }
  return { advance, reset, projectAt }
}
