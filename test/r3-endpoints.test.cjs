'use strict';
// Token depth, price context, and the endpoints-used list.
// The CMC stand-in is scripts/mock-cmc.mjs, so this runs without a key.

const { spawn } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');

const MOCK_PORT = 25000 + (process.pid % 10000);
const tmp = path.join(os.tmpdir(), `cmc-signal-r3-${process.pid}`);
process.env.CMC_API_KEY = 'dummy-r3';
process.env.CMC_BASE_URL = `http://127.0.0.1:${MOCK_PORT}`;
process.env.HISTORY_FILE = path.join(tmp, 'spread-history.jsonl');
process.env.PLATFORM_FILE = path.join(tmp, 'platforms.json');
process.env.RECORD_SPREADS = 'off';
delete process.env.TRACK_RECORD_FIXTURE;

const nativeFetch = global.fetch;
const mockUrls = [];
global.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith(process.env.CMC_BASE_URL)) mockUrls.push(u.split('?')[0] + (u.includes('?') ? '?' + u.slice(u.indexOf('?') + 1) : ''));
  return nativeFetch(url, opts);
};

let fail = 0;
const ok = (c, m) => { if (!c) { console.log('  FAIL ' + m); fail++; } else console.log('  ok   ' + m); };

function midnightIso(sec) {
  const d = new Date(sec * 1000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
}

function endOfDayIso(sec) {
  const d = new Date(sec * 1000);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return new Date(start + 86400000 - 1000).toISOString();
}

function oneDecimal(n) {
  return typeof n === 'number' && isFinite(n) && Math.abs(n * 10 - Math.round(n * 10)) < 1e-6;
}

(async () => {
  let server = null;
  let mock = null;
  let sample = null;
  try {
    mock = spawn(process.execPath, [path.join(__dirname, '../scripts/mock-cmc.mjs')], {
      cwd: path.join(__dirname, '..'),
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        MOCK_PORT: String(MOCK_PORT),
      },
      stdio: 'ignore',
    });
    const health = `http://127.0.0.1:${MOCK_PORT}/v5/real-world-assets/map`;
    let up = false;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await nativeFetch(health);
        if (r.status === 200) { up = true; break; }
      } catch { /* the mock is still binding */ }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!up) throw new Error('sample mock did not start');

    const { app } = require('../server.js');
    const cmc = require('../lib/cmc.js');
    const history = require('../lib/history.js');
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const port = server.address().port;
    const get = async (p) => {
      const r = await nativeFetch(`http://127.0.0.1:${port}${p}`);
      const text = await r.text();
      let body = null;
      try { body = JSON.parse(text); } catch { body = null; }
      return { status: r.status, body };
    };

    const t0 = Math.floor(Date.now() / 1000) - 5 * 86400;
    const hist = new history.SpreadHistory(process.env.HISTORY_FILE);
    hist.append([{ id: 9003, weightedSpreadBps: 10, tradableSpreadBps: 12, vwap: 1, concentration: 0.5 }], t0);
    hist.append([{ id: 9003, weightedSpreadBps: 11, tradableSpreadBps: 13, vwap: 1, concentration: 0.5 }], t0 + 4 * 86400);

    console.log('endpoints before any call:');
    const early = await get('/api/endpoints-used');
    ok(early.status === 200 && early.body && early.body.ok === true && Array.isArray(early.body.data), 'the list route answers');
    const earlyRows = early.body.data;
    const histRow = earlyRows.find((r) => r.endpoint === '/v3/cryptocurrency/quotes/historical');
    const pairsRow = earlyRows.find((r) => r.endpoint === '/v5/real-world-assets/market-pairs/list');
    ok(histRow && histRow.method === 'GET' && histRow.status === 'used', 'historical quotes are listed as used');
    ok(histRow && histRow.usedFor === 'daily price context on the Track record chart', 'historical usedFor names the chart');
    ok(histRow && !Object.prototype.hasOwnProperty.call(histRow, 'lastStatus'), 'lastStatus waits until the endpoint has been called');
    ok(pairsRow && pairsRow.status === 'not on this plan', 'market pairs are marked not on this plan');
    ok(!earlyRows.some((r) => String(r.endpoint).includes('/exchange/')), 'exchange endpoints are not listed');
    ok(earlyRows.filter((r) => String(r.endpoint).includes('market-pairs')).length === 1, 'only the rwa market-pairs endpoint is listed');
    ok(earlyRows.every((r) => r.status === 'used' || r.status === 'not on this plan'), 'every status is used or not on this plan');
    ok(earlyRows.every((r) => r.endpoint && r.method && r.usedFor), 'every row names endpoint, method and usedFor');

    console.log('token depth on spread rows:');
    const spreads = await get('/api/rwa/spreads?limit=50');
    const data = spreads.body && spreads.body.data;
    ok(spreads.status === 200 && spreads.body && spreads.body.ok === true && Array.isArray(data) && data.length > 0, 'the spreads route ranks the mock universe');
    const keep = ['id', 'symbol', 'name', 'type', 'reference', 'tokenizedVolume24h', 'wrappers', 'tradable', 'offScale', 'spreadBps', 'tradableSpreadBps', 'weightedSpreadBps', 'vwap', 'liquidVolume', 'concentration', 'cheapest', 'dearest', 'sameChain', 'bothPublic', 'bridge', 'history', 'tokens'];
    const first = data[0];
    ok(keep.every((k) => Object.prototype.hasOwnProperty.call(first, k)), 'existing spread fields stay, with tokens added');
    ok(data.every((row, i) => i === 0 || data[i - 1].weightedSpreadBps >= row.weightedSpreadBps), 'rows stay ordered by weighted spread');
    ok(data.every((row) => Array.isArray(row.tokens) && row.tokens.length >= 2), 'each ranked row lists its wrappers');
    ok(data.every((row) => row.tokens.every((t, i) => i === 0 || row.tokens[i - 1].volume24h >= t.volume24h)), 'wrappers sort by volume descending');
    ok(data.every((row) => {
      const sum = row.tokens.reduce((s, t) => s + t.volumeShare, 0);
      return row.tokens.every((t) => t.volumeShare >= 0 && t.volumeShare <= 1) && Math.abs(sum - 1) < 1e-9;
    }), 'volume shares are fractions of token volume and sum to 1');
    ok(data.every((row) => row.tokens.every((t) => oneDecimal(t.premiumBps) && 'chain' in t && 'issuer' in t && 'symbol' in t && 'price' in t && 'volume24h' in t)), 'each wrapper has the depth fields, and premium is one decimal');

    const schp = data.find((row) => row.symbol === 'SCHP');
    ok(schp && schp.tokens.length === 2, 'SCHP lists both wrappers');
    ok(schp && schp.tokens[0].volume24h === 400000 && schp.tokens[1].volume24h === 200000, 'SCHP wrappers are deepest first');
    ok(schp && schp.tokens[0].symbol === 'SCHPx' && schp.tokens[0].issuer === 'Sample Issuer A', 'the deepest wrapper keeps symbol and issuer');
    ok(schp && Math.abs(schp.tokens[0].volumeShare - (400000 / 600000)) < 1e-9, 'SCHP share is that wrapper over both');
    ok(schp && schp.tokens[0].chain === null, 'chain is null until a platform is known');
    const expectPrem = Math.round(((schp.tokens[0].price - schp.vwap) / schp.vwap) * 10000 * 10) / 10;
    ok(schp && schp.tokens[0].premiumBps === expectPrem, 'premium is basis points versus the row vwap');
    ok(schp && schp.cheapest && schp.dearest && typeof schp.spreadBps === 'number' && typeof schp.vwap === 'number', 'cheapest, dearest, spread and vwap are unchanged');

    const scld = data.find((row) => row.symbol === 'SCLD');
    ok(scld && scld.tokens.length === 4, 'SCLD keeps every wrapper, including the thinner ones');
    ok(scld && scld.tokens[0].volume24h > scld.tokens[1].volume24h && scld.tokens[1].volume24h > scld.tokens[2].volume24h, 'SCLD order follows volume');

    console.log('price context:');
    const beforeCtx = mockUrls.length;
    const ctxRes = await get('/api/rwa/price-context/9003');
    const ctx = ctxRes.body;
    sample = ctx;
    const added = mockUrls.slice(beforeCtx);
    ok(ctxRes.status === 200 && ctx && ctx.ok === true, 'price context answers ok');
    ok(ctx && ctx.id === 9003 && ctx.name === 'Sample Cloud Corp', 'the asset id and name come from the quotes batch');
    ok(ctx && ctx.window && ctx.window.from === midnightIso(t0) && ctx.window.to === endOfDayIso(t0 + 4 * 86400), 'the window covers the recorded readings');
    ok(ctx && Array.isArray(ctx.tokens) && ctx.tokens.length === 2, 'only the two deepest wrappers are charted');
    ok(ctx && ctx.tokens[0].symbol === 'SCLDx' && ctx.tokens[0].issuer === 'Sample Issuer A' && ctx.tokens[0].cryptoId === 90020, 'the deepest wrapper is first');
    ok(ctx && ctx.tokens[1].cryptoId === 90021 && ctx.tokens[1].symbol === 'SCLDo', 'the second wrapper is the next by volume');
    const spanDays = ctx ? Math.floor((Date.parse(ctx.window.to) - Date.parse(ctx.window.from)) / 86400000) + 1 : 0;
    ok(ctx && ctx.tokens.every((t) => t.points.length === spanDays), 'each series has one point per day in the window');
    ok(ctx && ctx.tokens.every((t) => t.points.every((p, i) => typeof p.t === 'number' && typeof p.price === 'number' && (i === 0 || p.t > t.points[i - 1].t))), 'points are unix seconds, ascending');
    const n = 90020;
    const base = 20 + (n % 50);
    const day = Math.floor(ctx.tokens[0].points[0].t / 86400);
    const expectPrice = +((base + ((day + n) % 30) * 0.1).toFixed(4));
    ok(ctx.tokens[0].points[0].price === expectPrice && ctx.tokens[0].points[0].t * 1000 === Date.parse(ctx.window.from), 'the first close matches the mock and the window start');
    ok(added.length === 1 && added[0].includes('/v3/cryptocurrency/quotes/historical'), 'the quotes batch is reused, and history is one new call');
    const meta = (ctx.provenance || []).find((p) => p.endpoint === '/v3/cryptocurrency/quotes/historical');
    const q = meta ? new URLSearchParams(meta.params) : null;
    ok(meta && meta.method === 'GET' && meta.status === 200 && meta.verdict === 'ok' && meta.cached === false, 'provenance records the historical call');
    ok(q && q.get('interval') === '1d' && q.get('id') === '90020,90021', 'both crypto ids go in one daily request');
    ok(q && q.get('time_start') === ctx.window.from && q.get('time_end') === ctx.window.to, 'the request uses the recorded window');

    console.log('cache:');
    const mark = mockUrls.length;
    const againRes = await get('/api/rwa/price-context/9003');
    const again = againRes.body;
    ok(mockUrls.length === mark, 'the second price-context call makes no new mock request');
    const againMeta = (again.provenance || []).find((p) => p.endpoint === '/v3/cryptocurrency/quotes/historical');
    ok(again && again.ok === true && again.tokens.length === 2 && again.tokens[0].points.length === ctx.tokens[0].points.length, 'the cached response keeps the series');
    ok(againMeta && againMeta.cached === true, 'the cached historical call is marked cached');

    console.log('endpoints after the calls:');
    const later = await get('/api/endpoints-used');
    const laterHist = later.body.data.find((r) => r.endpoint === '/v3/cryptocurrency/quotes/historical');
    const laterQuotes = later.body.data.find((r) => r.endpoint === '/v5/real-world-assets/quotes/latest');
    ok(laterHist && laterHist.lastStatus === 200 && typeof laterHist.lastFetchedAt === 'string', 'evidence fills lastStatus and lastFetchedAt');
    ok(laterQuotes && laterQuotes.lastStatus === 200 && typeof laterQuotes.lastFetchedAt === 'string', 'quotes latest is merged from evidence too');
    ok(later.body.data.find((r) => r.endpoint === '/v5/real-world-assets/market-pairs/list').status === 'not on this plan', 'market pairs stay not on this plan');

    const miss = await get('/api/rwa/price-context/424242');
    ok(miss.status === 200 && miss.body && miss.body.ok === false && Array.isArray(miss.body.tokens) && miss.body.tokens.length === 0, 'an unknown asset returns ok false and no tokens');

    console.log('range refused, then count:');
    const beforeFallback = mockUrls.length;
    const counted = await cmc.quotesHistorical([90020], {
      timeStart: 'not-a-date',
      timeEnd: 'also-not',
      count: 4,
      cacheKey: 'priceContext:fallback',
    });
    const fallbackUrls = mockUrls.slice(beforeFallback);
    ok(counted.ok === true && counted.data && counted.data['90020'] && counted.data['90020'].quotes.length === 4, 'a rejected range is retried with count');
    ok(fallbackUrls.some((u) => u.includes('time_start')) && fallbackUrls.some((u) => u.includes('count=4')), 'the range is attempted, then count');
    const mid = mockUrls.length;
    await cmc.quotesHistorical([90020], {
      timeStart: 'not-a-date',
      timeEnd: 'also-not',
      count: 4,
      cacheKey: 'priceContext:fallback',
    });
    ok(mockUrls.length === mid, 'the retried historical call is cached too');

    const src = fs.readFileSync(path.join(__dirname, '../lib/cmc.js'), 'utf8');
    ok(src.includes('priceContext: 60 * 60 * 1000'), 'the price context cache ttl is 60 minutes');

    const orig = cmc.quotesHistorical;
    cmc.quotesHistorical = async () => ({
      ok: false, data: null, verdict: 'plan', status: 403, msg: 'refused', meta: null,
    });
    const refused = await get('/api/rwa/price-context/9003');
    ok(refused.status === 200 && refused.body && refused.body.ok === false && refused.body.verdict === 'plan' && refused.body.tokens.length === 0, 'a refused historical call returns ok false and an empty tokens array');
    cmc.quotesHistorical = async () => { throw new Error('boom'); };
    const blew = await get('/api/rwa/price-context/9001');
    ok(blew.status === 200 && blew.body && blew.body.ok === false && Array.isArray(blew.body.tokens) && blew.body.tokens.length === 0, 'a historical failure does not throw');
    cmc.quotesHistorical = orig;
  } catch (e) {
    console.log('  FAIL ' + (e && e.message ? e.message : 'error'));
    fail++;
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (mock && !mock.killed) mock.kill('SIGTERM');
  }

  if (sample) {
    console.log('PRICE_CONTEXT_SAMPLE');
    console.log(JSON.stringify(sample));
  }
  console.log(fail ? '\n' + fail + ' FAILED' : '\nall passed');
  process.exit(fail ? 1 : 0);
})();
