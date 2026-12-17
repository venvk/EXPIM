//  Отчётный слой. Все цифры интерфейса берутся отсюда.
//  Источники: v_sales_pnl (продажа + FIFO-себестоимость + расходы),
//  ledger_entries (журнал проводок для детализации), v_stock_lots (остатки).

function period(alias, from, to) {
  const where = [];
  const params = [];
  if (from) { where.push(`${alias}.date >= ?`); params.push(from); }
  if (to)   { where.push(`${alias}.date <= ?`); params.push(to); }
  return { clause: where.length ? ` AND ${where.join(' AND ')}` : '', params };
}

const round = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

// --------------------------------------------------------------- KPI-сводка
const isoOf = (d) => d.toISOString().slice(0, 10);

function shiftIso(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return isoOf(d);
}

/** Предыдущее окно той же длины, для сравнения «стало / было». */
function previousPeriod(from, to) {
  if (!from || !to) return null;
  const days = Math.round(
    (new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000,
  ) + 1;
  if (days <= 0) return null;
  const prevTo = shiftIso(from, -1);
  return { from: shiftIso(prevTo, -(days - 1)), to: prevTo };
}

/** Ставка налога из настроек. 0, налог выключен (поведение по умолчанию). */
function taxRatePct(db) {
  try {
    const n = Number(
      db.prepare("SELECT value FROM settings WHERE key = 'tax_rate_pct'").get()?.value ?? 0,
    );
    return Number.isFinite(n) && n > 0 && n <= 100 ? n : 0;
  } catch {
    return 0; // база старше миграции настроек
  }
}

/** Финансовый итог за окно, единственный источник всех денежных KPI. */
function financeTotals(db, from, to) {
  const p = period('l', from, to);
  const fin = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN account = 'revenue' THEN amount END), 0) AS revenue,
         COALESCE(-SUM(CASE WHEN account = 'cogs'    THEN amount END), 0) AS cogs,
         COALESCE(-SUM(CASE WHEN account = 'expense' AND source_type NOT LIKE 'tax%' THEN amount END), 0) AS expenses,
         COALESCE(-SUM(CASE WHEN account = 'expense' AND source_type LIKE 'tax%' THEN amount END), 0) AS tax
       FROM ledger_entries l
       WHERE 1 = 1 ${p.clause}`,
    )
    .get(...p.params);

  const revenue = round(fin.revenue);
  const cogs = round(fin.cogs);
  const expenses = round(fin.expenses);
  const tax = round(fin.tax);
  const gross = round(revenue - cogs);
  const beforeTax = round(gross - expenses);
  const profit = round(beforeTax - tax);

  return {
    revenue,
    cogs,
    gross_profit: gross,
    gross_margin_pct: revenue ? round((gross / revenue) * 100) : 0,
    expenses,
    tax,
    tax_rate_pct: taxRatePct(db),
    profit_before_tax: beforeTax,
    profit,
    margin_pct: revenue ? round((profit / revenue) * 100) : 0,
  };
}

export function getSummary(db, { from, to } = {}) {
  const cur = financeTotals(db, from, to);

  const stock = db
    .prepare(
      `SELECT COALESCE(SUM(qty_left), 0) AS qty, COALESCE(SUM(value_left), 0) AS value
       FROM v_stock_lots WHERE qty_left > 0`,
    )
    .get();

  const ops = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM sales s WHERE 1=1 ${period('s', from, to).clause}) AS sales_count,
         (SELECT COUNT(*) FROM receipts r WHERE 1=1 ${period('r', from, to).clause}) AS receipts_count`,
    )
    .get(...period('s', from, to).params, ...period('r', from, to).params);

  const prevRange = previousPeriod(from, to);

  return {
    period: { from: from ?? null, to: to ?? null },
    ...cur,
    stock_qty: round(stock.qty),
    stock_value: round(stock.value),
    sales_count: ops.sales_count,
    receipts_count: ops.receipts_count,
    // Сравнение с предыдущим окном той же длины (null, если период не задан).
    prev: prevRange ? { ...prevRange, ...financeTotals(db, prevRange.from, prevRange.to) } : null,
  };
}

// --------------------------------------------------- разрез товар/площадка
// Считается из журнала проводок, из того же источника, что и KPI-сводка,
// поэтому итог по разрезу всегда сходится со сводкой (в т.ч. с возвратами).
export function getPnlBreakdown(db, { from, to, groupBy = 'product' } = {}) {
  const p = period('l', from, to);
  const keys = {
    product: {
      sku: "COALESCE(p.sku, '(без товара)')",
      label: "COALESCE(p.name, '(без товара)')",
      group: 'p.id',
    },
    marketplace: {
      sku: "COALESCE(m.code, '(без площадки)')",
      label: "COALESCE(m.name, '(без площадки)')",
      group: 'm.id',
    },
    'product-marketplace': {
      sku: "COALESCE(p.sku, '—') || ' · ' || COALESCE(m.code, '—')",
      label: "COALESCE(p.name, '—') || ' · ' || COALESCE(m.name, '—')",
      group: 'p.id, m.id',
    },
  }[groupBy];
  if (!keys) throw new Error(`Неизвестная разбивка: ${groupBy}`);

  return db
    .prepare(
      `SELECT ${keys.sku} AS sku,
              ${keys.label} AS label,
              COALESCE(ROUND(SUM(CASE WHEN l.account = 'revenue' THEN l.amount END), 2), 0)  AS revenue,
              COALESCE(ROUND(-SUM(CASE WHEN l.account = 'cogs' THEN l.amount END), 2), 0)    AS cogs,
              COALESCE(ROUND(SUM(CASE WHEN l.account IN ('revenue','cogs') THEN l.amount END), 2), 0) AS gross_profit,
              COALESCE(ROUND(-SUM(CASE WHEN l.account = 'expense' THEN l.amount END), 2), 0) AS expenses,
              ROUND(SUM(l.amount), 2) AS profit,
              ROUND(100.0 * SUM(l.amount) / NULLIF(SUM(CASE WHEN l.account = 'revenue' THEN l.amount END), 0), 2) AS margin_pct
       FROM ledger_entries l
       LEFT JOIN products p     ON p.id = l.product_id
       LEFT JOIN marketplaces m ON m.id = l.marketplace_id
       WHERE l.account IN ('revenue', 'cogs', 'expense') ${p.clause}
       GROUP BY ${keys.group}
       ORDER BY profit DESC`,
    )
    .all(...p.params);
}

// --------------------------------------------------------- структура расходов
export function getExpenses(db, { from, to } = {}) {
  const p = period('s', from, to);
  const byKind = db
    .prepare(
      `SELECT e.kind AS kind, ROUND(SUM(e.amount), 2) AS amount
       FROM sale_expenses e JOIN sales s ON s.id = e.sale_id
       WHERE 1 = 1 ${p.clause}
       GROUP BY e.kind ORDER BY amount DESC`,
    )
    .all(...p.params);

  const p2 = period('s', from, to);
  const byMarketplace = db
    .prepare(
      `SELECT m.code AS marketplace, ROUND(SUM(e.amount), 2) AS amount
       FROM sale_expenses e
       JOIN sales s ON s.id = e.sale_id
       JOIN marketplaces m ON m.id = s.marketplace_id
       WHERE 1 = 1 ${p2.clause}
       GROUP BY m.id ORDER BY amount DESC`,
    )
    .all(...p2.params);

  const p3 = period('s', from, to);
  const bySale = db
    .prepare(
      `SELECT s.id AS sale_id, s.date AS date, p.name AS product, m.code AS marketplace,
              e.kind AS kind, e.amount AS amount
       FROM sale_expenses e
       JOIN sales s ON s.id = e.sale_id
       JOIN products p ON p.id = s.product_id
       JOIN marketplaces m ON m.id = s.marketplace_id
       WHERE 1 = 1 ${p3.clause}
       ORDER BY e.amount DESC`,
    )
    .all(...p3.params);

  const total = round(byKind.reduce((a, r) => a + r.amount, 0));
  return { total, by_kind: byKind, by_marketplace: byMarketplace, rows: bySale };
}

// ----------------------------------------------------------------- операции
// Пагинация: limit > 0 включает ограничение выборки (для больших историй).
const page = ({ limit, offset }) => {
  const n = Number(limit) || 0;
  if (n <= 0) return { clause: '', params: [] };
  return {
    clause: ' LIMIT ? OFFSET ?',
    params: [Math.min(n, 5000), Math.max(0, Number(offset) || 0)],
  };
};

export function getReceipts(db, { from, to, product, limit, offset } = {}) {
  const p = period('r', from, to);
  const pg = page({ limit, offset });
  return db
    .prepare(
      `SELECT r.id, r.date, p.name AS product, p.sku, r.qty, r.unit_cost,
              ROUND(r.qty * r.unit_cost, 2) AS amount, r.source, r.doc_no
       FROM receipts r JOIN products p ON p.id = r.product_id
       WHERE 1 = 1 ${p.clause} ${product ? 'AND (p.sku = ? OR p.name = ?)' : ''}
       ORDER BY r.date, r.id${pg.clause}`,
    )
    .all(...p.params, ...(product ? [product, product] : []), ...pg.params);
}

export function getSales(db, { from, to, product, marketplace, limit, offset } = {}) {
  const p = period('sp', from, to);
  const pg = page({ limit, offset });
  const extra = [];
  const extraParams = [];
  if (product) { extra.push('(pr.sku = ? OR pr.name = ?)'); extraParams.push(product, product); }
  if (marketplace) { extra.push('m.code = ?'); extraParams.push(marketplace); }
  return db
    .prepare(
      `SELECT sp.sale_id AS id, sp.date, pr.name AS product, pr.sku, m.code AS marketplace,
              sp.qty, sp.unit_price, sp.revenue, sp.cogs, sp.expenses, sp.net_profit,
              ROUND(100.0 * sp.net_profit / NULLIF(sp.revenue, 0), 2) AS margin_pct
       FROM v_sales_pnl sp
       JOIN products pr    ON pr.id = sp.product_id
       JOIN marketplaces m ON m.id = sp.marketplace_id
       WHERE 1 = 1 ${p.clause} ${extra.length ? 'AND ' + extra.join(' AND ') : ''}
       ORDER BY sp.date, sp.sale_id${pg.clause}`,
    )
    .all(...p.params, ...extraParams, ...pg.params);
}

// --------------------------------------------------------------- детализация
export function getSaleDetail(db, saleId) {
  const sale = db
    .prepare(
      `SELECT s.id, s.date, p.name AS product, p.sku, m.code AS marketplace,
              s.qty, s.unit_price, ROUND(s.qty * s.unit_price, 2) AS revenue
       FROM sales s
       JOIN products p ON p.id = s.product_id
       JOIN marketplaces m ON m.id = s.marketplace_id
       WHERE s.id = ?`,
    )
    .get(saleId);
  if (!sale) return null;

  const consumptions = db
    .prepare(
      `SELECT f.qty, f.unit_cost, f.amount,
              r.id AS receipt_id, r.date AS receipt_date, r.doc_no
       FROM fifo_consumptions f
       LEFT JOIN receipts r ON r.id = f.receipt_id
       WHERE f.sale_id = ?
       ORDER BY f.id`,
    )
    .all(saleId);

  const expenses = db
    .prepare('SELECT kind, amount FROM sale_expenses WHERE sale_id = ? ORDER BY amount DESC')
    .all(saleId);

  const cogs = round(consumptions.reduce((a, c) => a + c.amount, 0));
  const expTotal = round(expenses.reduce((a, e) => a + e.amount, 0));
  const profit = round(sale.revenue - cogs - expTotal);

  const entries = db
    .prepare(
      `SELECT id, date, account, amount, memo
       FROM ledger_entries
       WHERE (source_type IN ('sale', 'cogs') AND source_id = ?)
          OR (source_type = 'expense'         AND source_id = ?)
       ORDER BY CASE account WHEN 'revenue' THEN 1 WHEN 'cogs' THEN 2 ELSE 3 END, id`,
    )
    .all(saleId, saleId);

  return {
    ...sale,
    cogs,
    expenses_total: expTotal,
    profit,
    margin_pct: sale.revenue ? round((profit / sale.revenue) * 100) : 0,
    fifo: consumptions,
    expenses,
    entries,
  };
}

// -------------------------------------------------------------- остатки
export function getStock(db) {
  const rows = db
    .prepare(
      `SELECT p.sku, p.name AS product, l.receipt_id, l.receipt_date,
              l.qty_in, l.qty_out, l.qty_left, l.unit_cost, ROUND(l.value_left, 2) AS value_left
       FROM v_stock_lots l JOIN products p ON p.id = l.product_id
       WHERE l.qty_left > 0
       ORDER BY p.name, l.receipt_date`,
    )
    .all();
  const totals = db
    .prepare(
      `SELECT COALESCE(SUM(qty_left), 0) AS qty, ROUND(COALESCE(SUM(value_left), 0), 2) AS value
       FROM v_stock_lots WHERE qty_left > 0`,
    )
    .get();
  const byProduct = db
    .prepare(
      `SELECT p.sku, p.name AS product, SUM(l.qty_left) AS qty,
              ROUND(SUM(l.value_left), 2) AS value,
              ROUND(SUM(l.value_left) / NULLIF(SUM(l.qty_left), 0), 2) AS avg_cost
       FROM v_stock_lots l JOIN products p ON p.id = l.product_id
       WHERE l.qty_left > 0
       GROUP BY p.id ORDER BY value DESC`,
    )
    .all();
  return { totals: { qty: round(totals.qty), value: round(totals.value) }, by_product: byProduct, lots: rows };
}

// ------------------------------------------------------------- журнал проводок
export function getLedger(db, { from, to, account, sourceType, limit, offset } = {}) {
  const p = period('l', from, to);
  const pg = page({ limit, offset });
  const cond = `${account ? ' AND l.account = ?' : ''}${sourceType ? ' AND l.source_type = ?' : ''}`;
  return db
    .prepare(
      `SELECT l.id, l.date, l.account, l.amount, l.source_type, l.source_id, l.memo,
              p.name AS product, m.code AS marketplace
       FROM ledger_entries l
       LEFT JOIN products p ON p.id = l.product_id
       LEFT JOIN marketplaces m ON m.id = l.marketplace_id
       WHERE 1 = 1 ${p.clause}${cond}
       ORDER BY l.date, l.id${pg.clause}`,
    )
    .all(...p.params, ...[account, sourceType].filter((v) => v != null), ...pg.params);
}

export function getAnomalies(db) {
  // Продажи, списанные раньше даты поступления, и нехватки остатка.
  return db
    .prepare(
      `SELECT s.id AS sale_id, s.date AS sale_date, p.name AS product,
              f.qty, f.unit_cost, r.date AS receipt_date, r.id AS receipt_id,
              CASE WHEN f.receipt_id IS NULL THEN 'shortage'
                   WHEN r.date > s.date     THEN 'negative_stock'
                   ELSE 'ok' END AS type
       FROM fifo_consumptions f
       JOIN sales s ON s.id = f.sale_id
       JOIN products p ON p.id = s.product_id
       LEFT JOIN receipts r ON r.id = f.receipt_id
       WHERE f.receipt_id IS NULL OR r.date > s.date
       ORDER BY s.date, s.id`,
    )
    .all();
}

export function getPeriodBounds(db) {
  const row = db
    .prepare(
      `SELECT MIN(d) AS min, MAX(d) AS max FROM (
         SELECT MIN(date) AS d FROM receipts UNION ALL SELECT MAX(date) FROM receipts
         UNION ALL SELECT MIN(date) FROM sales UNION ALL SELECT MAX(date) FROM sales
         UNION ALL SELECT MIN(date) FROM returns UNION ALL SELECT MAX(date) FROM returns
       )`,
    )
    .get();
  return { min: row.min, max: row.max };
}

// -------------------------------------------------------- сверка с площадкой
/**
 * Сравнивает наши начисления с отчётом площадки о выплатах.
 * Статус: ok, расхождение ≤ 1 ₽; warn, ≤ 1 % выручки или 100 ₽; error, больше.
 */
export function getReconciliation(db, { from, to } = {}) {
  const joinFilter = [from ? 'AND l.date >= ?' : '', to ? 'AND l.date <= ?' : '']
    .filter(Boolean).join(' ');
  const joinParams = [from, to].filter(Boolean);

  const ours = db
    .prepare(
      `SELECT m.id, m.code AS marketplace, m.name,
              COALESCE(SUM(CASE WHEN l.account = 'revenue' THEN l.amount END), 0) AS revenue,
              COALESCE(-SUM(CASE WHEN l.account = 'expense' THEN l.amount END), 0) AS expenses
       FROM marketplaces m
       LEFT JOIN ledger_entries l ON l.marketplace_id = m.id ${joinFilter}
       GROUP BY m.id
       ORDER BY m.name`,
    )
    .all(...joinParams);

  const payoutFilter = [to ? 'AND period_from <= ?' : '', from ? 'AND period_to >= ?' : '']
    .filter(Boolean).join(' ');
  const payoutParams = [to, from].filter(Boolean);

  const reported = new Map(
    db
      .prepare(
        `SELECT marketplace_id, SUM(reported_revenue) AS revenue, SUM(reported_expenses) AS expenses
         FROM payouts WHERE 1 = 1 ${payoutFilter}
         GROUP BY marketplace_id`,
      )
      .all(...payoutParams)
      .map((r) => [r.marketplace_id, r]),
  );

  const rows = ours.map((m) => {
    const rep = reported.get(m.id);
    const ourRevenue = round(m.revenue);
    const ourExpenses = round(m.expenses);
    const repRevenue = rep ? round(rep.revenue) : null;
    const repExpenses = rep ? round(rep.expenses) : null;
    const diffRevenue = rep ? round(ourRevenue - repRevenue) : null;
    const diffExpenses = rep ? round(ourExpenses - repExpenses) : null;

    let status = 'no_data';
    if (rep) {
      const worst = Math.max(Math.abs(diffRevenue), Math.abs(diffExpenses));
      const tolerance = Math.max(1, ourRevenue * 0.01, 100);
      status = worst <= 1 ? 'ok' : worst <= tolerance ? 'warn' : 'error';
    }

    return {
      marketplace: m.marketplace,
      name: m.name,
      our_revenue: ourRevenue,
      our_expenses: ourExpenses,
      reported_revenue: repRevenue,
      reported_expenses: repExpenses,
      diff_revenue: diffRevenue,
      diff_expenses: diffExpenses,
      status,
    };
  });

  return {
    period: { from: from ?? null, to: to ?? null },
    rows,
    ok: rows.every((r) => r.status === 'ok' || r.status === 'no_data'),
    errors: rows.filter((r) => r.status === 'error').length,
    warnings: rows.filter((r) => r.status === 'warn').length,
  };
}
