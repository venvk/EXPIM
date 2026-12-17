// ============================================================================
//  Инкрементальный пересчёт: пересчёт одного товара должен давать ровно тот же
//  результат, что полный пересчёт всей базы. Иначе оптимизация — это дефект.
// ============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { openDb, seedDb, rebuild, addReceipt, addSale } from '../src/db.js';
import { getSummary, getStock, getLedger } from '../src/repo.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const seed = JSON.parse(readFileSync(join(ROOT, 'data', 'seed.json'), 'utf8'));

const fresh = () => {
  const db = openDb(':memory:');
  seedDb(db, seed);
  return db;
};

/** Слепок всех показателей, не зависящий от внутренних id. */
const snapshot = (db) => JSON.stringify({
  summary: getSummary(db),
  stock: { totals: getStock(db).totals, byProduct: getStock(db).by_product },
  ledger: getLedger(db).map((e) => [e.date, e.account, e.amount, e.memo]).sort(),
});

test('пересчёт одного товара совпадает с полным пересчётом', () => {
  const db = fresh();
  const productB = db.prepare("SELECT id FROM products WHERE sku = 'B'").get().id;

  addReceipt(db, { product: 'B', date: '2025-12-08', qty: 2, unit_cost: 700 });
  addSale(db, {
    product: 'B', marketplace: 'OZON', date: '2025-12-09', qty: 1, unit_price: 1100,
    expenses: { commission: 100, logistics: 40 },
  });

  const scoped = rebuild(db, { products: [productB] });
  const afterScoped = snapshot(db);

  const full = rebuild(db);
  const afterFull = snapshot(db);

  assert.equal(afterScoped, afterFull, 'инкрементальный результат равен полному');
  assert.equal(scoped.invariants.ok, true);
  assert.equal(full.invariants.ok, true);
  db.close();
});

test('пересчёт одного товара не трогает показатели других товаров', () => {
  const db = fresh();
  const productA = db.prepare("SELECT id FROM products WHERE sku = 'A'").get().id;
  const beforeA = getStock(db).by_product.find((r) => r.sku === 'A');
  const beforeB = getStock(db).by_product.find((r) => r.sku === 'B');

  // добавляем поступление по товару A и пересчитываем только A
  addReceipt(db, { product: 'A', date: '2025-12-08', qty: 2, unit_cost: 900 });
  rebuild(db, { products: [productA] });

  const afterA = getStock(db).by_product.find((r) => r.sku === 'A');
  const afterB = getStock(db).by_product.find((r) => r.sku === 'B');
  assert.deepEqual(
    [afterB.qty, afterB.value],
    [beforeB.qty, beforeB.value],
    'товар B не изменился',
  );
  assert.equal(afterA.qty, beforeA.qty + 2, 'поступление по A учтено');
  db.close();
});