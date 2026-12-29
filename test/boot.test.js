'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repo = path.join(__dirname, '..');

/** App đã cài 1.0.4 với electron giả, chạy boot.js thật trong tiến trình riêng. */
function setup(t, { packaged = true, lock = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbok-boot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const pkg = (version) => JSON.stringify({ version, dependencies: {} });
  for (const file of ['boot.js', 'src/codeUpdate.js']) write(`app/${file}`, fs.readFileSync(path.join(repo, file)));
  write('app/package.json', pkg('1.0.4'));
  write('app/main.js', "console.log('chạy bộ cài')");
  write('app/node_modules/electron/index.js', `exports.app = {
    isPackaged: ${packaged}, requestSingleInstanceLock: () => ${lock}, getPath: () => ${JSON.stringify(dir)} };`);
  return {
    addCode: (version, main) => {
      write(`code/${version}/package.json`, pkg(version));
      write(`code/${version}/main.js`, main);
    },
    has: (version) => fs.existsSync(path.join(dir, 'code', version)),
    boot: () => {
      const r = spawnSync(process.execPath, [path.join(dir, 'app', 'boot.js')], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr);
      return r.stdout.trim();
    },
  };
}

test('chưa tải gói code thì chạy code của bộ cài', (t) => {
  assert.strictEqual(setup(t).boot(), 'chạy bộ cài');
});

test('TC-11: mở app thì chạy code đã tải mới nhất, dùng được thư viện của app', (t) => {
  const s = setup(t);
  s.addCode('1.0.9', "console.log('chạy 1.0.9')");
  s.addCode('1.0.10', "require('electron'); console.log('chạy 1.0.10')");
  assert.strictEqual(s.boot(), 'chạy 1.0.10');
  assert.strictEqual(s.boot(), 'chạy 1.0.10', 'mở lại lần nữa vẫn được');
});

test('TC-13: code mới ném lỗi khi nạp thì xoá nó và chạy code của bộ cài', (t) => {
  const s = setup(t);
  s.addCode('1.0.5', "throw new Error('hỏng')");
  assert.strictEqual(s.boot(), 'chạy bộ cài');
  assert.strictEqual(s.has('1.0.5'), false);
});

test('mở app lần hai khi app đang chạy thì không dọn code đang dùng', (t) => {
  const s = setup(t, { lock: false });
  s.addCode('1.0.5', '');
  s.addCode('1.0.6', '');
  s.boot();
  assert.ok(s.has('1.0.5') && s.has('1.0.6'));
});

test('chạy từ mã nguồn thì bỏ qua code đã tải', (t) => {
  const s = setup(t, { packaged: false });
  s.addCode('1.0.5', "console.log('chạy 1.0.5')");
  assert.strictEqual(s.boot(), 'chạy bộ cài');
});
