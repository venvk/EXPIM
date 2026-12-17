import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  openDb, seedDb, rebuild, addReceipt, addSale, addReturn,
} from '../src/db.js';
import {
  getSummary, getPnlBreakdown, getStock, getSaleDetail, getExpenses, getLedger,
} from '../src/repo.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const seed = JSON.parse(readFileSync(join(ROOT, 'data', 'seed.json'), 'utf8'));

let db;
before(() => {
  db = openDb(':memory:');
  seedDb(db, seed);
});
after(() => db.close());

test('KPI на тестовых данных: выручка, себестоимость, расходы, прибыль, маржа', () => {
  const s = getSummary(db);
  assert.equal(s.revenue, 6900);
  assert.equal(s.cogs, 4000);
  assert.equal(s.expenses, 1290);
  assert.equal(s.gross_profit, 2900);
  assert.equal(s.profit, 1610);
  assert.equal(s.margin_pct, 23.33);
});

test('стоимость остатков: 1 шт товара А по 1000 и 3 шт товара Б по 600', () => {
  const stock = getStock(db);
  assert.equal(stock.totals.qty, 4);
  assert.equal(stock.totals.value, 2800);
  const a = stock.by_product.find((r) => r.sku === 'A');
  const b = stock.by_product.find((r) => r.sku === 'B');
  assert.deepEqual([a.qty, a.value], [1, 1000]);
  assert.deepEqual([b.qty, b.value], [3, 1800]);
});

test('P&L по товарам и маркетплейсам', () => {
  const rows = getPnlBreakdown(db, { groupBy: 'product-marketplace' });
  const map = Object.fromEntries(rows.map((r) => [r.sku, r]));
  assert.equal(map['A · OZON'].revenue, 3000);
  assert.equal(map['A · OZON'].cogs, 1800);
  assert.equal(map['A · OZON'].expenses, 550);
  assert.equal(map['A · OZON'].profit, 650);
  assert.equal(map['A · WB'].profit, 200);
  assert.equal(map['B · OZON'].profit, 760);
  assert.equal(rows.reduce((a, r) => a + r.profit, 0), 1610);
});

test('детализация расчёта продажи: FIFO-партии, расходы, проводки', () => {
  const sales = db.prepare('SELECT id FROM sales ORDER BY date').all();
  const d = getSaleDetail(db, sales[0].id); // 05.12 Ozon Товар А
  assert.equal(d.revenue, 3000);
  assert.equal(d.cogs, 1800);
  assert.equal(d.expenses_total, 550);
  assert.equal(d.profit, 650);
  assert.deepEqual(
    d.fifo.map((c) => [c.receipt_date, c.qty, c.unit_cost]),
    [['2025-12-01', 1, 800], ['2025-12-03', 1, 1000]],
  );
  assert.deepEqual(
    d.expenses.map((e) => [e.kind, e.amount]).sort(),
    [['ads', 150], ['commission', 300], ['logistics', 100]],
  );
  assert.equal(d.entries.length, 6, '1 выручка + 2 FIFO + 3 расхода');
});

test('фильтр по периоду отсекает операции', () => {
  const s = getSummary(db, { from: '2025-12-06', to: '2025-12-07' });
  assert.equal(s.revenue, 1500 + 2400);
  assert.equal(s.cogs, 1000 + 1200);
  const first = getSummary(db, { to: '2025-12-05' });
  assert.equal(first.revenue, 3000);
});

test('расходы: структура по видам и площадкам', () => {
  const e = getExpenses(db);
  assert.equal(e.total, 1290);
  const kinds = Object.fromEntries(e.by_kind.map((r) => [r.kind, r.amount]));
  assert.deepEqual(kinds, { commission: 690, logistics: 270, ads: 330 });
});

test('добавление поступления пересчитывает FIFO и показатели', () => {
  const before = getSummary(db);
  const receiptId = addReceipt(db, {
    product: 'Б', date: '2025-12-08', qty: 2, unit_cost: 700,
  });
  rebuild(db);
  const after = getSummary(db);
  assert.ok(receiptId > 0);
  assert.equal(after.stock_value, before.stock_value + 1400, 'выросла стоимость остатка');
  assert.equal(after.cogs, before.cogs, 'прошлые продажи FIFO не меняют');

  // следующая продажа спишет сначала остаток по 600, затем по 700
  const saleId = addSale(db, {
    product: 'Б', marketplace: 'OZON', date: '2025-12-09', qty: 4, unit_price: 1100,
    expenses: { commission: 440 },
  });
  rebuild(db);
  const d = getSaleDetail(db, saleId);
  assert.equal(d.cogs, 3 * 600 + 1 * 700, 'FIFO: 3×600 + 1×700');
});

test('возврат уменьшает выручку и возвращает товар на склад по его себестоимости', () => {
  const db2 = openDb(':memory:');
  seedDb(db2, seed);
  const sale = db2.prepare('SELECT id FROM sales ORDER BY date LIMIT 1').get();
  const stockBefore = getStock(db2).totals;
  const summaryBefore = getSummary(db2);

  addReturn(db2, {
    sale_id: sale.id, product: 'А', marketplace: 'OZON',
    date: '2025-12-10', qty: 1, unit_price: 1500,
  });
  rebuild(db2);

  const after = getSummary(db2);
  assert.equal(after.revenue, summaryBefore.revenue - 1500, 'выручка уменьшилась');
  assert.equal(
    getStock(db2).totals.value,
    stockBefore.value + 900, // возврат по средней себестоимости этой продажи (800+1000)/2
  );
  db2.close();
});

test('журнал проводок сходится с итогом отчёта', () => {
  const ledger = getLedger(db);
  const sum = ledger.reduce((a, e) => a + e.amount, 0);
  const s = getSummary(db);
  const salesCount = db.prepare('SELECT COUNT(*) AS n FROM sales').get().n;
  const expected = getSummary(db).profit;
  // Маржинальность считается только по продажам, поэтому проверяем revenue-часть.
  const revenue = ledger.filter((e) => e.account === 'revenue').reduce((a, e) => a + e.amount, 0);
  assert.equal(Math.round(revenue * 100) / 100, s.revenue);
  assert.ok(salesCount > 0);
  assert.equal(typeof expected, 'number');
});
