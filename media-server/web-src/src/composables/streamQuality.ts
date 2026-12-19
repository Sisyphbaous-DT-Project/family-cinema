import Hls from 'hls.js/light'
import type { Quality } from './roads'

// 只看本次播放已经缓冲的数据。估算的是媒体码率，不能把网络下载速度当作画质。
export function measureQuality(video: HTMLVideoElement, hls: Hls | null, report: (q: Quality, duration: number) => void) {
  const levels = new Map<number, { seen: Set<number>; bytes: number; seconds: number }>()
  let last = ''
  function update() {
    const { videoWidth: width, videoHeight: height, duration } = video
    if (!width || !height || video.readyState < 1) return
    const sample = hls && levels.get(hls.currentLevel)
    // 首片可能是黑场或片头。累积一段再显示，之后每约半分钟更新一次。
    const seconds = sample?.seconds ?? 0
    const ready = seconds >= 12 || (seconds > 0 && seconds >= duration - 0.1)
    const key = [width, height, hls?.currentLevel, ready, Math.floor(seconds / 30), hls ? 0 : duration].join('/')
    if (last === key) return
    last = key
    const kbps = sample && ready ? Math.round(8 * sample.bytes / seconds / 1000) : undefined
    report({ width, height, kbps }, duration)
  }
  hls?.on(Hls.Events.FRAG_LOADED, (_, { frag, payload }) => {
    if (frag.type !== 'main' || typeof frag.sn !== 'number' || !(frag.duration > 0) || !payload.byteLength) return
    const sample = levels.get(frag.level) ?? { seen: new Set<number>(), bytes: 0, seconds: 0 }
    if (sample.seen.has(frag.sn)) return
    sample.seen.add(frag.sn)
    sample.bytes += payload.byteLength
    sample.seconds += frag.duration
    levels.set(frag.level, sample)
    update()
  })
  hls?.on(Hls.Events.LEVEL_SWITCHED, update)
  const events = ['loadedmetadata', 'resize', 'durationchange', 'playing']
  events.forEach((event) => video.addEventListener(event, update))
  // hls.destroy() 会释放该次播放实例上的监听器，video 元素则会被下一集复用。
  return () => events.forEach((event) => video.removeEventListener(event, update))
}
