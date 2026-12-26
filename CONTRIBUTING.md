# 参与开发

## 开发原则

- 保持现有目录结构与 Go、Vue、Kotlin 的代码风格，不为小改动引入新框架。
- 源代码与 Shell 脚本使用 UTF-8、LF 换行；Windows bat 使用 CRLF。
- 注释与面向用户的说明使用清楚、专业的简体中文。
- 新功能或修复应覆盖真实的失败路径，但不要为现实中不会出现的输入堆砌防御逻辑。
- 如果修改了文档所描述的行为，请同步更新相关文档与第三方声明。

## 提交前检查

```bash
cd media-server
go test -count=1 ./...

cd web-src
npm ci
npm run typecheck
node --test test/videoEnhancement.test.mjs
npm run build

cd ../../rescue-server
go test ./...

cd ../mikan-proxy
go test ./...

cd ../android
gradle --no-daemon assembleDebug
```

画面增强的时序测试使用能直接加载 TypeScript 的 Node.js（例如 Node.js 24）。修改插帧或动画节奏时，在 `media-server/web-src` 运行 `npm run dev`，从终端显示的本地地址打开 `/test/frameCadence.html`，点击「运行回归」。该页使用 WebGL2 检查逐帧、二拍、三拍、二三交替、同向运镜、固定笔画和挥手的实际输出，运行时会短暂使用显卡。挥手用例覆盖关闭节奏、自动和强化三档，在换画、持画和补帧时检查轮廓长度、手的位置和面积，以及相邻细线是否缺失或重复。另用复杂背景检查两种幅度的挥手。描边笔画用例在全屏一拍二和局部一拍三的移动背景上分别检查短竖、斜线、字芯和描边，局部运动还覆盖大字遮住检测点的情况。

修改 ARMv7 或部署相关代码时，再执行对应交叉构建；修改 PanSou 补丁时，验证固定上游提交能够应用补丁并编译。

## 隐私与数据

不要提交：

- 私钥、访问令牌、真实 `.env`、`config.json`、签名文件或本机路径；
- 真实媒体库、观看记录、下载记录、日志、会话记录或他人个人信息；
- 编译产物、`node_modules`、Gradle 缓存、APK 或从设备提取的固件；
- 未确认许可的第三方源码、规则或图片。

示例统一使用 `box.local`、`proxy.example.com` 和空白令牌。发现秘密曾进入提交时，不要只新增一次“删除秘密”的提交，应先撤销公开访问、更换凭据，再清理历史。

## 许可

提交即表示你有权提供相应改动，并同意本项目以 Apache-2.0 发布。第三方材料必须保留原始许可证与署名，不能把 MIT、BSD、MPL 等其他许可的材料直接标为本项目所有。
