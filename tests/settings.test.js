// ============================================================================
//  Налог как настройка. По умолчанию выключен (ставка 0) — цифры не меняются.
//  При включении налог попадает в журнал проводок, поэтому прибыль остаётся
//  равной сумме всех проводок, а налог видно отдельной строкой.
// ============================================================================

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  openDb, seedDb, rebuild, setSetting, getSetting, taxRatePct, addReturn,
} from '../src/db.js';
import { getSummary, getLedger } from '../src/repo.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const seed = JSON.parse(readFileSync(join(ROOT, 'data', 'seed.json'), 'utf8'));

const fresh = () => {
  const db = openDb(':memory:');
  seedDb(db, seed);
  return db;
};

const taxRows = (db) =>
  db.prepare("SELECT * FROM ledger_entries WHERE source_type LIKE 'tax%' ORDER BY id").all();

test('по умолчанию налог выключен: ставка 0 и цифры исходные', () => {
  const db = fresh();
  assert.equal(getSetting(db, 'tax_rate_pct'), '0');
  assert.equal(taxRatePct(db), 0);

  const s = getSummary(db);
  assert.deepEqual(
    [s.revenue, s.cogs, s.expenses, s.tax, s.profit, s.margin_pct],
    [6900, 4000, 1290, 0, 1610, 23.33],
  );
  assert.equal(s.profit_before_tax, 1610, 'без налога прибыль до налога равна чистой');
  assert.equal(taxRows(db).length, 0, 'проводок налога нет');
  db.close();
});

test('ставка 5 % даёт ровно 345 ₽ налога и прибыль 1 265 ₽', () => {
  const db = fresh();
  setSetting(db, 'tax_rate_pct', '5');
  rebuild(db);

  const s = getSummary(db);
  assert.equal(s.tax_rate_pct, 5);
  assert.equal(s.tax, 345, '5 % от выручки 6 900 ₽');
  assert.equal(s.profit_before_tax, 1610, 'прибыль до налога не изменилась');
  assert.equal(s.profit, 1265, '1 610 − 345');
  assert.equal(s.expenses, 1290, 'расходы площадок налогом не считаются');
  db.close();
});

test('при включённом налоге прибыль по-прежнему равна сумме проводок', () => {
  const db = fresh();
  setSetting(db, 'tax_rate_pct', '5');
  rebuild(db);

  const sum = Math.round(getLedger(db).reduce((a, e) => a + e.amount, 0) * 100) / 100;
  assert.equal(sum, getSummary(db).profit);
  db.close();
});

test('налог начисляется по каждой продаже пропорционально её выручке', () => {
  const db = fresh();
  setSetting(db, 'tax_rate_pct', '5');
  rebuild(db);

  const rows = taxRows(db);
  assert.equal(rows.length, 3, 'по одной проводке на продажу');
  assert.deepEqual(
    rows.map((r) => Math.abs(r.amount)),
    [150, 75, 120], // 5 % от 3000, 1500, 2400
  );
  assert.ok(rows.every((r) => r.memo.includes('5%')), 'в основании видна ставка');
  assert.ok(rows.every((r) => r.account === 'expense'), 'налог — расход периода');
  db.close();
});

test('возврат сторнирует налог пропорционально возвращённому количеству', () => {
  const db = fresh();
  setSetting(db, 'tax_rate_pct', '5');
  rebuild(db);

  const sale = db.prepare('SELECT id FROM sales ORDER BY date LIMIT 1').get();
  addReturn(db, {
    sale_id: sale.id, product: 'А', marketplace: 'OZON', date: '2025-12-10', qty: 1, unit_price: 1500,
  });
  rebuild(db);

  const refunds = db
    .prepare("SELECT * FROM ledger_entries WHERE source_type = 'tax_refund'")
    .all();
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].amount, 75, '5 % от 1 500 ₽ возврата');
  assert.ok(refunds[0].memo.includes('Возврат налога'));

  const s = getSummary(db);
  // было 345 налога, вернули 75 → 270
  assert.equal(s.tax, 270);
  const sum = Math.round(getLedger(db).reduce((a, e) => a + e.amount, 0) * 100) / 100;
  assert.equal(sum, s.profit, 'инвариант держится и после возврата');
  db.close();
});