'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createJobServer } = require('../src/jobServer');
const { createRetryQueue, saveJob } = require('../src/retryQueue');
const { processJob } = require('../src/pipeline');

const TOKEN = 'test-token';
const TASK = '0123456789abcdef0123456789abcdef0123';

async function withServer(handlers, fn) {
  const jobsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbok-js-'));
  const port = 40000 + Math.floor(Math.random() * 20000);
  const server = createJobServer({ port, workerToken: TOKEN, jobsDir }, { isReady: () => true, log: () => {}, ...handlers });
  await server.listen();
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
    fs.rmSync(jobsDir, { recursive: true, force: true });
  }
}

const post = (url, token = TOKEN, body = undefined) => fetch(url, {
  method: 'POST', headers: token ? { 'X-Worker-Token': token } : {}, body,
});
const tick = () => new Promise((r) => setTimeout(r, 50));

test('TC-81: nhận PDF → 202, báo QUEUED (kèm vị trí) trước khi chạy job; lỗi báo QUEUED job vẫn chạy', async () => {
  const events = [];
  await withServer({
    onQueued: async (job, pos) => {
      events.push(`queued ${pos}`);
      throw new Error('backend down');
    },
    runJob: async (job) => { events.push(`run ${job.taskId}`); },
  }, async (base) => {
    const res = await post(`${base}/jobs?taskId=${TASK}&fileName=a.pdf`, TOKEN, '%PDF-1.7');
    assert.strictEqual(res.status, 202);
    await tick();
  });
  assert.deepStrictEqual(events, ['queued 1', `run ${TASK}`]);
});

const get = (url, token = TOKEN) => fetch(url, { headers: token ? { 'X-Worker-Token': token } : {} });

test('FEAT-043 TC-1, TC-2, TC-8: GET /sbok, /sbok/, /sbok/health, /health trả 200 khi sẵn sàng, 503 khi chưa', async () => {
  for (const [ready, status] of [[true, 200], [false, 503]]) {
    await withServer({ isReady: () => ready, runJob: async () => {} }, async (base) => {
      for (const p of ['/sbok', '/sbok/', '/sbok/health', '/health']) {
        assert.strictEqual((await get(base + p)).status, status, p);
      }
    });
  }
});

test('FEAT-043 TC-3, TC-4: POST /sbok/jobs nhận PDF và chạy job một lần; body rỗng hoặc taskId sai → 400', async () => {
  const jobs = [];
  await withServer({ runJob: async (job) => { jobs.push([job.taskId, job.fileName]); } }, async (base) => {
    assert.strictEqual((await post(`${base}/sbok/jobs?taskId=${TASK}`)).status, 400);
    assert.strictEqual((await post(`${base}/sbok/jobs?taskId=../x`, TOKEN, '%PDF-1.7')).status, 400);
    assert.strictEqual((await post(`${base}/sbok/jobs?taskId=${TASK}&fileName=a.pdf`, TOKEN, '%PDF-1.7')).status, 202);
    await tick();
  });
  assert.deepStrictEqual(jobs, [[TASK, 'a.pdf']]);
});

test('FEAT-043 TC-5, TC-6: POST /sbok/chapters/upload đẩy đúng chương; index âm → 400', async () => {
  const uploads = [];
  await withServer({ runJob: async () => {}, onUpload: async (id, index) => uploads.push([id, index]) }, async (base) => {
    assert.strictEqual((await post(`${base}/sbok/chapters/upload?taskId=${TASK}&index=-1`)).status, 400);
    assert.strictEqual((await post(`${base}/sbok/chapters/upload?taskId=${TASK}&index=3`)).status, 202);
    await tick();
  });
  assert.deepStrictEqual(uploads, [[TASK, 3]]);
});

test('FEAT-043 TC-7: đường dẫn /sbok thiếu hoặc sai token → 401, không tạo job hay đẩy chương', async () => {
  const calls = [];
  await withServer({ runJob: async () => calls.push('job'), onUpload: async () => calls.push('upload') }, async (base) => {
    for (const token of [null, 'sai']) {
      assert.strictEqual((await get(`${base}/sbok`, token)).status, 401);
      assert.strictEqual((await post(`${base}/sbok/jobs?taskId=${TASK}`, token, '%PDF-1.7')).status, 401);
      assert.strictEqual((await post(`${base}/sbok/chapters/upload?taskId=${TASK}&index=1`, token)).status, 401);
    }
    await tick();
  });
  assert.deepStrictEqual(calls, []);
});

test('FEAT-043 TC-9, TC-10: chỉ bỏ /sbok trọn đoạn và một lần; đường dẫn hoặc method khác → 404', async () => {
  await withServer({ runJob: async () => {} }, async (base) => {
    for (const p of ['/sbokx/health', '/sbok/sbok/health', '/sbok/khac', '/']) {
      assert.strictEqual((await get(base + p)).status, 404, p);
    }
    assert.strictEqual((await post(`${base}/sbok`)).status, 404);
  });
});

test('FEAT-043 TC-11: GET /sbok thành công ghi đúng một dòng log; heartbeat /sbok/health, /health không log', async () => {
  const lines = [];
  await withServer({ runJob: async () => {}, log: (line) => lines.push(line) }, async (base) => {
    for (const p of ['/sbok', '/sbok/health', '/health']) await get(base + p);
    await tick();
  });
  assert.deepStrictEqual(lines, ['GET /sbok → 200']);
});

test('BUG-009 TC-8: mở lại app khi môi trường chưa đạt → job đọc tiếp chờ, không mất lượt; đạt thì đọc tới xong', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbok-wait-'));
  const config = { jobsDir: path.join(workDir, 'jobs'), cacheDir: path.join(workDir, 'cache') };
  const jobJson = path.join(config.jobsDir, TASK, 'job.json');
  // lượt cuối, đã quá giờ hẹn: chạy lúc môi trường còn lỗi là mất hẳn job
  saveJob(config.jobsDir, {
    taskId: TASK, bookTitle: 'Sách', author: null, tts: null, attempt: 3, nextRetryAt: '2026-01-01T00:00:00.000Z',
    chapters: [{ index: 1, title: 'Một', name: '001 - Một', chars: 10 }], done: {}, reported: [],
  });
  const calls = [];
  const backend = {
    progress: async () => {},
    chapterDone: async () => true,
    complete: async () => calls.push('complete'),
    failed: async () => calls.push('failed'),
  };
  let ready = false;
  const synthesizeBatch = async (_config, items, _log, onChapterDone) => {
    calls.push('tts');
    if (!ready) throw new Error('TTS thoát mã 1');
    fs.writeFileSync(items[0].out, 'mp3');
    onChapterDone(0, { durationSec: 1 });
  };
  const logs = [];
  const log = (line) => logs.push(line);
  const server = createJobServer(config, {
    isReady: () => ready,
    runJob: (job) => processJob(job, { config, backend, log, deps: { synthesizeBatch } }),
    log,
  });
  try {
    createRetryQueue({ jobsDir: config.jobsDir, enqueue: server.enqueue, log }).load();
    await tick();
    await server.drain(); // kiểm môi trường xong nhưng vẫn lỗi
    assert.deepStrictEqual(calls, []);
    assert.strictEqual(JSON.parse(fs.readFileSync(jobJson, 'utf8')).attempt, 3);
    assert.ok(logs.includes(`Task ${TASK}: chờ môi trường sẵn sàng rồi mới chạy`));
    assert.strictEqual(server.isBusy(), false); // vẫn khởi động lại hoặc cài bản mới được

    ready = true;
    await server.drain();
    assert.deepStrictEqual(calls, ['tts', 'complete']);
    assert.strictEqual(fs.existsSync(jobJson), false);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('BUG-009 TC-9: môi trường bị kiểm lại giữa chừng → job sau chờ, không tính là bận (BUG-012 T-17)', async () => {
  let ready = true;
  const runs = [];
  const server = createJobServer({}, {
    isReady: () => ready,
    runJob: async (job) => {
      runs.push(job.taskId);
      ready = false;
    },
    log: () => {},
  });
  server.enqueue({ taskId: 'a' });
  server.enqueue({ taskId: 'b' });
  await tick();
  assert.deepStrictEqual(runs, ['a']);
  assert.strictEqual(server.isBusy(), false);
  ready = true;
  await server.drain();
  assert.deepStrictEqual(runs, ['a', 'b']);
  assert.strictEqual(server.isBusy(), false);
});

test('BUG-009 TC-10: main.js gọi drain sau mỗi lần kiểm môi trường', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const prepare = main.slice(main.indexOf('function prepare()'), main.indexOf('function createWindow()'));
  assert.match(prepare, /\.finally\(\(\) => \{[^}]*jobServer\.drain\(\);/);
});

test('TC-94: POST /chapters/upload: token sai → 401; taskId/index sai → 400; hợp lệ → 202 rồi gọi đẩy', async () => {
  const uploads = [];
  await withServer({ runJob: async () => {}, onUpload: async (id, index) => uploads.push([id, index]) }, async (base) => {
    assert.strictEqual((await post(`${base}/chapters/upload?taskId=${TASK}&index=1`, null)).status, 401);
    assert.strictEqual((await post(`${base}/chapters/upload?taskId=${TASK}&index=1`, 'sai')).status, 401);
    assert.strictEqual((await post(`${base}/chapters/upload?taskId=../x&index=1`)).status, 400);
    assert.strictEqual((await post(`${base}/chapters/upload?taskId=${TASK}&index=-1`)).status, 400);
    assert.strictEqual((await post(`${base}/chapters/upload?taskId=${TASK}&index=1.5`)).status, 400);
    assert.strictEqual((await post(`${base}/chapters/upload?taskId=${TASK}&index=0`)).status, 202);
    assert.strictEqual((await post(`${base}/chapters/upload?taskId=${TASK}&index=3`)).status, 202);
    await tick();
  });
  assert.deepStrictEqual(uploads, [[TASK, 0], [TASK, 3]]);
});
