/* Signal Desk client.
   Draws whatever the API actually returned. A panel whose endpoint the plan
   refuses says so plainly rather than rendering an empty box, because an empty
   box reads as broken and a refusal is not. */
'use strict';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const el = (t, c, txt) => { const n = document.createElement(t); if (c) n.className = c; if (txt != null) n.textContent = txt; return n; };
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;

const usd = (n) => {
  if (n == null || !isFinite(n)) return 'n/a';
  const a = Math.abs(n);
  if (a >= 1e12) return '$' + (n / 1e12).toFixed(2) + 'T';
  if (a >= 1e9)  return '$' + (n / 1e9).toFixed(2) + 'B';
  if (a >= 1e6)  return '$' + (n / 1e6).toFixed(2) + 'M';
  if (a >= 1e3)  return '$' + (n / 1e3).toFixed(1) + 'K';
  if (a >= 1)    return '$' + n.toFixed(2);
  return '$' + Number(n).toPrecision(3);
};
// A sign on a number is meaningful, so it is kept.
const pct = (n) => (n == null || !isFinite(n)) ? 'n/a' : (n > 0 ? '+' : '') + Number(n).toFixed(2) + '%';
const cls = (n) => n > 0 ? 'up' : n < 0 ? 'dn' : '';
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('sd:' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('sd:' + k, JSON.stringify(v)); } catch {} },
};

let SIGNAL = null;
let LISTINGS = [];
let CHAINS = [];

/* ===================== source chip (CMC call behind a figure) ===================== */

function asProvList(items) {
  const raw = Array.isArray(items) ? items : (items && typeof items === 'object' ? [items] : []);
  return raw.filter((p) => p && typeof p === 'object' && p.endpoint);
}

function endpointPath(endpoint) {
  return String(endpoint || '').split('?')[0].replace(/\/+$/, '');
}

function provEnding(items, suffix) {
  const list = asProvList(items);
  if (!suffix) return list;
  return list.filter((p) => endpointPath(p.endpoint).endsWith(suffix));
}

function shortEndpoint(endpoint) {
  let path = endpointPath(endpoint).replace(/^\/+/, '').replace(/^v\d+\//, '');
  if (path === 'real-world-assets/issuers') return 'rwa/issuer';
  path = path.replace(/^real-world-assets\//, 'rwa/');
  path = path.replace(/^cryptocurrency\//, '');
  path = path.replace(/\/latest$/, '').replace(/\/list$/, '');
  return path || 'source';
}

function formatFetched(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return 'unknown';
  let zone = '';
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { zone = ''; }
  let shown = '';
  try {
    shown = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' }).format(d);
  } catch {
    shown = d.toLocaleString();
  }
  if (zone && shown.indexOf(zone) === -1) return shown + ' (' + zone + ')';
  return shown;
}

function readLabel(item) {
  if (!item || !item.cached) return 'live';
  const ms = Number(item.ageMs);
  if (!Number.isFinite(ms) || ms < 0) return 'cached';
  if (ms < 1000) return 'cached, under 1s old';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return 'cached, ' + sec + 's old';
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem ? 'cached, ' + min + 'm ' + rem + 's old' : 'cached, ' + min + 'm old';
}

function statusLabel(item) {
  const code = item && item.status != null && item.status !== '' ? String(item.status) : 'n/a';
  if (item && item.verdict && item.verdict !== 'ok') return code + ', ' + item.verdict;
  return code;
}

// Indents compact JSON text by walking it, so an excerpt that was cut at the
// size cap (and so is not valid JSON) still prints one field per line. String
// contents are copied through untouched.
function indentJsonText(text) {
  const out = [];
  let depth = 0;
  let inStr = false;
  let esc = false;
  const nl = () => { out.push('\n' + '  '.repeat(Math.max(depth, 0))); };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      out.push(c);
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out.push(c); continue; }
    if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']';
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      out.push(c);
      if (text[j] === close) { out.push(close); i = j; continue; }
      depth++; nl();
      continue;
    }
    if (c === '}' || c === ']') { depth--; nl(); out.push(c); continue; }
    if (c === ',') { out.push(c); nl(); continue; }
    if (c === ':') { out.push(': '); continue; }
    if (/\s/.test(c)) continue;
    out.push(c);
  }
  return out.join('');
}

function prettyExcerpt(text) {
  const raw = String(text == null ? '' : text);
  try { return JSON.stringify(JSON.parse(raw), null, 2); } catch { /* cut at the cap, indent by hand */ }
  if (!/^\s*[\[{]/.test(raw)) return raw;
  return indentJsonText(raw);
}

let srcOpener = null;
let srcSeq = 0;

function setSourceInert(on) {
  for (const node of document.body.children) {
    if (!node || node.id === 'src-dialog' || node.id === 'src-backdrop') continue;
    if (on) node.setAttribute('inert', '');
    else node.removeAttribute('inert');
  }
}

function sourceFocusable(root) {
  return [...root.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])')]
    .filter((n) => !n.closest('[hidden]'));
}

function closeSourceDialog() {
  const dialog = $('#src-dialog');
  const back = $('#src-backdrop');
  if (!dialog || dialog.hidden) return;
  srcSeq += 1;
  dialog.hidden = true;
  if (back) back.hidden = true;
  setSourceInert(false);
  const backTo = srcOpener;
  srcOpener = null;
  const modalOpen = $('#modal') && !$('#modal').hidden;
  const sheetOpen = $('#more-sheet') && !$('#more-sheet').hidden;
  document.body.style.overflow = (modalOpen || sheetOpen) ? 'hidden' : '';
  if (backTo && document.contains(backTo) && typeof backTo.focus === 'function') backTo.focus();
}

function sourceField(dl, label, value) {
  dl.append(el('dt', null, label));
  dl.append(el('dd', null, value == null || value === '' ? 'n/a' : String(value)));
}

async function openSourceDialog(item, opener) {
  const dialog = $('#src-dialog');
  const back = $('#src-backdrop');
  const body = $('#src-dialog-body');
  if (!dialog || !body || !item || !item.endpoint) return;
  const seq = ++srcSeq;
  srcOpener = opener || (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  const title = $('#src-dialog-title');
  if (title) title.textContent = shortEndpoint(item.endpoint);
  body.textContent = '';

  const dl = el('dl', 'srcmeta');
  sourceField(dl, 'Endpoint', item.endpoint);
  sourceField(dl, 'Method', item.method ? String(item.method).toUpperCase() : 'n/a');
  sourceField(dl, 'Params', item.params ? String(item.params) : 'none');
  sourceField(dl, 'Fetched', formatFetched(item.fetchedAt));
  sourceField(dl, 'Status', statusLabel(item));
  sourceField(dl, 'Credits', item.credits == null || item.credits === '' ? 'n/a' : String(item.credits));
  sourceField(dl, 'Fetch', readLabel(item));
  body.append(dl);

  body.append(el('h3', 'srcsub', 'Trimmed response'));
  const pre = el('pre', 'srcexcerpt', 'Loading the trimmed response.');
  pre.setAttribute('role', 'status');
  pre.setAttribute('aria-live', 'polite');
  pre.setAttribute('aria-busy', 'true');
  body.append(pre);

  const link = el('a', 'mlink', 'All recorded calls');
  link.href = 'api/evidence';
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  body.append(link);

  dialog.hidden = false;
  if (back) back.hidden = false;
  document.body.style.overflow = 'hidden';
  setSourceInert(true);
  const closer = $('#src-dialog-x');
  if (closer) closer.focus();
  else dialog.focus();

  let excerpt = '';
  let failed = false;
  try {
    const res = await fetch('api/evidence/one?endpoint=' + encodeURIComponent(item.endpoint));
    if (!res.ok) failed = true;
    else {
      const payload = await res.json();
      if (payload && payload.ok && payload.data && payload.data.excerpt) excerpt = String(payload.data.excerpt);
    }
  } catch {
    failed = true;
  }
  if (seq !== srcSeq || dialog.hidden) return;
  pre.setAttribute('aria-busy', 'false');
  if (failed) pre.textContent = 'The trimmed response could not be loaded.';
  else if (!excerpt) pre.textContent = 'No trimmed response is stored for this call.';
  else pre.textContent = prettyExcerpt(excerpt);
}

// One chip per recorded call. Later views can pass a response provenance array.
function sourceChip(provenanceItems) {
  const wrap = el('span', 'srcchips');
  for (const item of asProvList(provenanceItems)) {
    const name = shortEndpoint(item.endpoint);
    const b = el('button', 'srcchip', name);
    b.type = 'button';
    b.setAttribute('aria-haspopup', 'dialog');
    b.setAttribute('aria-controls', 'src-dialog');
    b.setAttribute('aria-label', 'Show the CoinMarketCap call behind this figure, ' + name);
    b.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
    });
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      openSourceDialog(item, b);
    });
    wrap.append(b);
  }
  return wrap;
}
window.sourceChip = sourceChip;

function attachSource(node, items) {
  if (!node) return;
  const chip = sourceChip(items);
  if (!chip.childElementCount) return;
  node.append(chip);
}

function clearSources(node) {
  if (!node) return;
  node.querySelectorAll('.srcchips').forEach((n) => n.remove());
}

function clearHeaderSources(table) {
  if (!table || !table.tHead) return;
  clearSources(table.tHead);
}

function attachHeaderSource(table, items) {
  if (!table || !table.tHead || !table.tHead.rows[0]) return;
  const row = table.tHead.rows[0];
  const nums = [...row.cells].filter((c) => c.classList.contains('num'));
  const targets = nums.length ? nums : [...row.cells].slice(0, 1);
  const list = asProvList(items);
  for (const th of targets) {
    th.querySelectorAll('.srcchips').forEach((n) => n.remove());
    if (list.length) th.append(sourceChip(list));
  }
}

function detailStat(label, value, prov) {
  const cell = el('div', 'mcell');
  const lab = el('div', 'mcell-lab');
  lab.append(el('span', 'mk', label));
  attachSource(lab, prov);
  cell.append(lab);
  cell.append(el('span', 'mv', value));
  return cell;
}

function ensureSourceDialog() {
  let back = $('#src-backdrop');
  if (!back) {
    back = el('div', 'src-backdrop');
    back.id = 'src-backdrop';
    back.hidden = true;
    document.body.append(back);
  }
  let dialog = $('#src-dialog');
  if (!dialog) {
    dialog = el('div', 'src-dialog');
    dialog.id = 'src-dialog';
    dialog.hidden = true;
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'src-dialog-title');
    document.body.append(dialog);
  }
  if (!dialog.getAttribute('role')) dialog.setAttribute('role', 'dialog');
  if (!dialog.getAttribute('aria-modal')) dialog.setAttribute('aria-modal', 'true');
  if (!dialog.getAttribute('aria-labelledby')) dialog.setAttribute('aria-labelledby', 'src-dialog-title');
  if (!$('#src-dialog-x')) {
    const closer = el('button', 'src-x', '\u00d7');
    closer.type = 'button';
    closer.id = 'src-dialog-x';
    closer.setAttribute('aria-label', 'Close');
    dialog.prepend(closer);
  }
  if (!$('#src-dialog-title')) {
    const title = el('h2', null, 'Source');
    title.id = 'src-dialog-title';
    dialog.append(title);
  }
  if (!$('#src-dialog-body')) {
    const body = el('div', 'src-body');
    body.id = 'src-dialog-body';
    dialog.append(body);
  }
}

function initSourceDialog() {
  ensureSourceDialog();
  const dialog = $('#src-dialog');
  const back = $('#src-backdrop');
  const closer = $('#src-dialog-x');
  if (!dialog || !closer) return;
  dialog.tabIndex = -1;
  closer.addEventListener('click', closeSourceDialog);
  if (back) back.addEventListener('click', closeSourceDialog);
  document.addEventListener('keydown', (e) => {
    if (dialog.hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSourceDialog();
      return;
    }
    if (e.key !== 'Tab') return;
    const nodes = sourceFocusable(dialog);
    if (!nodes.length) {
      e.preventDefault();
      dialog.focus();
      return;
    }
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === dialog || !dialog.contains(active))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (active === last || !dialog.contains(active))) {
      e.preventDefault();
      first.focus();
    }
  }, true);
}

/* ======================= modal, toast, tape ========================= */

let modalLast = null;   // element to restore focus to on close

function openModal(title, sub, build) {
  const m = $('#modal'), bd = $('#modal-backdrop');
  modalLast = document.activeElement;
  $('#modal-title').textContent = title;
  $('#modal-sub').textContent = sub || '';
  const body = $('#modal-body'); body.textContent = '';
  build(body);
  m.hidden = false; bd.hidden = false;
  document.body.style.overflow = 'hidden';
  $('#modal-x').focus();
}

function closeModal() {
  const m = $('#modal'), bd = $('#modal-backdrop');
  if (m.hidden) return;
  m.hidden = true; bd.hidden = true;
  document.body.style.overflow = '';
  if (modalLast && modalLast.focus) modalLast.focus();
}

function toast(msg) {
  const wrap = $('#toasts'); if (!wrap) return;
  const t = el('div', 'toast', msg);
  wrap.append(t);
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 260); }, 2600);
}

// Detail for one asset, priced live at the moment it is opened.
async function openAsset(symbol) {
  openModal(symbol, 'loading live quote', (body) => {
    for (let i = 0; i < 4; i++) body.append(el('div', 'shimmer'), el('div', null, ' '));
  });
  try {
    const r = await fetch('api/quote?symbol=' + encodeURIComponent(symbol)).then((x) => x.json());
    const a = r.ok && r.data && r.data[0];
    if (!a) { $('#modal-body').textContent = ''; $('#modal-body').append(el('p', 'skel', 'no quote returned for ' + symbol)); return; }
    $('#modal-title').textContent = a.symbol;
    $('#modal-sub').textContent = `${a.name}${a.rank ? ', rank ' + a.rank : ''}`;
    const body = $('#modal-body'); body.textContent = '';

    const price = el('p', 'modal-price', usd(a.price)); body.append(price);
    const chg = el('p', 'stance-why ' + cls(a.change24h), pct(a.change24h) + ' over 24 hours');
    chg.style.margin = '0 0 6px'; body.append(chg);

    // The free tier has no historical series, so this is the four changes the
    // quote already returns, drawn to scale. Honest about what it is.
    const spark = el('div', 'modal-spark');
    const pts = [a.change30d, a.change7d, a.change24h, a.change1h].map((v) => Number(v) || 0);
    const span = Math.max(1, ...pts.map(Math.abs));
    pts.forEach((v, i) => {
      const b = el('i');
      b.style.height = Math.max(6, (Math.abs(v) / span) * 100) + '%';
      b.style.animationDelay = (i * 0.06) + 's';
      if (v < 0) b.style.background = 'linear-gradient(180deg,var(--dn),rgba(239,68,68,.25))';
      spark.append(b);
    });
    body.append(spark);
    const lbl = el('p', 'foot', '30d, 7d, 24h, 1h change, drawn to scale');
    lbl.style.margin = '0 0 14px'; body.append(lbl);

    const grid = el('div', 'mgrid');
    const cell = (k, v, c) => {
      const d = el('div');
      d.append(el('div', 'mk', k));
      d.append(el('div', 'mv ' + (c || ''), v));
      grid.append(d);
    };
    cell('1 hour', pct(a.change1h), cls(a.change1h));
    cell('24 hours', pct(a.change24h), cls(a.change24h));
    cell('7 days', pct(a.change7d), cls(a.change7d));
    cell('30 days', pct(a.change30d), cls(a.change30d));
    cell('market cap', usd(a.marketCap));
    cell('24h volume', usd(a.volume24h));
    cell('circulating', a.supply ? Math.round(a.supply).toLocaleString() : 'n/a');
    cell('max supply', a.maxSupply ? Math.round(a.maxSupply).toLocaleString() : 'uncapped');
    body.append(grid);

    const acts = el('div', 'modal-actions');
    const w = el('button', null, 'Add to watchlist');
    w.onclick = () => { addWatch(a.symbol); toast(a.symbol + ' added to your watchlist'); };
    const al = el('button', 'mini', 'Alert above ' + usd(a.price));
    al.onclick = () => { addAlert(a.symbol, 'above', a.price); toast('Alert set on ' + a.symbol); };
    acts.append(w, al); body.append(acts);
  } catch (e) {
    $('#modal-body').textContent = '';
    $('#modal-body').append(el('p', 'skel', 'lookup failed: ' + e.message));
  }
}

// Rows become tappable, which is what a phone user expects of a list.
function makeRowOpen(tr, symbol) {
  tr.dataset.sym = symbol;
  tr.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;   // let row buttons do their own job
    openAsset(symbol);
  });
}

/* ---- live ticker tape, duplicated so the loop has no visible seam ---- */
function renderTape(rows) {
  const track = $('#tape-track'); if (!track || !rows || !rows.length) return;
  track.textContent = '';
  const items = rows.slice(0, 22);
  for (let pass = 0; pass < 2; pass++) {
    for (const r of items) {
      const i = el('span', 'tape-item');
      i.append(el('span', 'ts', r.symbol));
      i.append(el('span', 'tp', usd(r.price)));
      i.append(el('span', cls(r.change24h), pct(r.change24h)));
      i.addEventListener('click', () => openAsset(r.symbol));
      i.style.cursor = 'pointer';
      track.append(i);
    }
  }
}

/* ---- flash a value that moved since the last refresh ---- */
const lastSeen = new Map();
function flashIfChanged(node, key, value) {
  const prev = lastSeen.get(key);
  if (prev != null && value != null && prev !== value) {
    node.classList.remove('flash-up', 'flash-dn');
    void node.offsetWidth;
    node.classList.add(value > prev ? 'flash-up' : 'flash-dn');
  }
  if (value != null) lastSeen.set(key, value);
}

/* ============================== router ============================== */

const VIEWS = ['desk', 'rotation', 'screener', 'portfolio', 'rwa', 'chains', 'api'];

function moveInk(link) {
  const ink = $('#menu-ink'), menu = $('#menu');
  if (!ink || !link) return;
  const a = link.getBoundingClientRect(), m = menu.getBoundingClientRect();
  ink.style.width = a.width + 'px';
  ink.style.transform = `translateX(${a.left - m.left + menu.scrollLeft}px)`;
}

function show(view) {
  if (!VIEWS.includes(view)) view = 'desk';
  VIEWS.forEach((v) => { const n = $('#view-' + v); if (n) n.hidden = v !== view; });
  $$('#menu a, .botnav a, .more-sheet a').forEach((a) => a.classList.toggle('on', a.dataset.view === view));
  moveInk($(`#menu a[data-view="${view}"]`));
  closeSheet();
  // A tab bar is expected to return you to the top of the section, the way a
  // native app does, rather than leaving you mid scroll from the last view.
  if (window.scrollY > 0) window.scrollTo({ top: 0, behavior: REDUCED ? 'auto' : 'smooth' });
  const node = $('#view-' + view);
  if (node && !REDUCED) { node.classList.remove('entering'); void node.offsetWidth; node.classList.add('entering'); }
  // A canvas that has been display:none can come back blank: the drawing buffer
  // is not guaranteed to survive, and a software WebGL context can be lost under
  // memory pressure without throwing. Re-entering the view therefore resizes and
  // redraws rather than trusting whatever is still on the canvas.
  if (view === 'rotation') { initThree(); if (threeRefresh) requestAnimationFrame(threeRefresh); }
  if (view === 'chains') loadChains();
  if (view === 'rwa') loadRwa();
  if (view === 'api') loadEndpointsUsed();
  if (view === 'screener') renderScreen();
  if (view === 'portfolio') { renderPortfolio(); renderAlerts(); }
}

/* ---- overflow sheet, the mobile home for views the tab bar cannot hold ---- */
function openSheet() {
  const sh = $('#more-sheet'), bd = $('#sheet-backdrop'), btn = $('#more-btn');
  if (!sh) return;
  sh.hidden = false; bd.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  document.body.style.overflow = 'hidden';
}
function closeSheet() {
  const sh = $('#more-sheet'), bd = $('#sheet-backdrop'), btn = $('#more-btn');
  if (!sh || sh.hidden) return;
  sh.hidden = true; bd.hidden = true;
  btn.setAttribute('aria-expanded', 'false');
  document.body.style.overflow = '';
}

addEventListener('hashchange', () => show(location.hash.slice(1)));
addEventListener('resize', () => moveInk($('#menu a.on')));

/* ============================ animation ============================= */

// Count a number up rather than snapping it in. Cheap, and it makes a refresh
// legible: you can see which figures actually moved.
function countUp(node, to, fmt, ms = 700) {
  if (REDUCED || !isFinite(to)) { node.textContent = fmt(to); return; }
  const from = Number(node.dataset.v || 0), t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / ms), eased = 1 - Math.pow(1 - k, 3);
    node.textContent = fmt(from + (to - from) * eased);
    if (k < 1) requestAnimationFrame(step); else node.dataset.v = to;
  };
  requestAnimationFrame(step);
}

function stat(dl, label, value, klass) {
  const wrap = el('div');
  wrap.append(el('dt', null, label));
  wrap.append(el('dd', klass || null, value));
  dl.append(wrap);
}

/* ============================== gauge =============================== */

function drawGauge(value, label) {
  const c = $('#gauge'); if (!c) return;
  const ctx = c.getContext('2d');
  const W = c.width, cx = W / 2, cy = W / 2, r = W / 2 - 26;
  const START = Math.PI * 0.75, SWEEP = Math.PI * 1.5;
  const target = Math.max(0, Math.min(100, Number(value) || 0));

  const paint = (v) => {
    ctx.clearRect(0, 0, W, W);
    ctx.lineCap = 'round'; ctx.lineWidth = 14;
    ctx.strokeStyle = '#22252e';
    ctx.beginPath(); ctx.arc(cx, cy, r, START, START + SWEEP); ctx.stroke();
    const g = ctx.createLinearGradient(0, 0, W, W);
    g.addColorStop(0, '#ef4444'); g.addColorStop(0.5, '#f97316'); g.addColorStop(1, '#22c55e');
    ctx.strokeStyle = g;
    ctx.beginPath(); ctx.arc(cx, cy, r, START, START + SWEEP * (v / 100)); ctx.stroke();
    const a = START + SWEEP * (v / 100);
    ctx.strokeStyle = '#eef0f5'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(a) * (r - 22), cy + Math.sin(a) * (r - 22)); ctx.stroke();
    ctx.fillStyle = '#eef0f5'; ctx.beginPath(); ctx.arc(cx, cy, 4, 0, Math.PI * 2); ctx.fill();
  };

  if (REDUCED) paint(target);
  else {
    const t0 = performance.now();
    const run = (t) => {
      const k = Math.min(1, (t - t0) / 900);
      paint(target * (1 - Math.pow(1 - k, 3)));
      if (k < 1) requestAnimationFrame(run);
    };
    requestAnimationFrame(run);
  }
  const v = $('#gauge-val'); if (v) countUp(v, target, (n) => String(Math.round(n)));
  const l = $('#gauge-lab'); if (l) l.textContent = label || 'sentiment';
}

/* ============================== desk ================================ */

function renderRegime(r) {
  if (!r) {
    $('#regime-stance').textContent = 'unavailable';
    $('#regime-why').textContent = 'Global metrics did not return. See the API view.';
    return;
  }
  $('#regime-stance').textContent = r.stance;
  $('#regime-why').textContent = r.why;
  const dl = $('#regime-stats'); dl.textContent = '';
  stat(dl, 'total market cap', usd(r.totalMarketCap));
  stat(dl, '24h change', pct(r.mcapChange24h), cls(r.mcapChange24h));
  stat(dl, '24h volume', usd(r.volume24h));
  stat(dl, 'btc dominance', r.btcDominance ? r.btcDominance.toFixed(1) + '%' : 'n/a');
  stat(dl, 'eth dominance', r.ethDominance ? r.ethDominance.toFixed(1) + '%' : 'n/a');
  stat(dl, 'assets tracked', r.activeCryptos ? r.activeCryptos.toLocaleString() : 'n/a');
  drawGauge(r.fearGreed, r.fearGreedLabel || 'sentiment');
}

// Sentiment and participation disagree more often than either alone admits, and
// that disagreement is the most useful thing on the page. Surfaced, not buried.
function renderDivergence(r, b) {
  const box = $('#regime-divergence');
  if (!r || !b || !r.fearGreed) { box.hidden = true; return; }
  let msg = null;
  if (r.fearGreed >= 60 && b.advancePct <= 35) {
    msg = `Sentiment reads <b>${r.fearGreedLabel || 'greed'} at ${r.fearGreed}</b>, but only <b>${b.advancePct}%</b> of the top ${b.sampled} is advancing and the median name is ${pct(b.median24h)}. Mood and participation disagree.`;
  } else if (r.fearGreed <= 40 && b.advancePct >= 65) {
    msg = `Sentiment reads <b>${r.fearGreedLabel || 'fear'} at ${r.fearGreed}</b> while <b>${b.advancePct}%</b> is advancing. Participation is better than the mood suggests.`;
  }
  if (!msg) { box.hidden = true; return; }
  box.innerHTML = msg; box.hidden = false;
}

function renderBreadth(b) {
  const dl = $('#breadth-stats'); dl.textContent = '';
  if (!b) { dl.append(el('div', 'skel', 'listings unavailable')); return; }
  requestAnimationFrame(() => {
    $('#bb-up').style.width = b.advancePct + '%';
    $('#bb-dn').style.width = (100 - b.advancePct) + '%';
  });
  stat(dl, 'advancing', b.advancing + ' of ' + b.sampled, b.advancePct >= 50 ? 'up' : '');
  stat(dl, 'participation', b.advancePct.toFixed(1) + '%', b.advancePct >= 50 ? 'up' : 'dn');
  stat(dl, 'median 24h', pct(b.median24h), cls(b.median24h));
  stat(dl, 'up over 5%', String(b.strongGainers), 'up');
  stat(dl, 'down over 5%', String(b.strongLosers), 'dn');
}

function assetCell(r) {
  const td = el('td');
  if (r.rank) td.append(el('span', 'rank', '#' + r.rank));
  td.append(el('span', 'sym', r.symbol));
  td.append(el('span', 'nm', r.name));
  return td;
}

/* ============================= screener ============================= */

function renderScreen() {
  const tb = $('#screen-table tbody'); if (!tb) return;
  tb.textContent = '';
  const q = ($('#f-q').value || '').trim().toLowerCase();
  const min = parseFloat($('#f-min').value), max = parseFloat($('#f-max').value);
  const vol = parseFloat($('#f-vol').value), sortBy = $('#f-sort').value;

  const rows = LISTINGS.filter((r) => {
    if (q && !`${r.symbol} ${r.name}`.toLowerCase().includes(q)) return false;
    if (isFinite(min) && !(r.change24h >= min)) return false;
    if (isFinite(max) && !(r.change24h <= max)) return false;
    if (isFinite(vol) && !((r.volume24h || 0) >= vol)) return false;
    return true;
  }).sort((a, b) => (b[sortBy] ?? 0) - (a[sortBy] ?? 0));

  $('#f-count').textContent = `${rows.length} of ${LISTINGS.length} shown, filtered locally`;
  if (!rows.length) { tb.innerHTML = '<tr><td colspan="8" class="skel">nothing matches those filters</td></tr>'; return; }
  for (const r of rows.slice(0, 120)) {
    const tr = el('tr');
    makeRowOpen(tr, r.symbol);
    tr.append(assetCell(r));
    tr.append(el('td', 'num', usd(r.price)));
    tr.append(el('td', 'num ' + cls(r.change1h), pct(r.change1h)));
    tr.append(el('td', 'num ' + cls(r.change24h), pct(r.change24h)));
    tr.append(el('td', 'num ' + cls(r.change7d), pct(r.change7d)));
    tr.append(el('td', 'num', usd(r.volume24h)));
    tr.append(el('td', 'num', usd(r.marketCap)));
    const act = el('td'), b = el('button', 'mini', 'watch');
    b.onclick = () => { addWatch(r.symbol); b.textContent = 'added'; };
    act.append(b); tr.append(act);
    tb.append(tr);
  }
}

/* ============================= watchlist ============================ */

const getWatch = () => store.get('watch', ['BTC', 'ETH', 'SOL']);
function addWatch(sym) {
  sym = String(sym || '').trim().toUpperCase(); if (!sym) return;
  const w = getWatch(); if (!w.includes(sym)) w.push(sym);
  store.set('watch', w.slice(0, 40)); loadWatch();
}
function delWatch(sym) { store.set('watch', getWatch().filter((s) => s !== sym)); loadWatch(); }

async function loadWatch() {
  const tb = $('#watch-table tbody'); if (!tb) return;
  const syms = getWatch();
  if (!syms.length) { tb.innerHTML = '<tr><td colspan="5" class="skel">watchlist empty</td></tr>'; return; }
  try {
    const r = await fetch('api/quote?symbol=' + encodeURIComponent(syms.join(','))).then((x) => x.json());
    tb.textContent = '';
    if (!r.ok) { tb.innerHTML = `<tr><td colspan="5" class="skel">${r.verdict === 'plan' ? 'quotes need a paid plan' : 'quote lookup failed'}</td></tr>`; return; }
    for (const a of r.data) {
      const tr = el('tr');
      makeRowOpen(tr, a.symbol);
      tr.append(assetCell(a));
      const pxCell = el('td', 'num', usd(a.price));
      flashIfChanged(pxCell, 'w:' + a.symbol, a.price);
      tr.append(pxCell);
      tr.append(el('td', 'num ' + cls(a.change24h), pct(a.change24h)));
      tr.append(el('td', 'num ' + cls(a.change7d), pct(a.change7d)));
      const td = el('td'), b = el('button', 'mini', 'remove');
      b.onclick = () => delWatch(a.symbol);
      td.append(b); tr.append(td); tb.append(tr);
    }
    checkAlerts(r.data);
  } catch { tb.innerHTML = '<tr><td colspan="5" class="skel">offline</td></tr>'; }
}

/* ============================= portfolio ============================ */

const getPos = () => store.get('positions', []);
function addPos(sym, qty, cost) {
  const p = getPos();
  p.push({ sym: String(sym).toUpperCase(), qty: Number(qty), cost: Number(cost) });
  store.set('positions', p); renderPortfolio();
}
function delPos(i) { const p = getPos(); p.splice(i, 1); store.set('positions', p); renderPortfolio(); }

async function renderPortfolio() {
  const tb = $('#pf-table tbody'), dl = $('#pf-stats'); if (!tb) return;
  const pos = getPos();
  dl.textContent = ''; tb.textContent = '';
  if (!pos.length) { tb.innerHTML = '<tr><td colspan="8" class="skel">no holdings yet</td></tr>'; return; }
  const syms = [...new Set(pos.map((p) => p.sym))];
  try {
    const r = await fetch('api/quote?symbol=' + encodeURIComponent(syms.join(','))).then((x) => x.json());
    if (!r.ok) { tb.innerHTML = '<tr><td colspan="8" class="skel">pricing unavailable</td></tr>'; return; }
    const px = Object.fromEntries(r.data.map((a) => [a.symbol, a]));
    let value = 0, cost = 0;
    pos.forEach((p, i) => {
      const a = px[p.sym], price = a?.price ?? null;
      const v = price != null ? price * p.qty : null;
      const c = p.cost * p.qty;
      const pnl = v != null ? v - c : null;
      const pnlPct = v != null && c > 0 ? (pnl / c) * 100 : null;
      if (v != null) { value += v; cost += c; }
      const tr = el('tr');
      const first = el('td');
      first.append(el('span', 'sym', p.sym));
      if (a) first.append(el('span', 'nm', a.name));
      tr.append(first);
      tr.append(el('td', 'num', String(p.qty)));
      tr.append(el('td', 'num', usd(p.cost)));
      tr.append(el('td', 'num', usd(price)));
      tr.append(el('td', 'num', usd(v)));
      tr.append(el('td', 'num ' + cls(pnl), pnl == null ? 'n/a' : (pnl >= 0 ? '+' : '-') + usd(Math.abs(pnl))));
      tr.append(el('td', 'num ' + cls(pnlPct), pct(pnlPct)));
      const td = el('td'), b = el('button', 'mini', 'remove');
      b.onclick = () => delPos(i);
      td.append(b); tr.append(td); tb.append(tr);
    });
    const pnl = value - cost;
    stat(dl, 'book value', usd(value));
    stat(dl, 'cost basis', usd(cost));
    stat(dl, 'unrealised', (pnl >= 0 ? '+' : '-') + usd(Math.abs(pnl)), cls(pnl));
    stat(dl, 'return', pct(cost > 0 ? (pnl / cost) * 100 : null), cls(pnl));
    stat(dl, 'positions', String(pos.length));
  } catch { tb.innerHTML = '<tr><td colspan="8" class="skel">offline</td></tr>'; }
}

/* =============================== alerts ============================= */

const getAlerts = () => store.get('alerts', []);
function addAlert(sym, dir, px) {
  const a = getAlerts();
  a.push({ sym: String(sym).toUpperCase(), dir, px: Number(px), fired: false });
  store.set('alerts', a); renderAlerts();
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
}
function delAlert(i) { const a = getAlerts(); a.splice(i, 1); store.set('alerts', a); renderAlerts(); }

function renderAlerts() {
  const ul = $('#alert-list'); if (!ul) return;
  ul.textContent = '';
  const list = getAlerts();
  if (!list.length) { ul.append(el('li', 'skel', 'no alerts set')); return; }
  list.forEach((a, i) => {
    const li = el('li'); if (a.fired) li.classList.add('fired');
    li.append(el('span', 'sym', a.sym));
    li.append(el('span', null, `${a.dir} ${usd(a.px)}`));
    li.append(el('span', 'astate', a.fired ? 'triggered' : 'watching'));
    const b = el('button', 'mini', 'remove'); b.onclick = () => delAlert(i);
    li.append(b); ul.append(li);
  });
}

// Evaluated client side against quotes the watchlist already fetched, so alerts
// cost no extra API credits.
function checkAlerts(quotes) {
  const list = getAlerts(); if (!list.length) return;
  const px = Object.fromEntries(quotes.map((a) => [a.symbol, a.price]));
  let changed = false;
  for (const a of list) {
    const p = px[a.sym]; if (p == null) continue;
    const hit = a.dir === 'above' ? p > a.px : p < a.px;
    if (hit && !a.fired) {
      a.fired = true; changed = true;
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification('Signal Desk', { body: `${a.sym} ${a.dir} ${usd(a.px)}, now ${usd(p)}` });
      }
    } else if (!hit && a.fired) { a.fired = false; changed = true; }
  }
  if (changed) { store.set('alerts', list); renderAlerts(); }
}

/* ================================ rwa =============================== */
//
// Assets, issuers and sectors come from live calls. Track record reads the
// dislocation file those calls have been writing down.

let rwaLoaded = false;
let rwaTypeSel = '';
let trackLoaded = false;
let backtestLoaded = false;
let trackSeq = 0;
let trackDrawn = null;
let trackPaint = 0;
let priceDrawn = null;
let pricePaint = 0;
const priceContextCache = new Map();

function rwaTab(name) {
  for (const t of ['assets', 'spreads', 'issuers', 'sectors', 'record']) {
    const panel = $('#rwatab-' + t);
    if (panel) panel.hidden = t !== name;
  }
  $$('[data-rwatab]').forEach((b) => {
    const on = b.dataset.rwatab === name;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  if (name === 'spreads') loadRwaSpreads();
  if (name === 'issuers') loadIssuers();
  if (name === 'sectors') loadRwaSectors();
  if (name === 'record') {
    loadTrackRecord();
    loadBacktest();
    const host = $('#rwa-record-chart');
    if (trackDrawn && host) paintTrackChart(host, trackDrawn);
    const priceHost = $('#rwa-price-chart');
    const priceBox = $('#rwa-price-context');
    if (priceDrawn && priceHost && priceBox && !priceBox.hidden) paintPriceChart(priceHost, priceDrawn);
  }
}

function bridgeLabel(verdict) {
  if (verdict === 'same-chain') return 'same chain';
  if (verdict === 'cross-chain') return 'cross chain';
  if (verdict === 'closed-venue') return 'closed venue';
  return 'unknown';
}

function bridgeBadge(bridge) {
  const known = ['same-chain', 'cross-chain', 'closed-venue', 'unknown'];
  const verdict = bridge && known.includes(bridge.verdict) ? bridge.verdict : 'unknown';
  const badge = el('span', 'bridgebadge bridge-' + verdict, bridgeLabel(verdict));
  if (bridge && bridge.text) {
    badge.title = bridge.text;
    badge.setAttribute('aria-label', bridge.text);
  }
  return badge;
}

function citeSource(node, items) {
  if (!node || typeof window.sourceChip !== 'function') return;
  const chip = window.sourceChip(items);
  if (chip && chip.childElementCount) node.append(chip);
}

function chainTxt(chain) {
  if (chain == null || String(chain).trim() === '') return 'n/a';
  return String(chain);
}

function sharePct(n) {
  if (typeof n !== 'number' || !isFinite(n)) return 'n/a';
  return (n * 100).toFixed(1) + '%';
}

function premiumTxt(n) {
  if (typeof n !== 'number' || !isFinite(n)) return 'n/a';
  return (n > 0 ? '+' : '') + n.toFixed(1) + ' bps';
}

function depthCard(t) {
  const card = el('article', 'depthcard');
  const who = el('div', 'depthwho');
  who.append(el('strong', null, t && t.symbol ? t.symbol : 'n/a'));
  who.append(el('span', null, t && t.issuer ? t.issuer : 'n/a'));
  who.append(el('span', null, chainTxt(t && t.chain)));
  card.append(who);
  const dl = el('dl', 'depthfields');
  const add = (lab, val, tone) => {
    const wrap = el('div');
    wrap.append(el('dt', null, lab));
    wrap.append(el('dd', tone || null, val));
    dl.append(wrap);
  };
  add('Price', px(t && t.price));
  add('24h volume', usd(t && t.volume24h));
  add('Volume share', sharePct(t && t.volumeShare));
  add('Premium vs vwap', premiumTxt(t && t.premiumBps), cls(t && t.premiumBps));
  card.append(dl);
  return card;
}

let rwaSpreadsLoaded = false;
async function loadRwaSpreads() {
  if (rwaSpreadsLoaded) return; rwaSpreadsLoaded = true;
  const tb = $('#rwa-spreads-table tbody');
  const head = $('#rwa-spread-head');
  const note = $('#rwa-spreads-note');
  tb.innerHTML = '<tr><td colspan="6" class="skel">reading every wrapper in the universe</td></tr>';
  try {
    const r = await fetch('api/rwa/spreads?limit=50').then((x) => x.json());
    const quoteProv = provEnding(r.provenance, '/quotes/latest');
    const listProv = provEnding(r.provenance, '/assets/list');
    const spreadTableEl = $('#rwa-spreads-table');
    clearHeaderSources(spreadTableEl);
    const spreadRow = spreadTableEl && spreadTableEl.tHead && spreadTableEl.tHead.rows[0];
    if (spreadRow) attachSource(spreadRow.cells[0], listProv);
    attachHeaderSource(spreadTableEl, quoteProv);
    tb.textContent = '';
    if (!r.ok || !r.data?.length) {
      tb.innerHTML = '<tr><td colspan="6" class="skel">'
        + (r.ok ? 'no asset currently has two wrappers trading at once' : 'the plan refused this data')
        + '</td></tr>';
      return;
    }
    const widest = r.data[0];
    head.textContent = '';
    const box = el('div', 'spreadhead');
    const big = el('div', 'spreadbig');
    big.append(el('strong', null, bpsTxt(widest.weightedSpreadBps)));
    big.append(el('span', 'mk', 'widest by volume, ' + (widest.symbol || '')));
    attachSource(big, quoteProv);
    box.append(big);
    box.append(el('p', 'spreadsay',
      `${widest.name || widest.symbol} is the most dislocated asset once the venues are `
      + `weighted by what trades on them. ${wrapName(widest.cheapest)} at ${px(widest.cheapest.price)} `
      + `against ${wrapName(widest.dearest)} at ${px(widest.dearest.price)}, `
      + `around a volume weighted ${px(widest.vwap)}.`));
    head.append(box);
    const cross = r.bridgeSummary && Number.isFinite(Number(r.bridgeSummary.crossChain))
      ? Number(r.bridgeSummary.crossChain)
      : r.data.filter((a) => a.bridge && a.bridge.verdict === 'cross-chain').length;
    const ranked = Number.isFinite(Number(r.ranked)) ? Number(r.ranked) : r.data.length;
    const sum = $('#rwa-bridge-sum');
    if (sum) {
      sum.hidden = false;
      sum.textContent = `${cross} of ${ranked} ranked assets have their cheap and dear side on different chains.`;
      citeSource(sum, quoteProv);
    }

    let depthSeq = 0;
    for (const a of r.data) {
      const tr = el('tr');
      const first = el('td');
      first.append(el('span', 'sym', a.symbol || '?'));
      first.append(el('span', 'sub', (a.name || '').slice(0, 34)));
      first.append(bridgeBadge(a.bridge));
      tr.append(first);
      const wt = el('td', 'num');
      wt.append(el('span', null, bpsTxt(a.weightedSpreadBps)));
      // Against its own past when there is one, and against the other column
      // when there is not. The two figures agreeing means the gap is spread
      // across real volume; the weighted one collapsing means it sat on a
      // venue almost nobody uses.
      if (a.history && a.history.band !== 'normal') {
        wt.append(el('span', 'tagband tagband-' + a.history.band.replace(/\s+/g, '-'), a.history.band));
      } else if (a.weightedSpreadBps < a.tradableSpreadBps * 0.5) {
        wt.append(el('span', 'sub', 'thin on one side'));
      } else if (a.sameChain === true) {
        // Almost every gap on this board spans two venues, so the rare one that
        // does not is the only kind anyone could actually act on.
        wt.append(el('span', 'tagband tagband-same-chain', 'one chain'));
      }
      tr.append(wt);

      const rawc = el('td', 'num stale');
      rawc.textContent = bpsTxt(a.tradableSpreadBps);
      tr.append(rawc);

      const top = el('td', 'num');
      top.textContent = a.concentration == null ? 'n/a' : Math.round(a.concentration * 100) + '%';
      top.append(el('span', 'sub', usd(a.liquidVolume) + ' traded'));
      tr.append(top);
      const venue = (side) => {
        const td = el('td');
        td.append(el('span', null, side.symbol || '?'));
        const where = side.chain && side.chain !== side.issuer
          ? `${side.issuer || ''} on ${side.chain}`
          : (side.issuer || side.chain || '');
        td.append(el('span', 'sub', where));
        return td;
      };
      tr.append(venue(a.cheapest));
      tr.append(venue(a.dearest));

      const depthId = 'rwa-depth-' + (depthSeq++);
      tr.className = 'rowopen';
      tr.tabIndex = 0;
      tr.setAttribute('aria-expanded', 'false');
      tr.setAttribute('aria-controls', depthId);
      const detail = el('tr', 'depthrow');
      detail.id = depthId;
      detail.hidden = true;
      const cell = el('td', 'depthcell');
      cell.colSpan = 6;
      const panel = el('div', 'depthpanel');
      const label = el('p', 'depthlabel');
      label.append(document.createTextNode('Token depth: every wrapper of this asset, from the same batched quote'));
      attachSource(label, quoteProv);
      const assetBtn = el('button', 'depthasset', 'Asset detail');
      assetBtn.type = 'button';
      assetBtn.addEventListener('click', () => openRwaAsset(a.id, a.symbol, a.name, a.bridge));
      const labelRow = el('div', 'depthhead');
      labelRow.append(label, assetBtn);
      panel.append(labelRow);
      const list = el('div', 'depthlist');
      const tokens = Array.isArray(a.tokens) ? a.tokens : [];
      for (const token of tokens) list.append(depthCard(token));
      panel.append(list);
      cell.append(panel);
      detail.append(cell);
      const toggleDepth = () => {
        const open = tr.getAttribute('aria-expanded') !== 'true';
        tr.setAttribute('aria-expanded', open ? 'true' : 'false');
        detail.hidden = !open;
      };
      tr.addEventListener('click', (e) => {
        if (e.target.closest('button, a')) return;
        toggleDepth();
      });
      tr.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        if (e.target.closest('button, a')) return;
        e.preventDefault();
        toggleDepth();
      });
      tb.append(tr);
      tb.append(detail);
    }
    const spreadNote = `${r.ranked} of ${r.scanned} assets have two or more wrappers trading at once. `
      + 'Weighted is the range the middle 80% of volume sits in, raw is the outright gap between '
      + 'the cheapest and dearest venue, and top venue is the share held by the single deepest one. '
      + 'Where those two columns diverge, the gap is resting on a venue almost nobody trades. '
      + (() => {
        const same = r.data.filter((a) => a.sameChain === true).length;
        return same
          ? `${same} of these sit with both ends on one chain and are marked; the rest span two venues, `
            + 'so the gap is real but nothing can move across it. '
          : 'Every gap here spans two venues, so none of them is an arbitrage: the cheap side and the '
            + 'dear side live on different chains and nothing can move between them. ';
      })()
      + (r.data.some((a) => a.history)
        ? `Each asset is also measured against its own last ${r.historyWindowDays} days, recorded here every 15 minutes. `
        : 'History is recorded every 15 minutes from now on, so these figures gain a "wide for this asset" reading shortly. ')
      + (r.offScaleTotal
        ? `${r.offScaleTotal} wrappers were set aside for quoting a different unit of their asset, `
          + 'such as a gram of gold against a troy ounce. '
        : '')
      + 'Venues carrying under $10,000 of 24h volume are left out of the ranking, because a price '
      + 'nobody trades drifts and stays drifted. Two API calls built this whole table.';
    note.textContent = '';
    attachSource(note, quoteProv);
    attachSource(note, listProv);
    note.append(document.createTextNode(spreadNote));
  } catch {
    tb.innerHTML = '<tr><td colspan="6" class="skel">offline</td></tr>';
  }
}

async function loadRwa() {
  if (rwaLoaded) return; rwaLoaded = true;
  $$('[data-rwatab]').forEach((b) => { b.onclick = () => rwaTab(b.dataset.rwatab); });
  await loadRwaTypes();
  await loadRwaAssets('');
}

async function loadRwaTypes() {
  const row = $('#rwa-types');
  row.textContent = '';
  let types = [];
  // Which types carry rows is asked of the API, never pinned here. Three are
  // populated today and the rest answer 200 with an empty list; a chip that
  // always opens an empty table is worse than no chip.
  try {
    const r = await fetch('api/rwa/types').then((x) => x.json());
    types = r.populated || [];
  } catch { /* fall through to the all chip alone */ }
  const mk = (val, label) => {
    const b = el('button', 'chip' + (val === rwaTypeSel ? ' on' : ''), label);
    b.onclick = () => {
      rwaTypeSel = val;
      $$('#rwa-types .chip').forEach((c) => c.classList.remove('on'));
      b.classList.add('on');
      loadRwaAssets(val);
    };
    row.append(b);
  };
  mk('', 'All');
  for (const t of types) mk(t, t.replace(/_/g, ' '));
}

async function loadRwaAssets(type) {
  const tb = $('#rwa-assets-table tbody');
  const note = $('#rwa-assets-note');
  tb.innerHTML = '<tr><td colspan="5" class="skel">loading</td></tr>';
  try {
    const r = await fetch('api/rwa/assets?limit=60' + (type ? '&type=' + encodeURIComponent(type) : '')).then((x) => x.json());
    const assetProv = provEnding(r.provenance, '/assets/list');
    attachHeaderSource($('#rwa-assets-table'), assetProv);
    tb.textContent = '';
    if (!r.ok || !r.data?.length) {
      tb.innerHTML = '<tr><td colspan="5" class="skel">' + (r.verdict === 'plan' ? 'this endpoint needs a paid plan' : 'no assets returned') + '</td></tr>';
      note.textContent = '';
      return;
    }
    for (const a of r.data) {
      const tr = el('tr');
      tr.tabIndex = 0;
      tr.className = 'rowopen';
      const open = () => openRwaAsset(a.id, a.symbol, a.name);
      tr.onclick = open;
      tr.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
      const c = el('td');
      c.append(el('strong', null, a.symbol || '?'));
      c.append(el('span', 'sub', a.name || ''));
      tr.append(c);
      tr.append(el('td', null, (a.type || '').replace(/_/g, ' ')));
      tr.append(el('td', 'num', usd(a.price)));
      tr.append(el('td', 'num', usd(a.tokenizedMarketCap)));
      tr.append(el('td', 'num', usd(a.tokenizedVolume24h)));
      tb.append(tr);
    }
    note.textContent = '';
    attachSource(note, assetProv);
    note.append(document.createTextNode(`${r.data.length} shown of ${r.total} tokenised assets indexed${type ? ' in ' + type.replace(/_/g, ' ') : ''}. Tap a row for the registrant behind the token.`));
  } catch {
    clearHeaderSources($('#rwa-assets-table'));
    tb.innerHTML = '<tr><td colspan="5" class="skel">offline</td></tr>';
  }
}

// Four decimals, because the gap between two wrappers of the same asset is often
// smaller than the two the rest of the app rounds to.
const px = (n) => (n == null || !isFinite(n)) ? 'n/a'
  : '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const bpsTxt = (n, signed) => {
  if (n == null || !isFinite(n)) return 'n/a';
  const body = (Math.abs(n) < 10 ? n.toFixed(1) : String(Math.round(n)));
  return (signed && n > 0 ? '+' : '') + body + ' bps';
};

// Twelve readings is the floor the recorder uses before a band is real.
const TRACK_MIN = 12;
const TRACK_GAP_SEC = 20 * 60;
const TRACK_DAY = 86400;
const SVGNS = 'http://www.w3.org/2000/svg';

function svgEl(name, attrs) {
  const n = document.createElementNS(SVGNS, name);
  if (attrs) {
    for (const k of Object.keys(attrs)) {
      if (attrs[k] != null) n.setAttribute(k, String(attrs[k]));
    }
  }
  return n;
}

function trackWhen(sec) {
  if (sec == null || !isFinite(Number(sec))) return 'n/a';
  return formatFetched(new Date(Number(sec) * 1000).toISOString());
}

function spanTxt(days) {
  if (days == null || !isFinite(days)) return 'n/a';
  return (Math.round(days * 10) / 10).toFixed(1) + ' days';
}

function coverTxt(c) {
  if (c == null || !isFinite(c)) return 'n/a';
  return (c * 100).toFixed(1) + '%';
}

function countTxt(n) {
  const v = Number(n);
  if (!isFinite(v)) return 'n/a';
  return Math.round(v).toLocaleString('en-US');
}

function ordinalPct(p) {
  if (p == null || !isFinite(p)) return 'n/a';
  const n = p > 1 ? Math.round(p) : Math.round(p * 100);
  const tens = n % 100;
  const ones = n % 10;
  const suf = (tens >= 11 && tens <= 13) ? 'th'
    : ones === 1 ? 'st' : ones === 2 ? 'nd' : ones === 3 ? 'rd' : 'th';
  return n + suf;
}

function bandClass(band) {
  const slug = String(band || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return slug ? 'tagband tagband-' + slug : 'tagband';
}

function trackProvenance(source) {
  if (Array.isArray(source)) return source.filter((p) => p && p.endpoint);
  if (source && typeof source === 'object' && source.endpoint) return [source];
  const text = typeof source === 'string' ? source : '';
  const found = text.match(/\/v\d+\/[A-Za-z0-9_./-]+/g) || [];
  const seen = new Set();
  const out = [];
  for (const endpoint of found) {
    const clean = endpoint.replace(/[.,;:]+$/, '');
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push({ endpoint: clean });
  }
  return out;
}

function trackLatest(row) {
  if (!row || typeof row !== 'object') return null;
  for (const k of ['latestWeightedBps', 'weightedSpreadBps', 'latest', 'weighted']) {
    if (typeof row[k] === 'number' && isFinite(row[k])) return row[k];
  }
  const v = row.verdict;
  if (v && typeof v === 'object') {
    for (const k of ['latest', 'latestWeightedBps', 'value', 'weighted']) {
      if (typeof v[k] === 'number' && isFinite(v[k])) return v[k];
    }
  }
  return null;
}

function seriesLatest(data) {
  if (!Array.isArray(data)) return null;
  for (let i = data.length - 1; i >= 0; i--) {
    const w = data[i] && data[i].weighted;
    if (typeof w === 'number' && isFinite(w)) return w;
  }
  return null;
}

function trackWindow(assets) {
  const list = Array.isArray(assets) ? assets.filter(Boolean) : [];
  let firstAt = null;
  let lastAt = null;
  let longest = null;
  const gapKeys = new Set();
  for (const a of list) {
    const n = Number(a.readings) || 0;
    if (!longest || n > (Number(longest.readings) || 0)) longest = a;
    if (a.firstAt != null && isFinite(a.firstAt) && (firstAt == null || a.firstAt < firstAt)) firstAt = a.firstAt;
    if (a.lastAt != null && isFinite(a.lastAt) && (lastAt == null || a.lastAt > lastAt)) lastAt = a.lastAt;
    for (const g of a.gaps || []) {
      if (g && g.start != null && g.end != null) gapKeys.add(g.start + ':' + g.end);
    }
  }
  const readings = longest ? (Number(longest.readings) || 0) : 0;
  const spanDays = firstAt != null && lastAt != null ? Math.max(0, lastAt - firstAt) / TRACK_DAY : 0;
  const coverage = longest && typeof longest.coverage === 'number' ? longest.coverage : (readings ? 1 : 0);
  return { readings, firstAt, lastAt, spanDays, coverage, gaps: gapKeys.size, longest: readings };
}

function trackSkel(text) {
  const tb = $('#rwa-record-table tbody');
  if (!tb) return;
  tb.textContent = '';
  const tr = el('tr');
  const td = el('td', 'skel', text);
  td.colSpan = 7;
  tr.append(td);
  tb.append(tr);
}

function showTrackBanner(payload) {
  const box = $('#rwa-record-banner');
  if (!box || !payload) return;
  const on = payload.synthetic === true || payload.synthetic === 'true';
  if (!on) return;
  box.hidden = false;
  if (box.childElementCount) return;
  box.append(el('strong', null, 'Synthetic sample data'));
  const extra = typeof payload.banner === 'string' ? payload.banner.trim() : '';
  if (extra && extra.toLowerCase() !== 'synthetic sample data') box.append(el('span', null, extra));
}

function mountTrackSource(source) {
  const node = $('#rwa-record-source');
  if (!node) return;
  node.textContent = '';
  if (typeof window.sourceChip !== 'function') return;
  const items = trackProvenance(source);
  if (!items.length) return;
  const chip = window.sourceChip(items);
  if (chip) node.append(chip);
}

function renderTrackStats(win) {
  const dl = $('#rwa-record-stats');
  if (!dl) return;
  dl.textContent = '';
  stat(dl, 'Readings', countTxt(win.readings));
  stat(dl, 'First', trackWhen(win.firstAt));
  stat(dl, 'Last', trackWhen(win.lastAt));
  stat(dl, 'Span', spanTxt(win.spanDays));
  stat(dl, 'Coverage', coverTxt(win.coverage));
  stat(dl, 'Gaps over 20 min', countTxt(win.gaps));
}

function renderTrackEmpty(win) {
  const empty = $('#rwa-record-empty');
  if (!empty) return;
  if (win.longest >= TRACK_MIN) {
    empty.hidden = true;
    empty.textContent = '';
    return;
  }
  empty.hidden = false;
  empty.textContent = win.readings === 0
    ? 'No readings are on file yet. The board is recorded every 15 minutes, and a percentile needs 12 readings of the same asset.'
    : win.longest + ' of ' + TRACK_MIN + ' readings are on file for the longest asset. A percentile, a band, and the usual-range chart wait until an asset reaches '
      + TRACK_MIN + '. The figures above are the file as it stands.';
}

function renderTrackTable(assets) {
  const tb = $('#rwa-record-table tbody');
  if (!tb) return;
  tb.textContent = '';
  const list = Array.isArray(assets) ? assets : [];
  if (!list.length) {
    trackSkel('No readings are on file yet.');
    return;
  }
  for (const row of list) {
    const tr = el('tr');
    tr.className = 'rowopen';
    tr.tabIndex = 0;
    tr.setAttribute('aria-selected', 'false');
    const name = row.name || ('Asset ' + row.id);
    tr.dataset.id = String(row.id);
    tr.title = 'Show the recorded series for ' + name;
    const nameTd = el('td');
    nameTd.append(el('span', 'sym', name));
    tr.append(nameTd);
    const latestTd = el('td', 'num', bpsTxt(trackLatest(row)));
    latestTd.dataset.k = 'latest';
    tr.append(latestTd);
    const verdict = row.verdict;
    const pctVal = row.percentile != null ? row.percentile : (verdict && verdict.percentile);
    tr.append(el('td', 'num', verdict ? ordinalPct(pctVal) : 'n/a'));
    const bandTd = el('td');
    if (verdict && verdict.band) bandTd.append(el('span', bandClass(verdict.band), verdict.band));
    else if ((Number(row.readings) || 0) < TRACK_MIN) bandTd.append(el('span', 'tagquiet', 'under 12'));
    else bandTd.textContent = 'n/a';
    tr.append(bandTd);
    tr.append(el('td', 'num', verdict ? bpsTxt(verdict.median) : 'n/a'));
    tr.append(el('td', 'num', verdict ? bpsTxt(verdict.p90) : 'n/a'));
    tr.append(el('td', 'num', countTxt(row.readings)));
    const open = () => openTrackAsset(row, tr);
    tr.addEventListener('click', open);
    tr.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    });
    tb.append(tr);
  }
}

function gapSentence(n) {
  if (!n) return 'No gap in this series runs longer than 20 minutes.';
  if (n === 1) return 'One shaded band marks a gap longer than 20 minutes.';
  return n + ' shaded bands mark gaps longer than 20 minutes.';
}

function trackSentence(model, latest) {
  const s = model.summary || {};
  const v = s.verdict || {};
  const name = model.name || 'This asset';
  const bits = [];
  if (latest != null) bits.push('latest ' + bpsTxt(latest));
  if (typeof v.median === 'number') bits.push('median ' + bpsTxt(v.median));
  if (typeof v.p90 === 'number') bits.push('p90 ' + bpsTxt(v.p90));
  const head = name + (bits.length ? ', ' + bits.join(', ') : '') + '.';
  const gaps = Array.isArray(s.gaps) ? s.gaps.length : 0;
  return head + ' ' + countTxt(s.readings) + ' readings from ' + trackWhen(s.firstAt)
    + ' to ' + trackWhen(s.lastAt) + '. ' + gapSentence(gaps);
}

function niceStep(span, count) {
  if (!(span > 0) || !isFinite(span)) return 1;
  const rough = span / Math.max(1, count);
  const pow = Math.pow(10, Math.floor(Math.log10(rough)));
  const n = rough / pow;
  const nice = n >= 7.5 ? 10 : n >= 3.5 ? 5 : n >= 1.5 ? 2 : 1;
  return nice * pow;
}

function axisTicks(lo, hi, count) {
  const step = niceStep(hi - lo, count);
  const start = Math.ceil((lo - 1e-9) / step) * step;
  const ticks = [];
  for (let v = start; v <= hi + step * 1e-6 && ticks.length < 8; v += step) {
    ticks.push(Math.round(v * 1e6) / 1e6);
  }
  if (!ticks.length) ticks.push(lo);
  return { step, ticks };
}

function tickLabel(v, step) {
  if (!isFinite(v)) return '';
  if (step >= 1) return String(Math.round(v));
  const d = step >= 0.1 ? 1 : 2;
  return Number(v).toFixed(d);
}

function shortWhen(sec, span) {
  const d = new Date(sec * 1000);
  try {
    if (span >= 2 * TRACK_DAY) {
      return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(d);
    }
    return new Intl.DateTimeFormat(undefined, {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    }).format(d);
  } catch {
    return d.toLocaleString();
  }
}

function trackGaps(summary, points) {
  if (summary && Array.isArray(summary.gaps)) return summary.gaps;
  const gaps = [];
  for (let i = 1; i < points.length; i++) {
    const dt = points[i].t - points[i - 1].t;
    if (dt > TRACK_GAP_SEC) gaps.push({ start: points[i - 1].t, end: points[i].t });
  }
  return gaps;
}

// True when a reported gap lies between two times.
function crossesGap(from, to, gaps) {
  for (const g of gaps) {
    if (!g || g.start == null || g.end == null) continue;
    if (g.start >= from && g.end <= to) return true;
  }
  return false;
}

// Splits a time-ordered series into equal time slices and reports each slice's
// low, high, mean and time bounds. A slice with no reading is skipped.
function trackBuckets(points, t0, t1, count) {
  const span = Math.max(t1 - t0, 1);
  const bins = new Map();
  for (const p of points) {
    if (typeof p.weighted !== 'number' || !isFinite(p.weighted)) continue;
    const i = Math.min(count - 1, Math.max(0, Math.floor(((p.t - t0) / span) * count)));
    let b = bins.get(i);
    if (!b) { b = { start: p.t, end: p.t, lo: p.weighted, hi: p.weighted, sum: 0, n: 0 }; bins.set(i, b); }
    b.start = Math.min(b.start, p.t);
    b.end = Math.max(b.end, p.t);
    b.lo = Math.min(b.lo, p.weighted);
    b.hi = Math.max(b.hi, p.weighted);
    b.sum += p.weighted;
    b.n += 1;
  }
  return [...bins.keys()].sort((a, b) => a - b).map((k) => {
    const b = bins.get(k);
    return { start: b.start, end: b.end, mid: (b.start + b.end) / 2, lo: b.lo, hi: b.hi, mean: b.sum / b.n };
  });
}

function buildTrackSvg(model, width, height) {
  const w = Math.max(240, Math.round(width));
  const h = Math.max(180, Math.round(height));
  const points = model.points.slice().sort((a, b) => a.t - b.t);
  const summary = model.summary || {};
  const verdict = summary.verdict || {};
  const median = typeof verdict.median === 'number' ? verdict.median : null;
  const p90 = typeof verdict.p90 === 'number' ? verdict.p90 : null;
  let lo = Math.min(...points.map((p) => p.weighted));
  let hi = Math.max(...points.map((p) => p.weighted));
  if (median != null) { lo = Math.min(lo, median); hi = Math.max(hi, median); }
  if (p90 != null) { lo = Math.min(lo, p90); hi = Math.max(hi, p90); }
  if (!(hi > lo)) { lo -= 1; hi += 1; }
  const yPad = (hi - lo) * 0.08;
  lo -= yPad;
  hi += yPad;

  const yAxis = axisTicks(lo, hi, 4);
  const longest = tickLabel(Math.max(Math.abs(lo), Math.abs(hi)), yAxis.step);
  const padL = Math.min(72, Math.max(44, longest.length * 7 + 14));
  const padR = 12;
  const padT = 18;
  const padB = 32;
  const plotW = Math.max(40, w - padL - padR);
  const plotH = Math.max(40, h - padT - padB);
  const t0 = typeof summary.firstAt === 'number' ? summary.firstAt : points[0].t;
  const t1 = typeof summary.lastAt === 'number' ? summary.lastAt : points[points.length - 1].t;
  const span = Math.max(t1 - t0, 1);
  const xOf = (t) => padL + ((t - t0) / span) * plotW;
  const yOf = (v) => padT + (1 - (v - lo) / (hi - lo)) * plotH;

  const svg = svgEl('svg', {
    viewBox: '0 0 ' + w + ' ' + h,
    focusable: 'false',
    'aria-hidden': 'true',
  });
  const title = svgEl('title');
  title.textContent = (model.name || 'Asset') + ' weighted spread';
  svg.append(title);

  const gaps = trackGaps(summary, points);
  for (const g of gaps) {
    if (!g || g.start == null || g.end == null) continue;
    let left = Math.max(padL, Math.min(padL + plotW, xOf(Math.min(g.start, g.end))));
    let right = Math.max(padL, Math.min(padL + plotW, xOf(Math.max(g.start, g.end))));
    let gw = Math.max(right - left, 2);
    if (left + gw > padL + plotW) left = Math.max(padL, padL + plotW - gw);
    svg.append(svgEl('rect', {
      class: 'trackgap', x: left.toFixed(1), y: padT, width: gw.toFixed(1), height: plotH,
    }));
  }

  for (const v of yAxis.ticks) {
    const y = yOf(v);
    if (y < padT - 1 || y > padT + plotH + 1) continue;
    svg.append(svgEl('line', {
      class: 'trackgrid', x1: padL, x2: padL + plotW, y1: y.toFixed(1), y2: y.toFixed(1),
    }));
  }

  const addRefLine = (value, cls, dash) => {
    if (value == null) return;
    const y = yOf(value);
    svg.append(svgEl('line', {
      class: cls, x1: padL, x2: padL + plotW, y1: y.toFixed(1), y2: y.toFixed(1),
      'stroke-dasharray': dash,
    }));
  };

  // The API thins a long series by keeping the lowest and highest reading of each
  // slice, so joining the raw points zigzags between the two extremes. Group them
  // back into slices: the shaded band spans each slice's low to high, and a
  // connected line runs through the mean of each slice.
  // The API returns a thinned series whose spacing can exceed the recorder's 15
  // minutes, so spacing alone is not a gap. Only the gaps the summary reports
  // (read from the full recorder file) break the line and the band.
  const gapList = summary && Array.isArray(summary.gaps) ? summary.gaps : [];
  const buckets = trackBuckets(points, t0, t1, Math.max(24, Math.min(160, Math.round(plotW / 6))));
  let bandTop = '', bandBottom = [];
  const bands = [];
  let runTop = [], runBottom = [];
  let prevT = null;
  for (const b of buckets) {
    const broken = prevT != null && crossesGap(prevT, b.start, gapList);
    if (broken && runTop.length) { bands.push([runTop, runBottom]); runTop = []; runBottom = []; }
    runTop.push([xOf(b.mid), yOf(b.hi)]);
    runBottom.push([xOf(b.mid), yOf(b.lo)]);
    prevT = b.end;
  }
  if (runTop.length) bands.push([runTop, runBottom]);
  const fmt = (xy) => xy[0].toFixed(1) + ',' + xy[1].toFixed(1);
  for (const [top, bottom] of bands) {
    if (top.length < 2) continue;
    const d = 'M' + top.map(fmt).join(' L') + ' L' + bottom.slice().reverse().map(fmt).join(' L') + ' Z';
    svg.append(svgEl('path', { class: 'trackband', d }));
  }

  // A line across a hole would read as a measured spread. Break it where the file skipped.
  let d = '';
  let prev = null;
  for (const b of buckets) {
    const cmd = !prev || crossesGap(prev.end, b.start, gapList) ? 'M' : 'L';
    d += cmd + xOf(b.mid).toFixed(1) + ',' + yOf(b.mean).toFixed(1) + ' ';
    prev = b;
  }
  if (buckets.length === 1) {
    svg.append(svgEl('circle', {
      class: 'trackdot', cx: xOf(buckets[0].mid).toFixed(1), cy: yOf(buckets[0].mean).toFixed(1), r: '3',
    }));
  } else if (buckets.length > 1) svg.append(svgEl('path', { class: 'trackseries', d: d.trim() }));
  const last = points[points.length - 1];
  svg.append(svgEl('circle', {
    class: 'trackdot', cx: xOf(last.t).toFixed(1), cy: yOf(last.weighted).toFixed(1), r: '4',
  }));

  svg.append(svgEl('line', {
    class: 'trackaxis', x1: padL, x2: padL + plotW, y1: padT + plotH, y2: padT + plotH,
  }));
  svg.append(svgEl('line', {
    class: 'trackaxis', x1: padL, x2: padL, y1: padT, y2: padT + plotH,
  }));
  svg.append(svgText({
    class: 'tracklab tracklab-axis', x: padL, y: 12, 'font-size': '11',
    'font-family': 'IBM Plex Mono, ui-monospace, monospace',
  }, 'bps'));

  for (const v of yAxis.ticks) {
    const y = yOf(v);
    if (y < padT || y > padT + plotH) continue;
    svg.append(svgText({
      class: 'tracklab tracklab-axis', x: (padL - 6).toFixed(1), y: y.toFixed(1),
      'text-anchor': 'end', 'dominant-baseline': 'middle', 'font-size': '11',
      'font-family': 'IBM Plex Mono, ui-monospace, monospace',
    }, tickLabel(v, yAxis.step)));
  }

  const xCount = w < 480 ? 3 : 5;
  for (let i = 0; i < xCount; i++) {
    const t = t0 + span * (xCount === 1 ? 0 : i / (xCount - 1));
    const anchor = i === 0 ? 'start' : i === xCount - 1 ? 'end' : 'middle';
    const x = i === 0 ? padL : i === xCount - 1 ? padL + plotW : xOf(t);
    svg.append(svgText({
      class: 'tracklab tracklab-axis', x: x.toFixed(1), y: h - 8,
      'text-anchor': anchor, 'font-size': '11',
      'font-family': 'IBM Plex Mono, ui-monospace, monospace',
    }, shortWhen(t, span)));
  }

  const addRefLabel = (value, labCls, label) => {
    if (value == null) return;
    const y = yOf(value);
    const baseline = y < padT + 16 ? y + 14 : y - 6;
    svg.append(svgText({
      class: labCls, x: padL + 8, y: baseline.toFixed(1), 'font-size': '11',
      'font-family': 'IBM Plex Mono, ui-monospace, monospace', 'data-chip': '1',
    }, label + ' ' + bpsTxt(value)));
  };
  addRefLine(median, 'trackmedian', '6 4');
  addRefLine(p90, 'trackp90', '2 3');
  addRefLabel(median, 'tracklab', 'median');
  addRefLabel(p90, 'tracklab tracklab-p90', 'p90');
  return svg;
}

function svgText(attrs, text) {
  const n = svgEl('text', attrs);
  n.textContent = text;
  return n;
}

function layoutTrackLabels(svg) {
  const refs = [...svg.querySelectorAll('text[data-chip]')]
    .sort((a, b) => Number(a.getAttribute('y')) - Number(b.getAttribute('y')));
  let prevBottom = -1e9;
  for (const t of refs) {
    const box = t.getBBox();
    if (box.y < prevBottom + 3) {
      const y = Number(t.getAttribute('y')) + (prevBottom + 3 - box.y);
      t.setAttribute('y', y.toFixed(1));
    }
    const next = t.getBBox();
    prevBottom = next.y + next.height;
  }
  svg.querySelectorAll('rect[data-chipbg]').forEach((n) => n.remove());
  for (const t of svg.querySelectorAll('text[data-chip]')) {
    const box = t.getBBox();
    if (!(box.width > 0)) continue;
    const bg = svgEl('rect', {
      'data-chipbg': '1',
      x: (box.x - 4).toFixed(1),
      y: (box.y - 2).toFixed(1),
      width: (box.width + 8).toFixed(1),
      height: (box.height + 4).toFixed(1),
      rx: '3',
      fill: '#13151b',
      'fill-opacity': '0.92',
    });
    t.parentNode.insertBefore(bg, t);
  }
}

function priceTick(n) {
  if (!isFinite(n)) return '';
  const a = Math.abs(n);
  let body;
  if (a >= 1000) body = usd(a);
  else if (a >= 100) body = '$' + a.toFixed(0);
  else if (a >= 1) body = '$' + a.toFixed(2);
  else body = '$' + Number(a).toPrecision(2);
  return n < 0 ? '-' + body : body;
}

function priceWhen(sec) {
  const d = new Date(sec * 1000);
  try {
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(d);
  } catch {
    return d.toLocaleDateString();
  }
}

function priceTokens(payload) {
  if (!payload || payload.ok !== true || !Array.isArray(payload.tokens)) return [];
  const out = [];
  for (const t of payload.tokens) {
    if (!t || !Array.isArray(t.points)) continue;
    const points = t.points
      .filter((p) => p && typeof p.t === 'number' && typeof p.price === 'number' && isFinite(p.t) && isFinite(p.price))
      .slice()
      .sort((a, b) => a.t - b.t);
    if (!points.length) continue;
    out.push({ symbol: t.symbol || '', issuer: t.issuer || '', points });
    if (out.length === 2) break;
  }
  return out;
}

function buildPriceSvg(model, width, height) {
  const w = Math.max(240, Math.round(width));
  const h = Math.max(120, Math.round(height));
  const series = model.tokens;
  const all = series.flatMap((s) => s.points);
  let lo = Math.min(...all.map((p) => p.price));
  let hi = Math.max(...all.map((p) => p.price));
  if (!(hi > lo)) { lo -= 1; hi += 1; }
  const yPad = (hi - lo) * 0.12;
  lo -= yPad;
  hi += yPad;
  const yAxis = axisTicks(lo, hi, 3);
  let longest = '';
  for (const v of yAxis.ticks) {
    const lab = priceTick(v);
    if (lab.length > longest.length) longest = lab;
  }
  const padL = Math.min(72, Math.max(40, longest.length * 6.6 + 12));
  const padR = 8;
  const padT = 14;
  const padB = 22;
  const plotW = Math.max(40, w - padL - padR);
  const plotH = Math.max(36, h - padT - padB);
  const t0 = Math.min(...all.map((p) => p.t));
  const t1 = Math.max(...all.map((p) => p.t));
  const span = Math.max(t1 - t0, 1);
  const xOf = (t) => padL + ((t - t0) / span) * plotW;
  const yOf = (v) => padT + (1 - (v - lo) / (hi - lo)) * plotH;

  const svg = svgEl('svg', {
    viewBox: '0 0 ' + w + ' ' + h,
    focusable: 'false',
    'aria-hidden': 'true',
  });
  const title = svgEl('title');
  title.textContent = 'Daily price of the most traded wrappers';
  svg.append(title);

  for (const v of yAxis.ticks) {
    const y = yOf(v);
    if (y < padT - 1 || y > padT + plotH + 1) continue;
    svg.append(svgEl('line', {
      class: 'pricegrid', x1: padL, x2: padL + plotW, y1: y.toFixed(1), y2: y.toFixed(1),
    }));
    svg.append(svgText({
      class: 'pricelab', x: (padL - 4).toFixed(1), y: y.toFixed(1),
      'text-anchor': 'end', 'dominant-baseline': 'middle', 'font-size': '10',
      'font-family': 'IBM Plex Mono, ui-monospace, monospace',
    }, priceTick(v)));
  }

  svg.append(svgEl('line', {
    class: 'priceaxis', x1: padL, x2: padL + plotW, y1: padT + plotH, y2: padT + plotH,
  }));
  svg.append(svgEl('line', {
    class: 'priceaxis', x1: padL, x2: padL, y1: padT, y2: padT + plotH,
  }));

  series.forEach((s, i) => {
    const line = i === 0 ? 'priceline-0' : 'priceline-1';
    const dot = i === 0 ? 'pricedot-0' : 'pricedot-1';
    if (s.points.length === 1) {
      const p = s.points[0];
      svg.append(svgEl('circle', {
        class: dot, cx: xOf(p.t).toFixed(1), cy: yOf(p.price).toFixed(1), r: '3',
      }));
      return;
    }
    let d = '';
    s.points.forEach((p, n) => {
      d += (n ? 'L' : 'M') + xOf(p.t).toFixed(1) + ',' + yOf(p.price).toFixed(1) + ' ';
    });
    svg.append(svgEl('path', { class: line, d: d.trim() }));
  });

  const startLab = priceWhen(t0);
  const endLab = priceWhen(t1);
  const xCount = startLab === endLab ? 1 : (w < 480 ? 3 : 4);
  for (let i = 0; i < xCount; i++) {
    const t = t0 + span * (xCount === 1 ? 0 : i / (xCount - 1));
    const anchor = i === 0 ? 'start' : i === xCount - 1 ? 'end' : 'middle';
    const x = i === 0 ? padL : i === xCount - 1 ? padL + plotW : xOf(t);
    svg.append(svgText({
      class: 'pricelab', x: x.toFixed(1), y: h - 5,
      'text-anchor': anchor, 'font-size': '10',
      'font-family': 'IBM Plex Mono, ui-monospace, monospace',
    }, priceWhen(t)));
  }
  return svg;
}

function paintPriceChart(host, model) {
  const gen = ++pricePaint;
  host.classList.add('pricechart');
  requestAnimationFrame(() => {
    if (gen !== pricePaint || !host.isConnected) return;
    const w = host.clientWidth || 320;
    const h = host.clientHeight || 140;
    host.textContent = '';
    host.append(buildPriceSvg(model, w, h));
  });
}

function hidePriceContext() {
  priceDrawn = null;
  pricePaint += 1;
  const box = $('#rwa-price-context');
  const host = $('#rwa-price-chart');
  const legend = $('#rwa-price-legend');
  const title = $('#rwa-price-title');
  if (box) box.hidden = true;
  if (host) {
    host.textContent = '';
    host.classList.remove('pricechart');
  }
  if (legend) legend.textContent = '';
  if (title) title.querySelectorAll('.srcchips').forEach((n) => n.remove());
}

function renderPriceContext(payload) {
  const box = $('#rwa-price-context');
  if (!box) return;
  const tokens = priceTokens(payload);
  if (!tokens.length) {
    hidePriceContext();
    return;
  }
  const title = $('#rwa-price-title');
  if (title) {
    title.textContent = 'Price context: daily price of the most traded wrappers, CoinMarketCap historical quotes';
    attachSource(title, provEnding(payload.provenance, '/quotes/historical'));
  }
  const legend = $('#rwa-price-legend');
  if (legend) {
    legend.textContent = '';
    tokens.forEach((t, i) => {
      const li = el('li', 'pricekey');
      li.append(el('span', 'priceswatch priceswatch-' + i));
      const name = t.symbol || 'wrapper';
      li.append(el('span', null, t.issuer ? name + ', ' + t.issuer : name));
      legend.append(li);
    });
  }
  priceDrawn = { tokens };
  box.hidden = false;
  const host = $('#rwa-price-chart');
  if (host) paintPriceChart(host, priceDrawn);
}

function priceContextOnce(id) {
  const key = String(id);
  if (!priceContextCache.has(key)) {
    const pending = fetch('api/rwa/price-context/' + encodeURIComponent(key))
      .then((x) => x.json())
      .catch(() => ({ ok: false, tokens: [] }));
    priceContextCache.set(key, pending);
  }
  return priceContextCache.get(key);
}

function paintTrackChart(host, model) {
  const gen = ++trackPaint;
  host.classList.add('trackchart');
  requestAnimationFrame(() => {
    if (gen !== trackPaint || !host.isConnected) return;
    const w = host.clientWidth || 320;
    const h = host.clientHeight || 240;
    host.textContent = '';
    const svg = buildTrackSvg(model, w, h);
    host.append(svg);
    try { layoutTrackLabels(svg); } catch { /* labels stay without chips if the box is not laid out yet */ }
  });
}

function clearTrackChart(host) {
  trackDrawn = null;
  trackPaint += 1;
  if (!host) return;
  host.classList.remove('trackchart');
  host.textContent = '';
}

async function openTrackAsset(row, tr) {
  const seq = ++trackSeq;
  $$('#rwa-record-table tbody tr').forEach((r) => {
    const on = r === tr;
    r.classList.toggle('on', on);
    r.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  const detail = $('#rwa-record-detail');
  const title = $('#rwa-record-title');
  const note = $('#rwa-record-note');
  const host = $('#rwa-record-chart');
  const name = row.name || ('Asset ' + row.id);
  if (detail) detail.hidden = false;
  hidePriceContext();
  priceContextOnce(row.id).then((pricePayload) => {
    if (seq !== trackSeq) return;
    renderPriceContext(pricePayload);
  });
  if (title) title.textContent = name;
  if (note) note.textContent = 'Loading the series for ' + name + '.';
  if (host) {
    host.setAttribute('aria-busy', 'true');
    clearTrackChart(host);
  }
  let payload = null;
  try {
    payload = await fetch('api/rwa/track-record/' + encodeURIComponent(row.id)).then((x) => x.json());
  } catch {
    payload = null;
  }
  if (seq !== trackSeq) return;
  if (host) host.removeAttribute('aria-busy');
  if (!payload || payload.ok === false) {
    if (note) note.textContent = 'The series for ' + name + ' could not be loaded.';
    return;
  }
  showTrackBanner(payload);
  const shown = payload.name || name;
  if (title) title.textContent = shown;
  const summary = payload.summary || {};
  const data = Array.isArray(payload.data) ? payload.data : [];
  const latest = seriesLatest(data);
  const cell = tr.querySelector('[data-k="latest"]');
  if (cell && latest != null) cell.textContent = bpsTxt(latest);
  const count = typeof summary.readings === 'number' ? summary.readings : data.length;
  const points = data.filter((p) => p && typeof p.t === 'number' && typeof p.weighted === 'number' && isFinite(p.weighted));
  if (count < TRACK_MIN) {
    if (note) {
      note.textContent = shown + ' has ' + count + ' of ' + TRACK_MIN
        + ' readings. A median, a p90 line, and a band need ' + TRACK_MIN
        + ' readings of this asset, so they are not drawn.';
    }
    return;
  }
  if (!points.length) {
    if (note) note.textContent = shown + ' has ' + countTxt(count) + ' readings on file, but no points were returned to draw.';
    return;
  }
  trackDrawn = { name: shown, summary, points };
  if (host) paintTrackChart(host, trackDrawn);
  if (note) note.textContent = trackSentence(trackDrawn, latest);
  if (detail) {
    const reduce = REDUCED || matchMedia('(prefers-reduced-motion: reduce)').matches;
    detail.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' });
  }
}

async function loadTrackRecord() {
  if (trackLoaded) return;
  trackLoaded = true;
  trackSkel('reading the recorded window');
  let payload = null;
  try {
    payload = await fetch('api/rwa/track-record').then((x) => x.json());
  } catch {
    payload = null;
  }
  if (!payload || payload.ok === false) {
    trackLoaded = false;
    trackSkel(payload ? 'the track record could not be read' : 'offline');
    return;
  }
  showTrackBanner(payload);
  mountTrackSource(payload.source);
  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  const win = trackWindow(assets);
  renderTrackStats(win);
  renderTrackEmpty(win);
  renderTrackTable(assets);
  fillTrackLatest();
}

// The list rows carry the verdict, not the latest basis-point reading.
// The export is one row per reading, so the newest weighted value per asset fills that column.
async function fillTrackLatest() {
  // The overview rows already carry latestWeightedBps. The export is a full-window
  // download (megabytes on the live recorder), so it is only the fallback.
  const cells = $$('#rwa-record-table tbody tr[data-id] [data-k="latest"]');
  if (cells.length && cells.every((c) => c.textContent && c.textContent !== 'n/a')) return;
  let payload = null;
  try {
    payload = await fetch('api/rwa/track-record-export.json').then((x) => x.json());
  } catch {
    return;
  }
  const rows = payload && Array.isArray(payload.rows) ? payload.rows : [];
  const latest = new Map();
  for (const r of rows) {
    if (!r || r.assetId == null || typeof r.weightedBps !== 'number' || !isFinite(r.weightedBps)) continue;
    const key = String(r.assetId);
    const prev = latest.get(key);
    if (!prev || Number(r.t) >= prev.t) latest.set(key, { t: Number(r.t) || 0, v: r.weightedBps });
  }
  $$('#rwa-record-table tbody tr[data-id]').forEach((tr) => {
    const hit = latest.get(tr.dataset.id);
    const cell = tr.querySelector('[data-k="latest"]');
    if (hit && cell) cell.textContent = bpsTxt(hit.v);
  });
}

// The backtest endpoint already withholds a rate below 5 resolved events.
// The screen prints that result, including a comparison whose difference is 0.
const BT_HOURS = [1, 6, 24];

function btRateNumber(v) {
  return typeof v === 'number' && isFinite(v);
}

function btRateTxt(v) {
  if (v === 'not enough events' || !btRateNumber(v)) return 'not enough events';
  return (v * 100).toFixed(1) + '%';
}

function btHorizon(row, hours) {
  const list = row && Array.isArray(row.horizons) ? row.horizons : [];
  for (const h of list) {
    if (h && h.hours === hours) return h;
  }
  return null;
}

function btHourLabel(hours) {
  return hours === 1 ? '1 hour' : hours + ' hours';
}

function btCounts(h) {
  const events = Number(h.events) || 0;
  const resolved = Number(h.resolved) || 0;
  const reverted = Number(h.reverted) || 0;
  const unresolved = Number(h.unresolved) || 0;
  return reverted + ' reverted of ' + resolved + ' resolved. '
    + events + (events === 1 ? ' event, ' : ' events, ')
    + unresolved + ' unresolved.';
}

function btIntervalTxt(w) {
  if (!w || !btRateNumber(w.low) || !btRateNumber(w.high)) return '';
  return (w.low * 100).toFixed(1) + '% to ' + (w.high * 100).toFixed(1) + '%';
}

function btComparison(h) {
  const text = h && h.difference && typeof h.difference.text === 'string' ? h.difference.text.trim() : '';
  if (!text || text === 'not enough events') {
    return 'Not enough events to compare flagged readings with ordinary ones.';
  }
  return text;
}

function btBaseline(base) {
  if (!base) return 'No baseline in this response.';
  const resolved = Number(base.resolved) || 0;
  const reverted = Number(base.reverted) || 0;
  const counts = reverted + ' reverted of ' + resolved + ' resolved';
  if (!btRateNumber(base.hitRate)) return 'Ordinary readings: not enough events, ' + counts + '.';
  return 'Ordinary readings reverted at ' + btRateTxt(base.hitRate) + ', ' + counts + '.';
}

function btMissLine(m) {
  const when = trackWhen(m && m.time);
  const thenBps = bpsTxt(m && m.spreadThen);
  const laterBps = bpsTxt(m && m.spreadAtHorizon);
  return when + '. Spread ' + thenBps + ' at the flag, ' + laterBps + ' at the horizon.';
}

function showBacktestBanner(payload) {
  const box = $('#rwa-backtest-banner');
  if (!box) return;
  const on = !!(payload && (payload.synthetic === true || payload.synthetic === 'true'));
  box.textContent = '';
  box.hidden = !on;
  if (!on) return;
  box.append(el('strong', null, 'Synthetic sample data'));
}

function mountBacktestSource(source) {
  const node = $('#rwa-backtest-source');
  if (!node) return;
  node.textContent = '';
  if (typeof window.sourceChip !== 'function') return;
  let items = trackProvenance(source);
  if (!items.length) items = [{ endpoint: '/v5/real-world-assets/quotes/latest' }];
  const chip = window.sourceChip(items);
  if (chip) node.append(chip);
}

function setBacktestCaveat(text) {
  const node = $('#rwa-backtest-caveat');
  if (!node) return;
  if (typeof text === 'string' && text.trim()) node.textContent = text.trim();
  node.hidden = false;
}

function renderBacktestOverall(overall) {
  const block = $('#rwa-backtest-overall-block');
  const host = $('#rwa-backtest-overall');
  if (!block || !host) return;
  host.textContent = '';
  block.hidden = false;
  for (const hours of BT_HOURS) {
    const found = btHorizon(overall, hours);
    const card = el('article', 'btcard');
    card.append(el('h5', 'btlabel', btHourLabel(hours)));
    if (!found) {
      card.append(el('p', 'btrate btquiet', 'not enough events'));
      card.append(el('p', 'btmeta', 'This horizon was not in the response.'));
      host.append(card);
      continue;
    }
    const quiet = !btRateNumber(found.hitRate);
    card.append(el('p', quiet ? 'btrate btquiet' : 'btrate', btRateTxt(found.hitRate)));
    card.append(el('p', 'btmeta', btCounts(found)));
    const band = btIntervalTxt(found.wilson95);
    card.append(el('p', 'btmeta', band
      ? '95% Wilson interval ' + band + '.'
      : 'No 95% interval until 5 events resolve.'));
    if (btRateNumber(found.medianChangeBps)) {
      card.append(el('p', 'btmeta', 'Median change ' + bpsTxt(found.medianChangeBps, true) + '.'));
    }
    card.append(el('p', 'btsay', btComparison(found)));
    card.append(el('p', 'btmeta', btBaseline(found.baseline)));
    host.append(card);
  }
}

function renderBacktestAssets(assets) {
  const wrap = $('#rwa-backtest-assets-wrap');
  const tb = $('#rwa-backtest-table tbody');
  if (!wrap || !tb) return;
  tb.textContent = '';
  wrap.hidden = false;
  const list = Array.isArray(assets) ? assets : [];
  if (!list.length) {
    const tr = el('tr');
    const td = el('td', 'skel', 'No assets are in this window.');
    td.colSpan = 5;
    tr.append(td);
    tb.append(tr);
    return;
  }
  for (const row of list) {
    const tr = el('tr');
    const name = row.name || (row.id == null ? 'Asset' : 'Asset ' + row.id);
    const nameTd = el('td');
    nameTd.append(el('span', 'sym', name));
    tr.append(nameTd);
    tr.append(el('td', 'num', countTxt(row.events)));
    for (const hours of BT_HOURS) {
      const h = btHorizon(row, hours);
      const td = el('td', 'num');
      if (!h) {
        td.append(el('span', null, 'n/a'));
        td.append(el('span', 'sub', 'not in this response'));
      } else {
        td.append(el('span', null, btRateTxt(h.hitRate)));
        td.append(el('span', 'sub', (Number(h.reverted) || 0) + ' reverted, ' + (Number(h.resolved) || 0) + ' resolved'));
      }
      tr.append(td);
    }
    tb.append(tr);
  }
}

function btMissDetails(label, h) {
  const misses = h && Array.isArray(h.misses) ? h.misses : [];
  const d = el('details', 'btmiss');
  const sum = el('summary');
  sum.tabIndex = 0;
  sum.textContent = label + ', ' + misses.length + (misses.length === 1 ? ' miss' : ' misses');
  d.append(sum);
  if (!misses.length) {
    const resolved = h ? Number(h.resolved) || 0 : 0;
    const text = !h
      ? 'This horizon was not in the response.'
      : resolved > 0
        ? 'None. Each resolved flag was at or below the median from the readings before it.'
        : 'None. This horizon has no resolved flag.';
    d.append(el('p', 'hint', text));
    return d;
  }
  const ul = el('ul', 'btmissul');
  for (const m of misses) ul.append(el('li', null, btMissLine(m)));
  d.append(ul);
  return d;
}

function renderBacktestMisses(payload) {
  const box = $('#rwa-backtest-misses');
  const list = $('#rwa-backtest-miss-list');
  if (!box || !list) return;
  list.textContent = '';
  box.hidden = false;
  const overall = payload && payload.overall;
  for (const hours of BT_HOURS) {
    list.append(btMissDetails(btHourLabel(hours), btHorizon(overall, hours)));
  }
  const assets = payload && Array.isArray(payload.assets) ? payload.assets : [];
  const withMiss = assets.filter((a) => BT_HOURS.some((hours) => {
    const h = btHorizon(a, hours);
    return h && Array.isArray(h.misses) && h.misses.length;
  }));
  list.append(el('p', 'hint', withMiss.length
    ? 'Misses by asset follow. An asset with none is left out of this list.'
    : 'No asset has a miss in this window.'));
  for (const a of withMiss) {
    const name = a.name || (a.id == null ? 'Asset' : 'Asset ' + a.id);
    let n = 0;
    for (const hours of BT_HOURS) {
      const h = btHorizon(a, hours);
      n += h && Array.isArray(h.misses) ? h.misses.length : 0;
    }
    const d = el('details', 'btmiss');
    const sum = el('summary');
    sum.tabIndex = 0;
    sum.textContent = name + ', ' + n + (n === 1 ? ' miss' : ' misses');
    d.append(sum);
    for (const hours of BT_HOURS) {
      const h = btHorizon(a, hours);
      const misses = h && Array.isArray(h.misses) ? h.misses : [];
      if (!misses.length) continue;
      d.append(el('p', 'btmissh', btHourLabel(hours)));
      const ul = el('ul', 'btmissul');
      for (const m of misses) ul.append(el('li', null, btMissLine(m)));
      d.append(ul);
    }
    list.append(d);
  }
}

function backtestStatus(payload) {
  const status = $('#rwa-backtest-status');
  if (!status) return;
  const horizons = payload && payload.overall && Array.isArray(payload.overall.horizons)
    ? payload.overall.horizons : [];
  const anyRate = horizons.some((h) => h && btRateNumber(h.hitRate));
  if (anyRate) {
    status.hidden = true;
    status.textContent = '';
    return;
  }
  status.hidden = false;
  status.textContent = 'Not enough events. A hit rate, its interval, and the comparison with ordinary readings each wait for 5 resolved flags.';
}

async function loadBacktest() {
  if (backtestLoaded) return;
  backtestLoaded = true;
  const sec = $('#rwa-backtest');
  const status = $('#rwa-backtest-status');
  if (sec) sec.setAttribute('aria-busy', 'true');
  if (status) {
    status.hidden = false;
    status.textContent = 'Reading the backtest.';
  }
  let payload = null;
  try {
    payload = await fetch('api/rwa/backtest').then((x) => x.json());
  } catch {
    payload = null;
  }
  if (sec) sec.setAttribute('aria-busy', 'false');
  if (!payload || payload.ok === false) {
    backtestLoaded = false;
    if (status) {
      status.hidden = false;
      status.textContent = payload && typeof payload.error === 'string' && payload.error.trim()
        ? payload.error.trim()
        : 'The backtest could not be read.';
    }
    return;
  }
  showBacktestBanner(payload);
  mountBacktestSource(payload.source);
  setBacktestCaveat(payload.caveat);
  renderBacktestOverall(payload.overall);
  renderBacktestAssets(payload.assets);
  renderBacktestMisses(payload);
  const method = $('#rwa-backtest-method');
  if (method) {
    const text = typeof payload.method === 'string' ? payload.method.trim() : '';
    method.hidden = !text;
    method.textContent = text;
  }
  backtestStatus(payload);
}

addEventListener('resize', () => {
  const tab = $('#rwatab-record');
  if (!tab || tab.hidden) return;
  const host = $('#rwa-record-chart');
  if (trackDrawn && host) paintTrackChart(host, trackDrawn);
  const priceHost = $('#rwa-price-chart');
  const priceBox = $('#rwa-price-context');
  if (priceDrawn && priceHost && priceBox && !priceBox.hidden) paintPriceChart(priceHost, priceDrawn);
});

const wrapName = (t) => t.issuer ? `${t.symbol || '?'} by ${t.issuer}` : (t.symbol || t.name || 'a wrapper');

// A position size only used to turn a rate into a number a reader can feel.
const NOTIONAL = 10000;

function spreadHeadline(s, provenance) {
  const box = el('div', 'spreadhead');
  const big = el('div', 'spreadbig');
  big.append(el('strong', null, bpsTxt(s.tradableSpreadBps)));
  big.append(el('span', 'mk', 'cheapest to dearest'));
  attachSource(big, provEnding(provenance, '/quotes/latest'));
  box.append(big);
  const cost = (s.tradableSpreadBps / 10000) * NOTIONAL;
  box.append(el('p', 'spreadsay',
    `${wrapName(s.tradableCheapest)} is the cheapest version trading, `
    + `${wrapName(s.tradableDearest)} the dearest. `
    + `On a $${NOTIONAL.toLocaleString('en-US')} position that gap is ${usd(cost)}.`));
  // Where the money actually changes hands, which is the honest centre of the
  // table when one venue carries most of the volume.
  if (s.vwap != null) {
    const parts = [`Volume weighted price ${px(s.vwap)} across ${usd(s.liquidVolume)} traded`];
    if (s.concentration != null && s.concentration > 0.6) {
      parts.push(`${Math.round(s.concentration * 100)}% of it at a single venue`);
    }
    if (s.weightedSpreadBps != null && s.weightedSpreadBps < s.tradableSpreadBps * 0.5) {
      parts.push(`weighted by volume the spread is ${bpsTxt(s.weightedSpreadBps)}, so the gap above rests on a venue few people use`);
    }
    box.append(el('p', 'spreadsub', parts.join(', ') + '.'));
  }
  return box;
}

// Every row carries the issuer that minted it, so a price that looks wrong can
// be followed straight to everything else that issuer has tokenised.
function spreadTable(s, provenance) {
  const wrapEl = el('div', 'tablewrap');
  const t = el('table', 'tbl');
  const thead = el('thead'), hr = el('tr');
  const cols = [['Wrapper', ''], ['Chain', ''], ['Price', 'num'], ['vs cheapest traded', 'num'],
                ['vs reference', 'num'], ['24h volume', 'num']];
  for (const [label, c] of cols) hr.append(el('th', c, label));
  thead.append(hr); t.append(thead);
  attachHeaderSource(t, provEnding(provenance, '/quotes/latest'));

  const tb = el('tbody');
  s.rows.forEach((r, i) => {
    const tr = el('tr');

    const left = el('td');
    left.append(el('span', 'sym', r.symbol || '?'));
    left.append(el('span', 'sub', r.issuer || r.name || ''));
    tr.append(left);

    const chain = el('td');
    if (r.chain) {
      chain.append(el('span', 'sub', r.chain));
      // A closed venue is not a network, and a reader deciding where to buy
      // needs to know the difference.
      if (!r.publicChain) chain.append(el('span', 'tagquiet', 'own venue'));
    } else {
      chain.append(el('span', 'tagquiet', 'unknown'));
    }
    tr.append(chain);

    tr.append(el('td', 'num', px(r.price)));

    const vs = el('td', 'num');
    if (r.isBaseline) {
      vs.append(el('span', 'tagcheap', s.count === 1 ? 'only version' : 'cheapest traded'));
    } else {
      vs.textContent = bpsTxt(r.bpsFromBaseline, true);
      // A wrapper quoted under the cheapest venue that actually trades is
      // showing a price nobody can take, so it is not styled as a bargain.
      if (r.bpsFromBaseline < 0) vs.classList.add('stale');
    }
    tr.append(vs);

    // Deliberately not coloured like a gain or a loss. A wrapper below the
    // reference is the cheap one, so profit and loss semantics would invert the
    // meaning. The sign already carries the direction.
    const prem = el('td', 'num');
    prem.textContent = r.premiumPct == null ? 'n/a' : pct(r.premiumPct);
    tr.append(prem);

    const vol = el('td', 'num');
    if (r.liquid) {
      vol.textContent = usd(r.volume24h);
    } else if (r.thin) {
      // Traded, but by too few people for the price to mean much, so it shows
      // the figure that makes the point rather than hiding behind a label.
      vol.textContent = usd(r.volume24h);
      vol.append(el('span', 'tagquiet', 'too thin to rank'));
    } else {
      vol.append(el('span', 'tagquiet', 'no volume'));
    }
    tr.append(vol);

    // The issuer explorer is the other half of this data, so a row is a door
    // into it rather than the end of the trail.
    if (r.issuerId) {
      tr.className = 'rowopen';
      tr.tabIndex = 0;
      tr.title = 'see everything ' + (r.issuer || 'this issuer') + ' has tokenised';
      const open = () => { closeModal(); loadIssuer(r.issuerId, r.issuer || r.symbol || 'issuer'); };
      tr.onclick = open;
      tr.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
    }
    tb.append(tr);
  });
  t.append(tb);
  wrapEl.append(t);
  return wrapEl;
}

/* ========================= the question box ==========================
   The panel stays hidden until the instance reports a brain, because an input
   that answers nothing is worse than no input. */

const ASK_EXAMPLES = [
  'which tokenised stock is most dislocated right now',
  'where is tokenised gold cheapest',
  'what is the market doing today',
  'who has tokenised the most assets',
  'what does the free plan refuse',
];

let askBusy = false;

async function initAsk() {
  const panel = $('#askpanel');
  if (!panel) return;
  let live = false;
  try {
    const h = await fetch('api/ask-status').then((r) => r.json());
    live = !!h.enabled;
  } catch { live = false; }
  if (!live) return;                 // stays hidden, no broken affordance
  panel.hidden = false;

  const row = $('#asksuggest');
  for (const ex of ASK_EXAMPLES) {
    const b = el('button', 'askchip', ex);
    b.type = 'button';
    b.onclick = () => { $('#askinput').value = ex; askDesk(ex); };
    row.append(b);
  }
  $('#askform').onsubmit = (e) => { e.preventDefault(); askDesk($('#askinput').value); };
}

async function askDesk(question) {
  const q = String(question || '').trim();
  const out = $('#askout');
  const btn = $('.askgo');
  if (!q || askBusy) return;
  askBusy = true;
  btn.disabled = true;
  out.textContent = '';
  out.append(el('p', 'skel', 'reading the same calls the pages make'));

  let r;
  try {
    r = await fetch('api/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ q }),
    }).then((x) => x.json());
  } catch {
    r = null;
  }
  askBusy = false;
  btn.disabled = false;
  out.textContent = '';

  if (!r || !r.ok) {
    out.append(el('p', 'hint', (r && r.msg) || 'the question box could not be reached'));
    return;
  }

  if (r.answer) {
    out.append(el('p', 'askanswer', r.answer));
  } else {
    // The model failed but the data did not, so the data is still worth showing.
    out.append(el('p', 'hint',
      `No written answer this time (${r.answerFailed || 'no reply'}). Here is the live data the answer is built from.`));
  }

  const meta = el('div', 'askmeta');
  meta.append(el('span', 'tagband', r.intent === 'unknown' ? 'nothing on file' : r.intent));
  meta.append(el('span', 'sub', r.routedBy === 'model'
    ? 'routed by the model, answered from live calls'
    : 'routed by keywords, answered from live calls'));
  out.append(meta);

  // The receipts. Every figure in the prose above has to appear in here.
  const det = el('details', 'askfacts');
  det.append(el('summary', null, 'the data this answer was built from'));
  det.append(el('pre', null, JSON.stringify(r.facts, null, 1)));
  out.append(det);
}

// A reading against its own past. Drawn by hand rather than with a chart
// library, because one line and two labels does not justify a dependency.
function spreadSparkline(points, w = 520, h = 46) {
  const vals = points.map((p) => p.weighted);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const span = (hi - lo) || 1;
  const pad = 4;
  const x = (i) => pad + (i / Math.max(points.length - 1, 1)) * (w - pad * 2);
  const y = (v) => (h - pad) - ((v - lo) / span) * (h - pad * 2);

  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('class', 'spark');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label',
    `Weighted spread over the last ${points.length} readings, between ${Math.round(lo)} and ${Math.round(hi)} basis points`);

  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.weighted).toFixed(1)}`).join(' ');
  const line = document.createElementNS(ns, 'path');
  line.setAttribute('d', d);
  line.setAttribute('class', 'sparkline');
  svg.append(line);

  // The latest reading marked, since the whole point is where today sits.
  const dot = document.createElementNS(ns, 'circle');
  dot.setAttribute('cx', x(points.length - 1).toFixed(1));
  dot.setAttribute('cy', y(vals[vals.length - 1]).toFixed(1));
  dot.setAttribute('r', '3');
  dot.setAttribute('class', 'sparkdot');
  svg.append(dot);
  return svg;
}

// Fetched after the modal is already drawn, so a slow read never delays the
// numbers that came with the asset itself.
async function appendSpreadHistory(box, id, s) {
  let r;
  try {
    r = await fetch('api/rwa/spread-history/' + encodeURIComponent(id)).then((x) => x.json());
  } catch { return; }
  if (!r?.ok) return;

  const wrapEl = el('div', 'histbox');
  if (r.points < r.minReadings) {
    // Week one is a real state and saying so is better than an empty panel or,
    // worse, a verdict drawn from four readings.
    wrapEl.append(el('p', 'hint',
      r.points === 0
        ? 'No history for this asset yet. The board is recorded every 15 minutes, so whether a '
          + 'spread is wide for this asset becomes answerable from here on.'
        : `${r.points} of ${r.minReadings} readings needed before this spread can be called wide `
          + 'or narrow for this asset. Recorded every 15 minutes.'));
    box.append(wrapEl);
    return;
  }

  const pts = r.data;
  const head = el('div', 'histhead');
  const v = s.history;
  if (v) {
    head.append(el('span', 'tagband tagband-' + v.band.replace(/\s+/g, '-'), v.band));
    head.append(el('span', 'sub',
      `${Math.round(v.percentile * 100)}th percentile of ${v.readings} readings over ${r.days} days, `
      + `median ${bpsTxt(v.median)}, widest seen ${bpsTxt(v.max)}`));
  }
  wrapEl.append(head);
  wrapEl.append(spreadSparkline(pts));
  box.append(wrapEl);
}

// The detail that justifies the whole track: a tokenised equity resolved back to
// the company that issued the shares, including its SEC filing id.
async function openRwaAsset(id, symbol, name, bridgeHint) {
  openModal(symbol || name || 'Asset', name || 'tokenised real world asset', (b) => {
    b.append(el('p', 'skel', 'loading'));
  });
  const body = $('#modal-body');
  try {
    const r = await fetch('api/rwa/asset/' + encodeURIComponent(id)).then((x) => x.json());
    if (!r.ok || !r.data) {
      body.textContent = '';
      body.append(el('p', 'skel', 'no metadata returned for this asset'));
      return;
    }
    const a = r.data;
    const quoteProv = provEnding(r.provenance, '/quotes/latest');
    const infoProv = provEnding(r.provenance, '/info');
    const priceProv = quoteProv.length ? quoteProv : infoProv;
    const metaProv = infoProv.length ? infoProv : quoteProv;
    const cells = [
      ['Tokenised price', usd(a.price), priceProv],
      ['Tokenised cap', usd(a.tokenizedMarketCap), priceProv],
      ['Tokenised volume', usd(a.tokenizedVolume24h), priceProv],
      ['Type', (a.type || 'n/a').replace(/_/g, ' '), priceProv],
      ['Rank', a.rank == null ? 'n/a' : '#' + a.rank, priceProv],
      ['Industry', a.industry || 'n/a', metaProv],
      ['Founded', a.founded || 'n/a', metaProv],
      ['Employees', a.employees ? Number(a.employees).toLocaleString() : 'n/a', metaProv],
      ['SEC CIK', a.cik || 'n/a', metaProv],
    ];
    const wrap = el('div');
    const grid = el('div', 'mgrid');
    for (const [k, v, prov] of cells) grid.append(detailStat(k, v, prov));
    wrap.append(grid);

    // One real world asset maps to many tokens, each minted by a named issuer
    // who never agreed a price with the others. Ranking them by price answers
    // the question the plain list only implies, which is where this asset is
    // cheapest at the moment.
    if (r.spread) {
      const s = r.spread;
      const heading = s.count === 1
        ? 'The only tokenised version of this asset'
        : `Wrapper spread, ${s.count} tokenised versions ranked by price`;
      const spreadHead = el('h4', 'msub', heading);
      attachSource(spreadHead, quoteProv);
      wrap.append(spreadHead);
      if (s.tradableSpreadBps != null) {
        wrap.append(spreadHeadline(s, r.provenance));
        const bridge = s.bridge || bridgeHint || null;
        if (bridge && bridge.text) {
          const line = el('p', 'bridgeline');
          line.append(bridgeBadge(bridge));
          line.append(el('span', 'bridgetext', bridge.text));
          citeSource(line, quoteProv);
          wrap.append(line);
        }
      }
      const histSlot = el('div');
      wrap.append(histSlot);
      appendSpreadHistory(histSlot, id, s);
      wrap.append(spreadTable(s, r.provenance));
      if (s.offScale?.length) {
        const names = s.offScale.map((t) =>
          `${t.symbol || '?'}${t.issuer ? ' by ' + t.issuer : ''} at ${px(t.price)}`).join(', ');
        const off = el('p', 'hint',
          `${s.offScale.length} further ${s.offScale.length === 1 ? 'wrapper quotes' : 'wrappers quote'} `
          + 'a different unit of this asset, so ranking them beside the rest would be meaningless: '
          + names + '. Gold is the usual reason, where one token is a gram and another a troy ounce.');
        attachSource(off, quoteProv);
        wrap.append(off);
      }
      if (s.unpriced > 0) {
        const quiet = el('p', 'hint',
          `${s.unpriced} further ${s.unpriced === 1 ? 'token is' : 'tokens are'} indexed for this asset `
          + 'without a live quote, so nothing above includes them.');
        attachSource(quiet, quoteProv);
        wrap.append(quiet);
      }
      wrap.append(el('p', 'hint', s.count === 1
        ? 'Only one issuer has tokenised this asset, so there is no spread to read yet. '
          + 'The price above is derived from the quote already fetched, at no extra request.'
        : 'Wrappers differ by chain, custody and redemption terms, so a gap is not free money. '
          + 'It is what choosing one version over another costs on the same underlying. '
          + 'The headline compares only venues carrying real volume, because a price nobody is '
          + 'trading can sit far from the rest and stay there. Each figure is derived from the '
          + 'quote already fetched for this asset, at no extra request.'));
    } else if (r.tokens?.length) {
      // Indexed, but none of them quoted. Still worth naming who minted what.
      const tokenHead = el('h4', 'msub', `Tokens representing this asset (${r.tokens.length})`);
      attachSource(tokenHead, quoteProv);
      wrap.append(tokenHead);
      const list = el('div', 'tokline');
      for (const t of r.tokens.slice(0, 8)) {
        const row = el('div', 'tokrow');
        const left = el('div');
        left.append(el('strong', null, t.symbol || '?'));
        left.append(el('span', 'sub', t.issuer ? 'by ' + t.issuer : (t.name || '')));
        row.append(left);
        const right = el('div', 'tokright');
        right.append(el('span', 'mv', usd(t.price)));
        right.append(el('span', 'sub', usd(t.marketCap)));
        attachSource(right, quoteProv);
        row.append(right);
        list.append(row);
      }
      wrap.append(list);
    }

    if (a.about) wrap.append(el('p', 'mabout', a.about));
    if (a.website) {
      const link = el('a', 'mlink', a.website.replace(/^https?:\/\//, ''));
      link.href = a.website; link.target = '_blank'; link.rel = 'noopener noreferrer';
      wrap.append(link);
    }
    if (r.marketPairsVerdict === 'plan') {
      const refused = el('p', 'hint', 'Market pairs for this asset are the one v5 endpoint the free plan refuses. Everything above is on the free tier.');
      attachSource(refused, provEnding(r.provenance, '/market-pairs/list'));
      wrap.append(refused);
    }
    $('#modal-title').textContent = a.symbol || symbol || 'Asset';
    $('#modal-sub').textContent = [a.name, a.type && a.type.replace(/_/g, ' ')].filter(Boolean).join(', ');
    body.textContent = '';
    body.append(wrap);
  } catch {
    body.textContent = '';
    body.append(el('p', 'skel', 'offline'));
  }
}

let issuersLoaded = false;
async function loadIssuers() {
  if (issuersLoaded) return; issuersLoaded = true;
  const grid = $('#rwa-issuers');
  grid.innerHTML = '<p class="skel">loading</p>';
  try {
    const r = await fetch('api/rwa/issuers').then((x) => x.json());
    grid.textContent = '';
    const issuerListProv = provEnding(r.provenance, '/issuers/list');
    if (!r.ok || !r.data?.length) {
      const empty = el('p', 'skel', 'no issuers returned');
      attachSource(empty, issuerListProv);
      grid.append(empty);
      return;
    }
    const ordered = [...r.data].sort((a, c) => (c.tokens || 0) - (a.tokens || 0));
    for (const i of ordered) {
      const card = el('div', 'isscard');
      const b = el('button', 'issopen');
      b.type = 'button';
      if (i.logo) {
        const img = el('img', 'isslogo');
        img.src = i.logo; img.alt = ''; img.loading = 'lazy';
        img.onerror = () => img.remove();
        b.append(img);
      }
      const t = el('div', 'isstext');
      t.append(el('strong', null, i.name));
      // A registered issuer with nothing indexed is a real state, not an error.
      // Saying "0 tokenised" reads like a failed load, so it says what it means.
      t.append(el('span', 'sub', i.tokens ? i.tokens + ' tokenised' : 'registered, none indexed yet'));
      if (!i.tokens) card.classList.add('empty');
      b.append(t);
      card.append(b);
      attachSource(card, issuerListProv);
      b.onclick = () => {
        $$('.isscard').forEach((x) => x.classList.remove('on'));
        card.classList.add('on');
        loadIssuer(i.id, i.name);
      };
      grid.append(card);
    }
  } catch { grid.textContent = ''; grid.append(el('p', 'skel', 'offline')); }
}

async function loadIssuer(id, name) {
  const box = $('#rwa-issuer-detail'), t = $('#rwa-issuer-title'), tb = $('#rwa-issuer-table tbody');
  box.hidden = false;
  t.textContent = name + ', loading';
  clearHeaderSources($('#rwa-issuer-table'));
  tb.innerHTML = '<tr><td colspan="4" class="skel">loading</td></tr>';
  try {
    const r = await fetch('api/rwa/issuer/' + encodeURIComponent(id)).then((x) => x.json());
    const issuerProv = provEnding(r.provenance, '/issuers');
    tb.textContent = '';
    if (!r.ok || !r.tokens?.length) {
      t.textContent = name;
      attachSource(t, issuerProv);
      attachHeaderSource($('#rwa-issuer-table'), issuerProv);
      const why = r.ok
        ? `CoinMarketCap lists ${name} as an issuer but indexes no tokens for it yet. Registered to tokenise, nothing live.`
        : 'that issuer could not be loaded';
      tb.innerHTML = '';
      const tr = el('tr'), td = el('td', 'skel', why);
      td.colSpan = 3; tr.append(td); tb.append(tr);
      return;
    }
    const shown = r.tokens.slice(0, 60);
    t.textContent = `${name}, ${shown.length} of ${r.data.tokens} tokens`;
    attachSource(t, issuerProv);
    attachHeaderSource($('#rwa-issuer-table'), issuerProv);
    for (const k of shown) {
      const tr = el('tr');
      tr.append(el('td', null, k.name || ''));
      tr.append(el('td', null, k.symbol || ''));
      tr.append(el('td', 'num', k.rwaId == null ? 'n/a' : String(k.rwaId)));
      // The rwa_id is the join back to the asset, so an issuer row opens the
      // asset it minted rather than being a dead end.
      if (k.rwaId != null) {
        tr.tabIndex = 0;
        tr.className = 'rowopen';
        const open = () => openRwaAsset(k.rwaId, k.symbol, k.name);
        tr.onclick = open;
        tr.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } };
      }
      tb.append(tr);
    }
    box.scrollIntoView({ behavior: REDUCED ? 'auto' : 'smooth', block: 'nearest' });
  } catch {
    t.textContent = name;
    clearHeaderSources($('#rwa-issuer-table'));
    tb.innerHTML = '<tr><td colspan="3" class="skel">offline</td></tr>';
  }
}

let rwaSectorsLoaded = false;
async function loadRwaSectors() {
  if (rwaSectorsLoaded) return; rwaSectorsLoaded = true;
  const grid = $('#rwa-grid'); grid.innerHTML = '<p class="skel">loading</p>';
  try {
    const r = await fetch('api/rwa/sectors').then((x) => x.json());
    grid.textContent = '';
    const catProv = provEnding(r.provenance, '/categories');
    if (!r.ok || !r.data.length) {
      const empty = el('p', 'skel', 'categories unavailable');
      attachSource(empty, catProv);
      grid.append(empty);
      return;
    }
    for (const c of r.data) {
      const card = el('div', 'rwacard');
      const b = el('button', 'rwaopen');
      b.type = 'button';
      b.append(el('h3', null, c.label));
      const m = el('div', 'rmeta');
      m.append(el('span', null, c.tokens + ' tokens'));
      m.append(el('span', cls(c.change24h), pct(c.change24h)));
      b.append(m);
      const m2 = el('div', 'rmeta'); m2.append(el('span', null, usd(c.marketCap)));
      b.append(m2);
      card.append(b);
      attachSource(card, catProv);
      b.onclick = () => { $$('.rwacard').forEach((x) => x.classList.remove('on')); card.classList.add('on'); loadRwaCat(c.id, c.label); };
      grid.append(card);
    }
  } catch { grid.textContent = ''; grid.append(el('p', 'skel', 'offline')); }
}

async function loadRwaCat(id, label) {
  const t = $('#rwa-title'), tbl = $('#rwa-table'), tb = $('#rwa-table tbody');
  t.hidden = false; t.textContent = label + ', loading';
  tbl.hidden = false; tb.textContent = '';
  clearHeaderSources(tbl);
  try {
    const r = await fetch('api/rwa/sector/' + encodeURIComponent(id)).then((x) => x.json());
    const sectorProv = provEnding(r.provenance, '/category');
    if (!r.ok || !r.data?.length) {
      t.textContent = label;
      attachSource(t, sectorProv);
      attachHeaderSource(tbl, sectorProv);
      tb.innerHTML = '<tr><td colspan="5" class="skel">no constituents returned</td></tr>';
      return;
    }
    t.textContent = `${label}, ${r.data.length} constituents by market cap`;
    attachSource(t, sectorProv);
    attachHeaderSource(tbl, sectorProv);
    for (const a of r.data) {
      const tr = el('tr');
      makeRowOpen(tr, a.symbol);
      tr.append(assetCell(a));
      tr.append(el('td', 'num', usd(a.price)));
      tr.append(el('td', 'num ' + cls(a.change24h), pct(a.change24h)));
      tr.append(el('td', 'num ' + cls(a.change7d), pct(a.change7d)));
      tr.append(el('td', 'num', usd(a.marketCap)));
      tb.append(tr);
    }
  } catch { t.textContent = label; tb.innerHTML = '<tr><td colspan="5" class="skel">offline</td></tr>'; }
}

/* ============================== chains ============================== */

let chainsLoaded = false;
async function loadChains() {
  if (chainsLoaded) return; chainsLoaded = true;
  try {
    const r = await fetch('api/chains').then((x) => x.json());
    CHAINS = r.data || [];
    $('#chain-total').textContent = `${r.total} networks indexed by CoinMarketCap`;
    renderChainTable('');
  } catch { $('#chain-total').textContent = 'network list unavailable'; }
}

function renderChainTable(q) {
  const tb = $('#chain-table tbody'); if (!tb) return;
  tb.textContent = '';
  const rows = (q ? CHAINS.filter((c) => c.name.toLowerCase().includes(q.toLowerCase())) : CHAINS).slice(0, 80);
  if (!rows.length) { tb.innerHTML = '<tr><td colspan="3" class="skel">no match</td></tr>'; return; }
  for (const c of rows) {
    const tr = el('tr');
    tr.append(el('td', null, c.name));
    tr.append(el('td', 'num', String(c.id)));
    tr.append(el('td', 'num', c.chainId == null ? 'n/a' : String(c.chainId)));
    tb.append(tr);
  }
}

function renderHighlightChains(c) {
  const ul = $('#chain-list'); if (!ul) return;
  ul.textContent = '';
  if (!c || !c.highlighted || !c.highlighted.length) { ul.append(el('li', 'skel', 'platform list unavailable')); return; }
  for (const h of c.highlighted) {
    const li = el('li');
    li.append(el('span', 'cname', h.name));
    li.append(el('span', 'cid', 'id ' + h.id));
    ul.append(li);
  }
}

/* ================================ 3D ================================ */

let threeReady = false;
let threeRefresh = null;   // set once the scene exists, re-renders on re-entry

function initThree() {
  try { buildThree(); }
  catch (e) {
    // WebGL is not guaranteed: old devices, blocked contexts and headless
    // browsers all fail here. The table below carries the same data, so this
    // degrades to a note rather than a thrown exception that stops the page.
    threeReady = true;
    const wrap = $('#three-wrap');
    if (wrap && !wrap.dataset.failed) {
      wrap.dataset.failed = '1';
      wrap.innerHTML = '';
      const p = el('p', 'skel', 'This browser could not open a WebGL context, so the 3D view is unavailable. The table below carries the same figures.');
      p.style.cssText = 'padding:22px;max-width:52ch';
      wrap.append(p);
    }
  }
}

function buildThree() {
  if (threeReady || typeof THREE === 'undefined') return;
  const wrap = $('#three-wrap');
  if (!wrap || !SIGNAL || !SIGNAL.rotation || !SIGNAL.rotation.length) return;
  threeReady = true;

  const W = wrap.clientWidth, H = wrap.clientHeight;
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x0f1116, 26, 62);
  const cam = new THREE.PerspectiveCamera(46, W / H, 0.1, 200);
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(W, H);
  wrap.append(renderer.domElement);

  scene.add(new THREE.AmbientLight(0xffffff, 0.62));
  const key = new THREE.DirectionalLight(0xffd9b0, 1.15); key.position.set(9, 16, 8); scene.add(key);
  const rim = new THREE.DirectionalLight(0x3d7bff, 0.55); rim.position.set(-10, 7, -8); scene.add(rim);

  const rows = SIGNAL.rotation.slice(0, 12);
  const caps = rows.map((r) => Math.max(1, r.marketCap));
  const lo = Math.log10(Math.min.apply(null, caps)), hi = Math.log10(Math.max.apply(null, caps));
  const cols = 4, gap = 3.1, bars = [];

  rows.forEach((r, i) => {
    const x = (i % cols - (cols - 1) / 2) * gap;
    const z = (Math.floor(i / cols) - 1) * gap;
    // log scale, because sector caps span several orders of magnitude and a
    // linear axis would render everything but the largest as a flat sheet
    const norm = hi > lo ? (Math.log10(caps[i]) - lo) / (hi - lo) : 0.5;
    const h = 0.6 + norm * 8;
    const col = new THREE.Color(r.change24h > 0 ? 0x22c55e : 0xef4444);
    col.lerp(new THREE.Color(0xf97316), 0.34);
    const mat = new THREE.MeshStandardMaterial({
      color: col, roughness: 0.44, metalness: 0.22, emissive: col.clone().multiplyScalar(0.16),
    });
    const bar = new THREE.Mesh(new THREE.BoxGeometry(1.7, h, 1.7), mat);
    bar.position.set(x, h / 2, z);
    bar.userData = { row: r, target: h };
    if (!REDUCED) { bar.scale.y = 0.001; bar.position.y = 0.001; }
    scene.add(bar); bars.push(bar);
  });

  scene.add(new THREE.GridHelper(26, 13, 0x2e323d, 0x1b1e26));

  // orbit written by hand rather than pulling OrbitControls for six lines
  let ax = 0.62, ay = 0.72, dist = 24, drag = false, px = 0, py = 0;
  const place = () => {
    cam.position.set(Math.sin(ay) * Math.cos(ax) * dist, Math.sin(ax) * dist, Math.cos(ay) * Math.cos(ax) * dist);
    cam.lookAt(0, 2, 0);
  };
  place();

  const dom = renderer.domElement;
  const ray = new THREE.Raycaster(), pt = new THREE.Vector2(), tip = $('#three-tip');

  function hover(e) {
    const b = dom.getBoundingClientRect();
    pt.x = ((e.clientX - b.left) / b.width) * 2 - 1;
    pt.y = -((e.clientY - b.top) / b.height) * 2 + 1;
    ray.setFromCamera(pt, cam);
    const hit = ray.intersectObjects(bars)[0];
    if (!hit) { tip.hidden = true; return; }
    const r = hit.object.userData.row;
    tip.innerHTML = `<b>${r.name}</b>${usd(r.marketCap)} &nbsp; <span class="${cls(r.change24h)}">${pct(r.change24h)}</span> &nbsp; ${r.tokens} tokens`;
    tip.style.left = (e.clientX - b.left) + 'px';
    tip.style.top = (e.clientY - b.top) + 'px';
    tip.hidden = false;
  }

  dom.addEventListener('pointerdown', (e) => { drag = true; px = e.clientX; py = e.clientY; dom.setPointerCapture(e.pointerId); });
  dom.addEventListener('pointerup', (e) => { drag = false; try { dom.releasePointerCapture(e.pointerId); } catch {} });
  dom.addEventListener('pointerleave', () => { tip.hidden = true; });
  dom.addEventListener('pointermove', (e) => {
    if (drag) {
      ay -= (e.clientX - px) * 0.008;
      ax = Math.max(0.12, Math.min(1.35, ax + (e.clientY - py) * 0.006));
      px = e.clientX; py = e.clientY; place();
      const hint = $('#three-hint'); if (hint) hint.style.opacity = '0';
    }
    hover(e);
  });
  dom.addEventListener('wheel', (e) => {
    e.preventDefault();
    dist = Math.max(12, Math.min(44, dist + Math.sign(e.deltaY) * 1.6));
    place();
  }, { passive: false });

  // Touch: one finger orbits, two fingers pinch to zoom. Without this the only
  // way to zoom on a phone would be the page zoom, which fights the layout.
  let pinch = 0;
  const span = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  dom.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) { pinch = span(e.touches); }
  }, { passive: true });
  dom.addEventListener('touchmove', (e) => {
    if (e.touches.length === 2 && pinch) {
      e.preventDefault();
      const d = span(e.touches);
      dist = Math.max(12, Math.min(44, dist * (pinch / d)));
      pinch = d; place();
    }
  }, { passive: false });
  dom.addEventListener('touchend', () => { pinch = 0; });

  const t0 = performance.now();
  (function loop(t) {
    requestAnimationFrame(loop);
    if (!REDUCED) {
      const k = Math.min(1, (t - t0) / 1100), e = 1 - Math.pow(1 - k, 3);
      bars.forEach((b, i) => {
        const d = Math.min(1, Math.max(0, e * 1.4 - i * 0.045));
        b.scale.y = Math.max(0.001, d);
        b.position.y = (b.userData.target * d) / 2;
      });
      if (!drag) { ay += 0.0009; place(); }
    }
    renderer.render(scene, cam);
  })(performance.now());

  const resize = () => {
    const w = wrap.clientWidth, h = wrap.clientHeight;
    if (!w || !h) return;
    cam.aspect = w / h; cam.updateProjectionMatrix(); renderer.setSize(w, h);
    renderer.render(scene, cam);
  };
  addEventListener('resize', resize);
  threeRefresh = resize;

  // A lost context stops rendering silently. Say so instead of showing a blank box.
  dom.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    wrap.dataset.failed = '1';
    wrap.innerHTML = '<p class="skel" style="padding:22px;max-width:52ch">The graphics context was lost, so the 3D view stopped. The table below carries the same figures.</p>';
  });
}

/* ============================ rotation table ======================== */

function renderRotation(rows) {
  const tb = $('#rotation-table tbody'); if (!tb) return;
  tb.textContent = '';
  if (!rows || !rows.length) { tb.innerHTML = '<tr><td colspan="4" class="skel">categories unavailable</td></tr>'; return; }
  for (const r of rows) {
    const tr = el('tr');
    tr.append(el('td', null, r.name));
    tr.append(el('td', 'num', String(r.tokens)));
    tr.append(el('td', 'num', usd(r.marketCap)));
    tr.append(el('td', 'num ' + cls(r.change24h), pct(r.change24h)));
    tb.append(tr);
  }
}

/* ============================ capability ============================ */

function provenanceForEndpoint(row, evidence) {
  const list = Array.isArray(evidence) ? evidence : [];
  const hit = list.find((e) => e && endpointPath(e.endpoint) === endpointPath(row.endpoint));
  if (hit) return hit;
  if (row.lastFetchedAt == null && row.lastStatus == null) return null;
  return {
    endpoint: row.endpoint,
    method: row.method,
    status: row.lastStatus,
    fetchedAt: row.lastFetchedAt,
  };
}

let endpointsSeq = 0;
async function loadEndpointsUsed() {
  const ul = $('#endpoints-used');
  if (!ul) return;
  const seq = ++endpointsSeq;
  if (!ul.querySelector('.epitem')) {
    ul.textContent = '';
    ul.append(el('li', 'skel', 'reading the endpoint list'));
  }
  let rows = null;
  let evidence = [];
  try {
    const [listed, ev] = await Promise.all([
      fetch('api/endpoints-used').then((x) => x.json()).catch(() => null),
      fetch('api/evidence').then((x) => x.json()).catch(() => null),
    ]);
    if (seq !== endpointsSeq) return;
    rows = listed && listed.ok && Array.isArray(listed.data) ? listed.data : null;
    if (ev && Array.isArray(ev.data)) evidence = ev.data;
  } catch {
    if (seq !== endpointsSeq) return;
    rows = null;
  }
  if (seq !== endpointsSeq) return;
  ul.textContent = '';
  if (!rows) {
    ul.append(el('li', 'skel', 'offline'));
    return;
  }
  if (!rows.length) {
    ul.append(el('li', 'skel', 'none listed'));
    return;
  }
  for (const row of rows) {
    const li = el('li', 'epitem');
    const route = el('div', 'eproute');
    const method = String(row.method || '').toUpperCase();
    route.append(document.createTextNode((method ? method + ' ' : '') + (row.endpoint || '')));
    const prov = provenanceForEndpoint(row, evidence);
    if (prov) attachSource(route, prov);
    li.append(route);
    li.append(el('p', 'epfor', row.usedFor || ''));
    const status = row.status === 'not on this plan' ? 'not on this plan' : (row.status || 'used');
    li.append(el('span', 'pill ' + (status === 'used' ? 'good' : 'warn'), status));
    ul.append(li);
  }
}

function renderCapability(cap) {
  const ul = $('#cap-list'); if (!ul) return;
  ul.textContent = '';
  if (!cap || !cap.checks) { ul.append(el('li', 'skel', 'probe failed')); return; }
  const checked = new Set();
  for (const c of cap.checks) {
    checked.add(c.path);
    const li = el('li');
    const tone = c.verdict === 'ok' ? 'ok' : c.verdict === 'plan' ? 'plan' : c.verdict === 'skipped' ? 'plan' : 'bad';
    li.append(el('span', 'dot ' + tone));
    li.append(el('span', 'ep', c.method + ' ' + c.path));
    const label = c.verdict === 'ok' ? 'reachable'
      : c.verdict === 'plan' ? 'needs a paid plan'
      : c.verdict === 'skipped' ? 'not probed' : c.verdict;
    li.append(el('span', 'vd', label));
    ul.append(li);
  }
  // Keep the complete documented catalog visible, even when a route requires
  // identifiers or a paid tier and therefore is not safe to probe on page load.
  // Every unprobed row remains callable through the catalog API.
  for (const c of (cap.catalog || [])) {
    if (checked.has(c.path)) continue;
    const li = el('li');
    li.append(el('span', 'dot plan'));
    li.append(el('span', 'ep', c.method + ' ' + c.path));
    li.append(el('span', 'vd', 'catalogued · on demand'));
    ul.append(li);
  }
  const gated = (cap.gated && cap.gated.length) || 0;
  const p = $('#pill-plan');
  p.textContent = gated ? gated + (gated === 1 ? ' endpoint needs' : ' endpoints need') + ' a paid plan' : 'all endpoints reachable';
  p.className = 'pill ' + (gated ? 'warn' : 'good');
  const dl = $('#usage-stats');
  if (dl && cap.usage) {
    dl.textContent = '';
    stat(dl, 'calls this session', String(cap.usage.calls));
    stat(dl, 'credits spent', String(cap.usage.creditsUsed));
    stat(dl, 'endpoints reachable', String((cap.usable && cap.usable.length) || 0), 'up');
    stat(dl, 'catalogued on demand', String(cap.catalogTotal || (cap.catalog || []).length || 0));
    stat(dl, 'refused by plan', String(gated), gated ? 'dn' : '');
    stat(dl, 'key', cap.usage.hasKey ? 'present' : 'missing', cap.usage.hasKey ? 'up' : 'dn');
  }
}

/* ============================== boot ================================ */

async function load() {
  try {
    const r = await fetch('api/signal').then((x) => x.json());
    if (!r.ok) throw new Error(r.error || 'signal failed');
    SIGNAL = r;
    renderRegime(r.regime);
    renderBreadth(r.breadth);
    renderDivergence(r.regime, r.breadth);
    renderHighlightChains(r.chains);
    renderRotation(r.rotation);

    // The screener reuses the single listings call already made for breadth.
    const g = (r.movers && r.movers.gainers) || [], l = (r.movers && r.movers.losers) || [];
    LISTINGS = [...g, ...l].filter((v, i, a) => a.findIndex((x) => x.symbol === v.symbol) === i);
    renderScreen();
    renderTape(LISTINGS);

    $('#pill-clock').textContent = 'updated ' + new Date(r.at).toUTCString().slice(17, 25) + ' UTC';
    if (r.usage) $('#foot-usage').textContent = `${r.usage.calls} calls, ${r.usage.creditsUsed} credits, key ${r.usage.hasKey ? 'present' : 'missing'}`;
  } catch (e) {
    $('#regime-stance').textContent = 'offline';
    $('#regime-why').textContent = String(e.message);
  }
  try { renderCapability(await fetch('api/capability').then((x) => x.json())); } catch { renderCapability(null); }
  loadEndpointsUsed();
  loadWatch();

  // The 3D view needs SIGNAL, which arrives after the first paint. Someone who
  // deep links to #rotation triggers initThree before the data exists, so it
  // returns early and nothing retries. Build it once the data is actually here.
  if (location.hash.slice(1) === 'rotation') initThree();
}

$('#watch-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const v = $('#watch-input').value.trim();
  if (!v) return;
  addWatch(v); toast(v.toUpperCase() + ' added to your watchlist');
  $('#watch-input').value = '';
});
$('#chain-search').addEventListener('input', (e) => renderChainTable(e.target.value));
['#f-q', '#f-min', '#f-max', '#f-vol', '#f-sort'].forEach((s) => $(s).addEventListener('input', renderScreen));
$('#f-reset').addEventListener('click', () => {
  ['#f-q', '#f-min', '#f-max', '#f-vol'].forEach((s) => { $(s).value = ''; });
  $('#f-sort').value = 'marketCap'; renderScreen();
});
$('#pos-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const s = $('#pos-sym').value, q = $('#pos-qty').value, c = $('#pos-cost').value;
  if (!s || !q || !c) return;
  addPos(s, q, c); toast(String(s).toUpperCase() + ' added to your book');
  $('#pos-sym').value = ''; $('#pos-qty').value = ''; $('#pos-cost').value = '';
});
$('#alert-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const s = $('#al-sym').value, d = $('#al-dir').value, p = $('#al-px').value;
  if (!s || !p) return;
  addAlert(s, d, p); toast('Alert set on ' + String(s).toUpperCase());
  $('#al-sym').value = ''; $('#al-px').value = '';
});

$('#more-btn').addEventListener('click', () => {
  const sh = $('#more-sheet');
  if (sh.hidden) openSheet(); else closeSheet();
});
$('#sheet-backdrop').addEventListener('click', closeSheet);
$('#modal-x').addEventListener('click', closeModal);
$('#modal-backdrop').addEventListener('click', closeModal);
addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const src = $('#src-dialog');
  if (src && !src.hidden) return;
  closeModal();
  closeSheet();
});
initSourceDialog();

// Swipe the sheet style modal down to dismiss, as a phone user expects.
(() => {
  const m = $('#modal'); let y0 = null;
  m.addEventListener('touchstart', (e) => { if (m.scrollTop <= 0) y0 = e.touches[0].clientY; }, { passive: true });
  m.addEventListener('touchmove', (e) => {
    if (y0 == null) return;
    const dy = e.touches[0].clientY - y0;
    if (dy > 0) m.style.transform = `translateY(${dy}px)`;
  }, { passive: true });
  m.addEventListener('touchend', (e) => {
    if (y0 == null) return;
    const dy = (e.changedTouches[0].clientY - y0);
    m.style.transform = '';
    const srcOpen = $('#src-dialog') && !$('#src-dialog').hidden;
    if (dy > 90 && !srcOpen) closeModal();
    y0 = null;
  });
})();

// The ambient video is decorative, so it is only fetched when motion is welcome.
if (!REDUCED) {
  const v = $('#bgvid');
  if (v) { v.src = 'img/ambient.mp4'; v.play().catch(() => {}); }
}

show(location.hash.slice(1) || 'desk');
load();
initAsk();
setInterval(load, 5 * 60 * 1000);
