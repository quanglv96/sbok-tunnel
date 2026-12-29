'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createJobServer } = require('../src/jobServer');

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
