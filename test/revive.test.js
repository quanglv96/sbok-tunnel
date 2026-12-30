'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createBackendClient } = require('../src/backendClient');
const { createJobServer } = require('../src/jobServer');
const { createTitleCache, listBooks } = require('../src/library');
const { processJob } = require('../src/pipeline');
const { createRetryQueue, readJob } = require('../src/retryQueue');
const { createReviver, readTextChapters } = require('../src/revive');
const { voicesFile } = require('../src/ttsSettings');

/** FEAT-048 BUG-01: "Chạy tiếp" sách Đã dừng và tên sách lấy từ web. */

const ID = '00000000-0000-0000-0000-000000000001';
const TTS = { speed: 1, pauseMs: 400, voice: 'Giọng cấu hình', model: '', bitrate: '96k' };
const BUSY = { ok: false, error: 'Sách này đang chạy hoặc đang chờ' };
const tick = () => new Promise((r) => { setTimeout(r, 30); });
const reply = (status, body) => ({ status, text: async () => (body === undefined ? '' : JSON.stringify(body)) });

/** Máy có `count` file chữ, MP3 chương 1 đủ và chương 2 ghi dở; hàng đợi, retry và backendClient thật; web và TTS giả. */
function setup(t, { count = 3, web = {}, respond } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbok-revive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = { jobsDir: path.join(dir, 'jobs'), cacheDir: path.join(dir, 'cache') };
  const textDir = path.join(config.jobsDir, ID);
  const mp3Dir = path.join(config.cacheDir, ID);
  [textDir, mp3Dir].forEach((d) => fs.mkdirSync(d, { recursive: true }));
  for (let i = 1; i <= count; i++) fs.writeFileSync(path.join(textDir, `00${i} - Tên ${i}.txt`), 'nội dung');
  fs.writeFileSync(path.join(mp3Dir, '001 - Tên 1.mp3'), 'đủ');
  fs.writeFileSync(path.join(mp3Dir, '002 - Tên 2.mp3'), 'dở');

  const sent = [];
  const reads = [];
  const book = { title: 'Sách A', author: 'Tác giả', voice: 'Giọng web', doneChapters: [1], ...web };
  const log = () => {};
  const backend = createBackendClient({ backendUrl: 'http://web', workerToken: 'x' }, { log, fetchImpl: async (url, { body }) => {
    const name = url.split('/').pop();
    sent.push([name, JSON.parse(body)]);
    if (name !== 'reopen') return reply(204);
    return respond ? respond() : reply(200, book);
  } });
  const synthesizeBatch = async (cfg, items, _log, onDone) => {
    reads.push({ voice: cfg.tts.voice, files: items.map((it) => path.basename(it.out)) });
    items.forEach((it, i) => { fs.writeFileSync(it.out, 'mp3 mới'); onDone(i, { durationSec: 1 }); });
  };
  const server = createJobServer(config, { isReady: () => true, log,
    runJob: (job) => processJob(job, { config, backend, log, deps: { synthesizeBatch }, scheduleRetry: () => {} }) });
  const isActive = (taskId) => {
    const { running, waiting } = server.snapshot();
    return [running, ...waiting].some((job) => job && job.taskId === taskId);
  };
  const retry = createRetryQueue({ jobsDir: config.jobsDir, enqueue: server.enqueue, isActive, log });
  const resume = createReviver({ jobsDir: config.jobsDir, runtimeDir: dir, backend, resumeNow: retry.resumeNow, isActive,
    currentTts: () => ({ ...TTS }), log });
  const row = () => listBooks({ ...config, snapshot: server.snapshot() })[0];
  const names = () => sent.map(([name]) => name);
  return { dir, config, textDir, mp3Dir, sent, names, reads, resume, row };
}

test('AC-14, AC-15, AC-19: chỉ đọc chương web chưa nhận bằng giọng web, ghi đè MP3 dở, xong thì báo hoàn tất', async (t) => {
  const s = setup(t);
  assert.deepStrictEqual([s.row().status, s.row().canResume], ['STOPPED', true]);

  assert.deepStrictEqual(await s.resume(ID), { ok: true });
  await tick();
  await tick();
  assert.deepStrictEqual(s.reads, [{ voice: 'Giọng web', files: ['002 - Tên 2.mp3', '003 - Tên 3.mp3'] }]);
  const mp3 = (name) => fs.readFileSync(path.join(s.mp3Dir, name), 'utf8');
  assert.deepStrictEqual([mp3('001 - Tên 1.mp3'), mp3('002 - Tên 2.mp3')], ['đủ', 'mp3 mới']);
  const chapters = s.sent.filter(([name]) => name === 'chapter-done').map(([, b]) => [b.bookTitle, b.chapter.index, b.chapter.title]);
  assert.deepStrictEqual(chapters, [['Sách A', 2, 'Tên 2'], ['Sách A', 3, 'Tên 3']]);
  assert.deepStrictEqual([s.names()[0], s.names().at(-1)], ['reopen', 'complete']);
  assert.deepStrictEqual([s.row().title, s.row().status, s.row().done], ['Sách A', 'DONE', 3]);
});

test('AC-14: web đã nhận đủ chương thì chỉ báo hoàn tất, không đọc lại', async (t) => {
  const s = setup(t, { web: { doneChapters: [1, 2, 3, 4] } });
  assert.deepStrictEqual(await s.resume(ID), { ok: true });
  await tick();
  assert.deepStrictEqual([s.reads, s.names().at(-1), s.row().done], [[], 'complete', 3]);
});

test('AC-16, AC-18: web từ chối thì nêu đúng lý do, sách vẫn Đã dừng, bấm lại được', async (t) => {
  let status = 0;
  const s = setup(t, { respond: () => reply(status) });
  for (const [code, text] of [[401, /sai token/], [404, /không còn sách này hoặc sbok-service chưa cập nhật/],
    [409, /đã xong hoặc bị chặn/], [400, /Không gọi được web: .*400/]]) {
    status = code;
    const r = await s.resume(ID);
    assert.strictEqual(r.ok, false);
    assert.match(r.error, text);
    assert.deepStrictEqual([s.row().status, s.row().canResume, readJob(s.config.jobsDir, ID)], ['STOPPED', true, null]);
  }
});

test('AC-16: web tắt thì báo không gọi được web, sau đó bấm lại chạy được', async (t) => {
  const s = setup(t);
  let down = true;
  const jobs = [];
  const resume = createReviver({ jobsDir: s.config.jobsDir, runtimeDir: s.dir, isActive: () => false, log: () => {},
    currentTts: () => ({ ...TTS }), resumeNow: (taskId) => { jobs.push(taskId); return { ok: true }; },
    backend: { reopen: async () => {
      if (down) throw new Error('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      return { title: 'Sách A', author: null, voice: null, doneChapters: [] };
    } } });
  assert.deepStrictEqual(await resume(ID), { ok: false, error: 'Không gọi được web: fetch failed (ECONNREFUSED)' });
  down = false;
  assert.deepStrictEqual([await resume(ID), jobs], [{ ok: true }, [ID]]);
});

test('AC-19: model không có giọng của web thì báo tên giọng, không chạy; web không lưu giọng thì dùng giọng cấu hình', async (t) => {
  const s = setup(t);
  fs.writeFileSync(voicesFile(s.dir, ''), JSON.stringify(['Giọng cấu hình']));
  assert.deepStrictEqual(await s.resume(ID), { ok: false, error: 'Model đang chọn không có giọng "Giọng web"' });
  assert.deepStrictEqual([s.reads, readJob(s.config.jobsDir, ID)], [[], null]);

  const none = setup(t, { web: { voice: null } });
  await none.resume(ID);
  await tick();
  assert.strictEqual(none.reads[0].voice, 'Giọng cấu hình');
});

test('AC-20: thiếu file chữ ở giữa thì nêu số chương, chưa gọi web', async (t) => {
  const s = setup(t);
  fs.unlinkSync(path.join(s.textDir, '002 - Tên 2.txt')); // rmSync không xoá được tên file có dấu ở một số bản Node Windows
  const r = await s.resume(ID);
  assert.deepStrictEqual([r.ok, s.sent], [false, []]);
  assert.match(r.error, /Thiếu file chữ của chương 2/);
});

test('AC-21: bấm lần hai khi web chưa trả lời thì bị từ chối, chỉ chạy một lượt', async (t) => {
  let answer;
  const s = setup(t, { respond: () => new Promise((r) => { answer = r; }) });
  const first = s.resume(ID);
  assert.deepStrictEqual(await s.resume(ID), BUSY);
  answer(reply(200, { title: 'Sách A', author: null, voice: null, doneChapters: [1] }));
  assert.deepStrictEqual(await first, { ok: true });
  assert.deepStrictEqual(await s.resume(ID), BUSY);
  await tick();
  await tick();
  assert.deepStrictEqual([s.names().filter((n) => n === 'reopen').length, s.reads.length], [1, 1]);
});

test('AC-14, AC-20: đọc được mọi kiểu tên file chữ, xếp theo số, bỏ qua file khác; trùng số hoặc không có thì báo', (t) => {
  const { textDir } = setup(t, { count: 0 });
  assert.throws(() => readTextChapters(textDir), /Không còn file chữ/);
  for (const name of ['10.txt', '2.txt', '003.txt', '001 - A - B.txt', 'ghi chú.txt', 'tts-batch.json']) {
    fs.writeFileSync(path.join(textDir, name), 'abc');
  }
  for (let i = 4; i < 10; i++) fs.writeFileSync(path.join(textDir, `${i}.txt`), 'abc');
  const chapters = readTextChapters(textDir);
  assert.deepStrictEqual(chapters.map((c) => c.index), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepStrictEqual(chapters.slice(0, 2), [{ index: 1, title: 'A - B', name: '001 - A - B', chars: 3 },
    { index: 2, title: 'Chương 2', name: '2', chars: 3 }]);
  fs.writeFileSync(path.join(textDir, '002.txt'), 'abc');
  assert.throws(() => readTextChapters(textDir), /nhiều file chữ cho chương 2/);
});

test('AC-17: bảng hiện ngay bằng mã rồi thay bằng tên; web tắt thì giữ mã, 1 phút sau hỏi lại', async () => {
  const asked = [];
  let clock = 0;
  let answer = async () => { throw new Error('web tắt'); };
  const fill = createTitleCache({ titles: (ids) => { asked.push(ids); return answer(); }, now: () => clock });
  const books = [{ taskId: 'a', title: null }, { taskId: 'b', title: 'Có sẵn' }, { taskId: 'c', title: null }];
  const titles = () => fill(books).map((b) => b.title);

  assert.deepStrictEqual(titles(), [null, 'Có sẵn', null]);
  await tick();
  clock = 59_999;
  titles();
  assert.strictEqual(asked.length, 1, 'chưa đủ 1 phút thì chưa hỏi lại');

  clock = 60_000;
  answer = async () => [{ taskId: 'a', title: 'Sách A' }];
  titles();
  titles();
  assert.deepStrictEqual(asked, [['a', 'c'], ['a', 'c']], 'mỗi lúc chỉ một lượt hỏi');
  await tick();
  assert.deepStrictEqual(titles(), ['Sách A', 'Có sẵn', null]);
  assert.strictEqual(asked.length, 2, 'web không có tên thì không hỏi lại');
});

test('AC-17: mỗi lượt hỏi tối đa 200 mã, phần còn lại hỏi ở lượt sau', async () => {
  const sizes = [];
  const fill = createTitleCache({ titles: async (ids) => { sizes.push(ids.length); return []; } });
  const books = Array.from({ length: 201 }, (_v, i) => ({ taskId: String(i), title: null }));
  fill(books);
  await tick();
  fill(books);
  assert.deepStrictEqual(sizes, [200, 1]);
});

test('AC-14, AC-17: backendClient trả JSON của reopen, titles; callback cũ vẫn trả mã trạng thái', async () => {
  const client = (res) => createBackendClient({ backendUrl: 'http://web', workerToken: 'x' }, { log: () => {}, fetchImpl: async () => res });
  assert.deepStrictEqual(await client(reply(200, { title: 'A' })).reopen(ID), { title: 'A' });
  assert.deepStrictEqual(await client(reply(200, [{ taskId: ID, title: 'A' }])).titles([ID]), [{ taskId: ID, title: 'A' }]);
  await assert.rejects(client(reply(409)).reopen(ID), { status: 409 });
  await assert.rejects(client(reply(400)).titles([]), { status: 400 });
  assert.strictEqual(await client(reply(204)).complete(ID), 204);
  assert.strictEqual(await client(reply(204)).quotaOk(1), true);
});
