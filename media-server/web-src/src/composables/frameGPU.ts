import { vertex } from './frameShaders'
import type { Size } from './videoEnhancement'

export type FrameGPU = ReturnType<typeof createFrameGPU>

// 一个会话独占自己的资源。节奏着色器编译或分配失败时，调用方可以完整释放再回退。
export function createFrameGPU(canvas: HTMLCanvasElement, { width, height }: Size, analysis: Size) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false })
  if (!gl || gl.isContextLost()) throw new Error('WebGL2 不可用')
  const textures: WebGLTexture[] = []
  const programs: WebGLProgram[] = []
  const buffers: WebGLFramebuffer[] = []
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
    canvas.width = canvas.height = 1
  }

  try {
    canvas.width = width
    canvas.height = height
    // 位移的整数和小数分别写入 RGBA8。颜色抖动会让直线来回跳。
    gl.disable(gl.DITHER)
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
    const target = (w: number, h: number, mip: boolean | number = false) => {
      const levels = typeof mip === 'number' ? Math.min(mip, mipCount(w, h)) : mip ? mipCount(w, h) : 1
      const t = texture(w, h, levels)
      const buffer = gl.createFramebuffer()
      if (!buffer) throw new Error('无法创建帧缓冲区')
      buffers.push(buffer)
      gl.bindFramebuffer(gl.FRAMEBUFFER, buffer)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0)
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('运动缓冲区不可用')
      return { t, buffer, w, h }
    }
    const layer = (step: number) => target(Math.ceil(analysis.width / step), Math.ceil(analysis.height / step))
    const setTarget = (out?: ReturnType<typeof target>) => {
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
      const names = ['earlier', 'later', 'parent', 'forwardField', 'reverseField', 'vectors', 'camera', 'region',
        'previous', 'debtA', 'debtB', 'projection', 'backgroundA', 'backgroundB', 'ink']
      names.forEach((name, i) => gl.uniform1i(loc(name), i))
      gl.uniform2f(loc('unit'), 1 / analysis.width, 1 / analysis.height)
      return { p, loc, phase: loc('phase'), stride: loc('stride'), lod: loc('lod'), coarse: loc('coarse') }
    }
    const check = () => {
      if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error('插帧绘制失败')
    }
    const triangle = () => gl.drawArrays(gl.TRIANGLES, 0, 3)
    const fence = () => {
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
      if (sync) {
        // 暂停中连续跳转会直接画静帧，不经过 busy。只需保留最新两个完成标记。
        if (pending.length === 2) gl.deleteSync(pending.shift()!)
        pending.push(sync)
      }
    }
    const busy = () => {
      while (pending.length) {
        const state = gl.clientWaitSync(pending[0], 0, 0)
        if (state === gl.TIMEOUT_EXPIRED) return pending.length >= 2
        if (state === gl.WAIT_FAILED) throw new Error('插帧同步失败')
        gl.deleteSync(pending.shift()!)
      }
      return false
    }
    return { gl, bind, texture, target, layer, setTarget, program, triangle, check, busy, fence, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}
