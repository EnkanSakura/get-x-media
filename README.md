# X (Twitter) 动态图与视频下载器 (Tampermonkey 脚本)

一个零外部依赖的 Tampermonkey（油猴）用户脚本，用于在 X (`x.com`) 和 Twitter (`twitter.com`) 上获取并下载**动态图 (`animated_gif`)** 与**视频 (`video`)**，并内置**纯前端 GIF89a 编码器**，可直接将 X 上的动态图（实际为 MP4）以及短视频在浏览器本地一键转换为真实的 `.gif` 文件。

## 效果预览

| 动态图下载弹窗（含 GIF 参数设置） | 视频下载弹窗（多分辨率选择） |
| :---: | :---: |
| ![动态图下载弹窗](./screenshots/gif-popover.jpeg) | ![视频下载弹窗](./screenshots/video-popover.jpeg) |

## 安装方法

1. 先在浏览器安装脚本管理器扩展：[Tampermonkey](https://www.tampermonkey.net/)（或 [Violentmonkey](https://violentmonkey.github.io/) / [ScriptCat](https://docs.scriptcat.org/)）。
2. 点击下方任一安装链接，脚本管理器会自动识别 `.user.js` 后缀并弹出安装界面，点击 **安装** 即可（支持后续自动更新）：
   - **GitHub Raw（官方源）**：[点击一键安装](https://raw.githubusercontent.com/EnkanSakura/get-x-media/main/x-media-downloader.user.js)
   - **jsDelivr CDN（国内推荐）**：[点击一键安装](https://cdn.jsdelivr.net/gh/EnkanSakura/get-x-media@main/x-media-downloader.user.js)
3. 安装完成后，打开或刷新 `https://x.com` / `https://twitter.com` 即可使用。

> **本地离线安装（无需网络/无需复制代码）**：若你已克隆本仓库或直接下载了 [x-media-downloader.user.js](./x-media-downloader.user.js)，可在 Tampermonkey「管理面板 → 实用工具 → 从文件导入」中直接选择该文件完成安装。

## 使用说明

1. 浏览时间线、个人主页或推文详情页时，含视频或动态图的推文右下角操作栏会出现一个**下载图标**（动态图推文会额外显示蓝色 `GIF` 角标）。
2. 点击下载图标打开悬浮菜单：
   - **动态图 (`GIF`)**：可点击 **转为 GIF**（本地转换为 `.gif` 后下载），或点击 **下载原版 MP4**。
   - **视频**：可点击 **下载最高画质**、在下方列表挑选指定分辨率 MP4，或点击 **转为 GIF**。
3. 点击菜单右上角的 `⚙` 图标（或点击浏览器油猴扩展菜单中的 `⚙ GIF 转换参数设置`）可随时调整 GIF 帧率、宽度、色彩数和抖动选项，设置会自动保存。

## 主要特性

- **原生风格交互**：自动在包含动态图或视频的推文底部操作栏（及媒体弹窗）注入下载按钮，动态图自动带 `GIF` 角标，自适应 X 的**浅色 / 暗蓝 / 纯黑**三种主题。
- **内置纯前端 MP4 转 GIF 引擎**：
  - 无需外部 CDN、无需后端服务、不受 X 严格 CSP 策略限制。
  - 采用 **5-5-5 中位切分色彩量化 (Median-Cut)** + **Bayer 4×4 有序抖动** + **标准 GIF89a LZW 压缩**（支持逐帧局部调色板与 `NETSCAPE2.0` 无限循环），兼顾画质与体积。
  - 支持自定义 **帧率 (10–24 fps)**、**最大宽度 (360px / 480px / 640px / 720px / 原尺寸)**、**色彩数 (64 / 128 / 256 色)** 与 **有序抖动开关**。
- **多分辨率与多媒体验证**：
  - 支持多清晰度 MP4 视频选择（自动按码率与分辨率排序，一键下载最高画质）。
  - 支持包含多个视频/动态图的混合推文，以及引用推文 (Quoted Tweet) 内的媒体。
  - 支持将普通短视频直接转换为 `.gif`（长视频自动安全截取前约 30 秒，防止内存占用过高）。
- **多层媒体解析机制**：
  1. 页面加载初期 (`document-start`) 无感拦截 X 的 GraphQL/REST API 响应（无需额外请求，支持受保护账号与敏感内容推文）。
  2. 直接解析 DOM `<video>` 源链接作为快速兜底。
  3. 当推文未命中缓存时，按需通过 `cdn.syndication.twimg.com` 与 `api.fxtwitter.com` 自动补全。
- **实时进度条与取消控制**：右下角浮窗实时展示下载百分比或 GIF 逐帧编码进度，随时可取消任务。

## 常见问题

- **首次下载提示域名授权**：Tampermonkey 可能会弹出跨域请求确认窗口（针对 `video.twimg.com` 等域名），选择 **始终允许** 即可。
- **为什么转换长视频为 GIF 较慢？**：GIF 编解码完全在浏览器本地完成。建议转换较长视频时适当降低帧率（如 `10-12 fps`）或最大宽度（如 `360px` / `480px`），速度会快很多且文件体积更小。
