// ============================================================================
//  Проверка доступа: три роли — наблюдатель, оператор, администратор — и
//  журнал действий. В демо-режиме (переменные EXPIM_*_TOKEN не заданы)
//  сервер работает без токенов; здесь токены заданы, поэтому доступ закрыт.
// ============================================================================
process.env.EXPIM_DB = ':memory:';
process.env.PORT = '0';
process.env.EXPIM_VIEWER_TOKEN = 'viewer-secret';
process.env.EXPIM_OPERATOR_TOKEN = 'operator-secret';
process.env.EXPIM_ADMIN_TOKEN = 'admin-secret';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { createApp } = await import('../src/server.js');

let app;
let base;

const auth = (token) => (token ? { authorization: `Bearer ${token}` } : {});
const get = async (path, token) => {
  const res = await fetch(base + path, { headers: auth(token) });
  return { status: res.status, body: await res.json() };
};
const post = async (path, body, token) => {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...auth(token) },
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

test('без токена API отвечает 401', async () => {
  const { status, body } = await get('/api/summary');
  assert.equal(status, 401);
  assert.match(body.error, /токен/i);
});

test('неверный токен не даёт доступа', async () => {
  const { status } = await get('/api/summary', 'wrong-token');
  assert.equal(status, 401);
});

test('наблюдатель читает, но не изменяет данные', async () => {
  const read = await get('/api/summary', 'viewer-secret');
  assert.equal(read.status, 200);
  assert.equal(read.body.profit, 1610);

  const write = await post(
    '/api/receipts',
    { product: 'A', date: '2025-12-11', qty: 1, unit_cost: 900 },
    'viewer-secret',
  );
  assert.equal(write.status, 403);
  assert.match(write.body.error, /оператор/i);

  const reset = await post('/api/reset', {}, 'viewer-secret');
  assert.equal(reset.status, 403);
  assert.match(reset.body.error, /администратор/i);
});

test('оператор вносит операции, но не сбрасывает базу и не меняет настройки', async () => {
  const write = await post(
    '/api/receipts',
    { product: 'A', date: '2025-12-11', qty: 1, unit_cost: 900 },
    'operator-secret',
  );
  assert.equal(write.status, 201);
  assert.ok(write.body.id > 0);

  const reset = await post('/api/reset', {}, 'operator-secret');
  assert.equal(reset.status, 403);

  const settings = await post('/api/settings', { tax_rate_pct: 5 }, 'operator-secret');
  assert.equal(settings.status, 403);
  assert.match(settings.body.error, /администратор/i);
});

test('администратор может всё, включая настройки и сброс', async () => {
  const settings = await post('/api/settings', { tax_rate_pct: 0 }, 'admin-secret');
  assert.equal(settings.status, 200);
  assert.equal(settings.body.settings.tax_rate_pct, '0');

  const reset = await post('/api/reset', {}, 'admin-secret');
  assert.equal(reset.status, 200);
  assert.equal(reset.body.summary.revenue, 6900);
});

test('журнал действий: только администратору, и в нём видно кто и что менял', async () => {
  const denied = await get('/api/audit', 'viewer-secret');
  assert.equal(denied.status, 403);

  const { status, body } = await get('/api/audit', 'admin-secret');
  assert.equal(status, 200);
  assert.ok(body.rows.length > 0);

  const receipt = body.rows.find((r) => r.entity === 'receipt');
  assert.ok(receipt, 'в журнале есть создание поступления');
  assert.equal(receipt.action, 'create');
  assert.equal(receipt.role, 'operator');

  const reset = body.rows.find((r) => r.action === 'reset');
  assert.ok(reset, 'в журнале есть сброс данных');
  assert.equal(reset.role, 'admin');

  const settingsRow = body.rows.find((r) => r.entity === 'settings');
  assert.ok(settingsRow, 'в журнале есть изменение настроек');
  assert.equal(settingsRow.role, 'admin');
});

test('изменение через API тоже попадает в журнал', async () => {
  const created = await post(
    '/api/sales',
    { product: 'A', marketplace: 'OZON', date: '2025-12-12', qty: 1, unit_price: 1500 },
    'operator-secret',
  );
  assert.equal(created.status, 201);

  const { body } = await get('/api/audit', 'admin-secret');
  const sale = body.rows.find((r) => r.entity === 'sale' && r.entity_id === created.body.id);
  assert.ok(sale, 'создание продажи записано в журнал');
  assert.equal(sale.role, 'operator');
  assert.match(sale.details ?? '', /1500/);
});