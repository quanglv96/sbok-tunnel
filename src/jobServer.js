'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { TASK_ID, removePending, savePending } = require('./pendingJobs');

const MAX_PDF_BYTES = 50 * 1024 * 1024;

function tokenOk(expected, actual) {
  if (!expected || typeof actual !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Hàng đợi job, chạy tuần tự. BUG-009: môi trường chưa đạt thì giữ job (không mất lượt đọc tiếp); đạt rồi main gọi `drain`. */
function createJobQueue({ isReady, runJob, log }) {
  const queue = [];
  let busy = false;
  let current = null;

  function enqueue(job) {
    queue.push(job);
    if (!isReady()) log(`Task ${job.taskId}: chờ môi trường sẵn sàng rồi mới chạy`);
    drain();
  }

  async function drain() {
    if (busy) return;
    busy = true;
    while (queue.length && isReady()) {
      const job = queue.shift();
      current = job;
      await runJob(job).catch((err) => log(`Job ${job.taskId} lỗi: ${err.message}`));
      current = null;
    }
    busy = false;
  }

  /** FEAT-050: bỏ một job đang chờ; không đụng job đang chạy. */
  function remove(taskId) {
    const i = queue.findIndex((job) => job.taskId === taskId);
    if (i >= 0) queue.splice(i, 1);
  }

  return {
    enqueue,
    drain,
    remove,
    nextPosition: () => queue.length + 1,
    /** #208: có job đang chạy (chặn "Nghe thử", khởi động lại, cài bản mới). Job chờ đã lưu trên máy, mở lại app là nạp lại. */
    isBusy: () => busy,
    /** FEAT-048: job đang chạy (null nếu không có) và các job đang chờ, mỗi job { taskId, fileName? }. */
    snapshot: () => ({ running: current, waiting: [...queue] }),
  };
}

/**
 * BUG-012: ghi PDF vào `.part`, đủ mới đổi tên thành `.pdf` và lưu file chờ. Trả Promise { status, size }:
 * 202 đã lưu, 400 file rỗng/quá lớn/gửi dở, 500 không ghi được.
 */
function receivePdf(req, jobsDir, job, log) {
  try {
    fs.mkdirSync(jobsDir, { recursive: true });
  } catch (err) {
    log(`Task ${job.taskId}: không tạo được thư mục lưu sách: ${err.message}`);
    req.resume(); // đọc bỏ file để web nhận được mã 500
    return Promise.resolve({ status: 500, size: 0 });
  }
  const partPath = `${job.pdfPath}.part`;
  const out = fs.createWriteStream(partPath);
  let size = 0;
  let writeError = null;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_PDF_BYTES) {
      req.destroy();
      out.destroy();
    }
  });
  req.on('close', () => { if (!req.complete) out.destroy(); }); // web ngắt giữa chừng
  req.pipe(out);
  out.on('error', (err) => {
    writeError = err;
    req.resume(); // đọc bỏ phần còn lại để web nhận được mã 500
  });

  function save() {
    try {
      if (writeError) throw writeError;
      if (!out.writableFinished || size === 0 || size > MAX_PDF_BYTES) {
        fs.rmSync(partPath, { force: true });
        return 400;
      }
      fs.renameSync(partPath, job.pdfPath);
      savePending(jobsDir, job);
      return 202;
    } catch (err) {
      log(`Task ${job.taskId}: không lưu được sách vào hàng chờ: ${err.message}`);
      fs.rmSync(partPath, { force: true });
      removePending(job.pdfPath);
      return 500;
    }
  }
  // 'close' chứ không phải 'finish': file đã đóng, ghi đủ hay dở đều đi qua đây
  return new Promise((resolve) => { out.on('close', () => resolve({ status: save(), size })); });
}

/**
 * HTTP local (expose qua Cloudflare Tunnel): GET /health cho heartbeat, POST /jobs nhận PDF (raw body),
 * POST /chapters/upload?taskId=&index= yêu cầu đẩy MP3 chương lên R2 (BR-19, chạy ngoài hàng đợi TTS). Mọi request
 * cần X-Worker-Token. Job (kể cả lượt đọc tiếp – `enqueue`) chạy tuần tự (1 GPU/CPU cho TTS).
 * `onQueued(job, position)`: sau 202 báo backend QUEUED (916-dev); lỗi bỏ qua, job vẫn vào hàng đợi.
 * `canAccept()`: có nhận file mới không (BUG-012: đang "Kiểm tra lại" vẫn nhận); `isReady()`: có chạy sách không.
 */
function createJobServer(config, {
  isReady, canAccept = isReady, runJob, onQueued = () => {}, onUpload = () => {}, log = console.log,
}) {
  const { enqueue, drain, remove, isBusy, nextPosition, snapshot } = createJobQueue({ isReady, runJob, log });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    // FEAT-043: Cloudflare giữ nguyên tiền tố /sbok khi chuyển tiếp; bỏ một lần, riêng /sbok là xem trạng thái
    const route = url.pathname.replace(/^\/sbok\/?$/, '/health').replace(/^\/sbok(?=\/)/, '');
    // BR-22: một dòng mỗi request, không token/query/body; heartbeat /health OK thì không log (15 s một lần)
    res.on('finish', () => {
      if (url.pathname.endsWith('/health') && res.statusCode < 400) return;
      const id = url.searchParams.get('taskId') || '';
      log(`${req.method} ${url.pathname}${TASK_ID.test(id) ? ` task ${id}` : ''} → ${res.statusCode}`);
    });
    if (!tokenOk(config.workerToken, req.headers['x-worker-token'])) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === 'GET' && route === '/health') {
      res.writeHead(canAccept() ? 200 : 503).end();
      return;
    }
    if (req.method === 'POST' && route === '/chapters/upload') {
      const id = url.searchParams.get('taskId') || '';
      const index = url.searchParams.get('index') || '';
      if (!TASK_ID.test(id) || !/^\d{1,6}$/.test(index)) {
        res.writeHead(400).end();
        return;
      }
      res.writeHead(202).end();
      Promise.resolve().then(() => onUpload(id, Number(index)))
        .catch((err) => log(`Đẩy chương ${id}/${index} lỗi: ${err.message}`));
      return;
    }
    if (req.method !== 'POST' || route !== '/jobs') {
      res.writeHead(404).end();
      return;
    }
    const taskId = url.searchParams.get('taskId') || '';
    if (!TASK_ID.test(taskId) || !canAccept()) {
      res.writeHead(canAccept() ? 400 : 503).end();
      return;
    }
    const pdfPath = path.join(config.jobsDir, `${taskId}.pdf`);
    const job = { taskId, pdfPath, fileName: (url.searchParams.get('fileName') || 'book.pdf').slice(0, 255) };
    receivePdf(req, config.jobsDir, job, log).then(({ status, size }) => {
      res.writeHead(status).end();
      if (status !== 202) return;
      const position = nextPosition();
      log(`Nhận job ${taskId} (${size} B), hàng đợi ${position}`);
      // báo QUEUED xong mới cho chạy, để sự kiện không đến sau VERIFYING
      Promise.resolve().then(() => onQueued(job, position)).catch(() => {}).then(() => enqueue(job));
    });
  });

  return {
    listen: () => new Promise((resolve) => server.listen(config.port, '127.0.0.1', resolve)),
    close: () => {
      server.close();
      server.closeAllConnections();
    },
    enqueue,
    drain, remove,
    isBusy, snapshot,
  };
}

module.exports = { TASK_ID, createJobServer, tokenOk };
