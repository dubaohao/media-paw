<p align="center"> [<a href="README.md">中文</a>] | [English]</p>

# 📑Introduction
media-paw is a resource sniffing extension that can help you filter and list the resources of the current page.

# ✨Features

## Resource sniffing
- Automatically sniffs media resources on the current page and lists videos / audio / images / files in the side panel
- Supports m3u8, MPD and live streams, with type / extension / regex filters and keyword search
- Sort by name, size or duration; preview a single resource, copy its URL, or select several and download in bulk
- Deep search and block list: discover more resources, or block sites you do not want to capture
- The side panel shows resources as a download queue: queued / downloading / merging / completed / failed

## Downloads
- **m3u8 downloader**: concurrent multi-task downloads; task concurrency and per-video fragment concurrency can both be adjusted at runtime, with extra tasks queued in FIFO order
- Failed fragments are retried automatically; when failures are few (success rate > 98% and failed fragments ≤ 10) they are skipped and the video is merged automatically
- Failed tasks keep already-downloaded data and can be retried, force-merged (skipping failed fragments), or downloaded again
- Pause / resume, cancel, restart from scratch, and an in-card m3u8 preview (hls.js)
- **MPD downloader**: concurrent tasks (limit 2, extra tasks queue), persistent task records restored after refresh, multi-page protection
- **File downloader**: multi-threaded downloads for regular files, with merge download support
- Online FFmpeg transcode: audio-only extraction, MP4 remux, or "send to FFmpeg"
- Stream-to-disk (StreamSaver), Save As, and auto-close the download page on completion

## Integrations & settings
- Send to Aria2 RPC, external apps / custom protocols, MQTT
- Copy templates, title rules, file-name rules, tag replacement, custom CSS
- Multi-language UI (Chinese, Traditional Chinese, English, Japanese, Spanish, Portuguese, Turkish, Vietnamese)
- All data is processed locally; nothing is uploaded

# 📖Installation
## 🐴Chrome
TODO
## 🦄Edge
TODO
## 🦊Firefox
TODO
## 📱Edge Android
TODO

# 📘 Installation Methods
## App Store Installation
Install directly from the official extension store using the link provided.
## Source Code Installation
This project is built with the [Plasmo](https://www.plasmo.com/) framework. The source directory cannot be loaded directly — build it first:
1. Git clone the repository.
2. `npm install`
3. `npm run build`
4. Open the extensions management page and enable "Developer Mode."
5. Click "Load unpacked" and select the `build/chrome-mv3-prod` directory.
## CRX Installation
1. **Right-click** and save the CRX file from [Releases](https://github.com/dubaohao/media-paw/releases).
2. Open the extensions management page and enable "Developer Mode."
3. Drag the CRX file into the extensions page.

# 🛠️Development
```shell
npm install
npm run dev
```
The development build outputs to `build/chrome-mv3-dev` (extension name is prefixed with `DEV ｜ `) with hot-reload support. Load that directory and your changes will be rebuilt automatically.
- `npm run build`: production build, outputs `build/chrome-mv3-prod`
- `npm run package`: package into zip/crx

# 📚Compatibility
Requires Chromium kernel version 93 or above (see `minimum_chrome_version` in the manifest).
For full functionality (e.g. the browser side panel), version 104 or above is recommended.

# 🤚🏻Disclaimer
This extension is intended for downloading videos that you own or have authorized access to. It is prohibited to use this Tool for downloading copyrighted content without permission. Users are solely responsible for their actions, and the developer is not liable for any user behavior. This Tool is provided "as-is," and the developer assumes no direct or indirect liability.

# 🚫 Copyright Protection and Opt-Out Policy
We respect the intellectual property rights and legitimate interests of all websites and their operators.
If you do not permit this tool to operate on your website, please follow the procedure below to submit a request. We will add your domain to the project's "Opt-Out List."
- Create a new **Issue** in this repository.
- **Please use the following title format:** `[Opt-Out Request] YourDomain.com`

In the Issue description, please provide the following information for verification:
- **Website Domain:** (e.g., `example.com`)
- **Contact Email:** (For identity verification when necessary).

We commit to honoring your request and will add verified domains to the Opt-Out list in subsequent version updates.
Please note that this is an open-source project, and updates and releases require a certain cycle. Thank you for your understanding and cooperation.



# 🔒Privacy Policy
The extension collects and processes all information locally without sending it to remote servers and does not include any trackers.

# 💖Acknowledgements
- [Plasmo](https://github.com/PlasmoHQ/plasmo)
- [React](https://github.com/facebook/react)
- [hls.js](https://github.com/video-dev/hls.js)
- [mux.js](https://github.com/videojs/mux.js)
- [Momo707577045](https://github.com/Momo707577045)
- [mpd-parser](https://github.com/videojs/mpd-parser)
- [StreamSaver.js](https://github.com/jimmywarting/StreamSaver.js)

# 📎Reference Project
This project is a revamp of cat-catch. The original repository and documentation below are outdated and for reference only:
- Original repository: https://github.com/xifangczy/cat-catch
- Original documentation: https://o2bmm.gitbook.io/cat-catch/

# 📜License
GPL-3.0 license

Version 1.0 uses the MIT license.

Version 2.0 has changed to the GPL v3 license.

In order for the resource sniffing extension to develop well, it is hoped that extensions using the media-paw source code will continue to be open source.
