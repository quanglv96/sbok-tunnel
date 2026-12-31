'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { Writable } = require('stream');
const { createJobServer } = require('../src/jobServer');
const { listBooks } = require('../src/library');
const { createPauser } = require('../src/pause');
const { restorePending, savePending } = require('../src/pendingJobs');
const { processJob } = require('../src/pipeline');
const { createRetryQueue, readJob, saveJob } = require('../src/retryQueue');

/** BUG-012: sách chờ không mất khi tắt/mở lại app. */

const id = (n) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const num = (taskId) => Number(taskId.slice(-2));
const TEXT = [1, 2].map((n) => `Chương ${n}\n${'Nội dung chương. '.repeat(20)}`).join('\n');
const HEADERS = { 'X-Worker-Token': 'gia' };
const never = () => new Promise(() => {});
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function until(check) {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await sleep(5);
  }
  assert.fail(`chờ quá lâu: ${check}`);
}

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sbok-pending-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** Một lần mở app trên thư mục `root`, nối như main.js. `flags.ready` / `flags.accepting` đổi được giữa chừng. */
async function openApp(t, root, { ready = true, accepting = true, deps = {}, progress = async () => {}, titles = async () => [] } = {}) {
  const config = { jobsDir: path.join(root, 'jobs'), cacheDir: path.join(root, 'cache'), workerToken: 'gia',
    port: 40000 + Math.floor(Math.random() * 20000) };
  const flags = { ready, accepting };
  const read = []; // số thứ tự sách theo lượt đọc
  const done = [];
  const log = () => {};
  const backend = {
    progress: (taskId, stage) => progress(stage), chapterDone: async () => true, failed: async () => {}, violation: async () => {},
    complete: async (taskId) => { done.push(num(taskId)); },
  };
  const synthesizeBatch = async (cfg, items, _log, onDone) => {
    if (cfg.signal.aborted) throw new Error('The operation was aborted');
    read.push(num(path.basename(path.dirname(items[0].out))));
    items.forEach((it, i) => {
      fs.writeFileSync(it.out, 'mp3');
      onDone(i, { durationSec: 1 });
    });
  };
  const server = createJobServer(config, {
    isReady: () => flags.ready, canAccept: () => flags.accepting, log,
    runJob: async (job) => {
      try {
        await processJob(job, {
          config, backend, log, tts: null, signal: pauser.signalFor(job.taskId),
          deps: {
            synthesizeBatch, runScan: async () => null, notifyWorker: async () => {},
            extractText: async () => ({ text: TEXT, pages: [TEXT], title: null, author: null }), ...deps,
          },
          scheduleRetry: (s) => retry.schedule(s), cancelRetry: (taskId) => retry.cancel(taskId),
        });
      } finally {
        pauser.release(job.taskId);
      }
    },
  });
  const retry = createRetryQueue({ jobsDir: config.jobsDir, enqueue: server.enqueue, isActive: () => false, log });
  const pauser = createPauser({ config, backend, jobs: server, retry, log });
  await server.listen();
  t.after(() => server.close());
  retry.load();
  await restorePending({ jobsDir: config.jobsDir, enqueue: server.enqueue, pause: pauser.pause, titles, log });

  const base = `http://127.0.0.1:${config.port}`;
  return {
    config, flags, read, done, server, pauser, base,
    send: async (n) => {
      const res = await fetch(`${base}/jobs?taskId=${id(n)}&fileName=sach${n}.pdf`, { method: 'POST', headers: HEADERS, body: '%PDF-1.7' });
      return res.status;
    },
    health: async () => (await fetch(`${base}/health`, { headers: HEADERS })).status,
    waiting: () => server.snapshot().waiting.map((job) => [num(job.taskId), job.fileName]),
    status: (n) => listBooks({ ...config, snapshot: server.snapshot(), isPausing: pauser.isPausing })
      .find((b) => b.taskId === id(n))?.status,
    start: () => { flags.ready = true; return server.drain(); },
  };
}

/** File PDF, file chờ, file gửi dở còn trên máy (không tính thư mục sách). */
const leftovers = (app) => fs.readdirSync(app.config.jobsDir).filter((name) => name.includes('.pdf'));

test('AC-1, AC-3: đang đọc A, chờ B rồi C; mở lại app thì đọc tiếp A, B, C; mở lần nữa không chạy lại', async (t) => {
  const root = tempRoot(t);
  const [A, B, C] = [5, 9, 2]; // thứ tự nhận khác thứ tự tên file
  const first = await openApp(t, root, { deps: { synthesizeBatch: never } });
  assert.strictEqual(await first.send(A), 202);
  await until(() => readJob(first.config.jobsDir, id(A)));
  assert.strictEqual(await first.send(B), 202);
  await sleep(20);
  assert.strictEqual(await first.send(C), 202);
  first.server.close();

  const second = await openApp(t, root, { ready: false, accepting: false });
  assert.deepStrictEqual(second.waiting().slice(1), [[B, 'sach9.pdf'], [C, 'sach2.pdf']]);
  await second.start();
  assert.deepStrictEqual([second.read, second.done, leftovers(second)], [[A, B, C], [A, B, C], []]);

  const third = await openApp(t, root);
  assert.deepStrictEqual([third.waiting(), third.read], [[], []]);
});

for (const stage of ['runScan', 'extractText']) {
  test(`AC-2: app tắt khi đang ở bước ${stage} → mở lại làm lại sách từ đầu`, async (t) => {
    const root = tempRoot(t);
    let entered = false;
    const first = await openApp(t, root, { deps: { [stage]: () => { entered = true; return never(); } } });
    await first.send(1);
    await until(() => entered);
    first.server.close();

    const second = await openApp(t, root);
    await until(() => second.done.length);
    assert.deepStrictEqual([second.done, leftovers(second)], [[1], []]);
  });
}

test('AC-3: sách lỗi hoặc bị chặn thì không còn file chờ; đã có job.json thì chỉ đọc tiếp một lần', async (t) => {
  for (const deps of [{ runScan: async () => 'JAVASCRIPT' }, { extractText: async () => { throw new Error('PDF hỏng'); } }]) {
    const app = await openApp(t, tempRoot(t), { deps });
    await app.send(1);
    await until(() => !app.server.isBusy() && !leftovers(app).length);
    assert.deepStrictEqual(app.read, []);
  }

  const root = tempRoot(t);
  const jobsDir = path.join(root, 'jobs');
  saveJob(jobsDir, {
    taskId: id(1), bookTitle: 'Sách', author: null, tts: null, attempt: 0, nextRetryAt: null, done: {}, reported: [],
    chapters: [{ index: 1, title: 'Một', name: '001', chars: 10 }],
  });
  fs.writeFileSync(path.join(jobsDir, `${id(1)}.pdf`), '%PDF-1.7');
  savePending(jobsDir, { taskId: id(1), fileName: 'a.pdf' });
  const app = await openApp(t, root);
  await until(() => app.done.length && !app.server.isBusy());
  assert.deepStrictEqual([app.read, leftovers(app)], [[1], []]);
});

test('AC-4: sách chờ đã "Tạm dừng" thì mở lại vẫn dừng; đã bấm "Chạy tiếp" thì chạy', async (t) => {
  const root = tempRoot(t);
  const first = await openApp(t, root, { ready: false });
  await first.send(1);
  await first.send(2);
  await until(() => first.waiting().length === 2);
  for (const n of [1, 2]) assert.deepStrictEqual(await first.pauser.pause(id(n)), { ok: true });
  assert.strictEqual(first.pauser.undo(id(2)), true);
  assert.strictEqual(first.pauser.undo(id(2)), false);
  first.server.close();

  const second = await openApp(t, root, { ready: false });
  assert.deepStrictEqual([second.status(1), second.status(2)], ['PAUSE_QUEUED', 'WAITING']);
  await second.start();
  assert.deepStrictEqual([second.read, second.status(1), second.status(2)], [[2], 'PAUSED', 'DONE']);
});

test('AC-4: bấm "Tạm dừng" lúc đang trích chữ rồi tắt app → mở lại vẫn dừng', async (t) => {
  const root = tempRoot(t);
  const first = await openApp(t, root, { deps: { extractText: never } });
  await first.send(1);
  await until(() => first.status(1) === 'RUNNING');
  assert.deepStrictEqual(await first.pauser.pause(id(1)), { ok: true });
  first.server.close();

  const second = await openApp(t, root);
  await until(() => second.status(1) === 'PAUSED');
  assert.deepStrictEqual(second.read, []);
});

test('AC-5, AC-6: đang kiểm tra lại vẫn nhận và giữ sách; không đạt thì ngừng nhận, đạt thì chạy sách đã giữ', async (t) => {
  const app = await openApp(t, tempRoot(t), { ready: false, accepting: true });
  assert.deepStrictEqual([await app.health(), await app.send(1)], [200, 202]);
  await until(() => app.waiting().length === 1);

  app.flags.accepting = false; // kiểm tra xong, không đạt
  await app.server.drain();
  assert.deepStrictEqual([await app.health(), await app.send(2)], [503, 503]);
  assert.deepStrictEqual([app.read, app.waiting()], [[], [[1, 'sach1.pdf']]]);

  app.flags.accepting = true;
  await app.start();
  assert.deepStrictEqual(app.done, [1]);
});

const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

test('AC-5, AC-6: prepare trong main.js giữ trạng thái nhận sách tới khi kiểm xong', async () => {
  const code = mainSrc.slice(mainSrc.indexOf('function prepare() {'), mainSrc.indexOf('function createWindow()'));
  const state = { ready: false, accepting: false, dataDir: 'data' };
  let finish;
  const scope = {
    state, path, process, preparing: null, config: {}, codeVersion: '0', pushState() {}, log() {}, settingsFile: () => '',
    readSettings: () => ({}), writeSettings() {}, resolveSplit: () => null, machineAlerts: { setup() {} }, jobServer: { drain() {} },
    ensureRuntime: async () => ({ errors: [] }),
    startupCheck: () => new Promise((resolve, reject) => { finish = { resolve, reject }; }),
  };
  const prepare = new Function('scope', `with (scope) { ${code}; return prepare; }`)(scope);
  const recheck = async (end) => {
    finish = null;
    const running = prepare();
    await until(() => finish);
    const during = [state.ready, state.accepting];
    end(finish);
    await running;
    return [...during, state.ready, state.accepting];
  };
  const result = (ok) => (f) => f.resolve({ ok, checks: [] });

  assert.deepStrictEqual(await recheck(result(true)), [false, false, true, true], 'lần đầu mở app: chưa nhận');
  assert.deepStrictEqual(await recheck(result(true)), [false, true, true, true], 'kiểm tra lại: vẫn nhận');
  assert.deepStrictEqual(await recheck(result(false)), [false, true, false, false], 'không đạt: ngừng nhận');
  await recheck(result(true));
  assert.deepStrictEqual(await recheck((f) => f.reject(new Error('hỏng'))), [false, true, false, false], 'lỗi: ngừng nhận');
});

test('AC-1, AC-5: main.js nối canAccept và nạp hàng chờ sau retry.load', () => {
  assert.match(mainSrc, /canAccept: \(\) => state\.accepting,/);
  assert.match(mainSrc, /retry\.load\(\);\s+restorePending\(\{/);
  assert.match(mainSrc, /await jobServer\.listen\(\);[\s\S]+loadBooks\(backend\);[\s\S]+await prepare\(\);/);
});

test('AC-7: web ngắt giữa chừng → không vào hàng, không sót file, app vẫn nhận sách khác', async (t) => {
  const app = await openApp(t, tempRoot(t), { ready: false });
  const req = http.request(`${app.base}/jobs?taskId=${id(1)}`, { method: 'POST', headers: { ...HEADERS, 'Content-Length': 100 } });
  req.on('error', () => {});
  req.write('%PDF-1.7');
  await until(() => fs.existsSync(app.config.jobsDir) && leftovers(app).length);
  assert.deepStrictEqual(leftovers(app), [`${id(1)}.pdf.part`]);
  req.destroy();
  await until(() => !leftovers(app).length);
  assert.deepStrictEqual([app.waiting(), await app.send(2)], [[], 202]);
});

test('AC-7: không ghi được PDF hoặc file chờ → trả 500, không vào hàng, app không sập', async (t) => {
  const app = await openApp(t, tempRoot(t), { ready: false });
  const full = t.mock.method(fs, 'createWriteStream', () => new Writable({ write: (_c, _e, cb) => cb(new Error('ENOSPC')) }));
  assert.strictEqual(await app.send(1), 500);
  full.mock.restore();

  fs.mkdirSync(path.join(app.config.jobsDir, `${id(2)}.pdf.json.tmp`)); // chặn chỗ ghi file chờ
  assert.strictEqual(await app.send(2), 500);
  assert.deepStrictEqual(leftovers(app), [`${id(2)}.pdf.json.tmp`]);
  assert.deepStrictEqual([app.waiting(), await app.health()], [[], 200]);
});

test('AC-7: không tạo được thư mục lưu sách → trả 500, không vào hàng, app vẫn chạy', async (t) => {
  const root = tempRoot(t);
  const app = await openApp(t, root, { ready: false });
  const blocker = path.join(root, 'chan');
  fs.writeFileSync(blocker, 'là file, không phải thư mục');
  app.config.jobsDir = path.join(blocker, 'jobs');
  assert.strictEqual(await app.send(1), 500);
  assert.deepStrictEqual([app.waiting(), await app.health()], [[], 200]);
});

test('AC-1, AC-6: sách chờ đã lưu mà máy chưa đạt → không bận (khởi động lại được); đang chạy sách → bận', async (t) => {
  const app = await openApp(t, tempRoot(t), { ready: false, deps: { extractText: never } });
  await app.send(1);
  await until(() => app.waiting().length === 1);
  assert.strictEqual(app.server.isBusy(), false);
  app.start();
  await until(() => app.status(1) === 'RUNNING');
  assert.strictEqual(app.server.isBusy(), true);
});

test('AC-7: mở app dọn file gửi dở và file chờ không còn PDF', async (t) => {
  const root = tempRoot(t);
  const jobsDir = path.join(root, 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(path.join(jobsDir, `${id(1)}.pdf.part`), '%PDF');
  savePending(jobsDir, { taskId: id(2), fileName: 'b.pdf' });
  fs.writeFileSync(path.join(jobsDir, 'ghi-chu.pdf'), 'file khác'); // không phải của app: không đụng
  const app = await openApp(t, root, { ready: false });
  assert.deepStrictEqual([leftovers(app), app.waiting()], [['ghi-chu.pdf'], []]);
});

test('AC-8: web mất kết nối lúc báo tiến độ → vẫn xử lý; web từ chối → dừng và dọn file', async (t) => {
  const failWith = (err) => async (stage) => { if (stage === 'VERIFYING' || stage === 'PARSING') throw err; };
  const offline = await openApp(t, tempRoot(t), { progress: failWith(new Error('fetch failed')) });
  await offline.send(1);
  await until(() => offline.done.length);
  assert.deepStrictEqual(offline.read, [1]);

  let scans = 0;
  const rejected = await openApp(t, tempRoot(t), {
    progress: failWith(Object.assign(new Error('backend HTTP 409'), { rejected: true, status: 409 })),
    deps: { runScan: async () => { scans++; return null; } },
  });
  await rejected.send(1);
  await until(() => !rejected.server.isBusy() && !leftovers(rejected).length);
  assert.deepStrictEqual([scans, rejected.read], [0, []]);
});

test('AC-9: PDF sót từ bản cũ hoặc file chờ hỏng → vào hàng, hỏi tên web một lần; hỏi lỗi vẫn vào hàng', async (t) => {
  for (const online of [true, false]) {
    const root = tempRoot(t);
    const jobsDir = path.join(root, 'jobs');
    fs.mkdirSync(jobsDir, { recursive: true });
    [3, 1, 2].forEach((n, i) => { // nhận theo thứ tự 3, 1, 2
      const file = path.join(jobsDir, `${id(n)}.pdf`);
      fs.writeFileSync(file, '%PDF-1.7');
      fs.utimesSync(file, 1000 + i, 1000 + i);
    });
    fs.writeFileSync(path.join(jobsDir, `${id(1)}.pdf.json`), '{hỏng');
    const asked = [];
    const titles = async (ids) => {
      asked.push(ids.map(num));
      if (!online) throw new Error('fetch failed');
      return [{ taskId: id(3), title: 'Sách ba' }, { taskId: id(1), title: null }];
    };
    const app = await openApp(t, root, { ready: false, titles });
    assert.deepStrictEqual(asked, [[3, 1, 2]]);
    assert.deepStrictEqual(app.waiting(), [[3, online ? 'Sách ba' : 'book.pdf'], [1, 'book.pdf'], [2, 'book.pdf']]);
    await app.start();
    assert.deepStrictEqual([app.done, leftovers(app)], [[3, 1, 2], []]);
  }
});
