'use strict';

const TUNNEL_LOST_MS = 5 * 60_000;

/**
 * FEAT-048: báo admin khi máy xử lý hỏng. Mỗi lỗi một tin, chỉ báo lại khi đã hết lỗi rồi hỏng lại.
 * `notify({ title, error })` không bao giờ ném lỗi.
 */
function createMachineAlerts({ notify, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let reported = ''; // tên các mục lỗi đã báo; không gồm chi tiết vì số GB trống đổi sau mỗi lần kiểm
  let timer = null; // giữ nguyên sau khi đã báo để không báo lại tới lúc nối được
  let lastReason = null;

  /** Kết quả kiểm môi trường; `error`: lỗi bất ngờ làm việc kiểm dừng giữa chừng. */
  function setup({ ready, checks = [], error }) {
    // thiếu LLM thì app vẫn nhận sách
    const failed = error ? [{ name: 'Lỗi bất ngờ', detail: error }]
      : checks.filter((c) => !c.ok && c.name !== 'LLM tách chương');
    const names = ready ? '' : failed.map((c) => c.name).join(', ');
    if (names && names !== reported) {
      notify({ title: 'Môi trường chưa đạt, worker không nhận sách', error: failed.map((c) => `${c.name}: ${c.detail}`).join('\n') });
    }
    reported = names;
  }

  /** Trạng thái tunnel; mất liên tục 5 phút mới báo, các lần thử nối lại không tính lại giờ. */
  function tunnel(status, reason) {
    if (status === 'CONNECTED') {
      clearTimer(timer);
      timer = null;
      lastReason = null;
      return;
    }
    if (reason) lastReason = reason;
    if (timer) return;
    timer = setTimer(() => {
      notify({ title: 'Tunnel mất kết nối quá 5 phút', error: lastReason || 'Chưa nối được từ lúc mở app' });
    }, TUNNEL_LOST_MS);
  }

  /** Thoát app: không báo nữa. */
  function stop() {
    clearTimer(timer);
  }

  return { setup, tunnel, stop };
}

module.exports = { createMachineAlerts };
