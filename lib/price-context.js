'use strict';
// Daily prices for the two deepest wrappers of one recorded asset.
// The wrappers come from the board's batched quotes call, so a chart read
// does not open a second uncached quotes request.

const cmc = require('./cmc');
const { quotedAssets } = require('./board');

function dayCount(from, to) {
  const ms = Date.parse(to) - Date.parse(from);
  const n = Math.floor(ms / 86400000) + 1;
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, 366);
}

function defaultWindow() {
  const now = Date.now();
  return {
    from: new Date(now - 30 * 86400000).toISOString(),
    to: new Date(now).toISOString(),
  };
}

function pointsOf(data, cryptoId) {
  if (!data || typeof data !== 'object') return [];
  const key = String(cryptoId);
  let node = null;
  if (Array.isArray(data)) {
    node = data.find((row) => row && String(row.id) === key) || null;
  } else if (Array.isArray(data.quotes) && (data.id == null || String(data.id) === key)) {
    node = data;
  } else if (data[key] && typeof data[key] === 'object') {
    node = data[key];
  } else {
    node = Object.values(data).find((row) => row && typeof row === 'object' && String(row.id) === key) || null;
  }
  const quotes = node && Array.isArray(node.quotes) ? node.quotes : [];
  const points = [];
  for (const q of quotes) {
    const usd = q && q.quote && (q.quote.USD || q.quote.usd);
    const price = usd && typeof usd.price === 'number' && isFinite(usd.price) ? usd.price : null;
    const t = q && q.timestamp ? Math.floor(Date.parse(q.timestamp) / 1000) : NaN;
    if (price == null || !Number.isFinite(t)) continue;
    points.push({ t, price });
  }
  points.sort((a, b) => a.t - b.t);
  return points;
}

function wrappersOf(raw) {
  return (Array.isArray(raw.tokens) ? raw.tokens : [])
    .map((t) => ({
      symbol: t.symbol || '',
      issuer: t.issuer_name || '',
      cryptoId: t.crypto_id ?? null,
      volume24h: typeof t.volume_24h === 'number' && isFinite(t.volume_24h) ? t.volume_24h : 0,
    }))
    .filter((t) => t.cryptoId != null && t.cryptoId !== '')
    .sort((a, b) => b.volume24h - a.volume24h)
    .slice(0, 2);
}

async function priceContext(rwaId, opts = {}) {
  const requested = rwaId;
  try {
    const loaded = await quotedAssets(opts.limit || 50);
    if (!loaded.ok) {
      return {
        ok: false, id: requested, name: null, verdict: loaded.verdict, msg: loaded.msg, window: null, tokens: [],
      };
    }
    const raw = loaded.rows.find((row) => String(row.rwa_id ?? row.id) === String(requested));
    if (!raw) {
      return {
        ok: false, id: requested, name: null, verdict: 'error', msg: 'asset is not in the quoted universe', window: null, tokens: [],
      };
    }
    const id = raw.rwa_id ?? raw.id;
    const name = raw.name || '';
    const window = (typeof opts.windowFor === 'function' ? opts.windowFor(id) : null) || defaultWindow();
    const picked = wrappersOf(raw);
    if (!picked.length) return { ok: true, id, name, window, tokens: [] };

    const hist = await cmc.quotesHistorical(picked.map((t) => t.cryptoId), {
      timeStart: window.from,
      timeEnd: window.to,
      count: dayCount(window.from, window.to),
      cacheKey: `priceContext:${id}`,
    });
    if (!hist.ok) {
      return {
        ok: false, id, name, verdict: hist.verdict, msg: hist.msg, window, tokens: [],
      };
    }
    return {
      ok: true,
      id,
      name,
      window,
      tokens: picked.map((t) => ({
        symbol: t.symbol,
        issuer: t.issuer,
        cryptoId: t.cryptoId,
        points: pointsOf(hist.data, t.cryptoId),
      })),
    };
  } catch (e) {
    return {
      ok: false,
      id: requested,
      name: null,
      verdict: 'error',
      msg: String(e && e.message ? e.message : e),
      window: null,
      tokens: [],
    };
  }
}

module.exports = { priceContext, pointsOf };
