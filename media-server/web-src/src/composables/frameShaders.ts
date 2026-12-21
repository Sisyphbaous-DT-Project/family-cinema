// 纹理坐标沿视频从上向下，只有最后上屏时翻转。运动向量以分析层的像素为单位。
const header = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`

export const vertex = header + `
out vec2 uv;
void main() {
  uv = vec2(gl_VertexID == 1 ? 2.0 : 0.0, gl_VertexID == 2 ? 2.0 : 0.0);
  gl_Position = vec4(uv * 2.0 - 1.0, 0.0, 1.0);
}`

// 运动纹理使用 RGBA8。前两通道记录半像素位移，后两通道是补偿后的残差和原始帧差。
const motion = `
uniform vec2 unit;
uniform sampler2D earlier, later;
vec2 unpackV(vec4 v) { return (v.xy * 255.0 - 128.0) * 0.5; }
vec2 packV(vec2 v) { return (128.0 + v * 2.0) / 255.0; }
float distanceRGB(vec3 v) { return dot(abs(v), vec3(0.25, 0.6, 0.15)); }
`
const fragment = header + motion + `
in vec2 uv;
out vec4 color;
`

// 每个方向各自从真实图像出发，粗层找大位移，细层尝试父块和相邻块的预测。
export const estimate = fragment + `
uniform sampler2D parent;
uniform float stride, lod;
uniform bool coarse;
vec3 blockRGB[9];
vec2 taps[9];
float cost(vec2 v) {
  vec2 q = uv + unit * v;
  float error = 0.0;
  for (int i = 0; i < 9; i++) {
    float d = distanceRGB(blockRGB[i] - textureLod(later, q + taps[i], lod).rgb);
    error += min(d, 0.32) * (i == 4 ? 3.0 : 1.0);
  }
  return error / 11.0;
}
vec2 best, prior;
float score, residual;
void consider(vec2 candidate) {
  float err = cost(candidate);
  float penalty = 0.00006 * length(candidate) / stride
    + min(0.011, 0.0016 * length(candidate - prior) / stride);
  if (err + penalty < score) {
    residual = err;
    score = err + penalty;
    best = candidate;
  }
}
void main() {
  for (int i = 0; i < 9; i++) {
    taps[i] = vec2(i % 3 - 1, i / 3 - 1) * unit * stride * 1.75;
    blockRGB[i] = textureLod(earlier, uv + taps[i], lod).rgb;
  }
  float raw = cost(vec2(0));
  best = vec2(0);
  prior = vec2(0);
  residual = raw;
  score = raw;
  if (coarse) {
    if (raw > 0.002) {
      for (int y = -5; y <= 5; y++)
        for (int x = -5; x <= 5; x++)
          consider(vec2(x, y) * stride);
    }
  } else {
    vec2 dims = vec2(textureSize(parent, 0));
    vec2 cell = (floor(uv * dims) + 0.5) / dims;
    vec2 delta = sign(uv - cell) / dims;
    prior = unpackV(textureLod(parent, cell, 0.0));
    score = 1.0;
    consider(prior);
    if (score > 0.0015) {
      consider(vec2(0));
      consider(unpackV(textureLod(parent, cell + vec2(delta.x, 0), 0.0)));
      consider(unpackV(textureLod(parent, cell + vec2(0, delta.y), 0.0)));
      consider(unpackV(textureLod(parent, cell + delta, 0.0)));
      vec2 center = best;
      for (int y = -1; y <= 1; y++)
        for (int x = -1; x <= 1; x++)
          if (x != 0 || y != 0) consider(center + vec2(x, y) * stride);
    }
    // 周期纹理容易在相邻窗格中误匹配，只对残差偏大的中层块扩大轴向搜索。
    if (stride == 2.0 && raw > 0.045 && residual > 0.018) {
      for (int i = -5; i <= 5; i++) {
        consider(vec2(float(i) * 6.0, 0));
        consider(vec2(0, float(i) * 6.0));
      }
    }
    if (stride == 1.0 && residual > 0.001) {
      vec2 center = best;
      consider(center + vec2(0.5, 0));
      consider(center - vec2(0.5, 0));
      consider(center + vec2(0, 0.5));
      consider(center - vec2(0, 0.5));
      if (residual > 0.005) {
        consider(center + vec2(0.5, 0.5));
        consider(center + vec2(-0.5, 0.5));
        consider(center + vec2(0.5, -0.5));
        consider(center - vec2(0.5, 0.5));
      }
    }
  }
  color = vec4(packV(best), residual * 3.0, raw * 3.0);
}`

// 把两个方向的运动投影到当前时刻。每个块携带一个完整位移，重叠处按一致性择优。
export const project = header + motion + `
uniform sampler2D forwardField, reverseField;
uniform float phase;
flat out vec4 data;
flat out float penalty;
void main() {
  ivec2 dims = textureSize(forwardField, 0);
  int index = gl_VertexID / 2;
  ivec2 cell = ivec2(index % dims.x, index / dims.x);
  vec2 pos = (vec2(cell) + 0.5) / vec2(dims);
  bool backward = gl_VertexID % 2 == 1;
  vec4 field = backward ? texelFetch(reverseField, cell, 0) : texelFetch(forwardField, cell, 0);
  vec2 v = unpackV(field);
  vec2 end = pos + v * unit;
  vec4 other = backward ? textureLod(forwardField, end, 0.0) : textureLod(reverseField, end, 0.0);
  float fb = length(v + unpackV(other));
  float err = field.b + 0.45 * other.b;
  float moving = smoothstep(0.004, 0.06, field.a - field.b);
  float bad = min(1.0, err * 2.0 + fb * 0.1);
  float t = backward ? 1.0 - phase : phase;
  penalty = 0.29 + 0.42 * bad - 0.21 * moving + 0.03 * t;
  data = vec4(packV(backward ? -v : v), bad, 1.0);
  gl_Position = vec4((pos + t * v * unit) * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = 7.0;
}`

export const coverage = header + `
flat in vec4 data;
flat in float penalty;
out vec4 color;
void main() {
  vec2 r = gl_PointCoord - 0.5;
  gl_FragDepth = min(0.999, penalty + dot(r, r) * 0.95);
  color = data;
}`

// 在运动场中找占多数的实际位移，作为平移镜头的候选。弱纹理和静止块不参与投票。
export const tally = fragment + `
uniform sampler2D forwardField;
vec4 vote(vec2 p) {
  return texelFetch(forwardField, ivec2(p * vec2(textureSize(forwardField, 0))), 0);
}
void main() {
  int i = int(gl_FragCoord.x);
  vec4 proposal = vote((vec2(i % 16, i / 16) + 0.5) / vec2(16, 9));
  vec2 v = unpackV(proposal);
  float support = 0.0, total = 0.0;
  for (int j = 0; j < 144; j++) {
    vec4 f = vote((vec2(j % 16, j / 16) + 0.5) / vec2(16, 9));
    float weight = smoothstep(0.005, 0.05, f.a - f.b);
    vec2 diff = v - unpackV(f);
    support += weight * (1.0 - smoothstep(0.01, 1.1, dot(diff, diff)));
    total += weight;
  }
  color = vec4(proposal.xy, support / max(3.0, total), total / 144.0);
}`

// 第一个像素保留得票最多的运动，第二个统计亮度相关性、亮度变化、双向不一致率和对比度。
// 帧差大但结构相同可能是闪光，两个画面亮度接近也可能已经换了镜头。
export const dominant = fragment + `
uniform sampler2D parent, forwardField, reverseField;
void main() {
  if (gl_FragCoord.x > 1.0) {
    vec2 mean = vec2(0), square = vec2(0);
    float product = 0.0, inconsistent = 0.0;
    float lod = log2(unit.x * float(textureSize(earlier, 0).x)) + 1.0;
    for (int i = 0; i < 80; i++) {
      vec2 p = (vec2(i % 10, i / 10) + 0.5) / vec2(10, 8);
      vec2 luma = vec2(distanceRGB(textureLod(earlier, p, lod).rgb), distanceRGB(textureLod(later, p, lod).rgb));
      mean += luma;
      square += luma * luma;
      product += luma.x * luma.y;
      vec2 v = unpackV(texelFetch(forwardField, ivec2(p * vec2(textureSize(forwardField, 0))), 0));
      vec2 back = unpackV(textureLod(reverseField, p + unit * v, 0.0));
      inconsistent += smoothstep(1.5, 5.0, length(v + back));
    }
    mean /= 80.0;
    vec2 variance = max(vec2(0), square / 80.0 - mean * mean);
    float corr = (product / 80.0 - mean.x * mean.y) / sqrt(max(1e-9, variance.x * variance.y));
    color = vec4(corr, abs(mean.x - mean.y), inconsistent / 80.0, min(1.0, min(variance.x, variance.y) * 64.0));
    return;
  }
  vec4 winner = vec4(packV(vec2(0)), 0, 0);
  for (int i = 0; i < 144; i++) {
    vec4 f = texelFetch(parent, ivec2(i, 0), 0);
    if (f.b > winner.b) winner = f;
  }
  color = winner;
}`

// 父块有时会把前景的一小部分错分给背景。按周围可信运动投票，选一条实际轨迹，避免把两个方向平均成弯曲的边缘。
export const consensus = fragment + `
uniform sampler2D forwardField, reverseField;
void main() {
  vec2 v[25];
  float w[25];
  float total = 0.0;
  ivec2 dims = textureSize(forwardField, 0);
  for (int i = 0; i < 25; i++) {
    ivec2 offset = ivec2(i % 5 - 2, i / 5 - 2);
    ivec2 p = clamp(ivec2(uv * vec2(dims)) + offset * 2, ivec2(0), dims - 1);
    vec4 f = texelFetch(forwardField, p, 0);
    vec4 b = texelFetch(reverseField, p, 0);
    float cf = max(0.0, f.a - f.b * 1.5);
    float cb = max(0.0, b.a - b.b * 1.5);
    v[i] = cf > cb ? unpackV(f) : -unpackV(b);
    w[i] = smoothstep(0.005, 0.16, max(cf, cb));
    total += w[i];
  }
  vec2 winner = vec2(0);
  float peak = 0.0;
  for (int i = 0; i < 25; i += 2) {
    if (w[i] < 0.1) continue;
    float support = 0.0;
    for (int j = 0; j < 25; j++) {
      vec2 d = v[i] - v[j];
      support += w[j] * (1.0 - smoothstep(0.1, 2.5, dot(d, d)));
    }
    if (support > peak) {
      peak = support;
      winner = v[i];
    }
  }
  color = vec4(packV(winner), peak / max(3.5, total), total / 25.0);
}`

// 合成时优先验证全局或区域候选。候选无法解释两个端点时再使用投影和邻近原图。
export const compose = fragment + `
uniform sampler2D vectors, forwardField, camera, region;
uniform float phase;
void main() {
  vec2 p = vec2(uv.x, 1.0 - uv.y);
  if (phase <= 0.0) { color = textureLod(earlier, p, 0.0); return; }
  if (phase >= 1.0) { color = textureLod(later, p, 0.0); return; }
  vec3 a0 = textureLod(earlier, p, 0.0).rgb;
  vec3 b0 = textureLod(later, p, 0.0).rgb;
  vec2 scene = textureLod(forwardField, vec2(0.5), 16.0).ba;
  vec4 stats = texelFetch(camera, ivec2(1, 0), 0);
  if (stats.r > 0.98 && stats.g > 0.015 && stats.b > 0.36 && stats.a > 0.02) {
    color = vec4(mix(a0, b0, phase), 1.0);
    return;
  }
  if ((stats.r < 0.58 && stats.b > 0.69 && scene.x > 0.04 && scene.x > scene.y * 0.16) ||
      scene.x > 0.22 || (scene.y > 0.29 && scene.x > scene.y * 0.61)) {
    color = vec4(phase < 0.5 ? a0 : b0, 1.0);
    return;
  }
  vec4 field = textureLod(vectors, p, 0.0);
  vec2 v = unpackV(field);
  vec4 pan = texelFetch(camera, ivec2(0), 0);
  vec2 panV = unpackV(pan);
  ivec2 cell = ivec2(p * vec2(textureSize(region, 0)));
  vec4 tile = texelFetch(region, cell, 0);
  vec2 tileV = unpackV(tile);
  // 区分整体平移和静止背景上的局部运动，避免把字幕或重复纹理随前景一起拖走。
  bool broad = pan.b > 0.52 && pan.a > 0.12 && (tile.b < 0.52 || length(tileV - panV) <= 2.0 || pan.b > 0.75);
  bool sparse = scene.y < 0.09 && pan.a < 0.13 && pan.b > 0.23;
  if (sparse && (tile.b < 0.5 || length(tileV - panV) < 2.5)) broad = true;
  vec2 proposal = broad ? panV : tileV;
  float support = broad ? pan.b : tile.b;
  if (sparse && broad) support = max(support, 0.54);
  float raw = distanceRGB(a0 - b0);
  if (scene.y < 0.09 && raw < 0.003 && tile.a < 0.002 && length(v) < 0.25) {
    color = vec4(a0, 1.0);
    return;
  }
  if (support > 0.4) {
    vec2 delta = proposal * unit;
    vec3 x = textureLod(earlier, p - phase * delta, 0.0).rgb;
    vec3 y = textureLod(later, p + (1.0 - phase) * delta, 0.0).rgb;
    float gap = distanceRGB(x - y);
    if (scene.y < 0.09 && raw < 0.005 && distanceRGB(x - a0) > 0.018) {
      float leave = distanceRGB(x - textureLod(later, p - phase * delta, 0.0).rgb);
      float enter = distanceRGB(y - textureLod(earlier, p + (1.0 - phase) * delta, 0.0).rgb);
      if (min(leave, enter) < 0.008) { color = vec4(a0, 1.0); return; }
    }
    if (gap < 0.008 && (support > 0.62 || raw > 0.015 || field.b > 0.28 || (sparse && field.a > 0.2))) {
      if (!sparse && broad && raw < 0.004 && distanceRGB(x - a0) > 0.04 && length(v) < 0.1) {
        color = vec4(a0, 1.0);
      } else {
        color = vec4(mix(x, y, phase), 1.0);
      }
      return;
    }
    // 如果只有一侧随物体移走，用另一侧刚露出的背景填补空洞。
    if (sparse && broad && raw > 0.04 && gap > 0.035) {
      float ma = distanceRGB(a0 - textureLod(later, p + delta, 0.0).rgb);
      float mb = distanceRGB(b0 - textureLod(earlier, p - delta, 0.0).rgb);
      if (min(ma, mb) < 0.012 && abs(ma - mb) > 0.04) {
        color = vec4(ma < mb ? b0 : a0, 1.0);
        return;
      }
    }
    if (length(v - proposal) < 1.6 || (gap < 0.05 && (support > 0.72 || field.b > 0.35))) {
      v = proposal;
      field.ba = vec2(0, 1);
    }
  }
  vec2 d = v * unit;
  vec3 a = textureLod(earlier, p - phase * d, 0.0).rgb;
  vec3 b = textureLod(later, p + (1.0 - phase) * d, 0.0).rgb;
  float diff = distanceRGB(a - b);
  float bias = mix(phase, smoothstep(0.42, 0.58, phase), smoothstep(0.055, 0.23, diff));
  vec3 warped = mix(a, b, bias);
  float reject = smoothstep(0.012, 0.08, diff - raw) + smoothstep(0.45, 0.94, field.b) * smoothstep(0.045, 0.29, diff);
  float weight = smoothstep(0.3, 0.9, field.a) * (1.0 - clamp(reject, 0.0, 1.0));
  vec3 local = mix(a0, b0, smoothstep(0.4, 0.6, phase));
  color = vec4(mix(local, warped, weight), 1.0);
}`
