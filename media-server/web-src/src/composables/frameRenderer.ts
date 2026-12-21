import { FRAME_SLOTS, type Sample } from './frameClock'
import { compose, estimate, vertex } from './frameShaders'
import type { Size } from './videoEnhancement'

export function createFrameRenderer(canvas: HTMLCanvasElement, { width, height }: Size) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false })
  if (!gl || gl.isContextLost()) throw new Error('WebGL2 不可用')
  const textures: WebGLTexture[] = []
  const programs: WebGLProgram[] = []
  const framebuffer = gl.createFramebuffer()

  function dispose() {
    if (!gl) return
    gl.useProgram(null)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    textures.forEach(texture => gl.deleteTexture(texture))
    programs.forEach(program => gl.deleteProgram(program))
    gl.deleteFramebuffer(framebuffer)
    canvas.width = canvas.height = 1
  }

  // 每个纹理都限定在自身边缘，避免平移时从画面另一端采样。
  function texture(ctx: WebGL2RenderingContext, w: number, h: number, levels: number) {
    const t = ctx.createTexture()
    if (!t) throw new Error('无法创建帧纹理')
    textures.push(t)
    ctx.bindTexture(ctx.TEXTURE_2D, t)
    ctx.texStorage2D(ctx.TEXTURE_2D, levels, ctx.RGBA8, w, h)
    ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MAX_LEVEL, levels - 1)
    ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_S, ctx.CLAMP_TO_EDGE)
    ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_WRAP_T, ctx.CLAMP_TO_EDGE)
    ctx.texParameteri(ctx.TEXTURE_2D, ctx.TEXTURE_MIN_FILTER, ctx.LINEAR_MIPMAP_NEAREST)
    return t
  }

  try {
    if (!framebuffer) throw new Error('无法创建运动缓冲区')
    canvas.width = width
    canvas.height = height
    const long = Math.max(width, height)
    const lod = Math.max(0, Math.round(Math.log2(long / 720)))
    const grid = 4 * 2 ** lod
    const cols = Math.ceil(width / grid), rows = Math.ceil(height / grid)
    const layers = Math.min(lod + 4, 1 + Math.floor(Math.log2(long)))
    const frames = Array.from({ length: FRAME_SLOTS }, () => texture(gl, width, height, layers))
    const vectors = texture(gl, cols, rows, 1 + Math.floor(Math.log2(Math.max(cols, rows))))
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, vectors, 0)
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('运动缓冲区不可用')
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)

    const program = (fragment: string) => {
      const p = gl.createProgram()
      if (!p) throw new Error('无法创建插帧程序')
      programs.push(p)
      for (const source of [vertex, fragment]) {
        const shader = gl.createShader(source === vertex ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER)
        if (!shader) throw new Error('无法创建着色器')
        gl.shaderSource(shader, source)
        gl.compileShader(shader)
        gl.attachShader(p, shader)
        gl.deleteShader(shader)
      }
      gl.linkProgram(p)
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || '插帧编译失败')
      gl.useProgram(p)
      gl.uniform1i(gl.getUniformLocation(p, 'earlier'), 0)
      gl.uniform1i(gl.getUniformLocation(p, 'later'), 1)
      gl.uniform2f(gl.getUniformLocation(p, 'unit'), 2 ** lod / width, 2 ** lod / height)
      return p
    }
    const flow = program(estimate)
    gl.uniform1f(gl.getUniformLocation(flow, 'baseLevel'), lod)
    const present = program(compose)
    gl.uniform1i(gl.getUniformLocation(present, 'vectors'), 2)
    const phaseLocation = gl.getUniformLocation(present, 'phase')
    const check = () => {
      if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error('插帧绘制失败')
    }
    check()

    const bind = (unit: number, t: WebGLTexture | null) => {
      gl.activeTexture(gl.TEXTURE0 + unit)
      gl.bindTexture(gl.TEXTURE_2D, t)
    }
    let ready = -1
    let first = true
    return {
      capture(source: HTMLCanvasElement | HTMLVideoElement, slot: number) {
        bind(0, frames[slot])
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source)
        gl.generateMipmap(gl.TEXTURE_2D)
        if (slot === ready || slot === (ready + 1) % FRAME_SLOTS) ready = -1
      },
      draw({ from, to, phase }: Sample) {
        bind(0, frames[from])
        bind(1, frames[to])
        // 同一对原帧无论要补多少张，都只估计一次运动。
        if (phase > 0 && phase < 1 && ready !== from) {
          bind(2, null)
          gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
          gl.viewport(0, 0, cols, rows)
          gl.useProgram(flow)
          gl.drawArrays(gl.TRIANGLES, 0, 3)
          gl.bindFramebuffer(gl.FRAMEBUFFER, null)
          bind(2, vectors)
          gl.generateMipmap(gl.TEXTURE_2D)
          ready = from
        }
        bind(2, vectors)
        gl.viewport(0, 0, width, height)
        gl.useProgram(present)
        gl.uniform1f(phaseLocation, phase)
        gl.drawArrays(gl.TRIANGLES, 0, 3)
        if (first) { check(); first = false }
      },
      dispose,
    }
  } catch (error) {
    dispose()
    throw error
  }
}
