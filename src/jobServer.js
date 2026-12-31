'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const MAX_PDF_BYTES = 50 * 1024 * 1024;
const TASK_ID = /^[0-9a-f-]{36}$/;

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
    /**
     * #208: có job đang chạy hoặc đang chờ (chặn "Nghe thử", khởi động lại, cài bản mới). Không tính lượt đọc tiếp
     * đang chờ môi trường: đã lưu trong job.json, mở lại app là nạp lại.
     */
    isBusy: () => busy || queue.some((job) => !job.resume),
    /** FEAT-048: job đang chạy (null nếu không có) và các job đang chờ, mỗi job { taskId, fileName? }. */
    snapshot: () => ({ running: current, waiting: [...queue] }),
  };
}

/**
 * HTTP local (expose qua Cloudflare Tunnel): GET /health cho heartbeat, POST /jobs nhận PDF (raw body),
 * POST /chapters/upload?taskId=&index= yêu cầu đẩy MP3 chương lên R2 (BR-19, chạy ngoài hàng đợi TTS). Mọi request
 * cần X-Worker-Token. Job (kể cả lượt đọc tiếp – `enqueue`) chạy tuần tự (1 GPU/CPU cho TTS).
 * `onQueued(job, position)`: sau 202 báo backend QUEUED (916-dev); lỗi bỏ qua, job vẫn vào hàng đợi.
 */
function createJobServer(config, { isReady, runJob, onQueued = () => {}, onUpload = () => {}, log = console.log }) {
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
      res.writeHead(isReady() ? 200 : 503).end();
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
    if (!TASK_ID.test(taskId) || !isReady()) {
      res.writeHead(isReady() ? 400 : 503).end();
      return;
    }
    fs.mkdirSync(config.jobsDir, { recursive: true });
    const pdfPath = path.join(config.jobsDir, `${taskId}.pdf`);
    const out = fs.createWriteStream(pdfPath);
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_PDF_BYTES) {
        req.destroy();
        out.destroy();
        fs.rmSync(pdfPath, { force: true });
      }
    });
    req.pipe(out);
    out.on('finish', () => {
      if (size === 0 || size > MAX_PDF_BYTES) {
        fs.rmSync(pdfPath, { force: true });
        res.writeHead(400).end();
        return;
      }
      const job = { taskId, pdfPath, fileName: (url.searchParams.get('fileName') || 'book.pdf').slice(0, 255) };
      const position = nextPosition();
      res.writeHead(202).end();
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
