import { fragment, header, motion } from './frameShaders'

// 当前换画和此前两个周期。只存分析像素的轨迹，不保留九张高清原画。
export const HISTORY = 9
const packing = `
vec2 unpackStep(vec2 a) { return (a * 255.0 - 128.0) * 0.25; }
vec2 packStep(vec2 a) { return (clamp(a, -31.75, 31.75) * 4.0 + 128.0) / 255.0; }
bool invalid(vec4 v) { return min(min(v.x, v.y), min(v.z, v.w)) < 0.003; }
`

// 把中点场反查到后一张原画的坐标。RG 存实际运动，BA 存镜头运动，零纹素中断轨迹。
export const recordMotion = motion + packing + `
uniform sampler2D vectors, region;
void main() {
  vec4 scene = texelFetch(camera, ivec2(1,0), 0);
  vec2 pan = decode(texelFetch(camera, ivec2(0), 0));
  if (scene.a > 0.95 || cut(scene, textureLod(region,vec2(0.5),15.0))) {
    color = vec4(0);
    return;
  }
  vec2 v = pan;
  if (scene.b <= 0.9) {
    v = decode(textureLod(vectors, uv, 0.0));
    v = decode(textureLod(vectors, uv - 0.5*v*unit, 0.0));
    if (scene.b > 0.5) {
      vec3 b = textureLod(later, uv, 0.0).rgb;
      float stationary = distanceRGB(textureLod(earlier, uv, 0.0).rgb - b);
      float moved = distanceRGB(textureLod(earlier, uv-pan*unit, 0.0).rgb - b);
      if (moved < 0.01 && stationary > 0.04) v = pan;
      if (stationary < 0.01 && moved > 0.04) v = vec2(0);
    }
  }
  color = max(length(v),length(pan)) > 31.5 ? vec4(0) : vec4(packStep(v), packStep(pan));
}`

const history = Array.from({ length: HISTORY }, (_, i) => 'step' + i)

// 三个脉冲确定最近两次间距。既允许二、三拍交替，也检查每段内所有持画。
// WebGL2 不允许用动态下标选 sampler，纹理访问展开，历史坐标仍沿运动反查。
export const detectCadence = fragment + packing + `
uniform sampler2D ${history.join(', ')};
uniform bool strong;
uniform int count;
vec2 actual[${HISTORY}], cameraStep[${HISTORY}];
vec2 pos;
int available;
void follow(sampler2D field, int i) {
  if (i >= available) return;
  vec4 item = textureLod(field, pos, 0.0);
  if (invalid(item) || any(lessThan(min(pos, 1.0-pos), vec2(0)))) {
    available = i;
    return;
  }
  actual[i] = unpackStep(item.xy);
  cameraStep[i] = unpackStep(item.zw);
  pos -= actual[i] * unit;
}

bool witness(vec2 p, vec2 base) {
  vec4 x = textureLod(step0, p, 0.0);
  vec4 y = textureLod(step1, p-base*unit, 0.0);
  vec4 z = textureLod(step2, p-2.0*base*unit, 0.0);
  if (invalid(x) || invalid(y) || invalid(z) || any(lessThan(min(p, 1.0-p), vec2(0)))) return false;
  return max(length(unpackStep(x.xy)-base),max(length(unpackStep(y.xy)-base),length(unpackStep(z.xy)-base))) < 0.55;
}
// 仅凭 7、1 交替不能判定底层在匀速走 1。两侧必须另有连续移动的证据。
bool supported(vec2 base) {
  for (int i=0; i<4; ++i) {
    vec2 off = unit * (i==0 ? vec2(28,0) : i==1 ? vec2(0,28) : i==2 ? vec2(56,0) : vec2(0,56));
    if (witness(uv+off,base) && witness(uv-off,base)) return true;
  }
  return false;
}
bool matchRhythm(int q, int last, bool relative) {
  int third = q + last;
  if (available < third+2) return false;
  vec2 base = relative ? cameraStep[0] : actual[1];
  vec2 d = actual[0] - base;
  float amp = length(d);
  if (amp < (strong ? 1.35 : 2.35) || amp > (strong ? 30.0 : 24.0)) return false;
  // 强化允许更小的动作，但不能把每帧都在动的快慢交替或往复抖动误作持画。
  float slack = min(0.68, 0.21 * amp);
  bool movingBase = !relative && length(base) > 0.45;
  if (movingBase && length(base) > amp * 0.32) return false;
  vec2 net = d;
  // 二三交替时第四次换画可能在第 7 格。只检查第三次换画前肯定属于持画的部分。
  int end = min(available, third + min(q,last));
  for (int i=1; i<${HISTORY}; ++i) {
    if (i >= end) break;
    vec2 diff = actual[i] - (relative ? cameraStep[i] : base);
    if (i < q) net += diff;
    if (i == q || i == third) {
      // 每次换画可以有不同的幅度，急停、反向抖动和孤立的闪动不借用历史。
      float ratio = length(diff)/amp;
      if (ratio < 0.4 || ratio > 2.3 || dot(d,diff) < amp*length(diff)*(strong ? 0.55 : 0.78)) return false;
    } else if (length(diff) > slack) return false;
  }
  if (dot(net,d) < 0.65*amp*amp || (movingBase && !supported(base))) return false;
  // 记住本次动作以镜头还是屏幕为参照。持画时仍须在同一坐标系判断是否继续。
  color = vec4(packStep(d), float(q) / 3.0, relative ? 0.75 : 1.0);
  return true;
}
void main() {
  color = vec4(0);
  pos = uv;
  available = count;
  ${history.map((s, i) => 'follow(' + s + ', ' + i + ');').join('\n  ')}
  if (available < 6) return;
  if (length(actual[0]-actual[1]) < 0.8 &&
      length(actual[0]-cameraStep[0]-actual[1]+cameraStep[1]) < 0.8) return;
  for (int q=2; q<=3; ++q) for (int last=2; last<=3; ++last) {
    if (matchRhythm(q,last,true) || matchRhythm(q,last,false)) return;
  }
}`

// 坐标位于新原画。候选只能从邻域借用，跨边界必须重验两端真实纹理。
export const settleCadence = fragment + packing + `
uniform sampler2D parent, forwardField, previous;
uniform bool strong;
float agreement(vec4 proposal, vec2 d, float q) {
  if (proposal.a < 0.5 || abs(q-proposal.b) > 0.1) return 0.0;
  return 1.0 - smoothstep(0.55, 1.7, length(unpackStep(proposal.xy)-d));
}
float compareAt(vec2 v) {
  vec2 a = uv - v*unit;
  float sum = 0.0;
  for (int i=0; i<5; ++i) {
    vec2 off = unit * (i==0 ? vec2(0) : i==1 ? vec2(1,0) : i==2 ? vec2(-1,0) : i==3 ? vec2(0,1) : vec2(0,-1));
    sum += distanceRGB(textureLod(earlier,a+off,0.0).rgb - textureLod(later,uv+off,0.0).rgb);
  }
  return sum * 0.2;
}
void main() {
  color = vec4(packStep(vec2(0)),0,0);
  vec4 flow = textureLod(forwardField,uv,0.0);
  if (invalid(flow)) return;
  vec2 v = unpackStep(flow.xy), pan = unpackStep(flow.zw);
  vec2 start = uv - v*unit;
  if (any(lessThan(min(start,1.0-start),vec2(0)))) return;
  vec4 old = textureLod(previous,start,0.0);
  vec2 carry = old.a > 0.6 ? unpackStep(old.xy) : vec2(0);
  vec2 grid = 1.0 / vec2(textureSize(parent,0));
  vec4 seed = textureLod(parent,uv,0.0);
  vec4 candidates[9];
  for (int i=0; i<9; ++i) {
    vec2 off = vec2(i%3-1,i/3-1)*grid;
    candidates[i] = textureLod(parent,uv+off,0.0);
    if (seed.a < 0.5 && candidates[i].a > 0.5) seed = candidates[i];
  }
  vec2 d = unpackStep(seed.xy);
  float votes = 0.0;
  if (seed.a > 0.5) for (int i=0; i<9; ++i) votes += agreement(candidates[i],d,seed.b);
  bool jump = votes >= (strong ? 4.0 : 5.0);
  if (jump) {
    float error = compareAt(v);
    jump = error < (strong ? 0.135 : 0.075);
    if (candidates[4].a < 0.5) {
      // 不向固定文字、相邻背景和只有颜色巧合的纹理扩张。
      float other = min(compareAt(vec2(0)), compareAt(pan));
      jump = jump && other > error + 0.025 && length(v-d) < 1.1 + length(pan);
    }
  }
  float rate = old.b*32.0;
  float releaseFactor = 1.0;
  if (jump) {
    float q = round(seed.b*3.0);
    if (dot(carry,d) < 0.0) carry = vec2(0);
    rate = length(d) / q;
    carry += d;
  } else {
    if (length(carry) < 0.3 || rate < 0.1) return;
    // 突然恢复逐帧时分次追平。无运动时按已确认的速度释放，放完即止。
    vec2 motion = old.a < 0.875 ? v-pan : v;
    if (length(motion) > 0.85) releaseFactor = 1.0/3.0;
  }
  float remaining = min(length(carry)-rate*releaseFactor,rate*2.0);
  if (remaining < 0.2) return;
  color = vec4(packStep(normalize(carry)*remaining),rate/32.0,jump ? seed.a : old.a);
}`

// 沿同色轮廓向内找可靠样本。用整段位移回到前一张原画重验目标颜色。
// 只有中间路径也属于同一色块时才可以连接，避免越过细线或把运动带到背景。
export const refineBoundary = fragment + packing + `
uniform sampler2D parent, forwardField;
void main() {
  color = textureLod(parent,uv,0.0);
  if (color.a > 0.5) return;
  vec4 flow = textureLod(forwardField,uv,0.0);
  if (invalid(flow)) return;
  vec2 pan = unpackStep(flow.zw);
  vec3 b = textureLod(later,uv,0.0).rgb;
  float fixedCost = distanceRGB(b - textureLod(earlier,uv-pan*unit,0.0).rgb);
  float raw = distanceRGB(b - textureLod(earlier,uv,0.0).rgb);
  if (max(raw,fixedCost) < 0.035) return;
  for (int i=0; i<12; ++i) {
    vec2 dir = i%4==0 ? vec2(1,0) : i%4==1 ? vec2(-1,0) : i%4==2 ? vec2(0,1) : vec2(0,-1);
    vec2 offset = dir*unit*(i < 4 ? 4.0 : i < 8 ? 10.0 : 18.0);
    vec4 neighbor = textureLod(parent,uv+offset,0.0);
    if (neighbor.a < 0.68) continue;
    vec2 r = unpackStep(neighbor.xy);
    if (length(r) < 0.5 || abs(dot(normalize(r),dir)) < 0.4) continue;
    vec2 d = r + normalize(r)*neighbor.b*32.0;
    if (distanceRGB(b-textureLod(later,uv+offset,0.0).rgb) > 0.035 ||
        distanceRGB(b-textureLod(later,uv+offset*0.5,0.0).rgb) > 0.035) continue;
    vec2 a = uv-d*unit;
    float err = distanceRGB(b - textureLod(earlier,a,0.0).rgb);
    float errPan = distanceRGB(b - textureLod(earlier,a-pan*unit,0.0).rgb);
    // 外轮廓处半个网格的误差就会采到背景，允许沿已验证的内侧再检查一格。
    vec2 inner = a + dir*unit*2.5;
    err = min(err,distanceRGB(b - textureLod(earlier,inner,0.0).rgb));
    errPan = min(errPan,distanceRGB(b - textureLod(earlier,inner-pan*unit,0.0).rgb));
    if (min(err,errPan)+0.03 < min(raw,fixedCost) && min(err,errPan)<0.035) {
      color = neighbor;
      return;
    }
  }
}`

// 低分辨率背景只保存有实际来源的平坦区域。新画面遮住背景后最多借用两格。
export const rememberBackground = fragment + packing + `
uniform sampler2D parent, forwardField, previous;
void main() {
  color = vec4(0);
  vec4 state = textureLod(parent,uv,0.0);
  if (state.a < 0.5) return;
  vec4 flow = textureLod(forwardField,uv,0.0);
  vec2 p = uv - unpackStep(flow.zw)*unit;
  if (any(lessThan(min(p,1.0-p),vec2(0)))) return;
  vec4 bg = textureLod(previous,p,0.0);
  vec3 a = textureLod(earlier,p,0.0).rgb;
  vec3 b = textureLod(later,uv,0.0).rgb;
  if (bg.a > 0.7 && distanceRGB(a-b)<0.04) { color = vec4(bg.rgb/bg.a,1)*0.65; return; }
  if (distanceRGB(a-b) < 0.04) return;
  vec2 k = unit * 1.5;
  vec3 x = textureLod(earlier,p+k,0.0).rgb, y = textureLod(earlier,p-k,0.0).rgb;
  float edge = max(distanceRGB(x-a),distanceRGB(y-a));
  if (edge < 0.14 && distanceRGB(a-(x+y)*0.5) < 0.04) color = vec4(a,1);
}`

// 固定笔画可细到一个输出像素。每个 RGBA8 装 4×4 个两位计数，覆盖换画和两次持画。
// 只在运动区域检查原图。保持屏幕坐标不变，不能随背景的运动场传递。
export const rememberInk = fragment + packing + `
uniform sampler2D parent, forwardField, previous;
void main() {
  ivec2 cell = ivec2(gl_FragCoord.xy);
  ivec2 size = textureSize(later,0);
  vec4 f = textureLod(forwardField,uv,0.0);
  if (invalid(f)) { color = vec4(0); return; }
  vec2 move = unpackStep(f.xy);
  bool changed = length(move) > 0.85 && textureLod(parent,uv,0.0).a > 0.25;
  uvec4 old = uvec4(round(texelFetch(previous,cell,0)*255.0));
  if (!changed && all(equal(old,uvec4(0)))) { color = vec4(0); return; }
  uvec4 bits = uvec4(0);
  for (int y=0; y<4; ++y) for (int x=0; x<4; ++x) {
    ivec2 at = cell*4+ivec2(x,y);
    uint age = (old[y] >> (2*x)) & 3u;
    if ((!changed && age==0u) || any(greaterThanEqual(at,size))) continue;
    vec3 a = texelFetch(earlier,at,0).rgb;
    vec3 b = texelFetch(later,at,0).rgb;
    if (distanceRGB(a-b)>0.045) continue;
    if (age>0u) age--;
    if (changed) {
      vec2 p = (vec2(at)+0.5)/vec2(size);
      vec2 stepUV = move*unit;
      if (any(lessThan(min(p,1.0-p),abs(stepUV)))) continue;
      float before = distanceRGB(textureLod(earlier,p-stepUV,0.0).rgb-b);
      float after = distanceRGB(textureLod(later,p+stepUV,0.0).rgb-a);
      if (min(before,after)>0.085 || max(before,after)>0.29) age=3u;
    }
    bits[y] |= age << (2*x);
  }
  color = vec4(bits)/255.0;
}`

// 同一次投影左右分别标记目标与来源。只改变局部运动的位置，相机和时间轴照旧。
export const projectVertex = header + packing + `
uniform sampler2D vectors, camera, region, debtA, debtB;
uniform vec2 unit;
uniform float phase, strength;
out vec4 info;
void main() {
  gl_Position = vec4(2,2,0,1);
  gl_PointSize = 1.0;
  info = vec4(0);
  ivec2 dims = textureSize(vectors,0);
  int id = gl_VertexID / 2;
  ivec2 at = ivec2(id % dims.x,id / dims.x);
  vec2 q = (vec2(at)+0.5) / vec2(dims);
  vec4 scene = texelFetch(camera,ivec2(1,0),0);
  vec4 total = textureLod(region,vec2(0.5),15.0);
  if (scene.a > 0.95 || (scene.b < 0.5 && ((scene.r < 0.38 && total.a > 0.14 && scene.g > 0.15) || total.a > 0.42))) return;
  vec4 f = scene.b > 0.9 ? texelFetch(camera,ivec2(0),0) : texelFetch(vectors,at,0);
  vec2 v = phase <= 0.0 || phase >= 1.0 ? vec2(0) : ((f.xy*255.0-128.0)+f.zw)*2.0*unit;
  vec4 a = textureLod(debtA,q-0.5*v,0.0), b = textureLod(debtB,q+0.5*v,0.0);
  vec2 delta = mix(unpackStep(a.xy), unpackStep(b.xy), phase) * strength;
  if (length(delta)<0.12 || max(a.a,b.a)<0.4) return;
  bool source = (gl_VertexID % 2) == 1;
  gl_PointSize = source ? 1.0 : 1.5;
  vec2 p = q + (phase-0.5)*v;
  if (!source) p -= delta*unit;
  if (any(lessThan(min(p,1.0-p),vec2(0)))) return;
  gl_Position = vec4(p.x-(source ? 0.0 : 1.0),2.0*p.y-1.0,0,1);
  // 任意相位投影后通常不在 1/4 像素格点上。B 通道保存沿运动方向的舍入误差。
  vec2 quantized = round(delta*4.0)*0.25;
  float extra = length(delta)-length(quantized);
  info = vec4(packStep(quantized),(128.0+extra*512.0)/255.0,1);
}`

export const projectFragment = header + `
in vec4 info;
out vec4 color;
void main() { color = info; }`

export const correction = packing + `
#define CADENCE
uniform sampler2D projection, backgroundA, backgroundB, ink;
bool fixedInk(vec2 p) {
  ivec2 size = textureSize(later,0);
  ivec2 at = clamp(ivec2(p*vec2(size)),ivec2(0),size-1);
  uint row = uint(round(texelFetch(ink,at/4,0)[at.y%4]*255.0));
  return ((row >> (2*(at.x%4))) & 3u) != 0u;
}
bool retime(inout vec2 p) {
  vec2 at = p * vec2(0.5,1);
  vec4 dest = textureLod(projection,at,0.0);
  if (fixedInk(p)) {
    color = mix(textureLod(earlier,p,0.0),textureLod(later,p,0.0),phase);
    return true;
  }
  if (dest.a > 0.45) {
    vec2 shift = unpackStep(dest.xy) / dest.a;
    float extra = (dest.z*255.0-128.0)/(dest.a*512.0);
    shift *= 1.0 + extra / max(0.25,length(shift));
    vec2 src = p + shift*unit;
    if (all(greaterThanEqual(min(src,1.0-src),vec2(0)))) {
      vec4 origin = textureLod(projection,src*vec2(0.5,1)+vec2(0.5,0),0.0);
      if (origin.a > 0.3 && length(unpackStep(origin.xy)/origin.a-shift) < 1.5) {
        if (fixedInk(src)) return false;
        p = src;
        return false;
      }
    }
  }
  vec4 old = textureLod(projection,at+vec2(0.5,0),0.0);
  if (old.a > 0.6 && dest.a < 0.25) {
    vec4 a = textureLod(backgroundA,p,0.0);
    vec4 b = textureLod(backgroundB,p,0.0);
    vec4 fill = a.a > b.a ? a : b;
    if (fill.a > 0.60) {
      // 新近遮挡时原始高清背景还可访问。持画时只信局部平坦的短期记录。
      vec3 real = textureLod(earlier,p,0.0).rgb;
      vec3 bg = fill.rgb / fill.a;
      color = vec4(distanceRGB(real-bg)<0.04 ? real : bg,1);
      return true;
    }
  }
  return false;
}`
