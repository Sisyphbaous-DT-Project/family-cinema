import { onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch, type Ref } from 'vue'
import { readJSON, writeJSON } from './storage'
import { toast } from './snackbar'
import { framePlayback } from './framePlayback'
import { playerPrefs } from './playerPrefs'
import {
  defaultFrames, frameSettings, pictureSize, resolutionPlan,
  type FrameInfo, type FrameSettings, type OutputSize, type PictureInfo, type SuperResolutionMode,
} from './videoEnhancement'

const MODE_KEY = 'player-super-resolution'
const OPTIONS_KEY = 'player-video-enhancement'
type Preferences = { target: OutputSize; frames: FrameSettings }

export function useSuperResolution(
  video: Ref<HTMLVideoElement | undefined>,
  sr: Ref<HTMLCanvasElement | undefined>,
  motion: Ref<HTMLCanvasElement | undefined>,
  seriesKey: () => string,
  ready: () => boolean,
) {
  const mode = ref<SuperResolutionMode>('off')
  const target = ref<OutputSize>('auto')
  const frames = ref(defaultFrames())
  const picture = shallowRef<PictureInfo>()
  const meter = shallowRef<FrameInfo>()
  const sourceRate = ref(0)
  const srActive = ref(false)
  const motionActive = ref(false)
  const srFailed = ref(false)
  const motionFailed = ref(false)
  const cadenceFailed = ref(false)
  let session: ReturnType<typeof framePlayback>
  let key = ''
  let resizeTimer: ReturnType<typeof setTimeout> | undefined
  let startFrame: number | undefined
  let observer: ResizeObserver | undefined
  let density: MediaQueryList | undefined
  let probe: number | undefined

  // 即使两项增强都关闭，也用一小段视频时间戳测量片源帧率，不开画布，不受倍速影响。
  function probeRate() {
    const v = video.value
    if (!v?.requestVideoFrameCallback || v.paused || v.seeking || document.hidden) return
    if (probe != null) v.cancelVideoFrameCallback(probe)
    let first: VideoFrameCallbackMetadata | undefined
    const sample: VideoFrameRequestCallback = (_, data) => {
      probe = undefined
      if (v.seeking || v.paused || document.hidden) return
      first ??= data
      const count = data.presentedFrames - first.presentedFrames
      const duration = data.mediaTime - first.mediaTime
      if (count >= 2 && duration > 0) {
        sourceRate.value = count / duration
        if (count >= 12) return
      }
      probe = v.requestVideoFrameCallback(sample)
    }
    probe = v.requestVideoFrameCallback(sample)
  }

  function save() {
    const modes = readJSON<Record<string, SuperResolutionMode>>(MODE_KEY, {}) || {}
    const prefs = readJSON<Record<string, Preferences>>(OPTIONS_KEY, {}) || {}
    modes[seriesKey()] = mode.value
    prefs[seriesKey()] = { target: target.value, frames: frames.value }
    writeJSON(MODE_KEY, modes)
    writeJSON(OPTIONS_KEY, prefs)
  }

  function pause() {
    if (startFrame != null) cancelAnimationFrame(startFrame)
    startFrame = undefined
    session?.pause()
  }

  function release() {
    pause()
    session?.dispose()
    session = undefined
    key = ''
    srActive.value = motionActive.value = false
    meter.value = undefined
  }

  function stop() {
    clearTimeout(resizeTimer)
    if (probe != null) video.value?.cancelVideoFrameCallback(probe)
    probe = undefined
    sourceRate.value = 0
    release()
    srFailed.value = motionFailed.value = false
    cadenceFailed.value = false
    picture.value = undefined
  }

  function failed(effect: 'sr' | 'motion' | 'cadence', cause: unknown) {
    console.warn('视频增强已回退', effect, cause)
    if (effect === 'cadence') {
      cadenceFailed.value = true
      toast('此设备或片源暂时无法优化动画节奏')
    } else if (effect === 'sr') {
      srFailed.value = true
      toast('当前设备或片源无法超分，已恢复原始分辨率')
    } else {
      cadenceFailed.value = false
      motionFailed.value = true
      toast('当前设备或片源无法插帧，已恢复原帧率')
    }
    release()
    scheduleStart()
  }

  function measure() {
    const v = video.value
    if (!v?.videoWidth || !v.videoHeight || !v.clientWidth || !v.clientHeight) return
    const dpr = window.devicePixelRatio || 1
    const source = { width: v.videoWidth, height: v.videoHeight }
    const box = { width: Math.round(v.clientWidth * dpr), height: Math.round(v.clientHeight * dpr) }
    const actual = pictureSize(source, box, playerPrefs.fit)
    const output = srActive.value && sr.value ? { width: sr.value.width, height: sr.value.height } : null
    picture.value = { source, picture: playerPrefs.fit === 'cover' ? box : actual, output }
    return resolutionPlan(source, actual, srFailed.value ? 'off' : mode.value, target.value)
  }

  function sync() {
    const v = video.value
    const output = measure()
    if (!ready() || !v || !output || v.readyState < 2 || v.seeking || document.hidden ||
        document.pictureInPictureElement === v || !sr.value || !motion.value) return
    const model = srFailed.value ? 'off' : mode.value
    const interpolation = motionFailed.value ? defaultFrames() : { ...frames.value }
    if (cadenceFailed.value) interpolation.cadence = 'off'
    const enabled = interpolation.mode !== 'off'
    if (model === 'off' && !enabled) {
      release()
      measure()
      return
    }
    const signature = [v.videoWidth, v.videoHeight, model, output.width, output.height, output.factor,
      enabled, enabled ? interpolation.cadence : 'off'].join('/')
    if (key === signature && session) {
      session.resume()
      return
    }
    release()
    const current = framePlayback({
      video: v, sr: sr.value, motion: motion.value, mode: model, output, frames: interpolation,
      failed, report: (info) => { meter.value = info },
    })
    if (!current) return
    session = current
    current.still()
    if (session !== current) return
    key = signature
    srActive.value = model !== 'off'
    motionActive.value = enabled
    measure()
    current.resume()
  }

  function scheduleStart() {
    if (!ready() || startFrame != null || document.hidden) return
    startFrame = requestAnimationFrame(() => {
      startFrame = undefined
      sync()
    })
  }

  function resized() {
    measure()
    clearTimeout(resizeTimer)
    resizeTimer = setTimeout(sync, 200)
  }
  function densityChanged() {
    density?.removeEventListener?.('change', densityChanged)
    density = window.matchMedia?.(`(resolution: ${window.devicePixelRatio}dppx)`)
    density?.addEventListener?.('change', densityChanged)
    resized()
  }
  function redraw() {
    if (!ready() || document.hidden) return
    pause()
    const v = video.value
    if (!v || v.readyState < 2 || v.seeking) return
    const previous = session
    sync()
    if (session && session === previous) session.still()
  }
  function setResolution(next: SuperResolutionMode, size: OutputSize) {
    mode.value = next
    target.value = size
    srFailed.value = false
    save()
    sync()
  }
  function setFrames(next: FrameSettings) {
    const reconfigure = cadenceFailed.value || next.cadence !== frames.value.cadence
    frames.value = frameSettings(next)
    cadenceFailed.value = false
    motionFailed.value = false
    save()
    meter.value = undefined
    if (!reconfigure && session && motionActive.value && next.mode !== 'off') session.setRate(frames.value)
    else sync()
  }
  function reset() {
    mode.value = 'off'
    target.value = 'auto'
    frames.value = defaultFrames()
    save()
    release()
    srFailed.value = motionFailed.value = false
    cadenceFailed.value = false
    measure()
  }

  watch(seriesKey, (id) => {
    stop()
    const saved = readJSON<Record<string, SuperResolutionMode>>(MODE_KEY, {})?.[id]
    mode.value = saved === 'efficiency' || saved === 'quality' ? saved : 'off'
    const prefs = readJSON<Record<string, Preferences>>(OPTIONS_KEY, {})?.[id]
    const size = prefs?.target
    target.value = size === 1080 || size === 1440 || size === 2160 ? size : 'auto'
    frames.value = frameSettings(prefs?.frames)
  }, { immediate: true })
  watch(ready, (allowed) => allowed ? scheduleStart() : pause(), { flush: 'post' })
  watch(() => playerPrefs.fit, resized)

  function listen(add: boolean) {
    const method = add ? 'addEventListener' : 'removeEventListener'
    const v = video.value
    window[method]('resize', resized)
    window[method]('pageshow', scheduleStart)
    v?.[method]('resize', sync)
    v?.[method]('resize', probeRate)
    v?.[method]('playing', probeRate)
    v?.[method]('seeking', pause)
    v?.[method]('seeked', redraw)
    v?.[method]('ratechange', redraw)
    v?.[method]('waiting', pause)
    v?.[method]('playing', sync)
    v?.[method]('enterpictureinpicture', pause)
    v?.[method]('leavepictureinpicture', redraw)
  }
  onMounted(() => {
    listen(true)
    densityChanged()
    if (video.value && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(resized)
      observer.observe(video.value)
    }
  })
  onBeforeUnmount(() => {
    listen(false)
    observer?.disconnect()
    density?.removeEventListener?.('change', densityChanged)
    stop()
  })

  const controls = reactive({
    mode, target, frames, picture, meter, sourceRate, srFailed, motionFailed, cadenceFailed, setResolution, setFrames, reset,
  })
  return { controls, srActive, motionActive, sync, pause, resume: sync, stop, failed }
}

export type EnhancementControls = ReturnType<typeof useSuperResolution>['controls']
