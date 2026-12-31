'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { createJobServer } = require('../src/jobServer');
const { listBooks } = require('../src/library');
const { processJob } = require('../src/pipeline');
const { createRetryQueue, readJob, saveJob } = require('../src/retryQueue');

/** FEAT-048: tab "Sách & job" và nút "Chạy tiếp". */

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const tick = () => new Promise((r) => { setTimeout(r, 30); });
const TTS = { speed: 1, pauseMs: 400, voice: 'Thiện Minh', model: '', bitrate: '96k' };

/** Sách 2 chương, chương 1 đã đọc và đã báo web. */
const halfDone = (taskId, extra) => ({
  taskId, bookTitle: 'Sách A', author: null, tts: TTS, attempt: 3, nextRetryAt: null,
  chapters: [1, 2].map((index) => ({ index, title: `C${index}`, name: `00${index}`, chars: 10 })),
  done: { 1: { sizeBytes: 3, durationSec: 1 } }, reported: [1], ...extra,
});

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbok-books-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { jobsDir: path.join(dir, 'jobs'), cacheDir: path.join(dir, 'cache') };
}

/** Hàng đợi thật + retry thật, nối như main.js; TTS giả. */
function wire(config, { isReady = () => true, tts } = {}) {
  const calls = [];
  const backend = { progress: async () => {}, chapterDone: async () => true, complete: async () => {} };
  const synthesizeBatch = tts || (async (cfg, items, _log, onDone) => {
    calls.push({ voice: cfg.tts.voice, files: items.map((it) => path.basename(it.out)) });
    await tick();
    items.forEach((it, i) => { fs.writeFileSync(it.out, 'mp3'); onDone(i, { durationSec: 1 }); });
  });
  const log = () => {};
  const server = createJobServer(config, {
    isReady, log,
    runJob: (job) => processJob(job, { config, backend, log, deps: { synthesizeBatch }, scheduleRetry: (s) => retry.schedule(s) }),
  });
  const retry = createRetryQueue({
    jobsDir: config.jobsDir, enqueue: server.enqueue, log,
    isActive: (taskId) => {
      const { running, waiting } = server.snapshot();
      return [running, ...waiting].some((job) => job && job.taskId === taskId);
    },
  });
  const status = () => listBooks({ ...config, snapshot: server.snapshot() }).map((b) => b.status);
  return { server, retry, calls, status };
}

test('AC-6, AC-7: Chạy tiếp vào hàng đợi ngay, chỉ đọc chương thiếu với giọng cũ; bấm lần hai bị từ chối', async (t) => {
  const config = setup(t);
  saveJob(config.jobsDir, halfDone(id(1), { nextRetryAt: '2999-01-01T00:00:00.000Z' }));
  const { retry, calls, status } = wire(config);
  assert.strictEqual(retry.load(), 1);
  assert.deepStrictEqual(status(), ['RETRY']);

  assert.deepStrictEqual(retry.resumeNow(id(1)), { ok: true });
  assert.strictEqual(readJob(config.jobsDir, id(1)).attempt, 0, 'có lại đủ 3 lần tự thử');
  assert.deepStrictEqual(status(), ['RUNNING']);
  assert.deepStrictEqual(retry.resumeNow(id(1)), { ok: false, error: 'Sách này đang chạy hoặc đang chờ' });
  await tick();
  await tick();
  assert.deepStrictEqual(calls, [{ voice: 'Thiện Minh', files: ['002.mp3'] }]);
  assert.deepStrictEqual(status(), ['DONE']);
  assert.strictEqual(retry.resumeNow(id(1)).ok, false, 'sách đã xong không chạy lại');
});

test('AC-6: Chạy tiếp job tách chương trả lại đủ lượt và bỏ hẹn giờ cũ', (t) => {
  const { jobsDir } = setup(t);
  saveJob(jobsDir, { taskId: id(1), phase: 'split', chapters: [], attempt: 0, splitAttempt: 3, paused: true, nextRetryAt: null });
  const jobs = [];
  const timers = [];
  const retry = createRetryQueue({ jobsDir, enqueue: (j) => jobs.push(j), isActive: () => false, log: () => {},
    setTimer: (fn, ms) => { timers.push(ms); return setTimeout(fn, 5); } });
  retry.schedule({ taskId: id(1), nextRetryAt: new Date(0).toISOString() });
  retry.resumeNow(id(1));
  const state = readJob(jobsDir, id(1));
  assert.deepStrictEqual([state.splitAttempt, state.paused], [0, false]);
  return tick().then(() => assert.deepStrictEqual(jobs, [{ taskId: id(1), resume: true }]));
});

test('AC-8: mở lại app không tự chạy sách tạm dừng; đã bấm Chạy tiếp mà chưa kịp chạy thì tự chạy', async (t) => {
  const config = setup(t);
  saveJob(config.jobsDir, halfDone(id(1), { paused: true }));
  const first = wire(config, { isReady: () => false });
  assert.strictEqual(first.retry.load(), 0);
  await tick();
  assert.deepStrictEqual(first.status(), ['PAUSED']);
  first.retry.resumeNow(id(1)); // môi trường chưa đạt, tắt app khi còn đang chờ

  const second = wire(config);
  assert.strictEqual(second.retry.load(), 1);
  await tick();
  await tick();
  await tick();
  assert.deepStrictEqual(second.status(), ['DONE']);
});

test('AC-9: Chạy tiếp khi môi trường chưa sẵn sàng thì đang chờ, đạt rồi mới chạy', async (t) => {
  const config = setup(t);
  saveJob(config.jobsDir, halfDone(id(1), { paused: true }));
  let ready = false;
  const { server, retry, calls, status } = wire(config, { isReady: () => ready });
  assert.deepStrictEqual(retry.resumeNow(id(1)), { ok: true });
  await tick();
  assert.deepStrictEqual([status(), calls.length], [['WAITING'], 0]);
  assert.strictEqual(retry.resumeNow(id(1)).ok, false);
  ready = true;
  await server.drain();
  assert.deepStrictEqual([status(), calls.length], [['DONE'], 1]);
});

test('AC-4, AC-6: Chạy tiếp mà lỗi lại thì tự thử lại từ lần 1', async (t) => {
  const config = setup(t);
  saveJob(config.jobsDir, halfDone(id(1), { paused: true }));
  const { retry, status } = wire(config, { tts: async () => { throw new Error('TTS thoát mã 1'); } });
  t.after(() => retry.cancel(id(1)));
  retry.resumeNow(id(1));
  await tick();
  const state = readJob(config.jobsDir, id(1));
  assert.deepStrictEqual([status(), state.attempt, state.lastError], [['RETRY'], 1, 'TTS thoát mã 1']);
});

test('AC-10, AC-11, AC-12, AC-13: mỗi sách đúng một trạng thái, chưa xong lên trước, file hỏng không làm mất dòng khác', (t) => {
  const { jobsDir, cacheDir } = setup(t);
  const none = { running: null, waiting: [] };
  assert.deepStrictEqual(listBooks({ jobsDir, cacheDir, snapshot: none }), [], 'chưa có thư mục jobs');

  const files = (root, n, names) => {
    fs.mkdirSync(path.join(root, id(n)), { recursive: true });
    for (const [name, text] of Object.entries(names)) fs.writeFileSync(path.join(root, id(n), name), text);
  };
  const book = (status) => JSON.stringify({ title: 'Sách B', done: 2, total: 2, status, lastError: null });
  files(jobsDir, 1, { 'book.json': book('DONE') });
  files(jobsDir, 2, { '001.txt': 'a', '002.txt': 'b' }); // sách cũ đủ MP3
  files(cacheDir, 2, { '001.mp3': 'a', '002.mp3': 'b' });
  files(jobsDir, 3, { '001.txt': 'a', '002.txt': 'b' }); // sách cũ thiếu MP3
  files(cacheDir, 3, { '001.mp3': 'a' });
  files(jobsDir, 4, { 'job.json': '{hỏng', '001.txt': 'a' });
  files(cacheDir, 4, { '001.mp3': 'a' });
  files(jobsDir, 5, { 'book.json': book('STOPPED') });
  files(jobsDir, 10, { 'book.json': book('STOPPED'), '001 - Mở đầu.txt': 'a' });
  saveJob(jobsDir, halfDone(id(6), { paused: true, lastError: 'TTS thoát mã 1' }));
  saveJob(jobsDir, halfDone(id(7), { nextRetryAt: '2026-12-30T01:00:00.000Z' }));
  saveJob(jobsDir, halfDone(id(8)));
  fs.writeFileSync(path.join(jobsDir, `${id(9)}.pdf`), 'x');
  const snapshot = { running: { taskId: id(8), resume: true }, waiting: [{ taskId: id(9), fileName: 'moi.pdf' }] };

  const rows = listBooks({ jobsDir, cacheDir, snapshot })
    .map((b) => [b.taskId, b.title, b.status, `${b.done}/${b.total}`, b.canResume]);
  assert.deepStrictEqual(rows, [
    [id(8), 'Sách A', 'RUNNING', '1/2', false],
    [id(9), 'moi.pdf', 'WAITING', '0/0', false],
    [id(7), 'Sách A', 'RETRY', '1/2', true],
    [id(6), 'Sách A', 'PAUSED', '1/2', true],
    [id(3), null, 'STOPPED', '1/2', true],
    [id(4), null, 'STOPPED', '1/1', true],
    [id(5), 'Sách B', 'STOPPED', '2/2', false], // không còn file chữ
    [id(10), 'Sách B', 'STOPPED', '2/2', true],
    [id(1), 'Sách B', 'DONE', '2/2', false],
    [id(2), null, 'DONE', '2/2', false],
  ]);
});

const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');

/** Chạy riêng đoạn script "Sách & job" với DOM và setInterval giả. */
function page(api) {
  const node = () => ({ children: [], hidden: false, appendChild(c) { this.children.push(c); },
    replaceChildren(...c) { this.children = c; } });
  const nodes = {};
  const el = (name) => { nodes[name] ||= node(); return nodes[name]; };
  const intervals = [];
  const start = html.indexOf('// ---- Sách & job (FEAT-048) ----');
  const context = vm.createContext({ el, document: { createElement: node }, window: { sbok: { books: api } },
    setInterval: (fn, ms) => intervals.push([fn, ms]) });
  vm.runInContext(html.slice(start, html.indexOf('// ---- Cấu hình đọc (#208) ----')), context);
  const rows = () => el('books').children.map((tr) => tr.children.slice(0, 4).map((td) => td.textContent));
  const button = (i) => el('books').children[i].children[4].children[0];
  return { el, intervals, rows, button };
}

const row = (extra) => ({ taskId: id(1), title: 'Sách A', status: 'PAUSED', nextRetryAt: null, done: 1, total: 2,
  lastError: 'TTS thoát mã 1', canResume: true, ...extra });

test('AC-10, AC-11, AC-13: bảng hiện đúng chữ từng trạng thái, tự tải lại mỗi 5 giây chỉ khi tab đang mở', async () => {
  let books = [];
  let loads = 0;
  const p = page({ list: async () => { loads += 1; return books; } });
  const [[load, ms]] = p.intervals;
  assert.strictEqual(ms, 5000);
  p.el('tab-books').hidden = true;
  await load();
  assert.strictEqual(loads, 0);

  p.el('tab-books').hidden = false;
  await load();
  assert.deepStrictEqual([p.el('booksEmpty').hidden, p.el('booksTable').hidden], [false, true]);

  books = [row({ status: 'RUNNING', canResume: false }), row({ status: 'WAITING', canResume: false, total: 0 }),
    row({ status: 'RETRY', nextRetryAt: '2026-12-30T01:05:00.000Z' }), row(),
    row({ status: 'STOPPED', title: null, lastError: null, canResume: false }), row({ status: 'DONE', canResume: false })];
  await load();
  assert.deepStrictEqual([p.el('booksEmpty').hidden, p.el('booksTable').hidden], [true, false]);
  const rows = p.rows();
  assert.match(rows[2][1], /^Chờ thử lại lúc \d{2}:\d{2}$/);
  assert.deepStrictEqual(rows.map((r) => r[1].replace(/ \d.*/, '')),
    ['Đang chạy', 'Đang chờ', 'Chờ thử lại lúc', 'Tạm dừng do lỗi', 'Đã dừng', 'Xong']);
  assert.deepStrictEqual(rows[1], ['Sách A', 'Đang chờ', '-', 'TTS thoát mã 1']);
  assert.deepStrictEqual(rows[4], [id(1), 'Đã dừng', '1/2', '']);
  assert.deepStrictEqual(rows.map((_r, i) => Boolean(p.button(i))), [false, false, true, true, false, false]);
});

test('AC-6, AC-7: bấm Chạy tiếp khoá nút khi đang gửi, hiện kết quả hoặc câu lỗi rồi tải lại bảng', async () => {
  const replies = [{ ok: true }, { ok: false, error: 'Sách này đang chạy hoặc đang chờ' }];
  const sent = [];
  let loads = 0;
  const p = page({ list: async () => { loads += 1; return [row()]; }, resume: async (taskId) => { sent.push(taskId); return replies.shift(); } });
  await p.intervals[0][0]();
  for (const text of ['Đã đưa vào hàng đợi', 'Sách này đang chạy hoặc đang chờ']) {
    const button = p.button(0);
    const click = button.onclick();
    assert.strictEqual(button.disabled, true);
    await click;
    assert.strictEqual(p.el('booksMsg').textContent, text);
  }
  assert.deepStrictEqual([sent, loads], [[id(1), id(1)], 3]);
});

test('FEAT-050 AC-11: nút và nhãn theo trạng thái; tự dừng ghi "Đã tạm dừng", lỗi vẫn ghi "Tạm dừng do lỗi"', async () => {
  const books = [
    row({ status: 'RUNNING', canResume: false, canPause: true }), row({ status: 'PAUSING', canResume: false }),
    row({ status: 'WAITING', canResume: false, canPause: true }), row({ status: 'PAUSE_QUEUED' }),
    row({ status: 'RETRY', canPause: true }), row({ lastError: null }), row(),
  ];
  const p = page({ list: async () => books });
  await p.intervals[0][0]();
  const shown = p.el('books').children.map((tr) => [tr.children[1].textContent, tr.children[4].children.map((b) => b.textContent)]);
  assert.deepStrictEqual(shown, [
    ['Đang chạy', ['Tạm dừng']], ['Đang tạm dừng…', []], ['Đang chờ', ['Tạm dừng']],
    ['Sẽ tạm dừng khi tới lượt', ['Chạy tiếp']], ['Chờ thử lại lúc ', ['Chạy tiếp', 'Tạm dừng']],
    ['Đã tạm dừng', ['Chạy tiếp']], ['Tạm dừng do lỗi', ['Chạy tiếp']],
  ]);
});

test('FEAT-050 AC-1, AC-10: bấm Tạm dừng khoá nút khi gửi, hiện kết quả hoặc câu lỗi rồi tải lại bảng', async () => {
  const replies = [{ ok: true }, { ok: false, error: 'Sách này không còn chạy' }];
  const sent = [];
  let loads = 0;
  const p = page({ list: async () => { loads += 1; return [row({ status: 'RUNNING', canResume: false, canPause: true })]; },
    pause: async (taskId) => { sent.push(taskId); return replies.shift(); } });
  await p.intervals[0][0]();
  for (const text of ['Đã nhận lệnh tạm dừng', 'Sách này không còn chạy']) {
    const button = p.button(0);
    const click = button.onclick();
    assert.strictEqual(button.disabled, true);
    await click;
    assert.strictEqual(p.el('booksMsg').textContent, text);
  }
  assert.deepStrictEqual([sent, loads], [[id(1), id(1)], 3]);
});

test('AC-10: tab "Sách & job" đứng sau "Hoạt động"; bảng nằm trong tab; kênh IPC có ở main.js và preload.js', () => {
  assert.deepStrictEqual([...html.matchAll(/data-tab="([^"]+)"/g)].map((m) => m[1]),
    ['tab-activity', 'tab-books', 'tab-config', 'tab-connect']);
  const section = html.slice(html.indexOf('<section id="tab-books"'), html.indexOf('<section id="tab-config"'));
  assert.ok(section.includes('id="books"') && section.includes('Chưa có sách nào'));
  for (const file of ['main.js', 'preload.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    for (const channel of ['books:list', 'books:resume', 'books:pause']) assert.ok(source.includes(`'${channel}'`), `${file} ${channel}`);
  }
});
