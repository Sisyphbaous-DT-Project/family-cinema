import { FrameClock } from './frameClock'
import { createFrameRenderer } from './frameRenderer'
import { createUpscaler } from './superResolution'
import type { FrameInfo, FrameSettings, Size, SuperResolutionMode } from './videoEnhancement'

interface Options {
  video: HTMLVideoElement
  sr: HTMLCanvasElement
  motion: HTMLCanvasElement
  output: Size & { factor: number }
  mode: SuperResolutionMode
  frames: FrameSettings
  failed: (effect: 'sr' | 'motion' | 'cadence', cause: unknown) => void
  report: (info: FrameInfo) => void
}

/** 只在新的视频帧到达时运行超分。插帧从已处理的相邻原帧采样，不重复跑神经网络。 */
export function framePlayback(options: Options) {
  const { video, sr, motion, mode, output, failed, report } = options
  const clock = new FrameClock()
  const supportsFrames = typeof video.requestVideoFrameCallback === 'function'
  let scaler: ReturnType<typeof createUpscaler> | undefined
  let renderer: ReturnType<typeof createFrameRenderer> | undefined
  let settings = options.frames
  let videoRequest: number | undefined
  let displayRequest: number | undefined
  let draws = 0
  let started = 0
  let running = false
  let reported = false
  const motionFailure = (err: unknown) => failed(!supportsFrames || settings.cadence === 'off' ? 'motion' : 'cadence', err)

  function pause() {
    running = false
    if (videoRequest != null) {
      if (supportsFrames) video.cancelVideoFrameCallback(videoRequest)
      else cancelAnimationFrame(videoRequest)
    }
    if (displayRequest != null) cancelAnimationFrame(displayRequest)
    videoRequest = displayRequest = undefined
    clock.reset()
    renderer?.reset()
    draws = 0
    started = 0
    reported = false
  }

  function dispose() {
    pause()
    renderer?.dispose()
    scaler?.dispose()
    renderer = undefined
    scaler = undefined
  }

  function draw(now: number) {
    if (!renderer) return
    const speed = video.playbackRate || 1
    const sample = clock.sample(video.currentTime, speed, settings, now)
    if (sample && !renderer.busy()) {
      renderer.draw(sample)
      draws++
    }
    if (!started) started = now
    if (clock.sourceRate && (now - started >= 1000 || !reported)) {
      reported = true
      const elapsed = now - started
      report({
        input: clock.sourceRate,
        target: clock.target(settings, speed),
        drawn: elapsed < 1000 ? 0 : Math.round(draws * 1000 / elapsed),
      })
      if (elapsed >= 1000) { draws = 0; started = now }
    }
  }

  function display(now: number) {
    displayRequest = undefined
    if (!running || !renderer) return
    try {
      draw(now)
      displayRequest = requestAnimationFrame(display)
    } catch (err) { motionFailure(err) }
  }

  function capture(now: number, metadata?: VideoFrameCallbackMetadata) {
    videoRequest = undefined
    if (!running) return
    if (video.readyState >= 2 && !video.seeking) {
      if (video.videoWidth !== sourceWidth || video.videoHeight !== sourceHeight) { pause(); return }
      try {
        if (renderer?.busy()) { schedule(); return }
      } catch (err) { motionFailure(err); return }
      try {
        scaler?.render()
      } catch (err) { failed('sr', err); return }
      if (renderer && metadata) {
        try {
          const slot = clock.push(metadata.mediaTime, metadata.presentedFrames, video.playbackRate)
          renderer.capture(scaler ? sr : video, slot, clock.tracksMotion(settings, video.playbackRate),
            clock.sourceRate * video.playbackRate)
          if (displayRequest == null) display(now)
        } catch (err) { motionFailure(err); return }
      }
    }
    if (running) schedule()
  }

  function schedule() {
    videoRequest = supportsFrames ? video.requestVideoFrameCallback(capture) : requestAnimationFrame(capture)
  }

  function resume() {
    if (running || video.paused || video.seeking || document.hidden) return
    running = true
    schedule()
  }

  // 静止画面也要显示正确的超分和插帧输入，尤其是暂停中拖动进度条时。
  function still() {
    try {
      scaler?.render()
    } catch (err) { failed('sr', err); return }
    if (renderer) {
      try {
        renderer.capture(scaler ? sr : video, 0)
        renderer.draw({ from: 0, to: 0, phase: 0 })
      } catch (err) { motionFailure(err) }
    }
  }

  const { videoWidth: sourceWidth, videoHeight: sourceHeight } = video
  try {
    if (mode !== 'off') scaler = createUpscaler(video, sr, mode, output)
  } catch (err) { failed('sr', err); return }

  try {
    if (settings.mode !== 'off') {
      if (!supportsFrames) throw new Error('缺少逐帧回调')
      renderer = createFrameRenderer(motion, output, { width: sourceWidth, height: sourceHeight }, settings.cadence)
    }
  } catch (err) { dispose(); motionFailure(err); return }

  return {
    pause, resume, still, dispose,
    setRate(next: FrameSettings) {
      settings = next
      pause()
      resume()
    },
  }
}
