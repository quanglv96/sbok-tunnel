'use strict';

// FEAT-044: mở app bằng code đã tải (nếu có), lỗi thì quay về code của bộ cài. File này chỉ đổi khi cài bộ cài mới.
const { app } = require('electron');
const path = require('path');
const { pickCode, linkModules, readPkg, removeCode } = require('./src/codeUpdate');

let codeDir = null;
// Mở app lần hai khi app đang chạy: không được dọn code mà tiến trình đầu còn dùng
if (app.isPackaged && app.requestSingleInstanceLock()) {
  try {
    const root = path.join(app.getPath('userData'), 'code');
    codeDir = pickCode(root, readPkg(__dirname));
    if (codeDir) {
      linkModules(root, path.join(__dirname, 'node_modules'));
      require(path.join(codeDir, 'main.js'));
    }
  } catch (err) {
    console.error(`[update] Code tải về lỗi, dùng code của bộ cài: ${err.stack}`);
    if (codeDir) removeCode(codeDir);
    codeDir = null;
  }
}
if (!codeDir) require('./main.js');
