'use strict';

const { setPendingPaused } = require('./pendingJobs');
const { pauseOrStop } = require('./pipeline');
const { readJob, saveJob } = require('./retryQueue');

/** Sách không chạy (chờ thử lại, hoặc chạy tiếp đang xếp hàng): bỏ khỏi hàng đợi, bỏ hẹn giờ, lưu tạm dừng ngay. */
async function pauseIdle(state, { config, backend, jobs, retry, log }) {
  if (!state) return { ok: false, error: 'Sách này không còn chạy' };
  if (state.paused) return { ok: true };
  jobs.remove(state.taskId);
  retry.unschedule(state.taskId);
  const paused = await pauseOrStop(state, null, { config, backend, log, cancelRetry: retry.cancel });
  return paused ? { ok: true } : { ok: false, error: 'Web không còn nhận sách này, đã dừng hẳn' };
}

/**
 * FEAT-050: nút "Tạm dừng" ở tab "Sách & job". Mỗi sách một AbortController trong bộ nhớ, bỏ khi job kết thúc.
 * `deps`: { config, backend, log, jobs: { snapshot(), remove(taskId) } của jobServer, retry: createRetryQueue }.
 */
function createPauser(deps) {
  const { config, jobs } = deps;
  const controllers = new Map();

  function controllerFor(taskId) {
    if (!controllers.has(taskId)) controllers.set(taskId, new AbortController());
    return controllers.get(taskId);
  }

  const signalFor = (taskId) => controllerFor(taskId).signal;
  const isPausing = (taskId) => Boolean(controllers.get(taskId)?.signal.aborted);
  const release = (taskId) => controllers.delete(taskId);

  /** Trả { ok, error }. Bấm lặp lại vẫn ok. */
  async function pause(taskId) {
    const { running, waiting } = jobs.snapshot();
    const state = readJob(config.jobsDir, taskId);
    if (running?.taskId === taskId) {
      // ghi trước khi dừng: đóng app giữa chừng thì mở lại vẫn không tự chạy
      if (state) saveJob(config.jobsDir, { ...state, paused: true, lastError: null });
      else setPendingPaused(config.jobsDir, taskId, true);
      controllerFor(taskId).abort();
      return { ok: true };
    }
    if (waiting.some((job) => job.taskId === taskId && !job.resume)) {
      setPendingPaused(config.jobsDir, taskId, true);
      controllerFor(taskId).abort(); // chữ của sách còn trong PDF: tới lượt, pipeline lấy chữ rồi mới dừng
      return { ok: true };
    }
    return pauseIdle(state, deps);
  }

  /** "Chạy tiếp" sách mới chưa tới lượt: bỏ lệnh tạm dừng. false = không phải trường hợp này. */
  function undo(taskId) {
    const undone = jobs.snapshot().waiting.some((job) => job.taskId === taskId) && isPausing(taskId) && release(taskId);
    if (undone) setPendingPaused(config.jobsDir, taskId, false);
    return undone;
  }

  return { signalFor, isPausing, release, pause, undo };
}

module.exports = { createPauser };
