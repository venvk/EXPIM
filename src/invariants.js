// ============================================================================
//  Инварианты финансовой модели.
//
//  Смысл: пересчёт не должен «просто отработать». После каждого пересчёта
//  проверяются законы, которые обязаны выполняться при любых данных. Если
//  хотя бы один нарушен — пересчёт откатывается целиком, и в базу не попадают
//  некорректные показатели. Это и есть защита от «тихо испорченного отчёта».
// ============================================================================

const EPS = 1e-6;
const near = (a, b) => Math.abs(a - b) < 1e-4;

/**
 * @returns {{ ok: boolean, checks: Array<{name:string, ok:boolean, detail:string}> }}
 */
export function checkInvariants(db) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  // 1. Остаток партии не может быть отрицательным.
  const neg = db
    .prepare('SELECT COUNT(*) AS n, COALESCE(MIN(qty_left), 0) AS worst FROM v_stock_lots WHERE qty_left < ?')
    .get(-EPS);
  add(
    'stock_non_negative',
    neg.n === 0,
    neg.n ? `${neg.n} партий с отрицательным остатком (минимум ${neg.worst})` : 'остатки партий неотрицательны',
  );

  // 2. Закон сохранения: поступило = списано по партиям + осталось.
  const bal = db
    .prepare(
      `SELECT
         (SELECT COALESCE(SUM(qty), 0) FROM receipts) AS in_qty,
         (SELECT COALESCE(SUM(qty), 0) FROM fifo_consumptions WHERE receipt_id IS NOT NULL) AS out_qty,
         (SELECT COALESCE(SUM(qty_left), 0) FROM v_stock_lots) AS left_qty`,
    )
    .get();
  add(
    'receipt_conservation',
    near(bal.in_qty, bal.out_qty + bal.left_qty),
    `поступило ${bal.in_qty} = списано ${bal.out_qty} + остаток ${bal.left_qty}`,
  );

  // 3. Из партий нельзя списать больше, чем продано. Нехватка (receipt_id IS
  //    NULL) сюда не входит: она как раз и означает, что остатка не хватило.
  const over = db
    .prepare(
      `SELECT COUNT(*) AS n FROM (
         SELECT s.id, s.qty, COALESCE(SUM(f.qty), 0) AS used
         FROM sales s
         LEFT JOIN fifo_consumptions f ON f.sale_id = s.id AND f.receipt_id IS NOT NULL
         GROUP BY s.id
       ) WHERE used > qty + ?`,
    )
    .get(EPS);
  add(
    'cogs_within_sales',
    over.n === 0,
    over.n ? `${over.n} продаж со списанием больше проданного количества` : 'себестоимость списана в пределах проданного',
  );

  // 4. Журнал проводок сходится с операциями: выручка и себестоимость в
  //    журнале равны тому, что даёт первичный учёт (с учётом возвратов).
  const ledger = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN account = 'revenue' THEN amount END), 0) AS revenue,
         COALESCE(-SUM(CASE WHEN account = 'cogs' THEN amount END), 0)    AS cogs
       FROM ledger_entries`,
    )
    .get();
  const ops = db
    .prepare(
      `SELECT
         (SELECT COALESCE(SUM(qty * unit_price), 0) FROM sales)          AS sales_revenue,
         (SELECT COALESCE(SUM(qty * unit_price), 0) FROM returns)        AS returns_revenue,
         (SELECT COALESCE(SUM(amount), 0) FROM fifo_consumptions
           WHERE receipt_id IS NOT NULL)                                 AS sales_cogs,
         (SELECT COALESCE(SUM(qty * unit_cost), 0) FROM receipts
           WHERE source = 'return')                                      AS returns_cogs`,
    )
    .get();
  add(
    'ledger_revenue',
    near(ledger.revenue, ops.sales_revenue - ops.returns_revenue),
    `журнал ${ledger.revenue} = продажи ${ops.sales_revenue} − возвраты ${ops.returns_revenue}`,
  );
  add(
    'ledger_cogs',
    near(ledger.cogs, ops.sales_cogs - ops.returns_cogs),
    `журнал ${ledger.cogs} = списано ${ops.sales_cogs} − возвращено ${ops.returns_cogs}`,
  );

  // 5. Каждый возврат отражён в журнале: строка выручки, а при известной
  //    себестоимости — и обратная строка себестоимости.
  const returnsGap = db
    .prepare(
      `SELECT COUNT(*) AS n FROM returns r
       WHERE NOT EXISTS (
         SELECT 1 FROM ledger_entries l
         WHERE l.source_type = 'return' AND l.source_id = r.id AND l.account = 'revenue')
          OR EXISTS (
         SELECT 1 FROM receipts rc
         WHERE rc.source = 'return' AND rc.external_key = 'return:' || r.id AND rc.unit_cost > 0
           AND NOT EXISTS (
             SELECT 1 FROM ledger_entries l
             WHERE l.source_type = 'return' AND l.source_id = r.id AND l.account = 'cogs'))`,
    )
    .get();
  add(
    'returns_booked',
    returnsGap.n === 0,
    returnsGap.n ? `${returnsGap.n} возвратов без полного отражения в журнале` : 'все возвраты отражены в журнале',
  );

  return { ok: checks.every((c) => c.ok), checks };
}

/** Бросает исключение, если инварианты нарушены (для отката транзакции). */
export function assertInvariants(db) {
  const result = checkInvariants(db);
  if (result.ok) return result;
  const failed = result.checks
    .filter((c) => !c.ok)
    .map((c) => `${c.name}: ${c.detail}`)
    .join('; ');
  const err = new Error(`Нарушены инварианты финансовой модели — ${failed}`);
  err.code = 'INVARIANT_VIOLATION';
  err.invariants = result;
  throw err;
}