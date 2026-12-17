// ============================================================================
//  Возвраты и повторные пересчёты. Регрессионные тесты на дефекты, найденные
//  аудитом: падение пересчёта, двойной счёт себестоимости, нестабильная цена
//  возврата, расхождение сводки и разреза, неприменение откатов площадки.
// ============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  openDb, seedDb, rebuild, addReceipt, addSale, addReturn, ensureMarketplace,
} from '../src/db.js';
import { getSummary, getPnlBreakdown, getStock, getLedger } from '../src/repo.js';
import { ingestEvents } from '../src/mocks/marketplaces.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const seed = JSON.parse(readFileSync(join(ROOT, 'data', 'seed.json'), 'utf8'));

const fresh = () => {
  const db = openDb(':memory:');
  seedDb(db, seed);
  return db;
};

test('пересчёт не падает и идемпотентен, когда партия возврата потребляется FIFO', () => {
  const db = openDb(':memory:');
  ensureMarketplace(db, 'OZON', 'Ozon');
  addReceipt(db, { product: 'A', date: '2025-01-01', qty: 1, unit_cost: 100 });
  const saleId = addSale(db, {
    product: 'A', marketplace: 'OZON', date: '2025-01-02', qty: 2, unit_price: 500,
  });
  addReturn(db, {
    sale_id: saleId, product: 'A', marketplace: 'OZON', date: '2025-01-03', qty: 1, unit_price: 500,
  });
  // Пересчёт обязан переживать возврат, партию которого FIFO уже израсходовал:
  // иначе база залипает и любой следующий пересчёт падает.
  assert.doesNotThrow(() => { rebuild(db); rebuild(db); rebuild(db); });
  const a = getSummary(db);
  rebuild(db);
  const b = getSummary(db);
  assert.deepEqual([a.revenue, a.cogs, a.profit], [b.revenue, b.cogs, b.profit]);
  db.close();
});

test('цена партии возврата детерминирована: FIFO-себестоимость продажи', () => {
  const db = openDb(':memory:');
  ensureMarketplace(db, 'OZON', 'Ozon');
  addReceipt(db, { product: 'A', date: '2025-01-01', qty: 10, unit_cost: 100 });
  addReceipt(db, { product: 'A', date: '2025-01-02', qty: 10, unit_cost: 300 });
  const saleId = addSale(db, {
    product: 'A', marketplace: 'OZON', date: '2025-01-03', qty: 1, unit_price: 500,
  });
  addReturn(db, {
    sale_id: saleId, product: 'A', marketplace: 'OZON', date: '2025-01-04', qty: 1, unit_price: 500,
  });
  const lotCost = () =>
    db.prepare("SELECT unit_cost FROM receipts WHERE source = 'return'").get().unit_cost;

  rebuild(db);
  assert.equal(lotCost(), 100, 'FIFO списывает самую старую партию: 100');
  rebuild(db);
  rebuild(db);
  assert.equal(lotCost(), 100, 'цена не меняется от числа пересчётов');
  db.close();
});

test('возврат не задваивает себестоимость: товар и в запасе, и в расходах', () => {
  const db = fresh();
  const before = getSummary(db);
  const sale = db.prepare('SELECT id FROM sales ORDER BY date LIMIT 1').get();
  addReturn(db, {
    sale_id: sale.id, product: 'А', marketplace: 'OZON', date: '2025-12-10', qty: 1, unit_price: 1500,
  });
  rebuild(db);
  const after = getSummary(db);

  // Возвращена единица, списанная по средней (800+1000)/2 = 900.
  assert.equal(after.revenue, before.revenue - 1500, 'выручка уменьшилась на цену возврата');
  assert.equal(after.stock_value, before.stock_value + 900, 'товар вернулся на склад по 900');
  assert.equal(
    Math.round((after.profit - before.profit) * 100) / 100,
    -600,
    'прибыль упала только на маржу: −1500 выручки + 900 себестоимости',
  );
  db.close();
});

test('сводка и разрез по товарам сходятся при возврате', () => {
  const db = fresh();
  const sale = db.prepare('SELECT id FROM sales ORDER BY date LIMIT 1').get();
  addReturn(db, {
    sale_id: sale.id, product: 'А', marketplace: 'OZON', date: '2025-12-10', qty: 1, unit_price: 1500,
  });
  rebuild(db);
  const s = getSummary(db);
  const rows = getPnlBreakdown(db, { groupBy: 'product-marketplace' });
  const sum = (key) => Math.round(rows.reduce((a, r) => a + r[key], 0) * 100) / 100;
  assert.equal(sum('revenue'), s.revenue, 'выручка разреза = выручке сводки');
  assert.equal(sum('profit'), s.profit, 'прибыль разреза = прибыли сводки');
  db.close();
});

test('откат площадкой прежнего значения применяется, а не глотается дедупом', () => {
  const db = fresh();
  const event = (price, commission) => ({
    external_id: 'OZ-POST-9001',
    occurred_at: '2025-12-05',
    payload: {
      date: '2025-12-05', offer_id: 'A', quantity: 2, price,
      expenses: { commission, logistics: 100, ads: 150 },
    },
  });
  const sync = (ev) =>
    ingestEvents(db, {
      marketplaceCode: 'OZON', entity: 'sales', events: [ev],
      periodFrom: '2025-12-01', periodTo: '2025-12-31', expectedCount: 1,
    });
  const price = () =>
    db.prepare("SELECT unit_price FROM sales WHERE external_key LIKE '%OZ-POST-9001'").get().unit_price;

  sync(event(1500, 300));
  const first = sync(event(1400, 280));
  assert.equal(first.revisions, 1, 'правка создала новую ревизию');
  assert.equal(price(), 1400);

  const back = sync(event(1500, 300)); // площадка вернула прежнее значение
  assert.equal(back.revisions, 1, 'откат — тоже правка, а не дубль');
  assert.equal(price(), 1500, 'отчёт вернулся к 1500');

  const again = sync(event(1500, 300)); // настоящий повтор
  assert.equal(again.deduplicated, 1, 'повтор той же ревизии отбрасывается');
  assert.equal(price(), 1500);
  db.close();
});

test('журнал проводок сходится с прибылью при наличии возврата', () => {
  const db = fresh();
  const sale = db.prepare('SELECT id FROM sales ORDER BY date LIMIT 1').get();
  addReturn(db, {
    sale_id: sale.id, product: 'А', marketplace: 'OZON', date: '2025-12-10', qty: 1, unit_price: 1500,
  });
  rebuild(db);
  const ledgerSum = Math.round(getLedger(db).reduce((a, e) => a + e.amount, 0) * 100) / 100;
  assert.equal(ledgerSum, getSummary(db).profit);
  assert.ok(getStock(db).totals.qty > 0);
  db.close();
});
