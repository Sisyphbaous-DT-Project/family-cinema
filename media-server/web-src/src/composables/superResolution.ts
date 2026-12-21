import {
  ANIME4K_HIGHEREND_MODE_A_FAST,
  ANIME4K_LOWEREND_MODE_A_FAST,
  Anime4KShader,
  ImageUpscaler,
  type TextureData,
} from 'anime4k.js'
import type { Size, SuperResolutionMode } from './videoEnhancement'

export function createUpscaler(video: HTMLVideoElement, canvas: HTMLCanvasElement, mode: SuperResolutionMode,
  output: Size & { factor: number }) {
  const preset = mode === 'quality' ? ANIME4K_HIGHEREND_MODE_A_FAST : ANIME4K_LOWEREND_MODE_A_FAST
  // 两个 A_FAST 预设依次为高光限制、修复、第一轮放大、两种预缩放和第二轮放大。
  const stages = output.factor === 4 ? preset : preset.slice(0, output.factor === 2 ? 3 : 2)
  const gl = canvas.getContext('webgl', { depth: false, stencil: false, premultipliedAlpha: false })
  if (!gl || gl.isContextLost() || !gl.getExtension('EXT_color_buffer_half_float')) throw new Error('不支持超分纹理')
  const linear = gl.getExtension('OES_texture_half_float_linear')

  // 通过库的公开着色器接口指定最终画布尺寸。非整倍输出只调整最后一层的采样，
  // 避免逐层的最近邻采样在斜线处引入锯齿，也避免先临时创建一张 8K 画布。
  const scaleX = output.width / (video.videoWidth * output.factor)
  const scaleY = output.height / (video.videoHeight * output.factor)
  class Output extends Anime4KShader {
    magnification(): [number, number] { return [scaleX, scaleY] }
    hook_PREKERNEL(textures: Map<string, TextureData>) {
      const last = textures.get('PREKERNEL')
      if (!linear || !last || !gl || (last.width === output.width && last.height === output.height)) return
      gl.bindTexture(gl.TEXTURE_2D, last.texture)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    }
    destroy() {}
  }

  const upscaler = new ImageUpscaler([...stages, Output])
  const dispose = () => {
    upscaler.detachSource()
    canvas.width = canvas.height = 1
  }
  try {
    canvas.style.visibility = 'hidden'
    upscaler.attachSource(video, canvas)
    // 规避非常规宽高的浮点舍入。ImageUpscaler 在第一次绘制时才读取输出尺寸。
    if (canvas.width !== output.width) canvas.width = output.width
    if (canvas.height !== output.height) canvas.height = output.height
    let first = true
    return {
      render() {
        upscaler.upscale()
        if (first) {
          if (canvas.style.visibility !== 'visible' || gl.getError() !== gl.NO_ERROR ||
              gl.drawingBufferWidth !== output.width || gl.drawingBufferHeight !== output.height) {
            throw new Error('超分画布不可用')
          }
          first = false
        }
      },
      dispose,
    }
  } catch (err) {
    dispose()
    throw err
  }
}
