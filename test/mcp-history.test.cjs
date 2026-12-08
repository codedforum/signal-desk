'use strict';
// Calls the MCP history handlers directly. The fixture flag is read when the
// server module loads, and stdio must stay off so this file can exit.

process.env.TRACK_RECORD_FIXTURE = '1';
process.env.CMC_API_KEY = 'dummy-mcp-history';

let fetches = 0;
global.fetch = async () => {
  fetches += 1;
  throw new Error('fixture history must not call CMC');
};

const listenersBefore = process.stdin.listenerCount('data');
const { runTool, TOOLS, rwaSpreadHistory, rwaProvenance } = require('../mcp/server.js');
const trackrecord = require('../lib/trackrecord.js');
const backtestLib = require('../lib/backtest.js');

let fail = 0;
const ok = (c, m) => { if (!c) { console.log('  FAIL ' + m); fail++; } else console.log('  ok   ' + m); };

const ALLOWED = ['endpoint', 'method', 'params', 'fetchedAt', 'status', 'credits', 'cached'];

(async () => {
  try {
    ok(process.stdin.listenerCount('data') === listenersBefore, 'requiring the server does not start stdio');
    ok(TOOLS.length === 12, 'twelve tools are registered');
    ok(TOOLS.some((t) => t.name === 'rwa_spread_history'), 'rwa_spread_history is listed');
    ok(TOOLS.some((t) => t.name === 'rwa_provenance'), 'rwa_provenance is listed');

    const row = await rwaSpreadHistory({ id: '9001' });
    ok(row && row.synthetic === true, 'fixture result is flagged synthetic');
    ok(row.banner === trackrecord.BANNER, 'synthetic banner is the sample banner');
    ok(row.source === trackrecord.SOURCE, 'source is the recorder source');
    ok(row.source.includes('/v5/real-world-assets/assets/list'), 'source names the asset list endpoint');
    ok(row.source.includes('/v5/real-world-assets/quotes/latest'), 'source names the quotes endpoint');
    ok(row.caveat === backtestLib.CAVEAT, 'caveat says the figure is descriptive, not advice');
    ok(row.id === 9001 && row.symbol === 'SCHP' && row.name === 'Sample Chipmaker', 'id 9001 is the sample chipmaker');
    ok(row.summary && row.summary.readings > 100, 'summary has readings');
    ok(typeof row.summary.spanDays === 'number' && row.summary.spanDays > 1, 'summary has a span');
    ok(typeof row.summary.coverage === 'number', 'summary has coverage');
    ok(Array.isArray(row.summary.gaps), 'summary has gaps');
    ok(row.latest && typeof row.latest.weightedSpreadBps === 'number', 'latest weighted spread is a number');
    ok(typeof row.latest.percentile === 'number', 'percentile is set against the recorded history');
    ok(typeof row.latest.band === 'string' && row.latest.band.length > 0, 'band is set against the recorded history');
    const hours = (row.backtest && row.backtest.horizons || []).map((h) => h.hours).join(',');
    ok(hours === '1,6,24', 'backtest hit rates are at 1h, 6h and 24h');
    ok(row.backtest.horizons.every((h) => 'hitRate' in h), 'each horizon carries a hit rate');
    ok(!JSON.stringify(row).includes('\u2014'), 'history result has no em dash');

    const bySymbol = await rwaSpreadHistory({ symbol: 'schp' });
    ok(bySymbol.id === 9001 && bySymbol.synthetic === true, 'symbol SCHP resolves on the fixture');
    ok(bySymbol.latest.weightedSpreadBps === row.latest.weightedSpreadBps, 'symbol and id read the same series');

    const viaTool = await runTool('rwa_spread_history', { id: 9001 });
    ok(viaTool.id === 9001 && viaTool.synthetic === true, 'runTool dispatches rwa_spread_history');

    const missing = await rwaSpreadHistory({});
    ok(missing.error && missing.synthetic === true && missing.source && missing.caveat, 'a missing asset still carries source, caveat and the synthetic flag');

    ok(fetches === 0, 'the fixture history path does not call CMC');

    let provFetches = 0;
    global.fetch = async () => {
      provFetches += 1;
      return {
        status: 200,
        json: async () => ({ status: { error_code: 0, error_message: null, credit_count: 3 }, data: { sample: true } }),
      };
    };
    const cmc = require('../lib/cmc.js');
    await cmc.call('/v5/real-world-assets/quotes/latest?rwa_id=9001&convert=USD', { name: 'mcp-history-prov' });
    const prov = await rwaProvenance();
    ok(Array.isArray(prov), 'provenance returns the trimmed evidence list');
    ok(provFetches === 1, 'provenance reads the log and does not call CMC again');
    const hit = prov.find((e) => e.endpoint === '/v5/real-world-assets/quotes/latest');
    ok(hit && hit.method === 'GET' && hit.status === 200 && hit.credits === 3 && hit.cached === false, 'the recorded call keeps method, status, credits and cached');
    ok(hit && typeof hit.fetchedAt === 'string' && !Number.isNaN(Date.parse(hit.fetchedAt)), 'fetchedAt is a time');
    ok(hit && String(hit.params).includes('rwa_id=9001'), 'params keep the query');
    ok(prov.every((e) => {
      const keys = Object.keys(e);
      return keys.length === ALLOWED.length && ALLOWED.every((k) => keys.includes(k));
    }), 'each row is only endpoint, method, params, fetchedAt, status, credits, cached');
    ok(prov.every((e) => !('excerpt' in e) && !('verdict' in e) && !('ageMs' in e)), 'excerpt, verdict and age are dropped');
    const viaProv = await runTool('rwa_provenance', {});
    ok(Array.isArray(viaProv) && viaProv.length === prov.length, 'runTool dispatches rwa_provenance');
  } catch (e) {
    console.log('  FAIL ' + (e && e.message ? e.message : e));
    fail++;
  }
  console.log(fail ? `\n${fail} FAILED` : '\nall passed');
  process.exit(fail ? 1 : 0);
})();
