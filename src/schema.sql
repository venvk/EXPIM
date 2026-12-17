-- ============================================================================
--  EXPIM · схема БД прототипа (SQLite)
--  Принципы:
--   1) Справочники отделены от операций (products / marketplaces / ...).
--   2) Каждый факт (поступление, продажа, возврат, расход) — отдельная строка
--      с внешним ключом на справочник. Никакого дублирования названий.
--   3) Себестоимость НЕ хранится в продаже. Она материализуется в
--      fifo_consumptions из партий поступлений (метод FIFO).
--   4) Все финансовые последствия операций проецируются в единый журнал
--      ledger_entries. Любой отчёт = агрегат по журналу. Это точка
--      расширения: новый модуль просто пишет свои проводки.
--   5) Данные маркетплейсов попадают сначала в raw_events (сырые события),
--      идемпотентно (uniq external_id + revision) — чтобы переживать
--      повторную загрузку и правки задним числом.
-- ============================================================================

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------- справочники
CREATE TABLE IF NOT EXISTS products (
  id          INTEGER PRIMARY KEY,
  sku         TEXT    NOT NULL UNIQUE,
  name        TEXT    NOT NULL,
  unit        TEXT    NOT NULL DEFAULT 'шт',
  is_active   INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS marketplaces (
  id          INTEGER PRIMARY KEY,
  code        TEXT    NOT NULL UNIQUE,          -- 'OZON' | 'WB'
  name        TEXT    NOT NULL,
  is_active   INTEGER NOT NULL DEFAULT 1
);

-- У одного товара на каждом маркетплейсе свой идентификатор (SKU/артикул).
CREATE TABLE IF NOT EXISTS marketplace_products (
  id              INTEGER PRIMARY KEY,
  product_id      INTEGER NOT NULL REFERENCES products(id),
  marketplace_id  INTEGER NOT NULL REFERENCES marketplaces(id),
  external_id     TEXT    NOT NULL,             -- sku/offer_id/баркод площадки
  external_extra  TEXT,                         -- JSON: nm_id, barcode и т.п.
  UNIQUE (marketplace_id, external_id),
  UNIQUE (product_id, marketplace_id)
);

CREATE TABLE IF NOT EXISTS suppliers (
  id    INTEGER PRIMARY KEY,
  name  TEXT NOT NULL UNIQUE
);

-- ------------------------------------------------------------------- операции
-- Поступления: каждая строка = партия (lot). Один товар закупается много раз
-- по разным ценам -> много партий. Это и есть источник FIFO.
CREATE TABLE IF NOT EXISTS receipts (
  id           INTEGER PRIMARY KEY,
  product_id   INTEGER NOT NULL REFERENCES products(id),
  supplier_id  INTEGER REFERENCES suppliers(id),
  doc_no       TEXT,
  date         TEXT    NOT NULL,                -- ISO YYYY-MM-DD (дата документа)
  qty          REAL    NOT NULL CHECK (qty > 0),
  unit_cost    REAL    NOT NULL CHECK (unit_cost >= 0),
  source       TEXT    NOT NULL DEFAULT 'manual', -- manual | api | import
  external_key TEXT UNIQUE,                     -- ключ идемпотентности
  created_at   TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Продажи. Себестоимость здесь НЕТ — она считается FIFO и лежит в fifo_consumptions.
CREATE TABLE IF NOT EXISTS sales (
  id             INTEGER PRIMARY KEY,
  product_id     INTEGER NOT NULL REFERENCES products(id),
  marketplace_id INTEGER NOT NULL REFERENCES marketplaces(id),
  date           TEXT    NOT NULL,
  qty            REAL    NOT NULL CHECK (qty <> 0),
  unit_price     REAL    NOT NULL CHECK (unit_price >= 0),
  postings       REAL    NOT NULL DEFAULT 1,    -- число отправлений (для логистики)
  status         TEXT    NOT NULL DEFAULT 'delivered', -- delivered | returned | cancelled
  source         TEXT    NOT NULL DEFAULT 'manual',
  external_key   TEXT UNIQUE,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- Расходы, привязанные к продаже: комиссия, логистика, реклама.
CREATE TABLE IF NOT EXISTS sale_expenses (
  id        INTEGER PRIMARY KEY,
  sale_id   INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  kind      TEXT    NOT NULL CHECK (kind IN ('commission','logistics','ads','other')),
  amount    REAL    NOT NULL,
  UNIQUE (sale_id, kind)
);

-- Возвраты. sale_id заполняется, если возврат можно связать с продажей.
CREATE TABLE IF NOT EXISTS returns (
  id             INTEGER PRIMARY KEY,
  sale_id        INTEGER REFERENCES sales(id),
  product_id     INTEGER NOT NULL REFERENCES products(id),
  marketplace_id INTEGER NOT NULL REFERENCES marketplaces(id),
  date           TEXT    NOT NULL,
  qty            REAL    NOT NULL CHECK (qty > 0),
  unit_price     REAL    NOT NULL DEFAULT 0,    -- сколько возвращаем покупателю
  external_key   TEXT UNIQUE,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- --------------------------------------------------- материализация FIFO
-- Детализация: какая продажа из каких партий «съела» сколько и по какой цене.
-- Пересчитывается целиком при любом изменении операций (идемпотентно).
CREATE TABLE IF NOT EXISTS fifo_consumptions (
  id          INTEGER PRIMARY KEY,
  sale_id     INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  receipt_id  INTEGER REFERENCES receipts(id),   -- NULL = нехватка остатка (аномалия)
  qty         REAL    NOT NULL,
  unit_cost   REAL    NOT NULL,
  amount      REAL    NOT NULL              -- qty * unit_cost
);

-- Остатки = партии минус списанное (VIEW ниже). Отдельную таблицу не держим,
-- чтобы остаток не мог разойтись с движениями.

-- ------------------------------------------------------------ фин. журнал
-- Единый журнал финансовых операций. Любой отчёт строится по нему.
CREATE TABLE IF NOT EXISTS ledger_entries (
  id             INTEGER PRIMARY KEY,
  date           TEXT    NOT NULL,
  account        TEXT    NOT NULL CHECK (account IN ('revenue','cogs','expense','other')),
  amount         REAL    NOT NULL,               -- знак хранится в amount
  product_id     INTEGER REFERENCES products(id),
  marketplace_id INTEGER REFERENCES marketplaces(id),
  source_type    TEXT    NOT NULL,               -- sale | receipt | return | expense | manual
  source_id      INTEGER,
  memo           TEXT,
  created_at     TEXT    NOT NULL DEFAULT (datetime('now'))
);

-- ------------------------------------------------------- интеграции и синк
-- Сырые события маркетплейсов: идемпотентность и правки задним числом.
CREATE TABLE IF NOT EXISTS raw_events (
  id             INTEGER PRIMARY KEY,
  marketplace_id INTEGER NOT NULL REFERENCES marketplaces(id),
  entity         TEXT    NOT NULL,               -- sales | returns | expenses | stock
  external_id    TEXT    NOT NULL,
  revision       INTEGER NOT NULL DEFAULT 1,     -- растёт при исправлении
  payload        TEXT    NOT NULL,               -- JSON
  payload_hash   TEXT    NOT NULL,
  occurred_at    TEXT,                           -- дата операции у площадки
  received_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  processed_at   TEXT,
  UNIQUE (marketplace_id, entity, external_id, revision)
);

-- Журнал запусков синхронизации: контроль полноты и пропусков.
CREATE TABLE IF NOT EXISTS sync_runs (
  id             INTEGER PRIMARY KEY,
  marketplace_id INTEGER NOT NULL REFERENCES marketplaces(id),
  entity         TEXT    NOT NULL,
  period_from    TEXT    NOT NULL,
  period_to      TEXT    NOT NULL,
  expected_count INTEGER,
  received_count INTEGER DEFAULT 0,
  status         TEXT    NOT NULL DEFAULT 'running', -- running|ok|partial|failed
  message        TEXT,
  started_at     TEXT    NOT NULL DEFAULT (datetime('now')),
  finished_at    TEXT
);

CREATE TABLE IF NOT EXISTS sync_state (
  marketplace_id INTEGER NOT NULL REFERENCES marketplaces(id),
  entity         TEXT    NOT NULL,
  cursor         TEXT,
  updated_at     TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (marketplace_id, entity)
);

-- ----------------------------------------------------------------- индексы
CREATE INDEX IF NOT EXISTS idx_receipts_product_date ON receipts(product_id, date, id);
CREATE INDEX IF NOT EXISTS idx_sales_product_date    ON sales(product_id, date, id);
CREATE INDEX IF NOT EXISTS idx_sales_date            ON sales(date);
CREATE INDEX IF NOT EXISTS idx_ledger_date_account   ON ledger_entries(date, account);
CREATE INDEX IF NOT EXISTS idx_fifo_sale             ON fifo_consumptions(sale_id);
CREATE INDEX IF NOT EXISTS idx_raw_events_ext        ON raw_events(marketplace_id, entity, external_id);

-- ------------------------------------------------------------------- VIEWS
-- Остатки по партиям (FIFO «на складе») и их стоимость.
CREATE VIEW IF NOT EXISTS v_stock_lots AS
SELECT
  r.product_id,
  r.id                                   AS receipt_id,
  r.date                                 AS receipt_date,
  r.qty                                  AS qty_in,
  COALESCE(c.consumed, 0)                AS qty_out,
  r.qty - COALESCE(c.consumed, 0)        AS qty_left,
  r.unit_cost,
  (r.qty - COALESCE(c.consumed, 0)) * r.unit_cost AS value_left
FROM receipts r
LEFT JOIN (
  SELECT receipt_id, SUM(qty) AS consumed FROM fifo_consumptions GROUP BY receipt_id
) c ON c.receipt_id = r.id;

-- Отчётный слой «продажа + себестоимость + расходы + результат».
-- Это тот самый запрос, на котором построены KPI (см. sql/report_sales_pnl.sql).
CREATE VIEW IF NOT EXISTS v_sales_pnl AS
SELECT
  s.id                AS sale_id,
  s.date              AS date,
  s.product_id        AS product_id,
  s.marketplace_id    AS marketplace_id,
  s.qty               AS qty,
  s.unit_price        AS unit_price,
  s.qty * s.unit_price AS revenue,
  COALESCE(f.cogs, 0)  AS cogs,
  s.qty * s.unit_price - COALESCE(f.cogs, 0) AS gross_profit,
  COALESCE(e.expenses, 0) AS expenses,
  s.qty * s.unit_price - COALESCE(f.cogs, 0) - COALESCE(e.expenses, 0) AS net_profit
FROM sales s
LEFT JOIN (
  SELECT sale_id, SUM(amount) AS cogs FROM fifo_consumptions GROUP BY sale_id
) f ON f.sale_id = s.id
LEFT JOIN (
  SELECT sale_id, SUM(amount) AS expenses FROM sale_expenses GROUP BY sale_id
) e ON e.sale_id = s.id;
