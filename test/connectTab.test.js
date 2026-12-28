'use strict';

// FEAT-041: chạy đoạn script của tab "Kết nối & khởi động" với DOM giả tối thiểu.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { ENV_FIELDS } = require('../src/envSettings');

const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const script = html.slice(html.indexOf('// ---- Kết nối & khởi động'), html.indexOf('window.sbok.snapshot().then('));
const tick = () => new Promise((r) => setImmediate(r));

async function open(sbok) {
  const nodes = [];
  const createElement = (tag) => {
    const node = { tag, children: [], style: {}, on: {}, checked: false,
      addEventListener(n, fn) { this.on[n] = fn; },
      appendChild(c) { this.children.push(c); },
      replaceChildren() { this.children = []; nodes.splice(0, nodes.length, ...nodes.filter((n) => n.fixed)); } };
    nodes.push(node);
    return node;
  };
  for (const id of ['envForm', 'envSave', 'envRestart', 'envMsg', 'autostart', 'autostartWarn']) {
    assert.ok(html.slice(html.indexOf('id="tab-connect"')).includes(`id="${id}"`), id);
    Object.assign(createElement('div'), { id, fixed: true });
  }
  const el = (id) => nodes.find((n) => n.id === id);
  const calls = { save: [], set: [], restart: 0 };
  const api = {
    env: { get: async () => ENV_FIELDS.map((f) => ({ ...f, value: f.secret ? '' : f.default, has: true })),
      save: async (input) => { calls.save.push(input); return sbok.save || { ok: true }; } },
    restart: async () => { calls.restart++; return sbok.restart || { ok: true }; },
    autostart: { get: async () => sbok.autostart || { enabled: false, blocked: false }, set: async (on) => calls.set.push(on) },
  };
  new Function('window', 'document', 'el', script)({ sbok: api }, { createElement }, el);
  await tick();
  return { el, calls };
}

test('AC-1, AC-2: đủ 13 ô trong 4 thẻ, ô bí mật dạng mật khẩu, trống, ghi "Đã có"', async () => {
  const { el } = await open({});
  assert.strictEqual(el('envForm').children.length, 4);
  for (const f of ENV_FIELDS) {
    assert.strictEqual(el(f.name).type, f.secret ? 'password' : 'text');
    assert.strictEqual(el(f.name).value, f.secret ? '' : f.default);
    assert.strictEqual(Boolean(el(`clear-${f.name}`)), Boolean(f.secret));
  }
});

test('AC-4: lỗi hiện dưới đúng ô, không khởi động lại', async () => {
  const { el, calls } = await open({ save: { ok: false, errors: { R2_BUCKET: 'Bắt buộc nhập' } } });
  await el('envRestart').on.click();
  assert.strictEqual(el('err-R2_BUCKET').textContent, 'Bắt buộc nhập');
  assert.strictEqual(el('err-R2_ENDPOINT').textContent, '');
  assert.strictEqual(el('envMsg').className, 'bad');
  assert.strictEqual(calls.restart, 0);
});

test('AC-3, AC-5: gửi giá trị và ô cần xoá, báo đã lưu', async () => {
  const { el, calls } = await open({});
  el('R2_BUCKET').value = 'moi';
  el('clear-CLOUDFLARE_TUNNEL_TOKEN').checked = true;
  await el('envSave').on.click();
  assert.strictEqual(calls.save[0].values.R2_BUCKET, 'moi');
  assert.deepStrictEqual(calls.save[0].clear, ['CLOUDFLARE_TUNNEL_TOKEN']);
  assert.strictEqual(el('envMsg').textContent, 'Đã lưu, khởi động lại để áp dụng');
  assert.strictEqual(calls.restart, 0);
});

test('AC-7: lưu và khởi động lại; đang có job thì báo đã lưu nhưng chưa áp dụng', async () => {
  const { el, calls } = await open({ restart: { ok: false, error: 'Đang có job' } });
  await el('envRestart').on.click();
  assert.strictEqual(calls.restart, 1);
  assert.strictEqual(el('envMsg').textContent, 'Đã lưu, chưa áp dụng. Đang có job');
});

test('AC-9: ô tích theo trạng thái thật của Windows, cảnh báo khi bị tắt trong Task Manager', async () => {
  const { el, calls } = await open({ autostart: { enabled: true, blocked: true } });
  assert.strictEqual(el('autostart').checked, true);
  assert.strictEqual(el('autostartWarn').hidden, false);
  el('autostart').checked = false;
  await el('autostart').on.change();
  assert.deepStrictEqual(calls.set, [false]);
  assert.strictEqual(el('autostart').checked, true);
});
