-- ============================================================================
--  Отчётный SQL-запрос: P&L по товарам и маркетплейсам.
--  Используется сервером (GET /api/by-product, /api/by-marketplace) и в тестах.
--
--  Доход считается по дате продажи, себестоимость берётся из материализованного
--  FIFO-слоя (fifo_consumptions), расходы — из sale_expenses.
--  Параметр :from/:to — необязательный период (ISO-даты).
--
--  Ожидаемый результат на тестовых данных:
--    Товар А / Ozon : выручка 3000, себестоимость 1800, расходы 550, прибыль  650
--    Товар А / WB   : выручка 1500, себестоимость 1000, расходы 300, прибыль  200
--    Товар Б / Ozon : выручка 2400, себестоимость 1200, расходы 440, прибыль  760
--    ИТОГО          : выручка 6900, себестоимость 4000, расходы 1290, прибыль 1610
-- ============================================================================

SELECT
    p.sku                                   AS sku,
    p.name                                  AS product,
    m.code                                  AS marketplace,
    SUM(sp.qty)                             AS qty_sold,
    ROUND(SUM(sp.revenue), 2)               AS revenue,
    ROUND(SUM(sp.cogs), 2)                  AS cogs,
    ROUND(SUM(sp.revenue - sp.cogs), 2)     AS gross_profit,
    ROUND(SUM(sp.expenses), 2)              AS expenses,
    ROUND(SUM(sp.net_profit), 2)            AS net_profit,
    ROUND(100.0 * SUM(sp.net_profit) / NULLIF(SUM(sp.revenue), 0), 2) AS margin_pct
FROM v_sales_pnl sp
JOIN products      p ON p.id = sp.product_id
JOIN marketplaces  m ON m.id = sp.marketplace_id
WHERE (:from IS NULL OR sp.date >= :from)
  AND (:to   IS NULL OR sp.date <= :to)
GROUP BY p.id, m.id
ORDER BY net_profit DESC;
