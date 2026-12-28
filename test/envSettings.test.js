'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseEnv } = require('util');
const { ENV_FIELDS, createEnvController, resolveEnv, validateEnv } = require('../src/envSettings');
const { loadConfig } = require('../src/config');
const { readSettings, writeSettings } = require('../src/settings');

const NAMES = ENV_FIELDS.map((f) => f.name);
const SECRETS = ENV_FIELDS.filter((f) => f.secret).map((f) => f.name);
const sample = (name) => `mau-${name.toLowerCase()}`;
// .env đủ ô bắt buộc và mọi ô bí mật
const ENV = { ...Object.fromEntries(SECRETS.map((n) => [n, sample(n)])), R2_ENDPOINT: 'https://r2.example.com', R2_BUCKET: 'b' };
const flip = (buf) => Buffer.from([...buf].map((b) => b ^ 0x5a));
const fakeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => flip(Buffer.from(s)),
  decryptString: (b) => flip(b).toString(),
};

function setup({ env = ENV, safeStorage = fakeStorage } = {}) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sbok-envset-')), 'settings.json');
  writeSettings(file, { dataDir: 'D:\\sbok', tts: { speed: 1 }, split: { mode: 'llm' } });
  const logs = [];
  const ctl = createEnvController({ settingsFile: () => file, safeStorage, env, log: (l) => logs.push(l) });
  const values = Object.fromEntries(ctl.get().map((f) => [f.name, f.value]));
  return { file, ctl, logs, values, effective: (e = {}) => resolveEnv(readSettings(file), e, safeStorage, (l) => logs.push(l)) };
}
const errorsOf = (patch, clear) => validateEnv({ values: patch, clear }, { ...ENV, ...patch }).errors || {};
const base = { R2_ENDPOINT: ENV.R2_ENDPOINT, R2_BUCKET: 'b' };
const errOf = (name, v) => errorsOf({ ...base, [name]: v })[name];

test('TC-1: mọi biến trong .env.example có ô trên app; đủ 13 ô, 4 nhóm', () => {
  const example = Object.keys(parseEnv(fs.readFileSync(path.join(__dirname, '..', '.env.example'), 'utf8')));
  const existing = ['VIENEU_MODEL', 'SBOK_TTS_SPEED', 'SBOK_TTS_PAUSE_MS', 'SBOK_TTS_VOICE', 'SBOK_MP3_BITRATE',
    'SBOK_SPLIT_MODE', 'SBOK_LLM_MODEL'];
  assert.deepStrictEqual([...example].sort(), [...NAMES, ...existing].sort());
  assert.strictEqual(NAMES.length, 13);
  assert.strictEqual(new Set(ENV_FIELDS.map((f) => f.group)).size, 4);
});

test('TC-2: app thắng env, env thắng mặc định; mặc định khớp loadConfig', () => {
  const get = (settings, env) => resolveEnv(settings, env, fakeStorage, () => {}).SBOK_WORKER_PORT;
  assert.strictEqual(get({ env: { SBOK_WORKER_PORT: '9001' } }, { SBOK_WORKER_PORT: '9000' }), '9001');
  assert.strictEqual(get({}, { SBOK_WORKER_PORT: '9000' }), '9000');
  assert.strictEqual(get({}, {}), '7860');
  assert.deepStrictEqual(loadConfig(resolveEnv({}, {}, fakeStorage, () => {}), 'w'), loadConfig({}, 'w'));
});

test('TC-3: màn hình và log không có giá trị bí mật, chỉ có cờ đã có', () => {
  const { ctl, logs, values } = setup();
  const out = JSON.stringify([ctl.get(), ctl.save({ values, clear: [] }), ctl.get(), logs]);
  for (const n of SECRETS) assert.ok(!out.includes(sample(n)), n);
  assert.ok(ctl.get().filter((f) => f.secret).every((f) => f.has && f.value === ''));
  assert.ok(setup({ env: {} }).ctl.get().filter((f) => f.secret).every((f) => !f.has));
});

test('TC-4, TC-13: lưu một lần rồi bỏ .env vẫn đủ; settings.json không có bí mật, giữ mục khác', () => {
  const { file, ctl, values, effective } = setup();
  assert.deepStrictEqual(ctl.save({ values: { ...values, SBOK_WORKER_PORT: ' 8000 ' }, clear: [] }), { ok: true });
  const after = effective({});
  for (const n of SECRETS) assert.strictEqual(after[n], sample(n));
  assert.strictEqual(after.SBOK_WORKER_PORT, '8000');
  assert.strictEqual(after.R2_BUCKET, 'b');
  const raw = fs.readFileSync(file, 'utf8');
  for (const n of SECRETS) assert.ok(!raw.includes(sample(n)), n);
  const { dataDir, tts, split } = readSettings(file);
  assert.deepStrictEqual({ dataDir, tts, split }, { dataDir: 'D:\\sbok', tts: { speed: 1 }, split: { mode: 'llm' } });
});

test('TC-5, TC-6, TC-10: cổng 1–65535, hai cổng khác nhau, để trống dùng mặc định', () => {
  for (const v of ['0', '65536', '1.5', 'abc', '-1']) assert.ok(errOf('SBOK_WORKER_PORT', v), v);
  for (const v of ['1', '65535']) assert.strictEqual(errOf('SBOK_WORKER_PORT', v), undefined, v);
  assert.ok(errOf('SBOK_WORKER_PORT', '20241') === undefined && errorsOf({ ...base, SBOK_WORKER_PORT: '20241' }).CLOUDFLARED_METRICS_PORT);
  const { value } = validateEnv({ values: { ...base, SBOK_WORKER_PORT: '', SBOK_BACKEND_URL: ' ' }, clear: [] }, ENV);
  assert.strictEqual(value.SBOK_WORKER_PORT, '7860');
  assert.strictEqual(value.SBOK_BACKEND_URL, 'https://sbok.xvibe.me/api/sbok');
});

test('TC-7: URL http/https; R2 chỉ https', () => {
  for (const v of ['ftp://a.com', 'abc', 'http://', 'http://a b']) assert.ok(errOf('SBOK_BACKEND_URL', v), v);
  assert.strictEqual(errOf('SBOK_BACKEND_URL', 'http://localhost:2040'), undefined);
  assert.ok(errOf('R2_ENDPOINT', 'http://r2.example.com'));
  assert.strictEqual(errOf('R2_ENDPOINT', 'https://r2.example.com'), undefined);
});

test('TC-8: thiếu từng ô bắt buộc thì lỗi đúng ô, settings.json không đổi', () => {
  const required = ENV_FIELDS.filter((f) => f.required).map((f) => f.name);
  assert.strictEqual(required.length, 5);
  for (const name of required) {
    const { file, ctl, values } = setup({ env: { ...ENV, [name]: '' } });
    const before = fs.readFileSync(file, 'utf8');
    const r = ctl.save({ values, clear: [] });
    assert.deepStrictEqual([r.ok, Object.keys(r.errors)], [false, [name]]);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
  }
});

test('TC-9: đĩa trống lớn hơn 0, tối đa 1000', () => {
  for (const v of ['0', '-1', '1001', 'abc']) assert.ok(errOf('SBOK_MIN_FREE_GB', v), v);
  for (const v of ['0.5', '1000']) assert.strictEqual(errOf('SBOK_MIN_FREE_GB', v), undefined, v);
});

test('TC-11: bí mật trống giữ giá trị cũ, nhập mới thì thay; xoá token tunnel thắng .env', () => {
  const { ctl, values, effective } = setup();
  assert.ok(ctl.save({ values: { ...values, SBOK_ADMIN_API_KEY: 'moi' }, clear: ['CLOUDFLARE_TUNNEL_TOKEN'] }).ok);
  const after = effective(ENV);
  assert.strictEqual(after.SBOK_ADMIN_API_KEY, 'moi');
  assert.strictEqual(after.SBOK_WORKER_TOKEN, sample('SBOK_WORKER_TOKEN'));
  assert.strictEqual(loadConfig({ ...ENV, ...after }, 'w').tunnelToken, '');
});

test('TC-12: xoá token worker thì báo bắt buộc', () => {
  assert.deepStrictEqual(Object.keys(errorsOf(base, ['SBOK_WORKER_TOKEN'])), ['SBOK_WORKER_TOKEN']);
});

test('TC-14: Windows không mã hoá được thì báo lỗi, không ghi file', () => {
  const { file, ctl, values } = setup({ safeStorage: { ...fakeStorage, isEncryptionAvailable: () => false } });
  const before = fs.readFileSync(file, 'utf8');
  const r = ctl.save({ values, clear: [] });
  assert.ok(!r.ok && r.error);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
});

test('TC-15: không giải mã được thì dùng env, log tên biến', () => {
  const broken = { ...fakeStorage, decryptString: () => { throw new Error('hỏng'); } };
  const logs = [];
  const v = resolveEnv({ envSecret: { R2_ACCESS_KEY_ID: 'eA==' } }, ENV, broken, (l) => logs.push(l));
  assert.strictEqual(v.R2_ACCESS_KEY_ID, sample('R2_ACCESS_KEY_ID'));
  assert.strictEqual(logs.length, 1);
  assert.ok(logs[0].includes('R2_ACCESS_KEY_ID') && !logs[0].includes(sample('R2_ACCESS_KEY_ID')));
});
