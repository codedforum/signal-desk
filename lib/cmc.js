'use strict';
// CoinMarketCap client.
//
// Two things here are not decoration.
//
// CAPABILITY. The free tier answers 403 to most of the interesting endpoints, so
// every call records whether it succeeded, was refused by the plan, or failed for
// our own reasons. A panel can then ask "can I be drawn?" instead of throwing.
// The distinction matters: 403 is a plan limit, 405 means we used the wrong HTTP
// method, and 400 means we sent the wrong body. Only the first is the API's fault,
// and conflating them cost real time before this was written.
//
// BUDGET. The free plan is 15,000 credits a month and a poll loop will eat that in
// days. Every response is cached with an explicit TTL, and the credit count the API
// reports back is accumulated so spend is observable rather than a monthly surprise.

const { AsyncLocalStorage } = require('async_hooks');
// CMC_BASE_URL points the client at scripts/mock-cmc.mjs for keyless local runs and tests.
const BASE = process.env.CMC_BASE_URL || 'https://pro-api.coinmarketcap.com';
const { CATALOG, BY_PATH } = require('./cmc-catalog');
const { QUOTES_HISTORICAL } = require('./endpoints-used');

const CACHE_TTL = {
  listings: 5 * 60 * 1000,
  global: 5 * 60 * 1000,
  categories: 60 * 60 * 1000,
  feargreed: 15 * 60 * 1000,
  platforms: 24 * 60 * 60 * 1000,
  trending: 10 * 60 * 1000,
  quotes: 5 * 60 * 1000,
  rwa: 15 * 60 * 1000,
  priceContext: 60 * 60 * 1000,
};

const cache = new Map();
const state = {
  creditsUsed: 0,
  calls: 0,
  refused: new Set(),   // endpoints the plan will not serve
  lastError: null,
  startedAt: Date.now(),
};

const key = () => process.env.CMC_API_KEY || '';

// Field names that can carry a credential. Matched as a substring so api_key,
// access_token and Authorization are all dropped before anything is stored.
// Exact credential-style names only. A substring match on "token" would also drop
// tokenized_market_cap and tokens, which are the RWA figures the excerpt exists to show.
const SENSITIVE_NAME = /^(token|access_token|refresh_token|id_token|auth|key)$|api[_-]?key|secret|authorization|password/i;
const EVIDENCE_MAX = 40;
const evidenceByPath = new Map();
const traces = new AsyncLocalStorage();

function splitRequest(path) {
  const raw = String(path);
  const i = raw.indexOf('?');
  if (i === -1) return { endpoint: raw, params: '' };
  return { endpoint: raw.slice(0, i), params: scrubParams(raw.slice(i + 1)) };
}

function scrubSecret(text) {
  const secret = key();
  if (!secret || typeof text !== 'string' || !text.includes(secret)) return text;
  return text.split(secret).join('');
}

function scrubParams(qs) {
  if (!qs) return '';
  const secret = key();
  const usp = new URLSearchParams(qs);
  let dirty = false;
  for (const name of [...usp.keys()]) {
    const value = usp.get(name);
    if (SENSITIVE_NAME.test(name) || (secret && value && value.includes(secret))) {
      usp.delete(name);
      dirty = true;
    }
  }
  if (!dirty && secret && qs.includes(secret)) dirty = true;
  if (!dirty) return qs;
  return scrubSecret(usp.toString());
}

function trimNode(node, depth) {
  if (node == null || depth > 6) return node == null ? node : null;
  if (Array.isArray(node)) return node.slice(0, 3).map((item) => trimNode(item, depth + 1));
  if (typeof node === 'string') return scrubSecret(node);
  if (typeof node !== 'object') return node;
  const out = {};
  for (const [name, value] of Object.entries(node)) {
    if (SENSITIVE_NAME.test(name)) continue;
    out[name] = trimNode(value, depth + 1);
  }
  return out;
}

function makeExcerpt(body) {
  const source = body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'data')
    ? body.data
    : body;
  let text = '';
  try {
    text = JSON.stringify(trimNode(source, 0)) || '';
  } catch {
    text = '';
  }
  text = scrubSecret(text);
  return text.length > 2000 ? text.slice(0, 2000) : text;
}

function remember(meta, excerpt) {
  const stored = { ...meta };
  if (evidenceByPath.has(stored.endpoint)) evidenceByPath.delete(stored.endpoint);
  evidenceByPath.set(stored.endpoint, { meta: stored, excerpt: excerpt || '' });
  while (evidenceByPath.size > EVIDENCE_MAX) {
    const oldest = evidenceByPath.keys().next().value;
    evidenceByPath.delete(oldest);
  }
  const bag = traces.getStore();
  if (bag) bag.push({ ...stored });
}

function evidence() {
  return [...evidenceByPath.values()].map((e) => ({ ...e.meta, excerpt: scrubSecret(e.excerpt) }));
}

async function trace(fn) {
  const bag = [];
  const result = await traces.run(bag, fn);
  return { result, provenance: bag.map((m) => ({ ...m })) };
}

function cached(name) {
  const hit = cache.get(name);
  // Keys may be namespaced, for example `categories:5000`, so the TTL is looked
  // up on the prefix before the colon.
  const ttl = CACHE_TTL[name] ?? CACHE_TTL[String(name).split(':')[0]] ?? 5 * 60 * 1000;
  if (hit && Date.now() - hit.at < ttl) return hit;
  return null;
}

/**
 * One call. Never throws: callers get a shaped result and decide what to render.
 * @returns {{ok:boolean, data:any, verdict:'ok'|'plan'|'bad-request'|'wrong-method'|'error', status:number, msg:string}}
 */
function callMeta(endpoint, method, params, extra) {
  return {
    endpoint,
    method,
    params,
    fetchedAt: extra.fetchedAt,
    status: extra.status,
    verdict: extra.verdict,
    credits: extra.credits ?? null,
    cached: extra.cached,
    ageMs: extra.ageMs,
  };
}

async function call(path, { method = 'GET', body = null, name = null } = {}) {
  const { endpoint, params } = splitRequest(path);
  if (!key()) {
    const meta = callMeta(endpoint, method, params, {
      fetchedAt: new Date().toISOString(), status: 0, verdict: 'error', cached: false, ageMs: 0,
    });
    remember(meta, '');
    return { ok: false, data: null, verdict: 'error', status: 0, msg: 'CMC_API_KEY is not set', meta };
  }
  if (name) {
    const hit = cached(name);
    if (hit) {
      const ageMs = Date.now() - hit.at;
      const prior = hit.res.meta || callMeta(endpoint, method, params, {
        fetchedAt: new Date(hit.at).toISOString(),
        status: hit.res.status,
        verdict: hit.res.verdict,
        cached: true,
        ageMs,
      });
      const meta = { ...prior, cached: true, ageMs, params: prior.params || params };
      remember(meta, hit.excerpt || '');
      return { ...hit.res, cached: true, age_ms: ageMs, meta };
    }
  }

  const headers = { 'X-CMC_PRO_API_KEY': key(), accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';

  const fetchedAt = new Date().toISOString();
  let res;
  let excerpt = '';
  try {
    const r = await fetch(BASE + path, {
      method,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json().catch(() => ({}));
    const msg = j?.status?.error_message || '';
    state.calls += 1;
    if (j?.status?.credit_count) state.creditsUsed += j.status.credit_count;
    const credits = j?.status && Object.prototype.hasOwnProperty.call(j.status, 'credit_count')
      ? j.status.credit_count
      : null;

    const verdict =
      r.status === 200 ? 'ok' :
      r.status === 403 ? 'plan' :
      r.status === 405 ? 'wrong-method' :
      r.status === 400 ? 'bad-request' : 'error';

    if (verdict === 'plan') state.refused.add(path.split('?')[0]);
    if (verdict !== 'ok') state.lastError = { path, status: r.status, msg, at: Date.now() };

    const meta = callMeta(endpoint, method, params, {
      fetchedAt, status: r.status, verdict, credits, cached: false, ageMs: 0,
    });
    excerpt = makeExcerpt(j);
    res = { ok: r.status === 200, data: j.data ?? null, verdict, status: r.status, msg, meta };
  } catch (e) {
    state.lastError = { path, status: 0, msg: String(e.message), at: Date.now() };
    const meta = callMeta(endpoint, method, params, {
      fetchedAt, status: 0, verdict: 'error', cached: false, ageMs: 0,
    });
    res = { ok: false, data: null, verdict: 'error', status: 0, msg: String(e.message), meta };
  }

  remember(res.meta, excerpt);
  // Cache refusals too. Re-asking a plan-gated endpoint every poll burns nothing
  // in credits but does burn rate limit and latency for an answer that will not
  // change until the subscription does.
  if (name) cache.set(name, { at: Date.now(), res, excerpt });
  return res;
}

// Generic access to every current documented endpoint, backed by a whitelist.
// This exposes the catalog without turning Signal Desk into an arbitrary URL proxy.
async function catalogCall(path, { method = null, query = '', body = null, name = null } = {}) {
  const entry = BY_PATH.get(path);
  if (!entry) return { ok: false, data: null, verdict: 'not-catalogued', status: 404, msg: 'endpoint is not in the current CMC catalog' };
  const actual = method || entry.method;
  if (actual !== entry.method) return { ok: false, data: null, verdict: 'wrong-method', status: 405, msg: `catalog requires ${entry.method}` };
  const suffix = query ? (query.startsWith('?') ? query : `?${query}`) : '';
  return call(path + suffix, { method: actual, body, name: name || `catalog:${actual}:${path}:${query}` });
}

/* ---- the endpoints this product uses, named so the UI can cite them ---- */

const ENDPOINTS = {
  listings:   { path: '/v1/cryptocurrency/listings/latest', method: 'GET',  tier: 'basic' },
  global:     { path: '/v1/global-metrics/quotes/latest',   method: 'GET',  tier: 'basic' },
  categories: { path: '/v1/cryptocurrency/categories',      method: 'GET',  tier: 'basic' },
  feargreed:  { path: '/v3/fear-and-greed/latest',          method: 'GET',  tier: 'basic' },
  platforms:  { path: '/v1/dex/platform/list',              method: 'GET',  tier: 'basic' },
  quotes:     { path: '/v1/cryptocurrency/quotes/latest',   method: 'GET',  tier: 'basic' },
  info:       { path: '/v2/cryptocurrency/info',            method: 'GET',  tier: 'basic' },
  category:   { path: '/v1/cryptocurrency/category',        method: 'GET',  tier: 'basic' },
  trending:   { path: '/v1/cryptocurrency/trending/latest',        method: 'GET', tier: 'paid' },
  movers:     { path: '/v1/cryptocurrency/trending/gainers-losers', method: 'GET', tier: 'paid' },
  fresh:      { path: '/v1/cryptocurrency/listings/new',           method: 'GET', tier: 'paid' },
  dexGainers: { path: '/v1/dex/gainer-loser/list',                 method: 'POST', tier: 'paid' },
  dexNew:     { path: '/v1/dex/new/list',                          method: 'POST', tier: 'paid' },

  // Real world assets. A separate v5 family with its own identifier space: assets
  // carry an rwa_id, not a cryptocurrency id, and issuers are first class objects
  // with no equivalent anywhere else in the API.
  rwaMap:     { path: '/v5/real-world-assets/map',               method: 'GET', tier: 'basic' },
  rwaList:    { path: '/v5/real-world-assets/assets/list',       method: 'GET', tier: 'basic' },
  rwaInfo:    { path: '/v5/real-world-assets/info',              method: 'GET', tier: 'basic' },
  rwaQuotes:  { path: '/v5/real-world-assets/quotes/latest',     method: 'GET', tier: 'basic' },
  rwaIssuers: { path: '/v5/real-world-assets/issuers/list',      method: 'GET', tier: 'basic' },
  rwaIssuer:  { path: '/v5/real-world-assets/issuers',           method: 'GET', tier: 'basic' },
  rwaPairs:   { path: '/v5/real-world-assets/market-pairs/list', method: 'GET', tier: 'paid' },
};

// Asset types the taxonomy defines. Probed live rather than assumed: stock,
// commodity and etf return rows today, the other three answer 200 with an empty
// list, so the UI hides an empty type instead of showing a dead tab.
const RWA_TYPES = ['stock', 'commodity', 'etf', 'currency', 'government_security', 'real_estate'];

const listings = (limit = 200) =>
  call(`${ENDPOINTS.listings.path}?limit=${limit}&convert=USD&sort=market_cap&sort_dir=desc`, { name: 'listings' });

const globalMetrics = () => call(ENDPOINTS.global.path, { name: 'global' });

// The limit is part of the cache key. Without it a 200 row request and a 5000
// row request share an entry, so whichever ran first wins and the larger caller
// silently receives a truncated list. That dropped RWA sectors from nine to six.
const categories = (limit = 100) =>
  call(`${ENDPOINTS.categories.path}?limit=${limit}`, { name: `categories:${limit}` });

const fearGreed = () => call(ENDPOINTS.feargreed.path, { name: 'feargreed' });

const platforms = () => call(`${ENDPOINTS.platforms.path}?limit=500`, { name: 'platforms' });

const trending = (limit = 20) =>
  call(`${ENDPOINTS.trending.path}?limit=${limit}`, { name: 'trending' });

const movers = (limit = 20) =>
  call(`${ENDPOINTS.movers.path}?limit=${limit}`, { name: 'movers' });

// POST with a JSON body. A GET here answers 405, which reads like a broken
// endpoint and is not.
const dexGainers = (opts = {}) =>
  call(ENDPOINTS.dexGainers.path, {
    method: 'POST', name: 'dexGainers',
    body: { type: 'gainer', time_period: '24h', limit: 20, min_liquidity: 25000, ...opts },
  });

const dexNew = (opts = {}) =>
  call(ENDPOINTS.dexNew.path, {
    method: 'POST', name: 'dexNew',
    body: { time_period: '24h', limit: 20, ...opts },
  });

// Quotes for an explicit symbol list. Free tier, one credit per call regardless of
// how many symbols, so batching the watchlist into a single call matters.
const quotes = (symbols = []) => {
  const list = symbols.map((s) => String(s).trim().toUpperCase()).filter(Boolean).slice(0, 50);
  if (!list.length) return Promise.resolve({ ok: true, data: {}, verdict: 'ok', status: 200, msg: '' });
  return call(`${ENDPOINTS.quotes.path}?symbol=${encodeURIComponent(list.join(','))}&convert=USD`,
    { name: `quotes:${list.join(',')}` });
};

// Logo and description for the detail drawer.
const info = (symbols = []) => {
  const list = symbols.map((s) => String(s).trim().toUpperCase()).filter(Boolean).slice(0, 20);
  if (!list.length) return Promise.resolve({ ok: true, data: {}, verdict: 'ok', status: 200, msg: '' });
  return call(`${ENDPOINTS.info.path}?symbol=${encodeURIComponent(list.join(','))}`, { name: `info:${list.join(',')}` });
};

// One category with its constituent coins. Used for the RWA sector breakdown,
// which complements the v5 asset data: categories aggregates tokenised sectors by
// market cap, which the RWA family does not do.
const category = (id, limit = 100) =>
  call(`${ENDPOINTS.category.path}?id=${encodeURIComponent(id)}&limit=${limit}&convert=USD`, { name: `cat:${id}` });

/* ------------------------- real world assets ------------------------- */

// Every v5 response nests its rows under a named array (`rwa_assets`, `issuers`)
// and sometimes alongside paging fields, so unwrapping is done in one place.
const rwaRows = (data, keyName) => {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data[keyName])) return data[keyName];
  const first = Object.values(data).find(Array.isArray);
  return first || [];
};

const rwaAssets = ({ type = '', limit = 100, sort = 'tokenized_market_cap', dir = 'desc' } = {}) => {
  const q = new URLSearchParams({ limit: String(limit), sort, sort_dir: dir, convert: 'USD' });
  if (type) q.set('asset_type', type);
  return call(`${ENDPOINTS.rwaList.path}?${q}`, { name: `rwa:list:${type}:${limit}:${sort}:${dir}` });
};

const rwaMap = (limit = 250) =>
  call(`${ENDPOINTS.rwaMap.path}?limit=${limit}`, { name: `rwa:map:${limit}` });

const rwaInfo = (ids = []) => {
  const list = ids.map(String).filter(Boolean).slice(0, 20);
  if (!list.length) return Promise.resolve({ ok: true, data: null, verdict: 'ok', status: 200, msg: '' });
  return call(`${ENDPOINTS.rwaInfo.path}?rwa_id=${encodeURIComponent(list.join(','))}`, { name: `rwa:info:${list.join(',')}` });
};

const rwaQuotes = (ids = []) => {
  const list = ids.map(String).filter(Boolean).slice(0, 50);
  if (!list.length) return Promise.resolve({ ok: true, data: null, verdict: 'ok', status: 200, msg: '' });
  return call(`${ENDPOINTS.rwaQuotes.path}?rwa_id=${encodeURIComponent(list.join(','))}&convert=USD`, { name: `rwa:q:${list.join(',')}` });
};

const rwaIssuers = (limit = 100) =>
  call(`${ENDPOINTS.rwaIssuers.path}?limit=${limit}`, { name: `rwa:issuers:${limit}` });

const rwaIssuer = (id, limit = 100) =>
  call(`${ENDPOINTS.rwaIssuer.path}?issuer_id=${encodeURIComponent(id)}&limit=${limit}`, { name: `rwa:issuer:${id}` });

// Paid on the free key. Kept so the capability probe can report it honestly
// rather than the UI pretending the endpoint does not exist.
const rwaPairs = (id, limit = 20) =>
  call(`${ENDPOINTS.rwaPairs.path}?rwa_id=${encodeURIComponent(id)}&limit=${limit}&convert=USD`, { name: `rwa:pairs:${id}` });

// Daily closes for the wrappers behind one track-record chart.
// A time range the API rejects is asked again with count. The name is per asset
// so a second read inside the hour does not call CMC again.
async function quotesHistorical(ids, { timeStart = null, timeEnd = null, count = 30, cacheKey = null } = {}) {
  const list = [...new Set((Array.isArray(ids) ? ids : []).map((id) => String(id)).filter((id) => id && id !== 'null' && id !== 'undefined'))].slice(0, 2);
  if (!list.length) return { ok: true, data: {}, verdict: 'ok', status: 200, msg: '', meta: null };
  const base = `${QUOTES_HISTORICAL}?id=${encodeURIComponent(list.join(','))}&interval=1d&convert=USD`;
  const key = cacheKey || `priceContext:${list.join(',')}`;
  if (timeStart && timeEnd) {
    const ranged = await call(
      `${base}&time_start=${encodeURIComponent(timeStart)}&time_end=${encodeURIComponent(timeEnd)}`,
      { name: `${key}:range` },
    );
    if (ranged.ok || ranged.verdict !== 'bad-request') return ranged;
  }
  const n = Math.min(Math.max(Number(count) || 30, 1), 366);
  return call(`${base}&count=${n}`, { name: `${key}:count` });
}

const usage = () => ({
  calls: state.calls,
  creditsUsed: state.creditsUsed,
  refused: [...state.refused],
  lastError: state.lastError,
  uptimeSec: Math.round((Date.now() - state.startedAt) / 1000),
  hasKey: !!key(),
});

// Probing an endpoint means calling it the way it actually accepts. Several
// endpoints require an identifier, so a bare limit=1 comes back 400 (or CMC's
// 4002) and the capability page reports a working endpoint as broken. Each entry
// says what a minimal valid call looks like. The ones needing an id resolve it
// from a sibling list endpoint at probe time, because an id pinned here would
// rot the moment the reference asset changed.
const PROBE = {
  quotes:    () => 'symbol=BTC',
  info:      () => 'symbol=BTC',
  category:  (ids) => (ids.categoryId ? `id=${encodeURIComponent(ids.categoryId)}` : null),
  rwaInfo:   (ids) => (ids.rwaId ? `rwa_id=${encodeURIComponent(ids.rwaId)}` : null),
  rwaQuotes: (ids) => (ids.rwaId ? `rwa_id=${encodeURIComponent(ids.rwaId)}` : null),
  rwaIssuer: (ids) => (ids.issuerId ? `issuer_id=${encodeURIComponent(ids.issuerId)}` : null),
};

// Resolve the identifiers those probes need. A failure here is not an endpoint
// failure: it means the probe cannot run, which the caller reports as 'skipped'
// rather than counting it against the key.
async function probeIds() {
  const pick = async (path, keyName, ...fields) => {
    const r = await call(`${path}?limit=1`, { name: `probeid:${keyName}` });
    if (!r.ok) return null;
    const row = rwaRows(r.data, keyName)[0];
    if (!row) return null;
    for (const f of fields) if (row[f] != null) return row[f];
    return null;
  };
  const [categoryId, rwaId, issuerId] = await Promise.all([
    pick(ENDPOINTS.categories.path, 'categories', 'id'),
    pick(ENDPOINTS.rwaList.path, 'assets', 'rwa_id', 'id'),
    pick(ENDPOINTS.rwaIssuers.path, 'issuers', 'issuer_id', 'id'),
  ]);
  return { categoryId, rwaId, issuerId };
}

// The query string for a minimal valid probe, or null when a required id could
// not be resolved.
function probeQuery(name, ids) {
  const f = PROBE[name];
  return f ? f(ids || {}) : 'limit=1';
}

module.exports = {
  ENDPOINTS, CATALOG, BY_PATH, RWA_TYPES, call, catalogCall, usage, rwaRows,
  PROBE, probeIds, probeQuery, evidence, trace,
  rwaAssets, rwaMap, rwaInfo, rwaQuotes, rwaIssuers, rwaIssuer, rwaPairs, quotesHistorical,
  listings, globalMetrics, categories, fearGreed, platforms, trending, movers, dexGainers, dexNew,
  quotes, info, category,
};
