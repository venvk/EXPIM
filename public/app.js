//  Клиент. Без фреймворков и сборки: ES-модуль + fetch.
//  Интерфейс отвечает собственнику за минуту на пять вопросов:
//  сколько заработали, что приносит прибыль, куда уходят деньги,
//  сколько денег в остатках и из каких операций сложилась цифра.

const $ = (sel, root = document) => root.querySelector(sel);
// Уважаем системную настройку «уменьшить движение».
const reduceMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
const scrollTo = (sel) => $(sel)?.scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth', block: 'center' });
const state = { from: '', to: '', preset: 'all', tab: 'sales', meta: null, data: {}, sync: null };

// ------------------------------------------------------------------ формат
const nf0 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const nf2 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const money = (n) => `${n < 0 ? '−' : ''}${nf0.format(Math.abs(Math.round(n)))} ₽`;
const money2 = (n) => `${n < 0 ? '−' : ''}${nf2.format(Math.abs(n))} ₽`;
const num = (n) => nf2.format(n);
const pct = (n) => (n == null ? '—' : `${nf2.format(n)} %`);
const dmy = (iso) => (iso ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}` : '—');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sc = (n) => (n < 0 ? 'neg' : n > 0 ? 'pos' : '');
const mpTag = (code) => `<span class="tag ${code === 'OZON' ? 'ozon' : code === 'WB' ? 'wb' : ''}">${esc(code)}</span>`;
const empty = (t) => `<div class="empty">${esc(t)}</div>`;

const KIND = { commission: 'Комиссия', logistics: 'Логистика', ads: 'Реклама', other: 'Прочее' };
const ACCOUNT = { revenue: 'Выручка', cogs: 'Себестоимость', expense: 'Расход', other: 'Прочее' };

// --------------------------------------------------------------------- api
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    method: opts.method ?? 'GET',
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Ошибка ${res.status}`);
  return body;
}
const qs = (extra = {}) => {
  const p = new URLSearchParams();
  if (state.from) p.set('from', state.from);
  if (state.to) p.set('to', state.to);
  for (const [k, v] of Object.entries(extra)) if (v) p.set(k, v);
  return p.toString();
};

// ----------------------------------------------------------------- загрузка
async function refresh() {
  if (!state.meta) state.meta = await api('/api/meta');
  const [summary, pnlProduct, pnlMarketplace, expenses, sales, receipts, stock, anomalies, ledger, recon] =
    await Promise.all([
      api(`/api/summary?${qs()}`),
      api(`/api/pnl?${qs({ groupBy: 'product' })}`),
      api(`/api/pnl?${qs({ groupBy: 'marketplace' })}`),
      api(`/api/expenses?${qs()}`),
      api(`/api/sales?${qs()}`),
      api(`/api/receipts?${qs()}`),
      api('/api/stock'),
      api('/api/anomalies'),
      api(`/api/ledger?${qs()}`),
      api(`/api/reconciliation?${qs()}`),
    ]);
  state.data = {
    summary, pnl: pnlProduct.rows, pnlMp: pnlMarketplace.rows,
    expenses, sales, receipts, stock, anomalies, ledger, recon,
  };
  render();
}

// ------------------------------------------------------------------- рендер
function render() {
  const { summary: s, sales, receipts, anomalies } = state.data;
  const b = state.meta.bounds;
  const scope = state.from || state.to
    ? `Период ${state.from ? dmy(state.from) : '…'} — ${state.to ? dmy(state.to) : '…'}`
    : 'Все данные';
  $('#subtitle').textContent = `${scope} · ${sales.length} продаж, ${receipts.length} поступлений`;
  $('#period-note').textContent = b.min
    ? `данные: ${dmy(b.min)} — ${dmy(b.max)}${s.prev ? ` · сравнение с ${dmy(s.prev.from)} — ${dmy(s.prev.to)}` : ''}`
    : '';

  renderKpis(s, sales.length);
  renderStructure(s);
  renderProductChart();
  renderExpensesByMp();
  renderMargin();
  renderStock();
  renderHealth(anomalies);
  renderTab();
}

function renderKpis(s, salesCount) {
  // Сравнение с предыдущим окном той же длины.
  const cmp = (cur, before) => {
    if (before == null || Math.abs(before) < 0.005) return '';
    const d = ((cur - before) / Math.abs(before)) * 100;
    return ` · ${d >= 0 ? '+' : '−'}${nf2.format(Math.abs(d))} % к прошлому периоду`;
  };
  const cards = [
    { key: 'revenue', cls: 'accent', label: 'Выручка', value: money(s.revenue),
      sub: `${salesCount} продаж${cmp(s.revenue, s.prev?.revenue)}`, drill: { title: 'Выручка: из каких операций сложилась', account: 'revenue' } },
    { key: 'cogs', cls: '', label: 'Себестоимость (FIFO)', value: money(s.cogs),
      sub: s.revenue ? `${num((s.cogs / s.revenue) * 100)} % от выручки` : '—',
      drill: { title: 'Себестоимость: списанные партии (FIFO)', account: 'cogs' } },
    { key: 'gross', cls: '', label: 'Валовая прибыль', value: money(s.gross_profit),
      sub: `валовая маржа ${pct(s.gross_margin_pct)}`, drill: { title: 'Валовая прибыль = выручка − себестоимость', pnl: true } },
    { key: 'expenses', cls: 'warn', label: 'Расходы площадок', value: money(s.expenses),
      sub: s.revenue ? `${num((s.expenses / s.revenue) * 100)} % выручки${cmp(s.expenses, s.prev?.expenses)}` : '—', drill: { expenses: true } },
    // Налог показывается отдельной карточкой только когда он включён в настройках.
    ...(s.tax > 0
      ? [{ key: 'tax', cls: 'warn', label: 'Налог', value: money(s.tax),
          sub: `ставка ${num(s.tax_rate_pct ?? 0)} %`,
          drill: { title: 'Налог: начисления за период', sourceType: 'tax' } }]
      : []),
    { key: 'profit', cls: s.profit >= 0 ? 'good' : 'bad', label: 'Чистая прибыль', value: money(s.profit),
      sub: `маржа ${pct(s.margin_pct)}${cmp(s.profit, s.prev?.profit)}`, drill: { title: 'Чистая прибыль: полная расшифровка', pnl: true } },
    { key: 'stock', cls: '', label: 'Деньги в остатках', value: money(s.stock_value),
      sub: `${num(s.stock_qty)} шт на складе`, tab: 'stock' },
  ];
  // Карточка становится кнопкой только если за ней есть действие: кнопка,
  // которая ничего не делает,, лишний шаг для клавиатуры и скринридера.
  const interactive = (c) => Boolean(c.tab || c.drill);
  const inner = (c) => `<span class="lbl">${esc(c.label)} <span class="hint" aria-hidden="true">↗</span></span>
      <span class="val">${esc(c.value)}</span>
      <span class="sub">${esc(c.sub)}</span>`;
  $('#kpis').innerHTML = cards
    .map((c) => (interactive(c)
      ? `<button type="button" class="kpi clickable ${c.cls}" data-kpi="${c.key}" aria-label="${esc(c.label)}: ${esc(c.value)}. ${esc(c.sub)}. Открыть детализацию">${inner(c)}</button>`
      : `<div class="kpi ${c.cls}">${inner(c)}</div>`))
    .join('');

  for (const c of cards) {
    if (!interactive(c)) continue;
    $(`[data-kpi="${c.key}"]`).onclick = () => {
      if (c.tab) { state.tab = c.tab; syncTabs(); renderTab(); scrollTo('#tab-content'); }
      else if (c.drill.sourceType) openDrill(c.drill.title, { sourceType: c.drill.sourceType });
      else if (c.drill.account) openDrill(c.drill.title, { account: c.drill.account });
      else if (c.drill.expenses) openExpenses();
      else openPnl(c.drill.title);
    };
  }
}

function renderStructure(s) {
  const parts = [
    { name: 'Себестоимость', value: Math.max(s.cogs, 0), color: '#5b8dff' },
    { name: 'Расходы площадок', value: Math.max(s.expenses, 0), color: '#f5a524' },
    { name: 'Чистая прибыль', value: Math.max(s.profit, 0), color: '#32c07a' },
  ];
  const total = parts.reduce((a, p) => a + p.value, 0) || 1;
  $('#chart-structure').innerHTML = `
    <div class="stackbar">
      ${parts.map((p) => `<div style="width:${(p.value / total) * 100}%;background:${p.color}" title="${p.name}: ${money(p.value)}"></div>`).join('')}
    </div>
    <div class="legend">
      ${parts.map((p) => `<span><i style="background:${p.color}"></i>${p.name}: <b style="color:#dfe4f0">${money(p.value)}</b> (${num((p.value / total) * 100)} %)</span>`).join('')}
    </div>
    ${s.profit < 0 ? '<div class="callout warn" style="margin-top:12px">За период прибыль отрицательная: проверьте цены и расходы.</div>' : ''}`;
}

function renderProductChart() {
  const rows = state.data.pnl;
  if (!rows.length) return void ($('#chart-products').innerHTML = empty('Нет продаж за период'));
  const max = Math.max(...rows.map((r) => Math.abs(r.profit)), 1);
  const best = rows[0];
  const worst = rows[rows.length - 1];
  $('#chart-products').innerHTML =
    rows
      .map((r) => `<div class="barrow" title="Выручка ${money(r.revenue)} − себестоимость ${money(r.cogs)} − расходы ${money(r.expenses)}">
        <div class="name">${esc(r.label)}</div>
        <div class="track"><div class="fill ${r.profit < 0 ? 'neg' : ''}" style="width:${(Math.abs(r.profit) / max) * 100}%"></div></div>
        <div class="amount ${sc(r.profit)}">${money(r.profit)}</div>
      </div>`)
      .join('') +
    `<div class="small muted" style="margin-top:10px">Лидер: <b style="color:#cfe0ff">${esc(best.label)}</b> (${money(best.profit)}) ·
      слабее всех: <b style="color:#e6c9c9">${esc(worst.label)}</b> (${money(worst.profit)})</div>`;
}

function renderExpensesByMp() {
  const rows = state.data.expenses.by_marketplace;
  if (!rows.length) return void ($('#chart-marketplace-expenses').innerHTML = empty('Нет расходов за период'));
  const max = Math.max(...rows.map((r) => r.amount), 1);
  $('#chart-marketplace-expenses').innerHTML = rows
    .map((r) => `<div class="barrow">
        <div class="name">${mpTag(r.marketplace)}</div>
        <div class="track"><div class="fill" style="width:${(r.amount / max) * 100}%;background:linear-gradient(90deg,#f5a524,#ff8a3d)"></div></div>
        <div class="amount">${money(r.amount)}</div>
      </div>`)
    .join('');
}

function renderMargin() {
  const rows = state.data.pnlMp;
  $('#chart-margin').innerHTML = rows.length
    ? rows
        .map((r) => `<div class="barrow" title="Прибыль ${money(r.profit)}">
        <div class="name">${mpTag(r.sku)}</div>
        <div class="track"><div class="fill ${r.margin_pct < 0 ? 'neg' : ''}" style="width:${Math.min(Math.abs(r.margin_pct), 100)}%;background:linear-gradient(90deg,#32c07a,#7ee2a8)"></div></div>
        <div class="amount ${sc(r.margin_pct)}">${pct(r.margin_pct)}</div>
      </div>`)
        .join('') +
      '<div class="small muted" style="margin-top:10px">Маржа = чистая прибыль / выручка.</div>'
    : empty('Нет данных за период');
}

function renderStock() {
  const { stock } = state.data;
  $('#stock-sub').textContent = `${num(stock.totals.qty)} шт`;
  $('#stock-summary').innerHTML = `
    <div style="font-size:26px;font-weight:650">${money(stock.totals.value)}</div>
    <div class="small muted" style="margin-bottom:14px">заморожено в товаре по себестоимости</div>
    ${stock.by_product.length
      ? stock.by_product
          .map((r) => `<div class="barrow" title="Средняя себестоимость ${money(r.avg_cost)}">
        <div class="name">${esc(r.product)}</div>
        <div class="track"><div class="fill" style="width:${(r.value / Math.max(stock.totals.value, 1)) * 100}%;background:linear-gradient(90deg,#a78bfa,#7b5cff)"></div></div>
        <div class="amount">${money(r.value)} <span class="muted small">${num(r.qty)} шт</span></div>
      </div>`)
          .join('')
      : empty('Остатков нет')}`;
}

function renderHealth(anomalies) {
  $('#health').innerHTML = `
    ${anomalies.length
      ? `<div class="callout warn"><b>Проверки FIFO: ${anomalies.length} расхождени${anomalies.length === 1 ? 'е' : 'я'}.</b><br>
         Продажа списана из партии, поступившей позже, либо не хватило остатка.
         <a href="#" data-goto="anomalies">Открыть список</a>.</div>`
      : '<div class="callout ok">Проверки FIFO: расхождений нет, каждая продажа обеспечена остатком.</div>'}
    <div class="small muted" style="margin-top:12px">
      Себестоимость пересчитывается методом FIFO из партий поступлений, а не хранится в продаже.
      Данные площадок принимаются идемпотентно: повторная выгрузка не задваивает выручку.
    </div>
    ${state.sync ? `<div class="small muted" style="margin-top:10px">Синхронизация: принято ${state.sync.received}, дублей отсечено ${state.sync.deduplicated}, ревизий ${state.sync.revisions}.</div>` : ''}`;
  $('#health').querySelector('[data-goto="anomalies"]')?.addEventListener('click', (e) => {
    e.preventDefault();
    state.tab = 'anomalies';
    syncTabs();
    renderTab();
  });
}

// --------------------------------------------------------------------- табы
function syncTabs() {
  for (const t of document.querySelectorAll('#tabs .tab')) {
    const active = t.dataset.tab === state.tab;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', String(active));
  }
}

function renderTab() {
  const d = state.data;
  const box = $('#tab-content');
  const t = state.tab;

  if (t === 'sales') {
    box.innerHTML = d.sales.length
      ? `<header><h3>Продажи за период</h3><span class="muted small">нажмите строку, чтобы увидеть расчёт FIFO и проводки</span></header>
      <table><thead><tr><th>Дата</th><th>Площадка</th><th>Товар</th><th class="num">Кол-во</th><th class="num">Цена</th>
        <th class="num">Выручка</th><th class="num">Себест.</th><th class="num">Расходы</th><th class="num">Прибыль</th><th class="num">Маржа</th></tr></thead><tbody>
      ${d.sales.map((s) => `<tr class="clickable" data-sale="${s.id}" tabindex="0" role="button"><td>${dmy(s.date)}</td><td>${mpTag(s.marketplace)}</td>
        <td>${esc(s.product)}</td><td class="num">${num(s.qty)}</td><td class="num">${money(s.unit_price)}</td>
        <td class="num">${money(s.revenue)}</td><td class="num">${money(s.cogs)}</td><td class="num">${money(s.expenses)}</td>
        <td class="num ${sc(s.net_profit)}"><b>${money(s.net_profit)}</b></td>
        <td class="num ${sc(s.margin_pct)}">${pct(s.margin_pct)}</td></tr>`).join('')}
      </tbody><tfoot><tr><th colspan="5" style="padding-top:12px">Итого</th>
        <th class="num" style="padding-top:12px">${money(d.summary.revenue)}</th>
        <th class="num" style="padding-top:12px">${money(d.summary.cogs)}</th>
        <th class="num" style="padding-top:12px">${money(d.summary.expenses)}</th>
        <th class="num ${sc(d.summary.profit)}" style="padding-top:12px">${money(d.summary.profit)}</th>
        <th class="num" style="padding-top:12px">${pct(d.summary.margin_pct)}</th></tr></tfoot></table>`
      : empty('Продаж за период нет');
  }

  if (t === 'receipts') {
    box.innerHTML = d.receipts.length
      ? `<header><h3>Поступления (партии)</h3><span class="muted small">каждая строка это партия для FIFO</span></header>
      <table><thead><tr><th>Дата</th><th>Товар</th><th class="num">Кол-во</th><th class="num">Цена закупки</th><th class="num">Сумма</th><th>Источник</th></tr></thead><tbody>
      ${d.receipts.map((r) => `<tr><td>${dmy(r.date)}</td><td>${esc(r.product)}</td><td class="num">${num(r.qty)}</td>
        <td class="num">${money(r.unit_cost)}</td><td class="num">${money(r.amount)}</td>
        <td><span class="tag">${esc(r.source)}</span></td></tr>`).join('')}
      </tbody><tfoot><tr><th colspan="4" style="padding-top:12px">Итого</th>
        <th class="num" style="padding-top:12px">${money(d.receipts.reduce((a, r) => a + r.amount, 0))}</th><th></th></tr></tfoot></table>`
      : empty('Поступлений за период нет');
  }

  if (t === 'stock') {
    box.innerHTML = d.stock.lots.length
      ? `<header><h3>Остатки по партиям</h3><span class="muted small">что осталось от каждой партии и сколько это стоит</span></header>
      <table><thead><tr><th>Товар</th><th>Партия</th><th class="num">Поступило</th><th class="num">Списано</th>
        <th class="num">Остаток</th><th class="num">Себестоимость</th><th class="num">Стоимость остатка</th></tr></thead><tbody>
      ${d.stock.lots.map((l) => `<tr><td>${esc(l.product)}</td><td>${dmy(l.receipt_date)} · #${l.receipt_id}</td>
        <td class="num">${num(l.qty_in)}</td><td class="num">${num(l.qty_out)}</td><td class="num"><b>${num(l.qty_left)}</b></td>
        <td class="num">${money(l.unit_cost)}</td><td class="num">${money(l.value_left)}</td></tr>`).join('')}
      </tbody><tfoot><tr><th colspan="4" style="padding-top:12px">Итого на складе</th>
        <th class="num" style="padding-top:12px">${num(d.stock.totals.qty)}</th><th></th>
        <th class="num" style="padding-top:12px">${money(d.stock.totals.value)}</th></tr></tfoot></table>`
      : empty('Склад пуст');
  }

  if (t === 'ledger') {
    box.innerHTML = d.ledger.length
      ? `<header><h3>Журнал операций</h3><span class="muted small">прибыль = сумма всех проводок</span></header>
      <table><thead><tr><th>Дата</th><th>Статья</th><th>Товар</th><th>Площадка</th><th>Основание</th><th class="num">Сумма</th></tr></thead><tbody>
      ${d.ledger.map((e) => `<tr><td>${dmy(e.date)}</td><td><span class="tag">${esc(ACCOUNT[e.account] ?? e.account)}</span></td>
        <td>${esc(e.product ?? '—')}</td><td>${e.marketplace ? mpTag(e.marketplace) : '—'}</td>
        <td class="muted small">${esc(e.memo ?? '')}</td><td class="num ${sc(e.amount)}">${money2(e.amount)}</td></tr>`).join('')}
      </tbody><tfoot><tr><th colspan="5" style="padding-top:12px">Итог (прибыль)</th>
        <th class="num ${sc(d.ledger.reduce((a, e) => a + e.amount, 0))}" style="padding-top:12px">${money2(d.ledger.reduce((a, e) => a + e.amount, 0))}</th>
      </tr></tfoot></table>`
      : empty('Операций за период нет');
  }

  if (t === 'expenses') {
    const e = d.expenses;
    box.innerHTML = e.rows.length
      ? `<header><h3>Расходы площадок</h3><span class="muted small">всего ${money(e.total)}</span></header>
      ${e.by_kind.map((k) => `<div class="barrow"><div class="name">${esc(KIND[k.kind] ?? k.kind)}</div>
        <div class="track"><div class="fill" style="width:${(k.amount / Math.max(e.total, 1)) * 100}%;background:linear-gradient(90deg,#f5a524,#ffb45c)"></div></div>
        <div class="amount">${money(k.amount)}</div></div>`).join('')}
      <table style="margin-top:10px"><thead><tr><th>Дата</th><th>Товар</th><th>Площадка</th><th>Вид</th><th class="num">Сумма</th></tr></thead><tbody>
      ${e.rows.map((r) => `<tr class="clickable" data-sale="${r.sale_id}" tabindex="0" role="button"><td>${dmy(r.date)}</td><td>${esc(r.product)}</td>
        <td>${mpTag(r.marketplace)}</td><td>${esc(KIND[r.kind] ?? r.kind)}</td><td class="num">${money(r.amount)}</td></tr>`).join('')}
      </tbody></table>`
      : empty('Расходов за период нет');
  }

  if (t === 'reconciliation') {
    const r = d.recon;
    const badge = (status) => {
      if (status === 'ok') return '<span class="tag" style="color:#8ee0b4;border-color:#2c5c45;background:#17301f">совпадает</span>';
      if (status === 'warn') return '<span class="tag warn">расхождение</span>';
      if (status === 'error') return '<span class="tag" style="color:#ffb3b3;border-color:#6b2b2b;background:#3a1414">ошибка</span>';
      return '<span class="tag">нет отчёта</span>';
    };
    const num2 = (v) => (v == null ? '—' : money2(v));
    box.innerHTML = r.rows.length
      ? `<div class="card-head"><h3>Сверка с площадками</h3><span class="muted small">наши начисления против отчёта площадки</span></div>
      <table><thead><tr><th>Площадка</th><th class="num">Наша выручка</th><th class="num">Отчёт площадки</th><th class="num">Δ выручка</th>
        <th class="num">Наши расходы</th><th class="num">Отчёт площадки</th><th class="num">Δ расходы</th><th>Статус</th></tr></thead><tbody>
      ${r.rows.map((x) => `<tr><td>${mpTag(x.marketplace)}</td>
        <td class="num">${num2(x.our_revenue)}</td><td class="num">${num2(x.reported_revenue)}</td>
        <td class="num ${sc(x.diff_revenue)}">${num2(x.diff_revenue)}</td>
        <td class="num">${num2(x.our_expenses)}</td><td class="num">${num2(x.reported_expenses)}</td>
        <td class="num ${sc(x.diff_expenses)}">${num2(x.diff_expenses)}</td>
        <td>${badge(x.status)}</td></tr>`).join('')}
      </tbody></table>
      <div class="callout ${r.ok ? 'ok' : 'warn'}" style="margin-top:14px">
        ${r.ok ? 'Начисления сходятся с отчётами площадок.' : `Расхождения: предупреждений ${r.warnings}, ошибок ${r.errors}. Разницу нужно разобрать до закрытия периода.`}
      </div>`
      : empty('Отчётов площадок нет. Нажмите «Синхронизировать с площадками»');
  }

  if (t === 'anomalies') {
    box.innerHTML = d.anomalies.length
      ? `<header><h3>Проверки FIFO</h3><span class="muted small">продажи, не обеспеченные остатком</span></header>
      <table><thead><tr><th>Продажа</th><th>Товар</th><th>Тип</th><th class="num">Кол-во</th><th>Партия</th><th class="num">Себест.</th></tr></thead><tbody>
      ${d.anomalies.map((a) => `<tr class="clickable" data-sale="${a.sale_id}" tabindex="0" role="button"><td>${dmy(a.sale_date)} · #${a.sale_id}</td><td>${esc(a.product)}</td>
        <td><span class="tag warn">${a.type === 'shortage' ? 'не хватило остатка' : 'продажа раньше поступления'}</span></td>
        <td class="num">${num(a.qty)}</td><td>${a.receipt_id ? `#${a.receipt_id} · ${dmy(a.receipt_date)}` : '—'}</td>
        <td class="num">${money(a.unit_cost)}</td></tr>`).join('')}
      </tbody></table>`
      : `<header><h3>Проверки FIFO</h3></header><div class="callout ok">Расхождений нет: для каждой продажи в момент отгрузки хватало остатка.</div>`;
  }

  for (const row of box.querySelectorAll('[data-sale]')) {
    row.onclick = () => openSale(row.dataset.sale);
    row.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openSale(row.dataset.sale); }
    };
  }
}

// ------------------------------------------------------------------ модалки
const overlay = $('#overlay');
const modalEl = $('#modal');
let lastFocus = null;
function openModal(html) {
  lastFocus = document.activeElement;
  modalEl.innerHTML = html;
  modalEl.querySelector('h3')?.setAttribute('id', 'modal-title');
  overlay.hidden = false;
  overlay.onclick = (e) => { if (e.target === overlay) closeModal(); };
  modalEl.querySelectorAll('.close').forEach((b) => b.addEventListener('click', closeModal));
  document.addEventListener('keydown', onModalKey);
  // Фокус уходит внутрь диалога; при закрытии возвращается на кнопку-источник.
  const first = modalEl.querySelector('input, select, textarea, button:not(.close), .close');
  first?.focus();
}
function closeModal() {
  overlay.hidden = true;
  modalEl.innerHTML = '';
  document.removeEventListener('keydown', onModalKey);
  if (lastFocus?.isConnected) lastFocus.focus();
  lastFocus = null;
}
// Escape закрывает, Tab не выпускает фокус из диалога.
function onModalKey(e) {
  if (e.key === 'Escape') return closeModal();
  if (e.key !== 'Tab') return;
  const items = modalEl.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  );
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

function toast(text, ms = 3400) {
  const el = $('#toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.hidden = true; }, ms);
}

// --- детализация статьи журнала
async function openDrill(title, params = {}) {
  const query = typeof params === 'string' ? { account: params } : params;
  const rows = await api(`/api/ledger?${qs(query)}`);
  const total = rows.reduce((a, e) => a + e.amount, 0);
  openModal(`
    <header><div><h3>${esc(title)}</h3>
      <div class="muted small">${rows.length} операций · итог <b style="color:#dfe4f0">${money2(total)}</b></div></div>
      <button class="close" type="button" aria-label="Закрыть">×</button></header>
    ${rows.length
      ? `<table><thead><tr><th>Дата</th><th>Товар</th><th>Площадка</th><th>Основание</th><th class="num">Сумма</th></tr></thead><tbody>
        ${rows.map((e) => `<tr><td>${dmy(e.date)}</td><td>${esc(e.product ?? '—')}</td>
          <td>${e.marketplace ? mpTag(e.marketplace) : '—'}</td><td class="muted small">${esc(e.memo ?? '')}</td>
          <td class="num ${sc(e.amount)}">${money2(e.amount)}</td></tr>`).join('')}
        </tbody></table>
        <div class="callout" style="margin-top:14px">Итог совпадает с показателем на панели: ${money2(total)}.</div>`
      : empty('Операций нет')}`);
}

// --- расшифровка прибыли
function openPnl(title) {
  const s = state.data.summary;
  openModal(`
    <header><div><h3>${esc(title)}</h3><div class="muted small">как формируется цифра</div></div><button class="close" type="button" aria-label="Закрыть">×</button></header>
    <table><tbody>
      <tr><td>Выручка от продаж</td><td class="num pos">${money2(s.revenue)}</td></tr>
      <tr><td>Себестоимость по FIFO</td><td class="num neg">− ${money2(s.cogs)}</td></tr>
      <tr><td><b>Валовая прибыль</b></td><td class="num"><b>${money2(s.gross_profit)}</b></td></tr>
      ${state.data.expenses.by_kind.map((k) => `<tr><td class="muted">${esc(KIND[k.kind] ?? k.kind)}</td><td class="num neg">− ${money2(k.amount)}</td></tr>`).join('')}
      <tr><td>Расходы площадок, всего</td><td class="num neg">− ${money2(s.expenses)}</td></tr>
      ${s.tax > 0
        ? `<tr><td class="muted">Прибыль до налога</td><td class="num">${money2(s.profit_before_tax)}</td></tr>
      <tr><td>Налог (${num(s.tax_rate_pct ?? 0)} %)</td><td class="num neg">− ${money2(s.tax)}</td></tr>`
        : ''}
      <tr><td><b>Чистая прибыль</b></td><td class="num ${sc(s.profit)}"><b>${money2(s.profit)}</b></td></tr>
      <tr><td class="muted">Маржинальность</td><td class="num">${pct(s.margin_pct)}</td></tr>
    </tbody></table>
    <div class="callout" style="margin-top:14px">Тот же итог видно в журнале операций: сумма всех проводок за период.</div>
    <div class="actions" style="display:flex;gap:8px;margin-top:16px">
      <button class="btn" id="go-ledger">Открыть журнал операций</button>
    </div>`);
  $('#go-ledger').onclick = () => {
    closeModal();
    state.tab = 'ledger';
    syncTabs();
    renderTab();
    scrollTo('#tab-content');
  };
}

// --- детализация продажи
async function openSale(id) {
  const d = await api(`/api/sales/${id}`);
  openModal(`
    <header><div><h3>Продажа #${d.id} · ${esc(d.product)}</h3>
      <div class="muted small">${dmy(d.date)} · ${mpTag(d.marketplace)} · ${num(d.qty)} шт × ${money(d.unit_price)}</div></div>
      <button class="close" type="button" aria-label="Закрыть">×</button></header>

    <table><tbody>
      <tr><td>Выручка</td><td class="num pos">${money2(d.revenue)}</td></tr>
      <tr><td>Себестоимость (FIFO)</td><td class="num neg">− ${money2(d.cogs)}</td></tr>
      <tr><td>Расходы площадки</td><td class="num neg">− ${money2(d.expenses_total)}</td></tr>
      <tr><td><b>Прибыль по продаже</b></td><td class="num ${sc(d.profit)}"><b>${money2(d.profit)}</b> (${pct(d.margin_pct)})</td></tr>
    </tbody></table>

    <h4>Из каких партий списана себестоимость</h4>
    <table><thead><tr><th>Партия</th><th>Дата поступления</th><th class="num">Кол-во</th><th class="num">Цена</th><th class="num">Сумма</th></tr></thead><tbody>
    ${d.fifo.length
      ? d.fifo.map((c) => `<tr><td>${c.receipt_id ? '#' + c.receipt_id : '<span class="tag warn">нет партии</span>'}</td>
        <td>${c.receipt_date ? dmy(c.receipt_date) : '—'}</td><td class="num">${num(c.qty)}</td>
        <td class="num">${money(c.unit_cost)}</td><td class="num">${money2(c.amount)}</td></tr>`).join('')
      : '<tr><td colspan="5" class="muted">нет данных</td></tr>'}
    </tbody></table>

    <h4>Расходы площадки</h4>
    <table><thead><tr><th>Вид</th><th class="num">Сумма</th></tr></thead><tbody>
    ${d.expenses.length
      ? d.expenses.map((e) => `<tr><td>${esc(KIND[e.kind] ?? e.kind)}</td><td class="num">${money2(e.amount)}</td></tr>`).join('')
      : '<tr><td colspan="2" class="muted">расходов нет</td></tr>'}
    </tbody></table>

    <h4>Проводки в журнале</h4>
    <table><thead><tr><th>Статья</th><th>Основание</th><th class="num">Сумма</th></tr></thead><tbody>
    ${d.entries.map((e) => `<tr><td><span class="tag">${esc(ACCOUNT[e.account] ?? e.account)}</span></td>
      <td class="muted small">${esc(e.memo ?? '')}</td><td class="num ${sc(e.amount)}">${money2(e.amount)}</td></tr>`).join('')}
    </tbody></table>`);
}

function openExpenses() {
  const e = state.data.expenses;
  openModal(`
    <header><div><h3>Расходы площадок</h3><div class="muted small">всего ${money2(e.total)}</div></div><button class="close" type="button" aria-label="Закрыть">×</button></header>
    <table><thead><tr><th>Вид расхода</th><th class="num">Сумма</th><th class="num">Доля</th></tr></thead><tbody>
    ${e.by_kind.map((k) => `<tr><td>${esc(KIND[k.kind] ?? k.kind)}</td><td class="num">${money2(k.amount)}</td>
      <td class="num muted">${num((k.amount / Math.max(e.total, 1)) * 100)} %</td></tr>`).join('')}
    </tbody></table>
    <h4>По площадкам</h4>
    <table><thead><tr><th>Площадка</th><th class="num">Сумма</th></tr></thead><tbody>
    ${e.by_marketplace.map((m) => `<tr><td>${mpTag(m.marketplace)}</td><td class="num">${money2(m.amount)}</td></tr>`).join('')}
    </tbody></table>`);
}

// -------------------------------------------------------------------- формы
const options = (rows, valueKey, labelKey) =>
  rows.map((r) => `<option value="${esc(r[valueKey])}">${esc(r[labelKey])}</option>`).join('');

function openReceiptForm() {
  openModal(`
    <header><div><h3>Новое поступление</h3><div class="muted small">партия товара по цене закупки</div></div><button class="close" type="button" aria-label="Закрыть">×</button></header>
    <form class="form" id="f-receipt">
      <label>Товар<select name="product" required>${options(state.meta.products, 'id', 'name')}</select></label>
      <label>Дата<input type="date" name="date" value="${today()}" required></label>
      <label>Количество<input type="number" name="qty" min="1" step="1" value="1" required></label>
      <label>Цена закупки, ₽<input type="number" name="unit_cost" min="0" step="0.01" value="0" required></label>
      <label class="full">Номер документа (необязательно)<input name="doc_no" placeholder="например, ПН-1042"></label>
      <div class="actions"><button class="btn primary" type="submit">Добавить и пересчитать</button>
        <button class="btn ghost" type="button" data-close>Отмена</button></div>
    </form>`);
  modalEl.querySelector('[data-close]').onclick = closeModal;
  $('#f-receipt').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try {
      const r = await api('/api/receipts', { method: 'POST', body: f });
      closeModal();
      await refresh();
      toast(`Поступление добавлено. Запас в остатках: ${money(r.summary.stock_value)}`);
    } catch (err) { toast(`Ошибка: ${err.message}`); }
  };
}

function openReturnForm() {
  const sales = state.data.sales ?? [];
  if (!sales.length) return void toast('Нет продаж за период, возврат оформить не по чему');

  const lastDate = state.meta?.bounds?.max ?? today();
  openModal(`
    <header><div><h3>Возврат по продаже</h3><div class="muted small">товар вернётся на склад по своей себестоимости, прибыль пересчитается</div></div><button class="close" type="button" aria-label="Закрыть">×</button></header>
    <form class="form" id="f-return">
      <label class="full">Продажа<select name="sale_id" required>
        ${sales.map((s) => `<option value="${s.id}" data-price="${s.unit_price}" data-date="${s.date}">${dmy(s.date)} · ${esc(s.marketplace)} · ${esc(s.product)} · ${num(s.qty)} шт × ${money(s.unit_price)}</option>`).join('')}
      </select></label>
      <label>Дата возврата<input type="date" name="date" value="${lastDate}" required></label>
      <label>Количество<input type="number" name="qty" min="1" step="1" value="1" required></label>
      <label>Цена возврата, ₽<input type="number" name="unit_price" min="0" step="0.01" value="${sales[0].unit_price}" required></label>
      <div class="actions"><button class="btn primary" type="submit">Оформить возврат</button>
        <button class="btn ghost" type="button" data-close>Отмена</button></div>
    </form>`);

  modalEl.querySelector('[data-close]').onclick = closeModal;
  const form = $('#f-return');
  const select = form.querySelector('[name="sale_id"]');
  const dateInput = form.querySelector('[name="date"]');
  const priceInput = form.querySelector('[name="unit_price"]');
  const syncSale = () => {
    const opt = select.selectedOptions[0];
    priceInput.value = opt.dataset.price;
    dateInput.min = opt.dataset.date;
    if (dateInput.value < opt.dataset.date) dateInput.value = opt.dataset.date;
  };
  select.onchange = syncSale;
  syncSale();

  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try {
      const r = await api('/api/returns', { method: 'POST', body: f });
      closeModal();
      await refresh();
      const inv = r.invariants?.ok ? '' : ' Внимание: нарушены инварианты расчёта.';
      toast(`Возврат оформлен. Прибыль за период: ${money(r.summary.profit)}.${inv}`);
    } catch (err) { toast(`Ошибка: ${err.message}`); }
  };
}

function openSaleForm() {
  openModal(`
    <header><div><h3>Новая продажа</h3><div class="muted small">себестоимость спишется по FIFO автоматически</div></div><button class="close" type="button" aria-label="Закрыть">×</button></header>
    <form class="form" id="f-sale">
      <label>Товар<select name="product" required>${options(state.meta.products, 'id', 'name')}</select></label>
      <label>Площадка<select name="marketplace" required>${options(state.meta.marketplaces, 'code', 'name')}</select></label>
      <label>Дата<input type="date" name="date" value="${today()}" required></label>
      <label>Количество<input type="number" name="qty" min="1" step="1" value="1" required></label>
      <label>Цена за единицу, ₽<input type="number" name="unit_price" min="0" step="0.01" value="0" required></label>
      <label class="full">Комиссия площадки, ₽<input type="number" name="commission" min="0" step="0.01" value="0"></label>
      <label>Логистика, ₽<input type="number" name="logistics" min="0" step="0.01" value="0"></label>
      <label>Реклама, ₽<input type="number" name="ads" min="0" step="0.01" value="0"></label>
      <div class="actions"><button class="btn primary" type="submit">Добавить и пересчитать</button>
        <button class="btn ghost" type="button" data-close>Отмена</button></div>
    </form>`);
  modalEl.querySelector('[data-close]').onclick = closeModal;
  $('#f-sale').onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const body = {
      product: f.product, marketplace: f.marketplace, date: f.date,
      qty: f.qty, unit_price: f.unit_price,
      expenses: { commission: f.commission, logistics: f.logistics, ads: f.ads },
    };
    try {
      const r = await api('/api/sales', { method: 'POST', body });
      closeModal();
      await refresh();
      const warn = r.anomalies?.length ? ` Внимание: ${r.anomalies.length} расхождени${r.anomalies.length === 1 ? 'е' : 'я'} FIFO.` : '';
      toast(`Продажа добавлена. Прибыль: ${money(r.summary.profit)}.${warn}`);
    } catch (err) { toast(`Ошибка: ${err.message}`); }
  };
}

// ------------------------------------------------------------------- синк
async function doSync({ backdatedFix } = {}) {
  const res = await api('/api/sync', { method: 'POST', body: { backdatedFix } });
  state.sync = res.results.reduce(
    (a, r) => ({ received: a.received + r.received, deduplicated: a.deduplicated + r.deduplicated, revisions: a.revisions + r.revisions }),
    { received: 0, deduplicated: 0, revisions: 0 },
  );
  await refresh();
  return res;
}

function openSyncReport(res, { backdatedFix }) {
  openModal(`
    <header><div><h3>Синхронизация с маркетплейсами</h3>
      <div class="muted small">имитация выгрузки продаж из Ozon и Wildberries</div></div><button class="close" type="button" aria-label="Закрыть">×</button></header>
    <table><thead><tr><th>Площадка</th><th class="num">Получено</th><th class="num">Дублей отсечено</th><th class="num">Новых ревизий</th><th>Полнота</th></tr></thead><tbody>
      ${res.results.map((r) => `<tr><td>${mpTag(r.marketplace)}</td><td class="num">${r.received}</td>
        <td class="num">${r.deduplicated}</td><td class="num">${r.revisions}</td>
        <td>${r.complete ? '<span class="tag" style="color:#8ee0b4;border-color:#2c5c45;background:#17301f">полные данные</span>' : '<span class="tag warn">частично</span>'}</td></tr>`).join('')}
    </tbody></table>
    <div class="callout" style="margin-top:14px">
      Повторная синхронизация безопасна: каждая операция распознаётся по внешнему идентификатору,
      повтор молча отбрасывается и выручку не задваивает.
    </div>
    ${!backdatedFix
      ? `<div class="callout warn" style="margin-top:10px">
          Проверьте правку задним числом: площадка меняет цену операции OZ-POST-9001 за 05.12 (1500 → 1400 ₽).
          Отчёт должен пересчитаться сам. <button class="btn" id="btn-fix" style="margin-left:6px">Смоделировать правку</button>
        </div>`
      : `<div class="callout ok" style="margin-top:10px">
          Правка принята новой ревизией события. Выручка и себестоимость пересчитаны, старые значения перезаписаны.
        </div>
        <div class="small muted" style="margin-top:10px">Текущая выручка: <b style="color:#dfe4f0">${money(state.data.summary.revenue)}</b>,
        прибыль: <b style="color:#dfe4f0">${money(state.data.summary.profit)}</b>.</div>`}
    <h4>Журнал полученных событий</h4>
    <table><thead><tr><th>Операция</th><th class="num">Ревизия</th><th>Дата операции</th><th>Получено</th></tr></thead><tbody>
      ${res.raw_events.map((e) => `<tr><td>${esc(e.external_id)}</td><td class="num">${e.revision}</td>
        <td>${dmy(e.occurred_at)}</td><td class="muted small">${esc(e.received_at)}</td></tr>`).join('')}
    </tbody></table>`);
  $('#btn-fix')?.addEventListener('click', async () => {
    const r2 = await doSync({ backdatedFix: true });
    openSyncReport(r2, { backdatedFix: true });
    toast('Правка задним числом применена, отчёт пересчитан');
  });
}

// ---------------------------------------------------------------- настройки
function today() {
  const t = new Date();
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}
const isoDay = (d) => d.toISOString().slice(0, 10);
/** Календарные границы периода, в котором лежит дата isoDate. */
function periodBounds(isoDate, kind) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  if (kind === 'month') {
    return { from: isoDay(new Date(Date.UTC(y, m, 1))), to: isoDay(new Date(Date.UTC(y, m + 1, 0))) };
  }
  if (kind === 'quarter') {
    const q = Math.floor(m / 3) * 3;
    return { from: isoDay(new Date(Date.UTC(y, q, 1))), to: isoDay(new Date(Date.UTC(y, q + 3, 0))) };
  }
  return { from: `${y}-01-01`, to: `${y}-12-31` };
}

function applyPreset(preset) {
  const b = state.meta?.bounds ?? {};
  state.preset = preset;
  if (preset === 'all') { state.from = ''; state.to = ''; }
  if (preset === 'dec') { state.from = '2025-12-01'; state.to = '2025-12-31'; }
  if (preset === 'week') { state.from = '2025-12-05'; state.to = b.max ?? ''; }
  if (b.max && ['month', 'quarter', 'year'].includes(preset)) {
    Object.assign(state, periodBounds(b.max, preset));
  }
  $('#from').value = state.from;
  $('#to').value = state.to;
  for (const c of document.querySelectorAll('.chip')) {
    const active = c.dataset.preset === preset;
    c.classList.toggle('active', active);
    c.setAttribute('aria-pressed', String(active));
  }
}

// ------------------------------------------------------------------- старт
async function init() {
  syncTabs();
  $('#btn-sync').onclick = async () => {
    try {
      const res = await doSync({});
      openSyncReport(res, { backdatedFix: false });
      toast('Данные площадок получены');
    } catch (err) { toast(`Ошибка синхронизации: ${err.message}`); }
  };
  $('#btn-receipt').onclick = openReceiptForm;
  $('#btn-return').onclick = openReturnForm;
  $('#btn-sale').onclick = openSaleForm;
  $('#btn-reset').onclick = async () => {
    if (!confirm('Вернуть исходные тестовые данные? Добавленные операции будут удалены.')) return;
    await api('/api/reset', { method: 'POST', body: {} });
    state.sync = null;
    await refresh();
    toast('Данные восстановлены к исходным');
  };
  $('#btn-clear').onclick = async () => { applyPreset('all'); await refresh(); };
  for (const c of document.querySelectorAll('.chip')) {
    c.onclick = async () => { applyPreset(c.dataset.preset); await refresh(); };
  }
  for (const t of document.querySelectorAll('#tabs .tab')) {
    t.onclick = () => { state.tab = t.dataset.tab; syncTabs(); renderTab(); };
  }
  const onRange = async () => {
    state.from = $('#from').value;
    state.to = $('#to').value;
    state.preset = 'custom';
    for (const c of document.querySelectorAll('.chip')) { c.classList.remove('active'); c.setAttribute('aria-pressed', 'false'); }
    await refresh();
  };
  $('#from').onchange = onRange;
  $('#to').onchange = onRange;

  await refresh();
  applyPreset('all');
}
init();
