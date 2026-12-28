'use strict';

const { readSettings, writeSettings } = require('./settings');

/** FEAT-041: 13 ô cấu hình kết nối; màn hình dựng form từ danh sách này. `type` = cách kiểm (BR-6). */
const ENV_FIELDS = [
  { name: 'SBOK_WORKER_PORT', label: 'Cổng', group: 'Máy xử lý', type: 'port', default: '7860' },
  { name: 'SBOK_WORKER_TOKEN', label: 'Token worker', group: 'Máy xử lý', secret: true, required: true, default: '',
    note: 'Phải trùng SBOK_WORKER_TOKEN của sbok-service; đổi thì đổi cả hai bên' },
  { name: 'SBOK_BACKEND_URL', label: 'URL backend', group: 'Máy xử lý', type: 'url', default: 'https://sbok.xvibe.me/api/sbok' },
  { name: 'SBOK_MIN_FREE_GB', label: 'Đĩa trống tối thiểu (GB)', group: 'Máy xử lý', type: 'gb', default: '5' },
  { name: 'CLOUDFLARE_TUNNEL_TOKEN', label: 'Token tunnel', group: 'Cloudflare Tunnel', secret: true, default: '',
    note: 'Không có token = chạy local, không cần cloudflared' },
  { name: 'CLOUDFLARED_PATH', label: 'Đường dẫn cloudflared', group: 'Cloudflare Tunnel', default: 'cloudflared' },
  { name: 'CLOUDFLARED_METRICS_PORT', label: 'Cổng metrics', group: 'Cloudflare Tunnel', type: 'port', default: '20241' },
  { name: 'R2_ENDPOINT', label: 'Endpoint', group: 'Cloudflare R2', type: 'https', required: true, default: '' },
  { name: 'R2_BUCKET', label: 'Bucket', group: 'Cloudflare R2', required: true, default: '' },
  { name: 'R2_ACCESS_KEY_ID', label: 'Access key ID', group: 'Cloudflare R2', secret: true, required: true, default: '' },
  { name: 'R2_SECRET_ACCESS_KEY', label: 'Secret access key', group: 'Cloudflare R2', secret: true, required: true, default: '' },
  { name: 'SBOK_ADMIN_ALERT_URL', label: 'URL admin', group: 'Cảnh báo admin', type: 'url', default: '',
    note: 'Production: https://admin.xvibe.me/api/admin; admin-service chạy local: http://localhost:2020' },
  { name: 'SBOK_ADMIN_API_KEY', label: 'API key', group: 'Cảnh báo admin', secret: true, default: '' },
];

const CHECKS = {
  port: { ok: (v) => /^\d{1,5}$/.test(v) && Number(v) >= 1 && Number(v) <= 65535, error: 'Cổng phải là số nguyên 1–65535' },
  gb: { ok: (v) => /^\d+(\.\d+)?$/.test(v) && Number(v) > 0 && Number(v) <= 1000, error: 'Phải lớn hơn 0 và tối đa 1000 GB' },
  url: { ok: (v) => /^https?:\/\/\S+$/i.test(v) && URL.canParse(v), error: 'URL phải bắt đầu bằng http:// hoặc https://' },
  https: { ok: (v) => /^https:\/\/\S+$/i.test(v) && URL.canParse(v), error: 'URL phải bắt đầu bằng https://' },
};

/** BR-1: settings.json (`env`, `envSecret` đã mã hoá) → env → mặc định. Giá trị rỗng đã lưu trên app vẫn thắng env. */
function resolveEnv(settings, env, safeStorage, log) {
  const values = {};
  for (const f of ENV_FIELDS) {
    values[f.name] = env[f.name] || f.default;
    const saved = (settings[f.secret ? 'envSecret' : 'env'] || {})[f.name];
    if (typeof saved !== 'string') continue;
    try {
      values[f.name] = f.secret && saved ? safeStorage.decryptString(Buffer.from(saved, 'base64')) : saved;
    } catch {
      log(`[env] Không giải mã được ${f.name}: dùng giá trị trong .env, cần nhập lại trên app`);
    }
  }
  return values;
}

/** Lỗi của một ô, rỗng nếu hợp lệ. */
function fieldError(f, v) {
  if (!v) return f.required ? 'Bắt buộc nhập' : '';
  return f.type && !CHECKS[f.type].ok(v) ? CHECKS[f.type].error : '';
}

const encrypt = (safeStorage, v) => v && safeStorage.encryptString(v).toString('base64');

/** Kiểm `{ values, clear: [tên ô bí mật cần xoá] }` từ màn hình (renderer không được tin). BR-3, BR-5, BR-6. */
function validateEnv(input, current) {
  const { values = {}, clear = [] } = input || {};
  const value = {};
  const errors = {};
  for (const f of ENV_FIELDS) {
    const typed = String(values[f.name] ?? '').trim();
    const kept = f.secret ? current[f.name] : f.default;
    const v = f.secret && clear.includes(f.name) ? '' : typed || kept;
    value[f.name] = v;
    const error = fieldError(f, v);
    if (error) errors[f.name] = error;
  }
  if (!errors.SBOK_WORKER_PORT && !errors.CLOUDFLARED_METRICS_PORT
    && Number(value.SBOK_WORKER_PORT) === Number(value.CLOUDFLARED_METRICS_PORT)) {
    errors.CLOUDFLARED_METRICS_PORT = 'Cổng metrics phải khác cổng máy xử lý';
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, value };
}

/** Xử lý IPC màn cấu hình kết nối ở main process; không bao giờ trả giá trị bí mật ra màn hình (BR-2). */
function createEnvController({ settingsFile, safeStorage, env = process.env, log = console.log }) {
  const current = () => resolveEnv(readSettings(settingsFile()), env, safeStorage, log);
  return {
    get() {
      const values = current();
      return ENV_FIELDS.map((f) => ({ ...f, value: f.secret ? '' : values[f.name], has: Boolean(values[f.name]) }));
    },
    /** Ghi đủ 13 giá trị đang có hiệu lực, nên sau khi lưu không còn phụ thuộc `.env` (AC-3). */
    save(input) {
      const checked = validateEnv(input, current());
      if (!checked.ok) return checked;
      if (!safeStorage.isEncryptionAvailable()) {
        return { ok: false, error: 'Windows không mã hoá được token/khoá nên chưa lưu gì' };
      }
      const saved = { env: {}, envSecret: {} };
      try {
        for (const f of ENV_FIELDS) {
          const v = checked.value[f.name];
          if (f.secret) saved.envSecret[f.name] = encrypt(safeStorage, v);
          else saved.env[f.name] = v;
        }
        writeSettings(settingsFile(), { ...readSettings(settingsFile()), ...saved });
      } catch (err) {
        return { ok: false, error: `Không lưu được: ${err.message}` };
      }
      log('[env] Đã lưu cấu hình kết nối, khởi động lại để áp dụng');
      return { ok: true };
    },
  };
}

module.exports = { ENV_FIELDS, createEnvController, resolveEnv, validateEnv };
