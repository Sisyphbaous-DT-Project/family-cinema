import { FRAME_SLOTS, type Sample } from './frameClock'
import { createFrameGPU } from './frameGPU'
import { createCadence } from './frameCadence'
import { correction } from './frameCadenceShaders'
import { assess, continuity, observe } from './frameContourShaders'
import { align, blur, compose, estimate, globalMotion, guard, reduceFrame, selectPan, sweep, track } from './frameShaders'
import { motionSize, type CadenceMode, type Size } from './videoEnhancement'

export function createFrameRenderer(canvas: HTMLCanvasElement, output: Size, original = output, mode: CadenceMode = 'off') {
  const { width, height } = output
  const analysis = motionSize(original)
  const gpu = createFrameGPU(canvas, output, analysis)
  const { gl, bind, setTarget, program, target, texture, layer, triangle, check, dispose } = gpu
  try {
    const reduced = analysis.width !== width || analysis.height !== height
    const frames = Array.from({ length: FRAME_SLOTS }, () => texture(width, height, reduced ? 1 :
      Math.min(6, 1 + Math.floor(Math.log2(Math.max(width, height))))))
    const cadence = mode !== 'off' ? createCadence(gpu, mode === 'strong', frames) : null
    // 此时可能还在显示上一对。共用搜索金字塔，仅保留最终结果。
    const pairs = Array.from({ length: cadence ? 2 : 1 }, () => ({
      from: -1, to: -1, rate: 0, camera: target(2, 1), region: target(256, 128, true), vectors: layer(2),
      stableFlow: layer(6), observations: layer(2), quality: target(128, 64, 5),
    }))
    type Pair = typeof pairs[number]
    let write = 0, previous = -1
    let first = true, firstPair = true, firstRetimed = true
    // 镜头先按 16 像素步长粗搜，细搜同时覆盖粗解附近和零位移附近。
    const searches = [
      { scores: target(29, 19), rows: target(1, 19), result: target(1, 1) },
      { scores: target(72, 23), rows: target(1, 23), result: pairs[0].camera },
    ]
    const anchors = [layer(20), layer(20)], guide = layer(8)
    // 最后两级共用中间缓冲，最后一遍直接写入待显示帧对的位移图。
    const pyramid = [32, 16, 8, 4, 2].map(step => [layer(step), layer(step)])
    // 用二次幂网格统计异常边缘。奇数边长的 mip 链可能漏算整片区域，导致不同分辨率下判断不一致。
    const horizontal = target(86, 43)
    const search = program(sweep), rowMin = program(selectPan), pan = program(globalMotion)
    const match = program(track), fit = program(align), flow = program(estimate)
    const measure = program(observe)
    const stabilize = program(continuity), assessFit = program(assess)
    const inspect = program(guard), smooth = program(blur), present = program(compose())
    const retimed = cadence ? program(compose(correction)) : null
    const strength = retimed?.loc('strength') ?? null
    check()

    // 同一对只缩小一次。总是先保住上次的后一张，另一张留给新帧。
    const down = reduced ? program(reduceFrame) : null
    const inputs = reduced ? [0, 1].map(() => ({ ...target(analysis.width, analysis.height, 6), slot: -1 })) : []
    function source(slot: number, keep: number) {
      if (!down) return frames[slot]
      const cached = inputs.find(input => input.slot === slot)
      if (cached) return cached.t
      const out = inputs.find(input => input.slot !== keep)!
      bind(0, frames[slot])
      setTarget(out)
      gl.useProgram(down.p)
      triangle()
      bind(0, out.t)
      gl.generateMipmap(gl.TEXTURE_2D)
      out.slot = slot
      return out.t
    }

    const findCamera = (source: WebGLTexture) => {
      // 第一次没有上一层的估计，也要绑定完整纹理，且不能采样当前写入的目标。
      bind(6, source)
      for (const { scores, rows, result } of searches) {
        const coarse = result.w === 1
        gl.useProgram(search.p)
        gl.uniform1i(search.coarse, +coarse)
        gl.uniform1f(search.lod, coarse ? 4 : 1)
        setTarget(scores)
        triangle()
        gl.useProgram(rowMin.p)
        bind(2, scores.t)
        setTarget(rows)
        triangle()
        gl.useProgram(pan.p)
        gl.uniform1i(pan.coarse, +coarse)
        gl.uniform1f(pan.lod, 1)
        bind(2, rows.t)
        bind(3, scores.t)
        setTarget(result)
        triangle()
        bind(6, result.t)
      }
    }

    const findAnchors = (a: WebGLTexture, b: WebGLTexture) => {
      gl.useProgram(match.p)
      gl.uniform1f(match.lod, 3)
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
    const findMotion = (source: WebGLTexture, final: Pair) => {
      let field = source
      gl.useProgram(flow.p)
      for (let i = 0; i < iterations.length; i++) {
        const level = iterations.length - 1 - i
        const pair = pyramid[Math.min(i, pyramid.length - 1)]
        gl.uniform1f(flow.lod, level)
        gl.uniform1f(flow.stride, 2 ** level)
        for (let j = 0; j < iterations[i]; j++) {
          const next = level === 0 && j === iterations[i] - 1 ? final.vectors :
            field === pair[0].t ? pair[1] : pair[0]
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
    const prepare = (from: number, to: number, trackRate = 0) => {
      const pair = pairs[write]
      write = (write + 1) % pairs.length
      const { region, camera } = pair
      searches[1].result = camera
      const a = source(from, to), b = source(to, from)
      bind(0, a)
      bind(1, b)
      findCamera(a)
      findAnchors(a, b)
      const field = findMotion(a, pair)
      gl.useProgram(inspect.p)
      gl.uniform1f(inspect.lod, 0)
      setTarget(region)
      bind(2, field)
      triangle()

      // 轮廓与配准证据只按输入帧对计算，多次刷新和切换输出帧率都可复用。
      gl.useProgram(measure.p)
      setTarget(pair.observations)
      triangle()
      gl.useProgram(stabilize.p)
      bind(2, pair.observations.t)
      setTarget(pair.stableFlow)
      triangle()
      gl.useProgram(assessFit.p)
      bind(2, pair.stableFlow.t)
      setTarget(pair.quality)
      triangle()
      setTarget()
      bind(14, pair.quality.t)
      gl.generateMipmap(gl.TEXTURE_2D)

      const radius = Math.max(analysis.width, analysis.height) * 0.033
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
      pair.from = from
      pair.to = to
      pair.rate = 0
      if (cadence && trackRate) {
        bind(13, pair.observations.t)
        bind(5, field)
        if (cadence.advance(from, to, a, b, camera.t)) pair.rate = trackRate
      }
      if (firstPair) { check(); firstPair = false }
      return pair
    }

    function reset() {
      previous = -1
      cadence?.reset()
      for (const pair of pairs) pair.from = -1
      for (const input of inputs) input.slot = -1
    }
    let skipAnalysis = 0
    return {
      reset,
      busy() {
        const busy = gpu.busy()
        // 两帧仍在途时，让普通插帧先恢复。后续只用连续新输入重建节奏证据。
        if (busy && cadence) {
          skipAnalysis = 12
          cadence.reset()
          for (const pair of pairs) pair.rate = 0
        }
        return busy
      },
      capture(image: HTMLCanvasElement | HTMLVideoElement, slot: number, continuous = false, rate = 0) {
        if (!continuous && cadence) reset()
        bind(0, frames[slot])
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, image)
        if (!reduced) gl.generateMipmap(gl.TEXTURE_2D)
        for (const input of inputs) if (slot === input.slot) input.slot = -1
        for (const pair of pairs) if (slot === pair.from || slot === pair.to) pair.from = -1
        if (cadence && previous >= 0 && continuous) {
          if (skipAnalysis > 0) skipAnalysis--
          else {
            prepare(previous, slot, rate)
            gpu.fence()
          }
        }
        previous = slot
      },
      draw(sample: Sample) {
        const { from, to, phase } = sample
        const cached = pairs.find(p => p.from === from && p.to === to)
        const pair = cached ?? (phase > 0 && phase < 1 ? prepare(from, to) : pairs[0])
        bind(0, frames[from])
        bind(1, frames[to])
        bind(5, pair.vectors.t)
        bind(6, pair.camera.t)
        bind(7, pair.region.t)
        bind(12, pair.stableFlow.t)
        bind(13, pair.observations.t)
        bind(14, pair.quality.t)
        const shader = retimed && cached?.rate ? retimed : present
        setTarget()
        gl.useProgram(shader.p)
        if (cadence && shader === retimed) gl.uniform1f(strength, cadence.bindOffsets(sample, pair.rate))
        gl.uniform1f(shader.phase, phase)
        triangle()
        if (first || (shader === retimed && firstRetimed)) {
          check()
          first = false
          if (shader === retimed) firstRetimed = false
        }
        gpu.fence()
      },
      dispose,
    }
  } catch (error) {
    dispose()
    throw error
  }
}
