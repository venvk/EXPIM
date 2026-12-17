// ============================================================================
//  HTTP-сервер прототипа: REST API + отдача статики.
//  Зависимостей нет — только стандартная библиотека Node.
// ============================================================================

import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';
import {
  openDb, seedDb, rebuild, addReceipt, addSale,
} from './db.js';
import {
  getSummary, getPnlBreakdown, getExpenses, getReceipts, getSales,
  getSaleDetail, getStock, getLedger, getAnomalies, getPeriodBounds,
} from './repo.js';
import { mockFetch, mockBackdatedFix, ingestEvents } from './mocks/marketplaces.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const PUBLIC_DIR = join(ROOT, 'public');
const DB_FILE = process.env.EXPIM_DB ?? join(ROOT, 'data', 'expim.db');
const PORT = Number(process.env.PORT ?? 3000);

// ------------------------------------------------------------------ запуск
export function createApp({ seed = true } = {}) {
  const db = openDb(DB_FILE);
  const isEmpty = db.prepare('SELECT COUNT(*) AS n FROM products').get().n === 0;
  if (seed && isEmpty) {
    const data = JSON.parse(readFileSync(join(ROOT, 'data', 'seed.json'), 'utf8'));
    seedDb(db, data);
    console.log('· БД наполнена тестовыми данными из data/seed.json');
  } else {
    rebuild(db);
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (url.pathname.startsWith('/api/')) {
        await handleApi(db, req, res, url);
      } else {
        serveStatic(res, url.pathname);
      }
    } catch (err) {
      console.error(err);
      sendJson(res, 500, { error: err.message });
    }
  });

  return { server, db };
}

// -------------------------------------------------------------------- API
async function handleApi(db, req, res, url) {
  const path = url.pathname;
  const q = Object.fromEntries(url.searchParams);
  const filters = { from: q.from || null, to: q.to || null };
  const method = req.method;

  if (method === 'GET' && path === '/api/meta') {
    return sendJson(res, 200, {
      products: db.prepare('SELECT id, sku, name FROM products ORDER BY name').all(),
      marketplaces: db.prepare('SELECT id, code, name FROM marketplaces ORDER BY name').all(),
      bounds: getPeriodBounds(db),
      marketplace_links: db
        .prepare(
          `SELECT p.sku, m.code AS marketplace, mp.external_id
           FROM marketplace_products mp
           JOIN products p ON p.id = mp.product_id
           JOIN marketplaces m ON m.id = mp.marketplace_id`,
        )
        .all(),
    });
  }

  if (method === 'GET' && path === '/api/summary') {
    return sendJson(res, 200, getSummary(db, filters));
  }
  if (method === 'GET' && path === '/api/pnl') {
    const groupBy = q.groupBy ?? 'product';
    return sendJson(res, 200, {
      groupBy,
      rows: getPnlBreakdown(db, { ...filters, groupBy }),
    });
  }
  if (method === 'GET' && path === '/api/expenses') {
    return sendJson(res, 200, getExpenses(db, filters));
  }
  if (method === 'GET' && path === '/api/receipts') {
    return sendJson(res, 200, getReceipts(db, { ...filters, product: q.product }));
  }
  if (method === 'GET' && path === '/api/sales') {
    return sendJson(res, 200, getSales(db, { ...filters, product: q.product, marketplace: q.marketplace }));
  }
  if (method === 'GET' && path === '/api/stock') {
    return sendJson(res, 200, getStock(db));
  }
  if (method === 'GET' && path === '/api/ledger') {
    return sendJson(res, 200, getLedger(db, { ...filters, account: q.account }));
  }
  if (method === 'GET' && path === '/api/anomalies') {
    return sendJson(res, 200, getAnomalies(db));
  }
  if (method === 'GET' && path === '/api/sql-report') {
    // Демонстрация отчётного SQL-запроса как отдельного артефакта.
    const sql = readFileSync(join(ROOT, 'sql', 'report_sales_pnl.sql'), 'utf8');
    const rows = db.prepare(sql).all({ from: filters.from, to: filters.to });
    return sendJson(res, 200, { sql_file: 'sql/report_sales_pnl.sql', rows });
  }

  const saleDetail = path.match(/^\/api\/sales\/(\d+)$/);
  if (method === 'GET' && saleDetail) {
    const detail = getSaleDetail(db, Number(saleDetail[1]));
    return detail
      ? sendJson(res, 200, detail)
      : sendJson(res, 404, { error: 'Продажа не найдена' });
  }

  if (method === 'POST' && path === '/api/receipts') {
    const body = await readBody(req);
    for (const field of ['product', 'date', 'qty', 'unit_cost']) {
      if (body[field] === undefined || body[field] === '') {
        return sendJson(res, 400, { error: `Поле «${field}» обязательно` });
      }
    }
    if (Number(body.qty) <= 0 || Number(body.unit_cost) < 0) {
      return sendJson(res, 400, { error: 'Количество > 0, цена ≥ 0' });
    }
    const id = addReceipt(db, body);
    const { anomalies } = rebuild(db);
    return sendJson(res, 201, { id, anomalies, summary: getSummary(db, {}) });
  }

  if (method === 'POST' && path === '/api/sales') {
    const body = await readBody(req);
    for (const field of ['product', 'marketplace', 'date', 'qty', 'unit_price']) {
      if (body[field] === undefined || body[field] === '') {
        return sendJson(res, 400, { error: `Поле «${field}» обязательно` });
      }
    }
    if (Number(body.qty) <= 0 || Number(body.unit_price) < 0) {
      return sendJson(res, 400, { error: 'Количество > 0, цена ≥ 0' });
    }
    const id = addSale(db, body);
    const { anomalies } = rebuild(db);
    return sendJson(res, 201, { id, anomalies, summary: getSummary(db, {}) });
  }

  if (method === 'POST' && path === '/api/sync') {
    const body = await readBody(req).catch(() => ({}));
    const period = { from: body.from ?? '2025-12-01', to: body.to ?? '2025-12-31' };
    const results = [];
    for (const code of ['OZON', 'WB']) {
      const events = mockFetch(code, 'sales', period);
      results.push({
        marketplace: code,
        entity: 'sales',
        ...ingestEvents(db, {
          marketplaceCode: code,
          entity: 'sales',
          events,
          periodFrom: period.from,
          periodTo: period.to,
          expectedCount: events.length,
        }),
      });
    }
    // Изменение задним числом: площадка пересчитала цену операции за 05.12.
    if (body.backdatedFix) {
      const fix = mockBackdatedFix();
      results.push({
        marketplace: fix.marketplaceCode,
        entity: fix.entity,
        backdated: true,
        ...ingestEvents(db, {
          marketplaceCode: fix.marketplaceCode,
          entity: fix.entity,
          events: [
            {
              external_id: fix.external_id,
              occurred_at: fix.occurred_at,
              payload: fix.payload,
            },
          ],
          periodFrom: period.from,
          periodTo: period.to,
          expectedCount: 1,
        }),
      });
    }
    return sendJson(res, 200, {
      results,
      sync_runs: db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 8').all(),
      raw_events: db
        .prepare(
          `SELECT external_id, revision, occurred_at, received_at FROM raw_events
           ORDER BY id DESC LIMIT 10`,
        )
        .all(),
    });
  }

  if (method === 'POST' && path === '/api/reset') {
    db.exec('DELETE FROM fifo_consumptions; DELETE FROM ledger_entries; DELETE FROM sale_expenses;');
    db.exec('DELETE FROM sales; DELETE FROM returns; DELETE FROM receipts;');
    db.exec('DELETE FROM raw_events; DELETE FROM sync_runs; DELETE FROM sync_state;');
    const data = JSON.parse(readFileSync(join(ROOT, 'data', 'seed.json'), 'utf8'));
    seedDb(db, data);
    return sendJson(res, 200, { ok: true, summary: getSummary(db, {}) });
  }

  return sendJson(res, 404, { error: `Неизвестный маршрут: ${method} ${path}` });
}

// -------------------------------------------------------------- утилиты
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 0);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) reject(new Error('Тело запроса слишком большое'));
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Некорректный JSON'));
      }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = join(PUBLIC_DIR, normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: 'Forbidden' });
  try {
    const content = readFileSync(file);
    res.writeHead(200, {
      'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    });
    res.end(content);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('404');
  }
}

// ---------------------------------------------------------------- CLI
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { server } = createApp();
  server.listen(PORT, () => {
    console.log(`\n  EXPIM · аналитика  →  http://localhost:${PORT}\n`);
  });
}
