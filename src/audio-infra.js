// 音频基础设施：确保 Xvfb 虚拟显示器 + PulseAudio null sink 就绪。
// headful Chromium 跑在 Xvfb 上，音频才能输出到 PulseAudio 被捕获；headless 不输出音频。
import { execSync, spawn } from 'child_process';

const DISPLAY = ':99';
const PULSE_RUNTIME = '/run/user/0/pulse';
const SINK_NAME = 'nexaudio';

function run(cmd) {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function xvfbAlive() {
  // 只看 socket 文件不可靠：进程死后残留文件会让检测误判，必须实际探测 display 是否可连
  if (run('test -e /tmp/.X11-unix/X99 && echo yes') !== 'yes') return false;
  return run(`DISPLAY=${DISPLAY} xdpyinfo >/dev/null 2>&1 && echo yes`) === 'yes';
}

function ensureXvfb() {
  if (xvfbAlive()) {
    console.log('[audio-infra] Xvfb :99 已运行');
    return;
  }
  // 清理可能残留的 socket/lock 和僵尸进程，再重新启动
  run('pkill -x Xvfb 2>/dev/null'); // 精确匹配进程名，避免 -f 匹配到执行命令的 shell 自身
  run('rm -f /tmp/.X11-unix/X99 /tmp/.X99-lock');
  console.log('[audio-infra] 启动 Xvfb :99');
  const p = spawn('Xvfb', [DISPLAY, '-screen', '0', '1920x1200x24', '-nolisten', 'tcp'], {
    detached: true,
    stdio: 'ignore',
  });
  p.unref();
  // 等待 display 真正可用
  for (let i = 0; i < 40; i++) {
    if (xvfbAlive()) break;
    execSync('sleep 0.1');
  }
}

function ensurePulse() {
  const prefix = `export PULSE_RUNTIME_PATH=${PULSE_RUNTIME}; `;
  let info = run(`${prefix} pactl info 2>/dev/null`);
  if (!info) {
    console.log('[audio-infra] 启动 PulseAudio');
    const p = spawn('pulseaudio', ['--start', '--exit-idle-time=-1'], {
      env: { ...process.env, PULSE_RUNTIME_PATH: PULSE_RUNTIME },
      detached: true,
      stdio: 'ignore',
    });
    p.unref();
    for (let i = 0; i < 40; i++) {
      info = run(`${prefix} pactl info 2>/dev/null`);
      if (info) break;
      execSync('sleep 0.1');
    }
  }
  if (!info) {
    console.warn('[audio-infra] PulseAudio 启动失败，音频将不可用');
    return false;
  }
  // 确保虚拟 sink 存在
  const sinks = run(`${prefix} pactl list short sinks 2>/dev/null`);
  if (!sinks.includes(SINK_NAME)) {
    console.log('[audio-infra] 创建虚拟 sink', SINK_NAME);
    run(`${prefix} pactl load-module module-null-sink sink_name=${SINK_NAME} sink_properties=device.description=NexAudio`);
  }
  // 设为默认 sink，Chromium 才会把声音送进来
  run(`${prefix} pactl set-default-sink ${SINK_NAME}`);
  console.log('[audio-infra] PulseAudio 就绪，默认 sink =', SINK_NAME);
  return true;
}

// 在启动时调用一次，返回是否具备音频能力
export function ensureAudioInfra() {
  try {
    ensureXvfb();
    const ok = ensurePulse();
    // 让后续 chromium.launch 继承这些环境变量
    process.env.DISPLAY = DISPLAY;
    process.env.PULSE_RUNTIME_PATH = PULSE_RUNTIME;
    return ok;
  } catch (error) {
    console.warn('[audio-infra] 初始化异常:', error.message);
    return false;
  }
}

export const AUDIO_DISPLAY = DISPLAY;
export const AUDIO_PULSE_RUNTIME = PULSE_RUNTIME;
export const AUDIO_SINK = SINK_NAME;
