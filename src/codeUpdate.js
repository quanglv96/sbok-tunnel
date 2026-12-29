'use strict';

/**
 * FEAT-044: cập nhật chỉ phần code. Mỗi bản nằm ở `{userData}/code/{version}`, dùng chung thư viện của app đã cài.
 * `shell` là package.json của bộ cài.
 */
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const execFile = promisify(require('child_process').execFile);

const VERSION = /^\d+\.\d+\.\d+$/;
const TIMEOUT_MS = 60_000;
const TAR = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');

const readPkg = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));

/** Xoá thư mục code; file đang bị khoá thì để lần mở app sau dọn tiếp. */
function removeCode(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    console.error(`[update] Chưa xoá được ${dir}: ${err.message}`);
  }
}

function newer(a, b) {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

/** BR-1. electron-builder bỏ devDependencies khỏi package.json của bộ cài nên so Electron với bản đang chạy. */
function sameShell(pkg, shell, electron = process.versions.electron) {
  return JSON.stringify(pkg.dependencies) === JSON.stringify(shell.dependencies)
    && pkg.devDependencies?.electron?.match(/\d+/)?.[0] === electron?.split('.')[0];
}

/** Thư mục code mới nhất chạy được với bộ cài, hoặc null; xoá các bản còn lại. */
function pickCode(root, shell) {
  const names = fs.existsSync(root) ? fs.readdirSync(root).filter((n) => n !== 'node_modules') : [];
  let best = null;
  for (const name of names.filter((n) => VERSION.test(n))) {
    try {
      const pkg = readPkg(path.join(root, name));
      if (pkg.version === name && sameShell(pkg, shell) && newer(name, best || shell.version)) best = name;
    } catch (err) {
      console.error(`[update] Bỏ qua code ${name}: ${err.message}`);
    }
  }
  names.filter((n) => n !== best).forEach((n) => removeCode(path.join(root, n)));
  return best && path.join(root, best);
}

/** Junction vì pdfjs-dist nạp bằng import(), không đọc NODE_PATH. */
function linkModules(root, target) {
  const link = path.join(root, 'node_modules');
  // unlink chỉ gỡ liên kết; xoá đệ quy có thể xoá luôn thư viện của app
  if (fs.lstatSync(link, { throwIfNoEntry: false })) fs.unlinkSync(link);
  fs.symlinkSync(target, link, 'junction');
}

function codeUrl(updateYml, version) {
  const [owner, repo] = ['owner', 'repo'].map((key) => updateYml.match(new RegExp(`^${key}: *['"]?([^'"\\s]+)`, 'm'))[1]);
  return `https://github.com/${owner}/${repo}/releases/download/v${version}/code.tgz`;
}

/** true khi `{root}/{version}` đã sẵn sàng; false thì dùng bộ cài đầy đủ (BR-2). */
async function downloadCode({ version, root, shell, updateYml, fetch, log }) {
  if (!VERSION.test(version)) return false; // version dùng làm tên thư mục
  const tmp = path.join(root, `${version}.tmp`);
  try {
    removeCode(tmp);
    fs.mkdirSync(tmp, { recursive: true });
    const url = codeUrl(fs.readFileSync(updateYml, 'utf8'), version);
    const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const tgz = path.join(tmp, 'code.tgz');
    fs.writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
    await execFile(TAR, ['-xzf', 'code.tgz'], { cwd: tmp, timeout: TIMEOUT_MS, windowsHide: true });
    fs.rmSync(tgz);
    const pkg = readPkg(tmp);
    if (pkg.version !== version) throw new Error(`gói code là bản ${pkg.version}`);
    if (!sameShell(pkg, shell)) throw new Error('bản mới đổi thư viện hoặc Electron');
    const dir = path.join(root, version);
    removeCode(dir);
    fs.renameSync(tmp, dir);
    return true;
  } catch (err) {
    log(`[update] Không dùng được gói code ${version}, chuyển sang bộ cài: ${err.message}`);
    removeCode(tmp);
    return false;
  }
}

module.exports = { newer, sameShell, pickCode, linkModules, codeUrl, downloadCode, readPkg, removeCode };
