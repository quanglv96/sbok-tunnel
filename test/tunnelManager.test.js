'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const net = require('net');
const { createTunnelManager, backoffMs, pickMetricsPort, BACKOFF_CAP_MS } = require('../src/tunnelManager');

/** start()/khởi động lại chờ chọn cổng rồi mới chạy cloudflared. */
const flush = () => new Promise((r) => { setImmediate(r); });
const pickPort = async (port) => port;

test('TC-34: backoff tăng dần và không vượt trần (≤ 30 s)', () => {
  assert.strictEqual(backoffMs(0), 1000);
  assert.strictEqual(backoffMs(1), 2000);
  assert.ok(backoffMs(50) === BACKOFF_CAP_MS && BACKOFF_CAP_MS <= 30_000);
});

test('TC-34: cloudflared bị kill -> log dòng rớt và tự khởi động lại', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const spawned = [];
  const logs = [];
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.kill = () => {};
    spawned.push(child);
    return child;
  };
  const manager = createTunnelManager({ cloudflaredPath: 'cloudflared', metricsPort: 1, tunnelToken: 't' },
    { spawnImpl, pickPort, log: (l) => logs.push(l), fetchImpl: async () => ({ ok: true }) });

  manager.start();
  await flush();
  spawned[0].emit('close', 1);
  assert.match(logs[0], /Tunnel rớt/);
  t.mock.timers.tick(1000);
  await flush();
  assert.strictEqual(spawned.length, 2);
  manager.stop();
});

test('FEAT-044 TC-35: stop() tắt cloudflared và không khởi động lại', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let spawned = 0;
  let killed = 0;
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.kill = () => { killed += 1; child.emit('close', null); };
    spawned += 1;
    return child;
  };
  const manager = createTunnelManager({ cloudflaredPath: 'cloudflared', metricsPort: 1 },
    { spawnImpl, pickPort, log: () => {}, fetchImpl: async () => ({ ok: true }) });

  manager.start();
  await flush();
  manager.stop();
  t.mock.timers.tick(60_000);
  await flush();
  assert.deepStrictEqual([spawned, killed], [1, 1]);
});

test('FEAT-048 AC-1: cổng đang bị giữ thì chạy cloudflared và kiểm kết nối trên cùng một cổng trống khác', async () => {
  const holder = net.createServer();
  await new Promise((r) => { holder.listen(0, '127.0.0.1', r); });
  const busyPort = holder.address().port;
  const args = [];
  const urls = [];
  const logs = [];
  const spawnedOnce = new Promise((resolve) => {
    const child = Object.assign(new EventEmitter(), { kill: () => {} });
    const manager = createTunnelManager({ cloudflaredPath: 'cloudflared', metricsPort: busyPort }, {
      spawnImpl: (_cmd, a) => { args.push(...a); setImmediate(() => resolve(manager)); return child; },
      fetchImpl: async (url) => { urls.push(url); return { ok: true }; },
      log: (l) => logs.push(l),
    });
    manager.start();
  });
  const manager = await spawnedOnce;
  await manager.checkHealth();
  manager.stop();

  const address = args[args.indexOf('--metrics') + 1];
  assert.notStrictEqual(address, `127.0.0.1:${busyPort}`);
  assert.deepStrictEqual(urls, [`http://${address}/ready`]);
  assert.deepStrictEqual(logs, []);
  await new Promise((r) => { holder.close(r); });
  assert.strictEqual(await pickMetricsPort(busyPort), busyPort, 'cổng trống thì giữ cổng cấu hình');
});

test('FEAT-048 AC-2: log lý do cloudflared thoát, che token bị cắt giữa hai lần đọc, vẫn khởi động lại', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const spawned = [];
  const logs = [];
  const sample = 'abc123xyz789';
  const spawnImpl = () => {
    const child = Object.assign(new EventEmitter(), { kill: () => {}, stderr: new EventEmitter() });
    spawned.push(child);
    return child;
  };
  const manager = createTunnelManager({ cloudflaredPath: 'cloudflared', metricsPort: 1, tunnelToken: sample },
    { spawnImpl, pickPort, log: (l) => logs.push(l) });
  manager.start();
  await flush();
  spawned[0].stderr.emit('data', Buffer.from('INF Starting\nERR token abc123'));
  spawned[0].stderr.emit('data', Buffer.from('xyz789 không hợp lệ\nINF Tạm biệt\n'));
  spawned[0].emit('close', 1);
  assert.deepStrictEqual(logs,
    ['Tunnel rớt: cloudflared thoát (mã 1): ERR token *** không hợp lệ; khởi động lại sau 1000 ms']);

  t.mock.timers.tick(1000);
  await flush();
  assert.strictEqual(spawned.length, 2);
  spawned[1].stderr.emit('data', 'mất mạng\n');
  spawned[1].emit('close', 1);
  assert.match(logs[1], /\(mã 1\): mất mạng; khởi động lại/, 'không có ERR/FTL thì lấy dòng cuối, không lẫn lần trước');
  manager.stop();
});

test('FEAT-048 AC-3: thoát app trong lúc chọn cổng thì không mở cloudflared', async () => {
  let release;
  let spawned = 0;
  const manager = createTunnelManager({ cloudflaredPath: 'cloudflared', metricsPort: 1 }, {
    pickPort: () => new Promise((r) => { release = r; }),
    spawnImpl: () => { spawned += 1; return new EventEmitter(); },
    log: () => {},
  });
  manager.start();
  manager.stop();
  release(1);
  await flush();
  assert.strictEqual(spawned, 0);
});
