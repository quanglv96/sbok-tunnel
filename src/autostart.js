'use strict';

/**
 * FEAT-041 (BR-8): thông số tự mở cùng Windows cho get/setLoginItemSettings (hai hàm phải nhận cùng giá trị).
 * Chạy từ mã nguồn thì exe là electron.exe nên cần kèm đường dẫn app; Electron không tự bọc nháy kép.
 */
function loginItemOptions({ packaged, execPath, appPath }) {
  return { path: execPath, args: packaged ? ['--minimized'] : [`"${appPath}"`, '--minimized'] };
}

module.exports = { loginItemOptions };
