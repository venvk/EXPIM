// ============================================================================
//  Слой доступа к данным: открытие БД, справочники, пересчёт FIFO и журнала
//  проводок. Всё синхронно (node:sqlite) — для прототипа это плюс: любой
//  API-запрос видит согласованное состояние сразу после пересчёта.
// ============================================================================

import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { computeFifo, averageCostOfSale } from './fifo.js';

import { assertInvariants } from './invariants.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const SCHEMA_SQL = readFileSync(join(__dirname, 'schema.sql'), 'utf8');

// ---------------------------------------------------------------------------
//  Миграции. Версия хранится в PRAGMA user_version — так схему можно менять на
//  работающей базе, не пересоздавая её. Каждая миграция применяется один раз
//  и в транзакции: упавшая миграция не оставит базу в промежуточном состоянии.
// ---------------------------------------------------------------------------
export const MIGRATIONS = [
  {
    version: 1,
    name: 'базовая схема',
    up: (db) => db.exec(SCHEMA_SQL),
  },
  {
    version: 2,
    name: 'индекс журнала по источнику операции',
    up: (db) => db.exec(
      'CREATE INDEX IF NOT EXISTS idx_ledger_source ON ledger_entries(source_type, source_id)',
    ),
  },
];

export function migrate(db, { quiet = false } = {}) {
  const current = db.prepare('PRAGMA user_version').get().user_version;
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    db.exec('BEGIN');
    try {
      m.up(db);
      db.exec(`PRAGMA user_version = ${m.version}`); // номер — наша константа, не пользовательский ввод
      db.exec('COMMIT');
      if (!quiet) console.log(`· миграция ${m.version}: ${m.name}`);
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return db.prepare('PRAGMA user_version').get().user_version;
}

export function openDb(file = ':memory:') {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  migrate(db, { quiet: file === ':memory:' });
  return db;
}

// ------------------------------------------------------------- справочники
export function ensureMarketplace(db, code, name) {
  db.prepare(
    'INSERT INTO marketplaces(code, name) VALUES (?, ?) ON CONFLICT(code) DO NOTHING',
  ).run(code, name ?? code);
  return db.prepare('SELECT id FROM marketplaces WHERE code = ?').get(code).id;
}

/** Принимает id, sku или название товара. Создаёт товар, если его нет. */
export function ensureProduct(db, ref) {
  if (ref == null) throw new Error('Товар не указан');
  const byId = db.prepare('SELECT id FROM products WHERE id = ?').get(ref);
  if (byId) return byId.id;
  const byKey = db
    .prepare('SELECT id FROM products WHERE sku = ? OR name = ?')
    .get(String(ref), String(ref));
  if (byKey) return byKey.id;
  // «Б» должно находить «Товар Б» — иначе легко создать дубль товара.
  const bySuffix = db
    .prepare(
      `SELECT id FROM products
       WHERE name LIKE '% ' || ? OR name LIKE ? || ' %' OR name LIKE '%' || ?
       ORDER BY id LIMIT 1`,
    )
    .get(String(ref), String(ref), String(ref));
  if (bySuffix) return bySuffix.id;
  const sku = String(ref);
  db.prepare('INSERT INTO products(sku, name) VALUES (?, ?)').run(sku, sku);
  return db.prepare('SELECT id FROM products WHERE sku = ?').get(sku).id;
}

export function ensureMarketplaceLink(db, productId, marketplaceId, externalId) {
  if (!externalId) return;
  db.prepare(
    `INSERT INTO marketplace_products(product_id, marketplace_id, external_id)
     VALUES (?, ?, ?)
     ON CONFLICT(marketplace_id, external_id) DO NOTHING`,
  ).run(productId, marketplaceId, externalId);
}

// --------------------------------------------------------------- наполнение
export function seedDb(db, seed) {
  for (const m of seed.marketplaces ?? []) ensureMarketplace(db, m.code, m.name);
  for (const p of seed.products ?? []) {
    ensureProduct(db, p.sku);
    db.prepare('UPDATE products SET name = ? WHERE sku = ?').run(p.name, p.sku);
  }
  for (const mp of seed.marketplace_products ?? []) {
    ensureMarketplaceLink(
      db,
      ensureProduct(db, mp.product),
      marketplaceId(db, mp.marketplace),
      mp.external_id,
    );
  }
  for (const r of seed.receipts ?? []) {
    db.prepare(
      `INSERT INTO receipts(product_id, date, qty, unit_cost, source, external_key)
       VALUES (?, ?, ?, ?, 'manual', ?)`,
    ).run(
      ensureProduct(db, r.product ?? r.product_id),
      r.date,
      r.qty,
      r.unit_cost,
      r.external_key ?? null,
    );
  }
  for (const s of seed.sales ?? []) {
    const mpId = marketplaceId(db, s.marketplace ?? s.marketplace_id);
    const info = db
      .prepare(
        `INSERT INTO sales(product_id, marketplace_id, date, qty, unit_price, source, external_key)
         VALUES (?, ?, ?, ?, ?, 'manual', ?)`,
      )
      .run(
        ensureProduct(db, s.product ?? s.product_id),
        mpId,
        s.date,
        s.qty,
        s.unit_price,
        s.external_key ? s.external_key.replace('{mp}', String(mpId)) : null,
      );
    applyExpenses(db, Number(info.lastInsertRowid), s.expenses, s.qty);
  }
  for (const ret of seed.returns ?? []) addReturn(db, ret);
  return rebuild(db);
}

export function marketplaceId(db, ref) {
  if (typeof ref === 'number' || /^\d+$/.test(String(ref))) {
    const row = db.prepare('SELECT id FROM marketplaces WHERE id = ?').get(Number(ref));
    if (row) return row.id;
  }
  const row = db
    .prepare('SELECT id FROM marketplaces WHERE code = ? OR name = ?')
    .get(String(ref), String(ref));
  if (!row) throw new Error(`Маркетплейс не найден: ${ref}`);
  return row.id;
}

/** Расходы можно задать объектом (по видам) либо суммой на единицу. */
export function applyExpenses(db, saleId, expenses, qty = 1) {
  if (expenses == null) return;
  const rows = typeof expenses === 'number'
    ? [['other', expenses]]
    : Object.entries(expenses).filter(([, v]) => v != null && Number(v) !== 0);
  const ins = db.prepare(
    `INSERT INTO sale_expenses(sale_id, kind, amount) VALUES (?, ?, ?)
     ON CONFLICT(sale_id, kind) DO UPDATE SET amount = excluded.amount`,
  );
  for (const [kind, value] of rows) ins.run(saleId, kind, Number(value));
}

export function addReceipt(db, { product, date, qty, unit_cost, supplier, doc_no, external_key }) {
  const info = db
    .prepare(
      `INSERT INTO receipts(product_id, supplier_id, doc_no, date, qty, unit_cost, source, external_key)
       VALUES (?, ?, ?, ?, ?, ?, 'manual', ?)`,
    )
    .run(
      ensureProduct(db, product),
      supplier ? ensureSupplier(db, supplier) : null,
      doc_no ?? null,
      date,
      Number(qty),
      Number(unit_cost),
      external_key ?? null,
    );
  return Number(info.lastInsertRowid);
}

export function addSale(db, { product, marketplace, date, qty, unit_price, expenses, external_key }) {
  const info = db
    .prepare(
      `INSERT INTO sales(product_id, marketplace_id, date, qty, unit_price, source, external_key)
       VALUES (?, ?, ?, ?, ?, 'manual', ?)`,
    )
    .run(
      ensureProduct(db, product),
      marketplaceId(db, marketplace),
      date,
      Number(qty),
      Number(unit_price),
      external_key ?? null,
    );
  const saleId = Number(info.lastInsertRowid);
  applyExpenses(db, saleId, expenses, Number(qty));
  return saleId;
}

export function addReturn(db, { sale_id, product, marketplace, date, qty, unit_price }) {
  const info = db
    .prepare(
      `INSERT INTO returns(sale_id, product_id, marketplace_id, date, qty, unit_price, external_key)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      sale_id ?? null,
      ensureProduct(db, product),
      marketplaceId(db, marketplace),
      date,
      Number(qty),
      Number(unit_price ?? 0),
      `return:${date}:${product}:${qty}:${Math.random().toString(36).slice(2, 8)}`,
    );
  return Number(info.lastInsertRowid);
}

function ensureSupplier(db, name) {
  db.prepare('INSERT INTO suppliers(name) VALUES (?) ON CONFLICT(name) DO NOTHING').run(name);
  return db.prepare('SELECT id FROM suppliers WHERE name = ?').get(name).id;
}

// ------------------------------------------------------------- пересчёт
/**
 * Полный пересчёт производных данных: возвраты -> партии -> FIFO -> проводки.
 * Идемпотентно: можно вызывать после любой мутации.
 */
export function rebuild(db) {
  // Весь пересчёт — одна транзакция: при ошибке база остаётся в прежнем
  // согласованном состоянии, а не в полупересчитанном.
  const own = !db.isTransaction;
  if (own) db.exec('BEGIN');
  try {
    const result = rebuildInner(db);
    if (own) db.exec('COMMIT');
    return result;
  } catch (err) {
    if (own) db.exec('ROLLBACK');
    throw err;
  }
}

function rebuildInner(db) {
  // 0. Сначала убираем прошлую расшифровку FIFO — обязательно ДО удаления
  //    партий возвратов, иначе внешний ключ fifo_consumptions.receipt_id
  //    не даст их удалить.
  db.exec('DELETE FROM fifo_consumptions');

  // 1. Себестоимость возвращаемой единицы: FIFO-стоимость связанной продажи,
  //    посчитанная только по закупочным партиям (без партий возвратов).
  //    Это чистая функция от receipts/sales, поэтому цифра не зависит от того,
  //    сколько раз уже пересчитывали: первый и десятый пересчёт дают одно и то же.
  const purchaseReceipts = db
    .prepare("SELECT id, product_id, date, qty, unit_cost FROM receipts WHERE source <> 'return'")
    .all();
  const sales = db.prepare('SELECT id, product_id, date, qty FROM sales').all();
  const avgBySale = new Map();
  for (const c of computeFifo(purchaseReceipts, sales).consumptions) {
    if (c.receipt_id == null) continue; // строки нехватки в среднюю не входят
    const acc = avgBySale.get(c.sale_id) ?? { amount: 0, qty: 0 };
    acc.amount += c.amount;
    acc.qty += c.qty;
    avgBySale.set(c.sale_id, acc);
  }

  // Возвраты хранятся как партии по средней себестоимости связанной продажи.
  db.exec("DELETE FROM receipts WHERE source = 'return'");
  const insertReceipt = db.prepare(
    `INSERT INTO receipts(product_id, date, qty, unit_cost, source, external_key, doc_no)
     VALUES (?, ?, ?, ?, 'return', ?, ?)`,
  );
  for (const ret of db.prepare('SELECT * FROM returns ORDER BY date, id').all()) {
    const acc = ret.sale_id != null ? avgBySale.get(ret.sale_id) : null;
    const cost = acc && acc.qty > 0 ? acc.amount / acc.qty : averageStockCost(db, ret.product_id);
    insertReceipt.run(
      ret.product_id,
      ret.date,
      ret.qty,
      round(cost),
      `return:${ret.id}`,
      `Возврат #${ret.id}`,
    );
  }

  // 2. FIFO по всем партиям.
  const receipts = db
    .prepare('SELECT id, product_id, date, qty, unit_cost FROM receipts')
    .all();
  const { consumptions, anomalies } = computeFifo(receipts, sales);

  const insertConsumption = db.prepare(
    `INSERT INTO fifo_consumptions(sale_id, receipt_id, qty, unit_cost, amount)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const c of consumptions) {
    insertConsumption.run(c.sale_id, c.receipt_id, c.qty, c.unit_cost, c.amount);
  }

  // 3. Финансовый журнал.
  rebuildLedger(db);

  // 4. Законы модели: остатки неотрицательны, поступило = списано + осталось,
  //    журнал сходится с операциями. Нарушение бросает исключение, и транзакция
  //    откатывается целиком — некорректные показатели в базу не попадут.
  const invariants = assertInvariants(db);

  return { anomalies, invariants };
}

function averageStockCost(db, productId) {
  const row = db
    .prepare(
      `SELECT SUM(r.qty * r.unit_cost) AS amount, SUM(r.qty) AS qty
       FROM receipts r WHERE r.product_id = ?`,
    )
    .get(productId);
  return row.qty > 0 ? row.amount / row.qty : 0;
}

/**
 * Журнал проводок. Соглашение о знаках: выручка «+», себестоимость и расходы
 * «−». Тогда прибыль = SUM(amount) — и любую цифру отчёта можно развернуть
 * до конкретных операций (требование «детализация расчётов»).
 */
export function rebuildLedger(db) {
  db.exec('DELETE FROM ledger_entries');
  const ins = db.prepare(
    `INSERT INTO ledger_entries(date, account, amount, product_id, marketplace_id, source_type, source_id, memo)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  for (const s of db.prepare('SELECT * FROM sales').all()) {
    ins.run(
      s.date,
      'revenue',
      round(s.qty * s.unit_price),
      s.product_id,
      s.marketplace_id,
      'sale',
      s.id,
      `Выручка: ${s.qty} × ${s.unit_price} ₽`,
    );
  }

  const cogs = db
    .prepare(
      `SELECT f.amount, f.qty, f.unit_cost, s.date, s.product_id, s.marketplace_id, s.id AS sale_id
       FROM fifo_consumptions f JOIN sales s ON s.id = f.sale_id
       WHERE f.receipt_id IS NOT NULL`,
    )
    .all();
  for (const c of cogs) {
    ins.run(
      c.date,
      'cogs',
      round(-c.amount),
      c.product_id,
      c.marketplace_id,
      'cogs',
      c.sale_id,
      `FIFO: ${c.qty} × ${c.unit_cost} ₽`,
    );
  }

  const expenses = db
    .prepare(
      `SELECT e.amount, e.kind, s.date, s.product_id, s.marketplace_id, s.id AS sale_id
       FROM sale_expenses e JOIN sales s ON s.id = e.sale_id`,
    )
    .all();
  const KIND_LABEL = {
    commission: 'Комиссия',
    logistics: 'Логистика',
    ads: 'Реклама',
    other: 'Прочие',
  };
  for (const e of expenses) {
    ins.run(
      e.date,
      'expense',
      round(-e.amount),
      e.product_id,
      e.marketplace_id,
      'expense',
      e.sale_id,
      `${KIND_LABEL[e.kind] ?? e.kind}`,
    );
  }

  const returns = db
    .prepare(
      `SELECT rt.id, rt.date, rt.qty, rt.unit_price, rt.product_id, rt.marketplace_id,
              rc.unit_cost AS lot_cost
       FROM returns rt
       LEFT JOIN receipts rc ON rc.source = 'return' AND rc.external_key = 'return:' || rt.id
       ORDER BY rt.date, rt.id`,
    )
    .all();
  for (const r of returns) {
    ins.run(
      r.date,
      'revenue',
      round(-r.qty * r.unit_price),
      r.product_id,
      r.marketplace_id,
      'return',
      r.id,
      `Возврат: ${r.qty} × ${r.unit_price} ₽`,
    );
    // Товар снова на складе — списанная ранее себестоимость восстанавливается.
    // Без этой проводки единица была бы посчитана и в расходах, и в запасе.
    if (r.lot_cost) {
      ins.run(
        r.date,
        'cogs',
        round(r.qty * r.lot_cost),
        r.product_id,
        r.marketplace_id,
        'return',
        r.id,
        `Возврат себестоимости: ${r.qty} × ${r.lot_cost} ₽`,
      );
    }
  }
}

function round(n) {
  return Math.round(n * 1e6) / 1e6;
}

/**
 * Политика хранения сырых событий: удаляются старые ревизии, последняя
 * ревизия каждой операции остаётся всегда — на ней держится проекция.
 * Без этого raw_events растёт бесконечно.
 */
export function pruneRawEvents(db, { keepDays = 90 } = {}) {
  const info = db
    .prepare(
      `DELETE FROM raw_events
       WHERE received_at < datetime('now', ?)
         AND revision < (SELECT MAX(r2.revision) FROM raw_events r2
                         WHERE r2.marketplace_id = raw_events.marketplace_id
                           AND r2.entity = raw_events.entity
                           AND r2.external_id = raw_events.external_id)`,
    )
    .run(`-${Number(keepDays)} days`);
  return Number(info.changes);
}

export { averageCostOfSale };
