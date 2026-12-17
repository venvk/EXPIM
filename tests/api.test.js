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

test('POST отклоняет NaN, Infinity, «1e999» и отрицательные суммы (400, не 500)', async () => {
  for (const bad of [NaN, Infinity, '1e999', 'abc', -5]) {
    const { status, body } = await post('/api/sales', {
      product: 'A', marketplace: 'OZON', date: '2025-12-12', qty: bad, unit_price: 100,
    });
    assert.equal(status, 400, `qty=${String(bad)}`);
    assert.match(body.error, /Количество/);
  }
  const receipt = await post('/api/receipts', {
    product: 'A', date: '2025-12-12', qty: 1, unit_cost: -1,
  });
  assert.equal(receipt.status, 400);
});

test('POST проверяет формат даты и виды расходов', async () => {
  const badDate = await post('/api/sales', {
    product: 'A', marketplace: 'OZON', date: '12.2025', qty: 1, unit_price: 100,
  });
  assert.equal(badDate.status, 400);
  assert.match(badDate.body.error, /Дата/);

  const base_ = { product: 'A', marketplace: 'OZON', date: '2025-12-12', qty: 1, unit_price: 100 };
  const negExpense = await post('/api/sales', { ...base_, expenses: { commission: -300 } });
  assert.equal(negExpense.status, 400);

  const unknownKind = await post('/api/sales', { ...base_, expenses: { bribes: 10 } });
  assert.equal(unknownKind.status, 400);

  const okSale = await post('/api/sales', { ...base_, qty: 0 });
  assert.equal(okSale.status, 400);
});

test('ответы содержат базовые защитные заголовки', async () => {
  const res = await fetch(base + '/api/summary');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.ok(res.headers.get('content-security-policy'), 'есть CSP');
});

test('POST /api/returns отклоняет невозможный возврат', async () => {
  const missing = await post('/api/returns', { sale_id: 99999, date: '2025-12-20', qty: 1 });
  assert.equal(missing.status, 404);

  const { body: sales } = await get('/api/sales');
  const tooMany = await post('/api/returns', {
    sale_id: sales[0].id, date: '2025-12-20', qty: sales[0].qty + 1,
  });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.body.error, /доступно/);
});

test('POST /api/returns уменьшает прибыль и возвращает товар на склад', async () => {
  const { body: sales } = await get('/api/sales');
  const sale = sales[0];
  const before = (await get('/api/summary')).body;
  const { status, body } = await post('/api/returns', {
    sale_id: sale.id, date: '2025-12-20', qty: 1, unit_price: 1500,
  });
  assert.equal(status, 201);
  assert.equal(body.invariants.ok, true, 'инварианты соблюдены после возврата');
  assert.equal(body.summary.revenue, before.revenue - 1500);
  assert.equal(body.summary.stock_value, before.stock_value + 900, 'товар вернулся по своей себестоимости');
  assert.equal(
    Math.round((body.summary.profit - before.profit) * 100) / 100,
    -600,
    'прибыль упала только на маржу возврата',
  );
});

test('GET /api/invariants подтверждает корректность модели', async () => {
  const { status, body } = await get('/api/invariants');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.ok(body.checks.length >= 5, 'проверяются все законы модели');
  const failed = body.checks.filter((c) => !c.ok);
  assert.deepEqual(failed, [], JSON.stringify(failed));
});

test('GET /api/reconciliation сравнивает начисления с отчётом площадки', async () => {
  const { status, body } = await get('/api/reconciliation');
  assert.equal(status, 200);
  const ozon = body.rows.find((r) => r.marketplace === 'OZON');
  assert.ok(ozon, 'есть строка по Ozon');
  assert.equal(ozon.reported_revenue, 5400, 'отчёт площадки получен при синхронизации');
  assert.equal(typeof ozon.diff_revenue, 'number');
  assert.ok(['ok', 'warn', 'error'].includes(ozon.status));
  assert.equal(typeof body.warnings, 'number');
});

test('POST /api/reset сбрасывает данные даже при наличии возврата', async () => {
  const db = app.db;
  const sale = db.prepare('SELECT id, product_id, marketplace_id FROM sales ORDER BY date LIMIT 1').get();
  db.prepare(
    `INSERT INTO returns(sale_id, product_id, marketplace_id, date, qty, unit_price, external_key)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(sale.id, sale.product_id, sale.marketplace_id, '2025-12-20', 1, 1500, 'test-return-1');
  const { rebuild } = await import('../src/db.js');
  rebuild(db);

  const { status, body } = await post('/api/reset', {});
  assert.equal(status, 200, 'сброс не падает на внешнем ключе returns → sales');
  assert.equal(body.summary.revenue, 6900);
  assert.equal(body.summary.profit, 1610);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM returns').get().n, 0);
});
