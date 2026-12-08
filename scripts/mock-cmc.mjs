#!/usr/bin/env node
// Synthetic CoinMarketCap stand-in for local runs without an API key.
// Serves the shapes of the v5 real world asset endpoints with invented data.
// Every name starts with "Sample" so it cannot be mistaken for live data.
//   node scripts/mock-cmc.mjs            (port 3199)
//   CMC_BASE_URL=http://127.0.0.1:3199 CMC_API_KEY=dummy PORT=3150 npm start
import http from 'node:http';

const PORT = Number(process.env.MOCK_PORT) || 3199;
const NOW = () => new Date().toISOString();

// Deterministic pseudo-random so repeated runs look the same.
let seed = 7;
const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };

const ASSETS = [
  ['Sample Chipmaker', 'SCHP', 'stock'], ['Sample Gold Trust', 'SGLD', 'etf'],
  ['Sample Cloud Corp', 'SCLD', 'stock'], ['Sample Treasury Fund', 'STRY', 'etf'],
  ['Sample Bullion', 'SBUL', 'commodity'], ['Sample Retailer', 'SRTL', 'stock'],
].map(([name, symbol, asset_type], i) => ({ rwa_id: 9001 + i, name, symbol, slug: symbol.toLowerCase(), asset_type, rwa_rank: i + 1, has_tokens: true }));

const ISSUERS = ['Sample Issuer A', 'Sample Issuer B', 'Sample Issuer C', 'Sample Issuer D'];

function assetQuote(a, i) {
  const base = 40 + i * 37;
  return {
    ...a,
    quotes: [{ symbol: 'USD', average_tokenized_price: base, tokenized_market_cap: 5e8 / (i + 1), tokenized_volume_24h: 2e6 / (i + 1), last_updated: NOW() }],
    tokens: ISSUERS.slice(0, 2 + (i % 3)).map((iss, k) => ({
      symbol: `${a.symbol}${'xon'[k % 3]}`, name: `${a.name} ${k}`, issuer_name: iss, issuer_id: `iss${k}`,
      price: +(base * (1 + (rnd() - 0.5) * 0.02)).toFixed(4), market_cap: 1e8 / (k + 1), volume_24h: 4e5 / (k + 1), crypto_id: 90000 + i * 10 + k,
    })),
  };
}

const ok = (data) => ({ data, status: { timestamp: NOW(), error_code: 0, error_message: null, credit_count: 1 } });

// One price per UTC day. The day number and the crypto id fix the price, so the
// series does not move between runs or between requests.
function dailyQuotes(id, startMs, endMs) {
  const n = Number(id) || 0;
  const base = 20 + (Math.abs(n) % 50);
  const startDay = Date.UTC(new Date(startMs).getUTCFullYear(), new Date(startMs).getUTCMonth(), new Date(startMs).getUTCDate());
  const endDay = Date.UTC(new Date(endMs).getUTCFullYear(), new Date(endMs).getUTCMonth(), new Date(endMs).getUTCDate());
  const quotes = [];
  for (let t = startDay; t <= endDay && quotes.length < 400; t += 86400000) {
    const day = Math.floor(t / 86400000);
    const price = +((base + ((day + n) % 30) * 0.1).toFixed(4));
    quotes.push({ timestamp: new Date(t).toISOString(), quote: { USD: { price } } });
  }
  return quotes;
}

function route(path, q) {
  if (path === '/v5/real-world-assets/assets/list') return ok(ASSETS.map((a, i) => assetQuote(a, i)));
  if (path === '/v5/real-world-assets/quotes/latest') {
    const ids = (q.get('rwa_id') || '').split(',').map(Number);
    return ok(ASSETS.map((a, i) => assetQuote(a, i)).filter((a) => !ids.length || ids.includes(a.rwa_id)));
  }
  if (path === '/v5/real-world-assets/map') return ok(ASSETS.map(({ rwa_id, name, symbol, asset_type }) => ({ rwa_id, name, symbol, asset_type })));
  if (path === '/v5/real-world-assets/info') return ok(ASSETS.map((a) => ({ ...a, about: { description: 'Synthetic sample record.' } })));
  if (path === '/v5/real-world-assets/issuers/list') return ok(ISSUERS.map((name, i) => ({ id: `iss${i}`, name, token_count: 10 + i })));
  if (path === '/v1/dex/platform/list') return ok([]);
  if (path === '/v3/cryptocurrency/quotes/historical') {
    const ids = (q.get('id') || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!ids.length) {
      return { _http: 400, status: { timestamp: NOW(), error_code: 400, error_message: 'id is required', credit_count: 0 } };
    }
    const startRaw = q.get('time_start');
    const endRaw = q.get('time_end');
    let startMs;
    let endMs;
    if (startRaw || endRaw) {
      startMs = Date.parse(startRaw || '');
      endMs = Date.parse(endRaw || '');
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
        return { _http: 400, status: { timestamp: NOW(), error_code: 400, error_message: 'time range not accepted', credit_count: 0 } };
      }
    } else {
      const count = Math.max(1, Math.min(Number(q.get('count')) || 30, 120));
      const today = new Date();
      endMs = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
      startMs = endMs - (count - 1) * 86400000;
    }
    const data = {};
    for (const id of ids) data[id] = { id: Number(id), quotes: dailyQuotes(id, startMs, endMs) };
    return ok(data);
  }
  return null;
}

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const body = route(u.pathname, u.searchParams);
  res.setHeader('content-type', 'application/json');
  if (!body) { res.statusCode = 403; return res.end(JSON.stringify({ status: { error_code: 1006, error_message: 'Not served by the sample mock.' } })); }
  if (body._http) {
    res.statusCode = body._http;
    const { _http, ...rest } = body;
    return res.end(JSON.stringify(rest));
  }
  res.end(JSON.stringify(body));
}).listen(PORT, '127.0.0.1', () => console.log(`mock cmc on ${PORT}`));
