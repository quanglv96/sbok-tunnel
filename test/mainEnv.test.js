'use strict';

// FEAT-041: chạy main.js thật với Electron và các module nặng giả.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');
const realConfig = require('../src/config');
const { readSettings, writeSettings } = require('../src/settings');
const { version: current } = require('../package.json');

const MAIN = require.resolve('../main.js');
const realLoad = Module._load;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sbok-main-'));

async function startMain({ argv = ['.'], settings = {}, busy = false, packaged = false, codeOk = false, onInstall = () => {} } = {}) {
  const userData = tmp();
  const appPath = tmp();
  process.resourcesPath = appPath; // chỉ Electron mới có
  const file = path.join(userData, 'settings.json');
  writeSettings(file, { dataDir: userData, ...settings });
  const handlers = {};
  const events = {};
  const order = [];
  const seen = { login: { openAtLogin: false, executableWillLaunchAtLogin: false } };
  class BrowserWindow {
    constructor(opts) { seen.win = this; this.opts = opts; this.min = false; this.webContents = { send() {} }; }
    loadFile() {}
    on(name, fn) { seen[name] = fn; }
    show() { order.push('show'); }
    minimize() { this.min = true; }
    isMinimized() { return this.min; }
    restore() { this.min = false; order.push('restore'); }
  }
  const electron = {
    app: {
      isPackaged: packaged, getAppPath: () => appPath, getPath: () => userData, getVersion: () => '0', setAppUserModelId() {},
      requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(), on: (n, fn) => { events[n] = fn; },
      quit: () => { if (events['before-quit']) events['before-quit'](); },
      relaunch: (o) => order.push(['relaunch', o.args]), exit: () => order.push('exit'),
      getLoginItemSettings: (o) => { seen.getOpts = o; return seen.login; },
      setLoginItemSettings: ({ openAtLogin, ...o }) => {
        seen.setOpts = o;
        seen.login = { openAtLogin, executableWillLaunchAtLogin: openAtLogin };
      },
    },
    BrowserWindow,
    Tray: class { setToolTip() {} setContextMenu() {} },
    Menu: { buildFromTemplate: (items) => { seen.menu = items; return {}; } },
    ipcMain: { handle: (n, fn) => { handlers[n] = (...a) => fn({}, ...a); } },
    nativeImage: { createEmpty: () => ({}) },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [appPath] }) },
    safeStorage: { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() },
  };
  const autoUpdater = Object.assign(new EventEmitter(), {
    checkForUpdates: async () => { order.push('check'); },
    downloadUpdate: async () => { order.push('download'); },
    quitAndInstall: () => order.push('quitAndInstall'),
  });
  seen.autoUpdater = autoUpdater;
  const stubs = {
    electron,
    'electron-updater': { autoUpdater },
    './src/config': {
      loadEnvFile: (dirs) => { seen.envDirs = dirs; return null; },
      loadConfig: (env, dir) => { seen.config = realConfig.loadConfig(env, dir); return seen.config; },
    },
    './src/startupCheck': { startupCheck: async () => ({ ok: true, checks: [] }) },
    './src/runtimeSetup': { runtimeEnv: () => ({}), ensureRuntime: async () => { onInstall(file); return { errors: [] }; } },
    './src/tunnelManager': { createTunnelManager: () => ({ start: () => order.push('tunnel start'), stop: () => order.push('tunnel stop') }) },
    './src/jobServer': { createJobServer: () => ({ listen: async () => {}, isBusy: () => busy, enqueue() {} }) },
    './src/backendClient': { createBackendClient: () => ({}), backendBootLines: () => [] },
    './src/r2Uploader': { createR2Uploader: () => ({}) },
    './src/pipeline': {},
    './src/retryQueue': { createRetryQueue: () => ({ load() {} }) },
    './src/tts/ttsRunner': {},
    './src/codeUpdate': {
      readPkg: (dir) => ({ dir }),
      downloadCode: async (o) => { seen.code = o; order.push('code'); return codeOk; },
    },
  };
  const realArgv = process.argv;
  process.argv = ['electron.exe', ...argv];
  Module._load = (request, parent, isMain) => (parent && parent.filename === MAIN && stubs[request])
    || realLoad(request, parent, isMain);
  const realSetInterval = global.setInterval; // hẹn 6 giờ thật sẽ làm bộ test không thoát
  global.setInterval = (fn, ms) => { seen.interval = { fn, ms }; };
  try {
    delete require.cache[MAIN];
    require(MAIN);
    for (let i = 0; i < 200 && !(handlers['sbok:snapshot'] && handlers['sbok:snapshot']().setup === 'ok'); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
  } finally {
    Module._load = realLoad;
    global.setInterval = realSetInterval;
  }
  assert.strictEqual(handlers['sbok:snapshot']().setup, 'ok');
  return { handlers, events, order, seen, file, appPath, done: () => { process.argv = realArgv; } };
}

const saved = {
  env: { SBOK_WORKER_PORT: '9123' },
  envSecret: { CLOUDFLARE_TUNNEL_TOKEN: Buffer.from('mau-tunnel').toString('base64') },
};

test('AC-3: boot dùng cấu hình lưu trên app, không ghi vào process.env', async () => {
  const m = await startMain({ settings: saved });
  assert.strictEqual(m.seen.config.port, 9123);
  assert.strictEqual(m.seen.config.tunnelToken, 'mau-tunnel');
  assert.notStrictEqual(process.env.SBOK_WORKER_PORT, '9123');
  assert.notStrictEqual(process.env.CLOUDFLARE_TUNNEL_TOKEN, 'mau-tunnel');
  m.done();
});

test('TC-16, TC-17: khởi động lại dừng tunnel trước và bỏ --minimized', async () => {
  const m = await startMain({ settings: saved, argv: ['D:\\app', '--minimized'] });
  assert.deepStrictEqual(m.handlers['app:restart'](), { ok: true });
  assert.deepStrictEqual(m.order, ['tunnel start', 'tunnel stop', ['relaunch', ['D:\\app']], 'exit']);
  m.done();
});

test('TC-16: có job thì không khởi động lại; đổi thư mục data cũng dừng tunnel trước', async () => {
  const busy = await startMain({ settings: saved, busy: true });
  const r = busy.handlers['app:restart']();
  assert.ok(!r.ok && r.error);
  assert.deepStrictEqual(busy.order, ['tunnel start']);
  busy.done();

  const m = await startMain({ settings: saved });
  assert.strictEqual(await m.handlers['sbok:change-data-dir'](), true);
  assert.deepStrictEqual(m.order, ['tunnel start', 'tunnel stop', ['relaunch', ['.']], 'exit']);
  m.done();
});

test('AC-8: có --minimized thì cửa sổ thu nhỏ, mở app lần nữa thì bung ra; không có cờ thì như cũ', async () => {
  const auto = await startMain({ argv: ['.', '--minimized'] });
  assert.deepStrictEqual([auto.seen.win.opts.show, auto.seen.win.min], [false, true]);
  auto.events['second-instance']();
  assert.deepStrictEqual(auto.order, ['restore', 'show']);
  auto.done();
  const manual = await startMain();
  assert.deepStrictEqual([manual.seen.win.opts.show, manual.seen.win.min], [true, false]);
  manual.done();
});

test('TC-19: chạy từ thư mục khác vẫn nạp .env ở thư mục app', async () => {
  const cwd = process.cwd();
  process.chdir(tmp());
  try {
    const m = await startMain();
    m.done();
    fs.writeFileSync(path.join(m.appPath, '.env'), 'R2_BUCKET=b\n');
    const env = {};
    assert.strictEqual(realConfig.loadEnvFile(m.seen.envDirs, env), path.join(m.appPath, '.env'));
    assert.strictEqual(env.R2_BUCKET, 'b');
  } finally {
    process.chdir(cwd);
  }
});

test('TC-20: bật, tắt, bật lại tự mở; bị tắt trong Task Manager thì báo blocked', async () => {
  const m = await startMain();
  const get = m.handlers['autostart:get'];
  assert.deepStrictEqual(get(), { enabled: false, blocked: false });
  for (const on of [true, false, true]) {
    m.handlers['autostart:set'](on);
    assert.deepStrictEqual(get(), { enabled: on, blocked: false });
  }
  assert.deepStrictEqual(m.seen.setOpts, m.seen.getOpts);
  assert.deepStrictEqual(m.seen.setOpts.args, [`"${m.appPath}"`, '--minimized']);
  m.seen.login = { openAtLogin: true, executableWillLaunchAtLogin: false };
  assert.deepStrictEqual(get(), { enabled: true, blocked: true });
  m.done();
});

test('TC-37: kiểm tra bản mới khi mở app và mỗi 6 giờ; cài thì dừng tunnel và cho đóng cửa sổ', async () => {
  const m = await startMain({ settings: saved, packaged: true });
  const update = () => m.handlers['sbok:snapshot']().update;
  assert.deepStrictEqual(m.order, ['check', 'tunnel start']);
  assert.strictEqual(m.seen.interval.ms, 6 * 60 * 60 * 1000);
  m.seen.interval.fn();
  m.handlers['update:check']();
  m.seen.autoUpdater.emit('update-available', { version: '99.0.0' });
  assert.deepStrictEqual(update(), { current, status: 'available', version: '99.0.0' });
  m.handlers['update:download']();
  await new Promise((r) => setImmediate(r));
  m.seen.autoUpdater.emit('update-downloaded', { version: '99.0.0' });
  let kept = 0;
  const close = () => m.seen.close({ preventDefault: () => { kept += 1; } });
  m.seen.win.hide = () => {};
  close();
  assert.deepStrictEqual(m.handlers['update:install'](), { ok: true });
  close();
  assert.strictEqual(kept, 1, 'sau khi bấm cài thì cửa sổ được đóng thật');
  assert.deepStrictEqual(m.order, ['check', 'tunnel start', 'check', 'check', 'code', 'download', 'tunnel stop', 'quitAndInstall']);
  m.done();
});

test('FEAT-044 TC-2: tải được gói code thì bấm cài chỉ dừng tunnel và mở lại app, không chạy bộ cài', async () => {
  const m = await startMain({ settings: saved, packaged: true, codeOk: true });
  m.seen.autoUpdater.emit('update-available', { version: '99.0.0' });
  m.handlers['update:download']();
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(m.seen.code.version, '99.0.0');
  assert.strictEqual(m.seen.code.root, path.join(path.dirname(m.file), 'code'));
  assert.deepStrictEqual(m.seen.code.shell, { dir: m.appPath });
  assert.strictEqual(m.seen.code.updateYml, path.join(m.appPath, 'app-update.yml'));
  assert.deepStrictEqual(m.handlers['update:install'](), { ok: true });
  assert.deepStrictEqual(m.order, ['check', 'tunnel start', 'code', 'tunnel stop', ['relaunch', ['.']], 'exit']);
  m.done();
});

test('TC-38, TC-40: có job thì không cài, tunnel vẫn chạy; chạy từ mã nguồn không hỏi GitHub', async () => {
  const m = await startMain({ settings: saved, packaged: true, busy: true });
  m.seen.autoUpdater.emit('update-downloaded', { version: '1.0.1' });
  assert.strictEqual(m.handlers['update:install']().error, 'Đang có job, cài khi job xong');
  assert.deepStrictEqual(m.order, ['check', 'tunnel start']);
  m.done();
  const dev = await startMain();
  assert.deepStrictEqual(dev.handlers['sbok:snapshot']().update, { current, status: 'source' });
  assert.deepStrictEqual(dev.order, []);
  dev.done();
});

test('FEAT-044 TC-35, TC-36: bấm Thoát ở khay thì tắt cloudflared; chế độ local không lỗi', async () => {
  const exit = (m) => m.seen.menu.find((i) => i.label === 'Thoát').click();
  const m = await startMain({ settings: saved });
  m.events['before-quit'](); // File > Exit: cửa sổ chỉ ẩn, app còn chạy
  assert.deepStrictEqual(m.order, ['tunnel start']);
  exit(m);
  assert.deepStrictEqual(m.order, ['tunnel start', 'tunnel stop']);
  m.done();
  const local = await startMain();
  exit(local);
  assert.deepStrictEqual(local.order, []);
  local.done();
});

test('TC-21: cấu hình lưu trong lúc cài môi trường không bị ghi đè', async () => {
  const m = await startMain({
    onInstall: (file) => writeSettings(file, { ...readSettings(file), env: { SBOK_WORKER_PORT: '9999' } }),
  });
  assert.strictEqual(readSettings(m.file).env.SBOK_WORKER_PORT, '9999');
  assert.strictEqual(readSettings(m.file).appVersion, current);
  m.done();
});
