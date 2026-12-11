/* Arc'teryx price monitor dashboard. Works against the local Python API or the static files from `arcmon export`. */
/* ============================== state & helpers ============================== */
const $ = s => document.querySelector(s);
const state = { meta: null, ov: null, products: [], events: [], cmp: null, changes: null, changesRegion: null, region: null, view: 'region',
  cur: localStorage.cur || 'CAD', sizes: JSON.parse(localStorage.mySizes || '[]'), section: 'outlet', sub: 'all', tch: 'all', autoTab: true,
  gender: '', cat: '', sort: 'disc', feed: 'all', feedAll: false, shown: 60, cshown: 80,
  cgender: '', basis: 'best', idxBasis: 'r', range: localStorage.range || '30d', act: 'drop', logType: 'price', lsort: 'time', lshown: 100, dlg: null,
  dRange: 'all', minDisc: 0, order: [], orderIdx: -1, watchLocal: new Set(JSON.parse(localStorage.watch || '[]')), dlgPid: null, dlgMarket: null };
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
const fmtDay = x => { const d = new Date(x); return `${d.getMonth() + 1}/${d.getDate()}`; };
const ymd = x => { const d = new Date(x); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const ago = iso => { const m = (Date.now() - new Date(iso)) / 60000; if (m < 60) return t('ago.m', { n: Math.max(1, Math.round(m)) }); if (m < 1440) return t('ago.h', { n: Math.round(m / 60) }); return t('ago.d', { n: Math.round(m / 1440) }); };
const catName = c => LANG === 'zh' ? (CAT_ZH[c] || c) : c;
const catsText = c => (c || '').split(',').filter(Boolean).map(catName).join(LANG === 'zh' ? '、' : ', ');
const genderText = g => (g || '').split(',').filter(Boolean).map(x => ({ mens: t('gM'), womens: t('gW') }[x] || x)).join('/');
const isNewItem = p => !p.is_baseline && (Date.now() - new Date(p.first_seen_at)) < 14 * DAY;
const atLow = p => p.observations > 1 && p.price_min <= p.lowest && p.lowest < p.highest;
const getJSON = u => fetch(u).then(r => r.json());
// segmented control: items = [[value, label, extraHTML?]]
const segHTML = (attr, cur, items) => items.map(([k, label, extra = '']) => `<button data-${attr}="${k}" class="${cur === k ? 'on' : ''}">${label}${extra}</button>`).join('');
const genderOpts = () => [['', t('gAll')], ['mens', t('gM')], ['womens', t('gW')]];
const listJoin = a => a.join(LANG === 'zh' ? '，' : ', ');
// product photos sit on a light "scree" tile; multiply blends their white backdrop into it
const thumb = src => `<span class="th"><img loading="lazy" src="${esc(src)}" alt=""></span>`;
const ICO = {
  ext: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 3.5h6v6M12.5 3.5 4 12" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  x: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  prev: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  next: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  theme_auto: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor"/></svg>',
  theme_light: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.4 5.4 7 7M17 17l1.6 1.6M5.4 18.6 7 17M17 7l1.6-1.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  theme_dark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.5 14.6A8 8 0 0 1 9.4 4.5a8 8 0 1 0 10.1 10.1z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>',
  star_off: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.8l2.5 5.2 5.7.8-4.1 4 1 5.6L12 16.7l-5.1 2.7 1-5.6-4.1-4 5.7-.8z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>',
  star_on: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.8l2.5 5.2 5.7.8-4.1 4 1 5.6L12 16.7l-5.1 2.7 1-5.6-4.1-4 5.7-.8z" fill="currentColor" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>',
  share: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 14.5V4M7.8 8.2 12 4l4.2 4.2M5 13v5.2c0 1 .8 1.8 1.8 1.8h10.4c1 0 1.8-.8 1.8-1.8V13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  send: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 4 3.8 10.6l6.4 2.3 2.3 6.5z M20.5 4 10.2 12.9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>',
};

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
  if (h.s) { state.section = ['full', 'watch'].includes(h.s) ? h.s : 'outlet'; state.autoTab = false; }
  if (['all', 'sale', 'reg'].includes(h.sub)) state.sub = h.sub;
  if (h.rg && (DUR[h.rg] || ['all', 'custom'].includes(h.rg))) state.range = h.rg;
  state.changes = null;
  applyI18n();
  await Promise.all([loadRegion(), loadCompare()]);
  if (h.p && /^X\d{9}$/i.test(h.p)) {   // a shared link opens straight to that product
    state.order = []; state.orderIdx = -1;
    openDetail(h.p.toUpperCase(), h.m === 'mainline' ? 'mainline' : 'outlet', state.region);
  }
}
// one card per official sale: the messages a site showed at once (bar, menu banner…) arrive as separate events
function mergePromos(evs) {
  const out = [], by = {};
  for (const e of [...evs].sort((a, b) => a.id - b.id)) {
    if (!/^promo_/.test(e.type)) { out.push(e); continue; }
    let d = {}; try { d = JSON.parse(e.detail) || {}; } catch (_) { /* plain text */ }
    const k = `${e.run_id}|${e.region}|${e.market}|${e.type}`;
    if (by[k]) { if (d.text) by[k].texts.push(d.text); continue; }
    by[k] = { ...e, texts: d.text ? [d.text] : [], url: d.url || null, since: d.since || null };
    out.push(by[k]);
  }
  return out.sort((a, b) => b.id - a.id);
}
async function loadRegion() {
  const rg = state.region;
  let [ov, products, events] = await Promise.all([api('overview', rg), api('products', rg), api('events', state.feedAll ? 'all' : rg)]);
  const PRI = { promo_start: 0, sale_start: 0, promo_end: 1, sale_end: 1, new_wave: 2, markdown: 3, drop: 4, new: 5, back: 6, raise: 7, gone: 8 };
  events = mergePromos(events);
  events.sort((a, b) => b.run_id - a.run_id || (PRI[a.type] ?? 9) - (PRI[b.type] ?? 9) || (a.market === 'outlet' ? -1 : 1));
  Object.assign(state, { ov, products, events });
  if (state.autoTab || (state.section === 'outlet' && !products.some(p => p.market === 'outlet'))) {
    state.section = products.some(p => p.active && p.market === 'outlet') ? 'outlet' : 'full';
    state.sub = 'all'; state.autoTab = false;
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
  renderTheme();
  renderChrome();
}
function renderStatus() {
  const m = state.meta, st = $('#status');
  if (m.last_run) {
    const lr = m.last_run.started_at;
    st.innerHTML = `<span class="live"></span>${t('statusUpd', { t: fmtTime(lr), ago: ago(lr) })}`
      + (m.collector.next_run ? `<span class="sep"></span>${t(STATIC ? 'statusNextGH' : 'statusNext', { t: fmtTime(m.collector.next_run) })}` : '');
    st.title = t('statusRuns', { n: m.runs, r: m.regions.filter(r => r.has_data).length });
  } else { st.textContent = t('noData'); st.title = ''; }
}
function renderChrome() {
  const m = state.meta;
  renderStatus();
  if (STATIC) {
    $('#collectBtn').textContent = t('collectGH'); $('#collectBtn').hidden = !actionsURL(); $('#collectState').textContent = '';
  } else {
    $('#collectBtn').textContent = t('collect'); $('#collectBtn').disabled = m.collector.running;
    $('#collectState').textContent = m.collector.running ? t('collecting') : (m.collector.last_error ? t('collectErr') + m.collector.last_error : '');
  }
  const paren = x => LANG === 'zh' ? `（${x}）` : ` (${x})`;
  $('#region').innerHTML = m.regions.map(r => {
    const extra = listJoin([r.currency, r.code === BASE() ? t('baseTag') : '', r.markets.includes('outlet') ? '' : t('onlyMain')].filter(Boolean));
    return `<option value="${r.code}" ${r.code === state.region ? 'selected' : ''} ${r.has_data ? '' : 'disabled'}>${r.flag || ''} ${esc(LANG === 'en' ? r.name_en : r.name)}${paren(extra)}</option>`;
  }).join('');
  const baseCur = R(BASE()).currency || 'CAD';
  const curs = [[baseCur, SYM[baseCur].trim()], ['CNY', '¥'], ['USD', 'US$'], ['orig', t('local')]].filter((x, i, a) => a.findIndex(y => y[0] === x[0]) === i);
  $('#curSeg').innerHTML = curs.map(([c, l]) => `<button data-cur="${c}" class="${state.cur === c ? 'on' : ''}">${l}</button>`).join('');
  const f = m.fx;
  const fxDay = (m.fx_source || '').match(/(\d{4})-(\d{2})-(\d{2})/);   // "ECB 2026-12-10 (frankfurter.dev)"
  $('#fxNote').textContent = f && f.CNY && f[baseCur]
    ? t('fx', { cny: (f.CNY / f[baseCur]).toFixed(2), usd: (f.USD / f[baseCur]).toFixed(3) }) + (fxDay ? t('fxDate', { d: `${+fxDay[2]}/${+fxDay[3]}` }) : '')
    : '';
  $('#fxNote').title = m.fx_source ? t('fxSrc', { s: m.fx_source }) : '';
  $('#viewRegion').hidden = state.view !== 'region';
  $('#viewTrends').hidden = state.view !== 'trends';
  $('#viewCompare').hidden = state.view !== 'compare';
  $('#regionCtrl').hidden = state.view === 'compare';
  document.querySelectorAll('#views button, #tabbar button').forEach(b => b.classList.toggle('on', b.dataset.v === state.view));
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
    b.querySelector('.val').textContent = labels.length ? t('sizeBtn', { s: listJoin(labels) }) : t('sizeAll');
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
  const v = { r: rname(e.region), m: mk(e.market), n: d.n, of: d.of, a: Math.round(e.old_price || 0), b: Math.round(e.new_price || 0),
    x: (e.texts || [d.text]).filter(Boolean).map(x => `“${x}”`).join(' · ') };
  return esc(t({ sale_start: 'evSaleStart', sale_end: 'evSaleEnd', new_wave: 'evWave', promo_start: 'evPromoStart', promo_end: 'evPromoEnd' }[e.type] || 'evWave', v));
}
function renderBanner() {
  if (!state.ov) return;
  const hb = $('#healthBanner'), an = state.meta?.anomalies || [];   // the latest collection's health warnings
  hb.innerHTML = an.length ? `<span class="bdg">!</span><div>${an.map(a => {
    const d = JSON.parse(a.detail || '{}');
    return `<div>${esc(t('anom.' + a.kind, { r: a.region ? rname(a.region) : '', m: a.market ? mk(a.market) : '', n: d.n, med: Math.round(d.median || 0), done: d.done, todo: d.todo }))}</div>`;
  }).join('')}</div>` : '';
  hb.classList.toggle('show', an.length > 0);
  const ov = state.ov, b = $('#saleBanner');
  // the site's own sale messages first (one line per channel), then sales inferred from the prices
  const promos = ov.promos || [], byM = {};
  promos.forEach(p => (byM[p.market] = byM[p.market] || []).push(p));
  const lines = Object.entries(byM).map(([m, ps]) => {
    // a message already up at the first read has no start date: the sale began before monitoring did
    const before = ps.some(p => !p.since), since = ps.map(p => p.since).filter(Boolean).sort()[0], url = ps.find(p => p.url)?.url;
    return `<div><b>${t('promoOn', { m: mk(m) })}</b>　${ps.slice(0, 2).map(p => esc(p.text)).join(' · ')}${ps.length > 2 ? ` <span class="count">+${ps.length - 2}</span>` : ''}`
      + `　<span class="count">${before ? t('promoBefore') : t('promoSince', { d: fmtDay(since) })}</span>`
      + `${url ? `　<a href="${esc(url)}" target="_blank" rel="noopener">${t('goSite')}</a>` : ''}</div>`;
  }).concat(ov.active_sales.map(s => `<div><b>${t('onSale')}</b>　${eventText(s)}　<span class="count">${t('found', { ago: ago(s.ts) })}</span></div>`));
  b.innerHTML = lines.length ? `<span class="bdg">%</span><div>${lines.join('')}</div>` : '';
  b.classList.toggle('show', lines.length > 0);
  const n = $('#baselineNote'), runs = ov.series.filter(s => s.market === 'mainline').length;
  n.innerHTML = t('baseline', { r: rname(state.region) });
  n.classList.toggle('show', runs <= 1 && state.view !== 'compare');
}
// one line under the section tabs, like the spec line on a hang tag; the counts link to the log behind them
function renderKpis() {
  if (state.section === 'watch') return renderWatchSpec();
  const mkt = secMarket(), s = state.ov.latest[mkt] || {}, w = (state.ov.week_m || {})[mkt] || {}, outlet = state.section === 'outlet';
  const B = v => `<b>${v}</b>`;
  const link = (go, html, tip) => `<button class="sp" data-kpi="${go}" title="${esc([tip, t('kpiGo')].filter(Boolean).join('\n'))}">${html}</button>`;
  const newN = (w.new || 0) + (w.back || 0), newTip = t('kNewSub', { a: w.new || 0, b: w.back || 0 });
  const desc = outlet ? t('secOutletSub') : t(R(state.region).kind === 'arc' ? 'secFullSub' : 'secFullSubShop');
  let html = outlet
    ? t('specOutlet', { desc, avg: B(s.total ? Math.round(s.avg_discount) + '%' : '–'), max: B(s.total ? Math.round(s.max_discount || 0) + '%' : '–'),
        new: link('log:new', t('specNew', { n: B(newN) }), newTip), drop: link('log:drop', t('specDrop', { n: B(w.drop || 0) }), t('kDropOSub')) })
    : t('specFull', { desc, sale: link('sub:sale', t('specSale', { n: B(s.discounted ?? 0) })), avg: B(s.discounted ? Math.round(s.avg_discount || 0) + '%' : '–'),
        drop: link('log:drop', t('specDrop', { n: B((w.markdown || 0) + (w.drop || 0)) }), t('kMarkdownSub', { a: w.markdown || 0, b: w.drop || 0 })),
        new: link('log:new', t('specNew', { n: B(newN) }), newTip) });
  if (mineActive()) {  // only items with size data can be counted
    const sized = sectionRows(state.section, outlet ? 'all' : 'sale').filter(p => p.in_keys);
    if (sized.length) html += ` <span class="mine">${t(outlet ? 'specMineO' : 'specMineF', { n: B(sized.filter(p => hasMine(p.in_keys)).length), of: sized.length })}</span>`;
  }
  $('#kpis').innerHTML = html;
}

function renderWatchSpec() {
  const B = v => `<b>${v}</b>`, rows = sectionRows('watch'), pids = [...new Set(rows.map(p => p.pid))];
  const count = f => new Set(rows.filter(f).map(p => p.pid)).size;
  let html = t('specWatch', { n: B(pids.length), sale: B(count(p => p.price_min < p.regular_price)), low: B(count(atLow)) });
  const bot = state.meta.telegram_bot, todo = pids.filter(p => !serverWatch().has(p));
  if (bot && !todo.length) html += ' ' + t('specWatchTgAll');
  else if (bot) {   // a deep link carries up to 5 ids; more than that, copy a /watch command for the bot
    const sync = todo.length <= 5
      ? `<a class="sp" href="https://t.me/${esc(bot)}?start=w_${todo.join('_')}" target="_blank" rel="noopener">${t('tgSyncRest')}</a>`
      : `<button class="sp" data-tgsync="/watch ${todo.join(' ')}">${t('tgSyncRest')}</button>`;
    html += ' ' + t('specWatchTg', { n: B(pids.length - todo.length), sync });
  }
  $('#kpis').innerHTML = html;
}

/* ---------- followed models: a star in this browser, plus those followed in Telegram (alerts + size tracking) ---------- */
const serverWatch = () => new Set(state.meta?.watch || []);
const isWatched = pid => state.watchLocal.has(pid) || serverWatch().has(pid);
const starBtn = (pid, cls, label) => { const on = isWatched(pid);
  return `<button class="${cls}${on ? ' on' : ''}" data-star="${esc(pid)}" aria-pressed="${on}" title="${t(on ? 'unwatch' : 'watch')}">${on ? ICO.star_on : ICO.star_off}${label ? `<span>${t(on ? 'watching' : 'watch')}</span>` : ''}</button>`; };
function onStar(pid) {
  if (serverWatch().has(pid) && !state.watchLocal.has(pid)) { toast(t('watchServer')); return; }
  const on = !state.watchLocal.has(pid);
  if (on) state.watchLocal.add(pid); else state.watchLocal.delete(pid);
  localStorage.watch = JSON.stringify([...state.watchLocal]);
  toast(t(on ? 'watchAdded' : 'watchRemoved'));
  document.querySelectorAll(`[data-star="${pid}"]`).forEach(b => {
    b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); b.title = t(on ? 'unwatch' : 'watch');
    b.querySelector('svg').outerHTML = on ? ICO.star_on : ICO.star_off;
    const s = b.querySelector('span'); if (s) s.textContent = t(on ? 'watching' : 'watch');
  });
  if (state.view === 'region' && state.ov) {
    if (state.section === 'watch' && !sectionRows('watch').length) state.section = hasOutlet() ? 'outlet' : 'full';
    renderKpis(); renderFeed(); renderList(); writeHash();
  }
}
let toastTimer;
function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}
async function shareItem() {
  const d = state.dlg; if (!d || !state.dlgPid) return;
  const url = location.href.split('#')[0] + '#' + new URLSearchParams({ v: 'region', r: d.region, s: state.dlgMarket === 'mainline' ? 'full' : 'outlet', p: state.dlgPid, m: state.dlgMarket });
  if (navigator.share && matchMedia('(pointer: coarse)').matches) {   // phones: the system share sheet
    try { await navigator.share({ title: d.name, url }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  try { await navigator.clipboard.writeText(url); toast(t('linkCopied')); } catch (_) { prompt(t('copyThis'), url); }
}

/* ---------- activity feed ---------- */
const EVC = { new: ['+', 'var(--series-1)'], back: ['↺', 'var(--series-1)'], drop: ['↓', 'var(--good)'], markdown: ['↓', 'var(--good)'], raise: ['↑', 'var(--critical)'],
  gone: ['×', 'var(--text-tertiary)'], sale_start: ['%', 'var(--critical)'], sale_end: ['%', 'var(--text-tertiary)'], new_wave: ['+', 'var(--series-1)'],
  promo_start: ['%', 'var(--critical)'], promo_end: ['%', 'var(--text-tertiary)'] };
function feedMatch(e, f) {
  return f === 'all' || (f === 'new' && ['new', 'back', 'new_wave'].includes(e.type)) || (f === 'drop' && ['drop', 'markdown'].includes(e.type))
    || (f === 'sale' && ['sale_start', 'sale_end', 'promo_start', 'promo_end'].includes(e.type)) || (f === 'gone' && e.type === 'gone');
}
function renderFeed() {
  $('#feedChips').innerHTML = segHTML('f', state.feed, [['all', t('all')], ['new', t('fNew')], ['drop', t('fDrop')], ['sale', t('fSale')], ['gone', t('fGone')]]);
  $('#feedAll').classList.toggle('on', state.feedAll);
  const list = state.events.filter(e => (state.section === 'watch' ? e.pid && isWatched(e.pid) : e.market === secMarket()) && feedMatch(e, state.feed));
  $('#feedCount').textContent = t('feedN', { n: list.length });
  if (!list.length) { $('#feed').innerHTML = `<div class="empty">${!state.events.length ? t('feedEmpty') : t('feedNone')}</div>`; return; }
  $('#feed').innerHTML = list.slice(0, 40).map(e => {
    const [icon, color] = EVC[e.type] || ['•', 'var(--text-tertiary)'];
    const cur = e.currency || R(e.region).currency;
    const head = e.pid && e.image ? thumb(e.image) : `<span class="ic" style="color:${color}">${icon}</span>`;
    const off = e.regular_price && e.new_price < e.regular_price ? `　−${pct(e.regular_price, e.new_price)}%` : '';
    let s = '';
    if (['drop', 'markdown', 'raise'].includes(e.type)) s = `${money(e.old_price, cur)} → <b>${money(e.new_price, cur)}</b>${off}`;
    else if (['new', 'back'].includes(e.type)) s = `<b>${money(e.new_price, cur)}</b>${off}`;
    else if (e.type === 'gone') s = t('evGone', { v: money(e.old_price, cur) });
    else if (e.type === 'promo_start' && e.url) s = `<a href="${esc(e.url)}" target="_blank" rel="noopener">${t('goSite')}</a>`;
    return `<div class="evc" ${e.pid ? `data-pid="${esc(e.pid)}" data-m="${e.market}" data-r="${e.region}"` : ''}>${head}<div class="evt">
      <div class="t">${e.pid ? esc(e.pname || e.detail) : eventText(e)}</div>
      ${s ? `<div class="s">${s}</div>` : ''}
      <div class="m"><span><i class="dot" style="background:${color}"></i>${t('ev.' + e.type)}</span>${state.feedAll ? `<span>${esc(rname(e.region))}</span>` : ''}<span>${ago(e.ts)}</span></div></div></div>`;
  }).join('');
}

/* ---------- product browser: Outlet section vs full-price section ---------- */
const SEC_MARKET = { outlet: 'outlet', full: 'mainline', watch: null };
const secMarket = () => SEC_MARKET[state.section];
const hasOutlet = () => R(state.region).markets.includes('outlet');
function sectionRows(sec = state.section, sub = state.sub) {
  if (sec === 'watch') return state.products.filter(p => p.active && isWatched(p.pid));   // both channels
  return state.products.filter(p => p.active && p.market === SEC_MARKET[sec]
    && (sec !== 'full' || sub === 'all' || (sub === 'sale') === (p.price_min < p.regular_price)));
}
function renderSections() {
  const watchN = new Set(sectionRows('watch').map(p => p.pid)).size;
  const secs = [...(hasOutlet() ? ['outlet', 'full'] : ['full']), ...(watchN ? ['watch'] : [])];
  if (!secs.includes(state.section)) state.section = secs[0];
  $('#sections').innerHTML = secs.map(sec => {
    const n = sec === 'watch' ? watchN : sectionRows(sec, 'all').length, arc = R(state.region).kind === 'arc';
    const host = sec === 'outlet' ? 'outlet.arcteryx.com' : sec === 'full' && arc ? 'arcteryx.com' : '';
    return `<button class="sectab ${state.section === sec ? 'on' : ''}" data-sec="${sec}"${host ? ` title="${host}"` : ''}><span class="sn">${t({ outlet: 'secOutlet', full: 'secFull', watch: 'secWatch' }[sec])}</span><span class="sc">${n}</span></button>`;
  }).join('') + (!hasOutlet() ? `<span class="secnote">${t('kNoOutlet')}</span>` : '');
  placeUnderline();
}
function placeUnderline() {  // the coloured rule slides to the tab you pick
  const box = $('#sections'), on = box && box.querySelector('.sectab.on');
  if (!on) { box?.style.setProperty('--uw', '0px'); return; }
  box.style.setProperty('--ux', on.offsetLeft + 'px');
  box.style.setProperty('--uw', on.offsetWidth + 'px');
  box.style.setProperty('--uc', state.section === 'watch' ? 'var(--text-primary)' : SERIES[SEC_MARKET[state.section]]);   // watching spans both channels: ink
}
const matchQuery = (p, q) => !q || [p.name, p.pid, p.collection, p.categories, catsText(p.categories)].some(x => (x || '').toLowerCase().includes(q));
function renderList() {
  renderSections();
  const full = state.section === 'full', watch = state.section === 'watch';
  $('#prodTitle').textContent = t(full ? 'secFull' : watch ? 'secWatch' : 'secOutlet');
  $('#subSeg').hidden = !full;
  if (full) $('#subSeg').innerHTML = segHTML('sub', state.sub, [['all', t('subAll')], ['sale', t('subSale')], ['reg', t('subReg')]].map(([k, l]) => [k, l, `<span class="n">${sectionRows('full', k).length}</span>`]));
  $('#genderSeg').innerHTML = segHTML('g', state.gender, genderOpts());
  const sorts = [['disc', 'sDisc'], ...(full ? [] : [['save', 'sSaveVsFull']]), ['recent', 'sRecent'], ['newest', 'sNew'], ['price', 'sPrice'], ['price_desc', 'sPriceD']];
  if (!sorts.some(x => x[0] === state.sort)) state.sort = 'disc';
  $('#sort').innerHTML = sorts.map(([k, l]) => `<option value="${k}" ${state.sort === k ? 'selected' : ''}>${t(l)}</option>`).join('');

  const q = $('#q').value.trim().toLowerCase(), mine = mineActive(), md = state.minDisc;
  const low = $('#onlyLow').classList.contains('on'), nw = $('#onlyNew').classList.contains('on'), veil = $('#onlyVeil').classList.contains('on');
  $('#clearFilters').hidden = !(q || state.gender || state.cat || low || nw || md || veil);
  const keep = p => matchQuery(p, q) && (!state.gender || (p.genders || '').split(',').includes(state.gender)) && (!low || atLow(p)) && (!nw || isNewItem(p))
    && (!md || pct(p.regular_price, p.price_min) >= md) && (!veil || p.collection === 'veilance') && (!mine || p.in_keys == null || hasMine(p.in_keys));
  const base = sectionRows().filter(keep);
  // a search may also match items in the other section: say so instead of silently showing nothing
  const other = full ? 'outlet' : 'full', otherN = q && hasOutlet() && !watch ? sectionRows(other, 'all').filter(keep).length : 0;
  $('#otherHit').hidden = !otherN;
  if (otherN) $('#otherHit').innerHTML = t('otherHit', { sec: t(other === 'outlet' ? 'secOutlet' : 'secFull'), n: otherN }) + `<button data-sec="${other}">${t('goThere')}</button>`;
  const counts = {}; base.forEach(p => (p.categories || '').split(',').filter(Boolean).forEach(c => { counts[c] = (counts[c] || 0) + 1; }));
  if (state.cat && !counts[state.cat]) counts[state.cat] = 0;
  $('#cats').innerHTML = `<button class="pill ${!state.cat ? 'on' : ''}" data-c="">${t('allCats')}<span class="n">${base.length}</span></button>`
    + Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([c, n]) => `<button class="pill ${state.cat === c ? 'on' : ''}" data-c="${esc(c)}">${esc(catName(c))}<span class="n">${n}</span></button>`).join('');
  const list = base.filter(p => !state.cat || (p.categories || '').split(',').includes(state.cat));
  const ts = p => p.last_change ? +new Date(p.last_change.ts) : 0, save = p => p.other && p.other.active ? p.other.price_min - p.price_min : -Infinity;
  list.sort({ disc: (a, b) => pct(b.regular_price, b.price_min) - pct(a.regular_price, a.price_min), save: (a, b) => save(b) - save(a),
    price: (a, b) => a.price_min - b.price_min, price_desc: (a, b) => b.price_min - a.price_min,
    newest: (a, b) => (b.first_seen_at || '').localeCompare(a.first_seen_at || '') || (b.site_new - a.site_new), recent: (a, b) => ts(b) - ts(a) }[state.sort]);
  $('#prodCount').textContent = t('items', { n: list.length });
  if (!list.length) {
    $('#list').innerHTML = `<div class="empty">${t('noMatch')}${$('#clearFilters').hidden ? '' : `<br><button class="btn" data-clear>${t('clearFilters')}</button>`}</div>`;
    $('#moreBtn').hidden = true; return;
  }
  const reveal = !state.revealed; state.revealed = true;   // the first row of deals comes in once, on the first render only
  $('#list').innerHTML = `<div class="grid${reveal ? ' reveal' : ''}">${list.slice(0, state.shown).map((p, i) => card(p, i)).join('')}</div>`;
  $('#moreBtn').hidden = list.length <= state.shown;
  $('#moreBtn').textContent = t('more', { n: list.length - state.shown });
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
  return `<div class="minisz">${shown.map(x => `<span class="${x.mine ? 'mine' : ''}${x.low ? ' low' : ''}" title="${x.low ? t('dLowSt') : ''}">${esc(sizeLabel(x.l))}</span>`).join('')}${items.length > shown.length ? `<span class="plus">+${items.length - shown.length}</span>` : ''}</div>`;
}
function card(p, i = 99) {
  const d = pct(p.regular_price, p.price_min), meta = [catsText(p.categories), genderText(p.genders)].filter(Boolean);
  const oth = p.other && p.other.active ? `<i class="dot" style="background:${SERIES[p.other.market]}"></i>${mk(p.other.market)}<b>${money(p.other.price_min, p.currency)}</b>` : '';
  const open = esc(t('openOn', { r: rname(state.region), m: mk(p.market) }));
  return `<div class="prod" tabindex="0" data-pid="${esc(p.pid)}" data-m="${p.market}" data-r="${state.region}"${i < 12 ? ` style="--i:${i}"` : ''}>
    <div class="img">${p.image ? `<img loading="lazy" src="${esc(p.image)}" alt="">` : ''}${d ? `<span class="off">−${d}%</span>` : ''}<div class="badges">${badges(p)}</div>${starBtn(p.pid, 'star')}</div>
    <div class="body">
      <div class="name">${esc(p.name)}</div>
      <div class="price"><span class="now">${money(p.price_min, p.currency)}${p.price_max > p.price_min ? '+' : ''}</span>${d ? `<span class="was">${money(p.regular_price, p.currency)}</span>` : ''}</div>
      ${showOrig(p.currency) ? `<div class="orig">${fmtIn(p.price_min, p.currency)}</div>` : ''}
      <div class="cat">${state.section === 'watch' ? `<span class="chan"><i class="dot" style="background:${SERIES[p.market]}"></i>${mk(p.market)}</span>` : ''}${p.collection === 'veilance' ? '<span class="tag veil">Veilance</span>' : ''}${meta.map(x => `<span>${esc(x)}</span>`).join('')}</div>
      ${miniSizes(p)}
      <div class="foot"><span class="oth">${oth}</span>${p.url ? `<a class="ext" href="${esc(p.url)}" target="_blank" rel="noopener" title="${open}" aria-label="${open}">${ICO.ext}</a>` : ''}</div>
    </div></div>`;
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
    state.changes = mergePromos(ch); state.changesRegion = rg;
  }
  renderTrends();
}
function renderTrends() {
  if (state.view !== 'trends' || !state.ov || !state.changes) return;
  $('#rangeSeg').innerHTML = segHTML('rg', state.range, RANGES.map(([k, l]) => [k, t(l)]));
  $('#customRange').hidden = state.range !== 'custom';
  const ds = dataStart(); $('#rangeNote').textContent = ds ? t('rangeNote', { d: ymd(ds) }) : '';
  const [from, to] = rangeBounds();
  const ch = hasOutlet() ? state.tch : 'all';
  $('#tChSeg').hidden = !hasOutlet();
  $('#tChSeg').innerHTML = segHTML('tch', ch, [['all', t('chAll')], ['outlet', 'Outlet'], ['mainline', t('mainline')]]);
  const ev = state.changes.filter(e => { const x = +new Date(e.ts); return x >= from && x <= to && (ch === 'all' || e.market === ch); });
  const cnt = (types, m) => ev.filter(e => types.includes(e.type) && (!m || e.market === m)).length;
  const drops = ev.filter(e => ['drop', 'markdown'].includes(e.type) && e.old_price);
  const pcts = drops.map(e => (e.old_price - e.new_price) / e.old_price * 100);
  // the period's finding as one sentence, figures in bold, ahead of the charts
  const B = v => `<b>${v}</b>`;
  const rangeText = state.range === 'custom' ? `${ymd(from)} – ${ymd(to)}` : state.range === 'all' ? t('rangeAll') : t('rangeLbl', { r: t((RANGES.find(r => r[0] === state.range) || [, 'r30d'])[1]) });
  $('#tKpis').innerHTML = t('tSpec', {
    range: rangeText, drops: B(drops.length),
    split: ch === 'all' ? t('tSplit', { a: B(cnt(['drop', 'markdown'], 'outlet')), b: B(cnt(['drop', 'markdown'], 'mainline')) }) : '',
    avg: B(pcts.length ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length) + '%' : '–'), max: B(pcts.length ? Math.round(Math.max(...pcts)) + '%' : '–'),
    new: B(cnt(['new', 'back'])), a: B(cnt(['new'])), b: B(cnt(['back'])), gone: B(cnt(['gone'])), raise: B(cnt(['raise'])), sales: B(cnt(['sale_start', 'promo_start'])) });
  const S = state.ov.series, mks = R(state.region).markets.filter(m => ch === 'all' || m === ch), opt = { x0: from, x1: to };
  document.querySelectorAll('.lg-outlet').forEach(el => el.hidden = !mks.includes('outlet'));
  document.querySelectorAll('.lg-main').forEach(el => el.hidden = !mks.includes('mainline'));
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
      <td class="item"><div class="pc">${e.image ? thumb(e.image) : ''}<div>${esc(e.pname || e.pid)}</div></div></td>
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
  const maxIdx = Math.max(...Object.values(idx).filter(Boolean).map(x => x.idx), 100) * 1.04;
  const rank = code => idx[code] ? idx[code].idx : Infinity, at = v => (v / maxIdx * 100).toFixed(1) + '%';
  // ranked cheapest first; the tick on every bar marks the baseline (100)
  $('#regionCards').innerHTML = state.meta.regions.filter(r => r.has_data).sort((a, b) => rank(a.code) - rank(b.code)).map(r => {
    const x = idx[r.code], s = S[r.code] || {}, o = s.outlet, m = s.mainline || {}, isBase = r.code === base;
    const diff = x ? Math.round(x.idx - 100) : null;
    const vs = isBase ? t('baseTag') : diff == null ? '' : diff === 0 ? t('equal') : t('vsBase2', { base: rname(base), v: Math.abs(diff), w: diff < 0 ? t('cheaper') : t('pricier') });
    const ln = [o ? t('outletLn', { n: o.total, d: Math.round(o.avg_discount) }) : t('onlyMain'), m.total ? t('mainLn', { n: m.total, s: m.discounted }) : ''].filter(Boolean);
    return `<button class="rrow${isBase ? ' base' : diff != null && diff < 0 ? ' cheap' : ''}" data-region="${r.code}">
      <span class="rname">${r.flag || ''} ${esc(rname(r.code))}<span class="cur">${r.currency}</span></span>
      <span class="rbar">${x ? `<i style="width:${at(x.idx)}"></i>` : ''}<b style="left:${at(100)}"></b></span>
      <span class="rval">${x ? Math.round(x.idx) : '–'}</span>
      <span class="rvs">${vs}</span>
      <span class="rln">${esc(ln.join(LANG === 'zh' ? '；' : '; '))}</span></button>`;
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
    return `<tr class="click" data-pid="${esc(x.it.pid)}" data-r="${open}"><td class="nm"><div class="pc">${x.it.image ? thumb(x.it.image) : ''}<div>${esc(x.it.name)}<span class="sub">${esc(catsText(x.it.categories))}</span></div></div></td>
      ${regs.map(r => {
        const v = x.vals[r.code], cls = r.code === base ? 'base' : '';
        if (!v) return `<td class="na ${cls}">–</td>`;
        const b = cellPick(x.it, r.code, basis, mine), o = basis === 'best' && b.k === 'o';
        const keys = b.ch[4], labels = b.ch[3];
        const szNote = mineActive() ? (keys == null ? t('szUnknown') : hasMine(keys) ? t('mine') : t('notMine')) : '';
        const d = x.base && r.code !== base ? Math.round((v / x.base - 1) * 100) : null;
        const tip = listJoin([fmtIn(b.local, r.currency), o ? 'Outlet' : '', labels ? t('inStock', { s: labels.map(sizeLabel).join(' ') }) : ''].filter(Boolean));
        const parts = [fmtIn(b.local, r.currency), o ? 'O' : '', d != null ? `${d > 0 ? '+' : ''}${d}%` : '', szNote].filter(Boolean);
        return `<td class="${cls} ${v === x.min && x.n > 1 ? 'best' : ''}" title="${esc(tip)}">${fmtIn(v, to)}<span class="sub">${parts.map(q => `<span>${q}</span>`).join('')}</span></td>`;
      }).join('')}
      <td>${esc(rname(bestCode))}</td><td>${x.base && x.base > x.min ? Math.round((1 - x.min / x.base) * 100) + '%' : '–'}</td></tr>`;
  }).join('')}</tbody>`;
  $('#cmpMore').hidden = rows.length <= state.cshown;
  $('#cmpMore').textContent = t('more', { n: rows.length - state.cshown });
}

/* ============================== detail dialog ============================== */
function sizeChips(p, region) {
  const sz = p.sz;
  if (!sz || !sz.s.length) return `<div class="cap" style="margin:0">${t(p.market === 'mainline' && p.price_min >= p.regular_price ? 'noSizeFull' : 'dNoSizes')}</div>`;
  const st = {}; sz.v.forEach(([c, s, v]) => { st[c + ':' + s] = v; });
  const eu = R(region).size_pool === 'eu' ? `<div class="cap" style="margin:0 0 4px">${t('dSizesEU')}</div>` : '';
  return eu + sz.c.map((c, ci) => `<div class="szc"><div class="szn">${esc(c)}${sz.cp[ci] != null ? `<span>${money(sz.cp[ci], p.currency)}</span>` : ''}</div><div class="szl">${
    sz.s.map((l, si) => {
      const v = st[ci + ':' + si] || 0, label = sizeLabel(l);
      return `<span class="sz s${v}${isMine(sz.k ? sz.k[si] : l) ? ' mine' : ''}" title="${esc(label)} ${t(v === 2 ? 'dIn' : v === 1 ? 'dLowSt' : 'szOut')}">${esc(label)}</span>`;
    }).join('')}</div></div>`).join('');
}
// Telegram: follow this model there (alerts + size tracking), via a deep link the bot reads at the next collection
function tgLine(pid) {
  const bot = state.meta.telegram_bot;
  if (!bot) return '';
  if (serverWatch().has(pid)) return `<p class="tgline">${ICO.send}<span>${t('tgOn')}</span></p>`;
  return `<p class="tgline"><a class="btn sm" href="https://t.me/${esc(bot)}?start=w_${esc(pid)}" target="_blank" rel="noopener">${ICO.send}${t('tgFollow')}</a><span>${t('tgNext')}</span></p>`;
}
function channelBlock(p, region) {
  const d = pct(p.regular_price, p.price_min);
  const meta = [t('dLow') + ' ' + money(p.lowest, p.currency), showOrig(p.currency) ? fmtIn(p.price_min, p.currency) : '', p.sz && p.sizes_at ? t('dUpdated', { ago: ago(p.sizes_at) }) : ''].filter(Boolean);
  return `<div class="chblock" style="--c:${SERIES[p.market]}">
    <div class="chh"><span class="chname">${p.market === 'outlet' ? 'Outlet' : t('secFull')}</span>${p.url ? `<a class="btn sm" href="${esc(p.url)}" target="_blank" rel="noopener">${t('open')}${ICO.ext}</a>` : ''}</div>
    <div class="chprice"><b>${money(p.price_min, p.currency)}${p.price_max > p.price_min ? '+' : ''}</b>${d ? `<s>${money(p.regular_price, p.currency)}</s><span class="off">−${d}%</span>` : `<span class="full">${t('atFull')}</span>`}</div>
    <div class="chmeta">${meta.map(x => `<span>${x}</span>`).join('')}</div>
    ${sizeChips(p, region)}</div>`;
}
const sizeKey = () => `<div class="szkey"><span><span class="sz s2">M</span> ${t('dIn')}</span><span><span class="sz s1">M</span> ${t('dLowSt')}</span><span><span class="sz s0">M</span> ${t('szOut')}</span>${mineActive() ? `<span><span class="sz s2 mine">M</span> ${t('szKeyMine')}</span>` : ''}</div>`;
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
  const here = region === state.region ? state.products.filter(x => x.pid === pid).sort((a, b) => (a.market === 'outlet' ? -1 : 1)) : [];
  const p0 = here.find(x => x.market === market) || here[0];
  const name = p0?.name || item?.name || pid, image = p0?.image || item?.image;
  const rCur = R(region).currency, to = toCur(), base = BASE();
  const evs = (state.changesRegion === region && state.changes ? state.changes : state.events).filter(e => e.pid === pid && e.region === region).slice(0, 10);
  const latest = {};
  hist.forEach(h => { (latest[h.region] = latest[h.region] || {})[h.market] = h; });
  const regionOrder = [base, ...state.meta.regions.map(r => r.code).filter(c => c !== base)];
  const regRows = regionOrder.filter(c => latest[c]).map(code => {
    const r = R(code), L = latest[code], e = item?.p?.[code] || {};
    const cell = (h, ch) => {
      if (!h || !ch) return '<span class="na">–</span>';
      const labels = ch[3], keys = ch[4];
      const sz = labels == null ? '' : !labels.length ? t('soldOut') : mineActive() ? (hasMine(keys) ? '✓ ' + t('mine') : '✗ ' + t('notMine')) : t('nSizes', { n: labels.length });
      return `<div class="rp"><b>${fmtIn(h.price_min, r.currency)}</b>${h.price_min < h.regular_price ? ` <span class="tag">−${pct(h.regular_price, h.price_min)}%</span>` : ''}</div>
        <span class="sub"><span>≈ ${fmtIn(conv(h.price_min, r.currency, to), to)}</span>${ch[2] ? `<a class="extl" href="${esc(ch[2])}" target="_blank" rel="noopener" aria-label="${esc(t('open'))}">${ICO.ext}</a>` : ''}</span>
        ${sz ? `<span class="sub" title="${esc(labels.map(sizeLabel).join(' '))}">${sz}</span>` : ''}`;
    };
    const reg = (L.mainline || L.outlet).regular_price;
    return `<tr><td>${r.flag || ''} ${esc(rname(code))}${code === base ? ` <span class="tag">${t('baseTag')}</span>` : ''}</td><td>${fmtIn(reg, r.currency)}</td><td>${cell(L.outlet, e.o)}</td><td>${cell(L.mainline, e.m)}</td></tr>`;
  }).join('');
  const links = !here.length && item?.p?.[region] ? [['o', 'outlet'], ['m', 'mainline']].filter(([k]) => item.p[region][k]).map(([k, m]) => `<a class="btn" href="${esc(item.p[region][k][2])}" target="_blank" rel="noopener">${t('openOn', { r: rname(region), m: mk(m) })}${ICO.ext}</a>`).join('') : '';
  const c = t('dRegionCols');
  state.dlg = { hist, region, cur: rCur, name };
  state.dlgPid = pid; state.dlgMarket = (p0 || {}).market || market;
  const dlg = $('#dlg');
  const nav = state.order, oi = state.orderIdx, pos = oi >= 0 && nav.length > 1;
  const coll = (p0?.collection || '') === 'veilance', meta = [catsText(p0?.categories || item?.categories), genderText(p0?.genders || item?.genders)].filter(Boolean);
  const big = image ? image.replace('w=240', 'w=640').replace('width=240', 'width=640') : '';
  dlg.innerHTML = `<div class="dhead">${pos ? `<div class="dnav"><button data-nav="-1" ${oi === 0 ? 'disabled' : ''} title="${t('prev')} (←)" aria-label="${t('prev')}">${ICO.prev}</button><span class="pos">${t('ofN', { i: oi + 1, n: nav.length })}</span><button data-nav="1" ${oi === nav.length - 1 ? 'disabled' : ''} title="${t('next')} (→)" aria-label="${t('next')}">${ICO.next}</button></div>` : '<span></span>'}
      <div class="dact">${starBtn(pid, 'dbtn', true)}<button class="dbtn" data-share title="${t('share')}">${ICO.share}<span>${t('share')}</span></button>
      <button class="x" aria-label="${t('close')}" title="${t('close')} (Esc)">${ICO.x}</button></div></div>
    <div class="dlg" tabindex="-1" autofocus>
      <div class="hero"><div class="himg">${big ? `<img src="${esc(big)}" alt="">` : ''}</div>${links ? `<div class="links">${links}</div>` : ''}</div>
      <div class="dmain">
        <h2 class="dname">${esc(name)}</h2>
        ${p0?.short_desc ? `<p class="ddesc">${esc(p0.short_desc)}</p>` : ''}
        <div class="dmeta">${coll ? '<span class="tag veil">Veilance</span>' : ''}${meta.map(x => `<span>${esc(x)}</span>`).join('')}<span class="pid">${esc(pid)}</span></div>
        ${tgLine(pid)}
        ${here.length ? `<div class="chgrid">${here.map(p => channelBlock(p, region)).join('')}</div>${here.some(p => p.sz) ? sizeKey() : ''}` : ''}
        <div class="dsec"><div class="panel-h"><h3>${t('dTrend', { r: rname(region), c: rCur })}</h3><span class="spacer"></span>
          <div class="seg" id="dRangeSeg">${[['7d', 'r7d'], ['30d', 'r30d'], ['90d', 'r90d'], ['1y', 'r1y'], ['all', 'rAll']].map(([k, l]) => `<button data-dr="${k}">${t(l)}</button>`).join('')}</div></div>
          <div class="legend"><span><i class="dot" style="background:var(--series-1)"></i>Outlet</span><span><i class="dot" style="background:var(--series-2)"></i>${t('mainline')}</span></div>
          <svg id="chartHist"></svg>
          ${evs.length ? `<div class="evlist">${evs.map(e => `<div>${fmtTime(e.ts)}　${mk(e.market)} ${t('ev.' + e.type)}${e.old_price != null && e.new_price != null ? `　${fmtIn(e.old_price, rCur)} → <b>${fmtIn(e.new_price, rCur)}</b>` : ''}</div>`).join('')}</div>` : ''}</div>
        <div class="dsec"><h3>${t('dRegions')}</h3>
          <div class="scroll" style="max-height:none"><table class="t rtable"><thead><tr><th>${c[0]}</th><th>${c[1]}</th><th>${c[2]}</th><th>${c[3]}</th></tr></thead><tbody>${regRows}</tbody></table></div></div>
      </div></div>`;
  dlg.querySelector('.x').onclick = () => dlg.close();
  if (!dlg.open) dlg.showModal(); else dlg.querySelector('.dlg').focus();   // stepping re-renders: keep focus inside
  writeHash();
  dlg.scrollTop = 0;
  renderDetailChart();
}

/* ============================== wiring ============================== */
function rerenderAll() { renderChrome(); renderBanner(); renderRegionView(); renderTrends(); renderCompareView(); }
function setRegion(code) {
  state.region = localStorage.region2 = code; state.shown = 60; state.cat = ''; state.lshown = 100;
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
  if (state.view === 'region') { h.set('s', state.section); if (state.section === 'full') h.set('sub', state.sub); }
  if (state.dlgPid && $('#dlg').open) { h.set('p', state.dlgPid); h.set('m', state.dlgMarket); }   // shareable product link
  if (state.view === 'trends') h.set('rg', state.range);
  const url = '#' + h.toString();
  if (url !== location.hash) history[push ? 'pushState' : 'replaceState'](null, '', url);
}
addEventListener('popstate', () => {
  const h = readHash();
  if (h.r && h.r !== state.region && R(h.r).has_data) { state.region = h.r; state.autoTab = !h.s; loadRegion(); }
  if (h.s) state.section = h.s; if (h.sub) state.sub = h.sub;
  if (h.rg) state.range = h.rg;
  if (!h.p && $('#dlg').open) $('#dlg').close();
  if (h.v && h.v !== state.view) setView(h.v, false); else rerenderAll();
});
/* theme: follow the system, light or dark; one button steps through them */
const THEMES = ['', 'light', 'dark'], THEME_NAME = { '': 'themeAuto', light: 'themeLight', dark: 'themeDark' };
function renderTheme() {
  const cur = localStorage.theme || '', next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length], b = $('#themeBtn');
  b.innerHTML = ICO['theme_' + (cur || 'auto')] || ICO.theme_auto;
  b.dataset.themeSet = next;
  b.title = t('themeNow', { a: t(THEME_NAME[cur] || 'themeAuto'), b: t(THEME_NAME[next]) });
  b.setAttribute('aria-label', b.title);
  const l = $('#langBtn'), other = LANG === 'zh' ? 'en' : 'zh';
  l.dataset.lang = other; l.textContent = other === 'en' ? 'EN' : '中文'; l.title = other === 'en' ? 'English' : '切换到中文';
}
function goKpi(go) {
  const [kind, arg] = go.split(':');
  if (kind === 'sort' || kind === 'sub') {
    if (kind === 'sort') state.sort = arg; else { state.section = 'full'; state.sub = arg; state.cat = ''; }
    state.shown = 60; renderRegionView(); writeHash();
    $('#prodCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  // log:new / log:drop -> Trends, last 7 days, this section's channel, that change type
  state.range = '7d'; state.logType = arg; state.lshown = 100; state.tch = secMarket() || 'all';
  setView('trends');
  setTimeout(() => $('#logCard').scrollIntoView({ behavior: 'smooth', block: 'start' }), 350);
}
function setSection(sec) {
  state.section = sec; state.sub = 'all'; state.cat = ''; state.shown = 60;
  renderRegionView(); writeHash();
}
function clearFilters() {
  $('#q').value = ''; state.gender = ''; state.cat = ''; state.minDisc = 0; $('#minDisc').value = '0';
  ['#onlyLow', '#onlyNew', '#onlyVeil'].forEach(x => $(x).classList.remove('on'));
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
  if ((el = e.target.closest('[data-star]'))) { onStar(el.dataset.star); return; }
  if (e.target.closest('[data-share]')) { shareItem(); return; }
  if ((el = e.target.closest('[data-tgsync]'))) {
    navigator.clipboard?.writeText(el.dataset.tgsync).catch(() => {}); toast(t('tgCopied'));
    window.open('https://t.me/' + state.meta.telegram_bot, '_blank', 'noopener'); return;
  }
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
  if ((el = e.target.closest('[data-sec]'))) { setSection(el.dataset.sec); return; }
  if ((el = e.target.closest('[data-sub]'))) { state.sub = el.dataset.sub; state.cat = ''; state.shown = 60; renderList(); writeHash(); return; }
  if ((el = e.target.closest('[data-tch]'))) { state.tch = el.dataset.tch; state.lshown = 100; renderTrends(); return; }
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
  if ((el = e.target.closest('.rrow[data-region]'))) { state.view = 'region'; setRegion(el.dataset.region); return; }
  if ((el = e.target.closest('.toggle'))) {
    el.classList.toggle('on');
    if (el.id === 'feedAll') { state.feedAll = el.classList.contains('on'); loadRegion(); }
    else if (['onlyLow', 'onlyNew', 'onlyVeil'].includes(el.id)) { state.shown = 60; renderList(); }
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
  if ((e.key === 'Enter' || e.key === ' ') && !typing && document.activeElement?.matches?.('.prod[data-pid]')) { e.preventDefault(); document.activeElement.click(); return; }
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
  const poll = setInterval(async () => { const m = await api('meta'); if (!m.collector.running) { clearInterval(poll); checkUpdates(true); } }, 5000);
};

/* ---------- auto refresh: an open page picks up each new collection (and a new site build) by itself ---------- */
const POLL_MS = 5 * 60 * 1000;
const myBuild = (document.querySelector('script[src*="app.js"]')?.getAttribute('src') || '').split('?v=')[1] || '';
let lastPoll = Date.now(), polling = false;
async function checkUpdates(force) {
  if (polling || !state.meta || (document.hidden && !force) || (!force && Date.now() - lastPoll < 60 * 1000)) return;
  polling = true; lastPoll = Date.now();
  try {
    const m = await apiRaw('meta');
    if (m?.last_run && m.last_run.id !== state.meta.last_run?.id) await refreshData(m);
    else if (m?.collector && (force || JSON.stringify(m.collector) !== JSON.stringify(state.meta.collector))) { state.meta.collector = m.collector; renderChrome(); }
    if (STATIC && myBuild) await checkBuild();
  } catch (_) { /* offline or mid-publish: try again next time */ }
  finally { polling = false; }
}
// swap in the new data where you are: same view, filters, scroll position and open product
async function refreshData(m) {
  const y = scrollY;
  state.meta = m; state.changes = null;
  renderChrome();
  await Promise.all([loadRegion(), loadCompare()]);
  scrollTo(0, y);
  toast(t('dataNew', { t: fmtTime(m.last_run.started_at) }));
}
async function checkBuild() {
  if (!$('#updbar').hidden) return;
  const html = await fetch('./?build=' + Date.now(), { cache: 'no-store' }).then(r => r.ok ? r.text() : '');
  const b = (html.match(/app\.js\?v=([0-9a-zA-Z]+)/) || [])[1];
  if (b && b !== myBuild) $('#updbar').hidden = false;
}
$('#updBtn').onclick = () => location.reload();
setInterval(() => checkUpdates(), POLL_MS);
setInterval(() => { if (!document.hidden && state.meta) renderStatus(); }, 60 * 1000);   // keep "N minutes ago" honest
document.addEventListener('visibilitychange', () => { if (!document.hidden) { if (state.meta) renderStatus(); checkUpdates(); } });
addEventListener('online', () => checkUpdates(true));
function syncCtrlHeight() {  // the product toolbar sticks right below the (sticky) header
  const c = $('.top'), sticky = getComputedStyle(c).position === 'sticky';
  document.documentElement.style.setProperty('--ctrl-h', (sticky ? c.offsetHeight : 0) + 'px');
}
addEventListener('resize', () => { syncCtrlHeight(); placeUnderline(); if (state.view === 'trends') renderTrends(); if ($('#dlg').open) renderDetailChart(); });
addEventListener('scroll', () => { $('#toTop').hidden = scrollY < 900; }, { passive: true });
$('#toTop').onclick = () => scrollTo({ top: 0, behavior: 'smooth' });
// load the next page of cards automatically when the end of the grid comes into view
new IntersectionObserver(entries => {
  if (entries[0].isIntersecting && state.view === 'region' && !$('#moreBtn').hidden) { state.shown += 60; renderList(); }
}, { rootMargin: '600px' }).observe($('#sentinel'));
syncCtrlHeight();
$('#dlg').addEventListener('close', () => { state.dlgPid = null; writeHash(); });
load().then(() => { syncCtrlHeight(); writeHash(); });
// web fonts change the tab widths once they arrive (they load after first paint), so measure again then
document.fonts?.ready.then(() => placeUnderline());
document.fonts?.addEventListener?.('loadingdone', () => placeUnderline());
