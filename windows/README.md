# Windows 一键部署器

使用 Windows 内置 .NET Framework 4.x，目标为 Windows 10/11 x64。安装器在安装和更新时获取 GitHub 上的 `main` 源码，使用独立的 Go 1.25.5 编译主服务和可选的 PanSou。网页使用仓库内已构建的文件，APK 从同一发布版本下载，用户无需安装 Node.js 或 Android 开发环境。

## 构建

发布维护者准备不含私密信息的 `release-settings.json`，运行：

```powershell
.\windows\build.ps1 -Settings C:\Release\release-settings.json -Output C:\Release\FamilyCinema-Setup.exe
```

发行配置包括 `Version`、`SourceUrl`、`ApkUrl`、`ApkSha256`、`ApkVersionCode`、`ApkVersionName`、`GoVersion`（省略 `go` 前缀）、`GoSha256` 和 `PansouSha256`。默认配置中的 `SourceUrl` 指向 `archive/refs/heads/main.zip`。每次安装直接向 GitHub 获取源码，不复用旧源码包。旧的自定义配置仍可显式提供 `SourceSha256` 来选用指定的快照。

默认发行配置使用 `"FFmpegLatest": true`。仅在安装或修复时勾选声音工具，安装器才读取 FFmpeg-Builds 的 `latest/checksums.sha256`，按数字版本选择最新 Windows x64 LGPL 共享版。ZIP 可从镜像下载，清单只取自上游。解压后保留 DLL、许可和说明，并执行 ffmpeg 与 ffprobe 的版本检查。定制发行仍可关闭此选项并指定 `FFmpegUrl` 和 `FFmpegSha256` 来锁定版本。

APK 和盘搜可使用 gh-proxy.org、gh-proxy.com、ghfast.top、ghproxy.net 与官方地址，Go 可使用阿里云、中科大和官方源。安装器会并行测速、复用校验通过的文件，下载失败时切换备用地址。编译前也对 goproxy.cn、goproxy.io 的实际模块 ZIP 取样测速，并保留 Go 校验数据库验证。

国内 Go 和工具镜像使用直连，避免继承电脑上的显式代理后绕远；其他下载遵循当前网络的可用代理设置。编译器的 `NO_PROXY` 只设置在本次子进程中，保留原值，不修改系统代理或其他软件。代理的 TUN 模式仍由用户自己的网络工具控制。

## 使用

双击 EXE，选择两个分开的专用文件夹。盘搜默认启用，FFmpeg 可选。勾选声音处理后，原有媒体处理流程会转换声音并在校验成功后替换原视频。安装器不删除媒体。

启动、停止、打开网页、下载手机 App 与日志入口位于同一窗口。允许局域网访问时主服务监听局域网；需要时点击“允许手机访问”，Windows 会请求管理员权限，仅为专用网络、同一子网添加 TCP 网页端口与 UDP 45222 发现规则。公共网络和盘搜端口不开放。PanSou 在编译时仅将监听地址改为 127.0.0.1，通过主服务同源 API 使用，不直接向局域网开放。

登录后自动启动使用当前用户的 Run 注册表项。关闭窗口不会停止已经启动的服务。电脑休眠或关机后服务不可用；此选项不等于无需登录的系统服务。

安装目录里的 `config.json` 保存配置，`data/` 保存规则、缓存与媒体处理记录，`versions/` 保留当前与上一个程序版本，`logs/` 保存日志，`tools/` 和 `cache/` 保存便携编译器与可复用下载。启动器通过 `FAMILY_CINEMA_DATA` 告诉主服务在哪里读取用户可选的 `data/source-guide.json`。没有自定义说明时，主服务使用随网页提供的默认说明。

高级配置（例如自有 mikan 代理）可在停止服务后编辑安装目录的 `config.json`，再次启动时自动复制到活动程序目录。安装器不提供共享代理、令牌或公网部署。

## 自动验证

```powershell
FamilyCinema-Setup.exe --self-test
FamilyCinema-Setup.exe --install --root C:\CinemaApp --media D:\CinemaMedia --pansou true --ffmpeg false --lan false --autostart false --no-start
FamilyCinema-Setup.exe --start --root C:\CinemaApp
FamilyCinema-Setup.exe --stop --root C:\CinemaApp
```

命令行日志可通过环境变量 `FAMILY_CINEMA_SETUP_LOG` 指定输出文件。`--install` 会完整下载、校验并编译；`--no-start` 只安装不启动。无人值守验证不要使用真实媒体目录。
