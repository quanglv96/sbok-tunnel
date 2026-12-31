'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createJobServer } = require('../src/jobServer');
const { listBooks } = require('../src/library');
const { createPauser } = require('../src/pause');
const { processJob } = require('../src/pipeline');
const { createRetryQueue, readJob, saveJob } = require('../src/retryQueue');

/** FEAT-050: nút "Tạm dừng" ở tab "Sách & job". */

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const TTS = { speed: 1, pauseMs: 400, voice: 'Thiện Minh', model: '', bitrate: '96k' };
const LATER = '2999-01-01T00:00:00.000Z';
const TEXT = [1, 2].map((n) => `Chương ${n}\n${'Nội dung chương. '.repeat(20)}`).join('\n');

/** Sách 3 chương, chương 1 đã đọc và đã báo web. */
const book = (taskId, extra) => ({
  taskId, bookTitle: `Sách ${taskId.at(-1)}`, author: null, tts: TTS, attempt: 1, nextRetryAt: null,
  chapters: [1, 2, 3].map((index) => ({ index, title: `C${index}`, name: `00${index}`, chars: 10 })),
  done: { 1: { sizeBytes: 3, durationSec: 1 } }, reported: [1], ...extra,
});

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => { setTimeout(r, 5); });
  }
  assert.fail(`chờ quá lâu: ${check}`);
}

/**
 * Hàng đợi, retry và pauser thật, nối như main.js. TTS giả đọc xong `quick` chương đầu mỗi lượt rồi đứng tới khi
 * `tts.finish()` hoặc bị huỷ.
 */
function wire(t, { dir, isReady = () => true, progress = async () => {}, deps = {}, split = null, quick = 0 } = {}) {
  const root = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'sbok-pause-'));
  if (!dir) t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = { jobsDir: path.join(root, 'jobs'), cacheDir: path.join(root, 'cache') };
  const alerts = [];
  const details = [];
  const reads = [];
  const tts = { finish: null };
  const log = () => {};
  const backend = {
    progress: async (taskId, stage, detail) => { details.push(`${stage}|${detail ?? ''}`); return progress(taskId, stage); },
    chapterDone: async () => true, complete: async () => {}, failed: async () => {}, violation: async () => {},
  };
  const synthesizeBatch = (cfg, items, _log, onDone) => new Promise((resolve, reject) => {
    reads.push(items.map((it) => path.basename(it.out)));
    const read = (from, to) => items.slice(from, to).forEach((it, i) => {
      fs.writeFileSync(it.out, 'mp3');
      onDone(from + i, { durationSec: 1 });
    });
    const abort = () => reject(new Error('The operation was aborted'));
    if (cfg.signal.aborted) return abort();
    cfg.signal.addEventListener('abort', abort);
    read(0, quick);
    tts.finish = () => { read(quick, items.length); resolve(); };
  });
  const server = createJobServer(config, {
    isReady, log,
    runJob: async (job) => {
      try {
        await processJob(job, {
          config, backend, log, split: job.resume ? null : split, tts: job.resume ? null : TTS, signal: pauser.signalFor(job.taskId),
          deps: {
            synthesizeBatch, runScan: async () => null,
            extractText: async () => ({ text: TEXT, pages: [TEXT], title: 'Sách mới', author: null }),
            ollamaEnsureRunning: async () => ({ restarted: false }),
            notifyWorker: async (_c, alert) => { alerts.push(alert.title); }, notifyAdmin: async () => { alerts.push('split'); },
            ...deps,
          },
          scheduleRetry: (s) => retry.schedule(s), cancelRetry: (taskId) => retry.cancel(taskId),
        });
      } finally {
        pauser.release(job.taskId);
      }
    },
  });
  const isActive = (taskId) => {
    const { running, waiting } = server.snapshot();
    return [running, ...waiting].some((job) => job && job.taskId === taskId);
  };
  const timers = new Map();
  const retry = createRetryQueue({ jobsDir: config.jobsDir, enqueue: server.enqueue, isActive, log,
    setTimer: (fn, ms) => {
      const timer = setTimeout(fn, Math.min(ms, 2 ** 31 - 1));
      timers.set(timer, ms);
      return timer;
    } });
  t.after(() => [...timers.keys()].forEach(clearTimeout));
  const pauser = createPauser({ config, backend, jobs: server, retry, log });
  const rows = () => Object.fromEntries(listBooks({ ...config, snapshot: server.snapshot(), isPausing: pauser.isPausing })
    .map((b) => [Number(b.taskId.slice(-2)), b]));
  const status = (n) => rows()[n]?.status;
  const job = (n) => readJob(config.jobsDir, id(n));
  const addPdf = (n) => {
    fs.mkdirSync(config.jobsDir, { recursive: true });
    const pdfPath = path.join(config.jobsDir, `${id(n)}.pdf`);
    fs.writeFileSync(pdfPath, '%PDF-1.7');
    server.enqueue({ taskId: id(n), pdfPath, fileName: 'moi.pdf' });
  };
  return { root, config, server, retry, pauser, tts, reads, alerts, details, timers, rows, status, job, addPdf };
}

test('AC-1, AC-2, AC-9: đang đọc thì dừng ngay, giữ chương đã xong; Chạy tiếp đọc lại từ chương dở', async (t) => {
  const s = wire(t, { quick: 1 });
  saveJob(s.config.jobsDir, book(id(1), { lastError: 'lỗi cũ' }));
  s.server.enqueue({ taskId: id(1), resume: true });
  await until(() => s.job(1).done[2]);

  assert.deepStrictEqual(await s.pauser.pause(id(1)), { ok: true });
  assert.strictEqual(s.job(1).paused, true, 'ghi ngay, đóng app giữa chừng vẫn dừng');
  assert.strictEqual(s.status(1), 'PAUSING');
  await until(() => s.status(1) === 'PAUSED');
  const { done, attempt, lastError, nextRetryAt } = s.job(1);
  assert.deepStrictEqual([Object.keys(done), attempt, lastError, nextRetryAt], [['1', '2'], 1, null, null]);
  assert.deepStrictEqual([s.alerts, s.timers.size, s.details.at(-1)], [[], 0, 'RETRYING|Đã tạm dừng, chờ chạy tiếp']);

  assert.deepStrictEqual(s.retry.resumeNow(id(1)), { ok: true });
  await until(() => s.status(1) === 'DONE' || s.reads.length === 2);
  s.tts.finish();
  await until(() => s.status(1) === 'DONE');
  assert.deepStrictEqual(s.reads, [['002.mp3', '003.mp3'], ['003.mp3']]);
});

test('AC-3: đang chờ thử lại hoặc chạy tiếp đang xếp hàng thì dừng ngay, bỏ hẹn giờ và bỏ khỏi hàng đợi', async (t) => {
  let ready = false;
  const s = wire(t, { isReady: () => ready });
  const due = Date.now() + 2000;
  saveJob(s.config.jobsDir, book(id(1), { nextRetryAt: new Date(due).toISOString() }));
  saveJob(s.config.jobsDir, book(id(2)));
  assert.strictEqual(s.retry.load(), 2);
  await until(() => s.status(2) === 'WAITING');
  assert.strictEqual(s.status(1), 'RETRY');

  for (const n of [1, 2]) {
    assert.deepStrictEqual(await s.pauser.pause(id(n)), { ok: true });
    assert.strictEqual(s.status(n), 'PAUSED');
  }
  ready = true;
  await new Promise((r) => { setTimeout(r, due + 100 - Date.now()); }); // qua giờ hẹn của sách 1
  await s.server.drain();
  assert.deepStrictEqual([s.reads, s.alerts, s.status(1), s.status(2)], [[], [], 'PAUSED', 'PAUSED']);
});

test('AC-3: bấm đúng lúc đang báo web "đọc tiếp sau N phút" thì không hẹn giờ nữa', async (t) => {
  let reply;
  const s = wire(t, {
    deps: { synthesizeBatch: async () => { throw new Error('TTS thoát mã 1'); } },
    progress: (_id, stage) => (stage === 'RETRYING' && !reply ? new Promise((r) => { reply = r; }) : Promise.resolve()),
  });
  saveJob(s.config.jobsDir, book(id(1)));
  s.server.enqueue({ taskId: id(1), resume: true });
  await until(() => reply);
  await s.pauser.pause(id(1));
  reply();
  await until(() => s.status(1) === 'PAUSED');
  assert.deepStrictEqual([s.timers.size, s.job(1).lastError, s.alerts], [0, null, []]);
});

test('AC-4: sách mới chưa tới lượt: tới lượt chỉ lấy chữ rồi dừng; Chạy tiếp trước đó thì bỏ lệnh dừng', async (t) => {
  let ready = false;
  const s = wire(t, { isReady: () => ready });
  s.addPdf(1);
  s.addPdf(2);
  for (const n of [1, 2]) assert.deepStrictEqual(await s.pauser.pause(id(n)), { ok: true });
  assert.deepStrictEqual([s.status(1), s.rows()[1].canResume, s.rows()[1].canPause], ['PAUSE_QUEUED', true, false]);
  assert.strictEqual(s.pauser.undo(id(2)), true);
  assert.strictEqual(s.pauser.undo(id(2)), false);
  assert.strictEqual(s.status(2), 'WAITING');

  ready = true;
  void s.server.drain();
  await until(() => s.tts.finish);
  assert.deepStrictEqual([s.status(1), s.status(2), s.job(1).chapters.length], ['PAUSED', 'RUNNING', 2]);
  s.tts.finish();
  await until(() => s.status(2) === 'DONE');
  assert.strictEqual(s.reads.length, 1, 'sách 1 không được đọc');
});

test('AC-4, AC-5: tách chương LLM: chưa tách thì giữ pages.json, đang tách thì tách xong mới dừng', async (t) => {
  let ready = false;
  let answer;
  const s = wire(t, {
    isReady: () => ready, split: { mode: 'llm', model: 'm' },
    deps: { splitWithLlm: () => new Promise((resolve) => {
      answer = () => resolve({ chapters: [{ index: 1, title: 'Chương 1', text: 'Chương 1' }] });
    }) },
  });
  s.addPdf(1);
  s.addPdf(2);
  await s.pauser.pause(id(1));
  ready = true;
  void s.server.drain();
  await until(() => answer);
  assert.deepStrictEqual([s.status(1), s.job(1).phase], ['PAUSED', 'split']);
  assert.ok(fs.existsSync(path.join(s.config.jobsDir, id(1), 'pages.json')));

  await s.pauser.pause(id(2));
  assert.strictEqual(s.status(2), 'PAUSING');
  answer();
  await until(() => s.status(2) === 'PAUSED');
  assert.deepStrictEqual([s.job(2).phase, s.job(2).chapters.length, s.reads, s.alerts], [undefined, 1, [], []]);
});

test('AC-5, AC-9: đang tách chương mà lỗi thì dừng, không hẹn thử lại, không báo admin', async (t) => {
  let fail;
  const s = wire(t, {
    split: { mode: 'llm', model: 'm' },
    deps: { splitWithLlm: () => new Promise((_r, reject) => { fail = () => reject(new Error('ECONNRESET')); }) },
  });
  s.addPdf(1);
  await until(() => fail);
  await s.pauser.pause(id(1));
  fail();
  await until(() => s.status(1) === 'PAUSED');
  assert.deepStrictEqual([s.job(1).splitAttempt, s.job(1).lastError, s.timers.size, s.alerts], [0, null, 0, []]);
});

test('AC-6: mở lại app không tự chạy sách đã tạm dừng', async (t) => {
  const s = wire(t);
  saveJob(s.config.jobsDir, book(id(1), { nextRetryAt: LATER }));
  await s.pauser.pause(id(1));
  const again = wire(t, { dir: s.root });
  assert.strictEqual(again.retry.load(), 0);
  assert.deepStrictEqual([again.status(1), again.rows()[1].lastError], ['PAUSED', null]);
});

test('AC-7: tạm dừng sách đang đọc thì sách kế tiếp chạy bình thường', async (t) => {
  const s = wire(t);
  for (const n of [1, 2]) {
    saveJob(s.config.jobsDir, book(id(n)));
    s.server.enqueue({ taskId: id(n), resume: true });
  }
  await until(() => s.reads.length === 1);
  await s.pauser.pause(id(1));
  await until(() => s.reads.length === 2);
  s.tts.finish();
  await until(() => s.status(2) === 'DONE');
  assert.strictEqual(s.status(1), 'PAUSED');
});

test('AC-8: web mất mạng vẫn tạm dừng; web từ chối thì dừng hẳn', async (t) => {
  let error = new Error('fetch failed');
  const s = wire(t, { progress: async () => { throw error; } });
  for (const n of [1, 2]) saveJob(s.config.jobsDir, book(id(n), { nextRetryAt: LATER }));
  assert.deepStrictEqual(await s.pauser.pause(id(1)), { ok: true });
  assert.strictEqual(s.status(1), 'PAUSED');

  error = Object.assign(new Error('HTTP 404'), { rejected: true, status: 404 });
  assert.strictEqual((await s.pauser.pause(id(2))).ok, false);
  assert.strictEqual(s.status(2), 'STOPPED');
});

test('AC-10: bấm hai lần không lỗi; mọi chương vừa đọc xong hoặc sách đã xong thì vẫn là Xong', async (t) => {
  const s = wire(t, { quick: 2 });
  saveJob(s.config.jobsDir, book(id(1), { nextRetryAt: LATER }));
  for (let i = 0; i < 2; i++) assert.deepStrictEqual(await s.pauser.pause(id(1)), { ok: true });

  saveJob(s.config.jobsDir, book(id(2)));
  s.server.enqueue({ taskId: id(2), resume: true });
  await until(() => s.job(2).done[3]); // đủ chương, tiến trình đọc chưa thoát
  for (let i = 0; i < 2; i++) assert.deepStrictEqual(await s.pauser.pause(id(2)), { ok: true });
  await until(() => s.status(2) === 'DONE');
  assert.strictEqual((await s.pauser.pause(id(2))).ok, false);
  assert.strictEqual(s.status(2), 'DONE');
});

test('AC-11: chỉ Đang chạy, Đang chờ, Chờ thử lại mới tạm dừng được', async (t) => {
  const s = wire(t);
  saveJob(s.config.jobsDir, book(id(1)));
  saveJob(s.config.jobsDir, book(id(2)));
  saveJob(s.config.jobsDir, book(id(3), { nextRetryAt: LATER }));
  saveJob(s.config.jobsDir, book(id(4), { paused: true, lastError: 'TTS thoát mã 1' }));
  for (const n of [1, 2]) s.server.enqueue({ taskId: id(n), resume: true });
  const shown = () => Object.values(s.rows()).map((b) => [b.status, b.canPause]);
  assert.deepStrictEqual(shown(), [['RUNNING', true], ['WAITING', true], ['RETRY', true], ['PAUSED', false]]);
  await until(() => s.reads.length === 1);
  await s.pauser.pause(id(2));
  await s.pauser.pause(id(1));
  assert.deepStrictEqual(shown().slice(0, 2), [['PAUSING', false], ['PAUSED', false]]);
  await until(() => s.status(1) === 'PAUSED');
});
