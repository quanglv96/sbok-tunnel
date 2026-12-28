'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { notifyChapterSplitFailed } = require('../src/adminAlert');
const { loadConfig } = require('../src/config');
const { ENV_FIELDS } = require('../src/envSettings');

async function calledUrl(base) {
  let url;
  const config = loadConfig({ SBOK_ADMIN_ALERT_URL: base, SBOK_ADMIN_API_KEY: 'k' }, 'w');
  const fetchFn = async (u) => { url = u; return { ok: true, status: 202 }; };
  assert.strictEqual(await notifyChapterSplitFailed(config, { taskId: 't' }, { log: () => {}, fetchFn }), true);
  return url;
}

test('FEAT-041 PMO #6: URL production qua Kong gọi đúng /api/admin/alerts, không lặp /api', async () => {
  for (const base of ['https://admin.xvibe.me/api/admin', 'https://admin.xvibe.me/api/admin/']) {
    assert.strictEqual(await calledUrl(base), 'https://admin.xvibe.me/api/admin/alerts/chapter-split');
  }
});

test('FEAT-041 PMO #6: gọi thẳng admin-service vẫn dùng /api/alerts', async () => {
  assert.strictEqual(await calledUrl('http://localhost:2020'), 'http://localhost:2020/api/alerts/chapter-split');
});

test('FEAT-041 PMO #6: ô URL admin ghi giá trị production có /api/admin', () => {
  const { note } = ENV_FIELDS.find((f) => f.name === 'SBOK_ADMIN_ALERT_URL');
  assert.ok(note.includes('https://admin.xvibe.me/api/admin'));
});
