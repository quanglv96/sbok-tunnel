'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { loginItemOptions } = require('../src/autostart');

test('FEAT-041 TC-18: chạy từ mã nguồn kèm đường dẫn app bọc nháy kép; bản .exe thì không', () => {
  const opts = { execPath: 'C:\\e\\electron.exe', appPath: 'D:\\du an\\sbok-tunnel' };
  assert.deepStrictEqual(loginItemOptions({ ...opts, packaged: false }),
    { path: opts.execPath, args: ['"D:\\du an\\sbok-tunnel"', '--minimized'] });
  assert.deepStrictEqual(loginItemOptions({ ...opts, packaged: true }), { path: opts.execPath, args: ['--minimized'] });
});
