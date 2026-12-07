import { chromium } from 'playwright-core';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { ensureAudioInfra, AUDIO_DISPLAY, AUDIO_PULSE_RUNTIME } from './audio-infra.js';
import { createDownload, finishDownload, failDownload } from './download-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHROME_PATH = process.env.CHROME_PATH || '/usr/bin/chromium';
const VIEWPORT = { width: 1366, height: 768 };
// 客户端可视区域尺寸，收到 setViewport 后更新；新标签继承此尺寸，保证画面 1:1 不变形
let desiredViewport = { ...VIEWPORT };
const NAV_TIMEOUT = 15000;
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, '..', '.browser-state.json');

// 登录态持久化：显式 storageState 落盘，进程被强杀也不丢。
let browserInstance = null;
let sharedContext = null;
let contextPromise = null;
let saveTimer = null;
let activeDownloadHandler = null;
let activePopupSession = null; // 页面内 target=_blank 弹出的新标签交给当前会话接管
const downloadPages = new WeakSet();

export function setDownloadHandler(fn) {
  activeDownloadHandler = fn;
}

// 页面内弹出新标签（target=_blank / window.open）时由当前会话接管并自动切换
export function setPopupSession(session) {
  activePopupSession = session;
}

async function processDownload(download) {
  if (!activeDownloadHandler) return;
  const suggested = download.suggestedFilename() || 'download';
  // 先建记录拿到 id 和落盘路径，立即通知前端（前端可用 id 轮询/直连）
  const { id, fp, meta } = createDownload(suggested);
  let size = 0;
  try {
    const stream = await download.createReadStream();
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(fp);
      stream.on('data', (chunk) => { size += chunk.length; });
      stream.on('error', reject);
      out.on('error', reject);
      out.on('finish', resolve);
      stream.pipe(out);
    });
    finishDownload(id, size);
    activeDownloadHandler({
      filename: suggested,
      downloadId: id,
      size,
    });
  } catch (err) {
    failDownload(id);
    activeDownloadHandler({ filename: suggested, error: err.message || '下载失败' });
  }
}

function attachDownload(page) {
  if (downloadPages.has(page)) return;
  downloadPages.add(page);
  page.on('download', processDownload);
}

function readState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    }
  } catch {
    // 状态损坏则从干净会话开始
  }
  return undefined;
}

export function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (sharedContext) {
      sharedContext.storageState({ path: STATE_FILE }).catch(() => {});
    }
  }, 300);
}

export async function flushSave() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (sharedContext) {
    await sharedContext.storageState({ path: STATE_FILE }).catch(() => {});
  }
}

async function getContext() {
  if (sharedContext) return sharedContext;
  if (!contextPromise) {
    contextPromise = (async () => {
      // 确保 Xvfb + PulseAudio 就绪：headful Chromium 才能输出声音供捕获
      const audioOk = ensureAudioInfra();
      const browser = await chromium.launch({
        executablePath: CHROME_PATH,
        headless: false, // headless 不输出音频，必须 headful 跑在 Xvfb 上
        env: {
          ...process.env,
          DISPLAY: AUDIO_DISPLAY,
          PULSE_RUNTIME_PATH: AUDIO_PULSE_RUNTIME,
        },
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--hide-scrollbars',
          '--autoplay-policy=no-user-gesture-required',
          '--disable-blink-features=AutomationControlled',
          '--window-size=1900,1160',
        ],
      });
      if (!audioOk) console.warn('[audio] 音频基础设施未就绪，声音功能不可用');
      browserInstance = browser;
      const savedState = readState();
      const context = await browser.newContext({
        viewport: VIEWPORT,
        ignoreHTTPSErrors: true,
        acceptDownloads: true,
        locale: 'zh-CN',
        userAgent:
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        ...(savedState ? { storageState: savedState } : {}),
      });
      context.on('page', (page) => {
        attachDownload(page);
        // 新标签页（target=_blank / window.open）交给当前会话接管、切换、推屏。
        // 但主动 createTab 创建的页面由 createTab 自己接管，跳过避免重复处理/抢焦点。
        if (activePopupSession && !activePopupSession.isCreatingTab) {
          activePopupSession.adoptPopup(page);
        }
      });
      context.pages().forEach((page) => attachDownload(page));
      sharedContext = context;
      return context;
    })().catch((error) => {
      contextPromise = null;
      throw error;
    });
  }
  return contextPromise;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 给无内置超时的 CDP/Playwright 调用加超时保护，防止卡死页面把会话挂住
function withTimeout(promise, ms, tag = 'operation') {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${tag} 超时(${ms}ms)`)), ms)),
  ]);
}

// 带重试的导航：云端到部分站点（如 GitHub 走加速线路）会间歇性超时/5xx，
// 自动重试几次可显著提高成功率，避免用户看到 502 错误页。
async function gotoWithRetry(page, url) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT });
      if (resp && resp.status() >= 500) {
        lastError = new Error(`目标站点返回 ${resp.status()}，正在重试…`);
        if (attempt < 2) {
          await sleep(1000);
          continue;
        }
      }
      return resp;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await sleep(1000);
    }
  }
  throw lastError || new Error('导航失败');
}

export function normalizeUrl(input) {
  let url = String(input ?? '').trim();
  if (!url) return 'about:blank';
  if (/^(https?:\/\/|about:|data:|file:|blob:)/i.test(url)) return url;
  if (!url.includes('.') || /\s/.test(url)) {
    return `https://www.baidu.com/s?wd=${encodeURIComponent(url)}`;
  }
  return `https://${url}`;
}

export class BrowserSession {
  constructor(notify) {
    this.notify = notify;
    this.context = null;
    this.tabs = new Map();
    this.registeredPages = new WeakSet();
    this.activeTabId = null;
    this.tabSeq = 0;
    this.destroyed = false;
    this.loading = false;
    // CDP screencast：每个标签一个 cdp session
    this.cdpByTab = new Map();
    this.screencastTabId = null;
    this.screencastLocks = new Map();
    this.isCreatingTab = false; // createTab 主动建页时置位，避免 context.on('page') 重复接管
  }

  get activePage() {
    return this.tabs.get(this.activeTabId)?.page ?? null;
  }

  async init() {
    this.context = await getContext();
    setPopupSession(this);
    const existing = this.context.pages().filter((page) => !page.isClosed());
    if (existing.length > 0) {
      for (const page of existing) {
        this.registerPage(page);
      }
      // 接管已有页面后必须启动推屏，否则新连接收不到帧
      if (this.activeTabId) await this.startScreencast(this.activeTabId);
    } else {
      await this.createTab('about:blank');
    }
  }

  // 接管页面内弹出的新标签（如 bilibili 搜索提交 / 视频链接的 target=_blank）：
  // 注册成标签、切过去、启动推屏。否则新标签在后端打开但前端看不到，表现为“点了没反应”。
  async adoptPopup(page) {
    if (this.destroyed || !page || page.isClosed()) return;
    await page.setViewportSize({ width: desiredViewport.width, height: desiredViewport.height }).catch(() => {});
    // 等新页面拿到真实 URL（刚 open 时多为 about:blank）
    if (page.url() === 'about:blank' || !page.url()) {
      await Promise.race([
        page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    }
    if (this.destroyed || page.isClosed()) return;
    // registerPage 内部去重：若已接管则直接返回已有 id
    let tabId = this.registerPage(page);
    this.activeTabId = tabId;
    await this.startScreencast(tabId);
    this.pushTabs();
    scheduleSave();
  }

  registerPage(page) {
    if (this.registeredPages.has(page)) {
      return [...this.tabs.entries()].find(([, value]) => value.page === page)?.[0] ?? null;
    }
    this.registeredPages.add(page);
    const tabId = `tab-${++this.tabSeq}`;
    const tab = { page, url: page.url(), title: '', cdp: null };
    this.tabs.set(tabId, tab);
    this.activeTabId = tabId;

    page.on('close', () => {
      this.stopScreencast(tabId);
      this.tabs.delete(tabId);
      this.cdpByTab.delete(tabId);
      if (this.activeTabId === tabId) {
        this.activeTabId = this.tabs.keys().next().value ?? null;
        // 切到剩余标签后启动推屏
        if (this.activeTabId) this.startScreencast(this.activeTabId).catch(() => {});
      }
      this.pushTabs();
    });

    const refreshMeta = () => {
      tab.url = page.url();
      page.title().then((title) => { tab.title = title; }).catch(() => {});
    };
    // 捕获页面内导航（含表单提交）返回的 5xx：GitHub 登录提交常遇到，
    // 提示用户可刷新重试，而不是卡在空白/错误页不知所以。
    page.on('response', (response) => {
      try {
        const status = response.status();
        if (status >= 500 && response.request().isNavigationRequest()) {
          this.notify({ type: 'pageerror', status, url: response.url() });
        }
      } catch {
        // 忽略
      }
    });
    page.on('domcontentloaded', () => { refreshMeta(); this.pushTabs(); });
    page.on('load', () => {
      refreshMeta();
      this.loading = false;
      this.pushTabs();
      scheduleSave();
    });

    return tabId;
  }

  async createTab(url = 'about:blank') {
    this.isCreatingTab = true;
    let page;
    try {
      page = await this.context.newPage();
    } finally {
      this.isCreatingTab = false;
    }
    await page.setViewportSize({ width: desiredViewport.width, height: desiredViewport.height }).catch(() => {});
    const tabId = this.registerPage(page);
    // 先把新标签推送到前端显示，不要等慢速的 screencast 建连，否则表现为“点了没反应，过一会才出现”
    this.pushTabs();
    const target = normalizeUrl(url);
    if (target !== 'about:blank') {
      this.loading = true;
      this.pushTabs();
      await gotoWithRetry(page, target);
      this.loading = false;
    }
    await this.startScreencast(tabId);
    this.pushTabs();
    scheduleSave();
    return tabId;
  }

  // 为指定标签启动 CDP 流式推屏：画面变化才推帧，滚动/动画流畅。
  async startScreencast(tabId) {
    const tab = this.tabs.get(tabId);
    if (!tab || this.destroyed) return;
    // 页面可能已被关闭（用户关标签与弹窗接管竞态），CDP 调用会抛错导致进程崩溃
    if (tab.page.isClosed()) return;
    // 并发锁：createTab 与 adoptPopup 可能对同一标签同时调用，避免重复建 CDP 会话
    if (this.screencastLocks.has(tabId)) return this.screencastLocks.get(tabId);
    const run = (async () => {
    // 先停掉旧的推屏，避免多个标签同时推帧
    if (this.screencastTabId && this.screencastTabId !== tabId) {
      await this.stopScreencast(this.screencastTabId);
    }
    if (this.screencastTabId === tabId && this.cdpByTab.has(tabId)) return;
    // 等待期间页面可能被关闭
    if (tab.page.isClosed()) return;

    let cdp;
    try {
      cdp = await withTimeout(this.context.newCDPSession(tab.page), 5000, '建 CDP 会话');
      await withTimeout(cdp.send('Page.enable'), 5000, 'Page.enable');
    } catch {
      return; // 页面已关闭、无响应或上下文销毁，静默放弃
    }
    this.cdpByTab.set(tabId, cdp);
    this.screencastTabId = tabId;

    cdp.on('Page.screencastFrame', async ({ data, sessionId, metadata }) => {
      // 必须 ack，否则后续帧不再推送
      cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
      if (this.destroyed || this.screencastTabId !== tabId) return;
      this.notify({
        type: 'frame',
        data: `data:image/jpeg;base64,${data}`,
        deviceWidth: metadata?.deviceWidth || desiredViewport.width,
        deviceHeight: metadata?.deviceHeight || desiredViewport.height,
        url: tab.url,
        title: tab.title,
        loading: this.loading,
      });
    });

    try {
      await withTimeout(cdp.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 68,
        maxWidth: desiredViewport.width,
        maxHeight: desiredViewport.height,
        everyNthFrame: 1,
      }), 5000, '启动推屏');
    } catch {
      this.cdpByTab.delete(tabId);
      cdp.detach().catch(() => {});
      return; // 推屏启动失败（页面已关闭/卡死等），静默放弃
    }

    // 主动推一帧首屏，避免静止页面迟迟不推帧
    try {
      const buf = await tab.page.screenshot({ type: 'jpeg', quality: 68, timeout: 5000 });
      this.notify({
        type: 'frame',
        data: `data:image/jpeg;base64,${buf.toString('base64')}`,
        deviceWidth: desiredViewport.width,
        deviceHeight: desiredViewport.height,
        url: tab.url,
        title: tab.title,
        loading: this.loading,
      });
    } catch {
      // 首屏兜底失败不影响 screencast
    }
    })();
    this.screencastLocks.set(tabId, run);
    try {
      await run;
    } finally {
      this.screencastLocks.delete(tabId);
    }
  }

  async stopScreencast(tabId) {
    const cdp = this.cdpByTab.get(tabId);
    if (!cdp) return;
    try {
      await cdp.send('Page.stopScreencast');
    } catch {
      // 页面可能已关闭
    }
    try {
      await cdp.detach();
    } catch {
      // 忽略
    }
    this.cdpByTab.delete(tabId);
    if (this.screencastTabId === tabId) this.screencastTabId = null;
  }

  pushTabs() {
    const tabs = [...this.tabs.entries()].map(([id, tab]) => ({
      id,
      url: tab.url,
      title: tab.title,
    }));
    this.notify({ type: 'tabs', tabs, activeTabId: this.activeTabId, loading: this.loading });
  }

  async switchTab(tabId) {
    if (!this.tabs.has(tabId)) return;
    this.activeTabId = tabId;
    // 先推送标签状态让前端立即切换高亮，再做可能较慢的推屏建连
    this.pushTabs();
    await this.startScreencast(tabId);
    this.pushTabs();
  }

  async closeTab(tabId) {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    await this.stopScreencast(tabId);
    await tab.page.close().catch(() => {});
  }

  // 处理前端指令
  async handle(type, params = {}) {
    const page = this.activePage;
    switch (type) {
      case 'setViewport': {
        const w = Math.max(320, Math.min(2560, Math.round(Number(params.width) || desiredViewport.width)));
        const h = Math.max(240, Math.min(1600, Math.round(Number(params.height) || desiredViewport.height)));
        const changed = w !== desiredViewport.width || h !== desiredViewport.height;
        desiredViewport = { width: w, height: h };
        // 调整所有已存在页面尺寸（共享 context 中 other 标签也一起跟上）
        for (const p of this.context?.pages() ?? []) {
          if (!p.isClosed()) await p.setViewportSize({ width: w, height: h }).catch(() => {});
        }
        // 重启当前推屏，让帧按新尺寸输出
        if (changed && this.activeTabId) {
          await this.stopScreencast(this.activeTabId);
          await this.startScreencast(this.activeTabId);
        }
        return { width: w, height: h };
      }

      case 'navigate': {
        const url = normalizeUrl(params.url);
        if (!page) {
          await this.createTab(url);
          return { url };
        }
        this.loading = true;
        this.pushTabs();
        try {
          await gotoWithRetry(page, url);
        } finally {
          this.loading = false;
          scheduleSave();
          this.pushTabs();
        }
        return { url: page.url() };
      }

      case 'newTab': {
        const tabId = await this.createTab(params.url || 'about:blank');
        return { tabId };
      }

      case 'switchTab':
        await this.switchTab(params.tabId);
        return {};

      case 'closeTab':
        await this.closeTab(params.tabId);
        return {};

      case 'back':
        if (page) await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
        scheduleSave();
        this.pushTabs();
        return {};

      case 'forward':
        if (page) await page.goForward({ waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
        scheduleSave();
        this.pushTabs();
        return {};

      case 'reload':
        if (page) await page.reload({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT }).catch(() => {});
        scheduleSave();
        return {};

      case 'stop':
        // screencast 持续推屏，无需特殊处理
        return {};

      case 'click': {
        if (!page) return {};
        const { x, y, button = 'left', clickCount = 1 } = params;
        await page.mouse.click(Number(x), Number(y), { button, clickCount });
        return {};
      }

      case 'mouseMove':
        if (page) await page.mouse.move(Number(params.x), Number(params.y));
        return {};

      case 'mouseDown':
        if (page) await page.mouse.down({ button: params.button || 'left' });
        return {};

      case 'mouseUp':
        if (page) await page.mouse.up({ button: params.button || 'left' });
        return {};

      case 'wheel':
        if (page) await page.mouse.wheel(Number(params.deltaX || 0), Number(params.deltaY || 0));
        return {};

      case 'key':
        // 前端组装好的组合键，如 'Enter' / 'Control+l' / 'Alt+ArrowLeft'
        if (page) await page.keyboard.press(String(params.combo || params.key || ''));
        return {};

      case 'keyDown':
        if (page) await page.keyboard.down(String(params.key || ''));
        return {};

      case 'keyUp':
        if (page) await page.keyboard.up(String(params.key || ''));
        return {};

      case 'type':
        // insertText 批量插入，中文输入法友好，不逐字符触发
        if (page) await page.keyboard.insertText(String(params.text ?? ''));
        scheduleSave();
        return {};

      case 'paste': {
        // 本地剪贴板 -> 云端页面。先确认远程有可编辑焦点，否则 insertText 会静默丢失，
        // 用户会以为"粘贴没反应"，这里显式提示。
        if (!page) return { editable: false };
        const text = String(params.text ?? '');
        if (!text) return { editable: false };
        let editable = true;
        try {
          editable = await page.evaluate(() => {
            const el = document.activeElement;
            if (!el) return false;
            if (el.isContentEditable) return true;
            return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
          });
        } catch {
          editable = true; // 页面正在导航等情况，按可编辑处理，尽量把内容送进去
        }
        if (editable) {
          await page.keyboard.insertText(text);
        } else {
          this.notify({ type: 'toast', message: '当前页面没有输入框焦点，先点一下要粘贴的位置' });
        }
        scheduleSave();
        return { editable };
      }

      case 'contextMenu':
        // 右键：在坐标处派发真正的右键事件
        if (page) {
          await page.mouse.click(Number(params.x), Number(params.y), { button: 'right' });
        }
        return {};

      case 'screenshot':
        // 兜底截图：前端主动要一帧时返回
        if (page) {
          const buf = await page.screenshot({ type: 'jpeg', quality: 68, timeout: 8000 });
          this.notify({
            type: 'frame',
            data: `data:image/jpeg;base64,${buf.toString('base64')}`,
            deviceWidth: desiredViewport.width,
            deviceHeight: desiredViewport.height,
            url: tab0Url(page),
            title: this.tabs.get(this.activeTabId)?.title || '',
            loading: this.loading,
          });
        }
        return {};

      default:
        return {};
    }
  }

  async destroy() {
    this.destroyed = true;
    for (const tabId of [...this.cdpByTab.keys()]) {
      await this.stopScreencast(tabId);
    }
    // 共享上下文的页面保留不动，登录态与标签下次连接恢复
    this.tabs.clear();
  }
}

function tab0Url(page) {
  try {
    return page.url();
  } catch {
    return '';
  }
}
