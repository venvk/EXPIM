// ============================================================================
//  Нагрузочная проверка пересчёта.
//
//  Отвечает на два вопроса сразу:
//   1) сколько стоит полный пересчёт на большой истории;
//   2) сколько стоит инкрементальный (по одному затронутому товару)
//      и даёт ли он тот же результат.
//
//  Запуск: npm run bench  (можно задать размер: PRODUCTS=500 SALES=100 npm run bench)
// ============================================================================

import { openDb, ensureMarketplace, addReceipt, addSale, rebuild } from '../src/db.js';
import { getSummary, getStock } from '../src/repo.js';

const PRODUCTS = Number(process.env.PRODUCTS ?? 300);
const RECEIPTS_PER_PRODUCT = Number(process.env.RECEIPTS ?? 20);
const SALES_PER_PRODUCT = Number(process.env.SALES ?? 40);
const DAY = 86400000;

const iso = (dayOffset) => new Date(Date.UTC(2025, 0, 1) + dayOffset * DAY).toISOString().slice(0, 10);
const ms = (t0) => Number(process.hrtime.bigint() - t0) / 1e6;

const db = openDb(':memory:');
ensureMarketplace(db, 'OZON', 'Ozon');
ensureMarketplace(db, 'WB', 'Wildberries');

console.log(`Готовлю данные: ${PRODUCTS} товаров, ${RECEIPTS_PER_PRODUCT} партий и ${SALES_PER_PRODUCT} продаж на товар…`);
let t0 = process.hrtime.bigint();
db.exec('BEGIN');
const productIds = [];
for (let p = 0; p < PRODUCTS; p += 1) {
  const id = addReceipt(db, {
    product: `SKU-${p}`,
    date: iso(0),
    qty: RECEIPTS_PER_PRODUCT,
    unit_cost: 100 + (p % 50),
  });
  // addReceipt создаёт товар; дальше все поступления и продажи этого товара
  const productId = db.prepare('SELECT product_id FROM receipts WHERE id = ?').get(id).product_id;
  productIds.push(productId);

  for (let r = 1; r < RECEIPTS_PER_PRODUCT; r += 1) {
    db.prepare(
      `INSERT INTO receipts(product_id, date, qty, unit_cost, source) VALUES (?, ?, ?, ?, 'manual')`,
    ).run(productId, iso(r * 3), 5, 100 + ((p + r) % 50));
  }
  for (let s = 0; s < SALES_PER_PRODUCT; s += 1) {
    db.prepare(
      `INSERT INTO sales(product_id, marketplace_id, date, qty, unit_price, source)
       VALUES (?, ?, ?, ?, ?, 'manual')`,
    ).run(productId, 1 + (s % 2), iso(RECEIPTS_PER_PRODUCT * 3 + s % 300), 1, 300);
    const saleId = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    db.prepare(`INSERT INTO sale_expenses(sale_id, kind, amount) VALUES (?, 'commission', ?)`)
      .run(saleId, 30);
  }
}
db.exec('COMMIT');

const counts = db
  .prepare(
    `SELECT (SELECT COUNT(*) FROM receipts) AS receipts,
            (SELECT COUNT(*) FROM sales) AS sales,
            (SELECT COUNT(*) FROM ledger_entries) AS ledger`,
  )
  .get();
console.log(`Данные готовы за ${ms(t0).toFixed(0)} мс: партий ${counts.receipts}, продаж ${counts.sales}.\n`);

// --- полный пересчёт
t0 = process.hrtime.bigint();
const full = rebuild(db);
const tFull = ms(t0);
const summaryAfterFull = getSummary(db);
const stockAfterFull = getStock(db).totals;

// --- инкрементальный пересчёт одного товара
const probe = productIds[Math.floor(productIds.length / 2)];
t0 = process.hrtime.bigint();
const one = rebuild(db, { products: [probe] });
const tOne = ms(t0);

const summaryAfterOne = getSummary(db);
const stockAfterOne = getStock(db).totals;

const same =
  JSON.stringify(summaryAfterFull) === JSON.stringify(summaryAfterOne)
  && JSON.stringify(stockAfterFull) === JSON.stringify(stockAfterOne);

console.log(`Полный пересчёт:            ${tFull.toFixed(1)} мс`);
console.log(`Инкрементальный (1 товар):  ${tOne.toFixed(1)} мс`);
console.log(`Ускорение:                  ${(tFull / tOne).toFixed(1)}×`);
console.log(`Результат совпадает:        ${same ? 'да' : 'НЕТ'}`);
console.log(`Инварианты:                 ${full.invariants.ok && one.invariants.ok ? 'выполнены' : 'НАРУШЕНЫ'}`);
console.log(`Проводок:                   ${db.prepare('SELECT COUNT(*) AS n FROM ledger_entries').get().n}`);
console.log(`Прибыль:                    ${summaryAfterFull.profit} ₽`);

db.close();
if (!same || !full.invariants.ok || !one.invariants.ok) process.exit(1);