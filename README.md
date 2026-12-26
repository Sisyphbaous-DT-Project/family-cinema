# Family Cinema · 家庭影院

把 Windows 电脑、Linux 主机或闲置的 ARMv7 安卓机顶盒变成家庭媒体服务器，再用手机、电脑浏览器或安卓 App 观看自己的媒体库。

主服务采用 Go，网页采用 Vue 3 + Vite，安卓 App 采用 Kotlin。网页、视频缓存、番剧聚合、手机辅助解析和追番提醒由同一套系统协作完成。

> 这是一个自托管项目，不是在线影视服务。仓库不包含影片、电视剧、账号、会员凭据或私人配置。

## Windows 一键部署

在本仓库的 [Releases](https://github.com/Sisyphbaous-DT-Project/family-cinema/releases) 下载 Windows 安装器 `.exe`。从 v1.15.1 起，点「开始安装」或「安装 / 更新」时，安装器会从 GitHub 下载当时 `main` 分支的源码，在本机编译并启动服务。无需自己安装开发工具或 Docker。

- **PanSou 默认勾选**，可取消或以后补装；声音转换与字幕工具、登录后启动、手机局域网访问可按需选择。
- 安装页与家庭影院使用同一套 Material 3 配色和控件，支持深浅色；多个下载源后台测速，国内工具镜像直连。
- 安卓 APK 和 Windows 安装器放在同一个 Release。安装器下载已签名的 APK 并交给主服务托管，手机不参与编译。
- 日常点「启动」会使用上次装好的程序。以后想跟进仓库的新提交，打开同一个安装器，选择原安装目录，点「安装 / 更新」即可。

系统要求、目录安排、下载失败处理和手机连接方法见 [Windows 安装说明](docs/windows-installation.md)。自行编译的开发环境要求见下文。

## 功能

- **本地媒体库**：电影、电视剧与番剧分类浏览，网页播放、封面、进度记忆和接着看。
- **资源搜索与 BT 下载**：聚合搜索、测速、下载任务、压缩包处理与入库；也可手动添加磁力或种子。
- **番剧聚合**：Bangumi 推荐与时间表、社区规则选源（每天自动同步，更新前本地验收并保留可用旧版）、多集下载、追番更新与播出提醒。
- **可选下载加速**支持 MP4 分块和 HLS 多路分片。同一局域网内的多台安卓手机可通过 WiFi 一起下载，不使用手机流量。MP4 收尾时，先完成的通道可以分担慢通道剩余的部分。加速默认关闭，下载中也可切换。
- **手机离线缓存**：单集或多选缓存、排队、暂停、继续、取消，以及断网后播放已缓存内容。
- **手机辅助解析与代取**：盒子无法直接解析或读取视频时，可由同一局域网内的安卓 App 协助。
- **声音与字幕**：可选装 ffmpeg 后，自动把浏览器放不了的 AC3/DTS 等声音转成 AAC，抽出内嵌和外挂字幕（含 PGS 图片字幕），播放器里按作品记住字幕选择。
- **管理工具**：上传（离开页面不中断、多设备可见进度、可停止、同名防重）、改名、删除、文件管理、磁盘与下载缓存管理。
- **救援工具箱**：独立的 8089 服务，用于查看状态、日志、磁盘和进行常见修复。
- **网页热更新与应用内更新**：服务器上的网页可同步到 App；App 更新仍须用户在系统安装界面确认。

## 播放器画面增强

打开播放器右上角的「播放设置」。网页和安卓 App 都在观看设备上处理画面，超分和插帧可以分别启用，也可以同时使用。两项默认关闭，按作品记忆，各自有重置按钮。

- **超分辨率**可选效率或质量。自动模式根据片源、播放窗口和设备像素比选择倍率，退出全屏或转屏后会重新计算。也可以指定 1080p、2K（1440p）或 4K（2160p）。保持片源比例，分辨率已经足够时只做线条修复。设置面板显示原始片源、超分输出和实际显示尺寸。
- **实时插帧**支持 30、60、90、120 帧/秒，或 2、3、4、5 倍，也可以输入自定义数值。选择 3 倍能把 24 帧/秒的片源在正常速度下补到 72 帧/秒。目标低于原播放帧率时保留原帧。目标超过屏幕刷新率时，按屏幕刷新时刻合成。实际绘制帧率受设备性能和刷新率影响。

插帧使用双向运动估计和运动补偿，无需下载插帧模型。播放器先估计镜头平移，再跟踪局部轮廓和旋转。同一对原帧之间的多张补帧共用一次运动分析。快速转头等容易撕裂的画面会优先保留较近原帧的线条，切镜时直接显示邻近原帧。开启超分时只对原帧做超分。插帧会等待下一张原帧，画面稍晚显示，延迟会随播放速度和原帧到达时间调整。

超分需要 WebGL 和浮点纹理支持，插帧需要 WebGL2 和逐帧视频回调。片源须允许浏览器读取画面。特效在入场动画结束后启动，左上角短暂显示当前设置。快速运动、遮挡和画内字幕可能出现重影。如遇卡顿，可降低插帧目标、切换到效率档或关闭相应功能。画中画使用原始视频。

### 实时插帧公式

假设一条轮廓从前一帧 I<sub>0</sub> 到后一帧 I<sub>1</sub> 匀速向右移动了 12 个像素。开启 3 倍插帧后，播放器在这段时间的 1/3 和 2/3 处各补一帧。相对于前一帧，轮廓分别向右移动 4 和 8 个像素。

在常规运动场景中，[插帧着色器](media-server/web-src/src/composables/frameShaders.ts#L355-L411) 先沿运动轨迹找到像素 <i>p</i> 在两张原帧中的对应位置，再混合两处的颜色。图中的 <i>t</i> 表示补帧时刻，<i>w</i><sub>t</sub> 表示后一帧的颜色权重。

<p align="center">
  <img src="docs/frame-interpolation.svg" width="533" alt="实时插帧公式。按撕裂风险融合精细和平滑运动场，估计像素位移，计算两帧的取色权重，最后合成中间帧。">
</p>

播放器根据撕裂风险 <i>r</i> 调整精细运动场和平滑运动场各自的权重。风险越高，运动轨迹越平滑，取色也越偏向时间上较近的原帧。上例中，当 <i>r</i> ≥ 0.83 时，第一张补帧只从前一帧取色，第二张只从后一帧取色。轮廓仍沿轨迹移动，快速转头时五官更不容易出现重影或碎裂。

<details>
<summary>查看和复制 LaTeX 公式</summary>

```tex
\begin{aligned}
U &= (1-r)V + r\widetilde V \\[2pt]
v_t &= U\!\left(p+(\tfrac{1}{2}-t)U(p)\right) \\[2pt]
z &= \min\left(1,\max\left(0,\frac{r-0.30}{0.53}\right)\right) \\[2pt]
a &= z^2(3-2z) \\[2pt]
w_t &= (1-a)t + a\,\mathbf{1}_{t\ge 1/2} \\[2pt]
\widehat I_t(p) &= (1-w_t)I_0(p-tv_t) \\[2pt]
&\quad + w_t I_1\!\left(p+(1-t)v_t\right)
\end{aligned}
```

</details>

## 选源与手机验证

播放页会在片源和线路名称下面说明字幕、清晰度、广告和手机辅助播放等情况。不同作品和集数可能有差异。默认把 giriGiriLove 排在第一位，继续观看时优先使用上次的片源和线路。

想自己调整顺序或补充说明，可以编辑 [source-guide.json](media-server/web/static/source-guide.json)。每个片源占一段，把整段移到前面就能优先展示。保存后重新进入播放页即可，具体位置和例子见[片源和线路说明](docs/deployment.md#片源和线路说明)。

同一部番有多种字幕时，优先展示明确标为简体的线路。曾发现画内广告的线路会显示风险提示，仍可手动选择。播放后可看到实际解码分辨率和估算码率，「上次测得」表示此前播放的记录。切换线路会按集号匹配，缺集时可自己选集。

LMM 需要手动验证。电脑上点 LMM 后，在连接同一服务器的 Android App 1.15 或更新版本打开「推荐」，核对番名，点「去验证」完成站点验证。也可以在手机播放页直接点 LMM。验证请求保留 5 分钟，不会打断其他设备正在播放的视频。

在「设置 → 播放源」可查看本地与上游的引擎等级，并手动检查规则。开发者可在 `media-server/` 运行 `go run ./tools/rulecheck`，或在 Windows 上运行 `scripts/check_anime_rules.bat`。离线检查内嵌规则可加 `-dir rules`。详见[部署说明](docs/deployment.md)。

## 组件

| 目录 | 用途 |
| --- | --- |
| `media-server/` | 主服务，默认端口 8088；含 Vue 源码和可直接嵌入的网页构建产物 |
| `android/` | 安卓 App，最低 Android 8（API 26） |
| `rescue-server/` | 独立救援工具箱，默认端口 8089 |
| `mikan-proxy/` | 可选的自托管 mikan 请求转发器 |
| `pansou/` | PanSou 固定上游版本的 ARMv7 补丁与构建脚本，默认端口 8888 |
| `windows/` | Windows 原生一键部署程序与构建脚本 |
| `scripts/` | 服务控制、Android 发布与发行打包脚本 |
| `tools/` | Windows 运维面板与 ADB 屏幕查看器 |

## 环境要求

- Go 1.25
- Node.js 22.12 或更新版本，以及 npm
- 构建 Android App：JDK 17、Android SDK 34、Gradle 8.7
- 部署到参考机顶盒：ARMv7 Linux/Android、ADB、BusyBox、可写媒体目录
- 可选：`ffmpeg` / `ffprobe`（声音转换与字幕提取，不随仓库提供，见 [部署文档](docs/deployment.md)）
- 运维面板：Python 3.10+；屏幕查看器另需 Pillow 和 ADB

参考设备运行 Android 4.4 / ARMv7。普通 Linux 服务器也可以运行主服务，但目录、存储和救援脚本需要按自己的系统调整。救援服务使用的 `/system/bin`、ADB 与挂载操作是面向安卓盒子的。

## 快速开始

### 1. 配置并运行主服务

```bash
cd media-server
cp config.example.json config.json
# 编辑 config.json，把媒体目录换成自己的目录
# Windows 可将 cp 换成 copy

go test ./...
go run .
```

浏览器打开 `http://127.0.0.1:8088`。`config.json` 被 Git 忽略，不要提交真实路径或令牌。配置文件字段见 [部署说明](docs/deployment.md)。

### 2. 修改并构建网页

仓库已经带有主服务所需的网页三文件，只有修改网页时才需要重新构建：

```bash
cd media-server/web-src
npm ci
npm run typecheck
npm run build
```

构建输出固定为 `media-server/web/index.html`、`app.js`、`style.css`，供 Go embed 与 App 热更新使用。

开发服务器默认把 API 转发到 `http://127.0.0.1:18088`。要连接自己的盒子，可显式设置：

```bash
API_TARGET=http://box.local:8088 npm run dev
```

### 3. 构建安卓 App

先把 JDK、Android SDK 与 Gradle 配置好，确保 `JAVA_HOME`、`ANDROID_HOME` 正确且 `gradle` 在 PATH 中：

```bash
cd android
gradle --no-daemon assembleDebug
```

Windows 也可以运行 `build_apk.bat`。输出是 `app/build/outputs/apk/debug/app-debug.apk`。这是用于开发验证的 debug 包，不是正式发布签名包。

正式 APK 使用独立的发行签名，构建方法见 [Android 发布说明](docs/android-release.md)。签名私钥不保存在仓库或安装器中。

首次使用 App 时让它自动发现盒子，或者在设置中填写 `http://<你的盒子地址>:8088`。手机辅助解析、手机代取与追番通知需要额外权限，应按实际需要使用。

## 构建 ARMv7 服务

```bash
cd media-server
CGO_ENABLED=0 GOOS=linux GOARCH=arm GOARM=7 \
  go build -buildvcs=false -ldflags "-s -w" -o media-server-armv7 .
```

部署、救援工具箱、可选代理与 PanSou 的说明见 [docs/deployment.md](docs/deployment.md)。

## 安全边界

**主服务和救援服务面向可信家庭局域网，没有面向公网的身份认证。**

- 不要把 8088、8089、8888 或 ADB 端口直接映射到公网。
- 文件管理、删除、清缓存、服务重启与挂载修复会影响真实数据，只应让可信设备访问。
- 手机代取只在解析助手开启时工作，并使用随机限时令牌；不需要时请关闭解析助手。
- `mikan-proxy` 必须配置 `PROXY_TOKEN` 才会启动。HTTP 本身不加密，跨不可信网络使用时应增加 HTTPS 或加密隧道，并限制来源地址。
- 备份配置与媒体数据后再做部署或升级；不要将真实令牌、私钥或配置提交到仓库。

安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 内容与来源

本项目提供媒体管理与播放工具，不提供内容托管。搜索站点、Bangumi、社区规则及网盘服务由各自运营方负责，可用性会随站点变化。请只下载、保存和播放你有权使用的内容，并遵守所在地区法律、站点条款与版权要求。

番剧规则来自 [KazumiRules](https://github.com/Predidit/KazumiRules)，使用 MIT 许可；项目仅借鉴 Kazumi 的规则思路，未复制其应用源码。PanSou 补丁基于 [fish2018/pansou](https://github.com/fish2018/pansou)，同样保留 MIT 许可。

## 开源许可

本项目源码采用 [Apache License 2.0](LICENSE)，版权持有人为 **C₂₂H₂₅NO₆**（GitHub 昵称）。

第三方组件仍使用各自的许可证。署名、上游地址、许可差异及 npm 许可盘点见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)，许可证原文保存在 `media-server/rules/LICENSE` 与 `third_party/licenses/`。

## 参与开发

欢迎提交问题与改进。开发、测试和隐私要求见 [CONTRIBUTING.md](CONTRIBUTING.md)。
