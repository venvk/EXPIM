// ============================================================================
//  FIFO-движок. Чистые функции без БД — легко тестируются (tests/fifo.test.js).
//
//  Вход: партии поступлений и продажи (по одной строке на операцию).
//  Выход: детализация списаний (какая продажа из какой партии и по какой цене)
//         + список аномалий (продажа раньше поступления / нехватка остатка).
//
//  Почему пересчёт «с нуля», а не инкрементально: данные маркетплейсов
//  приходят задним числом. Полный идемпотентный пересчёт по товару даёт
//  корректный результат независимо от порядка поступления данных.
// ============================================================================

const EPS = 1e-9;

/**
 * @param {Array<{id:number, product_id:number, date:string, qty:number, unit_cost:number}>} receipts
 * @param {Array<{id:number, product_id:number, date:string, qty:number}>} sales
 */
export function computeFifo(receipts, sales) {
  const lotsByProduct = new Map();
  for (const r of receipts) {
    if (!lotsByProduct.has(r.product_id)) lotsByProduct.set(r.product_id, []);
    lotsByProduct.get(r.product_id).push({
      receipt_id: r.id,
      date: r.date,
      unit_cost: r.unit_cost,
      remaining: r.qty,
      seq: r.id,
    });
  }
  for (const lots of lotsByProduct.values()) {
    lots.sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : a.seq - b.seq,
    );
  }

  const salesByProduct = new Map();
  for (const s of sales) {
    if (!salesByProduct.has(s.product_id)) salesByProduct.set(s.product_id, []);
    salesByProduct.get(s.product_id).push(s);
  }
  for (const list of salesByProduct.values()) {
    list.sort((a, b) =>
      a.date < b.date ? -1 : a.date > b.date ? 1 : a.id - b.id,
    );
  }

  const consumptions = [];
  const anomalies = [];
  const shortages = [];

  for (const [productId, productSales] of salesByProduct) {
    const lots = lotsByProduct.get(productId) ?? [];
    for (const sale of productSales) {
      let need = sale.qty;

      for (const lot of lots) {
        if (need <= EPS) break;
        if (lot.remaining <= EPS) continue;

        const take = Math.min(lot.remaining, need);
        lot.remaining -= take;
        need -= take;

        consumptions.push({
          sale_id: sale.id,
          receipt_id: lot.receipt_id,
          qty: round(take),
          unit_cost: lot.unit_cost,
          amount: round(take * lot.unit_cost),
        });

        // Продажа «съела» партию, поступившую позже — отрицательный остаток.
        if (lot.date > sale.date) {
          anomalies.push({
            type: 'negative_stock',
            sale_id: sale.id,
            receipt_id: lot.receipt_id,
            qty: round(take),
            message:
              `Продажа ${sale.date} списана из партии ${lot.date}` +
              ` (продажа раньше поступления)`,
          });
        }
      }

      // Остатка не хватило: фиксируем нехватку, себестоимость = 0 (нет партии).
      if (need > EPS) {
        consumptions.push({
          sale_id: sale.id,
          receipt_id: null,
          qty: round(need),
          unit_cost: 0,
          amount: 0,
          shortage: true,
        });
        shortages.push({ sale_id: sale.id, qty: round(need) });
        anomalies.push({
          type: 'shortage',
          sale_id: sale.id,
          qty: round(need),
          message: `По продаже ${sale.date} не хватило остатка: ${round(need)} шт`,
        });
      }
    }
  }

  return { consumptions, anomalies, shortages };
}

/** Взвешенная средняя себестоимость списаний конкретной продажи. */
export function averageCostOfSale(consumptions) {
  const sum = consumptions.reduce(
    (acc, c) => ({ qty: acc.qty + c.qty, amount: acc.amount + c.amount }),
    { qty: 0, amount: 0 },
  );
  return sum.qty > 0 ? round(sum.amount / sum.qty) : 0;
}

/** Остатки по партиям: партия минус списанное. Тоже чистая функция. */
export function computeStock(receipts, consumptions) {
  const consumedByReceipt = new Map();
  for (const c of consumptions) {
    if (c.receipt_id == null) continue;
    consumedByReceipt.set(
      c.receipt_id,
      (consumedByReceipt.get(c.receipt_id) ?? 0) + c.qty,
    );
  }
  return receipts
    .map((r) => {
      const out = consumedByReceipt.get(r.id) ?? 0;
      const left = round(r.qty - out);
      return {
        receipt_id: r.id,
        product_id: r.product_id,
        receipt_date: r.date,
        qty_in: r.qty,
        qty_out: round(out),
        qty_left: left,
        unit_cost: r.unit_cost,
        value_left: round(left * r.unit_cost),
      };
    })
    .filter((row) => row.qty_left > EPS);
}

function round(n) {
  return Math.round(n * 1e6) / 1e6;
}
