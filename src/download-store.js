// 下载存储：把云端下载流式落盘，前端通过 HTTP 链接原生下载，避免 base64 + WebSocket 的大小限制。
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DL_DIR = path.join(__dirname, '..', '.downloads');
const TTL_MS = 2 * 60 * 60 * 1000; // 2 小时后清理

fs.mkdirSync(DL_DIR, { recursive: true });

// 启动时清理过期文件
function cleanExpired() {
  try {
    const now = Date.now();
    for (const name of fs.readdirSync(DL_DIR)) {
      const fp = path.join(DL_DIR, name);
      try {
        const stat = fs.statSync(fp);
        if (stat.isFile() && now - stat.mtimeMs > TTL_MS) fs.unlinkSync(fp);
      } catch {}
    }
  } catch {}
}
cleanExpired();
const cleanTimer = setInterval(cleanExpired, 30 * 60 * 1000);
cleanTimer.unref();

// 创建一条下载记录，返回可写流和访问 id
export function createDownload(suggestedName) {
  const id = crypto.randomBytes(12).toString('hex');
  const safeName = path.basename(suggestedName || 'download').replace(/[^\w.\-一-龥]/g, '_').slice(0, 120) || 'download';
  const fp = path.join(DL_DIR, id);
  const meta = { id, filename: safeName, path: fp, size: 0 };
  downloads.set(id, meta);
  return { id, fp, meta };
}

const downloads = new Map();

export function finishDownload(id, size) {
  const meta = downloads.get(id);
  if (meta) meta.size = size;
  return meta;
}

export function failDownload(id) {
  downloads.delete(id);
}

export function getDownload(id) {
  // 只允许十六进制 id，防目录穿越
  if (!/^[0-9a-f]{24}$/.test(id)) return null;
  return downloads.get(id) || null;
}
