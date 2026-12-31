'use strict';

const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, net, dialog, safeStorage } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const { loadConfig, loadEnvFile } = require('./src/config');
const { startupCheck } = require('./src/startupCheck');
const { SPLIT_MODES, readSettings, resolveSplit, validateSplit, writeSettings } = require('./src/settings');
const { ensureRuntime } = require('./src/runtimeSetup');
const { createTunnelManager } = require('./src/tunnelManager');
const { notifyWorkerError } = require('./src/adminAlert');
const { createMachineAlerts } = require('./src/machineAlert');
const { TASK_ID, createJobServer } = require('./src/jobServer');
const { createTitleCache, listBooks } = require('./src/library');
const { createReviver } = require('./src/revive');
const { createBackendClient, backendBootLines } = require('./src/backendClient');
const { createR2Uploader } = require('./src/r2Uploader');
const { createPauser } = require('./src/pause');
const { restorePending } = require('./src/pendingJobs');
const { processJob, uploadChapter } = require('./src/pipeline');
const { createRetryQueue } = require('./src/retryQueue');
const { createTtsController, resolveTts } = require('./src/ttsSettings');
const { preview, prefetchModel } = require('./src/tts/ttsRunner');
const { runtimeEnv } = require('./src/runtimeSetup');
const { createEnvController, resolveEnv } = require('./src/envSettings');
const { loginItemOptions } = require('./src/autostart');
const { createUpdater } = require('./src/updater');
const { downloadCode, readPkg } = require('./src/codeUpdate');
const { version: codeVersion } = require('./package.json'); // app.getVersion() là phiên bản bộ cài (FEAT-044)

// Chạy dev: `.env` ở thư mục chạy lệnh, hoặc thư mục app khi Windows tự mở; bản đóng gói: `.env` cạnh file .exe
const envFile = loadEnvFile([process.cwd(), app.getAppPath(), path.dirname(process.execPath)]);
// FEAT-041: tên mục tự mở trong Windows lấy theo App ID; mặc định trùng với app Electron khác
app.setAppUserModelId('me.xvibe.sbok-worker');
let config = null;
// setup: checking | installing | ok | error (BR-15: đang kiểm/cài thì vàng, không nhận job)
// progress: null | { step, steps, label, received, total } – thanh tiến độ tải/cài thư viện (#119)
// busy: có job đang chạy (chặn "Nghe thử", #208)
// accepting: có nhận sách mới không = kết quả lần kiểm gần nhất, giữ nguyên trong lúc "Kiểm tra lại" (BUG-012)
const state = {
  checks: [], ready: false, accepting: false, setup: 'checking', dataDir: '', tunnel: 'STOPPED', logs: [], progress: null, busy: false,
};
let preparing = null;
let jobServer = null;
let retry = null;
let resumeBook = null;
let pauser = null;
let withTitles = null;
let tunnel = null;
let win = null;
let tray = null;
let quitting = false;

function log(line) {
  const entry = `${new Date().toISOString()} ${line}`;
  console.log(entry);
  state.logs.push(entry);
  if (state.logs.length > 500) state.logs.shift();
  if (win) win.webContents.send('sbok:log', entry);
}

function pushState() {
  if (win) {
    const { checks, ready, setup, dataDir, tunnel, progress, busy, update } = state;
    win.webContents.send('sbok:state', { checks, ready, setup, dataDir, tunnel, progress, busy, update });
  }
}

const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');

// #208 (BR-17): màn cấu hình đọc; main kiểm hợp lệ, renderer chỉ gửi giá trị
const ttsController = createTtsController({
  settingsFile,
  runtimeDir: () => path.join(state.dataDir, 'runtime'),
  isReady: () => Boolean(config) && state.ready,
  isBusy: () => Boolean(jobServer && jobServer.isBusy()),
  prefetch: (model) => prefetchModel(config.pythonPath, runtimeEnv(state.dataDir), model, log),
  synthPreview: (tts, text) => preview(config, tts, text, path.join(config.workDir, 'preview'), log),
  store: { readSettings, writeSettings },
  log,
});
const envController = createEnvController({ settingsFile, safeStorage, log });
const machineAlerts = createMachineAlerts({ notify: (alert) => notifyWorkerError(config, alert, { log }) });
const updater = createUpdater({
  autoUpdater,
  packaged: app.isPackaged,
  current: codeVersion,
  isBusy: () => Boolean(jobServer && jobServer.isBusy()),
  downloadCode: (version) => downloadCode({
    version,
    root: path.join(app.getPath('userData'), 'code'),
    shell: readPkg(app.getAppPath()),
    updateYml: path.join(process.resourcesPath, 'app-update.yml'),
    fetch: (url, options) => net.fetch(url, options),
    log,
  }),
  restart: relaunchApp,
  beforeInstall: () => {
    if (tunnel) tunnel.stop();
    machineAlerts.stop();
    quitting = true; // không thì cửa sổ chỉ ẩn xuống tray, bộ cài không chạy được
  },
  onState: (u) => {
    state.update = { current: codeVersion, ...u };
    pushState();
  },
  log,
});

async function chooseDataDir() {
  const r = await dialog.showOpenDialog(win, {
    title: 'Chọn thư mục data của SBOK Worker',
    properties: ['openDirectory', 'createDirectory'],
  });
  return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
}

/** BR-15: kiểm Python/VieNeu-TTS/ffmpeg, thiếu thì tự cài, rồi startup check. Gọi khi khởi động và khi bấm "Kiểm tra lại". */
function prepare() {
  if (preparing) return preparing;
  preparing = (async () => {
    state.ready = false;
    state.setup = 'installing';
    pushState();
    const file = settingsFile();
    const settings = readSettings(file);
    const onProgress = (p) => {
      state.progress = p;
      pushState();
    };
    // FEAT-007 (BR-4): mode llm/chưa chọn thì tự cài Ollama + pull model
    const rt = await ensureRuntime({ dataDir: state.dataDir, log, onProgress, split: resolveSplit(settings, process.env) });
    state.progress = null;
    // #109: không rơi về PATH; thiếu thì trỏ vào bản trong {dataDir}/runtime để startup check báo đỏ
    const rtDir = path.join(state.dataDir, 'runtime');
    config.pythonPath = rt.pythonPath || path.join(rtDir, 'python', 'python.exe');
    config.ffmpegPath = rt.ffmpegPath || path.join(rtDir, 'ffmpeg', 'bin', 'ffmpeg.exe');
    writeSettings(file, {
      ...readSettings(file), // đọc lại: người dùng có thể đã lưu cấu hình trong lúc cài
      dataDir: state.dataDir,
      pythonPath: rt.pythonPath || undefined,
      ffmpegPath: rt.ffmpegPath || undefined,
      appVersion: codeVersion,
      checkedAt: new Date().toISOString(),
    });
    const result = await startupCheck(config);
    const setupCheck = { name: 'Cài môi trường', ok: rt.errors.length === 0, detail: rt.errors.join('; ') || 'đủ' };
    state.checks = [...result.checks, setupCheck];
    if (rt.llm) state.checks.push({ name: 'LLM tách chương', ok: rt.llm.ok, detail: rt.llm.detail });
    state.ready = result.ok && setupCheck.ok;
    state.setup = setupCheck.ok ? 'ok' : 'error';
    state.checks.forEach((c) => log(`[startup] ${c.ok ? 'OK ' : 'LỖI'} ${c.name}: ${c.detail}`));
    machineAlerts.setup({ ready: state.ready, checks: state.checks });
  })().catch((err) => {
    state.ready = false;
    state.setup = 'error';
    log(`[setup] lỗi: ${err.message}`);
    machineAlerts.setup({ ready: false, error: err.message });
  }).finally(() => {
    preparing = null;
    state.accepting = state.ready;
    state.progress = null;
    pushState();
    jobServer.drain(); // BUG-009: chạy job đã chờ trong lúc kiểm/cài môi trường
  });
  return preparing;
}

function createWindow() {
  const minimized = process.argv.includes('--minimized'); // Windows tự mở app (BR-8)
  win = new BrowserWindow({
    width: 900,
    height: 640,
    show: !minimized,
    title: 'SBOK Worker',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  if (minimized) win.minimize();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Chạy 24/7: đóng cửa sổ chỉ ẩn xuống tray
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
}

/** FEAT-048: sách đang chạy hoặc đang nằm trong hàng đợi. */
function isActive(taskId) {
  const { running, waiting } = jobServer.snapshot();
  return [running, ...waiting].some((job) => job && job.taskId === taskId);
}

/** Hẹn giờ đọc tiếp và phần sau tab "Sách & job" (FEAT-048): nút "Chạy tiếp", "Tạm dừng", tên sách lấy từ web. */
function setupBooks(backend) {
  retry = createRetryQueue({ jobsDir: config.jobsDir, enqueue: (job) => jobServer.enqueue(job), isActive, log });
  resumeBook = createReviver({
    jobsDir: config.jobsDir, runtimeDir: path.join(state.dataDir, 'runtime'), backend, resumeNow: retry.resumeNow, isActive,
    currentTts: () => resolveTts(readSettings(settingsFile()), process.env), log,
  });
  pauser = createPauser({
    config, backend, retry, log,
    jobs: { snapshot: () => jobServer.snapshot(), remove: (taskId) => jobServer.remove(taskId) },
  });
  withTitles = createTitleCache(backend);
}

/** Mở lại app: nạp sách đang đọc dở trước, rồi tới các sách còn chờ (BUG-012). */
function loadBooks(backend) {
  retry.load();
  restorePending({ jobsDir: config.jobsDir, enqueue: jobServer.enqueue, pause: pauser.pause, titles: backend.titles, log })
    .catch((err) => log(`Hàng chờ: nạp lại lỗi: ${err.message}`));
}

async function boot() {
  log(envFile ? `Đã nạp env từ ${envFile}` : 'Không thấy file .env: chỉ dùng biến môi trường của tiến trình');
  const file = settingsFile();
  const settings = readSettings(file);
  state.dataDir = settings.dataDir || (await chooseDataDir()) || path.join(app.getPath('userData'), 'data');
  if (settings.dataDir !== state.dataDir) writeSettings(file, { ...settings, dataDir: state.dataDir });
  log(`Thư mục data: ${state.dataDir}`);
  // FEAT-041: không ghi vào process.env để bí mật lưu trên app không lọt sang tiến trình con
  config = loadConfig({ ...process.env, ...resolveEnv(settings, process.env, safeStorage, log) }, path.join(state.dataDir, 'work'));
  process.env.HF_HOME = path.join(state.dataDir, 'runtime', 'hf');

  for (const line of backendBootLines(config)) log(line);
  const backend = createBackendClient(config, { log });
  const uploader = createR2Uploader(config.r2, { log });
  setupBooks(backend);
  jobServer = createJobServer(config, {
    isReady: () => state.ready, canAccept: () => state.accepting,
    // BR-17: job mới chụp cấu hình đọc hiện hành; lượt đọc tiếp dùng cấu hình đã chụp trong job.json
    runJob: async (job) => {
      state.busy = true;
      pushState();
      try {
        await processJob(job, {
          config, backend, uploader, log, signal: pauser.signalFor(job.taskId),
          tts: job.resume ? null : resolveTts(readSettings(settingsFile()), process.env),
          // FEAT-007: chế độ tách chương; lượt thử lại dùng model đã chụp trong job.json
          split: job.resume ? null : resolveSplit(readSettings(settingsFile()), process.env),
          scheduleRetry: retry.schedule, cancelRetry: retry.cancel,
        });
      } finally {
        pauser.release(job.taskId);
        setImmediate(() => {
          state.busy = jobServer.isBusy();
          pushState();
        });
      }
    },
    onQueued: (job, position) => backend.progress(job.taskId, 'QUEUED', `Máy xử lý đã nhận PDF, vị trí hàng đợi ${position}`),
    onUpload: (taskId, index) => uploadChapter(taskId, index, { config, backend, uploader, log, cancelRetry: retry.cancel }),
    log,
  });
  await jobServer.listen();
  log(`Job server nghe ở 127.0.0.1:${config.port}`);
  loadBooks(backend);

  if (config.tunnelToken) {
    tunnel = createTunnelManager(config, {
      log,
      onState: (s, reason) => {
        state.tunnel = s;
        machineAlerts.tunnel(s, reason);
        pushState();
      },
    });
    tunnel.start();
  } else {
    log(`Chế độ local (không có CLOUDFLARE_TUNNEL_TOKEN): đặt SBOK_WORKER_URL=http://localhost:${config.port} ở sbok-service`);
  }
  await prepare();
}

/** Dừng cloudflared trước (không thì nó giữ cổng metrics và token cũ), rồi mở lại app ở cửa sổ bình thường. */
function relaunchApp() {
  if (tunnel) tunnel.stop();
  machineAlerts.stop();
  quitting = true;
  app.relaunch({ args: process.argv.slice(1).filter((a) => a !== '--minimized') });
  app.exit(0);
}

async function changeDataDir() {
  const dir = await chooseDataDir();
  if (!dir || dir === state.dataDir) return false;
  writeSettings(settingsFile(), { ...readSettings(settingsFile()), dataDir: dir, pythonPath: undefined, ffmpegPath: undefined });
  relaunchApp();
  return true;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(() => {
    createWindow();
    tray = new Tray(nativeImage.createEmpty());
    tray.setToolTip('SBOK Worker');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Mở', click: () => win.show() },
      { label: 'Thoát', click: () => { quitting = true; app.quit(); } },
    ]));
    ipcMain.handle('sbok:snapshot', () => state);
    ipcMain.handle('sbok:recheck', () => (config ? prepare() : null));
    ipcMain.handle('sbok:change-data-dir', () => changeDataDir());
    ipcMain.handle('tts:get', () => ttsController.get());
    ipcMain.handle('tts:voices', (_e, model) => ttsController.voices(model));
    ipcMain.handle('tts:save', (_e, input) => ttsController.save(input));
    ipcMain.handle('tts:preview', (_e, input) => ttsController.preview(input));
    // FEAT-007: cấu hình tách chương (main kiểm hợp lệ); đổi model thì bấm "Kiểm tra lại" để tải
    ipcMain.handle('split:get', () => ({ split: resolveSplit(readSettings(settingsFile()), process.env), modes: SPLIT_MODES }));
    ipcMain.handle('split:save', (_e, input) => {
      const checked = validateSplit(input);
      if (checked.ok) {
        writeSettings(settingsFile(), { ...readSettings(settingsFile()), split: checked.value });
        log(`[split] Đã lưu chế độ tách chương "${checked.value.mode || 'tự động'}", model ${checked.value.model}`);
      }
      return checked;
    });
    // FEAT-048: tab "Sách & job"
    ipcMain.handle('books:list', () => (jobServer
      ? withTitles(listBooks({ jobsDir: config.jobsDir, cacheDir: config.cacheDir, snapshot: jobServer.snapshot(),
        isPausing: pauser.isPausing })) : []));
    ipcMain.handle('books:resume', (_e, taskId) => {
      if (!jobServer) return { ok: false, error: 'App chưa khởi động xong' };
      if (!TASK_ID.test(taskId)) return { ok: false, error: 'Mã sách không hợp lệ' };
      return pauser.undo(taskId) ? { ok: true } : resumeBook(taskId);
    });
    ipcMain.handle('books:pause', (_e, taskId) => {
      if (!jobServer) return { ok: false, error: 'App chưa khởi động xong' };
      return TASK_ID.test(taskId) ? pauser.pause(taskId) : { ok: false, error: 'Mã sách không hợp lệ' };
    });
    // FEAT-041: cấu hình kết nối, khởi động lại, tự mở cùng Windows
    ipcMain.handle('env:get', () => envController.get());
    ipcMain.handle('env:save', (_e, input) => envController.save(input));
    ipcMain.handle('app:restart', () => {
      if (jobServer && jobServer.isBusy()) return { ok: false, error: 'Đang có job, khởi động lại khi job xong' };
      relaunchApp();
      return { ok: true };
    });
    const loginItem = loginItemOptions({ packaged: app.isPackaged, execPath: process.execPath, appPath: app.getAppPath() });
    ipcMain.handle('autostart:get', () => {
      const s = app.getLoginItemSettings(loginItem);
      // Còn đăng ký nhưng Windows sẽ không chạy = bị tắt trong Task Manager
      return { enabled: s.openAtLogin, blocked: s.openAtLogin && !s.executableWillLaunchAtLogin };
    });
    ipcMain.handle('autostart:set', (_e, on) => app.setLoginItemSettings({ ...loginItem, openAtLogin: on === true }));
    ipcMain.handle('update:check', () => updater.check());
    ipcMain.handle('update:download', () => { updater.download(); }); // không chờ: tiến độ gửi qua onState
    ipcMain.handle('update:install', () => updater.install());
    updater.check();
    setInterval(updater.check, 6 * 3600_000); // BR-11: mỗi 6 giờ
    boot().catch((err) => log(`Khởi động lỗi: ${err.message}`));
  });
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore(); // app tự mở đang thu nhỏ: show() không bung cửa sổ
    win.show();
  });
  app.on('window-all-closed', (e) => e.preventDefault());
  // FEAT-044 BUG-01: chỉ khi thoát thật; menu File > Exit chỉ ẩn cửa sổ xuống tray nên tunnel phải chạy tiếp
  app.on('before-quit', () => { if (quitting && tunnel) tunnel.stop(); if (quitting) machineAlerts.stop(); });
}
