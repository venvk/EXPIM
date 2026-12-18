//  HTTP-сервер прототипа: REST API + отдача статики.
//  Зависимостей нет, только стандартная библиотека Node.

import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname, normalize } from 'node:path';
import {
  openDb, seedDb, rebuild, addReceipt, addSale, addReturn,
  allSettings, setSetting, logAudit, getAudit,
} from './db.js';
import {
  getSummary, getPnlBreakdown, getExpenses, getReceipts, getSales,
  getSaleDetail, getStock, getLedger, getAnomalies, getPeriodBounds, getReconciliation,
} from './repo.js';
import {
  mockFetch, mockBackdatedFix, ingestEvents, mockPayouts, ingestPayout,
} from './mocks/marketplaces.js';
import { checkInvariants } from './invariants.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const PUBLIC_DIR = join(ROOT, 'public');
const DB_FILE = process.env.EXPIM_DB ?? join(ROOT, 'data', 'expim.db');
const PORT = Number(process.env.PORT ?? 3000);

// ------------------------------------------------------------------ доступ
// Три роли: viewer, только чтение, operator, операции с данными,
// admin, сброс, настройки и журнал действий.
//   EXPIM_VIEWER_TOKEN / EXPIM_OPERATOR_TOKEN / EXPIM_ADMIN_TOKEN
// Совместимость: EXPIM_TOKEN, один токен на все роли.
// Ни один токен не задан, демо-режим: API открыт (локальный прототип).
const TOKENS = {
  viewer: process.env.EXPIM_VIEWER_TOKEN ?? '',
  operator: process.env.EXPIM_OPERATOR_TOKEN ?? '',
  admin: process.env.EXPIM_ADMIN_TOKEN ?? '',
};
const LEGACY_TOKEN = process.env.EXPIM_TOKEN ?? '';
const AUTH_ENABLED = Boolean(
  LEGACY_TOKEN || TOKENS.viewer || TOKENS.operator || TOKENS.admin,
);
const ROLE_RANK = { viewer: 1, operator: 2, admin: 3 };
const ROLE_LABEL = { viewer: 'наблюдатель', operator: 'оператор', admin: 'администратор' };

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
const bearer = (req) => {
  const raw = req.headers.authorization ?? '';
  return raw.startsWith('Bearer ') ? raw.slice(7) : '';
};

/** Роль запроса по его токену, либо null. */
function roleOf(req) {
  const token = bearer(req) || req.headers['x-admin-token'] || '';
  if (!token) return null;
  if (LEGACY_TOKEN && safeEqual(token, LEGACY_TOKEN)) return 'admin';
  for (const role of ['admin', 'operator', 'viewer']) {
    if (TOKENS[role] && safeEqual(token, TOKENS[role])) return role;
  }
  return null;
}

/** Минимальная роль для запроса. Чтение, viewer, операции, operator. */
function requiredRole(path, method) {
  if (path === '/api/audit' || path === '/api/reset') return 'admin';
  if (path === '/api/settings') return method === 'GET' ? 'viewer' : 'admin';
  if (method === 'GET') return 'viewer';
  if (/^\/api\/(receipts|sales|returns|sync)$/.test(path)) return 'operator';
  return 'admin';
}

/** @returns {{role:string} | {status:number, message:string}} */
function authorize(req, path, method) {
  if (!AUTH_ENABLED) return { role: 'admin' }; // демо-режим
  const role = roleOf(req);
  if (!role) return { status: 401, message: 'Требуется токен доступа' };
  const need = requiredRole(path, method);
  if (ROLE_RANK[role] < ROLE_RANK[need]) {
    return { status: 403, message: `Недостаточно прав: требуется роль «${ROLE_LABEL[need]}»` };
  }
  return { role };
}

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
      const status = err.status ?? 500;
      sendJson(res, status, {
        error: status === 500 ? 'Внутренняя ошибка сервера' : err.message,
      });
    }
  });

  return { server, db };
}

// -------------------------------------------------------------------- API
async function handleApi(db, req, res, url) {
  const path = url.pathname;
  const method = req.method;
  const auth = authorize(req, path, method);
  if (auth.status) return sendJson(res, auth.status, { error: auth.message });
  const q = Object.fromEntries(url.searchParams);
  const filters = { from: q.from || null, to: q.to || null };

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
    return sendJson(res, 200, getReceipts(db, { ...filters, product: q.product, limit: q.limit, offset: q.offset }));
  }
  if (method === 'GET' && path === '/api/sales') {
    return sendJson(res, 200, getSales(db, { ...filters, product: q.product, marketplace: q.marketplace, limit: q.limit, offset: q.offset }));
  }
  if (method === 'GET' && path === '/api/stock') {
    return sendJson(res, 200, getStock(db));
  }
  if (method === 'GET' && path === '/api/ledger') {
    return sendJson(res, 200, getLedger(db, { ...filters, account: q.account, sourceType: q.sourceType, limit: q.limit, offset: q.offset }));
  }
  if (method === 'GET' && path === '/api/anomalies') {
    return sendJson(res, 200, getAnomalies(db));
  }
  if (method === 'GET' && path === '/api/reconciliation') {
    return sendJson(res, 200, getReconciliation(db, filters));
  }
  if (method === 'GET' && path === '/api/settings') {
    const settings = allSettings(db);
    return sendJson(res, 200, {
      settings,
      tax_rate_pct: Number(settings.tax_rate_pct ?? 0),
      tax_enabled: Number(settings.tax_rate_pct ?? 0) > 0,
    });
  }
  if (method === 'GET' && path === '/api/audit') {
    // Журнал действий: кто и что менял. Доступ, только администратор.
    return sendJson(res, 200, { rows: getAudit(db, Number(q.limit) || 100) });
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
    if (!isObject(body)) return sendJson(res, 400, { error: 'Тело запроса должно быть объектом' });
    for (const field of ['product', 'date', 'qty', 'unit_cost']) {
      if (body[field] === undefined || body[field] === '') {
        return sendJson(res, 400, { error: `Поле «${field}» обязательно` });
      }
    }
    if (!isDate(body.date)) return sendJson(res, 400, { error: 'Дата в формате ГГГГ-ММ-ДД' });
    if (!isAmount(body.qty) || Number(body.qty) <= 0 || !isAmount(body.unit_cost)) {
      return sendJson(res, 400, { error: 'Количество > 0, цена ≥ 0' });
    }
    const id = addReceipt(db, body);
    const productId = db.prepare('SELECT product_id FROM receipts WHERE id = ?').get(id).product_id;
    const { anomalies, invariants } = rebuild(db, { products: [productId] });
    logAudit(db, {
      actor: auth.role, role: auth.role, action: 'create', entity: 'receipt', entityId: id,
      details: `${body.date}, ${body.qty} × ${body.unit_cost} ₽`,
    });
    return sendJson(res, 201, { id, anomalies, invariants, summary: getSummary(db, {}) });
  }

  if (method === 'POST' && path === '/api/sales') {
    const body = await readBody(req);
    if (!isObject(body)) return sendJson(res, 400, { error: 'Тело запроса должно быть объектом' });
    for (const field of ['product', 'marketplace', 'date', 'qty', 'unit_price']) {
      if (body[field] === undefined || body[field] === '') {
        return sendJson(res, 400, { error: `Поле «${field}» обязательно` });
      }
    }
    if (!isDate(body.date)) return sendJson(res, 400, { error: 'Дата в формате ГГГГ-ММ-ДД' });
    if (!isAmount(body.qty) || Number(body.qty) <= 0 || !isAmount(body.unit_price)) {
      return sendJson(res, 400, { error: 'Количество > 0, цена ≥ 0' });
    }
    const expError = validateExpenses(body.expenses);
    if (expError) return sendJson(res, 400, { error: expError });
    const id = addSale(db, body);
    const productId = db.prepare('SELECT product_id FROM sales WHERE id = ?').get(id).product_id;
    const { anomalies, invariants } = rebuild(db, { products: [productId] });
    logAudit(db, {
      actor: auth.role, role: auth.role, action: 'create', entity: 'sale', entityId: id,
      details: `${body.date}, ${body.qty} × ${body.unit_price} ₽`,
    });
    return sendJson(res, 201, { id, anomalies, invariants, summary: getSummary(db, {}) });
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
    // Заодно забираем отчёты площадок о начислениях, для сверки.
    for (const code of ['OZON', 'WB']) {
      const report = mockPayouts(code, period);
      if (report) ingestPayout(db, report);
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
    logAudit(db, {
      actor: auth.role, role: auth.role, action: 'sync', entity: 'marketplace',
      details: `период ${period.from} — ${period.to}${body.backdatedFix ? ', с правкой задним числом' : ''}`,
    });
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

  if (method === 'GET' && path === '/api/invariants') {
    return sendJson(res, 200, checkInvariants(db));
  }

  if (method === 'POST' && path === '/api/returns') {
    const body = await readBody(req);
    if (!isObject(body)) return sendJson(res, 400, { error: 'Тело запроса должно быть объектом' });
    for (const field of ['sale_id', 'date', 'qty']) {
      if (body[field] === undefined || body[field] === '') {
        return sendJson(res, 400, { error: `Поле «${field}» обязательно` });
      }
    }
    if (!isDate(body.date)) return sendJson(res, 400, { error: 'Дата в формате ГГГГ-ММ-ДД' });
    if (!isAmount(body.qty) || Number(body.qty) <= 0) {
      return sendJson(res, 400, { error: 'Количество > 0' });
    }
    const sale = db
      .prepare(
        `SELECT s.id, s.product_id, s.marketplace_id, s.date, s.qty, s.unit_price
         FROM sales s WHERE s.id = ?`,
      )
      .get(Number(body.sale_id));
    if (!sale) return sendJson(res, 404, { error: 'Продажа не найдена' });
    if (body.date < sale.date) {
      return sendJson(res, 400, { error: 'Дата возврата не может быть раньше даты продажи' });
    }
    if (body.unit_price !== undefined && body.unit_price !== '' && !isAmount(body.unit_price)) {
      return sendJson(res, 400, { error: 'Цена возврата должна быть ≥ 0' });
    }

    // Нельзя вернуть больше, чем продано, с учётом уже оформленных возвратов.
    const returned = db
      .prepare('SELECT COALESCE(SUM(qty), 0) AS qty FROM returns WHERE sale_id = ?')
      .get(sale.id).qty;
    const qty = Number(body.qty);
    if (returned + qty > sale.qty + 1e-9) {
      return sendJson(res, 400, {
        error: `По продаже #${sale.id} продано ${sale.qty}, уже возвращено ${returned}, доступно ${sale.qty - returned}`,
      });
    }

    const id = addReturn(db, {
      sale_id: sale.id,
      product: sale.product_id,      // товар берётся из продажи, а не из запроса
      marketplace: sale.marketplace_id,
      date: body.date,
      qty,
      unit_price: body.unit_price === undefined || body.unit_price === ''
        ? sale.unit_price
        : Number(body.unit_price),
    });
    const { anomalies, invariants } = rebuild(db, { products: [sale.product_id] });
    logAudit(db, {
      actor: auth.role, role: auth.role, action: 'create', entity: 'return',
      entityId: id, details: `продажа #${sale.id}, ${qty} шт`,
    });
    return sendJson(res, 201, { id, anomalies, invariants, summary: getSummary(db, {}) });
  }

  if (method === 'POST' && path === '/api/settings') {
    const body = await readBody(req);
    if (!isObject(body)) return sendJson(res, 400, { error: 'Тело запроса должно быть объектом' });
    const patch = {};
    if (body.tax_rate_pct !== undefined && body.tax_rate_pct !== '') {
      const n = Number(body.tax_rate_pct);
      if (!Number.isFinite(n) || n < 0 || n > 100) {
        return sendJson(res, 400, { error: 'Ставка налога: число от 0 до 100' });
      }
      patch.tax_rate_pct = String(n);
    }
    if (body.tax_base !== undefined && body.tax_base !== '') {
      const allowed = ['revenue', 'gross'];
      if (!allowed.includes(String(body.tax_base))) {
        return sendJson(res, 400, { error: 'База налога: revenue или gross' });
      }
      patch.tax_base = String(body.tax_base);
    }
    if (!Object.keys(patch).length) {
      return sendJson(res, 400, { error: 'Нечего менять: ожидается tax_rate_pct или tax_base' });
    }
    for (const [key, value] of Object.entries(patch)) setSetting(db, key, value);
    // Налог, это проводки, поэтому после смены ставки пересчитываем журнал.
    const { anomalies } = rebuild(db);
    logAudit(db, {
      actor: auth.role, role: auth.role, action: 'settings', entity: 'settings',
      details: Object.entries(patch).map(([k, v]) => `${k}=${v}`).join(', '),
    });
    return sendJson(res, 200, {
      settings: allSettings(db),
      anomalies,
      summary: getSummary(db, {}),
    });
  }

  if (method === 'POST' && path === '/api/reset') {
    db.exec('DELETE FROM fifo_consumptions; DELETE FROM ledger_entries; DELETE FROM sale_expenses;');
    db.exec('DELETE FROM returns; DELETE FROM sales; DELETE FROM receipts;');
    db.exec('DELETE FROM raw_events; DELETE FROM sync_runs; DELETE FROM sync_state;');
    const data = JSON.parse(readFileSync(join(ROOT, 'data', 'seed.json'), 'utf8'));
    seedDb(db, data);
    logAudit(db, { actor: auth.role, role: auth.role, action: 'reset', entity: 'database' });
    return sendJson(res, 200, { ok: true, summary: getSummary(db, {}) });
  }

  return sendJson(res, 404, { error: `Неизвестный маршрут: ${method} ${path}` });
}

// -------------------------------------------------------------- утилиты
// Базовые защитные заголовки для всех ответов прототипа.
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
    + "script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload, null, 0);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(body);
}

// ---------------------------------------------------------- валидация входа
const MAX_AMOUNT = 1e9;
const EXPENSE_KINDS = new Set(['commission', 'logistics', 'ads', 'other']);

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
// Number.isFinite отсекает NaN и Infinity, которые иначе дошли бы до базы.
const isAmount = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= MAX_AMOUNT;
};

function validateExpenses(expenses) {
  if (expenses == null || expenses === '') return null;
  if (typeof expenses === 'number') return isAmount(expenses) ? null : 'Расходы должны быть ≥ 0';
  if (!isObject(expenses)) return 'Расходы: ожидается объект по видам';
  for (const [kind, value] of Object.entries(expenses)) {
    if (!EXPENSE_KINDS.has(kind)) return `Неизвестный вид расхода: ${kind}`;
    if (value === '' || value == null) continue;
    if (!isAmount(value)) return `Расход «${kind}» должен быть ≥ 0`;
  }
  return null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      fn(arg);
    };
    const fail = (message) => {
      const err = new Error(message);
      err.status = 400; // ошибка клиента, а не сервера
      finish(reject, err);
    };
    const onData = (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) {
        raw = '';
        req.resume(); // дочитываем и выбрасываем остаток, не накапливая память
        fail('Тело запроса слишком большое');
      }
    };
    const onEnd = () => {
      if (!raw) return finish(resolve, {});
      try {
        finish(resolve, JSON.parse(raw));
      } catch {
        fail('Некорректный JSON');
      }
    };
    const onError = (e) => finish(reject, e);
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
};

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = join(PUBLIC_DIR, normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: 'Forbidden' });
  try {
    const content = readFileSync(file);
    res.writeHead(200, {
      'content-type': MIME[extname(file)] ?? 'application/octet-stream',
      ...SECURITY_HEADERS,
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
    console.log(`\n  EXPIM · аналитика  →  http://localhost:${PORT}`);
    const roles = Object.entries(TOKENS)
      .filter(([, token]) => token)
      .map(([role]) => ROLE_LABEL[role]);
    console.log(
      AUTH_ENABLED
        ? `  доступ: роли ${roles.length ? roles.join(', ') : 'не заданы'} (токены EXPIM_VIEWER_TOKEN / EXPIM_OPERATOR_TOKEN / EXPIM_ADMIN_TOKEN)\n`
        : '  доступ: демо-режим без токена (переменные EXPIM_*_TOKEN не заданы)\n',
    );
  });
}
