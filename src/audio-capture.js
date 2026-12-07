// 音频捕获：从 PulseAudio 虚拟 sink 的 monitor 源录制 PCM，按块广播给前端。
// 前端用 Web Audio 按时间顺序播放这些 PCM 块，实现声画同步。
import { spawn } from 'child_process';
import { AUDIO_PULSE_RUNTIME, AUDIO_SINK, ensureAudioInfra } from './audio-infra.js';

const RATE = 16000;          // 16kHz 单声道，32KB/s，足够语音/视频声
const CHANNELS = 1;
const CHUNK_BYTES = RATE * 2 * CHANNELS / 10; // 100ms 一块 = 3200 字节

let proc = null;
let buffer = Buffer.alloc(0);
let subscribers = new Set();

function broadcastChunk(buf) {
  const payload = {
    type: 'audio',
    rate: RATE,
    channels: CHANNELS,
    data: buf.toString('base64'),
  };
  const msg = JSON.stringify(payload);
  for (const send of subscribers) {
    try { send(msg); } catch { /* 单个连接失败不影响其他 */ }
  }
}

function startCapture() {
  if (proc) return;
  // 确保 PulseAudio sink 就绪，避免 parec 抢跑导致 Connection refused
  ensureAudioInfra();
  console.log('[audio-capture] 启动捕获', `${AUDIO_SINK}.monitor`);
  proc = spawn('parec', [
    '-d', `${AUDIO_SINK}.monitor`,
    '--format=s16le',
    `--rate=${RATE}`,
    `--channels=${CHANNELS}`,
    '--latency-msec=100',
  ], {
    env: { ...process.env, PULSE_RUNTIME_PATH: AUDIO_PULSE_RUNTIME },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  proc.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= CHUNK_BYTES) {
      const piece = buffer.subarray(0, CHUNK_BYTES);
      broadcastChunk(piece);
      buffer = buffer.subarray(CHUNK_BYTES);
    }
  });
  proc.stderr.on('data', (d) => {
    const s = d.toString();
    if (/error|fail/i.test(s)) console.warn('[audio-capture]', s.trim().slice(0, 200));
  });
  proc.on('error', (e) => {
    console.warn('[audio-capture] 进程错误', e.message);
    proc = null;
  });
  proc.on('close', () => {
    proc = null;
  });
}

function stopCapture() {
  if (!proc) return;
  console.log('[audio-capture] 停止捕获');
  try { proc.kill('SIGTERM'); } catch { /* ignore */ }
  proc = null;
  buffer = Buffer.alloc(0);
}

// 订阅音频流，传入 send 函数（接收已序列化的 JSON 字符串）。返回取消订阅函数。
export function subscribeAudio(send) {
  subscribers.add(send);
  if (subscribers.size === 1) startCapture();
  return () => {
    subscribers.delete(send);
    if (subscribers.size === 0) stopCapture();
  };
}

export function stopAllAudio() {
  subscribers.clear();
  stopCapture();
}
