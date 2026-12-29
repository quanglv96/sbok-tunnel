'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { newer, sameShell, pickCode, linkModules, codeUrl, downloadCode } = require('../src/codeUpdate');

const repo = path.join(__dirname, '..');
const YML = 'owner: acme\nrepo: sbok-tunnel\nprovider: github\nupdaterCacheDirName: sbok-tunnel-updater\n';
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
// Test chạy bằng Node nên không có process.versions.electron: package.json mẫu cũng không khai electron
const shell = { version: '1.0.4', dependencies: { a: '^1.0.0' } };

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbok-code-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function addCode(root, name, pkg = { ...shell, version: name }) {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, name, 'package.json'), typeof pkg === 'string' ? pkg : JSON.stringify(pkg));
}

/** Gói code.tgz thật chứa package.json đã cho. */
function tgz(dir, pkg) {
  addCode(dir, 'pack', pkg);
  execFileSync(TAR, ['-czf', '../code.tgz', 'package.json'], { cwd: path.join(dir, 'pack') });
  return fs.readFileSync(path.join(dir, 'code.tgz'));
}

async function run(t, fetch) {
  const dir = tempDir(t);
  const root = path.join(dir, 'code');
  const updateYml = path.join(dir, 'app-update.yml');
  fs.writeFileSync(updateYml, YML);
  const logs = [];
  const ok = await downloadCode({ version: '1.0.5', root, shell, updateYml, fetch: fetch(dir), log: (l) => logs.push(l) });
  return { ok, root, logs, left: fs.readdirSync(root) };
}
const reply = (body) => async () => ({ ok: true, arrayBuffer: async () => body });

test('so phiên bản theo số, không theo chữ', () => {
  assert.strictEqual(newer('1.0.10', '1.0.9'), true);
  assert.strictEqual(newer('1.0.9', '1.0.10'), false);
  assert.strictEqual(newer('2.0.0', '1.9.9'), true);
  assert.strictEqual(newer('1.0.4', '1.0.4'), false);
});

test('TC-3, TC-4: chỉ cần bộ cài khi đổi dependencies hoặc số chính Electron', () => {
  const pkg = { dependencies: { a: '^1.0.0' }, devDependencies: { electron: '^33.4.0' } };
  assert.strictEqual(sameShell(pkg, shell, '33.2.0'), true);
  assert.strictEqual(sameShell({ ...pkg, devDependencies: { electron: '^34.0.0' } }, shell, '33.2.0'), false);
  assert.strictEqual(sameShell({ ...pkg, dependencies: { a: '^2.0.0' } }, shell, '33.2.0'), false);
});

test('địa chỉ gói code lấy owner, repo từ app-update.yml', () => {
  assert.strictEqual(codeUrl(YML, '1.0.5'), 'https://github.com/acme/sbok-tunnel/releases/download/v1.0.5/code.tgz');
});

test('TC-1: gói hợp lệ thì có đúng thư mục phiên bản, không còn file tạm', async (t) => {
  let called;
  const r = await run(t, (dir) => async (url, options) => {
    called = { url, options };
    return reply(tgz(dir, { ...shell, version: '1.0.5' }))();
  });
  assert.strictEqual(r.ok, true, r.logs.join());
  assert.strictEqual(called.url, codeUrl(YML, '1.0.5'));
  assert.ok(called.options.signal instanceof AbortSignal, 'tải phải có giới hạn giờ');
  assert.deepStrictEqual(r.left, ['1.0.5']);
  assert.deepStrictEqual(fs.readdirSync(path.join(r.root, '1.0.5')), ['package.json']);
  assert.strictEqual(pickCode(r.root, shell), path.join(r.root, '1.0.5'));
});

const failures = {
  'TC-3: đổi thư viện': (dir) => reply(tgz(dir, { version: '1.0.5', dependencies: { a: '^2.0.0' } })),
  'phiên bản trong gói khác bản cần tải': (dir) => reply(tgz(dir, { ...shell, version: '1.0.6' })),
  'TC-5: thiếu code.tgz (404)': () => async () => ({ ok: false, status: 404 }),
  'TC-6: mất mạng': () => async () => { throw new Error('net::ERR_CONNECTION_RESET'); },
  'TC-6: đứt hoặc quá giờ giữa chừng': () => async () => ({
    ok: true, arrayBuffer: async () => { throw new DOMException('timeout', 'TimeoutError'); },
  }),
  'TC-7: gói hỏng': () => reply(Buffer.from('không phải tgz')),
};
for (const [name, fetch] of Object.entries(failures)) {
  test(`${name} → không dùng gói code, không để lại gì`, async (t) => {
    const r = await run(t, fetch);
    assert.strictEqual(r.ok, false);
    assert.deepStrictEqual(r.left, []);
    assert.strictEqual(r.logs.length, 1);
  });
}

test('số phiên bản lạ thì từ chối, không tạo thư mục', async (t) => {
  const root = path.join(tempDir(t), 'code');
  assert.strictEqual(await downloadCode({ version: '../1.0.5', root }), false);
  assert.strictEqual(fs.existsSync(root), false);
});

test('TC-8, TC-11, TC-14: chọn bản mới nhất hợp lệ, dọn bản dở dang, hỏng và cũ', (t) => {
  const root = tempDir(t);
  for (const v of ['1.0.9', '1.0.10']) addCode(root, v);
  addCode(root, '1.0.11.tmp', { ...shell, version: '1.0.11' });
  addCode(root, '1.0.12', '{hỏng');
  addCode(root, '1.0.13', { ...shell, version: '1.0.3' });
  addCode(root, '1.0.14', { version: '1.0.14', dependencies: {} });
  assert.strictEqual(pickCode(root, shell), path.join(root, '1.0.10'));
  assert.deepStrictEqual(fs.readdirSync(root), ['1.0.10']);
});

test('TC-12: bộ cài mới hơn thì dùng bộ cài và dọn code cũ; chưa tải gì thì null', (t) => {
  const root = tempDir(t);
  addCode(root, '1.0.10');
  assert.strictEqual(pickCode(root, { ...shell, version: '1.1.0' }), null);
  assert.deepStrictEqual(fs.readdirSync(root), []);
  assert.strictEqual(pickCode(path.join(root, 'chưa có'), shell), null);
});

test('TC-16: code tải về require và import() được thư viện của app', async (t) => {
  const root = tempDir(t);
  addCode(root, '1.0.5');
  linkModules(root, path.join(repo, 'node_modules'));
  const probe = path.join(root, '1.0.5', 'probe.js');
  fs.writeFileSync(probe, "module.exports = { s3: require('@aws-sdk/client-s3'), pdf: import('pdfjs-dist/legacy/build/pdf.mjs') };");
  const { s3, pdf } = require(probe);
  assert.strictEqual(typeof s3.S3Client, 'function');
  assert.strictEqual(typeof (await pdf).getDocument, 'function');
});

test('TC-17: dọn code cũ và tạo lại liên kết không đụng tới thư viện của app', (t) => {
  const dir = tempDir(t);
  const root = path.join(dir, 'code');
  const modules = path.join(dir, 'app', 'node_modules');
  addCode(modules, 'lib');
  addCode(root, '1.0.3');
  linkModules(root, modules);
  pickCode(root, shell);
  linkModules(root, modules);
  assert.deepStrictEqual(fs.readdirSync(root), ['node_modules']);
  assert.ok(fs.existsSync(path.join(root, 'node_modules', 'lib', 'package.json')));
  assert.ok(fs.existsSync(path.join(modules, 'lib', 'package.json')));
});

test('TC-18: code.tgz có đủ file code của bộ cài và được đưa lên trước khi công khai release', () => {
  const builder = fs.readFileSync(path.join(repo, 'electron-builder.yml'), 'utf8');
  const release = fs.readFileSync(path.join(repo, '.github', 'workflows', 'release.yml'), 'utf8');
  const files = [...builder.matchAll(/^ {2}- ([^'\s]+)$/gm)].map((m) => m[1].replace('/**/*', ''));
  const packed = release.match(/tar -czf code\.tgz (.+)/)[1].trim().split(' ');
  assert.ok(files.includes('boot.js'));
  assert.deepStrictEqual(packed.sort(), files.filter((f) => f !== 'boot.js').sort());
  assert.ok(release.indexOf('gh release upload') < release.indexOf('--draft=false'));
  assert.strictEqual(require('../package.json').main, 'boot.js');
});
