// ============================================================================
//  Имитация API маркетплейсов + приём данных (raw_events).
//
//  Здесь воспроизведены три ключевые проблемы интеграции, которые появятся
//  и с реальными Ozon/Wildberries:
//    1) повторная доставка одной и той же операции — не должна задваивать;
//    2) исправление операции задним числом — должна появиться новая ревизия,
//       а расчёт пересчитаться;
//    3) контроль полноты — сколько ожидали строк, сколько получили.
//
//  Реальный коннектор отличается только транспортом (HTTP + токен + ретраи).
// ============================================================================

import { createHash } from 'node:crypto';
import { marketplaceId, addSale, addReturn, rebuild, pruneRawEvents } from '../db.js';

const hash = (obj) => createHash('sha256').update(JSON.stringify(obj)).digest('hex');

// ------------------------------------------------------------- источник данных
/** Возвращает «ответ API» площадки за период. */
export function mockFetch(marketplaceCode, entity, { from, to } = {}) {
  const dataset = MOCK_DATA[marketplaceCode]?.[entity] ?? [];
  return dataset
    .filter((e) => (!from || e.occurred_at >= from) && (!to || e.occurred_at <= to))
    .map((e) => ({ ...e, payload: { ...e.payload } }));
}

const MOCK_DATA = {
  OZON: {
    sales: [
      {
        external_id: 'OZ-POST-9001',
        revision_hint: 1,
        occurred_at: '2025-12-05',
        payload: {
          posting_number: 'OZ-POST-9001', offer_id: 'A', date: '2025-12-05',
          quantity: 2, price: 1500,
          expenses: { commission: 300, logistics: 100, ads: 150 },
        },
      },
      {
        external_id: 'OZ-POST-9002',
        revision_hint: 1,
        occurred_at: '2025-12-07',
        payload: {
          posting_number: 'OZ-POST-9002', offer_id: 'B', date: '2025-12-07',
          quantity: 2, price: 1200,
          expenses: { commission: 240, logistics: 120, ads: 80 },
        },
      },
    ],
  },
  WB: {
    sales: [
      {
        external_id: 'WB-SALE-5001',
        revision_hint: 1,
        occurred_at: '2025-12-06',
        payload: {
          srid: 'WB-SALE-5001', nm_id: '20001', date: '2025-12-06',
          quantity: 1, price: 1500,
          expenses: { commission: 150, logistics: 50, ads: 100 },
        },
      },
    ],
  },
};

/** Готовый сценарий «площадка исправила операцию задним числом». */
export function mockBackdatedFix() {
  return {
    marketplaceCode: 'OZON',
    entity: 'sales',
    external_id: 'OZ-POST-9001',
    occurred_at: '2025-12-05',
    payload: {
      posting_number: 'OZ-POST-9001', offer_id: 'A', date: '2025-12-05',
      quantity: 2, price: 1400, // цена изменилась: была 1500
      expenses: { commission: 280, logistics: 100, ads: 150 },
    },
  };
}

// --------------------------------------------------------------------- приём
/**
 * Отчёт площадки о начислениях за период — для сверки «наше vs площадка».
 * Ozon в этой имитации удержал на 20 ₽ больше, чем мы посчитали.
 */
export function mockPayouts(marketplaceCode, { from, to } = {}) {
  const data = {
    OZON: { revenue: 5400, expenses: 1010 },
    WB: { revenue: 1500, expenses: 300 },
  }[marketplaceCode];
  if (!data) return null;
  return {
    marketplaceCode,
    period_from: from ?? '2025-12-01',
    period_to: to ?? '2025-12-31',
    reported_revenue: data.revenue,
    reported_expenses: data.expenses,
  };
}

/** Сохранить отчёт площадки (идемпотентно по внешнему ключу). */
export function ingestPayout(db, report) {
  const mpId = marketplaceId(db, report.marketplaceCode);
  const key = `${mpId}:payout:${report.period_from}:${report.period_to}`;
  db.prepare(
    `INSERT INTO payouts(marketplace_id, period_from, period_to, reported_revenue,
                         reported_expenses, external_key)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(external_key) DO UPDATE SET
       reported_revenue  = excluded.reported_revenue,
       reported_expenses = excluded.reported_expenses,
       received_at       = datetime('now')`,
  ).run(
    mpId,
    report.period_from,
    report.period_to,
    report.reported_revenue,
    report.reported_expenses,
    key,
  );
  return key;
}

/**
 * Принять пачку событий площадки. Идемпотентно.
 * @returns {{ received:number, deduplicated:number, revisions:number, expected:number, complete:boolean }}
 */
export function ingestEvents(
  db,
  { marketplaceCode, entity, events, periodFrom, periodTo, expectedCount },
) {
  const mpId = marketplaceId(db, marketplaceCode);
  const selectMax = db.prepare(
    `SELECT external_id, MAX(revision) AS revision, payload_hash
     FROM raw_events WHERE marketplace_id = ? AND entity = ?
     GROUP BY external_id`,
  );
  const known = new Map(
    selectMax.all(mpId, entity).map((r) => [r.external_id, r]),
  );
  const insertEvent = db.prepare(
    `INSERT INTO raw_events(marketplace_id, entity, external_id, revision, payload, payload_hash, occurred_at, processed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
  );
  const touchProcessed = db.prepare(
    `UPDATE raw_events SET processed_at = datetime('now')
     WHERE marketplace_id = ? AND entity = ? AND external_id = ? AND revision = ?`,
  );

  let deduplicated = 0;
  let revisions = 0;

  const run = db.prepare(
    `INSERT INTO sync_runs(marketplace_id, entity, period_from, period_to, expected_count, received_count, status)
     VALUES (?, ?, ?, ?, ?, 0, 'running')`,
  );
  const runId = Number(
    run.run(mpId, entity, periodFrom ?? '1900-01-01', periodTo ?? '2999-12-31', expectedCount ?? events.length).lastInsertRowid,
  );

  for (const ev of events) {
    const payloadHash = hash(ev.payload);
    const prev = known.get(ev.external_id);
    // Сравниваем только с ПОСЛЕДНЕЙ ревизией: если площадка вернула прежнее
    // значение, это тоже правка, и она должна доехать до отчётов.
    if (prev && prev.payload_hash === payloadHash) {
      deduplicated += 1; // та же операция, тот же payload — пропускаем
      touchProcessed.run(mpId, entity, ev.external_id, prev.revision);
      continue;
    }
    const revision = prev ? prev.revision + 1 : (ev.revision_hint ?? 1);
    if (prev) revisions += 1; // это правка задним числом
    insertEvent.run(
      mpId, entity, ev.external_id, revision,
      JSON.stringify(ev.payload), payloadHash, ev.occurred_at ?? ev.payload.date ?? null,
    );
    known.set(ev.external_id, { external_id: ev.external_id, revision, payload_hash: payloadHash });
    touchProcessed.run(mpId, entity, ev.external_id, revision);
  }

  const applied = applyLatestEvents(db, { mpId, entity });

  const received = events.length;
  const complete = expectedCount == null ? true : received >= expectedCount;
  db.prepare(
    `UPDATE sync_runs SET received_count = ?, status = ?, finished_at = datetime('now'), message = ?
     WHERE id = ?`,
  ).run(
    received,
    complete ? 'ok' : 'partial',
    complete ? `Принято ${received}` : `Ожидалось ${expectedCount}, получено ${received}`,
    runId,
  );
  db.prepare(
    `INSERT INTO sync_state(marketplace_id, entity, cursor, updated_at)
     VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(marketplace_id, entity) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`,
  ).run(mpId, entity, periodTo ?? null);

  // Пересчитываем только затронутые товары — это и есть инкрементальность.
  if (applied.length) {
    const marks = applied.map(() => '?').join(',');
    const productIds = db
      .prepare(`SELECT DISTINCT product_id FROM sales WHERE id IN (${marks})`)
      .all(...applied.map((a) => a.sale_id))
      .map((r) => r.product_id);
    rebuild(db, { products: productIds });
  }
  pruneRawEvents(db); // старые ревизии не храним бесконечно

  return {
    run_id: runId,
    received,
    deduplicated,
    revisions,
    applied: applied.length,
    expected: expectedCount ?? received,
    complete,
  };
}

/** Проекция последней ревизии событий в операционные таблицы (upsert). */
function applyLatestEvents(db, { mpId, entity }) {
  const rows = db
    .prepare(
      `SELECT r.external_id, r.payload FROM raw_events r
       JOIN (SELECT external_id, MAX(revision) AS rev FROM raw_events
             WHERE marketplace_id = ? AND entity = ? GROUP BY external_id) t
         ON t.external_id = r.external_id AND t.rev = r.revision
       WHERE r.marketplace_id = ? AND r.entity = ?`,
    )
    .all(mpId, entity, mpId, entity);

  const out = [];
  if (entity !== 'sales') return out;

  // Справочник и уже известные операции читаются один раз, а не в цикле.
  const mc = db.prepare('SELECT code FROM marketplaces WHERE id = ?').get(mpId)?.code;
  const existingKeys = new Map(
    db
      .prepare('SELECT id, external_key FROM sales WHERE external_key LIKE ?')
      .all(`${mpId}:${entity}:%`)
      .map((r) => [r.external_key, r.id]),
  );

  for (const row of rows) {
    const p = JSON.parse(row.payload);
    const externalKey = `${mpId}:${entity}:${row.external_id}`;
    const existingId = existingKeys.get(externalKey);

    if (existingId) {
      db.prepare('UPDATE sales SET date = ?, qty = ?, unit_price = ? WHERE id = ?')
        .run(p.date, p.quantity, p.price, existingId);
      db.prepare('DELETE FROM sale_expenses WHERE sale_id = ?').run(existingId);
      addSaleExpensesRaw(db, existingId, p.expenses);
      out.push({ external_id: row.external_id, action: 'updated', sale_id: existingId });
    } else {
      const product = p.offer_id ?? p.nm_id;
      const saleId = addSale(db, {
        product,
        marketplace: mc,
        date: p.date,
        qty: p.quantity,
        unit_price: p.price,
        expenses: p.expenses,
        external_key: externalKey,
      });
      existingKeys.set(externalKey, saleId);
      out.push({ external_id: row.external_id, action: 'inserted', sale_id: saleId });
    }
  }
  return out;
}

function addSaleExpensesRaw(db, saleId, expenses) {
  if (!expenses) return;
  const ins = db.prepare('INSERT INTO sale_expenses(sale_id, kind, amount) VALUES (?, ?, ?)');
  for (const [kind, amount] of Object.entries(expenses)) ins.run(saleId, kind, Number(amount));
}

export { addReturn };
