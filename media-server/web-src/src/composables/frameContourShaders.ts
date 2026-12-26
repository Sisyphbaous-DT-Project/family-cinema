import { motion } from './frameShaders'

// 平涂交界处的细光流容易翻折。只让能改善两端配准的点参与局部刚体拟合。
// 另外保存屏幕坐标下的活动范围，保护持续静止的细节。
export const observe = motion + `
uniform sampler2D parent;
void main() {
  vec4 scene = texelFetch(camera,ivec2(1,0),0);
  // 复杂背景上的重复原画不能把活动区扩到全屏，上一格的范围由节奏层保留。
  if (scene.g < 0.002 && scene.a < 0.56) { color = vec4(0); return; }
  if (scene.b > 0.5 || scene.a < 0.56 || scene.a > 0.95) { color = vec4(0,0,0,1); return; }
  vec2 pan = decode(texelFetch(camera,ivec2(0),0));
  vec2 v = decode(textureLod(parent,uv,0.0));
  vec2 d = v - pan;
  vec2 a = uv-v*unit*0.5, b = uv+v*unit*0.5;
  vec3 x = textureLod(earlier,a,1.0).rgb, y = textureLod(later,b,1.0).rgb;
  float left = distanceRGB(x-textureLod(later,a+pan*unit,1.0).rgb);
  float right = distanceRGB(y-textureLod(earlier,b-pan*unit,1.0).rgb);
  float err = distanceRGB(x-y);
  float raw = mix(min(left,right),max(left,right),0.28);
  float good = smoothstep(0.006,0.046,raw-err)*(1.0-smoothstep(0.045,0.16,err));
  if (good > 0.0) {
    float spread = 0.0;
    for (int i=0; i<4; ++i) {
      vec2 axis = i==0 ? vec2(1,0) : i==1 ? vec2(-1,0) : i==2 ? vec2(0,1) : vec2(0,-1);
      spread = max(spread,length(v-decode(textureLod(parent,uv+2.0*axis*unit,0.0))));
    }
    good *= 1.0-smoothstep(0.65,2.15,spread);
  }
  float activity = distanceRGB(textureLod(earlier,uv,1.0).rgb-textureLod(later,uv,1.0).rgb);
  // 大片平涂换形时，同色点也可能正在移动。小范围动作保留窄边界，避免带动旁边的背景。
  if (scene.g > 0.03) {
    float surrounding = distanceRGB(textureLod(earlier,uv,3.0).rgb-textureLod(later,uv,3.0).rgb);
    activity = max(activity,surrounding*smoothstep(0.03,0.075,scene.g));
  }
  color = vec4((128.0+d*2.0)/255.0,good,smoothstep(0.006,0.033,activity));
}`

// 以可靠跟踪点的加权中心为原点拟合角速度。票数不足或方向相互冲突时只保留邻域均值。
export const continuity = motion + `
uniform sampler2D parent, reverseField;
void main() {
  vec4 scene = texelFetch(camera,ivec2(1,0),0);
  if (scene.b > 0.5 || scene.a < 0.56 || scene.a > 0.95) { color = vec4(0,0,0,1); return; }
  vec2 pan = decode(texelFetch(camera,ivec2(0),0));
  vec4 anchors = textureLod(reverseField,uv,0.0);
  vec2 guide = unpackV(anchors)-pan;
  vec2 sum = vec2(0), reliable = vec2(0), position = vec2(0);
  float norm = 0.0, square = 0.0, mass = 0.0, speed = 0.0, radius = 0.0, spin = 0.0;
  float confirm = smoothstep(3.0,18.0,length(guide))*anchors.w;
  for (int j=-5; j<=5; j++) for (int i=-5; i<=5; i++) {
    vec2 k = vec2(i,j);
    vec2 off = k*6.0;
    vec4 hit = textureLod(parent,uv+off*unit,0.0);
    vec2 d = (hit.xy*255.0-128.0)*0.5;
    float w = exp(-dot(k,k)*0.14);
    float supports = smoothstep(-0.25,0.8,dot(guide,d)/max(0.25,length(guide)*length(d)));
    float good = exp(-dot(k,k)*0.065)*hit.b*mix(1.0,0.02+0.98*supports,confirm);
    sum += w*d;
    square += w*dot(d,d);
    norm += w;
    reliable += good*d;
    mass += good;
    speed += good*length(d);
    position += good*off;
    radius += good*dot(off,off);
    spin += good*dot(vec2(-off.y,off.x),d);
  }
  vec2 mean = sum/norm, center = position/max(0.001,mass);
  vec2 side = vec2(-center.y,center.x);
  float rate = (spin-dot(side,reliable))/max(0.001,radius-dot(center,position)+10.0*mass);
  vec2 fit = reliable/max(0.001,mass)-clamp(rate,-0.5,0.5)*side;
  float confidence = smoothstep(0.45,0.90,length(reliable)/max(0.001,speed))*smoothstep(0.035,0.26,mass);
  // 大块轮廓相互遮挡且两帧相关性低时，避免沿其中一侧的姿势外推另一侧。
  confidence *= 1.0-smoothstep(0.10,0.17,scene.g)*(1.0-smoothstep(0.60,0.85,scene.r));
  vec2 best = mix(mean,fit,confidence);
  float variance = max(0.0, square/norm-dot(mean,mean));
  float risk = smoothstep(0.36,4.0,variance)*smoothstep(0.56,0.66,scene.a);
  color = vec4((128.0+best*2.0)/255.0,risk,0.5+clamp(rate,-0.5,0.5)*confidence);
}`

// 在规则网格上统计原位差值和补偿残差，用相同的活动区域衡量配准是否可信。
export const assess = motion + `
uniform sampler2D parent;
void main() {
  vec4 scene = texelFetch(camera,ivec2(1,0),0);
  color = vec4(0);
  if (scene.b > 0.5 || scene.a < 0.56 || scene.a > 0.95 || scene.r < 0.88) return;
  vec2 pan = decode(texelFetch(camera,ivec2(0),0));
  for (int y=0; y<4; y++) for (int x=0; x<4; x++) {
    // 128×64 个格子，每格覆盖 4×4 个样本。缩小后再相除，避免空白区域冲淡局部误差。
    vec2 p = uv+(vec2(x,y)-1.5)/vec2(512,256);
    vec2 v = (pan + (textureLod(parent,p,0.0).xy*255.0-128.0)*0.5)*0.5*unit;
    float diff = distanceRGB(textureLod(earlier,p,1.0).rgb-textureLod(later,p,1.0).rgb);
    float err = distanceRGB(textureLod(earlier,p-v,1.0).rgb-textureLod(later,p+v,1.0).rgb);
    float w = clamp((diff-0.01)*6.0,0.0,1.0);
    color.rg += (w/16.0)*vec2(1.0,min(1.0,err/max(0.02,diff)));
  }
}`
