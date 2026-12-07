const $ = (sel) => document.querySelector(sel);

const screenEl = $('#screen');
const viewportEl = $('#viewport');
const urlInput = $('#url-input');
const tabStrip = $('#tab-strip');
const welcomeEl = $('#welcome');
const loadingBar = $('#loading-bar');
const connPill = $('#conn-pill');
const connText = $('#conn-text');
const statusUrl = $('#status-url');
const statusFps = $('#status-fps');
const secureIcon = $('#secure-icon');
const capture = $('#keyboard-capture');
const contextMenu = $('#context-menu');
const browserMenu = $('#browser-menu');
const toastEl = $('#toast');
const bookmarksPanel = $('#bookmarks-panel');
const bookmarksList = $('#bm-list');
const bookmarksEmpty = $('#bm-empty');
const btnStar = $('#btn-star');

let ws = null;
let seq = 0;
let reconnectTimer = null;
let heartbeatTimer = null;
let state = { tabs: [], activeTabId: null, url: '', title: '', loading: false };
let bookmarks = [];
let bookmarksOpen = false;
let deviceSize = { width: 1366, height: 768 };
let lastFrameTime = 0;
let frameCount = 0;
let composing = false;
let lastCompositionTime = 0;
let pendingTypes = '';
let typeTimer = null;

// ---------- 音频播放（Web Audio，按时间顺序拼接 PCM 块） ----------
let audioCtx = null;
let audioGain = null;
let audioNextTime = 0;
let audioMuted = false;

function ensureAudioContext() {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return audioCtx;
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  audioCtx = new AC();
  audioGain = audioCtx.createGain();
  audioGain.gain.value = audioMuted ? 0 : 1;
  audioGain.connect(audioCtx.destination);
  audioNextTime = audioCtx.currentTime + 0.05;
  return audioCtx;
}

function base64ToInt16(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

function playAudioChunk(message) {
  if (!message.data) return;
  const ctx = ensureAudioContext();
  if (!ctx) return;
  const samples = base64ToInt16(message.data);
  if (!samples.length) return;
  const rate = message.rate || 16000;
  const channels = message.channels || 1;
  const frames = samples.length / channels;
  const buffer = ctx.createBuffer(channels, frames, rate);
  for (let ch = 0; ch < channels; ch++) {
    const out = buffer.getChannelData(ch);
    for (let i = 0; i < frames; i++) {
      out[i] = samples[i * channels + ch] / 32768;
    }
  }
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(audioGain);
  // 防止漂移：落后太多则重新对齐到当前时间
  if (audioNextTime < ctx.currentTime) audioNextTime = ctx.currentTime + 0.02;
  src.start(audioNextTime);
  audioNextTime += buffer.duration;
}

// 用户首次交互时解锁音频（浏览器自动播放策略）
function unlockAudio() {
  ensureAudioContext();
  document.removeEventListener('pointerdown', unlockAudio);
  document.removeEventListener('keydown', unlockAudio);
}
document.addEventListener('pointerdown', unlockAudio);
document.addEventListener('keydown', unlockAudio);

// ---------- 连接 ----------
function connect() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const shareCode = new URLSearchParams(location.search).get('sharecode');
  const query = shareCode ? `?sharecode=${encodeURIComponent(shareCode)}` : '';
  ws = new WebSocket(`${protocol}//${location.host}/ws${query}`);

  ws.onopen = () => {
    setConnection(true);
    startHeartbeat();
  };

  ws.onmessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.type === 'frame') {
      applyFrame(message);
    } else if (message.type === 'audio') {
      playAudioChunk(message);
    } else if (message.type === 'tabs') {
      applyTabs(message);
      reportViewport(); // 后端就绪后再同步视口尺寸
    } else if (message.type === 'bookmarks') {
      applyBookmarks(message);
    } else if (message.type === 'download') {
      handleDownload(message);
    } else if (message.type === 'toast') {
      showToast(message.message, 4000);
    } else if (message.type === 'error') {
      showToast(message.message);
    } else if (message.type === 'pageerror') {
      showToast(`页面返回 ${message.status}（云端网络波动），按 Ctrl+R 刷新重试即可`, 5000);
    } else if (message.type === 'result' && message.ok === false) {
      showToast(message.error || '操作失败');
    }
  };

  ws.onclose = () => {
    setConnection(false);
    stopHeartbeat();
    loadingBar.classList.remove('show');
    reconnectTimer = setTimeout(connect, 2000);
  };

  ws.onerror = () => {};
}

function send(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    showToast('正在连接云端浏览器，请稍候…');
    return;
  }
  ws.send(JSON.stringify({ id: ++seq, ...payload }));
}

// 把可视区域尺寸同步给云端，让远程页面按容器比例渲染，避免画面被拉伸变形。
let lastViewportReport = '';
function reportViewport() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const rect = viewportEl.getBoundingClientRect();
  const width = Math.max(320, Math.round(rect.width));
  const height = Math.max(240, Math.round(rect.height));
  const key = `${width}x${height}`;
  if (key === lastViewportReport) return;
  lastViewportReport = key;
  ws.send(JSON.stringify({ type: 'setViewport', width, height }));
}
// 窗口尺寸变化时重新适配（防抖）
let viewportResizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(viewportResizeTimer);
  viewportResizeTimer = setTimeout(reportViewport, 180);
});

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'ping' }));
    }
  }, 25000);
}
function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function setConnection(online) {
  connPill.classList.toggle('online', online);
  connPill.classList.toggle('offline', !online);
  connText.textContent = online ? '已连接' : '重连中';
}

// ---------- 帧渲染 ----------
function applyFrame(message) {
  if (message.data) {
    screenEl.src = message.data;
    deviceSize = {
      width: message.deviceWidth || 1366,
      height: message.deviceHeight || 768,
    };
    welcomeEl.classList.add('hidden');
  }
  if (message.url !== undefined) state.url = message.url;
  if (message.title !== undefined) state.title = message.title;
  if (message.loading !== undefined) state.loading = message.loading;
  urlInput.value = state.url && state.url !== 'about:blank' ? state.url : '';
  statusUrl.textContent = state.title || state.url || '就绪';
  secureIcon.classList.toggle('insecure', !/^https:\/\//i.test(state.url || ''));
  updateStar();

  loadingBar.classList.toggle('show', !!state.loading);

  // 简单帧率统计
  const now = Date.now();
  frameCount++;
  if (now - lastFrameTime >= 1000) {
    statusFps.textContent = `${frameCount} 帧/秒`;
    frameCount = 0;
    lastFrameTime = now;
  }
}

function applyTabs(message) {
  state.tabs = message.tabs || [];
  state.activeTabId = message.activeTabId;
  if (message.loading !== undefined) state.loading = message.loading;
  renderTabs();
}

function renderTabs() {
  tabStrip.innerHTML = '';
  state.tabs.forEach((tab) => {
    const el = document.createElement('div');
    el.className = 'tab' + (tab.id === state.activeTabId ? ' active' : '');
    const initial = (tab.title || tab.url || '新').trim().charAt(0).toUpperCase();
    el.innerHTML = `
      <span class="tab-favicon">${escapeHtml(initial)}</span>
      <span class="tab-title" title="${escapeHtml(tab.title || tab.url || '')}">${escapeHtml(displayTitle(tab))}</span>
      <span class="tab-close" title="关闭">×</span>
    `;
    el.addEventListener('mousedown', (event) => {
      if (event.target.classList.contains('tab-close')) {
        event.stopPropagation();
        send({ type: 'closeTab', tabId: tab.id });
      } else {
        send({ type: 'switchTab', tabId: tab.id });
      }
    });
    tabStrip.appendChild(el);
  });
}

function displayTitle(tab) {
  if (tab.title) return tab.title;
  if (!tab.url || tab.url === 'about:blank') return '新标签页';
  try {
    return new URL(tab.url).hostname;
  } catch {
    return tab.url.slice(0, 30);
  }
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

// ---------- 下载 ----------
function handleDownload(message) {
  if (message.error) {
    showToast(`下载失败: ${message.error}`);
    return;
  }
  // 新方案：文件已落盘到云端，走同源 HTTP 链接用浏览器原生下载（支持大文件、流式、不占内存）
  if (message.downloadId) {
    const a = document.createElement('a');
    // 线上网关要求 URL 带 sharecode，否则返回 403「链接不完整」
    a.href = `/api/download/${encodeURIComponent(message.downloadId)}${location.search}`;
    a.download = message.filename || 'download';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    const size = message.size ? ` (${formatSize(message.size)})` : '';
    showToast(`已下载: ${message.filename}${size}`);
    return;
  }
  // 兼容旧版 base64 回传（理论上不会再触发）
  if (message.data) {
    try {
      const base64 = message.data.split(',')[1];
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = message.filename || 'download';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 3000);
      showToast(`已下载: ${message.filename}`);
    } catch (error) {
      showToast(`下载失败: ${error.message}`);
    }
  }
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// ---------- 收藏夹 ----------
function applyBookmarks(message) {
  bookmarks = Array.isArray(message.bookmarks) ? message.bookmarks : [];
  renderBookmarks();
  updateStar();
}

function isCurrentBookmarked() {
  if (!state.url || state.url === 'about:blank') return false;
  return bookmarks.some((b) => b.url === state.url);
}

function updateStar() {
  const active = isCurrentBookmarked();
  btnStar.classList.toggle('starred', active);
  btnStar.title = active ? '取消收藏' : '收藏当前页面';
}

function toggleBookmark() {
  if (!state.url || state.url === 'about:blank') {
    showToast('当前页面无法收藏');
    return;
  }
  if (isCurrentBookmarked()) {
    const bm = bookmarks.find((b) => b.url === state.url);
    send({ type: 'removeBookmark', id: bm ? bm.id : undefined, url: state.url });
    showToast('已取消收藏');
  } else {
    send({ type: 'addBookmark', url: state.url, title: state.title || state.url });
    showToast('已收藏: ' + (state.title || state.url));
  }
}

function renderBookmarks() {
  bookmarksList.innerHTML = '';
  bookmarks.forEach((bm) => {
    const el = document.createElement('div');
    el.className = 'bm-item';
    const initial = (bm.title || bm.url || '☆').trim().charAt(0).toUpperCase();
    el.innerHTML = `
      <span class="bm-favicon">${escapeHtml(initial)}</span>
      <span class="bm-info">
        <span class="bm-name" title="${escapeHtml(bm.title || bm.url)}">${escapeHtml(bm.title || bm.url)}</span>
        <span class="bm-url" title="${escapeHtml(bm.url)}">${escapeHtml(prettyUrl(bm.url))}</span>
      </span>
      <button class="bm-delete" title="删除收藏">×</button>
    `;
    el.addEventListener('click', (event) => {
      if (event.target.classList.contains('bm-delete')) {
        event.stopPropagation();
        send({ type: 'removeBookmark', id: bm.id, url: bm.url });
        showToast('已删除收藏');
      } else {
        welcomeEl.classList.add('hidden');
        send({ type: 'navigate', url: bm.url });
        setBookmarksOpen(false);
      }
    });
    bookmarksList.appendChild(el);
  });
  bookmarksEmpty.classList.toggle('hidden', bookmarks.length > 0);
}

function prettyUrl(url) {
  try {
    const u = new URL(url);
    return (u.hostname + u.pathname).slice(0, 60);
  } catch {
    return String(url).slice(0, 60);
  }
}

function setBookmarksOpen(open) {
  bookmarksOpen = open;
  bookmarksPanel.classList.toggle('show', open);
  if (open) {
    contextMenu.classList.remove('show');
    browserMenu.classList.remove('show');
  }
}

// ---------- 地址栏 ----------
function navigate() {
  const value = urlInput.value.trim();
  if (!value) return;
  welcomeEl.classList.add('hidden');
  send({ type: 'navigate', url: value });
  urlInput.blur();
  capture.focus({ preventScroll: true });
}
urlInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    navigate();
  } else if (event.key === 'Escape') {
    urlInput.value = state.url || '';
    urlInput.blur();
    capture.focus({ preventScroll: true });
  }
});
urlInput.addEventListener('focus', () => urlInput.select());

// ---------- 导航按钮 ----------
$('#btn-back').addEventListener('click', () => send({ type: 'back' }));
$('#btn-forward').addEventListener('click', () => send({ type: 'forward' }));
$('#btn-reload').addEventListener('click', () => send({ type: 'reload' }));

// 声音开关：默认开启（首次交互后解锁），点击切换静音
$('#btn-sound').addEventListener('click', () => {
  audioMuted = !audioMuted;
  if (audioGain) audioGain.gain.value = audioMuted ? 0 : 1;
  const btn = $('#btn-sound');
  btn.classList.toggle('muted', audioMuted);
  btn.title = audioMuted ? '开启声音' : '静音';
  $('#sound-icon').innerHTML = audioMuted
    ? '<path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM16.5 12c0-.53-.11-1.04-.29-1.5l1.5-1.5c.5.92.79 1.96.79 3s-.29 2.08-.79 3l-1.5-1.5c.18-.46.29-.97.29-1.5z"/>'
    : '<path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/>';
});
$('#new-tab-btn').addEventListener('click', () => {
  send({ type: 'newTab' });
  setTimeout(() => { urlInput.focus(); }, 200);
});
btnStar.addEventListener('click', toggleBookmark);
$('#btn-bookmarks').addEventListener('click', (event) => {
  event.stopPropagation();
  setBookmarksOpen(!bookmarksOpen);
});
$('#bm-close').addEventListener('click', (event) => {
  event.stopPropagation();
  setBookmarksOpen(false);
});

// ---------- 坐标映射 ----------
function toViewport(event) {
  const rect = screenEl.getBoundingClientRect();
  // 画面用 object-fit: contain 居中显示，先算出图像在元素内的真实显示区域（扣掉黑边）。
  // 帧尺寸每帧可能波动，不能用作坐标基准；用图像自然尺寸推显示区域最稳。
  const imgW = screenEl.naturalWidth || rect.width;
  const imgH = screenEl.naturalHeight || rect.height;
  const scale = Math.min(rect.width / imgW, rect.height / imgH);
  const dispW = imgW * scale;
  const dispH = imgH * scale;
  const offsetX = (rect.width - dispW) / 2;
  const offsetY = (rect.height - dispH) / 2;
  // deviceSize（帧携带）就是远程页面真实 CSS 视口尺寸，也是 CDP 鼠标坐标的坐标系。
  // 把「显示区域内的相对位置」按远程视口尺寸映射，得到正确的页面坐标。
  const remoteW = deviceSize.width;
  const remoteH = deviceSize.height;
  let x = (event.clientX - rect.left - offsetX) / dispW * remoteW;
  let y = (event.clientY - rect.top - offsetY) / dispH * remoteH;
  x = Math.max(0, Math.min(remoteW, x));
  y = Math.max(0, Math.min(remoteH, y));
  return { x, y };
}

// ---------- 鼠标交互 ----------
let lastMouse = { x: 0, y: 0 };

viewportEl.addEventListener('mousedown', (event) => {
  if (event.target === urlInput) return;
  hideMenus();
  event.preventDefault(); // 阻止焦点转移，保证键盘捕获框保持焦点
  const { x, y } = toViewport(event);
  lastMouse = { x, y };
  send({ type: 'mouseMove', x, y });
  const button = event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left';
  if (button === 'right') {
    send({ type: 'mouseDown', button });
    send({ type: 'mouseUp', button });
    showContextMenu(event.clientX, event.clientY);
  } else {
    send({ type: 'click', x, y, button, clickCount: event.detail || 1 });
  }
  // 保持键盘捕获焦点，并把插入光标放到点击位置附近（中文输入法候选框定位）
  positionCapture(event.clientX, event.clientY);
  capture.focus({ preventScroll: true });
});

viewportEl.addEventListener('mousemove', (event) => {
  const { x, y } = toViewport(event);
  if (Math.abs(x - lastMouse.x) > 2 || Math.abs(y - lastMouse.y) > 2) {
    lastMouse = { x, y };
    send({ type: 'mouseMove', x, y });
  }
});

viewportEl.addEventListener('wheel', (event) => {
  event.preventDefault();
  send({ type: 'wheel', deltaX: Math.round(event.deltaX), deltaY: Math.round(event.deltaY) });
}, { passive: false });

viewportEl.addEventListener('contextmenu', (event) => event.preventDefault());

function positionCapture(clientX, clientY) {
  const rect = viewportEl.getBoundingClientRect();
  capture.style.left = `${Math.max(0, clientX - rect.left)}px`;
  capture.style.top = `${Math.max(0, clientY - rect.top)}px`;
}

// ---------- 键盘输入 ----------
// beforeinput / compositionend 处理文本输入；keydown 处理功能键与组合键。
capture.addEventListener('compositionstart', () => { composing = true; });
capture.addEventListener('compositionend', (event) => {
  composing = false;
  lastCompositionTime = Date.now();
  if (event.data) flushType();
  if (event.data) send({ type: 'type', text: event.data });
  capture.value = '';
});
capture.addEventListener('beforeinput', (event) => {
  if (composing || Date.now() - lastCompositionTime < 100) return;
  if (event.data) {
    event.preventDefault();
    pendingTypes += event.data;
    scheduleFlushType();
  }
  capture.value = '';
});

function scheduleFlushType() {
  if (typeTimer) clearTimeout(typeTimer);
  typeTimer = setTimeout(() => { flushType(); }, 60);
}
function flushType() {
  if (typeTimer) {
    clearTimeout(typeTimer);
    typeTimer = null;
  }
  if (pendingTypes) {
    send({ type: 'type', text: pendingTypes });
    pendingTypes = '';
  }
}

// 浏览器级快捷键：在 capture 上拦截
capture.addEventListener('keydown', (event) => {
  // Ctrl / Meta 组合键
  if (event.ctrlKey || event.metaKey) {
    const key = event.key.toLowerCase();
    // Ctrl+V：不发给远程（远程剪贴板是空的），交给原生 paste 事件把本地文本送进页面
    if (key === 'v') return;
    if (key === 'l') { event.preventDefault(); urlInput.focus(); return; }
    if (key === 't') { event.preventDefault(); send({ type: 'newTab' }); setTimeout(() => urlInput.focus(), 150); return; }
    if (key === 'w') { event.preventDefault(); send({ type: 'closeTab', tabId: state.activeTabId }); return; }
    if (key === 'r') { event.preventDefault(); flushType(); send({ type: 'reload' }); return; }
    if (event.shiftKey && key === 'o') { event.preventDefault(); setBookmarksOpen(!bookmarksOpen); return; }
    if (event.shiftKey && key === 'x') { event.preventDefault(); enterOcrMode(); return; }
    // 其余组合键透传给远程页面
    flushType();
    const combo = buildCombo(event);
    if (combo) { event.preventDefault(); send({ type: 'key', combo }); }
    return;
  }
  if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    event.preventDefault();
    flushType();
    send({ type: 'back' });
    return;
  }
  if (event.key === 'Enter' || event.key === 'Tab' || event.key === 'Escape' ||
      event.key.startsWith('Arrow') || event.key === 'Backspace' || event.key === 'Delete' ||
      event.key === 'Home' || event.key === 'End' || event.key === 'PageUp' || event.key === 'PageDown' ||
      /^F\d+$/.test(event.key)) {
    flushType();
    event.preventDefault();
    send({ type: 'key', combo: mapKey(event.key) });
  }
});

function buildCombo(event) {
  const parts = [];
  if (event.ctrlKey) parts.push('Control');
  if (event.metaKey) parts.push('Meta');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  let key = event.key;
  if (key === ' ') key = 'Space';
  if (key.length === 1) key = key.toLowerCase();
  parts.push(key);
  return parts.join('+');
}

function mapKey(key) {
  const map = { ' ': 'Space', Escape: 'Escape' };
  return map[key] || key;
}

// 全局快捷键（即使焦点不在 capture 上）
document.addEventListener('keydown', (event) => {
  if (event.defaultPrevented) return;
  // 框选模式：Esc 取消
  if (ocrMode && event.key === 'Escape') {
    event.preventDefault();
    exitOcrMode();
    return;
  }
  // 识别结果面板：Esc 关闭
  if (event.key === 'Escape' && ocrPanel.classList.contains('show')) {
    event.preventDefault();
    ocrPanel.classList.remove('show');
    capture.focus({ preventScroll: true });
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'x') {
    event.preventDefault();
    enterOcrMode();
    return;
  }
  if (event.target === urlInput) return;
  if (event.key === 'F5') {
    event.preventDefault();
    send({ type: 'reload' });
  }
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'o') {
    event.preventDefault();
    setBookmarksOpen(!bookmarksOpen);
  }
});

// ---------- 右键菜单 ----------
function showContextMenu(x, y) {
  contextMenu.style.left = `${x}px`;
  contextMenu.style.top = `${y}px`;
  contextMenu.classList.add('show');
  browserMenu.classList.remove('show');
}
$('#btn-menu').addEventListener('click', (event) => {
  event.stopPropagation();
  const rect = $('#btn-menu').getBoundingClientRect();
  browserMenu.style.left = `${rect.left - 120}px`;
  browserMenu.style.top = `${rect.bottom + 4}px`;
  browserMenu.classList.toggle('show');
  contextMenu.classList.remove('show');
});
document.addEventListener('click', (event) => {
  hideMenus();
  if (bookmarksOpen && !bookmarksPanel.contains(event.target) && event.target !== $('#btn-bookmarks')) {
    setBookmarksOpen(false);
  }
});

function hideMenus() {
  contextMenu.classList.remove('show');
  browserMenu.classList.remove('show');
}

contextMenu.addEventListener('click', (event) => {
  const item = event.target.closest('.ctx-item');
  if (!item) return;
  const act = item.dataset.act;
  if (act === 'back') send({ type: 'back' });
  else if (act === 'forward') send({ type: 'forward' });
  else if (act === 'reload') send({ type: 'reload' });
  else if (act === 'copyurl') copyText(state.url || '');
  else if (act === 'selectall') { flushType(); send({ type: 'key', combo: 'Control+a' }); }
  else if (act === 'ocr') enterOcrMode();
  else if (act === 'source') send({ type: 'navigate', url: `view-source:${state.url}` });
  hideMenus();
});

browserMenu.addEventListener('click', (event) => {
  const item = event.target.closest('.ctx-item');
  if (!item) return;
  const act = item.dataset.act;
  if (act === 'newtab') { send({ type: 'newTab' }); setTimeout(() => urlInput.focus(), 150); }
  else if (act === 'closetab') send({ type: 'closeTab', tabId: state.activeTabId });
  else if (act === 'reload') send({ type: 'reload' });
  else if (act === 'focusaddr') urlInput.focus();
  else if (act === 'bookmarks') setBookmarksOpen(true);
  else if (act === 'about') showToast('Nex Browser · 云端渲染，本地体验');
  hideMenus();
});

function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(() => showToast('已复制页面地址')).catch(() => showToast('复制失败'));
  } else {
    showToast('当前环境不支持剪贴板');
  }
}

// ---------- 屏幕 OCR：框选取词、复制到本地、粘贴到页面 ----------
const ocrOverlay = $('#ocr-overlay');
const ocrFreeze = $('#ocr-freeze');
const ocrBox = $('#ocr-box');
const ocrPanel = $('#ocr-panel');
const ocrTextEl = $('#ocr-text');
const ocrStatusEl = $('#ocr-status');
let ocrMode = false;
let ocrDrag = null;

function enterOcrMode() {
  if (!screenEl.src || !screenEl.naturalWidth) {
    showToast('页面还没加载好，稍后再试');
    return;
  }
  hideMenus();
  setBookmarksOpen(false);
  ocrPanel.classList.remove('show');
  if (document.activeElement === ocrTextEl) document.activeElement.blur();
  ocrMode = true;
  // 冻结当前帧：框选过程中画面不再刷新，所见即所裁
  ocrFreeze.src = screenEl.src;
  ocrBox.classList.remove('show');
  ocrBox.style.width = '0px';
  ocrBox.style.height = '0px';
  ocrOverlay.classList.add('show');
  capture.blur();
}

function exitOcrMode() {
  ocrMode = false;
  ocrDrag = null;
  ocrOverlay.classList.remove('show');
  ocrBox.classList.remove('show');
  if (document.activeElement !== ocrTextEl) capture.focus({ preventScroll: true });
}

function overlayPoint(event) {
  const rect = ocrOverlay.getBoundingClientRect();
  return {
    x: Math.min(Math.max(event.clientX - rect.left, 0), rect.width),
    y: Math.min(Math.max(event.clientY - rect.top, 0), rect.height),
  };
}

function drawOcrBox() {
  if (!ocrDrag) return null;
  const { start, current } = ocrDrag;
  const left = Math.min(start.x, current.x);
  const top = Math.min(start.y, current.y);
  const width = Math.abs(current.x - start.x);
  const height = Math.abs(current.y - start.y);
  ocrBox.style.left = `${left}px`;
  ocrBox.style.top = `${top}px`;
  ocrBox.style.width = `${width}px`;
  ocrBox.style.height = `${height}px`;
  return { left, top, width, height };
}

ocrOverlay.addEventListener('pointerdown', (event) => {
  if (!ocrMode || event.button !== 0) return;
  event.preventDefault();
  event.stopPropagation();
  ocrDrag = { start: overlayPoint(event), current: overlayPoint(event) };
  ocrBox.classList.add('show');
  drawOcrBox();
  try { ocrOverlay.setPointerCapture(event.pointerId); } catch { /* 忽略 */ }
});

ocrOverlay.addEventListener('pointermove', (event) => {
  if (!ocrDrag) return;
  event.preventDefault();
  ocrDrag.current = overlayPoint(event);
  drawOcrBox();
});

ocrOverlay.addEventListener('pointerup', (event) => {
  if (!ocrDrag) return;
  event.preventDefault();
  ocrDrag.current = overlayPoint(event);
  const box = drawOcrBox();
  ocrDrag = null;
  try { ocrOverlay.releasePointerCapture(event.pointerId); } catch { /* 忽略 */ }
  if (!box || box.width < 6 || box.height < 6) {
    ocrBox.classList.remove('show');
    showToast('框选区域太小，请重新拖拽');
    return;
  }
  // 必须在隐藏选框层之前裁剪，否则布局尺寸变成 0 无法换算坐标
  let dataUrl;
  try {
    dataUrl = cropOcrRegion(box);
  } catch (error) {
    exitOcrMode();
    showToast(`截取画面失败：${error.message}`);
    return;
  }
  exitOcrMode();
  recognizeSelection(dataUrl);
});

ocrOverlay.addEventListener('pointercancel', () => {
  ocrDrag = null;
  ocrBox.classList.remove('show');
});

// 框选期间不要把鼠标移动/滚轮透传给远程页面，避免页面状态被改动
ocrOverlay.addEventListener('mousemove', (event) => event.stopPropagation());
ocrOverlay.addEventListener('wheel', (event) => event.stopPropagation(), { passive: true });

// 把「画面上框选的显示区域」换算回帧像素坐标后裁剪，小字自动放大，深色页面自动反色
function cropOcrRegion(box) {
  const imgW = ocrFreeze.naturalWidth;
  const imgH = ocrFreeze.naturalHeight;
  const rect = ocrFreeze.getBoundingClientRect();
  if (!imgW || !imgH) throw new Error('画面不可用');
  const scale = Math.min(rect.width / imgW, rect.height / imgH);
  const dispW = imgW * scale;
  const dispH = imgH * scale;
  const offsetX = (rect.width - dispW) / 2;
  const offsetY = (rect.height - dispH) / 2;

  const rawSx = Math.round(((box.left - offsetX) / dispW) * imgW);
  const rawSy = Math.round(((box.top - offsetY) / dispH) * imgH);
  const rawSw = Math.round((box.width / dispW) * imgW);
  const rawSh = Math.round((box.height / dispH) * imgH);
  // 用户框选常常正好压在文字边缘，OCR 对半个字识别极差；向外扩一点把边缘字符补全
  const pad = 8;
  const sx = Math.max(0, rawSx - pad);
  const sy = Math.max(0, rawSy - pad);
  const sw = Math.max(1, Math.min(imgW - sx, rawSw + pad * 2));
  const sh = Math.max(1, Math.min(imgH - sy, rawSh + pad * 2));

  // 小字放大能显著提高识别率；同时限制最大边，避免 OCR 太慢
  const up = Math.max(1, Math.min(3, Math.round(2600 / Math.max(sw, sh)) || 1));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(sw * up));
  canvas.height = Math.max(1, Math.round(sh * up));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(ocrFreeze, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);

  // 暗色页面（夜间模式）反色成白底黑字，tesseract 对这种输入最准
  try {
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = imageData.data;
    const step = 4 * 97;
    let sum = 0;
    let samples = 0;
    for (let i = 0; i < d.length; i += step) {
      sum += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
      samples += 1;
    }
    if (samples && sum / samples < 110) {
      for (let i = 0; i < d.length; i += 4) {
        d[i] = 255 - d[i];
        d[i + 1] = 255 - d[i + 1];
        d[i + 2] = 255 - d[i + 2];
      }
      ctx.putImageData(imageData, 0, 0);
    }
  } catch { /* 跨域图片等场景忽略预处理 */ }

  return canvas.toDataURL('image/png');
}

let ocrRequestSeq = 0;

async function recognizeSelection(dataUrl) {
  const seq = ++ocrRequestSeq;
  ocrPanel.classList.add('show');
  ocrStatusEl.textContent = '正在识别…';
  ocrTextEl.value = '';
  ocrTextEl.disabled = true;
  try {
    const response = await fetch(`/api/ocr${location.search}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image: dataUrl }),
    });
    const data = await response.json().catch(() => ({}));
    if (seq !== ocrRequestSeq) return; // 用户已发起新一轮框选，旧结果丢弃
    if (!response.ok || !data.ok) throw new Error(data.error || `识别失败(${response.status})`);
    const text = String(data.text || '').trim();
    ocrTextEl.disabled = false;
    ocrTextEl.value = text;
    const count = text.replace(/\s/g, '').length;
    ocrStatusEl.textContent = text ? `识别完成 · ${count} 字` : '没识别到文字';
    if (text) {
      ocrTextEl.focus();
      ocrTextEl.select();
    } else {
      showToast('没识别到文字，换个区域或放大页面再试', 4000);
    }
  } catch (error) {
    if (seq !== ocrRequestSeq) return;
    ocrTextEl.disabled = false;
    ocrStatusEl.textContent = error.message;
    showToast(error.message, 4000);
  }
}

async function copyOcrResult() {
  const text = ocrTextEl.value;
  if (!text.trim()) {
    showToast('没有可复制的文字');
    return;
  }
  try {
    if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('unsupported');
    await navigator.clipboard.writeText(text);
    showToast('已复制到本地剪贴板');
  } catch {
    // 非安全上下文降级：选中文本后走 execCommand
    ocrTextEl.focus();
    ocrTextEl.select();
    const ok = document.execCommand && document.execCommand('copy');
    showToast(ok ? '已复制到本地剪贴板' : '复制失败，请手动选中复制');
  }
}

function pasteOcrToPage() {
  const text = ocrTextEl.value;
  if (!text.trim()) {
    showToast('没有可粘贴的文字');
    return;
  }
  ocrPanel.classList.remove('show');
  capture.focus({ preventScroll: true });
  flushType();
  send({ type: 'paste', text });
}

$('#btn-ocr').addEventListener('click', (event) => {
  event.stopPropagation();
  enterOcrMode();
});
$('#ocr-close').addEventListener('click', () => {
  ocrPanel.classList.remove('show');
  capture.focus({ preventScroll: true });
});
$('#ocr-copy').addEventListener('click', copyOcrResult);
$('#ocr-paste').addEventListener('click', pasteOcrToPage);
$('#ocr-retry').addEventListener('click', () => {
  ocrPanel.classList.remove('show');
  enterOcrMode();
});

// 本地剪贴板 -> 云端页面：Ctrl+V 时把文本直接 insertText 到远程焦点处
capture.addEventListener('paste', (event) => {
  const text = event.clipboardData && event.clipboardData.getData('text/plain');
  capture.value = '';
  if (!text) return;
  event.preventDefault();
  flushType();
  // 成功与否由服务端判断：失败时会推 toast 提示（没有输入框焦点），成功时文字直接出现在页面上
  send({ type: 'paste', text });
});

// ---------- Toast ----------
let toastTimer = null;
function showToast(message, duration = 3000) {
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), duration);
}

// ---------- 启动 ----------
connect();
setTimeout(() => capture.focus({ preventScroll: true }), 300);
