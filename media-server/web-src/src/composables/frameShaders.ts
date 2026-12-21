// 运动估计和合成共用一对原帧。纹理按视频自上而下排列，只在最终上屏时翻转。
export const vertex = `#version 300 es
out vec2 uv;
void main() {
  uv = vec2(gl_VertexID == 1 ? 2.0 : 0.0, gl_VertexID == 2 ? 2.0 : 0.0);
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`

const common = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 uv;
out vec4 color;
uniform sampler2D earlier, later;
uniform vec2 unit;
`

// 在两张图的中点对称找块。粗层允许大幅平移，细层修正斜线、眼睛等小轮廓。
// 分量用 128 表示静止，后两通道留下匹配残差和原始帧差，用于判别遮挡、停格与切镜。
export const estimate = common + `
uniform float baseLevel;

float diff(vec2 p, vec2 halfShift, float lod) {
  vec3 a = textureLod(earlier, p - halfShift, lod).rgb;
  vec3 b = textureLod(later, p + halfShift, lod).rgb;
  return dot(abs(a - b), vec3(0.25, 0.6, 0.15));
}

float cost(vec2 shift, float radius, float lod) {
  vec2 h = shift * unit * 0.5;
  vec2 dx = vec2(radius * unit.x, 0.0), dy = vec2(0.0, radius * unit.y);
  return (diff(uv, h, lod) * 2.0
    + diff(uv + dx, h, lod) + diff(uv - dx, h, lod)
    + diff(uv + dy, h, lod) + diff(uv - dy, h, lod)) / 6.0;
}

void main() {
  float raw = cost(vec2(0.0), 2.0, baseLevel);
  vec2 best = vec2(0.0);
  float residual = raw;
  if (raw > 0.004) {
    for (int level = 3; level >= 0; --level) {
      float stride = exp2(float(level));
      float lod = baseLevel + float(level);
      vec2 center = best;
      float bestCost = cost(vec2(0.0), 2.0 * stride, lod);
      best = vec2(0.0);
      int span = level == 3 ? 2 : 1;
      for (int y = -span; y <= span; y++) {
        for (int x = -span; x <= span; x++) {
          vec2 v = center + vec2(x,y) * stride;
          float score = cost(v, 2.0 * stride, lod) + 0.00045 * length(v);
          if (score < bestCost) { bestCost = score; best = v; }
        }
      }
      residual = bestCost;
    }
  }
  color = vec4((128.0 + best * 5.0) / 255.0, residual, raw);
}`

export const compose = common + `
uniform sampler2D vectors;
uniform float phase;

void main() {
  vec2 p = vec2(uv.x, 1.0 - uv.y);
  if (phase <= 0.0) { color = texture(earlier, p); return; }
  if (phase >= 1.0) { color = texture(later, p); return; }

  // 最小 mip 汇总整幅图的帧差，避免把像素读回主线程或在剪辑点生成叠影。
  vec2 scene = textureLod(vectors, vec2(0.5), 16.0).ba;
  if (scene.x > 0.09 || (scene.y > 0.13 && scene.x > 0.55 * scene.y)) {
    color = phase < 0.5 ? texture(earlier, p) : texture(later, p);
    return;
  }

  vec4 field = textureLod(vectors, p, 0.0);
  vec2 shift = (field.rg * 255.0 - 128.0) * (unit * 0.2);
  vec2 middle = p + (0.5 - phase) * shift;
  vec2 refined = textureLod(vectors, middle, 0.0).rg;
  shift = (refined * 255.0 - 128.0) * (unit * 0.2);
  vec3 a = textureLod(earlier, p - phase * shift, 0.0).rgb;
  vec3 b = textureLod(later, p + (1.0 - phase) * shift, 0.0).rgb;
  vec3 old = textureLod(earlier, p, 0.0).rgb;
  vec3 next = textureLod(later, p, 0.0).rgb;
  float mismatch = length(a - b);
  float change = length(old - next);
  // 同一位置保持不动的文字和线条不随背景移动。遮挡边缘偏向较近原帧。
  float trust = (1.0 - smoothstep(0.02, 0.13, field.b))
    * (1.0 - smoothstep(0.0, 0.2, mismatch - change)) * smoothstep(0.01, 0.07, change);
  float bias = mix(phase, step(0.5, phase), smoothstep(0.12, 0.38, min(mismatch, change)));
  color = vec4(mix(mix(old, next, bias), mix(a, b, bias), trust), 1.0);
}`
