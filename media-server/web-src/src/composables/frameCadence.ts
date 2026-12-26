import { FRAME_SLOTS, type Sample } from './frameClock'
import type { FrameGPU } from './frameGPU'
import {
  HISTORY, recordMotion, detectCadence, settleCadence, smoothCadence, rememberInk,
} from './frameCadenceShaders'

const neutral = new Float32Array([128 / 255, 128 / 255, 128 / 255, 0])
const empty = new Float32Array(4)

/** 只在输入更新时估计节奏和连续位移，显示时直接按相位插值。 */
export function createCadence(gpu: FrameGPU, strong: boolean, frames: WebGLTexture[]) {
  const { gl, program, setTarget, bind, triangle, layer } = gpu
  const flow = Array.from({ length: HISTORY }, () => layer(2))
  const endpoints = Array.from({ length: FRAME_SLOTS }, () => ({
    debt: layer(2), offset: layer(6),
    ink: gpu.target(Math.ceil(gl.drawingBufferWidth / 4), Math.ceil(gl.drawingBufferHeight / 4)),
  }))
  const candidate = layer(2)
  const horizontal = gpu.target(endpoints[0].offset.w, candidate.h)
  const record = program(recordMotion)
  const detect = program(detectCadence)
  flow.forEach((_, i) => gl.uniform1i(detect.loc('step' + i), i))
  gl.uniform1i(detect.loc('strong'), +strong)
  const count = detect.loc('count')
  const settle = program(settleCadence)
  gl.uniform1i(settle.loc('strong'), +strong)
  const smooth = program(smoothCadence)
  const protect = program(rememberInk)
  let length = 0, head = 0

  function reset() {
    length = 0
    head = 0
  }

  function clear(slot: number) {
    const { debt, offset, ink } = endpoints[slot]
    for (const field of [debt, offset, ink]) {
      setTarget(field)
      gl.clearBufferfv(gl.COLOR, 0, field === ink ? empty : neutral)
    }
  }

  // 调用时已绑定当前两张分析图、运动图、相机、风险图和活动图。
  function advance(from: number, to: number, a: WebGLTexture, b: WebGLTexture, camera: WebGLTexture) {
    const prev = endpoints[from], next = endpoints[to]
    if (!length) clear(from)
    head = (head + HISTORY - 1) % HISTORY
    length = Math.min(HISTORY, length + 1)
    gl.useProgram(record.p)
    setTarget(flow[head])
    triangle()

    // 收集足够的输入后才匹配。此前的端点也要显式清空，避免拖动后复用旧数据。
    if (length < 6) {
      clear(to)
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
    setTarget(next.debt)
    triangle()

    gl.useProgram(smooth.p)
    bind(8, prev.offset.t)
    bind(2, next.debt.t)
    setTarget(horizontal)
    gl.uniform1f(smooth.stride, 1)
    triangle()
    bind(2, horizontal.t)
    setTarget(next.offset)
    gl.uniform1f(smooth.stride, -1)
    triangle()
    gl.useProgram(protect.p)
    bind(2, next.offset.t)
    bind(0, frames[from])
    bind(1, frames[to])
    bind(6, camera)
    bind(8, prev.ink.t)
    bind(9, prev.offset.t)
    setTarget(next.ink)
    triangle()
    return true
  }

  function bindOffsets({ from, to, phase }: Sample, fps: number) {
    bind(9, endpoints[from].offset.t)
    bind(10, endpoints[to].offset.t)
    bind(11, endpoints[phase <= 0 ? from : to].ink.t)
    // 慢放时限制动作中点的额外延后。倍速和声音仍由原生 video 控制。
    return Math.min(1, fps / (strong ? 18 : 24))
  }
  return { advance, reset, bindOffsets }
}
