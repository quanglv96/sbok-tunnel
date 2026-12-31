'use strict';

const fs = require('fs');
const path = require('path');
const { TASK_ID } = require('./jobServer');
const { BOOK_FILE, JOB_FILE, readJob } = require('./retryQueue');
const { CHAPTER_TXT } = require('./revive');

/** Số mã tối đa mỗi lần hỏi tên (giới hạn của sbok-service) và thời gian chờ sau khi hỏi lỗi. */
const TITLES_MAX = 200;
const TITLES_RETRY_MS = 60_000;

/** Thứ tự hiện trên bảng: sách chưa xong lên trước. */
const STATUS_ORDER = ['RUNNING', 'PAUSING', 'WAITING', 'PAUSE_QUEUED', 'RETRY', 'PAUSED', 'STOPPED', 'DONE'];

/** [] nếu không có thư mục. */
function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** null nếu không có hoặc hỏng. */
function readBook(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, BOOK_FILE), 'utf8'));
  } catch {
    return null;
  }
}

/** Thông tin sách theo file trên máy: `job.json` (job dở) → `book.json` (đã kết thúc) → đếm txt/MP3 (sách cũ). */
function readStored(taskId, jobsDir, cacheDir) {
  const job = readJob(jobsDir, taskId);
  if (job) {
    return { title: job.bookTitle, done: Object.keys(job.done || {}).length, total: job.chapters.length,
      lastError: job.lastError, nextRetryAt: job.nextRetryAt, status: !job.paused && job.nextRetryAt ? 'RETRY' : 'PAUSED' };
  }
  const dir = path.join(jobsDir, taskId);
  const files = listDir(dir);
  const hasText = files.some((f) => CHAPTER_TXT.test(f));
  const book = readBook(dir);
  if (book) return { ...book, hasText };

  const total = files.filter((f) => f.endsWith('.txt')).length;
  const done = listDir(path.join(cacheDir, taskId)).filter((f) => f.endsWith('.mp3')).length;
  const finished = total > 0 && done >= total && !files.includes(JOB_FILE); // còn job.json ở đây = file hỏng
  return { done, total, hasText, status: finished ? 'DONE' : 'STOPPED' };
}

/**
 * FEAT-048: mọi sách trên máy và job trong hàng đợi, mỗi sách một dòng
 * { taskId, title (null = không còn tên), status, nextRetryAt, done, total, lastError, canResume, canPause }.
 * `snapshot`: { running, waiting } của jobServer. `isPausing(taskId)`: đã bấm "Tạm dừng" mà job chưa dừng (FEAT-050).
 */
function listBooks({ jobsDir, cacheDir, snapshot: { running, waiting }, isPausing = () => false }) {
  const queued = new Map(waiting.map((job) => [job.taskId,
    { status: isPausing(job.taskId) ? 'PAUSE_QUEUED' : 'WAITING', title: job.fileName }]));
  if (running) queued.set(running.taskId, { status: isPausing(running.taskId) ? 'PAUSING' : 'RUNNING', title: running.fileName });
  const ids = new Set([...queued.keys(), ...listDir(jobsDir).filter((name) => TASK_ID.test(name))]);

  return [...ids].map((taskId) => {
    const stored = readStored(taskId, jobsDir, cacheDir);
    const { status, title } = queued.get(taskId) || stored;
    return {
      taskId,
      title: stored.title || title || null,
      status,
      nextRetryAt: status === 'RETRY' ? stored.nextRetryAt : null,
      done: stored.done,
      total: stored.total,
      lastError: stored.lastError || null,
      canResume: ['RETRY', 'PAUSED', 'PAUSE_QUEUED'].includes(status) || (status === 'STOPPED' && stored.hasText),
      canPause: ['RUNNING', 'WAITING', 'RETRY'].includes(status),
    };
  }).sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status));
}

/**
 * FEAT-048 BUG-01: điền tên sách lấy từ web vào kết quả `listBooks`, không bắt bảng chờ: mã chưa biết được hỏi ở nền,
 * lần làm mới sau sẽ có tên. Hỏi lỗi → chờ 1 phút; web không có tên → không hỏi lại tới khi mở lại app.
 * `titles(taskIds)`: trả Promise [{ taskId, title }].
 */
function createTitleCache({ titles, now = Date.now }) {
  const known = new Map();
  let asking = false;
  let retryAt = 0;

  async function ask(ids) {
    asking = true;
    try {
      const found = new Map((await titles(ids)).map(({ taskId, title }) => [taskId, title]));
      ids.forEach((taskId) => known.set(taskId, found.get(taskId) || null));
    } catch {
      retryAt = now() + TITLES_RETRY_MS; // backendClient đã log lỗi
    } finally {
      asking = false;
    }
  }

  return (books) => {
    const unknown = books.filter((b) => !b.title && !known.has(b.taskId)).map((b) => b.taskId);
    if (unknown.length && !asking && now() >= retryAt) void ask(unknown.slice(0, TITLES_MAX));
    return books.map((b) => ({ ...b, title: b.title || known.get(b.taskId) || null }));
  };
}

module.exports = { createTitleCache, listBooks };
