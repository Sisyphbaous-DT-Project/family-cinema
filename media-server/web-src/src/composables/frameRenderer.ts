import { FRAME_SLOTS, type Sample } from './frameClock'
import { compose, consensus, coverage, dominant, estimate, project, tally, vertex } from './frameShaders'
import type { Size } from './videoEnhancement'

export function createFrameRenderer(canvas: HTMLCanvasElement, { width, height }: Size) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false })
  if (!gl || gl.isContextLost()) throw new Error('WebGL2 不可用')
  const textures: WebGLTexture[] = []
  const programs: WebGLProgram[] = []
  const buffers: WebGLFramebuffer[] = []
  const depth = gl.createRenderbuffer()
  const pending: WebGLSync[] = []

  function dispose() {
    if (!gl) return
    gl.useProgram(null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    textures.forEach(texture => gl.deleteTexture(texture))
    programs.forEach(program => gl.deleteProgram(program))
    buffers.forEach(buffer => gl.deleteFramebuffer(buffer))
    pending.forEach(sync => gl.deleteSync(sync))
    pending.length = 0
    gl.deleteRenderbuffer(depth)
    canvas.width = canvas.height = 1
  }

  try {
    if (!depth) throw new Error('无法创建运动缓冲区')
    canvas.width = width
    canvas.height = height
    // RG 通道以半个分析像素为单位保存有符号位移，写入抖动会让直线来回跳。
    gl.disable(gl.DITHER)
    const long = Math.max(width, height)
    const lod = Math.max(0, Math.round(Math.log2(long / 720)))
    const grid = 4 * 2 ** lod
    const cols = Math.ceil(width / grid), rows = Math.ceil(height / grid)
    const mipCount = (w: number, h: number) => 1 + Math.floor(Math.log2(Math.max(w, h)))
    const bind = (unit: number, t: WebGLTexture | null) => {
      gl.activeTexture(gl.TEXTURE0 + unit)
      gl.bindTexture(gl.TEXTURE_2D, t)
    }
    const texture = (w: number, h: number, levels: number) => {
      const t = gl.createTexture()
      if (!t) throw new Error('无法创建帧纹理')
      textures.push(t)
      bind(0, t)
      gl.texStorage2D(gl.TEXTURE_2D, levels, gl.RGBA8, w, h)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, levels - 1)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, levels === 1 ? gl.LINEAR : gl.LINEAR_MIPMAP_NEAREST)
      return t
    }
    const target = (w: number, h: number, mip = false, z = false) => {
      const t = texture(w, h, mip ? mipCount(w, h) : 1)
      const buffer = gl.createFramebuffer()
      if (!buffer) throw new Error('无法创建帧缓冲区')
      buffers.push(buffer)
      gl.bindFramebuffer(gl.FRAMEBUFFER, buffer)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0)
      if (z) {
        gl.bindRenderbuffer(gl.RENDERBUFFER, depth)
        gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, w, h)
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth)
      }
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('运动缓冲区不可用')
      return { t, buffer, w, h }
    }
    const layers = Math.min(lod + 4, mipCount(width, height))
    const frames = Array.from({ length: FRAME_SLOTS }, () => texture(width, height, layers))
    const pyramid = [8, 4, 2].map(s => target(Math.ceil(cols / s), Math.ceil(rows / s)))
    const forward = target(cols, rows, true), backward = target(cols, rows)
    // 对应着色器的 16 × 9 个投票点。全局位移和场景统计各占一个像素。
    const votes = target(16 * 9, 1)
    const region = target(Math.ceil(cols / 2), Math.ceil(rows / 2))
    const camera = target(2, 1)
    const projected = target(2 * cols, 2 * rows, false, true)
    const setTarget = (out?: typeof projected) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, out?.buffer ?? null)
      gl.viewport(0, 0, out?.w ?? width, out?.h ?? height)
    }
    setTarget()
    const program = (fragment: string, vs = vertex) => {
      const p = gl.createProgram()
      if (!p) throw new Error('无法创建插帧程序')
      programs.push(p)
      for (const source of [vs, fragment]) {
        const shader = gl.createShader(source === vs ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER)
        if (!shader) throw new Error('无法创建着色器')
        gl.shaderSource(shader, source)
        gl.compileShader(shader)
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
          const reason = gl.getShaderInfoLog(shader)
          gl.deleteShader(shader)
          throw new Error(reason || '插帧编译失败')
        }
        gl.attachShader(p, shader)
        gl.deleteShader(shader)
      }
      gl.linkProgram(p)
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || '插帧链接失败')
      gl.useProgram(p)
      const loc = (s: string) => gl.getUniformLocation(p, s)
      const names = ['earlier', 'later', 'parent', 'forwardField', 'reverseField', 'vectors', 'camera', 'region']
      names.forEach((name, i) => gl.uniform1i(loc(name), i))
      gl.uniform2f(loc('unit'), 2 ** lod / width, 2 ** lod / height)
      return { p, phase: loc('phase'), stride: loc('stride'), lod: loc('lod'), coarse: loc('coarse') }
    }
    const flow = program(estimate)
    const warp = program(coverage, project)
    const ballot = program(tally)
    const local = program(consensus)
    const pan = program(dominant)
    const present = program(compose)
    const check = () => {
      if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error('插帧绘制失败')
    }
    check()

    const triangle = () => gl.drawArrays(gl.TRIANGLES, 0, 3)
    const analyse = (a: number, b: number, result: typeof projected) => {
      bind(0, frames[a])
      bind(1, frames[b])
      gl.useProgram(flow.p)
      for (let i = 0; i <= pyramid.length; i++) {
        const level = pyramid.length - i
        bind(2, i ? pyramid[i - 1].t : frames[a])
        setTarget(pyramid[i] ?? result)
        gl.uniform1f(flow.stride, 2 ** level)
        gl.uniform1f(flow.lod, lod + level)
        gl.uniform1i(flow.coarse, i === 0 ? 1 : 0)
        triangle()
      }
    }
    // 一对输入只求解一次。目标帧率越高，越多的中间帧可以共享两张运动场。
    const prepare = (from: number, to: number) => {
      analyse(to, from, backward)
      analyse(from, to, forward)
      setTarget()
      bind(3, forward.t)
      gl.generateMipmap(gl.TEXTURE_2D)
      setTarget(votes)
      gl.useProgram(ballot.p)
      triangle()
      bind(2, votes.t)
      bind(4, backward.t)
      setTarget(camera)
      gl.useProgram(pan.p)
      triangle()
      setTarget(region)
      gl.useProgram(local.p)
      triangle()
    }
    let ready = -1
    let first = true
    let firstProjection = true
    return {
      // WebGL 指令异步执行。最多允许两帧在途，超时立即返回，不阻塞解码和交互。
      busy() {
        if (pending.length < 2) return false
        const state = gl.clientWaitSync(pending[0], 0, 0)
        if (state === gl.TIMEOUT_EXPIRED) return true
        if (state === gl.WAIT_FAILED) throw new Error('插帧同步失败')
        gl.deleteSync(pending.shift()!)
        return false
      },
      capture(source: HTMLCanvasElement | HTMLVideoElement, slot: number) {
        bind(0, frames[slot])
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source)
        gl.generateMipmap(gl.TEXTURE_2D)
        if (slot === ready || slot === (ready + 1) % FRAME_SLOTS) ready = -1
      },
      draw({ from, to, phase }: Sample) {
        if (phase > 0 && phase < 1) {
          if (ready !== from) {
            prepare(from, to)
            ready = from
          }
          bind(3, forward.t)
          bind(4, backward.t)
          setTarget(projected)
          gl.enable(gl.DEPTH_TEST)
          gl.clearColor(128 / 255, 128 / 255, 1, 0)
          gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
          gl.useProgram(warp.p)
          gl.uniform1f(warp.phase, phase)
          gl.drawArrays(gl.POINTS, 0, 2 * cols * rows)
          gl.disable(gl.DEPTH_TEST)
          if (firstProjection) { check(); firstProjection = false }
        }
        setTarget()
        bind(0, frames[from])
        bind(1, frames[to])
        bind(3, forward.t)
        bind(4, backward.t)
        bind(5, projected.t)
        bind(6, camera.t)
        bind(7, region.t)
        gl.useProgram(present.p)
        gl.uniform1f(present.phase, phase)
        triangle()
        if (first) { check(); first = false }
        if (pending.length < 2) {
          const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
          if (sync) pending.push(sync)
        }
      },
      dispose,
    }
  } catch (error) {
    dispose()
    throw error
  }
}
