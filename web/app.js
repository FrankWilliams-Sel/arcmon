/* Arc'teryx price monitor dashboard. Works against the local Python API or the static files from `arcmon export`. */
/* ============================== state & helpers ============================== */
const $ = s => document.querySelector(s);
const state = { meta: null, ov: null, products: [], events: [], cmp: null, changes: null, changesRegion: null, region: null, view: 'region',
  cur: localStorage.cur || 'CAD', sizes: JSON.parse(localStorage.mySizes || '[]'), tab: 'outlet', autoTab: true,
  gender: '', cat: '', sort: 'disc', feed: 'all', feedAll: false, shown: 60, cshown: 80,
  cgender: '', basis: 'best', idxBasis: 'r', range: localStorage.range || '30d', act: 'drop', logType: 'price', lsort: 'time', lshown: 100, dlg: null,
  dRange: 'all', minDisc: 0, order: [], orderIdx: -1 };
const SERIES = { outlet: 'var(--series-1)', mainline: 'var(--series-2)' };
const SYM = { USD: 'US$', CAD: 'C$', GBP: '£', EUR: '€', CHF: 'CHF ', AUD: 'A$', JPY: 'JP¥', CNY: '¥' };
const SUFFIX = { SEK: ' kr', NOK: ' kr', DKK: ' kr', PLN: ' zł' };
const DAY = 864e5, DUR = { '24h': DAY, '7d': 7 * DAY, '30d': 30 * DAY, '90d': 90 * DAY, '1y': 365 * DAY };
const R = code => state.meta.regions.find(r => r.code === code) || {};
const rname = code => { const r = R(code); return (LANG === 'en' ? r.name_en : r.name) || code; };
const mk = m => m === 'outlet' ? 'Outlet' : t('mainline');
const BASE = () => state.meta?.base || 'ca';
const toCur = () => state.cur === 'orig' ? (R(BASE()).currency || 'CAD') : state.cur;

function conv(v, cur, to) {
  const fx = state.meta?.fx || {};
  if (v == null || !fx[cur] || !fx[to]) return null;
  return v / fx[cur] * fx[to];
}
function fmtIn(v, cur) {
  if (v == null || isNaN(v)) return '–';
  const big = ['JPY', 'SEK', 'NOK', 'DKK', 'CNY'].includes(cur) || Math.abs(v) >= 1000;
  const n = big ? Math.round(v).toLocaleString() : (Math.round(v * 100) / 100).toLocaleString();
  return SUFFIX[cur] ? n + SUFFIX[cur] : (SYM[cur] || cur + ' ') + n;
}
function money(v, cur) {
  if (state.cur === 'orig' || cur === state.cur) return fmtIn(v, cur);
  const c = conv(v, cur, state.cur);
  return c == null ? fmtIn(v, cur) : fmtIn(c, state.cur);
}
const showOrig = cur => state.cur !== 'orig' && cur !== state.cur;
const pct = (reg, now) => (!reg || now == null || now >= reg) ? 0 : Math.round((1 - now / reg) * 100);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const fmtTime = iso => { const d = new Date(iso); return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const fmtDate = x => { const d = new Date(x); return `${d.getMonth() + 1}/${d.getDate()}`; };
const ymd = x => { const d = new Date(x); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const ago = iso => { const m = (Date.now() - new Date(iso)) / 60000; if (m < 60) return t('ago.m', { n: Math.max(1, Math.round(m)) }); if (m < 1440) return t('ago.h', { n: Math.round(m / 60) }); return t('ago.d', { n: Math.round(m / 1440) }); };
const catName = c => LANG === 'zh' ? (CAT_ZH[c] || c) : c;
const catsText = c => (c || '').split(',').filter(Boolean).map(catName).join(' · ');
const genderText = g => (g || '').split(',').filter(Boolean).map(x => ({ mens: t('gM'), womens: t('gW') }[x] || x)).join('/');
const isNewItem = p => !p.is_baseline && (Date.now() - new Date(p.first_seen_at)) < 14 * DAY;
const atLow = p => p.observations > 1 && p.price_min <= p.lowest && p.lowest < p.highest;
const getJSON = u => fetch(u).then(r => r.json());
// segmented control: items = [[value, label, extraHTML?]]
const segHTML = (attr, cur, items) => items.map(([k, label, extra = '']) => `<button data-${attr}="${k}" class="${cur === k ? 'on' : ''}">${label}${extra}</button>`).join('');
const genderOpts = () => [['', t('gAll')], ['mens', t('gM')], ['womens', t('gW')]];

/* sizes: canonical keys (North American labels) are classified into groups; a pick is "group:value" */
const TOP_ORDER = ['XXXS', 'XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL', 'XXXXL'];
function classify(key) {
  const k = String(key ?? '').trim(), u = k.toUpperCase();
  if (TOP_ORDER.includes(u)) return ['top', u];
  const m = k.match(/^(\d{1,2})-(S|R|T)$/i); if (m) return ['pant', m[1]];
  if (/^\d{2}$/.test(k) && +k >= 24 && +k <= 50) return ['pant', k];
  if (/^\d{1,2}(\.5)?$/.test(k) && +k >= 3 && +k < 20) return ['shoe', String(+k)];
  if (/^(one size|na|n\/a|os|o\/s)$/i.test(k)) return ['top', 'One Size'];
  return ['other', k];
}
const pickOf = key => classify(key).join(':');
const isMine = key => state.sizes.includes(pickOf(key));
const hasMine = keys => !!keys && keys.some(isMine);
const sizeLabel = l => l === 'One Size' ? t('oneSize') : l;
const mineActive = () => state.sizes.length > 0;

/* data access: live server API, or static files written by `arcmon export` (GitHub Pages) */
const STATIC = window.ARCMON_STATIC;
let pending = 0;
function track(promise) {  // thin progress bar at the top while any data request is in flight
  pending++; $('#loadbar').classList.add('on');
  return promise.finally(() => { if (--pending === 0) $('#loadbar').classList.remove('on'); });
}
function api(kind, arg) { return track(apiRaw(kind, arg)); }
function apiRaw(kind, arg) {
  if (!STATIC) return getJSON({ meta: '/api/meta', overview: '/api/overview?region=' + arg, products: '/api/products?region=' + arg,
    events: '/api/events?days=60&region=' + arg, changes: '/api/changes?region=' + arg, compare: '/api/compare',
    history: '/api/history?pid=' + encodeURIComponent(arg) }[kind]);
  const v = kind === 'meta' ? Date.now() : (state.meta?.last_run?.id || 0);
  const f = { meta: 'meta', overview: 'overview-' + arg, products: 'products-' + arg, events: 'events-' + arg, changes: 'changes-' + arg,
    compare: 'compare', history: 'h/' + arg }[kind];
  return fetch(`data/${f}.json?v=${v}`).then(r => r.ok ? r.json() : []);
}
const actionsURL = () => STATIC && STATIC.repo ? `https://github.com/${STATIC.repo}/actions/workflows/${STATIC.workflow}` : null;

/* ============================== loading ============================== */
async function load() {
  state.meta = await api('meta');
  const h = readHash(), saved = h.r || localStorage.region2;
  state.region = state.meta.regions.some(r => r.code === saved && r.has_data) ? saved : BASE();
  if (['region', 'trends', 'compare'].includes(h.v)) state.view = h.v;
  if (h.t) { state.tab = h.t; state.autoTab = false; }
  if (h.rg && (DUR[h.rg] || ['all', 'custom'].includes(h.rg))) state.range = h.rg;
  state.changes = null;
  applyI18n();
  await Promise.all([loadRegion(), loadCompare()]);
}
async function loadRegion() {
  const rg = state.region;
  const [ov, products, events] = await Promise.all([api('overview', rg), api('products', rg), api('events', state.feedAll ? 'all' : rg)]);
  const PRI = { sale_start: 0, sale_end: 1, new_wave: 2, markdown: 3, drop: 4, new: 5, back: 6, raise: 7, gone: 8 };
  events.sort((a, b) => b.run_id - a.run_id || (PRI[a.type] ?? 9) - (PRI[b.type] ?? 9) || (a.market === 'outlet' ? -1 : 1));
  Object.assign(state, { ov, products, events });
  if (state.autoTab) {
    const act = products.filter(p => p.active);
    state.tab = act.some(p => p.market === 'outlet') ? 'outlet' : act.some(p => p.market === 'mainline' && p.price_min < p.regular_price) ? 'mainline_sale' : 'mainline';
    state.autoTab = false;
  }
  renderBanner();
  renderRegionView();
  if (state.view === 'trends') showTrends();
}
async function loadCompare() { state.cmp = await api('compare'); renderSizeButton(); renderCompareView(); }

/* ============================== chrome ============================== */
function applyI18n() {
  document.documentElement.lang = LANG === 'zh' ? 'zh-CN' : 'en';
  document.title = t('title') + ' by selim';
  $('#minDisc').innerHTML = [0, 30, 50, 70].map(d => `<option value="${d}" ${state.minDisc === d ? 'selected' : ''}>${d ? t('discMin', { d }) : t('discAny')}</option>`).join('');
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  ['#q', '#cq', '#lq'].forEach(s => { $(s).placeholder = t('search'); });
  document.querySelectorAll('#langSeg button').forEach(b => b.classList.toggle('on', b.dataset.lang === LANG));
  renderTheme();
  renderChrome();
}
function renderChrome() {
  const m = state.meta;
  $('#status').innerHTML = m.last_run
    ? `<span class="live"></span>${t('status', { t: fmtTime(m.last_run.started_at), ago: ago(m.last_run.started_at), n: m.runs, r: m.regions.filter(r => r.has_data).length })}`
      + (m.collector.next_run ? t(STATIC ? 'statusNextGH' : 'statusNext', { t: fmtTime(m.collector.next_run) }) : '')
    : t('noData');
  if (STATIC) {
    $('#collectBtn').textContent = t('collectGH'); $('#collectBtn').hidden = !actionsURL(); $('#collectState').textContent = '';
  } else {
    $('#collectBtn').textContent = t('collect'); $('#collectBtn').disabled = m.collector.running;
    $('#collectState').textContent = m.collector.running ? t('collecting') : (m.collector.last_error ? t('collectErr') + m.collector.last_error : '');
  }
  $('#region').innerHTML = m.regions.map(r => `<option value="${r.code}" ${r.code === state.region ? 'selected' : ''} ${r.has_data ? '' : 'disabled'}>${r.flag || ''} ${esc(LANG === 'en' ? r.name_en : r.name)} · ${r.currency}${r.markets.includes('outlet') ? '' : ' · ' + t('onlyMain')}${r.code === BASE() ? ' · ' + t('baseTag') : ''}</option>`).join('');
  const baseCur = R(BASE()).currency || 'CAD';
  const curs = [[baseCur, SYM[baseCur].trim()], ['CNY', '¥'], ['USD', 'US$'], ['orig', t('local')]].filter((x, i, a) => a.findIndex(y => y[0] === x[0]) === i);
  $('#curSeg').innerHTML = curs.map(([c, l]) => `<button data-cur="${c}" class="${state.cur === c ? 'on' : ''}">${l}</button>`).join('');
  const f = m.fx;
  $('#fxNote').textContent = f && f.CNY && f[baseCur] ? t('fx', { cny: (f.CNY / f[baseCur]).toFixed(2), usd: (f.USD / f[baseCur]).toFixed(3) }) : '';
  $('#viewRegion').hidden = state.view !== 'region';
  $('#viewTrends').hidden = state.view !== 'trends';
  $('#viewCompare').hidden = state.view !== 'compare';
  $('#regionCtrl').hidden = state.view === 'compare';
  document.querySelectorAll('#views button').forEach(b => b.classList.toggle('on', b.dataset.v === state.view));
  renderSizeButton();
}

/* ---------- size picker ---------- */
function sizeOptions() {
  const keys = new Set();
  (state.cmp || []).forEach(it => Object.values(it.p).forEach(e => ['o', 'm'].forEach(k => (e[k]?.[4] || []).forEach(x => keys.add(x)))));
  state.products.forEach(p => (p.in_keys || []).forEach(x => keys.add(x)));
  const g = { top: new Set(), pant: new Set(), shoe: new Set(), other: new Set() };
  keys.forEach(k => { if (String(k).startsWith('?')) return; const [grp, v] = classify(k); g[grp].add(v); });
  state.sizes.forEach(s => { const [grp, ...v] = s.split(':'); g[grp]?.add(v.join(':')); });
  const num = v => v === '00' ? -1 : parseFloat(v);
  return {
    top: [...g.top].sort((a, b) => (TOP_ORDER.indexOf(a) + 1 || 99) - (TOP_ORDER.indexOf(b) + 1 || 99)),
    pant: [...g.pant].sort((a, b) => num(a) - num(b)),
    shoe: [...g.shoe].sort((a, b) => num(a) - num(b)),
    // hide unmappable foreign shoe labels (EU fractions, JP cm, "UK 8") from the picker
    other: [...g.other].filter(v => !(/\d\/\d|^\d{2}(\.\d)?$|^UK\s|\(US/i.test(v))).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).slice(0, 40),
  };
}
function pickText(s) {
  const [g, ...v] = s.split(':'), val = sizeLabel(v.join(':'));
  return g === 'pant' ? t('pWaist') + val : g === 'shoe' ? t('pShoe') + val : val;
}
function renderSizeButton() {
  const labels = state.sizes.map(pickText);
  document.querySelectorAll('[data-sizepick]').forEach(b => {
    b.classList.toggle('is-empty', !labels.length);
    b.querySelector('.val').textContent = labels.length ? t('sizeBtn', { s: labels.join(' · ') }) : t('sizeAll');
  });
  document.querySelectorAll('.size-note').forEach(n => { n.hidden = !labels.length; });
}
function renderSizePop() {
  const o = sizeOptions(), pop = $('#sizePop');
  const grp = (key, g, list) => list.length ? `<h4>${t(key)}</h4><div class="szchips">${list.map(v => {
    const id = g + ':' + v;
    return `<button class="szchip ${state.sizes.includes(id) ? 'on' : ''}" data-size="${esc(id)}">${esc(sizeLabel(v))}</button>`;
  }).join('')}</div>` : '';
  const otherPicked = state.sizes.some(s => s.startsWith('other:'));
  const other = state.showOther || otherPicked ? grp('sizesOther', 'other', o.other)
    : (o.other.length ? `<h4><button class="btn ghost" id="sizeMore" style="padding:2px 0">${t('sizesMore', { n: o.other.length })}</button></h4>` : '');
  pop.innerHTML = grp('sizesTop', 'top', o.top) + grp('sizesPant', 'pant', o.pant) + grp('sizesShoe', 'shoe', o.shoe) + other
    + `<div class="hint">${t('sizesHint')}</div><div class="foot"><button class="btn ghost" id="sizeClear">${t('clear')}</button><button class="btn primary" id="sizeDone">${t('done')}</button></div>`;
}
function openSizePop(btn) {  // fixed popover under (or above) the button that opened it, kept inside the viewport
  const pop = $('#sizePop');
  renderSizePop(); pop.hidden = false; state.sizeAnchor = btn;
  const r = btn.getBoundingClientRect(), h = pop.offsetHeight, w = pop.offsetWidth;
  pop.style.left = Math.max(12, Math.min(r.left, innerWidth - w - 12)) + 'px';
  pop.style.top = (r.bottom + 8 + h > innerHeight - 8 && r.top - 8 - h > 8 ? r.top - 8 - h : r.bottom + 8) + 'px';
}
const closeSizePop = () => { $('#sizePop').hidden = true; };
function setSizes(list) {
  state.sizes = list; localStorage.mySizes = JSON.stringify(list);
  state.shown = 60; state.cshown = 80;
  renderSizeButton(); renderRegionView(); renderCompareView();
}

/* ============================== products view ============================== */
function renderRegionView() {
  if (!state.ov || state.view !== 'region') return;
  renderKpis(); renderFeed(); renderList();
}
function eventText(e) {
  let d = null; try { d = JSON.parse(e.detail); } catch (_) { /* legacy plain-text detail */ }
  if (!d || typeof d !== 'object') return esc(e.detail || '');
  const v = { r: rname(e.region), m: mk(e.market), n: d.n, of: d.of, a: Math.round(e.old_price || 0), b: Math.round(e.new_price || 0) };
  return esc(t({ sale_start: 'evSaleStart', sale_end: 'evSaleEnd', new_wave: 'evWave' }[e.type] || 'evWave', v));
}
function renderBanner() {
  if (!state.ov) return;
  const ov = state.ov, b = $('#saleBanner');
  if (ov.active_sales.length) {
    b.innerHTML = `<span style="font-size:18px">🔥</span><div>${ov.active_sales.map(s => `<div><b>${t('onSale')}</b> · ${eventText(s)} <span class="count">${t('found', { ago: ago(s.ts) })}</span></div>`).join('')}</div>`;
    b.classList.add('show');
  } else b.classList.remove('show');
  const n = $('#baselineNote'), runs = ov.series.filter(s => s.market === 'mainline').length;
  n.innerHTML = t('baseline', { r: rname(state.region) });
  n.classList.toggle('show', runs <= 1 && state.view !== 'compare');
}
function renderKpis() {
  const L = state.ov.latest, w = state.ov.week, o = L.outlet, m = L.mainline || {};
  const tiles = [
    o ? { label: t('kOutlet'), value: o.total, sub: t('kOutletSub', { d: Math.round(o.max_discount || 0) }), go: 'tab:outlet' } : { label: 'Outlet', value: '–', sub: t('kNoOutlet') },
    o ? { label: t('kAvg'), value: Math.round(o.avg_discount) + '%', sub: t('kAvgSub'), go: 'tab:outlet' } : { label: t('kMainTotal'), value: m.total ?? '–', sub: '', go: 'tab:mainline' },
    { label: t('kSale'), value: m.discounted ?? '–', sub: m.total ? t('kSaleSub', { n: m.total, d: Math.round(m.avg_discount || 0) }) : '', go: 'tab:mainline_sale' },
    { label: t('kNew'), value: (w.new || 0) + (w.back || 0), sub: t('kNewSub', { a: w.new || 0, b: w.back || 0 }), go: 'log:new' },
    { label: t('kDrop'), value: (w.drop || 0) + (w.markdown || 0), sub: t('kDropSub', { a: w.drop || 0, b: w.markdown || 0 }), go: 'log:drop' },
  ];
  if (mineActive() && o) {
    const outl = state.products.filter(p => p.active && p.market === 'outlet');
    tiles.splice(1, 0, { label: t('kMine'), value: outl.filter(p => hasMine(p.in_keys)).length, sub: t('kMineSub', { n: outl.length }), hl: true, go: 'tab:outlet' });
  }
  $('#kpis').innerHTML = kpiHTML(tiles);
}
const kpiHTML = tiles => tiles.map(x => `<div class="card kpi ${x.hl ? 'hl' : ''} ${x.go ? 'click' : ''}" ${x.go ? `data-kpi="${x.go}" title="${t('kpiGo')}"` : ''}><div class="label">${x.label}</div><div class="value">${x.value}</div><div class="sub">${x.sub || ''}</div></div>`).join('');

/* ---------- activity feed ---------- */
const EVC = { new: ['＋', 'var(--series-1)'], back: ['↺', 'var(--series-1)'], drop: ['↓', 'var(--good)'], markdown: ['↓', 'var(--good)'], raise: ['↑', 'var(--critical)'],
  gone: ['×', 'var(--text-tertiary)'], sale_start: ['🔥', 'var(--critical)'], sale_end: ['■', 'var(--text-tertiary)'], new_wave: ['✦', 'var(--series-1)'] };
function feedMatch(e, f) {
  return f === 'all' || (f === 'new' && ['new', 'back', 'new_wave'].includes(e.type)) || (f === 'drop' && ['drop', 'markdown'].includes(e.type))
    || (f === 'sale' && ['sale_start', 'sale_end'].includes(e.type)) || (f === 'gone' && e.type === 'gone');
}
function renderFeed() {
  $('#feedChips').innerHTML = segHTML('f', state.feed, [['all', t('all')], ['new', t('fNew')], ['drop', t('fDrop')], ['sale', t('fSale')], ['gone', t('fGone')]]);
  $('#feedAll').classList.toggle('on', state.feedAll);
  const list = state.events.filter(e => feedMatch(e, state.feed));
  $('#feedCount').textContent = t('feedN', { n: list.length });
  if (!list.length) { $('#feed').innerHTML = `<div class="empty">${!state.events.length ? t('feedEmpty') : t('feedNone')}</div>`; return; }
  $('#feed').innerHTML = list.slice(0, 40).map(e => {
    const [icon, color] = EVC[e.type] || ['•', 'var(--text-tertiary)'];
    const cur = e.currency || R(e.region).currency;
    const head = e.pid && e.image ? `<img loading="lazy" src="${esc(e.image)}" alt="">` : `<div class="icon">${icon}</div>`;
    let s = '';
    if (['drop', 'markdown', 'raise'].includes(e.type)) s = t('evPrice', { a: money(e.old_price, cur), b: money(e.new_price, cur), r: money(e.regular_price, cur), d: pct(e.regular_price, e.new_price) });
    else if (['new', 'back'].includes(e.type)) s = `<b>${money(e.new_price, cur)}</b>` + (e.regular_price && e.new_price < e.regular_price ? ` · −${pct(e.regular_price, e.new_price)}%` : '');
    else if (e.type === 'gone') s = t('evGone', { v: money(e.old_price, cur) });
    return `<div class="evc" ${e.pid ? `data-pid="${esc(e.pid)}" data-m="${e.market}" data-r="${e.region}"` : ''}>${head}<div style="min-width:0">
      <div class="t">${e.pid ? esc(e.pname || e.detail) : eventText(e)}</div>
      ${s ? `<div class="s">${s}</div>` : ''}
      <div class="s"><span class="tag"><i class="dot" style="background:${color}"></i>${t('ev.' + e.type)}</span> <span class="tag"><i class="dot" style="background:${SERIES[e.market]}"></i>${state.feedAll ? esc(rname(e.region)) + ' ' : ''}${mk(e.market)}</span> ${ago(e.ts)}</div></div></div>`;
  }).join('');
}

/* ---------- product browser ---------- */
function tabsFor() {
  const has = R(state.region).markets.includes('outlet');
  return [has && ['outlet', 'tabOutlet'], ['mainline_sale', 'tabSale'], ['mainline', 'tabMain'], has && ['pair', 'tabPair']].filter(Boolean);
}
const pairRows = () => state.products.filter(p => p.market === 'outlet' && p.active && p.other && p.other.active);
function tabRows(tab) {
  if (tab === 'pair') return pairRows();
  return state.products.filter(p => p.active && p.market === (tab === 'outlet' ? 'outlet' : 'mainline') && (tab !== 'mainline_sale' || p.price_min < p.regular_price));
}
function renderList() {
  const T = tabsFor(); if (!T.some(x => x[0] === state.tab)) state.tab = T[0][0];
  $('#tabs').innerHTML = segHTML('t', state.tab, T.map(([k, l]) => [k, t(l), `<span class="n">${tabRows(k).length}</span>`]));
  $('#genderSeg').innerHTML = segHTML('g', state.gender, genderOpts());
  const sorts = state.tab === 'pair' ? [['disc', 'sSave'], ['price', 'sPrice'], ['price_desc', 'sPriceD']] : [['disc', 'sDisc'], ['recent', 'sRecent'], ['newest', 'sNew'], ['price', 'sPrice'], ['price_desc', 'sPriceD']];
  if (!sorts.some(s => s[0] === state.sort)) state.sort = 'disc';
  $('#sort').innerHTML = sorts.map(([k, l]) => `<option value="${k}" ${state.sort === k ? 'selected' : ''}>${t(l)}</option>`).join('');

  const q = $('#q').value.trim().toLowerCase(), mine = mineActive();
  const low = $('#onlyLow').classList.contains('on'), nw = $('#onlyNew').classList.contains('on'), md = state.minDisc;
  $('#clearFilters').hidden = !(q || state.gender || state.cat || low || nw || md);
  const base = tabRows(state.tab).filter(p => (!q || (p.name || '').toLowerCase().includes(q) || p.pid.toLowerCase() === q)
    && (!state.gender || (p.genders || '').split(',').includes(state.gender)) && (!low || atLow(p)) && (!nw || isNewItem(p))
    && (!md || pct(p.regular_price, p.price_min) >= md) && (!mine || p.in_keys == null || hasMine(p.in_keys)));
  const counts = {}; base.forEach(p => (p.categories || '').split(',').filter(Boolean).forEach(c => { counts[c] = (counts[c] || 0) + 1; }));
  if (state.cat && !counts[state.cat]) counts[state.cat] = 0;
  $('#cats').innerHTML = `<button class="pill ${!state.cat ? 'on' : ''}" data-c="">${t('allCats')}<span class="n">${base.length}</span></button>`
    + Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([c, n]) => `<button class="pill ${state.cat === c ? 'on' : ''}" data-c="${esc(c)}">${esc(catName(c))}<span class="n">${n}</span></button>`).join('');
  const list = base.filter(p => !state.cat || (p.categories || '').split(',').includes(state.cat));
  const ts = p => p.last_change ? +new Date(p.last_change.ts) : 0, save = p => p.other ? p.other.price_min - p.price_min : 0;
  list.sort({ disc: state.tab === 'pair' ? (a, b) => save(b) - save(a) : (a, b) => pct(b.regular_price, b.price_min) - pct(a.regular_price, a.price_min),
    price: (a, b) => a.price_min - b.price_min, price_desc: (a, b) => b.price_min - a.price_min,
    newest: (a, b) => (b.first_seen_at || '').localeCompare(a.first_seen_at || '') || (b.site_new - a.site_new), recent: (a, b) => ts(b) - ts(a) }[state.sort]);
  $('#prodCount').textContent = t('items', { n: list.length });
  if (!list.length) {
    $('#list').innerHTML = `<div class="empty">${t('noMatch')}${$('#clearFilters').hidden ? '' : `<br><button class="btn" data-clear>${t('clearFilters')}</button>`}</div>`;
    $('#moreBtn').hidden = true; return;
  }
  const shown = list.slice(0, state.shown);
  if (state.tab === 'pair') {
    const c = t('pairCols');
    $('#list').innerHTML = `<div class="scroll"><table class="t"><thead><tr><th class="nm">${c[0]}</th><th>${c[1]}</th><th>${c[2]}</th><th>${c[3]}</th><th>${c[4]}</th></tr></thead><tbody>${shown.map(p => {
      const sv = p.other.price_min - p.price_min;
      return `<tr class="click" data-pid="${esc(p.pid)}" data-m="outlet" data-r="${state.region}"><td class="nm"><div class="pc">${p.image ? `<img loading="lazy" src="${esc(p.image)}" alt="">` : ''}<div>${esc(p.name)}</div></div></td>
        <td>${money(p.regular_price, p.currency)}</td><td><b>${money(p.price_min, p.currency)}</b></td>
        <td>${money(p.other.price_min, p.currency)}${p.other.price_min < p.other.regular_price ? `<span class="sub">${t('alsoSale')}</span>` : ''}</td>
        <td>${sv > 0 ? `<b>${money(sv, p.currency)}</b>` : sv < 0 ? t('mainCheaper', { v: money(-sv, p.currency) }) : t('same')}</td></tr>`;
    }).join('')}</tbody></table></div>`;
  } else {
    $('#list').innerHTML = `<div class="grid">${shown.map(card).join('')}</div>`;
  }
  $('#moreBtn').hidden = list.length <= state.shown;
  $('#moreBtn').textContent = t('more', { n: list.length - state.shown });
}
function spark(vals, color) {
  if (!vals || vals.length < 2) return '';
  const mn = Math.min(...vals), mx = Math.max(...vals), W = 70, H = 22;
  const pts = vals.map((v, i) => `${(i / (vals.length - 1) * (W - 4) + 2).toFixed(1)},${(mx === mn ? H / 2 : H - 3 - (v - mn) / (mx - mn) * (H - 6)).toFixed(1)}`).join(' ');
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
}
function badges(p) {
  const b = [];
  if (isNewItem(p)) b.push(`<span class="tag"><i class="dot" style="background:var(--series-1)"></i>${t('newItem')}</span>`);
  else if (p.site_new) b.push(`<span class="tag">${t('siteNew')}</span>`);
  const lc = p.last_change;
  if (lc && ['drop', 'markdown'].includes(lc.type) && (Date.now() - new Date(lc.ts)) < 7 * DAY)
    b.push(`<span class="tag"><i class="dot" style="background:var(--good)"></i>${t('justDrop', { v: money(lc.old_price - lc.new_price, p.currency) })}</span>`);
  if (atLow(p)) b.push(`<span class="tag"><i class="dot" style="background:var(--good)"></i>${t('lowest')}</span>`);
  return b.join('');
}
function miniSizes(p) {
  if (!p.in_sizes) return '';
  if (!p.in_sizes.length) return `<div class="minisz"><span class="none">${t('soldOut')}</span></div>`;
  const low = new Set(p.low_sizes || []), max = 9;
  const items = p.in_sizes.map((l, i) => ({ l, mine: isMine(p.in_keys[i]), low: low.has(l) }));
  const shown = items.slice(0, max);
  items.slice(max).forEach(x => { if (x.mine) shown.push(x); });  // never hide a size you picked
  return `<div class="minisz">${shown.map(x => `<span class="${x.mine ? 'mine' : ''}${x.low ? ' low' : ''}" title="${x.low ? t('dLowSt') : ''}">${esc(sizeLabel(x.l))}</span>`).join('')}${items.length > shown.length ? `<span class="more">+${items.length - shown.length}</span>` : ''}</div>`;
}
function card(p) {
  const d = pct(p.regular_price, p.price_min);
  return `<div class="prod" data-pid="${esc(p.pid)}" data-m="${p.market}" data-r="${state.region}">
    <div class="img">${p.image ? `<img loading="lazy" src="${esc(p.image)}" alt="${esc(p.name)}">` : ''}${d ? `<span class="off">−${d}%</span>` : ''}<div class="badges">${badges(p)}</div></div>
    <div class="body"><div class="name">${esc(p.name)}</div><div class="cat">${esc(catsText(p.categories))}${p.genders ? ' · ' + esc(genderText(p.genders)) : ''}</div>
    <div class="price"><span class="now">${money(p.price_min, p.currency)}${p.price_max > p.price_min ? '+' : ''}</span>${d ? `<span class="was">${money(p.regular_price, p.currency)}</span>` : ''}${showOrig(p.currency) ? `<span class="orig">${fmtIn(p.price_min, p.currency)}</span>` : ''}</div>
    ${miniSizes(p)}
    <div class="foot"><span>${p.other && p.other.active ? `${mk(p.other.market)} ${money(p.other.price_min, p.currency)}` : ''}</span>
      <span style="display:flex;align-items:center;gap:6px">${spark(p.spark, SERIES[p.market])}${p.url ? `<a class="ext" href="${esc(p.url)}" target="_blank" rel="noopener" title="${esc(t('openOn', { r: rname(state.region), m: mk(p.market) }))}">↗</a>` : ''}</span></div></div></div>`;
}

/* ============================== charts ============================== */
function niceStep(raw, integer) {
  if (!(raw > 0)) return 1;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = (integer ? [1, 2, 5, 10] : [1, 2, 2.5, 5, 10]).map(m => m * mag).find(s => s >= raw);
  return integer ? Math.max(1, step) : step;
}
function ticksFor(lo, hi, integer) {
  const step = niceStep((hi - lo) / 4, integer), out = [];
  for (let v = Math.floor(lo / step) * step; v <= hi + step * 1e-3; v += step) out.push(+v.toFixed(6));
  if (out[out.length - 1] < hi) out.push(+(out[out.length - 1] + step).toFixed(6));
  return out;
}
function xLabel(x, span) {
  const d = new Date(x);
  return span <= 2 * DAY ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : span <= 400 * DAY ? `${d.getMonth() + 1}/${d.getDate()}` : `${d.getFullYear()}/${d.getMonth() + 1}`;
}
/* line chart: one y-axis, hover crosshair + tooltip. opt: {x0, x1} time window, zero (y starts at 0), step (per series) */
function lineChart(svg, series, fmt, opt = {}) {
  const W = svg.clientWidth || 560, H = 200, P = { l: 62, r: 14, t: 10, b: 24 };
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  let x0 = opt.x0 ?? null, x1 = opt.x1 ?? null;
  const prep = series.map(s => {
    let pts = [...s.points].sort((a, b) => a.x - b.x);
    if (x0 != null) {
      if (s.step) {  // carry the price in force at the window start
        const before = pts.filter(p => p.x < x0);
        pts = (before.length ? [{ x: x0, y: before[before.length - 1].y, carried: true }] : []).concat(pts.filter(p => p.x >= x0 && p.x <= x1));
      } else pts = pts.filter(p => p.x >= x0 && p.x <= x1);
    }
    return { ...s, pts };
  }).filter(s => s.pts.length);
  const all = prep.flatMap(s => s.pts);
  if (!all.length) { svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="var(--text-tertiary)" font-size="12">${t('noDataChart')}</text>`; svg.onmousemove = null; return; }
  if (x0 == null) { x0 = Math.min(...all.map(p => p.x)); x1 = Math.max(...all.map(p => p.x)); }
  if (x1 - x0 < 6e4) { x0 -= 36e5; x1 += 36e5; }
  const ys = all.map(p => p.y), yMax = Math.max(...ys), yMin = Math.min(...ys);
  const ticks = opt.zero === false ? ticksFor(yMin * 0.94, Math.max(yMax * 1.04, yMin * 0.94 + 1)) : ticksFor(0, Math.max(yMax * 1.15, 4), opt.integer);
  const lo = ticks[0], hi = ticks[ticks.length - 1], span = x1 - x0;
  const X = x => P.l + (x - x0) / span * (W - P.l - P.r);
  const Y = y => H - P.b - (y - lo) / (hi - lo) * (H - P.t - P.b);
  let h = '<g class="axis">';
  ticks.forEach(v => { h += `<line class="gridline" x1="${P.l}" x2="${W - P.r}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${P.l - 6}" y="${Y(v) + 4}" text-anchor="end">${fmt(v)}</text>`; });
  [0, .25, .5, .75, 1].forEach((f, i) => { const x = x0 + f * span; h += `<text x="${X(x)}" y="${H - 6}" text-anchor="${i === 0 ? 'start' : i === 4 ? 'end' : 'middle'}">${xLabel(x, span)}</text>`; });
  h += '</g>';
  prep.forEach(s => {
    let d = '';
    s.pts.forEach((p, i) => {
      if (!i) d += `M${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`;
      else if (s.step) d += `H${X(p.x).toFixed(1)}V${Y(p.y).toFixed(1)}`;
      else d += `L${X(p.x).toFixed(1)},${Y(p.y).toFixed(1)}`;
    });
    h += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    const marks = s.pts.filter(p => !p.carried);
    if (marks.length <= 40) marks.forEach(p => { h += `<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="4" fill="${s.color}" stroke="var(--surface-1)" stroke-width="2"/>`; });
  });
  h += `<line class="xh" y1="${P.t}" y2="${H - P.b}" stroke="var(--text-tertiary)" stroke-dasharray="3 3" visibility="hidden"/>`;
  h += `<rect x="${P.l}" y="0" width="${W - P.l - P.r}" height="${H}" fill="transparent"/>`;
  svg.innerHTML = h;
  const xs = [...new Set(all.map(p => p.x))].sort((a, b) => a - b), xh = svg.querySelector('.xh'), tip = $('#tip');
  const valueAt = (s, x) => { if (s.step) { let v = null; s.pts.forEach(p => { if (p.x <= x) v = p.y; }); return v; } const p = s.pts.find(p => p.x === x); return p ? p.y : null; };
  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect(), mx = (e.clientX - r.left) * W / r.width;
    let best = xs[0]; xs.forEach(x => { if (Math.abs(X(x) - mx) < Math.abs(X(best) - mx)) best = x; });
    xh.setAttribute('x1', X(best)); xh.setAttribute('x2', X(best)); xh.setAttribute('visibility', 'visible');
    const rows = prep.map(s => { const v = valueAt(s, best); return v != null ? `<div><i class="dot" style="background:${s.color}"></i>${s.name}　<b>${fmt(v)}</b></div>` : ''; }).join('');
    tip.innerHTML = `<div style="color:var(--text-secondary);margin-bottom:4px">${fmtTime(best)}</div>${rows}`;
    tip.style.display = 'block'; tip.style.left = Math.min(e.clientX + 14, innerWidth - 190) + 'px'; tip.style.top = (e.clientY + 14) + 'px';
  };
  svg.onmouseleave = () => { xh.setAttribute('visibility', 'hidden'); tip.style.display = 'none'; };
}
/* stacked bars over time buckets: thin bars, rounded top, 2px gap between segments, hover tooltip */
function barChart(svg, bs, series) {
  const W = svg.clientWidth || 800, H = 180, P = { l: 40, r: 10, t: 10, b: 24 };
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const tot = b => series.reduce((s, x) => s + (b.v[x.key] || 0), 0);
  const ticks = ticksFor(0, Math.max(4, Math.max(0, ...bs.map(tot)) * 1.1), true), top = ticks[ticks.length - 1];
  const ph = H - P.t - P.b, Y = v => H - P.b - v / top * ph;
  const bw = (W - P.l - P.r) / Math.max(1, bs.length), barW = Math.max(2, Math.min(24, bw * 0.62));
  let h = '<g class="axis">';
  ticks.forEach(v => { h += `<line class="gridline" x1="${P.l}" x2="${W - P.r}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${P.l - 6}" y="${Y(v) + 4}" text-anchor="end">${v}</text>`; });
  const every = Math.max(1, Math.ceil(bs.length / 8));
  bs.forEach((b, i) => { if (i % every === 0) h += `<text x="${P.l + bw * (i + .5)}" y="${H - 6}" text-anchor="middle">${b.short}</text>`; });
  h += '</g>';
  bs.forEach((b, i) => {
    const x = P.l + bw * (i + .5) - barW / 2, segs = series.filter(s => (b.v[s.key] || 0) > 0);
    let yb = H - P.b;
    segs.forEach((s, j) => {
      let hh = b.v[s.key] / top * ph;
      if (j) { yb -= 2; hh = Math.max(hh - 2, 1); }
      const yt = yb - hh, r = j === segs.length - 1 ? Math.min(4, barW / 2, hh) : 0;
      h += r ? `<path d="M${x},${yb}V${yt + r}Q${x},${yt} ${x + r},${yt}H${x + barW - r}Q${x + barW},${yt} ${x + barW},${yt + r}V${yb}Z" fill="${s.color}"/>`
        : `<rect x="${x}" y="${yt}" width="${barW}" height="${hh}" fill="${s.color}"/>`;
      yb = yt;
    });
    h += `<rect class="hit" data-i="${i}" x="${P.l + bw * i}" y="${P.t}" width="${bw}" height="${ph}" fill="transparent"/>`;
  });
  svg.innerHTML = h;
  const tip = $('#tip');
  svg.onmousemove = e => {
    const el = e.target.closest('.hit'); if (!el) { tip.style.display = 'none'; return; }
    const b = bs[+el.dataset.i];
    tip.innerHTML = `<div style="color:var(--text-secondary);margin-bottom:4px">${b.label}</div>` + series.map(s => `<div><i class="dot" style="background:${s.color}"></i>${s.name}　<b>${b.v[s.key] || 0}</b></div>`).join('');
    tip.style.display = 'block'; tip.style.left = Math.min(e.clientX + 14, innerWidth - 190) + 'px'; tip.style.top = (e.clientY + 14) + 'px';
  };
  svg.onmouseleave = () => { tip.style.display = 'none'; };
}

/* ============================== trends view ============================== */
const RANGES = [['24h', 'r24h'], ['7d', 'r7d'], ['30d', 'r30d'], ['90d', 'r90d'], ['1y', 'r1y'], ['all', 'rAll'], ['custom', 'rCustom']];
function dataStart() {
  const xs = [...(state.ov?.series || []).map(s => +new Date(s.ts)), ...(state.changes || []).map(e => +new Date(e.ts))];
  return xs.length ? Math.min(...xs) : null;
}
function rangeBounds() {
  const now = Date.now();
  if (state.range === 'custom') {
    const f = $('#rFrom').value, to = $('#rTo').value;
    const a = f ? +new Date(f + 'T00:00:00') : now - DUR['30d'], b = to ? +new Date(to + 'T23:59:59') : now;
    return [Math.min(a, b), Math.max(a, b)];
  }
  if (state.range === 'all') { const s = dataStart(); return [s != null ? Math.min(s, now - 36e5) : now - DAY, now]; }
  return [now - DUR[state.range], now];
}
function bucketStarts(from, to, unit) {
  const d = new Date(from), out = [];
  if (unit === '6h') { d.setMinutes(0, 0, 0); d.setHours(Math.floor(d.getHours() / 6) * 6); }
  else { d.setHours(0, 0, 0, 0); if (unit === 'week') d.setDate(d.getDate() - (d.getDay() + 6) % 7); }
  while (+d <= to && out.length < 500) {
    const x0 = +d;
    if (unit === '6h') d.setHours(d.getHours() + 6); else d.setDate(d.getDate() + (unit === 'week' ? 7 : 1));
    out.push({ x0, x1: +d, v: {} });
  }
  return out;
}
async function showTrends() {
  if (state.changesRegion !== state.region || !state.changes) {
    const rg = state.region, ch = await api('changes', rg);
    if (rg !== state.region) return;
    state.changes = ch; state.changesRegion = rg;
  }
  renderTrends();
}
function renderTrends() {
  if (state.view !== 'trends' || !state.ov || !state.changes) return;
  $('#rangeSeg').innerHTML = segHTML('rg', state.range, RANGES.map(([k, l]) => [k, t(l)]));
  $('#customRange').hidden = state.range !== 'custom';
  const ds = dataStart(); $('#rangeNote').textContent = ds ? t('rangeNote', { d: ymd(ds) }) : '';
  const [from, to] = rangeBounds();
  const ev = state.changes.filter(e => { const x = +new Date(e.ts); return x >= from && x <= to; });
  const cnt = (types, m) => ev.filter(e => types.includes(e.type) && (!m || e.market === m)).length;
  const drops = ev.filter(e => ['drop', 'markdown'].includes(e.type) && e.old_price);
  const pcts = drops.map(e => (e.old_price - e.new_price) / e.old_price * 100);
  $('#tKpis').innerHTML = kpiHTML([
    { label: t('tDrops'), value: drops.length, sub: t('tDropsSub', { a: cnt(['drop', 'markdown'], 'outlet'), b: cnt(['drop', 'markdown'], 'mainline') }) },
    { label: t('tAvgDrop'), value: pcts.length ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length) + '%' : '–', sub: pcts.length ? t('tAvgDropSub', { d: Math.round(Math.max(...pcts)) }) : '' },
    { label: t('tNew'), value: cnt(['new', 'back']), sub: t('tNewSub', { a: cnt(['new']), b: cnt(['back']) }) },
    { label: t('tGone'), value: cnt(['gone']) },
    { label: t('tRaise'), value: cnt(['raise']) },
    { label: t('tSales'), value: cnt(['sale_start']), sub: t('tSalesSub') },
  ]);
  const S = state.ov.series, mks = R(state.region).markets, opt = { x0: from, x1: to };
  document.querySelectorAll('.lg-outlet').forEach(el => el.hidden = !mks.includes('outlet'));
  lineChart($('#chartDisc'), mks.map(m => ({ name: mk(m), color: SERIES[m], points: S.filter(s => s.market === m).map(s => ({ x: +new Date(s.ts), y: s.avg_discount || 0 })) })), v => Math.round(v) + '%', opt);
  lineChart($('#chartCount'), mks.map(m => ({ name: mk(m), color: SERIES[m], points: S.filter(s => s.market === m).map(s => ({ x: +new Date(s.ts), y: s.discounted })) })), v => t('unit', { n: Math.round(v) }), { ...opt, integer: true });
  // activity
  $('#actType').innerHTML = segHTML('act', state.act, [['drop', t('aDrop')], ['new', t('aNew')], ['gone', t('aGone')], ['raise', t('aRaise')]]);
  const span = to - from, unit = span <= 3 * DAY ? '6h' : span <= 120 * DAY ? 'day' : 'week';
  $('#actCap').textContent = t('actCap', { b: t({ '6h': 'bRun', day: 'bDay', week: 'bWeek' }[unit]) });
  const bs = bucketStarts(from, to, unit), types = { drop: ['drop', 'markdown'], new: ['new', 'back'], gone: ['gone'], raise: ['raise'] }[state.act];
  ev.filter(e => types.includes(e.type)).forEach(e => { const x = +new Date(e.ts), b = bs.find(b => x >= b.x0 && x < b.x1); if (b) b.v[e.market] = (b.v[e.market] || 0) + 1; });
  bs.forEach(b => {
    const d = new Date(b.x0);
    b.short = unit === '6h' ? `${fmtDate(b.x0)} ${pad(d.getHours())}h` : fmtDate(b.x0);
    b.label = unit === '6h' ? `${fmtTime(b.x0)} – ${pad(new Date(b.x1).getHours())}:00` : unit === 'week' ? `${ymd(b.x0)} – ${ymd(b.x1 - 1)}` : ymd(b.x0);
  });
  barChart($('#chartAct'), bs, mks.map(m => ({ key: m, name: mk(m), color: SERIES[m] })));
  renderLog(ev);
}
function renderLog(ev) {
  $('#logType').innerHTML = segHTML('lt', state.logType, [['price', t('lPrice')], ['drop', t('lDrop')], ['raise', t('lRaise')], ['new', t('lNew')], ['gone', t('lGone')], ['all', t('lAll')]]);
  $('#lsort').innerHTML = [['time', 'lsTime'], ['pct', 'lsPct'], ['amt', 'lsAmt']].map(([k, l]) => `<option value="${k}" ${state.lsort === k ? 'selected' : ''}>${t(l)}</option>`).join('');
  const types = { price: ['drop', 'markdown', 'raise'], drop: ['drop', 'markdown'], raise: ['raise'], new: ['new', 'back'], gone: ['gone'], all: null }[state.logType];
  const q = $('#lq').value.trim().toLowerCase();
  const dp = e => e.old_price && e.new_price != null ? (e.new_price - e.old_price) / e.old_price : 0;
  const da = e => e.old_price != null && e.new_price != null ? e.new_price - e.old_price : 0;
  const rows = ev.filter(e => e.pid && (!types || types.includes(e.type)) && (!q || (e.pname || '').toLowerCase().includes(q)));
  rows.sort(state.lsort === 'pct' ? (a, b) => dp(a) - dp(b) : state.lsort === 'amt' ? (a, b) => da(a) - da(b) : (a, b) => (b.ts || '').localeCompare(a.ts || '') || b.id - a.id);
  state.logRows = rows;
  $('#logCount').textContent = t('rows', { n: rows.length });
  $('#csvBtn').disabled = !rows.length;
  if (!rows.length) { $('#logTable').innerHTML = `<tbody><tr><td class="empty" style="text-align:center">${t('logEmpty')}</td></tr></tbody>`; $('#logMore').hidden = true; return; }
  const c = t('logCols');
  $('#logTable').innerHTML = `<thead><tr>${c.map(x => `<th>${x}</th>`).join('')}</tr></thead><tbody>${rows.slice(0, state.lshown).map(e => {
    const cur = e.currency || R(e.region).currency, [, color] = EVC[e.type] || [];
    const d = dp(e), dTxt = e.old_price && e.new_price != null ? `${d > 0 ? '+' : '−'}${Math.abs(Math.round(d * 100))}%` : '–';
    return `<tr class="click" data-pid="${esc(e.pid)}" data-m="${e.market}" data-r="${e.region}">
      <td>${fmtTime(e.ts)}</td>
      <td class="item"><div class="pc">${e.image ? `<img loading="lazy" src="${esc(e.image)}" alt="">` : ''}<div>${esc(e.pname || e.pid)}</div></div></td>
      <td><span class="tag"><i class="dot" style="background:${SERIES[e.market]}"></i>${mk(e.market)}</span></td>
      <td><span class="tag"><i class="dot" style="background:${color}"></i>${t('ev.' + e.type)}</span></td>
      <td>${e.old_price != null ? money(e.old_price, cur) : '–'}</td>
      <td>${e.new_price != null ? `<b>${money(e.new_price, cur)}</b>` : '–'}</td>
      <td>${dTxt}</td>
      <td>${e.cur_active ? money(e.cur_price, cur) : t('curGone')}</td></tr>`;
  }).join('')}</tbody>`;
  $('#logMore').hidden = rows.length <= state.lshown;
  $('#logMore').textContent = t('moreRows', { n: rows.length - state.lshown });
}
function exportCSV() {
  const rows = state.logRows || [];
  const qv = v => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const head = ['time', 'region', 'market', 'type', 'pid', 'name', 'old_price', 'new_price', 'change_pct', 'currency', 'url'];
  const lines = [head.join(',')].concat(rows.map(e => [e.ts, e.region, e.market, e.type, e.pid, e.pname, e.old_price, e.new_price,
    e.old_price && e.new_price != null ? ((e.new_price - e.old_price) / e.old_price * 100).toFixed(1) : '', e.currency, e.url].map(qv).join(',')));
  const blob = new Blob(['﻿' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = `arcteryx-${state.region}-changes-${ymd(Date.now())}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/* ============================== compare view ============================== */
const exVat = () => $('#exVat').classList.contains('on');
// which channel/price a region contributes for the basis; with `mine`, skip channels known to lack my sizes
function cellPick(item, code, basis, mine) {
  const e = item.p[code]; if (!e) return null;
  const ok = ch => ch && (!mine || ch[4] == null || hasMine(ch[4]));
  const opts = basis === 'o' ? [['o', e.o, 1]] : basis === 'm' ? [['m', e.m, 1]] : basis === 'r' ? [['m', e.m, 0]] : [['o', e.o, 1], ['m', e.m, 1]];
  let best = null;
  opts.forEach(([k, ch, idx]) => { if (ok(ch) && ch[idx] != null && (!best || ch[idx] < best.local)) best = { k, ch, local: ch[idx] }; });
  return best;
}
function cellPrice(item, code, basis, to, mine) {
  const b = cellPick(item, code, basis, mine); if (!b) return null;
  const r = R(code), v = exVat() ? b.local / (1 + (r.vat || 0)) : b.local;
  return conv(v, r.currency, to);
}
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
function regionIndex(basis) {
  const out = {}, base = BASE();
  state.meta.regions.forEach(r => {
    const ratios = [];
    state.cmp.forEach(it => { const a = cellPrice(it, r.code, basis, 'USD'), b = cellPrice(it, base, basis, 'USD'); if (a && b) ratios.push(a / b); });
    out[r.code] = ratios.length >= 5 ? { idx: median(ratios) * 100, n: ratios.length } : null;
  });
  return out;
}
function renderCompareView() {
  if (!state.cmp || state.view !== 'compare') return;
  renderRegionCards(); renderMatrix();
}
function renderRegionCards() {
  $('#idxBasis').innerHTML = segHTML('ib', state.idxBasis, [['r', t('basisR')], ['o', t('basisO')], ['best', t('basisBest')]]);
  const base = BASE(), S = {}; (state.ov?.summary || []).forEach(s => { (S[s.region] = S[s.region] || {})[s.market] = s; });
  const idx = regionIndex(state.idxBasis);
  $('#idxCap').textContent = t('idxCap', { base: rname(base), vat: exVat() ? t('idxVat') : '' });
  const maxIdx = Math.max(...Object.values(idx).filter(Boolean).map(x => x.idx), 100);
  $('#regionCards').innerHTML = state.meta.regions.filter(r => r.has_data).map(r => {
    const x = idx[r.code], s = S[r.code] || {}, o = s.outlet, m = s.mainline || {};
    const diff = x ? Math.round(x.idx - 100) : null;
    const vs = r.code === base || diff == null ? '' : t('vsBase', { base: rname(base), v: diff === 0 ? t('equal') : `${Math.abs(diff)}% ${diff < 0 ? t('cheaper') : t('pricier')}` });
    return `<div class="rcard ${r.code === base ? 'base' : ''}" data-region="${r.code}">
      <div class="rn"><span>${r.flag || ''}</span>${esc(rname(r.code))}<span class="tag">${r.code === base ? t('baseTag') : r.currency}</span></div>
      <div class="idx">${x ? Math.round(x.idx) : '–'}<small>${vs}</small></div>
      <div class="bar" style="width:${x ? Math.round(x.idx / maxIdx * 100) : 0}%"></div>
      <div class="ln">${o ? t('outletLn', { n: o.total, d: Math.round(o.avg_discount) }) : t('onlyMain')}</div>
      <div class="ln">${m.total ? t('mainLn', { n: m.total, s: m.discounted }) : ''}</div></div>`;
  }).join('');
}
function renderMatrix() {
  $('#cmpBasis').innerHTML = segHTML('b', state.basis, [['best', t('basisBest')], ['o', t('basisO')], ['m', t('basisM')], ['r', t('basisR')]]);
  $('#cgenderSeg').innerHTML = segHTML('cg', state.cgender, genderOpts());
  const cats = new Set(); state.cmp.forEach(it => (it.categories || '').split(',').filter(Boolean).forEach(c => cats.add(c)));
  const cv = $('#ccat').value;
  $('#ccat').innerHTML = `<option value="">${t('allCats')}</option>` + [...cats].sort((a, b) => catName(a).localeCompare(catName(b), LANG)).map(c => `<option value="${esc(c)}">${esc(catName(c))}</option>`).join('');
  $('#ccat').value = cv;
  const base = BASE(), sv = $('#csort').value || 'spread';
  $('#csort').innerHTML = [['spread', t('sSpread')], ['vsbase', t('sVsBase', { base: rname(base) })], ['cheap', t('sCheap')], ['name', t('sName')]].map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('');
  $('#csort').value = sv;

  const basis = state.basis, to = toCur();
  const regs = state.meta.regions.filter(r => r.has_data && (basis !== 'o' || r.markets.includes('outlet')));
  const q = $('#cq').value.trim().toLowerCase(), cat = $('#ccat').value, g = state.cgender, minR = $('#minRegions').classList.contains('on') ? 4 : 2;
  const mine = mineActive();
  const rows = state.cmp.map(it => {
    const vals = {}; regs.forEach(r => { const v = cellPrice(it, r.code, basis, to, mine); if (v) vals[r.code] = v; });
    const vs = Object.values(vals);
    return { it, vals, n: vs.length, min: Math.min(...vs), max: Math.max(...vs), base: vals[base] };
  }).filter(x => x.n >= minR && (!q || (x.it.name || '').toLowerCase().includes(q)) && (!cat || (x.it.categories || '').split(',').includes(cat))
    && (!g || (x.it.genders || '').split(',').includes(g)));
  const vsb = x => x.base ? (x.base - x.min) / x.base : -1;
  rows.sort(sv === 'spread' ? (a, b) => (b.max / b.min) - (a.max / a.min) : sv === 'vsbase' ? (a, b) => vsb(b) - vsb(a) : sv === 'cheap' ? (a, b) => a.min - b.min : (a, b) => (a.it.name || '').localeCompare(b.it.name || ''));
  $('#cmpCount').textContent = t('inCur', { n: rows.length, c: to });
  $('#cmpTable').innerHTML = `<thead><tr><th class="nm"></th>${regs.map(r => `<th class="${r.code === base ? 'base' : ''}">${r.flag || ''} ${esc(rname(r.code))}</th>`).join('')}<th>${t('cheapest')}</th><th>${t('saveVsBase', { base: rname(base) })}</th></tr></thead><tbody>${rows.slice(0, state.cshown).map(x => {
    const bestCode = Object.keys(x.vals).find(k => x.vals[k] === x.min), open = x.it.p[state.region] ? state.region : bestCode;
    return `<tr class="click" data-pid="${esc(x.it.pid)}" data-r="${open}"><td class="nm"><div class="pc">${x.it.image ? `<img loading="lazy" src="${esc(x.it.image)}" alt="">` : ''}<div>${esc(x.it.name)}<span class="sub">${esc(catsText(x.it.categories))}</span></div></div></td>
      ${regs.map(r => {
        const v = x.vals[r.code], cls = r.code === base ? 'base' : '';
        if (!v) return `<td class="na ${cls}">–</td>`;
        const b = cellPick(x.it, r.code, basis, mine), o = basis === 'best' && b.k === 'o' ? ' · O' : '';
        const keys = b.ch[4], labels = b.ch[3];
        const szNote = mineActive() ? ' · ' + (keys == null ? t('szUnknown') : hasMine(keys) ? t('mine') : t('notMine')) : '';
        const d = x.base && r.code !== base ? Math.round((v / x.base - 1) * 100) : null;
        const tip = fmtIn(b.local, r.currency) + (o ? ' · Outlet' : '') + (labels ? ' · ' + t('inStock', { s: labels.map(sizeLabel).join(' ') }) : '');
        return `<td class="${cls} ${v === x.min && x.n > 1 ? 'best' : ''}" title="${esc(tip)}">${fmtIn(v, to)}<span class="sub">${fmtIn(b.local, r.currency)}${o}${d != null ? ` · ${d > 0 ? '+' : ''}${d}%` : ''}${szNote}</span></td>`;
      }).join('')}
      <td>${esc(rname(bestCode))}</td><td>${x.base && x.base > x.min ? Math.round((1 - x.min / x.base) * 100) + '%' : '–'}</td></tr>`;
  }).join('')}</tbody>`;
  $('#cmpMore').hidden = rows.length <= state.cshown;
  $('#cmpMore').textContent = t('more', { n: rows.length - state.cshown });
}

/* ============================== detail dialog ============================== */
function sizeGrid(p, region) {
  const sz = p && p.sz;
  if (!sz || !sz.s.length) return p ? `<h4>${t('dSizes', { r: rname(region) })}</h4><div class="cap">${t('dNoSizes')}</div>` : '';
  const st = {}; sz.v.forEach(([c, s, v]) => { st[c + ':' + s] = v; });
  const sym = v => v === 2 ? `<span class="st2">${t('dIn')}</span>` : v === 1 ? `<span class="st1">${t('dLowSt')}</span>` : '<span class="st0">–</span>';
  const note = (R(region).size_pool === 'eu' ? t('dSizesEU') + ' ' : '') + (p.sizes_at ? t('dUpdated', { ago: ago(p.sizes_at) }) : '');
  const mineCol = sz.s.map((_, i) => isMine(sz.k ? sz.k[i] : sz.s[i]));
  return `<h4>${t('dSizes', { r: rname(region) })}</h4><div class="cap">${note}</div>
    <div class="scroll" style="max-height:none;margin:0;padding:0"><table class="t sizegrid"><thead><tr><th style="text-align:left">${t('dColour')}</th>${sz.s.map((l, i) => `<th class="${mineCol[i] ? 'mine' : ''}">${esc(sizeLabel(l))}</th>`).join('')}</tr></thead>
    <tbody>${sz.c.map((c, ci) => `<tr><td style="text-align:left">${esc(c)}${sz.cp[ci] != null ? `<span class="sub">${money(sz.cp[ci], p.currency)}</span>` : ''}</td>${sz.s.map((_, si) => `<td class="${mineCol[si] ? 'mine' : ''}">${sym(st[ci + ':' + si] || 0)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
function renderDetailChart() {
  const c = state.dlg; if (!c || !$('#chartHist')) return;
  document.querySelectorAll('#dRangeSeg button').forEach(b => b.classList.toggle('on', b.dataset.dr === state.dRange));
  const opt = state.dRange === 'all' ? { zero: false } : { x0: Date.now() - DUR[state.dRange], x1: Date.now(), zero: false };
  lineChart($('#chartHist'), ['outlet', 'mainline'].map(m => ({ name: mk(m), color: SERIES[m], step: true,
    points: c.hist.filter(h => h.region === c.region && h.market === m).map(h => ({ x: +new Date(h.ts), y: h.price_min })) })), v => fmtIn(v, c.cur), opt);
}
async function openDetail(pid, market, region) {
  region = region || state.region;
  const hist = await api('history', pid);
  const item = (state.cmp || []).find(x => x.pid === pid);
  const p = region === state.region ? (state.products.find(x => x.pid === pid && x.market === market) || state.products.find(x => x.pid === pid)) : null;
  const name = p?.name || item?.name || pid, image = p?.image || item?.image;
  const rCur = R(region).currency;
  const evs = (state.changesRegion === region && state.changes ? state.changes : state.events).filter(e => e.pid === pid && e.region === region).slice(0, 10);
  const latest = {};
  hist.forEach(h => { (latest[h.region] = latest[h.region] || {})[h.market] = h; });
  const to = toCur(), base = BASE();
  const order = [base, ...state.meta.regions.map(r => r.code).filter(c => c !== base)];
  const regRows = order.filter(c => latest[c]).map(code => {
    const r = R(code), L = latest[code], e = item?.p?.[code] || {};
    const szTxt = (labels, keys) => labels == null ? '' : `<span class="sub">${labels.length ? t('inStock', { s: labels.map((l, i) => keys && isMine(keys[i]) ? `<b>${esc(sizeLabel(l))}</b>` : esc(sizeLabel(l))).join(' ') }) : t('soldOut')}</span>`;
    const cell = (h, ch) => h && ch ? `${fmtIn(h.price_min, r.currency)}${h.price_min < h.regular_price ? ` <span class="tag">−${pct(h.regular_price, h.price_min)}%</span>` : ''}<span class="sub">≈ ${fmtIn(conv(h.price_min, r.currency, to), to)}${ch[2] ? ` · <a href="${esc(ch[2])}" target="_blank" rel="noopener">${t('open')}</a>` : ''}</span>${szTxt(ch[3], ch[4])}` : '–';
    const reg = (L.mainline || L.outlet).regular_price;
    return `<tr><td>${r.flag || ''} ${esc(rname(code))}${code === base ? ` <span class="tag">${t('baseTag')}</span>` : ''}</td><td>${fmtIn(reg, r.currency)}</td><td>${cell(L.outlet, e.o)}</td><td>${cell(L.mainline, e.m)}</td></tr>`;
  }).join('');
  const links = item?.p?.[region] ? [['o', 'outlet'], ['m', 'mainline']].filter(([k]) => item.p[region][k]).map(([k, m]) => `<a class="btn" href="${esc(item.p[region][k][2])}" target="_blank" rel="noopener">${t('openOn', { r: rname(region), m: mk(m) })}</a>`).join('') : '';
  const c = t('dRegionCols');
  state.dlg = { hist, region, cur: rCur };
  const dlg = $('#dlg');
  const nav = state.order, oi = state.orderIdx, pos = oi >= 0 && nav.length > 1;
  dlg.innerHTML = `<div class="dnav">${pos ? `<button data-nav="-1" ${oi === 0 ? 'disabled' : ''} title="${t('prev')} (←)">‹</button><span class="pos">${t('ofN', { i: oi + 1, n: nav.length })}</span><button data-nav="1" ${oi === nav.length - 1 ? 'disabled' : ''} title="${t('next')} (→)">›</button>` : ''}<button class="x" aria-label="close">×</button></div><div class="dlg">
    <div class="hero">${image ? `<img src="${esc(image.replace('w=240', 'w=480').replace('width=240', 'width=480'))}" alt="">` : ''}<div class="links">${links}</div></div>
    <div><h2>${esc(name)}</h2>
      <div style="color:var(--text-secondary);font-size:13px">${esc(p?.short_desc || '')}</div>
      <div style="color:var(--text-tertiary);font-size:12px">${esc(catsText(p?.categories || item?.categories))} · ${esc(genderText(p?.genders || item?.genders))} · ${esc(pid)}</div>
      ${p ? `<div class="facts">
        <div><span>${t('dNow', { r: rname(region), m: mk(p.market) })}</span><b>${money(p.price_min, p.currency)}${p.price_max > p.price_min ? ' – ' + money(p.price_max, p.currency) : ''}</b></div>
        <div><span>${t('dReg')}</span><b>${money(p.regular_price, p.currency)}${pct(p.regular_price, p.price_min) ? ` · −${pct(p.regular_price, p.price_min)}%` : ''}</b></div>
        <div><span>${t('dLow')}</span><b>${money(p.lowest, p.currency)}</b></div>
      </div>` : ''}
      ${sizeGrid(p, region)}
      <div class="panel-h" style="margin:18px 0 6px"><h4 style="margin:0">${t('dTrend', { r: rname(region), c: rCur })}</h4><div class="spacer"></div>
        <div class="seg" id="dRangeSeg">${[['7d', 'r7d'], ['30d', 'r30d'], ['90d', 'r90d'], ['1y', 'r1y'], ['all', 'rAll']].map(([k, l]) => `<button data-dr="${k}">${t(l)}</button>`).join('')}</div></div>
      <div class="legend"><span><i class="dot" style="background:var(--series-1)"></i>Outlet</span><span><i class="dot" style="background:var(--series-2)"></i>${t('mainline')}</span></div>
      <svg id="chartHist" style="width:100%;height:200px;display:block;overflow:visible"></svg>
      ${evs.length ? `<div style="margin-top:8px;font-size:12px;color:var(--text-secondary)">${evs.map(e => `${fmtTime(e.ts)}　${mk(e.market)} ${t('ev.' + e.type)}${e.old_price != null && e.new_price != null ? `：${fmtIn(e.old_price, rCur)} → ${fmtIn(e.new_price, rCur)}` : ''}`).join('<br>')}</div>` : ''}
      <h4>${t('dRegions')}</h4>
      <div class="scroll" style="max-height:none;margin:0;padding:0"><table class="t"><thead><tr><th>${c[0]}</th><th>${c[1]}</th><th>${c[2]}</th><th>${c[3]}</th></tr></thead><tbody>${regRows}</tbody></table></div>
    </div></div>`;
  dlg.querySelector('.x').onclick = () => dlg.close();
  if (!dlg.open) dlg.showModal();
  dlg.scrollTop = 0;
  renderDetailChart();
}

/* ============================== wiring ============================== */
function rerenderAll() { renderChrome(); renderBanner(); renderRegionView(); renderTrends(); renderCompareView(); }
function setRegion(code) {
  state.region = localStorage.region2 = code; state.shown = 60; state.autoTab = true; state.cat = ''; state.lshown = 100;
  renderChrome(); loadRegion(); writeHash();
}
function setView(v, push = true) {
  state.view = v; renderChrome(); renderBanner();
  if (v === 'region') renderRegionView(); else if (v === 'trends') showTrends(); else renderCompareView();
  writeHash(push);
}
/* URL hash keeps view / region / tab / range: shareable links, working back button */
function readHash() { return Object.fromEntries(new URLSearchParams(location.hash.slice(1))); }
function writeHash(push = false) {
  if (!state.meta) return;
  const h = new URLSearchParams({ v: state.view, r: state.region });
  if (state.view === 'region') h.set('t', state.tab);
  if (state.view === 'trends') h.set('rg', state.range);
  const url = '#' + h.toString();
  if (url !== location.hash) history[push ? 'pushState' : 'replaceState'](null, '', url);
}
addEventListener('popstate', () => {
  const h = readHash();
  if (h.r && h.r !== state.region && R(h.r).has_data) { state.region = h.r; state.autoTab = !h.t; loadRegion(); }
  if (h.t) state.tab = h.t;
  if (h.rg) state.range = h.rg;
  if (h.v && h.v !== state.view) setView(h.v, false); else rerenderAll();
});
/* theme: light / dark / follow the system */
function renderTheme() {
  const cur = localStorage.theme || '';
  $('#themeSeg').innerHTML = [['light', '☀'], ['dark', '☾'], ['', 'A']].map(([k, icon]) => `<button data-theme-set="${k}" class="${cur === k ? 'on' : ''}" title="${t({ light: 'themeLight', dark: 'themeDark', '': 'themeAuto' }[k])}">${icon}</button>`).join('');
}
function goKpi(go) {
  const [kind, arg] = go.split(':');
  if (kind === 'tab') {
    state.tab = arg; state.cat = ''; state.shown = 60; renderList(); writeHash();
    $('#prodCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } else {  // log:new / log:drop -> Trends, last 7 days, that change type
    state.range = '7d'; state.logType = arg; state.lshown = 100;
    setView('trends');
    setTimeout(() => $('#logCard').scrollIntoView({ behavior: 'smooth', block: 'start' }), 350);
  }
}
function clearFilters() {
  $('#q').value = ''; state.gender = ''; state.cat = ''; state.minDisc = 0; $('#minDisc').value = '0';
  ['#onlyLow', '#onlyNew'].forEach(x => $(x).classList.remove('on'));
  state.shown = 60; renderList();
}
function stepDetail(d) {
  const i = state.orderIdx + d, o = state.order[i];
  if (!o) return;
  state.orderIdx = i; openDetail(o.pid, o.m, o.r);
}
document.addEventListener('click', e => {
  if (!$('#sizePop').hidden && !e.target.closest('#sizePop') && !e.target.closest('[data-sizepick]')) closeSizePop();
  if (e.target.closest('a')) return;
  let el;
  if ((el = e.target.closest('[data-lang]'))) { LANG = localStorage.lang = el.dataset.lang; applyI18n(); rerenderAll(); return; }
  if ((el = e.target.closest('[data-theme-set]'))) {
    localStorage.theme = el.dataset.themeSet; document.documentElement.dataset.theme = el.dataset.themeSet;
    renderTheme(); if (state.view === 'trends') renderTrends(); return;
  }
  if ((el = e.target.closest('[data-kpi]'))) { goKpi(el.dataset.kpi); return; }
  if ((el = e.target.closest('[data-nav]'))) { stepDetail(+el.dataset.nav); return; }
  if (e.target.closest('#clearFilters, [data-clear]')) { clearFilters(); return; }
  if ((el = e.target.closest('[data-v]'))) {
    setView(el.dataset.v);
    if (el.closest('.strip')) setTimeout(() => $('#logCard').scrollIntoView({ behavior: 'smooth', block: 'start' }), 350);
    return;
  }
  if ((el = e.target.closest('[data-cur]'))) { state.cur = localStorage.cur = el.dataset.cur; rerenderAll(); return; }
  if ((el = e.target.closest('[data-size]'))) { const id = el.dataset.size; setSizes(state.sizes.includes(id) ? state.sizes.filter(x => x !== id) : [...state.sizes, id]); renderSizePop(); return; }
  if ((el = e.target.closest('[data-sizepick]'))) { if ($('#sizePop').hidden || state.sizeAnchor !== el) openSizePop(el); else closeSizePop(); return; }
  if (e.target.closest('#sizeMore')) { state.showOther = true; renderSizePop(); return; }
  if (e.target.closest('#sizeClear')) { setSizes([]); renderSizePop(); return; }
  if (e.target.closest('#sizeDone')) { closeSizePop(); return; }
  if ((el = e.target.closest('[data-f]'))) { state.feed = el.dataset.f; renderFeed(); return; }
  if ((el = e.target.closest('[data-t]'))) { state.tab = el.dataset.t; state.shown = 60; state.cat = ''; renderList(); writeHash(); return; }
  if ((el = e.target.closest('[data-g]'))) { state.gender = el.dataset.g; state.shown = 60; renderList(); return; }
  if ((el = e.target.closest('[data-c]'))) { state.cat = el.dataset.c; state.shown = 60; renderList(); return; }
  if ((el = e.target.closest('[data-rg]'))) {
    state.range = localStorage.range = el.dataset.rg;
    if (state.range === 'custom' && !$('#rFrom').value) { $('#rFrom').value = ymd(Date.now() - DUR['30d']); $('#rTo').value = ymd(Date.now()); }
    state.lshown = 100; renderTrends(); writeHash(); return;
  }
  if ((el = e.target.closest('[data-act]'))) { state.act = el.dataset.act; renderTrends(); return; }
  if ((el = e.target.closest('[data-lt]'))) { state.logType = el.dataset.lt; state.lshown = 100; renderTrends(); return; }
  if ((el = e.target.closest('[data-dr]'))) { state.dRange = el.dataset.dr; renderDetailChart(); return; }
  if ((el = e.target.closest('[data-b]'))) { state.basis = el.dataset.b; state.cshown = 80; renderMatrix(); return; }
  if ((el = e.target.closest('[data-ib]'))) { state.idxBasis = el.dataset.ib; renderRegionCards(); return; }
  if ((el = e.target.closest('[data-cg]'))) { state.cgender = el.dataset.cg; state.cshown = 80; renderMatrix(); return; }
  if ((el = e.target.closest('.rcard[data-region]'))) { state.view = 'region'; setRegion(el.dataset.region); return; }
  if ((el = e.target.closest('.toggle'))) {
    el.classList.toggle('on');
    if (el.id === 'feedAll') { state.feedAll = el.classList.contains('on'); loadRegion(); }
    else if (['onlyLow', 'onlyNew'].includes(el.id)) { state.shown = 60; renderList(); }
    else if (el.id === 'exVat') { renderRegionCards(); renderMatrix(); }
    else { state.cshown = 80; renderMatrix(); }
    return;
  }
  if ((el = e.target.closest('[data-pid]'))) {
    // remember the list the item came from, so ‹ › and ← → can step through it
    const sibs = [...el.parentElement.querySelectorAll(':scope > [data-pid]')];
    state.order = sibs.map(x => ({ pid: x.dataset.pid, m: x.dataset.m, r: x.dataset.r }));
    state.orderIdx = sibs.indexOf(el);
    openDetail(el.dataset.pid, el.dataset.m, el.dataset.r); return;
  }
  const dlg = $('#dlg'); if (e.target === dlg) dlg.close();
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closeSizePop();
  const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName);
  if ($('#dlg').open && !typing && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { e.preventDefault(); stepDetail(e.key === 'ArrowLeft' ? -1 : 1); return; }
  if (e.key === '/' && !typing && !$('#dlg').open) {
    const box = { region: '#q', trends: '#lq', compare: '#cq' }[state.view];
    e.preventDefault(); $(box).focus(); $(box).select();
  }
});
addEventListener('scroll', closeSizePop, { passive: true });
$('#region').addEventListener('change', e => setRegion(e.target.value));
let qTimer;
$('#q').addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(() => { state.shown = 60; renderList(); }, 120); });
$('#minDisc').addEventListener('change', e => { state.minDisc = +e.target.value; state.shown = 60; renderList(); });
$('#sort').addEventListener('change', e => { state.sort = e.target.value; renderList(); });
['#cq', '#ccat', '#csort'].forEach(s => $(s).addEventListener('input', () => { state.cshown = 80; renderMatrix(); }));
['#rFrom', '#rTo'].forEach(s => $(s).addEventListener('change', () => { state.lshown = 100; renderTrends(); }));
$('#lq').addEventListener('input', () => { state.lshown = 100; renderTrends(); });
$('#lsort').addEventListener('change', e => { state.lsort = e.target.value; renderTrends(); });
$('#csvBtn').onclick = exportCSV;
$('#moreBtn').onclick = () => { state.shown += 60; renderList(); };
$('#cmpMore').onclick = () => { state.cshown += 80; renderMatrix(); };
$('#logMore').onclick = () => { state.lshown += 100; renderTrends(); };
$('#collectBtn').onclick = async () => {
  if (STATIC) { window.open(actionsURL(), '_blank', 'noopener'); return; }
  await fetch('/api/collect', { method: 'POST' });
  $('#collectBtn').disabled = true; $('#collectState').textContent = t('collecting');
  const poll = setInterval(async () => { const m = await api('meta'); if (!m.collector.running) { clearInterval(poll); load(); } }, 5000);
};
function syncCtrlHeight() {  // the product toolbar sticks right below the (sticky) global controls
  const c = $('.controls'), sticky = getComputedStyle(c).position === 'sticky';
  document.documentElement.style.setProperty('--ctrl-h', (sticky ? c.offsetHeight : 0) + 'px');
}
addEventListener('resize', () => { syncCtrlHeight(); if (state.view === 'trends') renderTrends(); if ($('#dlg').open) renderDetailChart(); });
addEventListener('scroll', () => { $('#toTop').hidden = scrollY < 900; }, { passive: true });
$('#toTop').onclick = () => scrollTo({ top: 0, behavior: 'smooth' });
// load the next page of cards automatically when the end of the grid comes into view
new IntersectionObserver(entries => {
  if (entries[0].isIntersecting && state.view === 'region' && !$('#moreBtn').hidden) { state.shown += 60; renderList(); }
}, { rootMargin: '600px' }).observe($('#sentinel'));
syncCtrlHeight();
load().then(() => { syncCtrlHeight(); writeHash(); });
