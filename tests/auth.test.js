// ============================================================================
//  Проверка доступа: сброс данных защищён токеном администратора, остальной
//  API — общим токеном. В демо-режиме (токены не заданы) всё открыто.
// ============================================================================
process.env.EXPIM_DB = ':memory:';
process.env.PORT = '0';
process.env.EXPIM_ADMIN_TOKEN = 'admin-secret';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { createApp } = await import('../src/server.js');

let app;
let base;

const post = async (path, body, headers = {}) => {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body ?? {}),
  });
  return { status: res.status, body: await res.json() };
};

before(async () => {
  app = createApp();
  await new Promise((resolve) => app.server.listen(0, resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
});
after(() => app.server.close());

test('сброс данных без токена администратора запрещён', async () => {
  const { status, body } = await post('/api/reset', {});
  assert.equal(status, 403);
  assert.match(body.error, /администратор/i);
});

test('сброс данных с неверным токеном запрещён', async () => {
  const { status } = await post('/api/reset', {}, { authorization: 'Bearer wrong' });
  assert.equal(status, 403);
});

test('сброс данных с верным токеном администратора разрешён', async () => {
  const { status, body } = await post('/api/reset', {}, { authorization: 'Bearer admin-secret' });
  assert.equal(status, 200);
  assert.equal(body.summary.revenue, 6900);
});

test('чтение остаётся открытым, когда общий токен не задан', async () => {
  const res = await fetch(`${base}/api/summary`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).profit, 1610);
});
