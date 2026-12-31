'use strict';

const fs = require('fs');
const path = require('path');
const { readJob } = require('./retryQueue');

const TASK_ID = /^[0-9a-f-]{36}$/;

/** BUG-012: thông tin sách đang chờ, nằm cạnh `{taskId}.pdf`; có tới khi trích chữ xong (lúc đó đã có `job.json`). */
const pendingFile = (jobsDir, taskId) => path.join(jobsDir, `${taskId}.pdf.json`);

function savePending(jobsDir, { taskId, fileName, paused = false }) {
  const file = pendingFile(jobsDir, taskId);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ taskId, fileName, paused }), 'utf8');
  fs.renameSync(`${file}.tmp`, file);
}

/** null nếu không có hoặc hỏng. */
function readPending(jobsDir, taskId) {
  try {
    const pending = JSON.parse(fs.readFileSync(pendingFile(jobsDir, taskId), 'utf8'));
    return pending && pending.taskId === taskId && typeof pending.fileName === 'string' ? pending : null;
  } catch {
    return null;
  }
}

/** Lưu hoặc bỏ lệnh "Tạm dừng" của sách chờ; không có file chờ thì bỏ qua. */
function setPendingPaused(jobsDir, taskId, paused) {
  const pending = readPending(jobsDir, taskId);
  if (pending) savePending(jobsDir, { ...pending, paused });
}

/** Xoá PDF trước: app tắt giữa chừng thì chỉ sót file chờ, lần mở sau tự dọn. */
function removePending(pdfPath) {
  fs.rmSync(pdfPath, { force: true });
  fs.rmSync(`${pdfPath}.json`, { force: true });
}

/** Dọn file thừa, trả các sách còn chờ { taskId, pdfPath, pending } theo thứ tự nhận. */
function scanPending(jobsDir) {
  const names = fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir) : [];
  const books = [];
  for (const name of names) {
    const taskId = name.slice(0, 36);
    const suffix = name.slice(36);
    const file = path.join(jobsDir, name);
    if (!TASK_ID.test(taskId)) continue;
    if (suffix === '.pdf') {
      if (readJob(jobsDir, taskId)) removePending(file); // đã trích chữ xong: retryQueue đọc tiếp
      else books.push({ taskId, pdfPath: file, pending: readPending(jobsDir, taskId), at: fs.statSync(file).mtimeMs });
    } else if (['.pdf.part', '.pdf.json.tmp'].includes(suffix) || (suffix === '.pdf.json' && !names.includes(`${taskId}.pdf`))) {
      fs.rmSync(file, { force: true });
    }
  }
  return books.sort((a, b) => a.at - b.at);
}

/**
 * Mở app: đưa các sách còn chờ vào hàng theo đúng thứ tự nhận. Gọi sau `retry.load()` để sách đang đọc dở đứng trước.
 * PDF không có file chờ (bản cũ) thì hỏi tên từ web; hỏi lỗi vẫn đưa vào hàng.
 */
async function restorePending({ jobsDir, enqueue, pause, titles, log }) {
  const books = scanPending(jobsDir); // quét trước khi sách dở chạy: chạy xong là mất job.json, PDF sót sẽ bị đọc lại
  await new Promise((resolve) => { setTimeout(resolve, 0); }); // retry.load() đưa sách vào hàng bằng hẹn giờ 0 ms
  const unnamed = books.filter((b) => !b.pending).map((b) => b.taskId);
  const found = unnamed.length ? await titles(unnamed).catch(() => []) : []; // backendClient đã log lỗi

  for (const { taskId, pdfPath, pending } of books) {
    const { fileName, paused } = pending || { fileName: found.find((f) => f.taskId === taskId)?.title || 'book.pdf' };
    if (!pending) savePending(jobsDir, { taskId, fileName }); // để "Tạm dừng" sách này cũng lưu được
    enqueue({ taskId, pdfPath, fileName });
    if (paused) await pause(taskId);
  }
  if (books.length) log(`Hàng chờ: nạp lại ${books.length} sách`);
}

module.exports = { TASK_ID, removePending, restorePending, savePending, setPendingPaused };
