import express from 'express';
import { createServer } from 'http';
import { WebSocketServer } from 'ws';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { BrowserSession, setDownloadHandler, flushSave } from './src/browser-manager.js';
import { subscribeAudio } from './src/audio-capture.js';
import { getDownload } from './src/download-store.js';
import { listBookmarks, addBookmark, removeBookmark, flushBookmarks } from './src/bookmarks.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const IDLE_TIMEOUT = 30 * 60 * 1000;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'nex-browser', uptime: process.uptime() });
});

// 下载文件：前端收到 download 消息后用此链接触发浏览器原生下载（支持大文件、流式传输）
app.get('/api/download/:id', (req, res) => {
  const meta = getDownload(req.params.id);
  if (!meta || !fs.existsSync(meta.path)) {
    return res.status(404).send('文件不存在或已过期');
  }
  const encoded = encodeURIComponent(meta.filename);
  res.setHeader('Content-Disposition', `attachment; filename="${meta.filename.replace(/"/g, '')}"; filename*=UTF-8''${encoded}`);
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', String(meta.size));
  fs.createReadStream(meta.path).pipe(res);
});

const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

// 标签管理类指令走快速通道：不进入串行队列，导航卡住时标签仍可即时切换
const FAST_TYPES = new Set(['switchTab', 'closeTab', 'newTab']);

wss.on('connection', async (ws) => {
  let idleTimer;
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      ws.close(1000, '会话空闲超时');
    }, IDLE_TIMEOUT);
  };

  const session = new BrowserSession((message) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(message));
    }
  });

  // 下载回传广播给当前连接
  const downloadCb = (download) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'download', ...download }));
    }
  };
  setDownloadHandler(downloadCb);

  // 音频流：每个连接订阅 PCM 块，直接转发给前端
  const unsubscribeAudio = subscribeAudio((raw) => {
    if (ws.readyState === ws.OPEN) ws.send(raw);
  });

    try {
      await session.init();
      resetIdle();
      session.pushTabs();
      // 连接建立后推送收藏夹
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'bookmarks', bookmarks: listBookmarks() }));
      }
    } catch (error) {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'error', message: `浏览器初始化失败: ${error.message}` }));
    }
    ws.close();
    return;
  }

  // 串行处理指令
  let commandQueue = Promise.resolve();
  ws.on('message', (raw) => {
    resetIdle();
    let message;
    try {
      message = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (message.type === 'ping') {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'pong' }));
      return;
    }
    // 收藏夹：共享数据，直接操作并广播给所有连接，不进入浏览器会话队列
    if (message.type === 'addBookmark') {
      const bookmarks = addBookmark(message);
      for (const client of wss.clients) {
        if (client.readyState === client.OPEN) {
          client.send(JSON.stringify({ type: 'bookmarks', bookmarks }));
        }
      }
      return;
    }
    if (message.type === 'removeBookmark') {
      const bookmarks = removeBookmark(message);
      for (const client of wss.clients) {
        if (client.readyState === client.OPEN) {
          client.send(JSON.stringify({ type: 'bookmarks', bookmarks }));
        }
      }
      return;
    }
    const { id, type, ...params } = message;
    // 快速通道：标签管理类指令不排队，导航卡住时仍能立即切换/关闭/新建标签
    if (FAST_TYPES.has(type)) {
      session.handle(type, params)
        .then((data) => {
          if (id !== undefined && ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ id, type: 'result', ok: true, data }));
          }
        })
        .catch((error) => {
          if (id !== undefined && ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ id, type: 'result', ok: false, error: error.message }));
          }
        });
      return;
    }
    commandQueue = commandQueue
      .then(async () => {
        const data = await session.handle(type, params);
        if (id !== undefined && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ id, type: 'result', ok: true, data }));
        }
      })
      .catch((error) => {
        if (id !== undefined && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ id, type: 'result', ok: false, error: error.message }));
        }
      });
  });

  const cleanup = () => {
    clearTimeout(idleTimer);
    unsubscribeAudio();
    session.destroy();
  };
  ws.on('close', cleanup);
  ws.on('error', cleanup);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`🌐 nex-browser 已启动: http://localhost:${PORT}`);
});

// 进程级兜底：页面竞态等异常不应把整个服务带崩
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err.message);
});
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err && err.message ? err.message : err);
});

function shutdown() {
  flushBookmarks();
  flushSave().finally(() => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
