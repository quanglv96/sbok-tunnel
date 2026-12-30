'use strict';

const fs = require('fs');
const path = require('path');
const { TASK_ID } = require('./jobServer');
const { BOOK_FILE, JOB_FILE, readJob } = require('./retryQueue');

/** Thứ tự hiện trên bảng: sách chưa xong lên trước. */
const STATUS_ORDER = ['RUNNING', 'WAITING', 'RETRY', 'PAUSED', 'STOPPED', 'DONE'];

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
  const book = readBook(dir);
  if (book) return book;

  const files = listDir(dir);
  const total = files.filter((f) => f.endsWith('.txt')).length;
  const done = listDir(path.join(cacheDir, taskId)).filter((f) => f.endsWith('.mp3')).length;
  const finished = total > 0 && done >= total && !files.includes(JOB_FILE); // còn job.json ở đây = file hỏng
  return { done, total, status: finished ? 'DONE' : 'STOPPED' };
}

/**
 * FEAT-048: mọi sách trên máy và job trong hàng đợi, mỗi sách một dòng
 * { taskId, title (null = không còn tên), status, nextRetryAt, done, total, lastError, canResume }.
 * `snapshot`: { running, waiting } của jobServer.
 */
function listBooks({ jobsDir, cacheDir, snapshot: { running, waiting } }) {
  const queued = new Map(waiting.map((job) => [job.taskId, { status: 'WAITING', title: job.fileName }]));
  if (running) queued.set(running.taskId, { status: 'RUNNING', title: running.fileName });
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
      canResume: status === 'RETRY' || status === 'PAUSED',
    };
  }).sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status));
}

module.exports = { listBooks };
