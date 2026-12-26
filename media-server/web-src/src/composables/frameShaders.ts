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

// 只用 WebGL2 核心的 RGBA8。稀疏场用两通道，精细场再用 BA 存小数，解码与双线性插值可交换。
export const fragment = header + `
uniform vec2 unit;
uniform sampler2D earlier, later;
in vec2 uv;
out vec4 color;
float distanceRGB(vec3 v) { return dot(abs(v), vec3(0.25, 0.6, 0.15)); }
vec2 packV(vec2 v) { return (128.0 + v * 0.5) / 255.0; }
vec2 unpackV(vec4 v) { return (v.xy * 255.0 - 128.0) * 2.0; }
vec4 encode(vec2 v) {
  vec2 z = clamp(v * 0.5 + 128.0, 0.0, 255.0);
  return vec4(floor(z) / 255.0, fract(z));
}
vec2 decode(vec4 v) { return unpackV(v) + v.zw * 2.0; }
bool cut(vec4 scene, vec4 total) {
  // 两个不同镜头也可能共享明暗布局。全屏变化大且运动补偿后仍有大片残差时按切镜处理。
  return scene.b < 0.5 && ((scene.r < 0.38 && total.a > 0.14 && scene.g > 0.15)
    || (scene.r < 0.70 && total.a > 0.24 && scene.g > 0.38) || total.a > 0.42);
}
`

// 共用已上传的高清画面。两倍缩小时硬件双线性已覆盖整个像素足迹。
export const reduceFrame = fragment + `
void main() {
  vec2 span = unit * vec2(textureSize(earlier, 0));
  if (max(span.x, span.y) <= 2.01) { color = textureLod(earlier, uv, 0.0); return; }
  vec2 d = unit * 0.25;
  vec2 e = vec2(d.x, -d.y);
  color = (textureLod(earlier, uv-d, 0.0) + textureLod(earlier, uv+d, 0.0)
    + textureLod(earlier, uv-e, 0.0) + textureLod(earlier, uv+e, 0.0)) * 0.25;
}
`

// 粗搜允许跨过大片背景，细搜还要在零附近重找一次，防止栅栏等周期纹理错开一格。
const cameraSearch = fragment + `
uniform sampler2D camera;
uniform bool coarse;
vec2 offsetAt(vec2 cell) {
  if (coarse) return (cell - vec2(14, 9)) * 16.0;
  if (cell.x >= 23.0) return cell - vec2(47, 11);
  return cell - vec2(11) + decode(texelFetch(camera, ivec2(0), 0));
}
float score(vec4 v) { return (v.w * 255.0 + v.z) / 1024.0; }
`

export const sweep = cameraSearch + `
uniform float lod;
void main() {
  vec2 cell = floor(gl_FragCoord.xy);
  vec2 d = offsetAt(cell);
  float error = 0.0, outliers = 0.0, weight = 0.0;
  for (int i = 0; i < 168; i++) {
    // 确定性散点，避免等距采样恰好都落在相同的纹理相位。
    vec2 p = fract((float(i) + 0.5) * vec2(0.754877666, 0.569840291));
    vec2 a = p - d * unit * 0.5, b = p + d * unit * 0.5;
    vec2 bounds = min(min(a, b), 1.0 - max(a, b));
    float valid = step(0.0, min(bounds.x, bounds.y));
    float cost = distanceRGB(textureLod(earlier, a, lod).rgb - textureLod(later, b, lod).rgb);
    weight += valid;
    error += min(0.14, cost) * valid;
    outliers += smoothstep(0.008, 0.08, cost) * valid;
  }
  float loss = weight < 64.0 ? 0.225 : (error + 0.04 * outliers) / weight + 0.000004 * length(d);
  color = vec4(cell / 255.0, fract(1024.0 * loss), floor(1024.0 * loss) / 255.0);
}`

export const selectPan = cameraSearch + `
uniform sampler2D parent;
void main() {
  int row = int(gl_FragCoord.y);
  vec4 best = texelFetch(parent, ivec2(0, row), 0);
  for (int i = 1; i < textureSize(parent, 0).x; i++) {
    vec4 sampleCost = texelFetch(parent, ivec2(i, row), 0);
    if (score(sampleCost) < score(best)) best = sampleCost;
  }
  color = best;
}`

// 第一个像素是全局位移。第二个记录亮度相关性、原始变化量、平移支持度、平坦区域占比或闪光标志。
export const globalMotion = cameraSearch + `
uniform sampler2D parent, forwardField;
uniform float lod;
void main() {
  vec4 best = texelFetch(parent, ivec2(0), 0);
  for (int i = 1; i < textureSize(parent, 0).y; i++) {
    vec4 row = texelFetch(parent, ivec2(0, i), 0);
    if (score(row) < score(best)) best = row;
  }
  float zero = score(texelFetch(forwardField, coarse ? ivec2(14, 9) : ivec2(47, 11), 0));
  vec2 pan = score(best) < zero * 0.94 ? offsetAt(round(best.xy * 255.0)) : vec2(0);
  if (coarse) { color = encode(pan); return; }

  vec2 mean = vec2(0), square = vec2(0);
  float flatArea = 0.0, product = 0.0, total = 0.0, cost = 0.0;
  float changed = 0.0, salient = 0.0;
  float raw = 0.0, fixedCount = 0.0, moved = 0.0;
  vec2 lower = vec2(1), upper = vec2(0);
  for (int i = 0; i < 180; i++) {
    vec2 p = fract((float(i) + 0.5) * vec2(0.410214, 0.7320508));
    vec2 q = p + pan * unit;
    vec3 a = textureLod(earlier, p, lod).rgb;
    vec3 b = textureLod(later, p, lod).rgb;
    vec2 luma = vec2(distanceRGB(a), distanceRGB(b));
    mean += luma;
    square += luma * luma;
    product += luma.x * luma.y;
    vec3 x = textureLod(earlier, p + vec2(unit.x * 3.0, 0), lod).rgb;
    vec3 y = textureLod(earlier, p + vec2(0, unit.y * 3.0), lod).rgb;
    flatArea += 1.0 - smoothstep(0.01, 0.04, max(distanceRGB(a - x), distanceRGB(a - y)));
    float diff = distanceRGB(a - b);
    changed += float(diff >= 0.008);
    salient += float(diff > 0.08);
    raw += diff;
    if (min(q.x, q.y) > 0.005 && max(q.x, q.y) < 0.995) {
      float gap = distanceRGB(a - textureLod(later, q, lod).rgb);
      cost += min(0.15, gap);
      if (gap < 0.012 && diff > 0.022) {
        moved++;
        lower = min(lower, p);
        upper = max(upper, p);
      }
      fixedCount += float(gap > 0.035 && diff < 0.008);
      total++;
    }
  }
  mean /= 180.0;
  vec2 variance = max(vec2(0), square / 180.0 - mean * mean);
  float corr = (product / 180.0 - mean.x * mean.y) / sqrt(max(1e-9, variance.x * variance.y));
  float gap = cost / max(1.0, total);
  raw /= 180.0;
  // 平坦背景会让错误位移也有近零残差。少数集中在一起的支持点不能代表镜头。
  vec2 extent = upper - lower;
  bool localOnly = moved < 6.0 && max(extent.x, extent.y) < 0.25;
  // 狭长物体也可能贯穿半个画面。少数点只沿一条边支持时，还得能解释全图。
  bool isolated = flatArea > 145.0 && moved < 9.0 && min(extent.x,extent.y) < 0.16
    && (gap >= 0.0015 || max(extent.x,extent.y) < 0.5);
  if (gl_FragCoord.x < 1.0) {
    color = encode(isolated || (localOnly && gap < 0.0015) ? vec2(0) : pan);
    return;
  }
  float fit = !isolated && !localOnly && gap < 0.0015 && raw > 0.003 && length(pan) > 0.5 ? 1.0 : 0.0;
  if (gap < 0.014 && moved > total * 0.33 && fixedCount < total * 0.25) fit = max(fit, 0.6);
  // gap 单点已截到 0.15。大幅同向明暗变化还要看未截断的平均亮度差。
  bool gain = corr > 0.995 && abs(mean.y-mean.x) > 0.9*raw;
  bool flash = corr > 0.992 && raw > 0.008 && (gap > raw * 0.55 || gain) && variance.x * variance.y > 1e-8;
  // 复杂背景会稀释平涂面积。至少八成采样点静止且变化以强对比为主时，
  // 也允许在运动场分歧大的局部保护轮廓，避免小幅挥手被背景纹理切断。
  float contours = 0.9 * flatArea / 180.0;
  if (contours < 0.56 && fit < 0.5 && changed > 0.0 && changed <= 36.0 && salient >= 0.5 * changed)
    contours = 0.70;
  color = vec4(corr, min(1.0, raw * 3.0), fit, flash ? 1.0 : contours);
}`

export const motion = fragment + `
uniform sampler2D camera;
bool simplePair() {
  vec4 scene = texelFetch(camera, ivec2(1, 0), 0);
  return scene.b > 0.9 || scene.a > 0.95;
}
`

// 两张原画各自寻找能定位的轮廓。空白区域即使恰好颜色相同也不提供可靠的跟踪点。
export const track = motion + `
uniform float lod, stride;
vec3 mark[9];
vec2 taps[9];
float cost(vec2 v) {
  vec2 p = uv + v * unit;
  if (min(p.x, p.y) < 0.0 || max(p.x, p.y) > 1.0) return 1.0;
  float sum = 0.0;
  for (int j = 0; j < 9; j++) {
    vec3 q = textureLod(later, p + taps[j], lod).rgb;
    sum += min(0.36, distanceRGB(q - mark[j]));
  }
  return sum / 9.0;
}
vec2 best;
float low, error;
void consider(vec2 v, float penalty) {
  float loss = cost(v);
  if (loss + penalty < low) {
    low = loss + penalty;
    best = v;
    error = loss;
  }
}
void main() {
  if (simplePair()) { color = vec4(0); return; }
  vec2 pan = decode(texelFetch(camera, ivec2(0), 0)) * stride;
  vec3 avg = vec3(0);
  for (int i = 0; i < 9; i++) {
    taps[i] = vec2(i % 3 - 1, i / 3 - 1) * unit * 13.0;
    mark[i] = textureLod(earlier, uv + taps[i], lod).rgb;
    avg += mark[i] / 9.0;
  }
  float contrast = 0.0;
  for (int i = 0; i < 9; i++) contrast += distanceRGB(mark[i] - avg) / 9.0;
  float raw = cost(vec2(0));
  best = vec2(0);
  low = error = raw;
  if (contrast > 0.006 && raw > 0.002) {
    consider(pan, 0.0);
    for (int y = -5; y <= 5; y++) for (int x = -7; x <= 7; x++) {
      vec2 v = vec2(x, y) * 12.0;
      consider(v, 0.000055 * length(v));
    }
    for (int k = 0; k < 2; k++) {
      vec2 center = best;
      for (int i = 0; i < 9; i++) {
        vec2 v = center + vec2(i % 3 - 1, i / 3 - 1) * (k == 0 ? 4.0 : 2.0);
        consider(v, 0.000055 * length(v));
      }
    }
  }
  float confidence = smoothstep(0.005, 0.07, contrast) * (1.0 - smoothstep(0.12, 0.74, error / max(0.02, contrast)));
  color = vec4(packV(best), confidence, smoothstep(0.006, 0.07, raw - error));
}`

// 在中间时刻汇集两端的跟踪点。加权最小二乘拟合平移和旋转，分歧大的区域只作弱提示。
export const align = motion + `
uniform sampler2D forwardField, reverseField;
vec2 sumV = vec2(0), sumP = vec2(0);
float radius2 = 0.0, spin = 0.0, weight = 0.0, moving = 0.0, square = 0.0;
void vote(vec4 f, vec2 p, float direction) {
  vec2 v = unpackV(f);
  vec2 d = (p - uv) / unit + 0.5 * v;
  float w = exp(-dot(d, d) / (2.0 * 29.0 * 29.0)) * f.b * (0.23 + 0.77 * f.a);
  v *= direction;
  moving += w * f.a;
  sumV += v * w;
  square += dot(v, v) * w;
  sumP += d * w;
  radius2 += dot(d, d) * w;
  spin += (d.x * v.y - d.y * v.x) * w;
  weight += w;
}
void main() {
  if (simplePair()) { color = vec4(0); return; }
  ivec2 dims = textureSize(forwardField, 0);
  ivec2 center = ivec2(uv * vec2(dims));
  for (int i = -4; i <= 4; i++) for (int j = -4; j <= 4; j++) {
    ivec2 q = center + ivec2(i, j);
    if (any(lessThan(q, ivec2(0))) || any(greaterThanEqual(q, dims))) continue;
    vec2 p = (vec2(q) + 0.5) / vec2(dims);
    vote(texelFetch(forwardField, q, 0), p, 1.0);
    vote(texelFetch(reverseField, q, 0), p, -1.0);
  }
  float norm = max(0.001, weight);
  vec2 v = sumV / norm, d = sumP / norm;
  float variance = radius2 - dot(sumP, d);
  float rotation = (spin - dot(vec2(-d.y, d.x), sumV)) / max(0.001, variance + 240.0 * weight);
  float spread = max(0.0, (square - rotation * rotation * variance) / norm - dot(v, v));
  float confidence = smoothstep(0.55, 3.0, weight) * (1.0 - smoothstep(65.0, 430.0, spread));
  vec2 fit = v - clamp(rotation, -0.66, 0.66) * vec2(-d.y, d.x);
  color = vec4(packV(fit), confidence, smoothstep(0.25, 2.0, moving));
}`

// 同一张连续位移图同时向两端取样。粗层跟踪轮廓，中层在相邻轨迹中择优，细层只做亚像素校正。
export const estimate = motion + `
uniform sampler2D parent, reverseField;
uniform float stride, lod;
uniform bool coarse;
vec2 prior(vec2 p) { return decode(textureLod(parent, p, 0.0)); }
float matchCost(vec2 v) {
  vec2 halfV = 0.5 * v * unit;
  float cost = 0.0;
  for (int j = 0; j < 9; j++) {
    vec2 p = uv + vec2(j % 3 - 1, j / 3 - 1) * unit * stride * 1.3;
    vec3 diff = textureLod(earlier, p - halfV, lod).rgb - textureLod(later, p + halfV, lod).rgb;
    cost += min(distanceRGB(diff), 0.18);
  }
  return cost;
}
void main() {
  if (simplePair()) { color = encode(vec2(0)); return; }
  vec2 v = decode(texelFetch(camera, ivec2(0), 0));
  mat2 warp = mat2(0);
  if (!coarse) {
    vec2 d = 0.63 / vec2(textureSize(parent, 0));
    vec2 b = vec2(d.x, -d.y);
    vec2 tl = prior(uv - d), br = prior(uv + d), tr = prior(uv + b), bl = prior(uv - b);
    v = (tl + br + tr + bl) * 0.25;
    // 局部雅可比只保留旋转和均匀缩放，避免把邻接的不同运动解释成剪切。
    vec2 vx = (tr + br - tl - bl) * 0.25 * unit.x / d.x;
    vec2 vy = (bl + br - tr - tl) * 0.25 * unit.y / d.y;
    float angle = clamp((vx.y - vy.x) * 0.5, -0.74, 0.74);
    float scale = clamp((vx.x + vy.y) * 0.5, -0.12, 0.12);
    warp = mat2(scale, angle, -angle, scale);
    if (stride >= 2.0 && stride <= 8.0) {
      vec4 fit = textureLod(reverseField, uv, 0.0);
      vec2 guide = unpackV(fit);
      if (stride == 8.0) v = mix(v, guide, 0.55 * fit.z * fit.w);
      if (length(vx) + length(vy) > 0.13 || length(v) > 0.3) {
        vec2 choices[7] = vec2[](vec2(0), prior(uv), tl, tr, br, bl, guide);
        vec2 winner = v;
        float low = matchCost(v);
        for (int i = 0; i < 7; i++) {
          vec2 z = choices[i];
          float cost = matchCost(z) + 0.014 * min(2.5, length(v - z) / stride);
          if (i == 0) cost -= 0.009;
          if (cost < low) { low = cost; winner = z; }
        }
        v = mix(v, winner, 0.9);
        warp *= 0.1;
      }
    }
  }

  vec2 a = uv - 0.5 * v * unit, b = uv + 0.5 * v * unit;
  vec2 samples[9];
  float error = 0.0;
  for (int i = 0; i < 9; i++) {
    vec2 d = vec2(i % 3 - 1, i / 3 - 1) * stride;
    vec2 j = warp * d * 0.5;
    vec3 luma = vec3(0.28, 0.55, 0.17);
    float x = dot(textureLod(earlier, a + (d - j) * unit, lod).rgb, luma);
    float y = dot(textureLod(later, b + (d + j) * unit, lod).rgb, luma);
    error += abs(x - y);
    samples[i] = vec2((x + y) * 0.5, x - y);
  }

  // 四个相邻小格构造 Lucas-Kanade 的 2×2 正规方程。低纹理和高残差处减小校正量。
  vec3 m = vec3(0);
  vec2 rhs = vec2(0);
  for (int i = 0; i < 4; i++) {
    int j = i + i / 2;
    vec2 q = samples[j], u = samples[j + 1], r = samples[j + 3], z = samples[j + 4];
    vec2 g = 0.5 * vec2(u.x + z.x - q.x - r.x, r.x + z.x - q.x - u.x);
    m += vec3(g.x * g.x, g.y * g.y, g.x * g.y);
    rhs += g * (0.25 * (u.y + z.y + q.y + r.y));
  }
  float damping = mix(0.0016, 0.009, smoothstep(2.0, 16.0, stride));
  m.xy += damping + min(0.45, error * error * 0.006) * (1.0 - smoothstep(2.0, 9.0, stride));
  vec2 dv = vec2(m.y * rhs.x - m.z * rhs.y, m.x * rhs.y - m.z * rhs.x) / (m.x * m.y - m.z * m.z);
  color = encode(v + stride * dv / max(1.0, length(dv) * 1.45));
}`

// 比较按同一位移和按相邻位移取色时的边缘强度。只有后者才出现的突变是撕裂的迹象。
export const guard = motion + `
uniform sampler2D parent, forwardField, reverseField;
uniform float lod;
float seam(vec2 offset, vec2 v, vec3 x, vec3 y) {
  vec2 q = uv + offset;
  vec2 w = decode(textureLod(parent, q, 0.0));
  vec3 xa = textureLod(earlier, q - 0.5 * unit * v, lod + 1.0).rgb;
  vec3 ya = textureLod(later, q + 0.5 * unit * v, lod + 1.0).rgb;
  vec3 xb = textureLod(earlier, q - 0.5 * unit * w, lod + 1.0).rgb;
  vec3 yb = textureLod(later, q + 0.5 * unit * w, lod + 1.0).rgb;
  float extra = max(distanceRGB(x - xb) - distanceRGB(x - xa), distanceRGB(y - yb) - distanceRGB(y - ya));
  return smoothstep(0.08, 0.32, extra);
}
void main() {
  if (simplePair()) { color = vec4(0); return; }
  vec2 v = decode(textureLod(parent, uv, 0.0));
  vec3 a = textureLod(earlier, uv - 0.5 * v * unit, lod + 1.0).rgb;
  vec3 b = textureLod(later, uv + 0.5 * v * unit, lod + 1.0).rgb;
  float gap = distanceRGB(a - b);
  float edges = max(seam(unit * vec2(3, 0), v, a, b), seam(unit * vec2(0, 3), v, a, b));
  float raw = distanceRGB(textureLod(earlier, uv, lod + 1.0).rgb - textureLod(later, uv, lod + 1.0).rgb);
  float risk = edges + 0.15 * smoothstep(0.14, 0.43, gap) + 0.11 * smoothstep(0.23, 0.58, raw);
  vec2 broad = decode(textureLod(forwardField, uv, 0.0));
  vec4 fit = textureLod(reverseField, uv, 0.0);
  broad = mix(broad, unpackV(fit), fit.z * fit.w * 0.75);
  color = vec4(packV(mix(broad, v, 0.26)), risk, min(1.0, gap * 3.0));
}`

// 对运动图做可分离的高斯平滑。原画不做模糊。放大稀少的异常边缘，降低 RGBA8 逐级取平均的量化误差。
export const blur = fragment + `
uniform sampler2D parent;
uniform float stride;
void main() {
  vec2 d = (stride > 0.0 ? vec2(1, 0) : vec2(0, 1)) * unit * abs(stride);
  vec4 sum = vec4(0);
  for (int i = -5; i <= 5; i++) {
    float x = float(i);
    sum += textureLod(parent, uv + x * d, stride > 0.0 ? 2.0 : 0.0) * exp(-0.11 * x * x);
  }
  color = sum / 5.29484;
  color.z *= 1.75;
}`

// 局部残差很小或粗细场指向不同物体时，保留精细轮廓。普通模式不编入节奏采样。
export const compose = (correction = '') => motion + `
uniform sampler2D vectors, region, stableFlow, activeMap, agreementField;
uniform float phase;
${correction}
vec2 velocity(vec2 p, float risk, out float localRisk) {
  vec2 v = decode(textureLod(vectors, p, 0.0));
  vec4 data = textureLod(region, p, 0.0);
  vec2 broad = unpackV(data);
  localRisk = risk * smoothstep(0.015, 0.10, data.a) * (1.0 - smoothstep(2.0, 12.0, length(v - broad)));
  return mix(v, broad, localRisk) * unit;
}
// 节奏补偿已在屏幕坐标保护过固定笔画，不能在偏移后的位置再画一遍。
bool canPin(vec2 p) {
#ifdef CADENCE
  return !shifted || !touchesInk(p);
#else
  return true;
#endif
}
bool outside(vec2 p) { return any(lessThan(min(p, 1.0 - p), vec2(0))); }
vec3 interpolate(vec2 p, vec2 v, float bias, out float gap) {
  vec2 pa = p - phase * v, pb = p + (1.0 - phase) * v;
  vec3 a = textureLod(earlier, pa, 0.0).rgb;
  vec3 b = textureLod(later, pb, 0.0).rgb;
  gap = distanceRGB(a - b);
#ifdef CADENCE
  if (shifted) {
    bool x = touchesInk(pa), y = touchesInk(pb);
    if (x && y) {
      vec2 q = vec2(uv.x,1.0-uv.y);
      return mix(textureLod(earlier,q,0.0).rgb,textureLod(later,q,0.0).rgb,phase);
    }
    if (x) return b;
    if (y) return a;
  }
#endif
  if (outside(pa)) bias = 1.0;
  if (outside(pb)) bias = 0.0;
  return mix(a, b, bias);
}
void main() {
  vec2 p = vec2(uv.x, 1.0 - uv.y);
#ifdef CADENCE
  if (retime(p)) return;
#endif
  if (phase <= 0.0) { color = textureLod(earlier, p, 0.0); return; }
  if (phase >= 1.0) { color = textureLod(later, p, 0.0); return; }
  vec4 scene = texelFetch(camera, ivec2(1, 0), 0);
  vec4 total = textureLod(region, vec2(0.5), 15.0);
  if (scene.a > 0.95) {
    color = mix(textureLod(earlier, p, 0.0), textureLod(later, p, 0.0), phase);
    return;
  }
  if (cut(scene, total)) {
    color = phase < 0.5 ? textureLod(earlier, p, 0.0) : textureLod(later, p, 0.0);
    return;
  }
  vec2 pan = decode(texelFetch(camera, ivec2(0), 0)) * unit;
  float gap;
  if (scene.b > 0.9) {
    vec3 moved = interpolate(p, pan, phase, gap);
    vec3 a = textureLod(earlier,p,0.0).rgb, b = textureLod(later,p,0.0).rgb;
    float same = 1.0 - smoothstep(0.012,0.06,distanceRGB(a-b));
    // 小字可能落在镜头采样点之间。两端不一致时，优先使用未被固定笔画盖住的一端。
    if (gap > 0.025) {
      vec2 pa = p - phase*pan, pb = p + (1.0-phase)*pan;
      vec3 x = textureLod(earlier,pa,0.0).rgb, y = textureLod(later,pb,0.0).rgb;
      float s0 = distanceRGB(x-textureLod(later,pa,0.0).rgb);
      float s1 = distanceRGB(y-textureLod(earlier,pb,0.0).rgb);
      if (s0 < 0.025 && s1 > s0 + 0.01 && !outside(pb)) moved = y;
      if (s1 < 0.025 && s0 > s1 + 0.01 && !outside(pa)) moved = x;
    }
    // 原位不动还要验证该细节确实没跟镜头走，避免擦掉移过空白处的线。
    if (same > 0.0 && distanceRGB(moved-a)>0.04 && !outside(p-pan) && !outside(p+pan) && canPin(p)) {
      float left = distanceRGB(textureLod(earlier,p-pan,0.0).rgb-b);
      float right = distanceRGB(textureLod(later,p+pan,0.0).rgb-a);
      float support = smoothstep(0.035,0.15,max(left,right));
      moved = mix(moved,a,same*support);
    }
    color = vec4(moved,1);
    return;
  }

  vec2 mean = pan;
  float unstable = 0.0, omega = 0.0;
  if (scene.b < 0.5 && scene.a > 0.56) {
    vec4 field = textureLod(stableFlow,p,0.0);
    mean = pan + (field.xy*255.0-128.0)*0.5*unit;
    field = textureLod(stableFlow,p+(0.5-phase)*mean,0.0);
    mean = pan + (field.xy*255.0-128.0)*0.5*unit;
    unstable = field.b;
    omega = field.a-0.5;
#ifdef CADENCE
    float moving = impulse * smoothstep(0.56,0.66,scene.a);
    mean = mix(mean,tracked,0.25*moving);
    unstable = max(unstable,moving);
#endif
  }

  // 大面积色块换形时，保留较近原画的线条和五官，同时继续沿平滑轨迹移动。
  float risk = smoothstep(0.036, 0.060, total.z) * smoothstep(0.10, 0.17, scene.g)
    * smoothstep(0.42, 0.50, scene.a) * smoothstep(0.001, 0.011, total.a);
  if (scene.b > 0.5) risk = 0.0;
  float localRisk;
  vec2 v = velocity(p, risk, localRisk);
  v = velocity(p + (0.5 - phase) * v, risk, localRisk);
  // 多层交叉时，局部细场也可能沿着错误的轮廓。只有宽场能明显对齐两端才改轨迹。
  if (risk > 0.4) {
    float fineGap, broadGap;
    interpolate(p,v,phase,fineGap);
    if (fineGap > 0.03) {
      vec2 broad = unpackV(textureLod(region,p,0.0))*unit;
      broad = unpackV(textureLod(region,p+(0.5-phase)*broad,0.0))*unit;
      interpolate(p,broad,phase,broadGap);
      v = mix(v,broad,smoothstep(0.03,0.16,fineGap-broadGap));
      localRisk = max(localRisk,risk*smoothstep(0.05,0.22,fineGap));
    }
  }
  float bias = mix(phase, smoothstep(0.32, 0.68, phase), smoothstep(0.30, 0.83, localRisk));
  vec3 result = interpolate(p, v, bias, gap);
  if (unstable < 1.0 && scene.b < 0.5 && gap > 0.05 && localRisk < 0.3) {
    // 交界处的双线性位移可能不属于任何一层。仅在两端颜色不符时重试附近的轨迹。
    vec2 mid = p + (0.5-phase)*v;
    float low = gap;
    vec3 alternative = result;
    for (int i=0; i<4; ++i) {
      vec2 dir = i==0 ? vec2(1,0) : i==1 ? vec2(-1,0) : i==2 ? vec2(0,1) : vec2(0,-1);
      vec2 w = decode(textureLod(vectors,mid+dir*unit*3.0,0.0))*unit;
      float error;
      vec3 candidate = interpolate(p,w,bias,error);
      float cost = error + min(0.06,length((v-w)/unit)*0.012);
      if (cost < low) { low = cost; alternative = candidate; }
    }
    result = mix(result,alternative,0.8*smoothstep(0.02,0.12,gap-low));
  }
  if (unstable > 0.0) {
    vec2 q = vec2(uv.x,1.0-uv.y);
    // 固定镜头内局部换姿势，配准失败时沿旧轮廓短距离前进，等到下一张原画再换形。
    float fixedShot = smoothstep(0.88,0.96,scene.r)*(1.0-smoothstep(0.5,2.5,length(pan/unit)));
    vec4 fit = textureLod(agreementField,p,4.0);
    // 只统计有变化的像素。补偿后若仍有约三分之一的差异，谨慎处理这片区域。
    float uncertain = smoothstep(0.26,0.34,fit.g/max(0.015,fit.r));
    float mismatch = fixedShot*uncertain*smoothstep(0.006,0.019,textureLod(region,p,0.0).a);
    float timeScale = 1.0/(1.0+2.0*phase*mismatch);
    float favor = smoothstep(0.50,0.62,phase*timeScale);
    vec2 fine = (v-mean)/unit;
    mean += 0.90*(1.0-smoothstep(0.6,3.6,length(fine)))*fine*unit;
    vec2 u = mean/unit;
    vec2 r = vec2(-u.y,u.x);
    // 旋转时还要补上圆弧与弦的偏差，防止指尖向掌心收缩。
    vec2 at = p + 0.5*phase*(1.0-phase)*omega*r*unit;
    at = mix(q+phase*mean,at,timeScale);
    // 两端都支持时才移动原位没变的细节。换姿势无法对齐时，只核对正在使用的原画。
    float left = textureLod(activeMap,at-phase*mean,0.0).a;
    float right = textureLod(activeMap,at+(1.0-phase)*mean,0.0).a;
    float movingSupport = mix(min(left,right),mix(left,right,favor),uncertain);
    float activeZone = max(textureLod(activeMap,q,0.0).a,movingSupport);
    vec3 safe = interpolate(at,mean,favor,gap);
    vec3 a = textureLod(earlier,q,0.0).rgb, b = textureLod(later,q,0.0).rgb;
    vec3 stationary = mix(a,b,phase);
    float stay = 1.0-smoothstep(0.0,0.4,activeZone);
    result = mix(result,mix(safe,stationary,stay),unstable);
  }
  if (scene.b < 0.5 && scene.a > 0.42 && length(v / unit) > 6.0) {
    // 物体从固定轮廓后经过。沿运动方向看两侧的变化，沿垂线确认轮廓一直可见。
    vec3 a = textureLod(earlier, p, 0.0).rgb;
    vec3 b = textureLod(later, p, 0.0).rgb;
    float fixedWeight = 1.0 - smoothstep(0.001, 0.007, distanceRGB(a-b));
    if (fixedWeight > 0.0 && canPin(p)) {
      vec2 dir = normalize(v / unit);
      vec2 d = dir * clamp(length(v / unit) * 0.65, 10.0, 24.0) * unit;
      vec2 k = vec2(-dir.y, dir.x) * unit * 2.5;
      vec3 l0 = textureLod(earlier, p-d, 0.0).rgb, l1 = textureLod(later, p-d, 0.0).rgb;
      vec3 r0 = textureLod(earlier, p+d, 0.0).rgb, r1 = textureLod(later, p+d, 0.0).rgb;
      float contrast = min(min(distanceRGB(l0-a), distanceRGB(l1-b)), min(distanceRGB(r0-a), distanceRGB(r1-b)));
      float side = max(distanceRGB(l0-l1), distanceRGB(r0-r1));
      float evidence = distanceRGB(textureLod(earlier,p-k,0.0).rgb - textureLod(later,p-k,0.0).rgb)
                     + distanceRGB(textureLod(earlier,p+k,0.0).rgb - textureLod(later,p+k,0.0).rgb);
      vec2 u = vec2(8,0)*unit;
      vec2 w = vec2(0,8)*unit;
      float lineX = max(distanceRGB(a-textureLod(earlier,p-u,0.0).rgb),distanceRGB(b-textureLod(later,p+u,0.0).rgb));
      float lineY = max(distanceRGB(a-textureLod(earlier,p-w,0.0).rgb),distanceRGB(b-textureLod(later,p+w,0.0).rgb));
      fixedWeight *= 1.0 - smoothstep(0.01,0.05,min(lineX,lineY));
      result = mix(result, a, fixedWeight * smoothstep(0.05, 0.12, side) * smoothstep(0.05, 0.16, contrast)
        * (1.0 - smoothstep(0.001, 0.012, evidence)));
    }
  }
  if (scene.b > 0.5) {
    // 横移镜头同时存在静止图层。只有邻域也不动时才固定内嵌字幕等细节。
    vec3 a = textureLod(earlier, p, 0.0).rgb;
    vec3 b = textureLod(later, p, 0.0).rgb;
    vec3 c0 = textureLod(earlier, p + unit, 0.0).rgb, c1 = textureLod(earlier, p - unit, 0.0).rgb;
    float here = distanceRGB(c0 - textureLod(later, p + unit, 0.0).rgb)
      + distanceRGB(c1 - textureLod(later, p - unit, 0.0).rgb);
    vec3 moved = interpolate(p, pan, phase, gap);
    result = mix(result, moved, 1.0 - smoothstep(0.004, 0.03, gap));
    float stationary = (1.0 - smoothstep(0.003, 0.016, distanceRGB(a - b))) * (1.0 - smoothstep(0.01, 0.08, here));
    // 空白处可能恰好有细线穿过。验证两端都出现了同一条线，且它离开后的背景相符。
    vec3 left = textureLod(later, p - phase * pan, 0.0).rgb;
    vec3 right = textureLod(earlier, p + (1.0 - phase) * pan, 0.0).rgb;
    float detail = max(max(distanceRGB(c0-a), distanceRGB(c1-a)), max(distanceRGB(left-a), distanceRGB(right-a)));
    float both = min(distanceRGB(moved-left), distanceRGB(moved-right));
    float crossing = (1.0 - smoothstep(0.01, 0.05, detail)) * smoothstep(0.04, 0.13, both)
      * (1.0 - smoothstep(0.008, 0.03, gap));
    float follows = 1.0 - smoothstep(0.025, 0.18, length(v-pan)/max(0.001,length(pan)));
    float textureEdge = smoothstep(0.008, 0.04, max(distanceRGB(c0-a),distanceRGB(c1-a)));
    float move = (1.0-textureEdge) * follows * (1.0-smoothstep(0.008,0.03,gap));
    if (stationary > 0.0 && canPin(p)) result = mix(result, a, stationary * (1.0 - max(crossing,move)));
  }

  color = vec4(result, 1);
}`
