'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const { createUpdater } = require('../src/updater');

/** autoUpdater giả: giống electron-updater, lỗi vừa phát sự kiện 'error' vừa reject. */
function setup({ packaged = true } = {}) {
  const calls = [];
  const ctx = { busy: false, checkError: null, downloadError: null, codeOk: false };
  const autoUpdater = new EventEmitter();
  const run = (name, key) => async () => {
    calls.push(name);
    if (!ctx[key]) return;
    autoUpdater.emit('error', ctx[key]);
    throw ctx[key];
  };
  autoUpdater.checkForUpdates = run('check', 'checkError');
  autoUpdater.downloadUpdate = run('download', 'downloadError');
  autoUpdater.quitAndInstall = () => calls.push('quitAndInstall');
  const states = [];
  const updater = createUpdater({
    autoUpdater, packaged, current: '1.0.0', isBusy: () => ctx.busy, beforeInstall: () => calls.push('beforeInstall'),
    downloadCode: async (version) => { calls.push(`code ${version}`); return ctx.codeOk; },
    restart: () => calls.push('restart'),
    onState: (s) => states.push(s), log: () => {},
  });
  return { ctx, calls, autoUpdater, updater, states, last: () => states.at(-1) };
}
const tick = () => new Promise((r) => setImmediate(r));

test('TC-33: có bản mới thì báo số phiên bản, chưa tải gì', () => {
  const t = setup();
  t.updater.check();
  assert.deepStrictEqual(t.last(), { status: 'checking' });
  t.autoUpdater.emit('update-available', { version: '1.0.1' });
  assert.deepStrictEqual(t.last(), { status: 'available', version: '1.0.1' });
  assert.deepStrictEqual(t.calls, ['check']);
  assert.strictEqual(t.autoUpdater.autoDownload, false);
  assert.strictEqual(t.autoUpdater.autoInstallOnAppQuit, false);
});

test('TC-34: không có bản mới', () => {
  const t = setup();
  t.updater.check();
  t.autoUpdater.emit('update-not-available', { version: '1.0.0' });
  assert.deepStrictEqual(t.last(), { status: 'latest' });
});

test('TC-35, TC-36: tải một lần, % tăng dần, đến hẹn kiểm tra không làm mất trạng thái', async () => {
  const t = setup();
  t.updater.download();
  assert.deepStrictEqual(t.calls, [], 'chưa có bản mới thì không tải');
  t.autoUpdater.emit('update-available', { version: '1.0.1' });
  t.updater.download();
  t.updater.download();
  t.updater.check();
  await tick();
  for (const percent of [10.2, 10.9, 55]) t.autoUpdater.emit('download-progress', { percent });
  assert.deepStrictEqual(t.states.filter((s) => s.status === 'downloading').map((s) => s.percent), [0, 10, 55]);
  t.autoUpdater.emit('update-downloaded', { version: '1.0.1' });
  t.updater.check();
  assert.deepStrictEqual(t.last(), { status: 'downloaded', version: '1.0.1' });
  assert.deepStrictEqual(t.calls, ['code 1.0.1', 'download']);
});

test('FEAT-044 TC-1, TC-2, TC-10: dùng được gói code thì không tải bộ cài, cài là khởi động lại, có job thì từ chối', async () => {
  const t = setup();
  t.ctx.codeOk = true;
  t.autoUpdater.emit('update-available', { version: '1.0.1' });
  t.updater.download();
  await tick();
  assert.deepStrictEqual(t.last(), { status: 'downloaded', version: '1.0.1' });
  t.ctx.busy = true;
  assert.deepStrictEqual(t.updater.install(), { ok: false, error: 'Đang có job, cài khi job xong' });
  assert.strictEqual(t.last().status, 'downloaded');
  assert.deepStrictEqual(t.calls, ['code 1.0.1']);
  t.ctx.busy = false;
  assert.deepStrictEqual(t.updater.install(), { ok: true });
  assert.deepStrictEqual(t.calls, ['code 1.0.1', 'restart']);
});

test('FEAT-044 TC-9: gói code lỗi rồi bộ cài cũng lỗi thì báo lỗi, bấm lại tải được', async () => {
  const t = setup();
  t.autoUpdater.emit('update-available', { version: '1.0.1' });
  t.ctx.downloadError = new Error('net::ERR_CONNECTION_RESET');
  t.updater.download();
  await tick();
  assert.deepStrictEqual(t.last(), { status: 'error', error: 'net::ERR_CONNECTION_RESET' });
  t.ctx.codeOk = true;
  t.updater.check();
  t.autoUpdater.emit('update-available', { version: '1.0.1' });
  t.updater.download();
  await tick();
  assert.strictEqual(t.last().status, 'downloaded');
});

test('FEAT-044 TC-15: GitHub báo đúng bản code đang chạy thì là mới nhất', () => {
  const t = setup();
  t.autoUpdater.emit('update-available', { version: '1.0.0' });
  assert.deepStrictEqual(t.last(), { status: 'latest' });
});

test('TC-37, TC-38: có job thì không cài; rảnh thì dọn dẹp trước rồi mới chạy bộ cài', () => {
  const t = setup();
  assert.strictEqual(t.updater.install().ok, false, 'chưa tải thì không cài');
  t.autoUpdater.emit('update-downloaded', { version: '1.0.1' });
  t.ctx.busy = true;
  assert.deepStrictEqual(t.updater.install(), { ok: false, error: 'Đang có job, cài khi job xong' });
  assert.deepStrictEqual(t.calls, []);
  assert.strictEqual(t.last().status, 'downloaded');
  t.ctx.busy = false;
  assert.deepStrictEqual(t.updater.install(), { ok: true });
  assert.deepStrictEqual(t.calls, ['beforeInstall', 'quitAndInstall']);
});

test('TC-39: mất mạng khi kiểm tra hoặc khi tải thì báo lý do một dòng, bấm lại chạy được', async () => {
  const t = setup();
  t.ctx.checkError = new Error('net::ERR_INTERNET_DISCONNECTED\nHeaders: {}');
  t.updater.check();
  await tick();
  assert.deepStrictEqual(t.last(), { status: 'error', error: 'net::ERR_INTERNET_DISCONNECTED' });
  t.ctx.checkError = null;
  t.updater.check();
  t.autoUpdater.emit('update-available', { version: '1.0.1' });
  t.ctx.downloadError = new Error('net::ERR_CONNECTION_RESET');
  t.updater.download();
  await tick();
  assert.deepStrictEqual(t.last(), { status: 'error', error: 'net::ERR_CONNECTION_RESET' });
  t.updater.check();
  assert.deepStrictEqual(t.last(), { status: 'checking' });
});

test('TC-40: chạy từ mã nguồn thì không gọi GitHub', () => {
  const t = setup({ packaged: false });
  t.updater.check();
  assert.deepStrictEqual(t.states, [{ status: 'source' }]);
  assert.deepStrictEqual(t.calls, []);
});

test('AC-16..AC-18: thẻ "Phiên bản" hiện đúng câu và nút theo từng trạng thái, nằm trong tab Kết nối', async () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const tab = html.slice(html.indexOf('<section id="tab-connect"'), html.indexOf('<script>'));
  for (const id of ['updateCurrent', 'updateMsg', 'updateBtn']) assert.ok(tab.includes(`id="${id}"`), id);

  const els = { updateCurrent: {}, updateMsg: {}, updateBtn: {} };
  const pressed = [];
  const press = (name, r) => async () => { pressed.push(name); return r; };
  const update = { check: press('check'), download: press('download'), install: press('install', { ok: false, error: 'bận' }) };
  const source = html.slice(html.indexOf('function renderUpdate('), html.indexOf('function append('));
  const renderUpdate = vm.runInNewContext(`${source}; renderUpdate`, { el: (id) => els[id], window: { sbok: { update } } });
  const cases = [
    [{ status: 'checking' }, false, 'Đang kiểm tra bản mới…', ''],
    [{ status: 'latest' }, false, 'Đang dùng bản mới nhất', 'Kiểm tra cập nhật', 'check'],
    [{ status: 'available', version: '1.0.1' }, false, 'Có bản mới 1.0.1', 'Tải bản mới', 'download'],
    [{ status: 'downloading', percent: 42 }, false, 'Đang tải 42%', ''],
    [{ status: 'downloaded', version: '1.0.1' }, false, 'Đã tải bản 1.0.1', 'Cài và khởi động lại', 'install'],
    [{ status: 'downloaded', version: '1.0.1' }, true, 'Đang có job, cài khi job xong', 'Cài và khởi động lại', 'install'],
    [{ status: 'error', error: 'mất mạng' }, false, 'Không cập nhật được: mất mạng', 'Kiểm tra cập nhật', 'check'],
    [{ status: 'source' }, false, 'Chạy từ mã nguồn, cập nhật bằng git pull', ''],
  ];
  for (const [state, busy, text, button, action] of cases) {
    renderUpdate({ current: '1.0.0', ...state }, busy);
    assert.strictEqual(els.updateCurrent.textContent, 'Đang dùng: 1.0.0');
    assert.strictEqual(els.updateMsg.textContent, text);
    assert.strictEqual(els.updateBtn.textContent, button);
    assert.strictEqual(els.updateBtn.hidden, !button);
    if (!action) continue;
    await els.updateBtn.onclick();
    assert.strictEqual(pressed.at(-1), action);
    if (action === 'install') assert.strictEqual(els.updateMsg.textContent, 'bận');
  }
});
