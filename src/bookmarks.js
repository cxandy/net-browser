import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STORE_PATH = path.join(__dirname, '..', '.bookmarks.json');

let bookmarks = [];
let saveTimer = null;

function cleanUrl(url) {
  if (typeof url !== 'string') return '';
  return url.trim();
}

function load() {
  try {
    if (fs.existsSync(STORE_PATH)) {
      const data = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
      if (Array.isArray(data)) bookmarks = data.filter((b) => b && b.url);
    }
  } catch (e) {
    console.error('[bookmarks] 加载失败:', e.message);
    bookmarks = [];
  }
}

function saveNow() {
  try {
    fs.writeFileSync(STORE_PATH, JSON.stringify(bookmarks, null, 2), 'utf8');
  } catch (e) {
    console.error('[bookmarks] 保存失败:', e.message);
  }
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 300);
}

function snapshot() {
  return bookmarks.map((b) => ({ ...b }));
}

export function listBookmarks() {
  return snapshot();
}

export function addBookmark(params = {}) {
  const url = cleanUrl(params.url);
  if (!url || url === 'about:blank') return snapshot();
  const existing = bookmarks.find((b) => b.url === url);
  if (existing) {
    const title = typeof params.title === 'string' ? params.title.slice(0, 200) : '';
    if (title && title !== existing.title) {
      existing.title = title;
      scheduleSave();
    }
    return snapshot();
  }
  bookmarks.unshift({
    id: crypto.randomBytes(6).toString('hex'),
    url,
    title: (params.title || url).slice(0, 200),
    createdAt: Date.now(),
  });
  scheduleSave();
  return snapshot();
}

export function removeBookmark(params = {}) {
  const before = bookmarks.length;
  if (params.id) {
    bookmarks = bookmarks.filter((b) => b.id !== params.id);
  } else if (params.url) {
    const url = cleanUrl(params.url);
    bookmarks = bookmarks.filter((b) => b.url !== url);
  }
  if (bookmarks.length !== before) scheduleSave();
  return snapshot();
}

export function flushBookmarks() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  saveNow();
}

load();
