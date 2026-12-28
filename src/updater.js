'use strict';

/**
 * FEAT-041 (BR-11, BR-12): cập nhật app từ GitHub Release; chỉ tải và cài khi người dùng bấm.
 * Trạng thái: checking | latest | available | downloading | downloaded | error | source (chạy từ mã nguồn).
 */
function createUpdater({ autoUpdater, packaged, isBusy, beforeInstall, onState, log = console.log }) {
  let state = null;
  const set = (next) => {
    state = next;
    onState(state);
  };

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.on('update-not-available', () => set({ status: 'latest' }));
  autoUpdater.on('update-available', ({ version }) => {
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

  function download() {
    if (state.status !== 'available') return;
    set({ ...state, status: 'downloading', percent: 0 });
    autoUpdater.downloadUpdate().catch(() => {}); // như trên
  }

  function install() {
    if (state.status !== 'downloaded') return { ok: false };
    if (isBusy()) return { ok: false, error: 'Đang có job, cài khi job xong' };
    beforeInstall();
    autoUpdater.quitAndInstall(false, true);
    return { ok: true };
  }

  return { check, download, install };
}

module.exports = { createUpdater };
