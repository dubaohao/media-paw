<p align="center"> [中文] | [<a href="README_en.md">English</a>] | [<a href="README_es.md">Español</a>]</p>

# 📑简介
猫爪(media-paw) 资源嗅探扩展，能够帮你筛选列出当前页面的资源。

# ✨功能特性

## 资源嗅探
- 自动嗅探当前页面的媒体资源，侧边栏实时列出视频 / 音频 / 图片 / 文件等
- 支持 m3u8、MPD、直播流等特殊资源，提供类型 / 后缀 / 正则筛选与关键词搜索
- 支持按名称、大小、时长排序，单个资源预览、复制地址、勾选批量下载
- 深度搜索与屏蔽列表，可发现更多资源、也可屏蔽不想抓取的站点
- 侧边栏资源列表按待办队列展示：排队中 / 下载中 / 合并中 / 完成 / 失败一目了然

## 下载能力
- **m3u8 下载页**：多任务并发下载，任务级并发与单视频分片并发都可实时调整；超出并发自动排队、按 FIFO 补位
- 失败分片自动重试；失败分片很少时（成功率 > 98% 且失败分片 ≤ 10）自动跳过坏分片合并完成
- 失败任务会保留已下载数据，支持「重下失败项」「跳过失败并合并」或整部重新下载
- 支持暂停 / 继续、取消下载、从头重试，卡片内可直接预览 m3u8（hls.js）
- **MPD 下载页**：多任务并发（上限 2，超出排队）、任务记录持久化与刷新恢复、多开页面保护
- **文件下载器**：多线程下载普通文件，支持合并下载
- 在线 FFmpeg 转码：仅音频提取、MP4 转封装，也可「发送到 FFmpeg」
- 边下边存（StreamSaver）、另存为、下载完成自动关闭下载页

## 集成与配置
- 发送到 Aria2 RPC、外部程序 / 自定义协议、MQTT
- 复制模板、标题规则、文件名规则、标签替换、自定义 CSS
- 多语言界面（中文 / 繁体 / 英语 / 日语 / 西班牙语 / 葡萄牙语 / 土耳其语 / 越南语）
- 所有数据均在本地处理，不上传任何服务器

# 📖安装地址
## 🐴Chrome
TODO
## 🦄Edge
TODO
## 🦊Firefox
TODO
## 📱Edge Android
TODO

# 📘安装方法
## 应用商店安装
通过安装地址的链接到官方扩展商店即可安装。
## 源码安装
本项目基于 [Plasmo](https://www.plasmo.com/) 框架构建，源码目录无法直接加载，需要先构建：
1. Git Clone 代码。
2. `npm install`
3. `npm run build`
4. 扩展管理页面 打开 "开发者模式"。
5. 点击 "加载已解压的扩展程序"，选中 `build/chrome-mv3-prod` 目录。
## crx安装
1. [Releases](https://github.com/dubaohao/media-paw/releases) **右键另存为**下载crx文件。
2. 扩展管理页面 打开 "开发者模式"。
3. 将crx文件拖入扩展程序页面即可。

# 🛠️开发
```shell
npm install
npm run dev
```
开发模式产物在 `build/chrome-mv3-dev`（扩展名带 `DEV ｜ ` 前缀），支持热更新。加载该目录后修改代码会自动重新构建。
- `npm run build`：生产构建，输出 `build/chrome-mv3-prod`
- `npm run package`：打包为 zip/crx

# 📚兼容性说明
需要 Chromium 内核 93 以上（见 manifest 的 `minimum_chrome_version`）。
要体验完整功能（如浏览器侧边栏），建议使用 104 以上版本。

# 🤚🏻免责
本扩展仅供下载用户拥有版权或已获授权的视频，禁止用于下载受版权保护且未经授权的内容。用户需自行承担使用本工具的全部法律责任，开发者不对用户的任何行为负责。本工具按“原样”提供，开发者不承担任何直接或间接责任。

# 🚫版权保护与拒绝抓取声明
我们尊重所有网站的内容版权和运营方的合法权益。
如果您不允许本工具运行在您的网站上，请遵循以下流程向我们提交请求，我们将会把您的域名加入本项目的“避免抓取列表”中。
- 在本仓库创建一个新的 Issue
- Issue 标题请使用格式： `[Opt-Out Request] 您的网站域名`

在 Issue 正文中，请提供以下信息以便我们核实：
- 网站域名：（例如：`example.com`）
- 联系人邮箱：（用于必要时核实身份）

我们承诺在收到有效请求后，将在后续版本更新中尊重您的意愿。请注意，本项目是一个开源项目，更新和发布需要一定的周期。感谢您的理解与合作。

# 🔒隐私政策
本扩展收集所有信息都在本地储存处理，不会发送到远程服务器，不包含任何跟踪器。

# 💖鸣谢
- [Plasmo](https://github.com/PlasmoHQ/plasmo)
- [React](https://github.com/facebook/react)
- [hls.js](https://github.com/video-dev/hls.js)
- [mux.js](https://github.com/videojs/mux.js)
- [Momo707577045](https://github.com/Momo707577045)
- [mpd-parser](https://github.com/videojs/mpd-parser)
- [StreamSaver.js](https://github.com/jimmywarting/StreamSaver.js)

# 📎参考项目
本项目由 猫抓(cat-catch) 改版而来，以下原项目仓库与文档内容已落后，仅供参考：
- 原项目仓库：https://github.com/xifangczy/cat-catch
- 原项目文档：https://o2bmm.gitbook.io/cat-catch/

# 📜License
GPL-3.0 license

1.0版 使用 MIT许可

2.0版 更改为GPL v3许可

为了资源嗅探扩展有良好发展，希望使用猫爪源码的扩展仍然保持开源。
