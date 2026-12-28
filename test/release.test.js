'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const { scripts } = JSON.parse(read('package.json'));

test('TC-25, TC-28: bộ cài có đủ code, tắt asar, không kèm .env và __pycache__', () => {
  const yml = read('electron-builder.yml');
  for (const f of ['main.js', 'preload.js', 'src/**/*', 'renderer/**/*', 'python/**/*', 'package.json', "'!**/.env*'", "'!**/__pycache__/**'"]) {
    assert.ok(yml.includes(`  - ${f}\n`) || yml.includes(`  - ${f}\r\n`), f);
  }
  assert.match(yml, /^asar: false\r?$/m);
  assert.match(yml, /^appId: me\.xvibe\.sbok-worker\r?$/m);
  assert.doesNotMatch(yml, /^productName:/m);
});

test('TC-25, TC-27: workflow so tag trước khi tạo Release, ghim công cụ đóng gói, không gọi subswap', () => {
  const yml = read('.github/workflows/release.yml');
  const compare = yml.indexOf('"$GITHUB_REF_NAME" = "$VERSION"');
  assert.ok(compare > 0 && compare < yml.indexOf('gh release create'));
  assert.match(yml.slice(compare, yml.indexOf('gh release create')), /exit 1/);
  assert.match(yml, /electron-builder@\d+\.\d+\.\d+ --win --publish always/);
  assert.match(yml, /gh release edit .*--draft=false --latest/);
  assert.doesNotMatch(yml, /subswap|code\.tgz/);
});

test('TC-42: lệnh dist không đẩy lên GitHub, cùng phiên bản công cụ đóng gói với workflow', () => {
  const [tool] = read('.github/workflows/release.yml').match(/electron-builder@\d+\.\d+\.\d+/);
  assert.strictEqual(scripts.dist, `npx --yes ${tool} --win --publish never`);
});

test('AC-11: mọi gói tải về trong package-lock.json đều có mã kiểm toàn vẹn', () => {
  const { packages } = JSON.parse(read('package-lock.json'));
  const missing = Object.keys(packages).filter((k) => packages[k].resolved && !packages[k].integrity);
  assert.deepStrictEqual(missing, []);
});

/** Repo git tạm có remote tạm, dùng đúng các lệnh phát hành của app; chỉ thay lệnh test. */
function tempRepo(testScript) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sbok-release-')));
  const cwd = path.join(root, 'app');
  fs.mkdirSync(cwd);
  // Bỏ biến npm_*, GIT_* của tiến trình cha: không thì lệnh có thể chạy nhầm vào repo thật
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(npm_|git_|init_cwd$)/i.test(k)));
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: path.join(root, 'none'), GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
  });
  const run = (cmd) => execSync(cmd, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim();
  const pkg = { name: 'tam', version: '1.0.0', private: true, scripts: { ...scripts, test: testScript } };
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify(pkg, null, 2));
  run('git init --bare ../remote.git');
  run('git init');
  run('git remote add origin ../remote.git');
  run('git add .');
  run('git commit -m init');
  assert.strictEqual(run('npm prefix').toLowerCase(), cwd.toLowerCase());
  return {
    cwd, run,
    version: () => JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).version,
    remoteRefs: () => run('git ls-remote origin'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }),
  };
}

test('TC-30: release:patch tăng phiên bản, đẩy commit và tag cùng lúc', () => {
  for (const kind of ['patch', 'minor', 'major']) {
    assert.strictEqual(scripts[`release:${kind}`], `npm version ${kind} && npm run release:publish`);
  }
  const repo = tempRepo('node -e ""');
  try {
    repo.run('npm run release:patch');
    assert.strictEqual(repo.version(), '1.0.1');
    assert.match(repo.remoteRefs(), /refs\/heads\//);
    assert.match(repo.remoteRefs(), /refs\/tags\/v1\.0\.1/);
  } finally {
    repo.cleanup();
  }
});

test('TC-32: còn file sửa dở hoặc test đỏ thì lệnh dừng, không đổi phiên bản, không đẩy gì', () => {
  for (const dirty of [true, false]) {
    const repo = tempRepo(dirty ? 'node -e ""' : 'node -e "process.exit(1)"');
    try {
      if (dirty) fs.appendFileSync(path.join(repo.cwd, 'package.json'), '\n');
      assert.throws(() => repo.run('npm run release:patch'));
      assert.strictEqual(repo.version(), '1.0.0');
      assert.strictEqual(repo.run('git tag'), '');
      assert.strictEqual(repo.remoteRefs(), '');
    } finally {
      repo.cleanup();
    }
  }
});
