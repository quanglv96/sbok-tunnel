'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { splitChapters } = require('./chapterSplitter');

const SCRIPT = path.join(__dirname, '..', '..', 'python', 'book_reflow.py');
const TIMEOUT_MS = 10 * 60_000;
/** AC-7: chữ còn lại dưới tỉ lệ này so với cách trích cũ thì không dùng. */
const MIN_KEPT = 0.8;
/** AC-11: câu văn "Chương 1 sẽ giới thiệu…", không phải tiêu đề. Không thêm cờ `i`: khi đó \p{Ll} khớp cả chữ hoa. */
const SENTENCE = /^\S+\s+\d+[ \t]+\p{Ll}/u;

/** FEAT-052: chạy python/book_reflow.py ở chế độ chỉ thân bài. Trả { blocks, removed, warnings }; hỏng thì ném lỗi. */
async function runReflow(pythonPath, pdfPath, execFn = execFile) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbok-reflow-'));
  try {
    const out = path.join(dir, 'book.json');
    await new Promise((resolve, reject) => {
      execFn(pythonPath, [SCRIPT, pdfPath, '-o', out, '--body-only'], {
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
        timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
      }, (err, _stdout, stderr) => {
        if (!err) return resolve();
        const last = String(stderr || '').trim().split('\n').pop();
        return reject(new Error(err.killed ? `quá ${TIMEOUT_MS / 60_000} phút` : last || err.message));
      });
    });
    const { blocks, removed, warnings } = JSON.parse(fs.readFileSync(out, 'utf8'));
    if (!Array.isArray(blocks) || !Array.isArray(removed)) throw new Error('kết quả thiếu blocks hoặc removed');
    return { blocks, removed, warnings };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Gom đoạn về trang bắt đầu; mảng dài đúng `pageCount` (trang trống = '') để số trang gửi LLM khớp PDF (AC-3). */
function blocksToPages(blocks, pageCount) {
  const pages = Array.from({ length: pageCount }, () => []);
  for (const b of blocks) pages[b.page - 1]?.push(b.text);
  return pages.map((texts) => texts.join('\n'));
}

/** AC-7: lý do không dùng chữ đã sắp xếp (mất chữ, mất chương so với cách cũ); đạt → null. */
function rejectReason(oldText, newText) {
  // NFC: pdfjs có thể trả dấu tổ hợp, đếm ký tự sẽ lệch với chữ đã chuẩn hoá của Python
  const size = (s) => s.normalize('NFC').replace(/\s/g, '').length;
  const kept = size(newText) / size(oldText);
  if (kept < MIN_KEPT) return `chỉ còn ${Math.floor(kept * 100)}% chữ`;
  const titles = (s) => splitChapters(s).map((c) => c.title).filter((t) => !SENTENCE.test(t));
  const before = titles(oldText);
  const after = titles(newText);
  if (after.length >= before.length) return null;
  const missing = before.map((t) => t.slice(0, 40)).filter((t) => !after.some((a) => a.startsWith(t))).slice(0, 3);
  const names = missing.length ? `, thiếu: ${missing.join('; ')}` : '';
  return `còn ${after.length} chương, cách cũ ${before.length} chương${names}`;
}

module.exports = { blocksToPages, rejectReason, runReflow };
