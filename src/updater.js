'use strict';

const { newer } = require('./codeUpdate');

/**
 * FEAT-041 (BR-11, BR-12): cập nhật app từ GitHub Release; chỉ tải và cài khi người dùng bấm.
 * FEAT-044: thử gói chỉ-code (`downloadCode`) trước, không dùng được mới tải bộ cài. `current`: bản code đang chạy.
 * Trạng thái: checking | latest | available | downloading | downloaded | error | source (chạy từ mã nguồn).
 */
function createUpdater({ autoUpdater, packaged, current, isBusy, downloadCode, restart, beforeInstall, onState, log }) {
  let state = null;
  let applyUpdate = () => {
    beforeInstall();
    autoUpdater.quitAndInstall(false, true);
  };
  const set = (next) => {
    state = next;
    onState(state);
  };

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on('update-not-available', () => set({ status: 'latest' }));
  autoUpdater.on('update-available', ({ version }) => {
    // electron-updater so với phiên bản bộ cài, có thể cũ hơn code đang chạy
    if (!newer(version, current)) return set({ status: 'latest' });
    log(`[update] Có bản mới ${version}`);
    set({ status: 'available', version });
  });
  autoUpdater.on('download-progress', (p) => {
    const percent = Math.floor(p.percent);
    if (percent !== state.percent) set({ ...state, status: 'downloading', percent });
  });
  autoUpdater.on('update-downloaded', ({ version }) => {
    log(`[update] Đã tải bản ${version}`);
    set({ status: 'downloaded', version });
  });
  autoUpdater.on('error', (err) => {
    const error = err.message.split('\n')[0]; // lỗi HTTP của electron-updater kèm cả header ở các dòng sau
    log(`[update] Lỗi: ${error}`);
    set({ status: 'error', error });
  });
  set({ status: packaged ? 'checking' : 'source' });

  function check() {
    if (['source', 'downloading', 'downloaded'].includes(state.status)) return;
    set({ status: 'checking' });
    autoUpdater.checkForUpdates().catch(() => {}); // lỗi đã báo qua sự kiện 'error'
  }

  async function download() {
    if (state.status !== 'available') return;
    const { version } = state;
    set({ ...state, status: 'downloading', percent: 0 });
    if (!(await downloadCode(version))) return autoUpdater.downloadUpdate().catch(() => {}); // như trên
    applyUpdate = restart;
    log(`[update] Đã tải gói code ${version}`);
    set({ status: 'downloaded', version });
  }

  function install() {
    if (state.status !== 'downloaded') return { ok: false };
    if (isBusy()) return { ok: false, error: 'Đang có job, cài khi job xong' };
    applyUpdate();
    return { ok: true };
  }

  return { check, download, install };
}

module.exports = { createUpdater };
