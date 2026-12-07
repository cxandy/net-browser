import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TESSDATA_DIR = process.env.TESSDATA_DIR || path.join(__dirname, '..', 'tessdata');
const TESSERACT_BIN = process.env.TESSERACT_BIN || 'tesseract';
const OCR_LANGS = process.env.OCR_LANGS || 'chi_sim+eng';
const OCR_TIMEOUT = 25000;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

// 中文模型会在汉字之间插入空格（"云 浏 览 器"），逐轮消掉汉字/全角标点之间的空白。
// 英文单词之间、数字与汉字之间的空格保留。
const CJK_CLASS = '\\u3000-\\u303f\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef';
const CJK_GAP = new RegExp(`([${CJK_CLASS}])[ \\t\\u00a0]+([${CJK_CLASS}])`, 'g');
const MULTI_SPACE = /[ \t\u00a0]{2,}/g;
const MULTI_NEWLINE = /\n{3,}/g;

export function cleanOcrText(raw) {
  let text = String(raw ?? '').replace(/\r\n?/g, '\n').replace(/\f/g, '');
  text = text
    .split('\n')
    .map((line) => line.replace(MULTI_SPACE, ' ').trim())
    .join('\n');
  // 全局替换不重叠，"云 浏 览 器" 需要多轮才能压干净
  let prev;
  do {
    prev = text;
    text = text.replace(CJK_GAP, '$1$2');
  } while (text !== prev);
  return text
    .replace(/[ \t]+\n/g, '\n')
    .replace(MULTI_NEWLINE, '\n\n')
    .trim();
}

function parseDataUrl(input) {
  const str = String(input ?? '').trim();
  const match = /^data:image\/([a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(str);
  if (!match) throw new Error('图片数据格式不支持');
  let ext = match[1].toLowerCase();
  if (ext === 'jpeg' || ext === 'pjpeg') ext = 'jpg';
  if (!['png', 'jpg', 'webp', 'bmp', 'gif', 'tiff'].includes(ext)) {
    throw new Error(`暂不支持 ${match[1]} 格式`);
  }
  const buffer = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
  if (!buffer.length) throw new Error('图片内容为空');
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error('框选区域过大，请缩小范围');
  return { buffer, ext };
}

function runTesseract(file, psm) {
  return new Promise((resolve, reject) => {
    execFile(
      TESSERACT_BIN,
      [file, 'stdout', '-l', OCR_LANGS, '--tessdata-dir', TESSDATA_DIR, '--psm', psm],
      { timeout: OCR_TIMEOUT, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || error.message || '').split('\n')[0];
          reject(new Error(`识别失败: ${detail}`));
          return;
        }
        resolve(stdout);
      }
    );
  });
}

// 同一时刻最多跑 2 个 tesseract，避免多人同时识别把 CPU 打满影响推屏
let running = 0;
const waiting = [];
async function withSlot(fn) {
  if (running >= 2) {
    await new Promise((resolve) => waiting.push(resolve));
  }
  running += 1;
  try {
    return await fn();
  } finally {
    running -= 1;
    const next = waiting.shift();
    if (next) next();
  }
}

export async function recognizeImage(image, options = {}) {
  if (!fs.existsSync(path.join(TESSDATA_DIR, 'chi_sim.traineddata'))) {
    throw new Error('OCR 语言包缺失，请先执行 npm run fetch-tessdata');
  }
  const { buffer, ext } = parseDataUrl(image);
  const psms = new Set(['3', '4', '6', '7', '11', '12']);
  const requested = String(options.psm ?? '6');
  const psm = psms.has(requested) ? requested : '6';

  const tmp = path.join(os.tmpdir(), `nexocr-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`);
  fs.writeFileSync(tmp, buffer);
  try {
    return await withSlot(async () => {
      const raw = await runTesseract(tmp, psm);
      return cleanOcrText(raw);
    });
  } finally {
    fs.unlink(tmp, () => {});
  }
}

export function ocrReady() {
  return fs.existsSync(path.join(TESSDATA_DIR, 'chi_sim.traineddata'));
}
