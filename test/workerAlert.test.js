'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { notifyWorkerError } = require('../src/adminAlert');
const { createMachineAlerts } = require('../src/machineAlert');
const { processJob, uploadChapter } = require('../src/pipeline');
const { readJob, saveJob } = require('../src/retryQueue');
const { createTunnelManager } = require('../src/tunnelManager');

/** FEAT-048 LOGIC-01: báo admin khi worker lỗi. */

const PAUSED = 'Sách tạm dừng do lỗi';
const STOPPED = 'Sách đã dừng vì web từ chối';
const FAILED = 'Xử lý sách thất bại';
const BLOCKED = 'File bị chặn vì không an toàn';
const TEXT = [1, 2].map((n) => `Chương ${n}\n${'Nội dung chương. '.repeat(20)}`).join('\n');
const TTS = { speed: 1, pauseMs: 400, voice: 'Thiện Minh', model: '', bitrate: '96k' };
const rejected = async () => { throw Object.assign(new Error('HTTP 401'), { rejected: true, status: 401 }); };
const offline = async () => { throw new Error('mất mạng'); };

/** Job mới với backend, TTS, LLM giả; `alerts` = tin worker, `splitAlerts` = tin tách chương cũ. */
function setup(t, { api = {}, deps = {}, ...ctx } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbok-alert-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pdfPath = path.join(dir, 'a.pdf');
  fs.writeFileSync(pdfPath, '%PDF-1.7');
  const config = { jobsDir: path.join(dir, 'jobs'), cacheDir: path.join(dir, 'cache') };
  const out = { config, alerts: [], splitAlerts: [], scheduled: 0, failed: [], llmCalls: 0 };
  const backend = {
    progress: async () => {}, chapterDone: async () => true, complete: async () => {}, violation: async () => {},
    failed: async (_id, msg) => { out.failed.push(msg); }, ...api,
  };
  const all = {
    config, backend, log: () => {}, tts: TTS, scheduleRetry: () => { out.scheduled += 1; }, ...ctx,
    deps: {
      runScan: async () => null,
      extractText: async () => ({ text: TEXT, title: 'Sách A', author: null, pages: [TEXT] }),
      synthesizeBatch: async () => { throw new Error('TTS thoát mã 1'); },
      ollamaEnsureRunning: async () => ({ running: true, hasModel: true, restarted: false }),
      splitWithLlm: async () => { out.llmCalls += 1; throw new Error('LLM trả sai'); },
      notifyWorker: async (_c, p) => { out.alerts.push([p.title, p.bookTitle, p.error]); },
      notifyAdmin: async (_c, p) => { out.splitAlerts.push(p.taskId); },
      ...deps,
    },
  };
  out.start = () => processJob({ taskId: 't1', pdfPath, fileName: 'a.pdf' }, all);
  out.resume = () => processJob({ taskId: 't1', resume: true }, { ...all, split: null });
  return out;
}

test('AC-22: hết 3 lượt thử mới có đúng một tin; chạy tiếp rồi lại dừng thì có tin mới', async (t) => {
  const s = setup(t);
  await s.start();
  await s.resume();
  await s.resume();
  assert.deepStrictEqual([s.scheduled, s.alerts], [3, []], 'các lần tự thử lại không báo');
  await s.resume();
  assert.deepStrictEqual(s.alerts, [[PAUSED, 'Sách A', 'TTS thoát mã 1']]);

  saveJob(s.config.jobsDir, { ...readJob(s.config.jobsDir, 't1'), paused: false, attempt: 3 });
  await s.resume();
  assert.strictEqual(s.alerts.length, 2);
});

test('AC-22: lỗi bất ngờ và không lưu được trạng thái tạm dừng thì vẫn đúng một tin', async (t) => {
  const s = setup(t, {
    deps: {
      synthesizeBatch: async (cfg, items, _log, onDone) => {
        items.forEach((it, i) => { fs.writeFileSync(it.out, 'mp3'); onDone(i, { durationSec: 1 }); });
      },
    },
    api: {
      complete: async () => {
        fs.mkdirSync(path.join(s.config.jobsDir, 't1', 'job.json.tmp')); // chặn saveJob
        throw new Error('mất mạng');
      },
    },
  });
  await s.start();
  assert.deepStrictEqual(s.alerts, [[PAUSED, 'Sách A', 'mất mạng']]);
});

test('AC-23: web từ chối ở bước đầu, lúc đang đọc và lúc tạm dừng đều đúng một tin "Sách đã dừng"', async (t) => {
  const first = setup(t, { api: { progress: rejected } });
  await first.start();
  assert.deepStrictEqual(first.alerts, [[STOPPED, 'a.pdf', 'HTTP 401']]);

  const reading = setup(t, { api: { progress: async (_id, stage) => { if (stage === 'TTS_PROCESSING') await rejected(); } } });
  await reading.start();
  assert.deepStrictEqual(reading.alerts, [[STOPPED, 'Sách A', 'HTTP 401']]);

  const pausing = setup(t, { api: { progress: async (_id, _stage, msg) => { if (/Tạm dừng/.test(msg)) await rejected(); } } });
  for (const run of [pausing.start, pausing.resume, pausing.resume, pausing.resume]) await run();
  assert.deepStrictEqual(pausing.alerts, [[STOPPED, 'Sách A', 'HTTP 401']]);
});

test('AC-23: web từ chối lúc đẩy chương chỉ báo khi sách đang chờ thử lại hoặc tạm dừng', async (t) => {
  const { config } = setup(t);
  const upload = async (state) => {
    const alerts = [];
    if (state) saveJob(config.jobsDir, { taskId: 't2', bookTitle: 'Sách B', chapters: [], ...state });
    await uploadChapter('t2', 1, { config, backend: { chapterUploadFailed: rejected }, uploader: {}, log: () => {},
      deps: { notifyWorker: async (_c, p) => { alerts.push([p.title, p.bookTitle]); } } });
    return alerts;
  };
  assert.deepStrictEqual(await upload({ paused: true }), [[STOPPED, 'Sách B']]);
  assert.deepStrictEqual(await upload({ nextRetryAt: '2999-01-01T00:00:00.000Z' }), [[STOPPED, 'Sách B']]);
  assert.deepStrictEqual(await upload({ nextRetryAt: null }), [], 'sách đang chạy: runTts tự báo');
  assert.deepStrictEqual(await upload(null), [], 'sách đã xong');
});

test('AC-24: PDF hỏng, cấu hình đọc sai, mất chữ đã trích đều đúng một tin "Xử lý sách thất bại"', async (t) => {
  const broken = setup(t, { deps: { extractText: async () => { throw new Error('PDF hỏng'); } } });
  await broken.start();
  assert.deepStrictEqual(broken.alerts, [[FAILED, 'a.pdf', 'PDF hỏng']]);

  const badTts = setup(t, { tts: { ...TTS, speed: 1.21 } });
  await badTts.start();
  assert.strictEqual(badTts.alerts.length, 1);
  assert.deepStrictEqual(badTts.alerts[0].slice(0, 2), [FAILED, 'Sách A']);
  assert.match(badTts.alerts[0][2], /Cấu hình đọc không hợp lệ: ./);

  const noPages = setup(t);
  saveJob(noPages.config.jobsDir, { taskId: 't1', bookTitle: 'Sách A', phase: 'split', model: 'm', splitAttempt: 1, chapters: [] });
  await noPages.resume();
  assert.strictEqual(noPages.alerts.length, 1);
  assert.deepStrictEqual(noPages.alerts[0].slice(0, 2), [FAILED, 'Sách A']);
  assert.match(noPages.alerts[0][2], /pages\.json/);
});

test('AC-25: file bị chặn có đúng một tin kèm tên file và lý do, kể cả khi web tắt hoặc từ chối', async (t) => {
  for (const violation of [async () => {}, offline, rejected]) {
    const s = setup(t, { deps: { runScan: async () => '/JavaScript' }, api: { violation } });
    await s.start();
    assert.deepStrictEqual(s.alerts, [[BLOCKED, 'a.pdf', '/JavaScript']]);
  }
});

test('AC-26: PDF scan nhiều trang rỗng ở cả hai chế độ: báo web ngay, không gọi LLM, không thử lại, không báo admin', async (t) => {
  for (const mode of ['llm', 'heuristic']) {
    const s = setup(t, { split: { mode, model: 'm' },
      deps: { extractText: async () => ({ text: '\n \n', title: null, author: null, pages: ['', ' ', ''] }) } });
    await s.start();
    assert.match(s.failed.join(), /^Không trích được chữ/, mode);
    assert.deepStrictEqual([s.llmCalls, s.scheduled, s.alerts, s.splitAlerts], [0, 0, [], []], mode);
  }
});

test('AC-26, AC-27: có chữ thì vẫn dùng LLM; LLM lỗi hết lượt chỉ có một tin tách chương', async (t) => {
  const s = setup(t, { split: { mode: 'llm', model: 'm' } });
  for (const run of [s.start, s.resume, s.resume, s.resume]) await run();
  assert.deepStrictEqual([s.llmCalls, s.splitAlerts, s.alerts], [4, ['t1'], []]);
  assert.strictEqual(readJob(s.config.jobsDir, 't1').paused, true);
});

test('AC-28: môi trường lỗi báo một lần cho cùng danh sách mục; lỗi mục khác hoặc đạt rồi hỏng lại thì báo tiếp', () => {
  const sent = [];
  const { setup: check } = createMachineAlerts({ notify: (p) => sent.push(p.error) });
  const disk = (detail) => ({ name: 'Đĩa trống', ok: false, detail });
  const llm = { name: 'LLM tách chương', ok: false, detail: 'thiếu model' };
  const ok = { name: 'Python', ok: true, detail: '3.12' };

  check({ ready: true, checks: [ok, llm] });
  assert.deepStrictEqual(sent, [], 'thiếu LLM thì app vẫn nhận sách');
  check({ ready: false, checks: [ok, disk('1.0 GB'), llm] });
  check({ ready: false, checks: [ok, disk('0.9 GB'), llm] });
  assert.deepStrictEqual(sent, ['Đĩa trống: 1.0 GB']);
  check({ ready: false, checks: [disk('0.9 GB'), { name: 'ffmpeg', ok: false, detail: 'ENOENT' }] });
  assert.strictEqual(sent.at(-1), 'Đĩa trống: 0.9 GB\nffmpeg: ENOENT');
  check({ ready: true, checks: [ok] });
  check({ ready: false, checks: [disk('0.8 GB')] });
  assert.strictEqual(sent.length, 3);
  check({ ready: false, error: 'EPERM' });
  check({ ready: false, error: 'EPERM khác' });
  assert.deepStrictEqual(sent.slice(3), ['Lỗi bất ngờ: EPERM']);
});

test('AC-29: tunnel mất liên tục đủ 5 phút mới báo, thử nối lại không tính lại giờ, nối được thì tính từ đầu', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const alerts = createMachineAlerts({ notify: (p) => sent.push(p.error) });
  const minutes = (n) => t.mock.timers.tick(n * 60_000);

  alerts.tunnel('CONNECTING');
  minutes(4);
  alerts.tunnel('RECONNECTING', 'cloudflared thoát (mã 1)');
  alerts.tunnel('CONNECTING');
  t.mock.timers.tick(59_000);
  assert.deepStrictEqual(sent, [], '4:59 chưa báo');
  t.mock.timers.tick(1000);
  assert.deepStrictEqual(sent, ['cloudflared thoát (mã 1)']);
  alerts.tunnel('RECONNECTING', 'lại rớt');
  minutes(30);
  assert.strictEqual(sent.length, 1, 'vẫn mất thì không báo thêm');

  alerts.tunnel('CONNECTED');
  alerts.tunnel('RECONNECTING', 'health check lỗi');
  minutes(4);
  alerts.tunnel('CONNECTED');
  minutes(10);
  assert.strictEqual(sent.length, 1, 'nối lại trước 5 phút');
  alerts.tunnel('CONNECTING');
  minutes(5);
  assert.deepStrictEqual(sent.slice(1), ['Chưa nối được từ lúc mở app'], 'không dùng lại lý do cũ');

  alerts.tunnel('CONNECTED');
  alerts.tunnel('RECONNECTING', 'x');
  alerts.stop();
  minutes(10);
  assert.strictEqual(sent.length, 2, 'thoát app thì không báo');
});

test('AC-29: trạng thái RECONNECTING kèm lý do rớt đã che token', async () => {
  const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: () => {} });
  const states = [];
  const manager = createTunnelManager({ cloudflaredPath: 'cloudflared', metricsPort: 1, tunnelToken: 'abc123' }, {
    spawnImpl: () => child, pickPort: async (p) => p, log: () => {}, onState: (...a) => states.push(a),
  });
  manager.start();
  await new Promise((r) => { setImmediate(r); });
  child.stderr.emit('data', 'ERR token abc123 sai');
  child.emit('close', 1);
  manager.stop();
  assert.deepStrictEqual(states, [['CONNECTING'], ['RECONNECTING', 'cloudflared thoát (mã 1): ERR token *** sai']]);
});

test('AC-22, AC-30: gửi đúng URL qua Kong và gọi thẳng, cắt độ dài theo admin-service', async () => {
  const calls = [];
  const fetchFn = async (url, init) => { calls.push([url, init]); return { ok: true, status: 202 }; };
  const alert = { title: PAUSED, taskId: 't1', bookTitle: 'S'.repeat(600), error: 'e'.repeat(3000) };
  for (const adminAlertUrl of ['https://api.example.com/api/admin', 'http://localhost:8085']) {
    assert.strictEqual(await notifyWorkerError({ adminAlertUrl, adminApiKey: 'khoa-bi-mat' }, alert, { log: () => {}, fetchFn }), true);
  }
  assert.deepStrictEqual(calls.map(([url]) => url),
    ['https://api.example.com/api/admin/alerts/worker', 'http://localhost:8085/api/alerts/worker']);
  const body = JSON.parse(calls[0][1].body);
  assert.deepStrictEqual([calls[0][1].headers['X-API-Key'], body.title, body.taskId, body.bookTitle.length, body.error.length, body.host],
    ['khoa-bi-mat', PAUSED, 't1', 500, 2000, os.hostname()]);
  assert.ok(Date.parse(body.occurredAt));
});

test('AC-30: chưa cấu hình, sai khoá, admin tắt → chỉ log, không ném, không lộ khoá; sách vẫn tạm dừng', async (t) => {
  const logs = [];
  const log = (l) => logs.push(l);
  const config = { adminAlertUrl: 'http://localhost:8085', adminApiKey: 'khoa-bi-mat' };
  const refused = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  assert.strictEqual(await notifyWorkerError({}, { title: 'T' }, { log }), false);
  assert.strictEqual(await notifyWorkerError(config, { title: 'T' }, { log, fetchFn: async () => ({ ok: false, status: 401 }) }), false);
  assert.strictEqual(await notifyWorkerError(config, { title: 'T', taskId: 't1' }, { log, fetchFn: refused }), false);
  assert.match(logs[0], /^SBOK Worker: chưa cấu hình/);
  assert.strictEqual(logs[1], 'SBOK Worker: báo admin lỗi HTTP 401');
  assert.strictEqual(logs[2], 'Task t1: báo admin lỗi (fetch failed ECONNREFUSED)');
  assert.ok(!logs.join().includes('khoa-bi-mat'));

  const s = setup(t, { deps: { notifyWorker: undefined } }); // hàm gửi thật, chưa cấu hình admin
  for (const run of [s.start, s.resume, s.resume, s.resume]) await run();
  assert.strictEqual(readJob(s.config.jobsDir, 't1').paused, true);
});
