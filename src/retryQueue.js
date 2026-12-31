'use strict';

const fs = require('fs');
const path = require('path');

/** BR-18 (mục 9.1): chờ đọc tiếp 1 / 5 / 15 phút, tối đa 3 lần. */
const RETRY_DELAYS_MIN = [1, 5, 15];
const MAX_RETRIES = RETRY_DELAYS_MIN.length;
const JOB_FILE = 'job.json';
const BOOK_FILE = 'book.json';

/** Lỗi ở giai đoạn TTS (chương lỗi, Python thoát): được đọc tiếp. Lỗi khác (trích chữ, cấu hình, vi phạm) thì không. */
class TtsError extends Error {}

/** Lượt đọc tiếp kế tiếp sau `attempt` lần đã đọc tiếp; null = hết lượt. */
function nextRetry(attempt, now = Date.now()) {
  if (attempt >= MAX_RETRIES) return null;
  const minutes = RETRY_DELAYS_MIN[attempt];
  return { attempt: attempt + 1, minutes, nextRetryAt: new Date(now + minutes * 60_000).toISOString() };
}

const jobFile = (jobsDir, taskId) => path.join(jobsDir, taskId, JOB_FILE);

function saveJob(jobsDir, state) {
  const file = jobFile(jobsDir, state.taskId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(state), 'utf8');
  fs.renameSync(`${file}.tmp`, file);
}

/** null nếu không có hoặc hỏng. */
function readJob(jobsDir, taskId) {
  try {
    const state = JSON.parse(fs.readFileSync(jobFile(jobsDir, taskId), 'utf8'));
    return state && state.taskId === taskId && Array.isArray(state.chapters) ? state : null;
  } catch {
    return null;
  }
}

/** Các job dở cần nạp lại lúc khởi động: file hỏng → log, bỏ qua; tạm dừng (FEAT-048) → chờ bấm "Chạy tiếp". */
function unfinishedJobs(jobsDir, log) {
  if (!fs.existsSync(jobsDir)) return [];
  const jobs = [];
  for (const taskId of fs.readdirSync(jobsDir)) {
    if (!fs.existsSync(jobFile(jobsDir, taskId))) continue;
    const state = readJob(jobsDir, taskId);
    if (!state) log(`Đọc tiếp: bỏ qua ${taskId}, job.json hỏng`);
    else if (!state.paused) jobs.push(state);
  }
  return jobs;
}

/**
 * Hẹn giờ đọc tiếp. Tới giờ → `enqueue({ taskId, resume: true })` (cùng hàng đợi của jobServer, một job TTS một lúc).
 * `load()` lúc khởi động: nạp lại mọi `job.json` (đúng giờ hẹn, không hẹn thì chạy ngay); file hỏng → log, bỏ qua.
 * `isActive(taskId)`: job đang chạy hoặc đang nằm trong hàng đợi (FEAT-048).
 */
function createRetryQueue({ jobsDir, enqueue, isActive, log = console.log, now = Date.now, setTimer = setTimeout }) {
  const timers = new Map();

  function schedule(state) {
    clearTimeout(timers.get(state.taskId));
    // không có giờ hẹn = app tắt khi job đang đọc: đọc tiếp ngay (job.json chỉ bị xoá khi job kết thúc)
    const delay = Math.max(0, (Date.parse(state.nextRetryAt) || 0) - now());
    timers.set(state.taskId, setTimer(() => {
      timers.delete(state.taskId);
      enqueue({ taskId: state.taskId, resume: true });
    }, delay));
  }

  function load() {
    const jobs = unfinishedJobs(jobsDir, log);
    jobs.forEach(schedule);
    if (jobs.length) log(`Đọc tiếp: nạp lại ${jobs.length} job đang hẹn`);
    return jobs.length;
  }

  /** Bỏ hẹn giờ, giữ `job.json`. */
  function unschedule(taskId) {
    clearTimeout(timers.get(taskId));
    timers.delete(taskId);
  }

  /** BR-22: huỷ hẹn đọc tiếp và xoá `job.json` (giữ MP3 + txt). */
  function cancel(taskId) {
    unschedule(taskId);
    removeJob(jobsDir, taskId);
  }

  /** FEAT-048: bấm "Chạy tiếp": bỏ hẹn giờ, trả lại đủ lượt tự thử, vào hàng đợi ngay. */
  function resumeNow(taskId) {
    if (isActive(taskId)) return { ok: false, error: 'Sách này đang chạy hoặc đang chờ' };
    const state = readJob(jobsDir, taskId);
    if (!state) return { ok: false, error: 'Không còn thông tin job để chạy tiếp' };
    Object.assign(state, { paused: false, attempt: 0, nextRetryAt: null });
    if (state.splitAttempt) state.splitAttempt = 0;
    saveJob(jobsDir, state);
    unschedule(taskId);
    log(`Task ${taskId}: bấm "Chạy tiếp"`);
    enqueue({ taskId, resume: true });
    return { ok: true };
  }

  return { schedule, unschedule, load, cancel, resumeNow };
}

/** FEAT-048: job kết thúc (`status` DONE | STOPPED): lưu tên và số chương vào `book.json` rồi xoá `job.json`. */
function closeJob(jobsDir, taskId, status, lastError = null) {
  const state = readJob(jobsDir, taskId);
  if (state) {
    const book = {
      title: state.bookTitle, done: Object.keys(state.done || {}).length, total: state.chapters.length, status, lastError,
    };
    try {
      fs.writeFileSync(path.join(jobsDir, taskId, BOOK_FILE), JSON.stringify(book), 'utf8');
    } catch {
      // chỉ mất tên hiển thị, không được làm hỏng job đã kết thúc
    }
  }
  removeJob(jobsDir, taskId);
}

/** Xoá `job.json` của task (txt chương giữ lâu dài, BR-16 v13). */
function removeJob(jobsDir, taskId) {
  fs.rmSync(jobFile(jobsDir, taskId), { force: true });
}

module.exports = {
  BOOK_FILE, JOB_FILE, MAX_RETRIES, RETRY_DELAYS_MIN, TtsError, closeJob, createRetryQueue, nextRetry, readJob, removeJob, saveJob,
};
