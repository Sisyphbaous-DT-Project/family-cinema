import { FRAME_SLOTS, type Sample } from './frameClock'
import { align, blur, compose, estimate, globalMotion, guard, selectPan, sweep, track, vertex } from './frameShaders'
import type { Size } from './videoEnhancement'

export function createFrameRenderer(canvas: HTMLCanvasElement, { width, height }: Size) {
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
    const long = Math.max(width, height)
    const lod = Math.max(0, Math.round(Math.log2(long / 720)))
    const scale = 2 ** lod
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
    const target = (w: number, h: number, mip = false) => {
      const t = texture(w, h, mip ? mipCount(w, h) : 1)
      const buffer = gl.createFramebuffer()
      if (!buffer) throw new Error('无法创建帧缓冲区')
      buffers.push(buffer)
      gl.bindFramebuffer(gl.FRAMEBUFFER, buffer)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0)
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('运动缓冲区不可用')
      return { t, buffer, w, h }
    }
    const layers = Math.min(lod + 6, mipCount(width, height))
    const frames = Array.from({ length: FRAME_SLOTS }, () => texture(width, height, layers))
    const layer = (step: number) => target(Math.ceil(width / (scale * step)), Math.ceil(height / (scale * step)))
    // 镜头先按 16 像素步长粗搜，细搜同时覆盖粗解附近和零位移附近。
    const searches = [
      { scores: target(29, 19), rows: target(1, 19), result: target(1, 1) },
      { scores: target(72, 23), rows: target(1, 23), result: target(2, 1) },
    ]
    const anchors = [layer(20), layer(20)], guide = layer(8)
    // 每级交替写两张纹理。最后两级共用同一对，只把采样间距细化到一个分析像素。
    const pyramid = [32, 16, 8, 4, 2].map(step => [layer(step), layer(step)])
    // 用二次幂网格统计异常边缘。奇数边长的 mip 链可能漏算整片区域，导致不同分辨率下判断不一致。
    const region = target(256, 128, true), horizontal = target(86, 43)
    const setTarget = (out?: ReturnType<typeof target>) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, out?.buffer ?? null)
      gl.viewport(0, 0, out?.w ?? width, out?.h ?? height)
    }
    setTarget()
    const program = (fragment: string) => {
      const p = gl.createProgram()
      if (!p) throw new Error('无法创建插帧程序')
      programs.push(p)
      for (const source of [vertex, fragment]) {
        const shader = gl.createShader(source === vertex ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER)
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
      gl.uniform2f(loc('unit'), scale / width, scale / height)
      return { p, phase: loc('phase'), stride: loc('stride'), lod: loc('lod'), coarse: loc('coarse') }
    }
    const search = program(sweep), rowMin = program(selectPan), pan = program(globalMotion)
    const match = program(track), fit = program(align), flow = program(estimate)
    const inspect = program(guard), smooth = program(blur), present = program(compose)
    const check = () => {
      if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR) throw new Error('插帧绘制失败')
    }
    check()

    const triangle = () => gl.drawArrays(gl.TRIANGLES, 0, 3)
    const findCamera = (source: WebGLTexture) => {
      // 第一次没有上一层的估计，也要绑定完整纹理，且不能采样当前写入的目标。
      bind(6, source)
      for (const { scores, rows, result } of searches) {
        const coarse = result.w === 1
        gl.useProgram(search.p)
        gl.uniform1i(search.coarse, +coarse)
        gl.uniform1f(search.lod, lod + (coarse ? 4 : 1))
        setTarget(scores)
        triangle()
        gl.useProgram(rowMin.p)
        bind(2, scores.t)
        setTarget(rows)
        triangle()
        gl.useProgram(pan.p)
        gl.uniform1i(pan.coarse, +coarse)
        gl.uniform1f(pan.lod, lod + 1)
        bind(2, rows.t)
        bind(3, scores.t)
        setTarget(result)
        triangle()
        bind(6, result.t)
      }
    }

    const findAnchors = (a: WebGLTexture, b: WebGLTexture) => {
      gl.useProgram(match.p)
      gl.uniform1f(match.lod, lod + 3)
      // 先做反向，最后保留正向的原图绑定给后续各层。
      for (let i = 1; i >= 0; i--) {
        bind(0, i ? b : a)
        bind(1, i ? a : b)
        gl.uniform1f(match.stride, i ? -1 : 1)
        setTarget(anchors[i])
        triangle()
      }
      gl.useProgram(fit.p)
      bind(3, anchors[0].t)
      bind(4, anchors[1].t)
      setTarget(guide)
      triangle()
      bind(4, guide.t)
    }

    const iterations = [3, 3, 4, 3, 2, 2]
    const findMotion = (source: WebGLTexture) => {
      let field = source
      gl.useProgram(flow.p)
      for (let i = 0; i < iterations.length; i++) {
        const level = iterations.length - 1 - i
        const pair = pyramid[Math.min(i, pyramid.length - 1)]
        gl.uniform1f(flow.lod, lod + level)
        gl.uniform1f(flow.stride, 2 ** level)
        for (let j = 0; j < iterations[i]; j++) {
          const next = field === pair[0].t ? pair[1] : pair[0]
          bind(2, field)
          setTarget(next)
          gl.uniform1i(flow.coarse, i === 0 && j === 0 ? 1 : 0)
          triangle()
          field = next.t
        }
        if (level === 3) bind(3, field) // 留住大轮廓，供后面的形变检查使用
      }
      return field
    }

    // 从同一张中间运动图反查任意时刻，不按目标倍数重建运动场。
    const prepare = (a: WebGLTexture, b: WebGLTexture) => {
      bind(0, a)
      bind(1, b)
      findCamera(a)
      findAnchors(a, b)
      const field = findMotion(a)
      gl.useProgram(inspect.p)
      gl.uniform1f(inspect.lod, lod)
      setTarget(region)
      bind(2, field)
      triangle()

      const radius = long / scale * 0.033
      gl.useProgram(smooth.p)
      setTarget(horizontal)
      bind(2, region.t)
      gl.generateMipmap(gl.TEXTURE_2D)
      gl.uniform1f(smooth.stride, radius)
      triangle()
      setTarget(region)
      bind(2, horizontal.t)
      gl.uniform1f(smooth.stride, -radius)
      triangle()
      setTarget()
      bind(7, region.t)
      gl.generateMipmap(gl.TEXTURE_2D)
      return field
    }

    let field = frames[0], readyFrom = -1, readyTo = -1
    let first = true, firstPair = true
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
        if (slot === readyFrom || slot === readyTo) readyFrom = -1
      },
      draw({ from, to, phase }: Sample) {
        if (phase > 0 && phase < 1 && (readyFrom !== from || readyTo !== to)) {
          field = prepare(frames[from], frames[to])
          readyFrom = from
          readyTo = to
          if (firstPair) { check(); firstPair = false }
        }
        setTarget()
        bind(0, frames[from])
        bind(1, frames[to])
        bind(5, field)
        bind(6, searches[1].result.t)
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
