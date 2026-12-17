// Тесты HTTP API и интеграции с «маркетплейсами» (имитация).
process.env.EXPIM_DB = ':memory:';
process.env.PORT = '0';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

const { createApp } = await import('../src/server.js');

let app;
let base;

const get = async (path) => {
  const res = await fetch(base + path);
  return { status: res.status, body: await res.json() };
};
const post = async (path, body) => {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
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

test('GET /api/summary отдаёт KPI', async () => {
  const { status, body } = await get('/api/summary');
  assert.equal(status, 200);
  assert.equal(body.revenue, 6900);
  assert.equal(body.profit, 1610);
  assert.equal(body.stock_value, 2800);
});

test('GET /api/sales/:id возвращает детализацию FIFO', async () => {
  const { body: sales } = await get('/api/sales');
  const { status, body } = await get(`/api/sales/${sales[0].id}`);
  assert.equal(status, 200);
  assert.equal(body.fifo.length, 2);
  assert.equal(body.cogs, 1800);
  assert.equal(body.expenses_total, 550);
});

test('отчётный SQL-запрос выполняется и сходится с итогом', async () => {
  const { status, body } = await get('/api/sql-report');
  assert.equal(status, 200);
  assert.equal(body.rows.length, 3);
  assert.equal(body.rows.reduce((a, r) => a + r.net_profit, 0), 1610);
});

test('POST /api/receipts пересчитывает показатели', async () => {
  const before = (await get('/api/summary')).body;
  const { status, body } = await post('/api/receipts', {
    product: 'A', date: '2025-12-11', qty: 5, unit_cost: 900,
  });
  assert.equal(status, 201);
  assert.equal(body.summary.stock_value, before.stock_value + 4500);
});

test('POST /api/sales отклоняет некорректный ввод', async () => {
  const { status, body } = await post('/api/sales', { product: 'A', marketplace: 'OZON', date: '2025-12-12', qty: 0, unit_price: 100 });
  assert.equal(status, 400);
  assert.match(body.error, /Количество/);
});

test('повторная синхронизация не задваивает операции', async () => {
  const first = await post('/api/sync', {});
  assert.equal(first.status, 200);
  assert.equal(first.body.results[0].deduplicated + first.body.results[1].deduplicated, 0);

  const revenueAfterFirst = (await get('/api/summary')).body.revenue;

  const second = await post('/api/sync', {});
  const dedup = second.body.results.reduce((a, r) => a + (r.deduplicated ?? 0), 0);
  assert.equal(dedup, 3, 'все три операции распознаны как уже полученные');
  assert.equal((await get('/api/summary')).body.revenue, revenueAfterFirst, 'выручка не изменилась');
});

test('изменение задним числом создаёт новую ревизию и пересчитывает отчёт', async () => {
  const before = (await get('/api/summary')).body;
  const { status, body } = await post('/api/sync', { backdatedFix: true });
  assert.equal(status, 200);
  const fix = body.results.find((r) => r.backdated);
  assert.equal(fix.revisions, 1, 'зафиксирована правка существующей операции');

  const after = (await get('/api/summary')).body;
  assert.equal(after.revenue, before.revenue - 200, 'цена 1500 → 1400, 2 шт = −200 ₽');
  assert.equal(after.expenses, before.expenses - 20, 'комиссия 300 → 280');

  const rev = await get('/api/ledger?account=revenue');
  assert.ok(rev.body.some((e) => e.memo.includes('1400')), 'в журнале видна новая выручка');
});

test('GET /api/meta отдаёт справочники и границы периода', async () => {
  const { body } = await get('/api/meta');
  assert.deepEqual(body.products.map((p) => p.sku), ['A', 'B']);
  assert.deepEqual(body.marketplaces.map((m) => m.code), ['OZON', 'WB']);
  assert.equal(body.bounds.min, '2025-12-01');
});

test('недоступный маршрут даёт 404 в JSON', async () => {
  const { status, body } = await get('/api/nope');
  assert.equal(status, 404);
  assert.ok(body.error);
});
