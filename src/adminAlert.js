'use strict';

const os = require('os');

const cut = (v, n) => (v == null ? null : String(v).slice(0, n));

/**
 * Gửi một tin tới admin-service. Thiếu cấu hình, HTTP lỗi, timeout → chỉ log, không ném, không thử lại (BR-10).
 * `prefix`: đầu dòng log; `what`: loại lỗi ghi khi gửi xong. Trả true nếu admin-service nhận.
 */
async function postAlert(config, { path, body, prefix, what }, { log = console.log, fetchFn = fetch, timeoutMs = 10_000 } = {}) {
  if (!config.adminAlertUrl || !config.adminApiKey) {
    log(`${prefix}: chưa cấu hình SBOK_ADMIN_ALERT_URL/SBOK_ADMIN_API_KEY, bỏ qua báo admin`);
    return false;
  }
  // Kong đổi /api/admin thành /api của admin-service; gọi thẳng (local, Docker) thì path là /api
  const api = config.adminAlertUrl.endsWith('/api/admin') ? config.adminAlertUrl : `${config.adminAlertUrl}/api`;
  try {
    const res = await fetchFn(`${api}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-API-Key': config.adminApiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      log(`${prefix}: báo admin lỗi HTTP ${res.status}`);
      return false;
    }
    log(`${prefix}: đã báo admin ${what} (HTTP ${res.status})`);
    return true;
  } catch (err) {
    // BR-14: "fetch failed" không đủ để tìm lỗi → kèm mã gốc (ECONNREFUSED, UND_ERR_CONNECT_TIMEOUT…)
    const code = err.code || (err.cause && err.cause.code);
    log(`${prefix}: báo admin lỗi (${err.message}${code ? ` ${code}` : ''})`);
    return false;
  }
}

/** FEAT-007 (BR-9…BR-11): báo admin-service khi tách chương LLM lỗi hẳn. Payload không chứa nội dung sách. */
async function notifyChapterSplitFailed(config, payload, options) {
  const body = {
    taskId: cut(payload.taskId, 100),
    bookTitle: cut(payload.bookTitle, 500),
    model: cut(payload.model, 100),
    attempts: payload.attempts,
    error: cut(payload.error, 2000),
    host: cut(payload.host, 200),
    occurredAt: payload.occurredAt,
  };
  return postAlert(config,
    { path: '/alerts/chapter-split', body, prefix: `Task ${payload.taskId}`, what: 'tách chương LLM lỗi' }, options);
}

/** FEAT-048: báo sách dừng (có `taskId`, `bookTitle`) hoặc máy xử lý hỏng; `title` là loại lỗi. */
async function notifyWorkerError(config, { title, taskId, bookTitle, error }, options) {
  const body = {
    title: cut(title, 200),
    taskId: cut(taskId, 100),
    bookTitle: cut(bookTitle, 500),
    error: cut(error, 2000),
    host: cut(os.hostname(), 200),
    occurredAt: new Date().toISOString(),
  };
  return postAlert(config,
    { path: '/alerts/worker', body, prefix: taskId ? `Task ${taskId}` : 'SBOK Worker', what: `"${title}"` }, options);
}

module.exports = { notifyChapterSplitFailed, notifyWorkerError };
