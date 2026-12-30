'use strict';

const { spawn } = require('child_process');
const net = require('net');

const HEALTH_INTERVAL_MS = 15_000;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 15_000;

/** Chờ trước lần khởi động lại thứ {@code attempt} (0-based): 1 s, 2 s, 4 s ... trần 15 s (BR-11: nối lại ≤ 30 s). */
function backoffMs(attempt) {
  return Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, attempt), BACKOFF_CAP_MS);
}

/** FEAT-048: cổng metrics cho cloudflared: `preferred` nếu còn trống, đang bận thì một cổng trống bất kỳ. */
function pickMetricsPort(preferred) {
  const tryListen = (port) => new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', () => {
      const free = probe.address().port;
      probe.close(() => resolve(free));
    });
  });
  return tryListen(preferred).catch(() => tryListen(0));
}

/** FEAT-048: câu báo cloudflared thoát kèm dòng ERR/FTL cuối, không có thì dòng cuối; che token, tối đa 300 ký tự. */
function exitReason(code, stderr, token) {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  const line = lines.filter((l) => /\b(ERR|FTL)\b/.test(l)).at(-1) || lines.at(-1);
  const reason = line ? `: ${(token ? line.replaceAll(token, '***') : line).slice(0, 300)}` : '';
  return `cloudflared thoát (mã ${code})${reason}`;
}

/** Chạy cloudflared (token qua env TUNNEL_TOKEN, không lộ trên command line); thoát hoặc lỗi thì gọi `onDrop(lý do)`. */
function runCloudflared(config, metricsPort, spawnImpl, onDrop) {
  const child = spawnImpl(config.cloudflaredPath,
      ['tunnel', '--no-autoupdate', '--metrics', `127.0.0.1:${metricsPort}`, 'run'],
      { env: { ...process.env, TUNNEL_TOKEN: config.tunnelToken }, windowsHide: true });
  let stderr = ''; // 20 dòng cuối, không cắt giữa dòng để che được trọn token
  if (child.stderr) child.stderr.on('data', (d) => { stderr = (stderr + d).split('\n').slice(-20).join('\n'); });
  // 'close' chứ không phải 'exit': lúc 'exit' stderr có thể chưa đọc hết
  child.on('close', (code) => onDrop(exitReason(code, stderr, config.tunnelToken)));
  child.on('error', (err) => onDrop(`cloudflared lỗi: ${err.message}`));
  return child;
}

/**
 * Giữ cloudflared luôn chạy: health check /ready mỗi 15 s, tự khởi động lại có backoff khi tiến trình thoát hoặc
 * health lỗi. Mỗi lần rớt đều log.
 */
function createTunnelManager(config, {
  log = console.log, spawnImpl = spawn, fetchImpl = fetch, onState = () => {}, pickPort = pickMetricsPort,
} = {}) {
  let child = null;
  let metricsPort = config.metricsPort;
  let attempt = 0;
  let stopped = true;
  let restartTimer = null;
  let healthTimer = null;

  function start() {
    stopped = false;
    launch();
    healthTimer = setInterval(checkHealth, HEALTH_INTERVAL_MS);
  }

  async function launch() {
    metricsPort = await pickPort(config.metricsPort);
    if (stopped) return; // app thoát trong lúc chờ chọn cổng
    child = runCloudflared(config, metricsPort, spawnImpl, handleDrop);
    onState('CONNECTING');
  }

  function handleDrop(reason) {
    child = null;
    if (stopped || restartTimer) return;
    const wait = backoffMs(attempt++);
    log(`Tunnel rớt: ${reason}; khởi động lại sau ${wait} ms`);
    onState('RECONNECTING', reason);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      launch();
    }, wait);
  }

  async function checkHealth() {
    if (!child) return;
    try {
      const res = await fetchImpl(`http://127.0.0.1:${metricsPort}/ready`, { signal: AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      attempt = 0;
      onState('CONNECTED');
    } catch (err) {
      log(`Tunnel health lỗi: ${err.message}`);
      child.removeAllListeners('close');
      child.kill();
      handleDrop('health check lỗi');
    }
  }

  function stop() {
    stopped = true;
    clearInterval(healthTimer);
    clearTimeout(restartTimer);
    restartTimer = null;
    if (child) child.kill();
  }

  return { start, stop, checkHealth };
}

module.exports = { createTunnelManager, backoffMs, pickMetricsPort, BACKOFF_CAP_MS };
