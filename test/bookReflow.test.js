'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { blocksToPages, rejectReason, runReflow } = require('../src/extract/bookReflow');
const { splitChapters } = require('../src/extract/chapterSplitter');
const { processJob, spokenText } = require('../src/pipeline');

/** execFile giả: ghi `json` vào file -o rồi gọi callback(err, stdout, stderr). */
function fakeExec(json, err = null, stderr = '') {
  const seen = {};
  const fn = (cmd, args, opts, cb) => {
    Object.assign(seen, { cmd, args, opts, out: args[args.indexOf('-o') + 1] });
    if (json !== null) fs.writeFileSync(seen.out, json);
    cb(err, '', stderr);
  };
  return { fn, seen };
}

test('runReflow: gọi --body-only, ép UTF-8, giới hạn 10 phút, đọc JSON rồi xoá thư mục tạm', async () => {
  const book = { blocks: [{ type: 'paragraph', text: 'Đoạn.', page: 1 }], removed: ['12'], warnings: [] };
  const { fn, seen } = fakeExec(JSON.stringify(book));
  assert.deepStrictEqual(await runReflow('py', 'C:\\sách.pdf', fn), book);
  assert.strictEqual(seen.cmd, 'py');
  assert.strictEqual(seen.args[1], 'C:\\sách.pdf');
  assert.ok(seen.args.includes('--body-only'));
  assert.strictEqual(seen.opts.timeout, 600_000);
  assert.strictEqual(seen.opts.env.PYTHONUTF8, '1');
  assert.ok(!fs.existsSync(path.dirname(seen.out)));
});

test('AC-6: thoát mã khác 0, quá 10 phút, JSON hỏng, thiếu blocks → ném lỗi có lý do, vẫn xoá thư mục tạm', async () => {
  const cases = [
    [fakeExec(null, new Error('exit 1'), 'Traceback\nModuleNotFoundError: No module named pdfplumber\n'), /No module named pdfplumber$/],
    [fakeExec(null, Object.assign(new Error('x'), { killed: true })), /quá 10 phút/],
    [fakeExec('{hỏng'), /JSON/],
    [fakeExec('{}'), /thiếu blocks/],
  ];
  for (const [{ fn, seen }, reason] of cases) {
    await assert.rejects(runReflow('py', 'a.pdf', fn), reason);
    assert.ok(!fs.existsSync(path.dirname(seen.out)));
  }
});

test('AC-1, AC-3: đoạn thuộc trang bắt đầu, trang trống giữ chỗ, đủ số trang', () => {
  const blocks = [{ page: 1, text: 'A' }, { page: 1, text: 'B' }, { page: 3, text: 'C' }];
  assert.deepStrictEqual(blocksToPages(blocks, 4), ['A\nB', '', 'C', '']);
});

test('AC-9: tiêu đề ngắn không dấu câu đọc thành câu riêng, đúng một lần', () => {
  const [text] = blocksToPages([{ page: 1, text: 'Khởi đầu mới' }, { page: 1, text: 'Hôm nay trời đẹp.' }], 1);
  assert.strictEqual(spokenText('Sách', { text }), 'Khởi đầu mới.\nHôm nay trời đẹp.');
});

test('AC-7: ngưỡng 80% chữ (không tính khoảng trắng, dấu tổ hợp) và số chương', () => {
  assert.strictEqual(rejectReason('a'.repeat(100), 'a '.repeat(80)), null);
  assert.match(rejectReason('a'.repeat(100), 'a'.repeat(79)), /79% chữ/);
  assert.strictEqual(rejectReason('ế'.repeat(10).normalize('NFD'), 'ế'.repeat(10)), null);
  const old = 'Chương 1\nMột hai ba.\nChương 2\nBốn năm sáu.';
  assert.strictEqual(rejectReason(old, old), null);
  assert.match(rejectReason(old, old.replace('\nChương 2', ' Chương 2')), /còn 1 chương, cách cũ 2 chương/);
});

/** BUG-01: mục lục + 9 chương (số viết bằng chữ), trong chương đầu có câu văn xuống dòng đúng chỗ "Chương 1 sẽ…". */
const NUMS = ['MỘT', 'HAI', 'BA', 'BỐN', 'NĂM', 'SÁU', 'BẢY', 'TÁM', 'CHÍN'];
const SAID = 'Chương 1 sẽ giới thiệu với các bạn về cuộc hành trình của chúng tôi, sơ lược';
const BUG01_OLD = [
  ...NUMS.map((n, i) => `CHƯƠNG ${n}: TIÊU ĐỀ ..... ${i + 10}`),
  ...NUMS.map((n, i) => `CHƯƠNG ${n}\nNội dung của chương này.${i === 0 ? `\n${SAID}\nphương pháp nghiên cứu.` : ''}`),
].join('\n');
const BUG01_NEW = BUG01_OLD.replace(`\n${SAID}\n`, ` ${SAID} `);

test('AC-11: câu văn "Chương 1 sẽ…" đứng đầu dòng không bị đếm là chương, nội dung đã sắp xếp được dùng', () => {
  assert.strictEqual(splitChapters(BUG01_OLD).length, 11);
  assert.strictEqual(splitChapters(BUG01_NEW).length, 10);
  assert.strictEqual(rejectReason(BUG01_OLD, BUG01_NEW), null);
});

test('AC-7, AC-11: "Chương 1 Khởi đầu" và "Chương 2: đi tiếp" vẫn được đếm là chương', () => {
  const old = 'Lời mở.\nChương 1 Khởi đầu\nMột hai ba.\nChương 2: đi tiếp\nBốn năm sáu.';
  for (const title of ['Chương 1 Khởi đầu', 'Chương 2: đi tiếp']) {
    assert.strictEqual(rejectReason(old, old.replace(`\n${title}`, ` ${title}`)),
      `còn 2 chương, cách cũ 3 chương, thiếu: ${title}`);
  }
});

test('AC-12: mất chương thật thì vẫn từ chối dù có câu văn, lý do nêu tên chương thiếu', () => {
  assert.strictEqual(rejectReason(BUG01_OLD, BUG01_NEW.replace('\nCHƯƠNG BA\n', ' CHƯƠNG BA ')),
    'còn 9 chương, cách cũ 10 chương, thiếu: CHƯƠNG BA');
});

/** Chạy processJob với chữ cũ `pages` và runReflow giả; trả text các chương đã ghi và log. */
async function runJob(pages, runReflowFake) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbok-job-'));
  const pdfPath = path.join(dir, 'a.pdf');
  fs.writeFileSync(pdfPath, '%PDF-1.7');
  const logs = [];
  const chapters = [];
  let failed = false;
  const ok = async () => true;
  await processJob({ taskId: 't1', pdfPath, fileName: 'a.pdf' }, {
    config: { jobsDir: path.join(dir, 'jobs'), cacheDir: path.join(dir, 'cache'), pythonPath: 'py' },
    backend: { progress: ok, chapterDone: ok, complete: ok, failed: async () => { failed = true; } },
    log: (l) => logs.push(l),
    scheduleRetry: () => {},
    deps: {
      runScan: async () => null,
      extractText: async () => ({ text: pages.join('\n'), pages, title: 'Sách', author: null }),
      runReflow: runReflowFake,
      synthesizeBatch: async (_c, items, _l, onDone) => items.forEach((it, i) => {
        chapters.push(fs.readFileSync(it.in, 'utf8'));
        fs.writeFileSync(it.out, 'mp3');
        onDone(i, { durationSec: 1 });
      }),
    },
  });
  assert.strictEqual(failed, false);
  return { text: chapters.join('\n'), log: logs.join('\n') };
}

const OLD = ['Chương 1\nCâu này bị ngắt\n1', 'sang trang sau.\nChương 2\nHết sách rồi nhé.\n2'];
const BLOCKS = [
  { page: 1, text: 'Chương 1' }, { page: 1, text: 'Câu này bị ngắt sang trang sau.' },
  { page: 2, text: 'Chương 2' }, { page: 2, text: 'Hết sách rồi nhé.' },
];

test('AC-1, AC-2: processJob đọc nội dung đã sắp xếp, log số đoạn và số dòng bỏ', async () => {
  const r = await runJob(OLD, async () => ({ blocks: BLOCKS, removed: ['1', '2'], warnings: [] }));
  assert.match(r.text, /Câu này bị ngắt sang trang sau\./);
  assert.match(r.log, /\[sắp xếp nội dung\] xong .*4 đoạn, bỏ 2 dòng/);
  assert.doesNotMatch(r.log, /cách cũ/);
});

test('AC-6: sắp xếp lỗi → đọc tiếp bằng chữ cũ, log lý do, không báo sách lỗi', async () => {
  const r = await runJob(OLD, async () => { throw new Error('thiếu pdfplumber'); });
  assert.match(r.text, /Hết sách rồi nhé/);
  assert.match(r.log, /dùng chữ trích cách cũ.*thiếu pdfplumber/);
});

test('AC-7: kết quả mất chữ → đọc tiếp bằng chữ cũ, log tỉ lệ', async () => {
  const r = await runJob(OLD, async () => ({ blocks: BLOCKS.slice(0, 1), removed: [], warnings: [] }));
  assert.match(r.text, /Hết sách rồi nhé/);
  assert.match(r.log, /dùng chữ trích cách cũ.*% chữ/);
});

const noPython = spawnSync('python', ['--version']).status !== 0 && 'máy không có python';

test('book_reflow.py: test Python (AC-1, AC-2, AC-4, AC-5, AC-10)', { skip: noPython }, () => {
  const r = spawnSync('python', [path.join(__dirname, 'book_reflow_test.py')],
    { encoding: 'utf8', env: { ...process.env, PYTHONUTF8: '1' } });
  assert.strictEqual(r.status, 0, r.stderr);
});
