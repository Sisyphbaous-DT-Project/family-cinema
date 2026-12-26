import { fragment, motion } from './frameShaders'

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
  color = vec4(packStep(vec2(0)),128.0/255.0,0);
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
  // B 的正负区分屏幕和镜头坐标，A 单独保留有效覆盖率，供双线性采样累加。
  float speed = old.b*255.0-128.0;
  bool relative = speed < 0.0;
  float rate = abs(speed)*0.125;
  float releaseFactor = 1.0;
  if (jump) {
    float q = round(seed.b*3.0);
    if (dot(carry,d) < 0.0) carry = vec2(0);
    relative = seed.a < 0.875;
    rate = length(d) / q;
    carry += d;
  } else {
    if (length(carry) < 0.3 || rate < 0.1) return;
    // 突然恢复逐帧时分次追平。无运动时按已确认的速度释放，放完即止。
    vec2 motion = relative ? v-pan : v;
    if (length(motion) > 0.85) releaseFactor = 1.0/3.0;
  }
  float remaining = min(length(carry)-rate*releaseFactor,rate*2.0);
  if (remaining < 0.2) return;
  color = vec4(packStep(normalize(carry)*remaining),(128.0 + (relative ? -8.0 : 8.0)*rate)/255.0,1);
}`

// 稀疏投票只提供位移证据。两次一维高斯加权，把同一轮廓附近的证据汇成连续逆映射。
// 无支持处逐渐回到原位，避免一个孤立样本拖走整片画面。只滤位移，不模糊原画。
export const smoothCadence = fragment + packing + `
uniform sampler2D parent, forwardField, activeMap, previous;
uniform float stride;
void main() {
  bool horizontal = stride > 0.0;
  vec2 axis = (horizontal ? vec2(1,0) : vec2(0,1)) / vec2(textureSize(parent,0));
  vec3 shift = vec3(0);
  float support = 0.0, norm = 0.0;
  for (int i=-8; i<=8; ++i) {
    float x = float(i)*2.0 - sign(float(i))*0.5;
    float w = exp(-x*x/72.0) * (i == 0 ? 0.5 : 1.0);
    vec2 p = uv + axis*x;
    vec4 state = textureLod(parent,p,0.0);
    vec2 d = unpackStep(state.xy);
    float speed = (state.b*255.0-128.0)*0.25;
    if (horizontal) {
      vec4 flow = textureLod(forwardField,p,0.0);
      vec2 v = unpackStep(flow.xy)-unpackStep(flow.zw);
      speed = state.a*dot(v,d)/max(0.2,length(d));
    }
    shift += vec3(d,speed)*w;
    support += state.a*w;
    norm += w;
  }
  shift /= norm;
  support /= norm;
  if (!horizontal) {
    shift /= max(support,0.125);
    // 纵向合并后，A 改存近三格的活动范围，覆盖一拍三的两次持画。
    support = textureLod(previous,uv,0.0).a-0.31;
    for (int j=-1; j<=1; j++) for (int i=-1; i<=1; i++)
      support = max(support,textureLod(activeMap,uv+2.0*vec2(i,j)*unit,0.0).a);
  }
  color = vec4(packStep(shift.xy),packStep(shift.zz).x,support);
}`

// 固定笔画可细到一个输出像素。每个 RGBA8 装 4×4 个两位计数，3 表示确认。
// 只在运动区域检查原图。保持屏幕坐标不变，不能随背景的运动场传递。
export const rememberInk = fragment + packing + `
uniform sampler2D parent, forwardField, previous, camera, debtA;
// 在四角和两轴上找同向运动，至少三个独立位置支持才采用。越界或无效样本不能投票。
bool followsLayer(vec2 direction) {
  const vec2 offsets[8] = vec2[8](
    vec2(-48,-32), vec2(-48,32), vec2(48,-32), vec2(48,32),
    vec2(-64,0), vec2(64,0), vec2(0,-40), vec2(0,40));
  int votes = 0;
  for (int i=0; i<8; ++i) {
    vec2 q = uv + offsets[i]*unit;
    if (any(lessThan(min(q,1.0-q),vec2(0)))) continue;
    vec4 flow = textureLod(forwardField,q,0.0);
    vec2 w = unpackStep(flow.xy);
    if (invalid(flow) || dot(w,direction)<=0.90*length(direction)*max(1.5,length(w))) continue;
    if (++votes>=3) return true;
  }
  return false;
}
// 同色的指缝也可能看似静止。沿同一方向复核笔画宽度和延续性，不能只看一个点。
bool contrast(vec2 p, vec2 w, vec3 a, vec3 b) {
  vec3 l = textureLod(earlier,p-w,0.0).rgb-a, r = textureLod(earlier,p+w,0.0).rgb-a;
  vec3 x = textureLod(later,p-w,0.0).rgb-b, y = textureLod(later,p+w,0.0).rgb-b;
  return min(dot(l,r),dot(x,y)) > 0.01 &&
    min(min(distanceRGB(l),distanceRGB(r)),min(distanceRGB(x),distanceRGB(y))) > 0.085;
}
bool matches(vec2 p, vec3 a, vec3 b) {
  return distanceRGB(textureLod(earlier,p,0.0).rgb-a) + distanceRGB(textureLod(later,p,0.0).rgb-b) < 0.05;
}
bool stroke(vec2 p, vec2 axis, vec2 pixel, vec3 a, vec3 b) {
  vec2 w = axis*pixel*3.0, h = axis.yx*pixel;
  if (!contrast(p,w,a,b)) return false;
  for (int i=-1; i<=1; i+=2) {
    vec2 t = h*float(i);
    if (matches(p+t,a,b) && matches(p+t*3.0,a,b) &&
        matches(p+t*6.0,a,b) && contrast(p+t*6.0,w,a,b)) return true;
  }
  return false;
}
void main() {
  ivec2 cell = ivec2(gl_FragCoord.xy);
  ivec2 size = textureSize(later,0);
  vec4 f = textureLod(forwardField,uv,0.0);
  if (invalid(f)) { color = vec4(0); return; }
  vec4 field = textureLod(parent,uv,0.0);
  vec2 shift = unpackStep(field.xy);
  vec2 pan = unpackStep(f.zw);
  vec4 scene = texelFetch(camera,ivec2(1,0),0);
  bool trusted = scene.b > 0.5 && length(pan) > 0.5;
  vec2 move = trusted ? pan : pan + unpackStep(field.zz).x*shift/max(0.25,length(shift));
  // 大字会盖住周围的运动证据。即使镜头估计没有全局共识，也可能适用于局部滚动层。
  if (!trusted && length(shift)>0.10 && (scene.a < 0.56 || length(pan)>0.5)) {
    vec2 direction = length(pan)>0.5 ? pan : move;
    if (length(direction)>0.75 && followsLayer(direction)) {
      move = direction;
      trusted = true;
    }
  }
  bool changed = length(move) > 0.75 && length(shift) > 0.10;
  uvec4 old = uvec4(round(texelFetch(previous,cell,0)*255.0));
  // 持画不算新证据。上一端仍有位移时，最后一次追平也需留住固定笔画。
  if (!changed && (all(equal(old,uvec4(0))) ||
      (length(shift)<0.1 && length(unpackStep(textureLod(debtA,uv,0.0).xy))<0.1))) {
    color = vec4(0);
    return;
  }
  uvec4 bits = uvec4(0);
  for (int y=0; y<4; ++y) for (int x=0; x<4; ++x) {
    ivec2 at = cell*4+ivec2(x,y);
    uint age = (old[y] >> (2*x)) & 3u;
    if ((!changed && age==0u) || any(greaterThanEqual(at,size))) continue;
    vec3 a = texelFetch(earlier,at,0).rgb;
    vec3 b = texelFetch(later,at,0).rgb;
    if (distanceRGB(a-b)>0.045) continue;
    if (changed) {
      vec2 p = (vec2(at)+0.5)/vec2(size);
      vec2 stepUV = move*unit;
      if (any(lessThan(min(p,1.0-p),abs(stepUV)))) continue;
      float before = distanceRGB(textureLod(earlier,p-stepUV,0.0).rgb-b);
      float after = distanceRGB(textureLod(later,p+stepUV,0.0).rgb-a);
      if (min(before,after)<=0.085 && max(before,after)<=0.29) {
        // 位移恰巧跨到下一根同色笔画时，再检查半程。
        if (!trusted) continue;
        float left = distanceRGB(textureLod(earlier,p-stepUV*0.5,0.0).rgb-b);
        float right = distanceRGB(textureLod(later,p+stepUV*0.5,0.0).rgb-a);
        if (max(left,right)<0.2) continue;
      }
      // 平移可信时直接按屏幕坐标保护。运动较难判断时，短笔、斜笔用连续三次
      // 换画的证据确认，避免把手指间偶然露出的同色背景也钉死。
      vec2 pixel = 1.0 / vec2(size);
      if (trusted || age>=2u || stroke(p,vec2(1,0),pixel,a,b) || stroke(p,vec2(0,1),pixel,a,b)) age=3u;
      else age++;
    }
    bits[y] |= age << (2*x);
  }
  color = vec4(bits)/255.0;
}`

export const correction = packing + `
#define CADENCE
uniform sampler2D debtA, debtB, ink;
uniform float strength;
bool fixedInk(vec2 p) {
  ivec2 size = textureSize(later,0);
  ivec2 at = clamp(ivec2(p*vec2(size)),ivec2(0),size-1);
  uint row = uint(round(texelFetch(ink,at/4,0)[at.y%4]*255.0));
  return ((row >> (2*(at.x%4))) & 3u) == 3u;
}
bool touchesInk(vec2 p) {
  vec2 cells = p*vec2(textureSize(later,0))/(4.0*vec2(textureSize(ink,0)));
  if (all(equal(textureLod(ink,cells,0.0),vec4(0)))) return false;
  vec2 d = 0.499/vec2(textureSize(later,0));
  vec2 e = vec2(d.x,-d.y);
  return fixedInk(p-d) || fixedInk(p+d) || fixedInk(p-e) || fixedInk(p+e);
}
bool shifted = false;
vec2 tracked = vec2(0);
float impulse = 0.0;
bool retime(inout vec2 p) {
  vec4 scene = texelFetch(camera,ivec2(1,0),0);
  if (scene.a > 0.95 || cut(scene,textureLod(region,vec2(0.5),15.0))) return false;
  vec2 pan = decode(texelFetch(camera,ivec2(0),0))*unit;
  vec4 first = textureLod(debtA,p-phase*pan,0.0);
  vec2 a = unpackStep(first.xy);
  vec4 field = textureLod(debtB,p+(1.0-phase)*pan,0.0);
  vec2 b = unpackStep(field.xy);
  vec2 delta = mix(a,b,phase)*strength;
  float speed = unpackStep(field.zz).x;
  tracked = pan + speed*b*unit/max(0.25,length(b));
  impulse = smoothstep(0.2,1.0,length(b)-length(a))*smoothstep(0.5,1.5,speed);
  if (length(delta)<0.01) return false;
  // 每个端点只取自己的活动历史。相邻帧对在 t=1 和 t=0 应给出相同的采样位置。
  if (first.a < 0.35 && phase < 1.0)
    a *= smoothstep(0.13,0.35,max(first.a,textureLod(debtA,p+a*unit*strength,0.0).a));
  if (field.a < 0.35 && phase > 0.0)
    b *= smoothstep(0.13,0.35,max(field.a,textureLod(debtB,p+b*unit*strength,0.0).a));
  vec2 src = p + mix(a,b,phase)*unit*strength;
  shifted = true;
  if (fixedInk(p) || ((phase <= 0.0 || phase >= 1.0) && touchesInk(src))) {
    color = mix(textureLod(earlier,p,0.0),textureLod(later,p,0.0),phase);
    return true;
  }
  p = src;
  return false;
}`
