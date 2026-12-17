import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeFifo, computeStock, averageCostOfSale } from '../src/fifo.js';

test('FIFO списывает партии по порядку поступления (данные из задания)', () => {
  const receipts = [
    { id: 1, product_id: 1, date: '2025-12-01', qty: 1, unit_cost: 800 },
    { id: 2, product_id: 1, date: '2025-12-03', qty: 3, unit_cost: 1000 },
    { id: 3, product_id: 2, date: '2025-12-04', qty: 5, unit_cost: 600 },
  ];
  const sales = [
    { id: 1, product_id: 1, date: '2025-12-05', qty: 2 }, // А: 1×800 + 1×1000
    { id: 2, product_id: 1, date: '2025-12-06', qty: 1 }, // А: 1×1000
    { id: 3, product_id: 2, date: '2025-12-07', qty: 2 }, // Б: 2×600
  ];

  const { consumptions, anomalies } = computeFifo(receipts, sales);

  const cogsBySale = new Map();
  for (const c of consumptions) {
    cogsBySale.set(c.sale_id, (cogsBySale.get(c.sale_id) ?? 0) + c.amount);
  }
  assert.equal(cogsBySale.get(1), 1800, 'Продажа 05.12: 800 + 1000');
  assert.equal(cogsBySale.get(2), 1000, 'Продажа 06.12: 1000');
  assert.equal(cogsBySale.get(3), 1200, 'Продажа 07.12: 2×600');
  assert.equal(anomalies.length, 0, 'аномалий быть не должно');

  // Детализация: продажа 05.12 разобрана на две партии
  const sale1 = consumptions.filter((c) => c.sale_id === 1);
  assert.equal(sale1.length, 2);
  assert.deepEqual(
    sale1.map((c) => [c.receipt_id, c.qty, c.unit_cost]),
    [[1, 1, 800], [2, 1, 1000]],
  );
});

test('FIFO: остатки после списаний', () => {
  const receipts = [
    { id: 1, product_id: 1, date: '2025-12-01', qty: 1, unit_cost: 800 },
    { id: 2, product_id: 1, date: '2025-12-03', qty: 3, unit_cost: 1000 },
  ];
  const sales = [{ id: 1, product_id: 1, date: '2025-12-05', qty: 2 }];
  const { consumptions } = computeFifo(receipts, sales);
  const stock = computeStock(receipts, consumptions);

  assert.equal(stock.length, 1, 'партия 01.12 израсходована полностью');
  assert.equal(stock[0].receipt_id, 2);
  assert.equal(stock[0].qty_left, 2);
  assert.equal(stock[0].value_left, 2000);
});

test('FIFO: продажа раньше поступления помечается аномалией', () => {
  const receipts = [{ id: 1, product_id: 1, date: '2025-12-10', qty: 1, unit_cost: 500 }];
  const sales = [{ id: 1, product_id: 1, date: '2025-12-05', qty: 1 }];
  const { anomalies } = computeFifo(receipts, sales);
  assert.equal(anomalies.length, 1);
  assert.equal(anomalies[0].type, 'negative_stock');
});

test('FIFO: нехватка остатка не «съедает» чужие данные и попадает в аномалии', () => {
  const receipts = [{ id: 1, product_id: 1, date: '2025-12-01', qty: 1, unit_cost: 100 }];
  const sales = [{ id: 1, product_id: 1, date: '2025-12-02', qty: 3 }];
  const { consumptions, anomalies, shortages } = computeFifo(receipts, sales);
  const cogs = consumptions.reduce((a, c) => a + c.amount, 0);
  assert.equal(cogs, 100, 'себестоимость только по имеющейся партии');
  assert.equal(shortages[0].qty, 2);
  assert.ok(anomalies.some((a) => a.type === 'shortage'));
});

test('средняя себестоимость продажи', () => {
  assert.equal(
    averageCostOfSale([{ qty: 1, amount: 800 }, { qty: 1, amount: 1000 }]),
    900,
  );
  assert.equal(averageCostOfSale([]), 0);
});
