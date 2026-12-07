# Nex Browser · 仿真云浏览器

一个"打开链接即用"的云浏览器：网页在云端 Chromium 渲染，通过 **CDP 流式推屏**实时回传画面；前端是高度仿真的浏览器界面（标签栏、地址栏、后退前进、右键菜单、快捷键），客户端**零安装**，体验和本地浏览器接近。

## 与上一代（cloud-browser）的区别

| 维度 | cloud-browser | nex-browser |
|------|---------------|-------------|
| 画面传输 | 每次操作后截一张图回传 | CDP screencast 持续流式推帧，画面变化才推 |
| 交互延迟 | 操作→截图→回传→渲染 一整轮 | 输入即时生效，帧独立推送 |
| 输入方式 | Playwright 事件 + 坐标 | CDP 鼠标/键盘 + 批量文本插入 |
| 界面 | 简易工具栏 | 仿 Chrome：标签栏/地址栏/右键菜单/快捷键 |
| 空闲防断 | 30 分钟超时 | 心跳保活 + 重连自动恢复标签 |

## 功能

- **真浏览器式界面**：多标签页、地址栏、安全锁图标、后退/前进/刷新、右键菜单、浏览器菜单
  - 点 `+` 新建标签即时显示（先推标签列表再做慢速推屏建连）
  - 页面内点链接/搜索弹出的新标签（target=_blank）自动接管并切换过去
- **收藏夹**：点地址栏右侧 ☆ 收藏当前页（变金色即已收藏），工具栏书签图标或 `Ctrl+Shift+O` 打开收藏夹面板；点击收藏项跳转、悬停删除。书签落盘到 `.bookmarks.json`，刷新/重连/重启后仍在，多个连接实时同步
- **屏幕 OCR 取词（复制/粘贴）**：点工具栏识文字图标（或右键菜单「识别屏幕文字」/ `Ctrl+Shift+X`）进入框选模式，拖拽框选画面上任意区域 → 云端 Tesseract 识别中英文 → 结果面板可**复制到本地剪贴板**、**直接粘贴到页面**、手动修改后重试。截图在帧像素级别裁剪（小字自动放大、暗色页面自动反色），识别准确率更高
- **本地粘贴到云端**：在画面里按 `Ctrl+V`，本地剪贴板文字直接插入云端页面的输入框（解决云浏览器剪贴板不通的问题）
- **快捷键**：`Ctrl+L` 地址栏、`Ctrl+T` 新标签、`Ctrl+W` 关标签、`Ctrl+R`/`F5` 刷新、`Alt+←/→` 后退前进、`Ctrl+Shift+O` 收藏夹、`Ctrl+Shift+X` 屏幕 OCR、`Ctrl+V` 粘贴到页面
- **中文输入**：输入框跟随点击位置，中文输入法候选框定位正确
- **文件下载**：云端页面下载的文件自动回传到家里电脑的下载目录；文件流式落盘后走浏览器原生下载，支持大文件（无 25MB 限制），2 小时后自动清理
- **登录态持久化**：cookie/localStorage 落盘，刷新、重连、服务重启后登录态仍在
- **会话保活**：心跳机制，连接不因空闲中断；断线自动重连并恢复标签
- **声音回传**：云端网页声音（视频/音频）实时传到家里电脑播放，工具栏可静音；首次点击页面后解锁播放
- **画面自适应**：推屏尺寸跟随客户端窗口比例，画面 1:1 不变形

## 本地运行

```bash
npm install
npm run fetch-tessdata   # 拉取 OCR 中文语言包（chi_sim，约 44MB，只需一次）
npm start                # 默认 0.0.0.0:3000
```

环境变量：
- `PORT`：端口（默认 3000）
- `CHROME_PATH`：Chromium 路径（默认 `/usr/bin/chromium`）
- `STATE_FILE`：登录态文件路径（默认项目根目录 `.browser-state.json`）
- `TESSDATA_DIR`：OCR 语言包目录（默认项目 `tessdata/`）
- `TESSERACT_BIN`：tesseract 可执行文件（默认 `tesseract`）
- `OCR_LANGS`：识别语言（默认 `chi_sim+eng`）

## 部署

发布为在线应用后，通过类似下面的链接访问（sharecode 是访问凭据，不能删）：

```
https://<your-app>.app.workbuddy.host/?sharecode=<CODE>
```

若用 Nginx 反向代理并启用 HTTPS，必须配置 WebSocket upgrade：

```nginx
location / {
  proxy_pass http://127.0.0.1:3000;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
}
```

## 架构

```
浏览器端（仿真浏览器 UI）
   │  WebSocket：指令下行 + 帧/状态/下载上行
   ▼
server.js（HTTP 静态 + WS 服务，指令串行队列）
   ▼
src/browser-manager.js
   ├─ Playwright 管理 Chromium 上下文（登录态持久化）
   ├─ CDP screencast 持续推帧
   ├─ 鼠标/键盘/文本输入指令
   └─ 下载事件捕获与回传
src/audio-infra.js      Xvfb 虚拟显示器 + PulseAudio 虚拟 sink（让 headful Chromium 输出声音）
src/audio-capture.js    parec 录制 sink → PCM 分块 → WS 广播
src/bookmarks.js        收藏夹增删查 + 落盘 .bookmarks.json（共享，WS 广播同步）
src/download-store.js   下载文件落盘 + 过期清理
src/ocr.js              屏幕 OCR：data URL → 临时文件 → tesseract(chi_sim+eng) → 文本清洗
server.js /api/ocr      POST { image } → { ok, text }（并发上限 2，避免抢占推屏 CPU）
前端 Web Audio          按时间顺序拼接播放 PCM 块
```

## 注意事项

- 云端浏览器是**共享一个浏览器配置**（登录态、标签页共用），个人使用没问题；链接带访问凭据，不要外传。
- 声音是**全局混音**后广播给所有连接（共享一个浏览器），多人同时在线会听到彼此的声音；个人使用无影响。
- 声音依赖服务端的 Xvfb + PulseAudio（首次启动自动拉起）；浏览器需先点击一次页面或点声音按钮解锁自动播放。
- 目标网站若启用验证码或登录限制，可直接在远程画面中手动操作。
- 下载文件在云端临时落盘（`.downloads/`），通过带 sharecode 的 HTTP 链接回传，2 小时后自动清理；请及时保存到本地。
- **屏幕 OCR** 在云端识别（客户端零安装）：框选范围越小越快，整屏识别约 1~2 秒；文字特别小或背景复杂时，可先 `Ctrl+` 放大页面再框选。识别结果可手动修改后再复制/粘贴。
