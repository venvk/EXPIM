//  Слой доступа к данным: открытие БД, справочники, пересчёт FIFO и журнала
//  проводок. Всё синхронно (node:sqlite), для прототипа это плюс: любой
//  API-запрос видит согласованное состояние сразу после пересчёта.

import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { computeFifo, averageCostOfSale } from './fifo.js';

import { assertInvariants } from './invariants.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const SCHEMA_SQL = readFileSync(join(__dirname, 'schema.sql'), 'utf8');

// ---------------------------------------------------------------------------
//  Миграции. Версия хранится в PRAGMA user_version, так схему можно менять на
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
  {
    version: 3,
    name: 'отчёты площадок о выплатах (сверка)',
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS payouts (
        id                INTEGER PRIMARY KEY,
        marketplace_id    INTEGER NOT NULL REFERENCES marketplaces(id),
        period_from       TEXT NOT NULL,
        period_to         TEXT NOT NULL,
        reported_revenue  REAL NOT NULL DEFAULT 0,
        reported_expenses REAL NOT NULL DEFAULT 0,
        external_key      TEXT UNIQUE,
        received_at       TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_payouts_period
        ON payouts(marketplace_id, period_from, period_to);
    `),
  },
  {
    version: 4,
    name: 'настройки (ставка налога и база)',
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT OR IGNORE INTO settings(key, value) VALUES ('tax_rate_pct', '0');
      INSERT OR IGNORE INTO settings(key, value) VALUES ('tax_base', 'revenue');
      INSERT OR IGNORE INTO settings(key, value) VALUES ('company_name', 'EXPIM');
    `),
  },
  {
    version: 5,
    name: 'журнал действий пользователей',
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id        INTEGER PRIMARY KEY,
        at        TEXT NOT NULL DEFAULT (datetime('now')),
        actor     TEXT,
        role      TEXT,
        action    TEXT NOT NULL,
        entity    TEXT,
        entity_id INTEGER,
        details   TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at DESC);
    `),
  },
];

// ---------------------------------------------------------------------------
//  Настройки. Налоги по умолчанию выключены (ставка 0), пока собственник не
//  включит их сам, отчётность не меняется.
// ---------------------------------------------------------------------------
export function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(db, key, value) {
  db.prepare(
    `INSERT INTO settings(key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
  ).run(String(key), String(value));
}

export function allSettings(db) {
  return Object.fromEntries(
    db.prepare('SELECT key, value FROM settings ORDER BY key').all().map((r) => [r.key, r.value]),
  );
}

/** Ставка налога в процентах: 0, если не настроена или задана некорректно. */
export function taxRatePct(db) {
  const n = Number(getSetting(db, 'tax_rate_pct', '0'));
  return Number.isFinite(n) && n > 0 && n <= 100 ? n : 0;
}

// ---------------------------------------------------------------------------
//  Журнал действий: кто и что изменил. Пишется на каждую успешную мутацию.
// ---------------------------------------------------------------------------
export function logAudit(db, { actor = null, role = null, action, entity = null, entityId = null, details = null }) {
  db.prepare(
    `INSERT INTO audit_log(actor, role, action, entity, entity_id, details)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(actor, role, action, entity, entityId, details);
}

export function getAudit(db, limit = 100) {
  const n = Math.min(Math.max(Number(limit) || 100, 1), 1000);
  return db.prepare(`SELECT * FROM audit_log ORDER BY id DESC LIMIT ${n}`).all();
}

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
  // «Б» должно находить «Товар Б», иначе легко создать дубль товара.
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
/**
 * Пересчёт производных данных.
 * @param {object} [opts]
 * @param {number[]|null} [opts.products], если задан, пересчитываются только эти
 *   товары (FIFO считается по товару независимо, поэтому это корректно и в разы
 *   быстрее на больших историях). Инварианты проверяются всегда по всей базе.
 */
export function rebuild(db, { products = null } = {}) {
  // Весь пересчёт, одна транзакция: при ошибке база остаётся в прежнем
  // согласованном состоянии, а не в полупересчитанном.
  const own = !db.isTransaction;
  if (own) db.exec('BEGIN');
  try {
    const result = rebuildInner(db, products);
    if (own) db.exec('COMMIT');
    return result;
  } catch (err) {
    if (own) db.exec('ROLLBACK');
    throw err;
  }
}

/** Область пересчёта: null, вся база, массив, только перечисленные товары. */
function scopeInfo(products) {
  if (!products) return { scoped: false, empty: false, ids: [], params: [], marks: '' };
  const ids = [...new Set(products.map(Number).filter((n) => Number.isFinite(n)))];
  if (!ids.length) return { scoped: true, empty: true, ids: [], params: [], marks: '' };
  return {
    scoped: true,
    empty: false,
    ids,
    params: ids,
    marks: `(${ids.map(() => '?').join(',')})`,
  };
}

function rebuildInner(db, products) {
  const s = scopeInfo(products);
  if (s.empty) {
    // Ни одна операция не относится к указанным товарам, пересчитывать нечего.
    return { anomalies: [], invariants: assertInvariants(db) };
  }
  const byProduct = s.scoped ? ` AND product_id IN ${s.marks}` : '';
  const bySaleProduct = s.scoped ? ` AND s.product_id IN ${s.marks}` : '';
  const byReturnProduct = s.scoped ? ` AND rt.product_id IN ${s.marks}` : '';

  // 0. Прошлая расшифровка FIFO в области пересчёта, обязательно ДО удаления
  //    партий возвратов, иначе внешний ключ fifo_consumptions.receipt_id
  //    не даст их удалить.
  db.prepare(
    `DELETE FROM fifo_consumptions
     WHERE sale_id IN (SELECT s.id FROM sales s WHERE 1 = 1${bySaleProduct})`,
  ).run(...s.params);

  // 1. Себестоимость возвращаемой единицы: FIFO-стоимость связанной продажи,
  //    посчитанная только по закупочным партиям (без партий возвратов).
  //    Это чистая функция от receipts/sales, поэтому цифра не зависит от того,
  //    сколько раз уже пересчитывали.
  const purchaseReceipts = db
    .prepare(`SELECT id, product_id, date, qty, unit_cost FROM receipts WHERE source <> 'return'${byProduct}`)
    .all(...s.params);
  const sales = db
    .prepare(`SELECT id, product_id, date, qty FROM sales WHERE 1 = 1${byProduct}`)
    .all(...s.params);
  const avgBySale = new Map();
  for (const c of computeFifo(purchaseReceipts, sales).consumptions) {
    if (c.receipt_id == null) continue; // строки нехватки в среднюю не входят
    const acc = avgBySale.get(c.sale_id) ?? { amount: 0, qty: 0 };
    acc.amount += c.amount;
    acc.qty += c.qty;
    avgBySale.set(c.sale_id, acc);
  }

  // Возвраты хранятся как партии по средней себестоимости связанной продажи.
  db.prepare(`DELETE FROM receipts WHERE source = 'return'${byProduct}`).run(...s.params);
  const insertReceipt = db.prepare(
    `INSERT INTO receipts(product_id, date, qty, unit_cost, source, external_key, doc_no)
     VALUES (?, ?, ?, ?, 'return', ?, ?)`,
  );
  for (const ret of db
    .prepare(`SELECT rt.* FROM returns rt WHERE 1 = 1${byReturnProduct} ORDER BY rt.date, rt.id`)
    .all(...s.params)) {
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

  // 2. FIFO по партиям области пересчёта.
  const receipts = db
    .prepare(`SELECT id, product_id, date, qty, unit_cost FROM receipts WHERE 1 = 1${byProduct}`)
    .all(...s.params);
  const { consumptions, anomalies } = computeFifo(receipts, sales);

  const insertConsumption = db.prepare(
    `INSERT INTO fifo_consumptions(sale_id, receipt_id, qty, unit_cost, amount)
     VALUES (?, ?, ?, ?, ?)`,
  );
  for (const c of consumptions) {
    insertConsumption.run(c.sale_id, c.receipt_id, c.qty, c.unit_cost, c.amount);
  }

  // 3. Финансовый журнал в области пересчёта.
  rebuildLedger(db, { products });

  // 4. Законы модели проверяются по всей базе. Нарушение бросает исключение,
  //    и транзакция откатывается целиком, некорректные показатели не запишутся.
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
 * «−». Тогда прибыль = SUM(amount), и любую цифру отчёта можно развернуть
 * до конкретных операций (требование «детализация расчётов»).
 */
export function rebuildLedger(db, { products = null } = {}) {
  const s = scopeInfo(products);
  if (s.empty) return;
  const byProduct = s.scoped ? ` AND product_id IN ${s.marks}` : '';
  const bySaleProduct = s.scoped ? ` AND s.product_id IN ${s.marks}` : '';
  const byReturnProduct = s.scoped ? ` AND rt.product_id IN ${s.marks}` : '';

  db.prepare(`DELETE FROM ledger_entries WHERE 1 = 1${byProduct}`).run(...s.params);

  const ins = db.prepare(
    `INSERT INTO ledger_entries(date, account, amount, product_id, marketplace_id, source_type, source_id, memo)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  for (const sale of db
    .prepare(`SELECT * FROM sales WHERE 1 = 1${byProduct}`)
    .all(...s.params)) {
    ins.run(
      sale.date,
      'revenue',
      round(sale.qty * sale.unit_price),
      sale.product_id,
      sale.marketplace_id,
      'sale',
      sale.id,
      `Выручка: ${sale.qty} × ${sale.unit_price} ₽`,
    );
  }

  const cogs = db
    .prepare(
      `SELECT f.amount, f.qty, f.unit_cost, s.date, s.product_id, s.marketplace_id, s.id AS sale_id
       FROM fifo_consumptions f JOIN sales s ON s.id = f.sale_id
       WHERE f.receipt_id IS NOT NULL${bySaleProduct}`,
    )
    .all(...s.params);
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
       FROM sale_expenses e JOIN sales s ON s.id = e.sale_id
       WHERE 1 = 1${bySaleProduct}`,
    )
    .all(...s.params);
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

  // Налог. По умолчанию ставка 0, проводок нет и отчётность не меняется.
  // Проводка на каждую продажу, чтобы налог разворачивался до операции.
  const rate = taxRatePct(db);
  if (rate > 0) {
    const taxBaseOf = (qty, price) => round(qty * price);
    for (const sale of db
      .prepare(`SELECT * FROM sales WHERE 1 = 1${byProduct}`)
      .all(...s.params)) {
      const base = taxBaseOf(sale.qty, sale.unit_price);
      const amount = round((base * rate) / 100);
      if (amount === 0) continue;
      ins.run(
        sale.date,
        'expense',
        round(-amount),
        sale.product_id,
        sale.marketplace_id,
        'tax',
        sale.id,
        `Налог ${rate}%: ${base} ₽`,
      );
    }
  }

  const returns = db
    .prepare(
      `SELECT rt.id, rt.date, rt.qty, rt.unit_price, rt.product_id, rt.marketplace_id,
              rc.unit_cost AS lot_cost
       FROM returns rt
       LEFT JOIN receipts rc ON rc.source = 'return' AND rc.external_key = 'return:' || rt.id
       WHERE 1 = 1${byReturnProduct}
       ORDER BY rt.date, rt.id`,
    )
    .all(...s.params);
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
    // Товар снова на складе, списанная ранее себестоимость восстанавливается.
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
    // Возврат уменьшает базу налога, начисленный налог по этой продаже
    // сторнируется пропорционально возвращённому количеству.
    if (rate > 0) {
      const refund = round((round(r.qty * r.unit_price) * rate) / 100);
      if (refund !== 0) {
        ins.run(
          r.date,
          'expense',
          refund,
          r.product_id,
          r.marketplace_id,
          'tax_refund',
          r.id,
          `Возврат налога ${rate}%: ${round(r.qty * r.unit_price)} ₽`,
        );
      }
    }
  }
}

function round(n) {
  return Math.round(n * 1e6) / 1e6;
}

/**
 * Политика хранения сырых событий: удаляются старые ревизии, последняя
 * ревизия каждой операции остаётся всегда, на ней держится проекция.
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
