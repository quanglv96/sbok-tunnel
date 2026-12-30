'use strict';

const fs = require('fs');
const path = require('path');
const { errText } = require('./pipeline');
const { readJob, saveJob } = require('./retryQueue');
const { readVoices, validateTts } = require('./ttsSettings');

/** File chữ của chương: `003 - Tên.txt`, `003.txt`, kiểu cũ `3.txt`. */
const CHAPTER_TXT = /^(\d{1,4})(?: - (.+))?\.txt$/;
const REOPEN_ERRORS = {
  401: 'Web từ chối vì sai token, kiểm lại cấu hình kết nối',
  404: 'Web không còn sách này hoặc sbok-service chưa cập nhật',
  409: 'Web không cho mở lại: sách đã xong hoặc bị chặn vì không an toàn',
};

/** Danh sách chương dựng lại từ file chữ, xếp theo số; thiếu hoặc trùng số thì ném lỗi nêu số đó. */
function readTextChapters(dir) {
  const chapters = fs.readdirSync(dir).map((file) => CHAPTER_TXT.exec(file)).filter(Boolean)
    .map(([file, num, title]) => ({
      index: Number(num), title: title || `Chương ${Number(num)}`, name: path.parse(file).name,
      chars: fs.readFileSync(path.join(dir, file), 'utf8').length,
    }))
    .sort((a, b) => a.index - b.index);
  if (!chapters.length) throw new Error('Không còn file chữ để chạy tiếp');

  chapters.forEach(({ index }, i) => {
    if (index > i + 1) throw new Error(`Thiếu file chữ của chương ${i + 1}, không chạy tiếp được`);
    if (index < i + 1) throw new Error(`Có nhiều file chữ cho chương ${index}, không chạy tiếp được`);
  });
  return chapters;
}

/**
 * FEAT-048 BUG-01: hàm xử lý nút "Chạy tiếp", trả { ok, error }. Còn `job.json` → `resumeNow`; sách "Đã dừng" → dựng
 * lại `job.json` từ file chữ trên máy và danh sách chương web đã nhận (không tin MP3 trên máy: có thể ghi dở).
 * `currentTts()`: cấu hình đọc hiện hành; giọng lấy theo web nếu web có lưu.
 */
function createReviver({ jobsDir, runtimeDir, backend, resumeNow, isActive, currentTts, log = console.log }) {
  const opening = new Set();

  async function rebuildJob(taskId) {
    const chapters = readTextChapters(path.join(jobsDir, taskId));
    const web = await backend.reopen(taskId).catch((err) => {
      throw new Error(REOPEN_ERRORS[err.status] || `Không gọi được web: ${errText(err)}`);
    });
    const tts = currentTts();
    if (web.voice) tts.voice = web.voice;
    const checked = validateTts(tts, readVoices(runtimeDir, tts.model));
    if (!checked.ok) {
      const { voice, ...others } = checked.errors;
      throw new Error([voice && `Model đang chọn không có giọng "${tts.voice}"`, ...Object.values(others)].filter(Boolean).join('; '));
    }
    const received = chapters.map((ch) => ch.index).filter((index) => web.doneChapters.includes(index));
    saveJob(jobsDir, {
      taskId, bookTitle: web.title, author: web.author, chapters, tts: checked.value,
      done: Object.fromEntries(received.map((index) => [index, {}])), reported: received,
    });
    log(`Task ${taskId}: dựng lại job, web đã nhận ${received.length}/${chapters.length} chương`);
  }

  return async (taskId) => {
    if (isActive(taskId) || opening.has(taskId)) return { ok: false, error: 'Sách này đang chạy hoặc đang chờ' };
    if (readJob(jobsDir, taskId)) return resumeNow(taskId);
    opening.add(taskId);
    try {
      await rebuildJob(taskId);
      return resumeNow(taskId);
    } catch (err) {
      log(`Task ${taskId}: không chạy tiếp được: ${err.message}`);
      return { ok: false, error: err.message };
    } finally {
      opening.delete(taskId);
    }
  };
}

module.exports = { CHAPTER_TXT, createReviver, readTextChapters };
