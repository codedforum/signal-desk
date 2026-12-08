'use strict';
// Provenance on the CMC client. Fetch is stubbed and the key is a dummy that
// exists only in this process, so nothing here touches the network or a real key.

process.env.CMC_API_KEY = 'dummy-provenance-key';

const cmc = require('../lib/cmc.js');

let fail = 0;
let fetches = 0;
const ok = (c, m) => { if (!c) { console.log('  FAIL ' + m); fail++; } else console.log('  ok   ' + m); };
const SECRET = process.env.CMC_API_KEY;

global.fetch = async (url) => {
  fetches += 1;
  const u = String(url);
  let data;
  if (u.includes('global-metrics')) {
    data = {
      total_size: 9,
      secret: 'hide-secret',
      api_key: SECRET,
      token: 'hide-token',
      authorization: 'hide-auth',
      rwa_assets: [
        { id: 'row1', name: 'alpha' },
        { id: 'row2', name: 'beta' },
        { id: 'row3', name: 'gamma' },
        { id: 'row4-should-drop', name: 'delta' },
      ],
    };
  } else if (u.includes('listings/latest')) {
    data = [{ id: 'keep-1', secret: 'hide-secret', api_key: SECRET, note: 'Q'.repeat(5000) }];
  } else {
    data = [
      { id: 'q1', name: 'alpha', secret: 'hide-secret', tokenized_market_cap: 123456, tokens: [{ symbol: 'TKN' }] },
      { id: 'q2', name: 'beta', token: 'hide-token' },
      { id: 'q3', name: 'gamma', authorization: 'hide-auth' },
      { id: 'q4-drop', name: 'delta', },
    ];
  }
  return {
    status: 200,
    json: async () => ({ status: { error_code: 0, error_message: null, credit_count: 2 }, data }),
  };
};

(async () => {
  const quotesPath = '/v1/cryptocurrency/quotes/latest?symbol=BTC&convert=USD';
  const first = await cmc.call(quotesPath, { name: 'prov:quotes' });
  ok(first.meta && first.meta.endpoint === '/v1/cryptocurrency/quotes/latest', 'meta.endpoint is the path without the query');
  ok(first.meta && typeof first.meta.fetchedAt === 'string' && !Number.isNaN(Date.parse(first.meta.fetchedAt)), 'meta.fetchedAt is an ISO time');
  ok(first.meta && first.meta.method === 'GET', 'meta.method is the call method');
  ok(first.meta && first.meta.status === 200 && first.meta.verdict === 'ok', 'meta carries status and verdict');
  ok(first.meta && first.meta.credits === 2, 'meta.credits is status.credit_count');
  ok(first.meta && first.meta.cached === false, 'a fresh call is not cached');
  ok(first.meta && !String(first.meta.params).includes(SECRET), 'params never contain the api key');
  ok(first.meta && first.meta.params.includes('symbol=BTC') && first.meta.params.includes('convert=USD'), 'params keep the real query');

  const quoteEv = cmc.evidence().find((e) => e.endpoint === '/v1/cryptocurrency/quotes/latest');
  ok(quoteEv && quoteEv.excerpt.includes('q1') && quoteEv.excerpt.includes('q3') && !quoteEv.excerpt.includes('q4-drop'), 'excerpt keeps the first 3 items of a data array');
  ok(quoteEv && !quoteEv.excerpt.includes('hide-secret') && !quoteEv.excerpt.includes('hide-token') && !quoteEv.excerpt.includes('hide-auth'), 'excerpt strips secret-named fields');
  ok(quoteEv && !quoteEv.excerpt.includes(SECRET), 'excerpt does not contain the api key');

  const poisoned = '/v1/cryptocurrency/listings/latest?limit=1&convert=USD&CMC_API_KEY=' + encodeURIComponent(SECRET);
  const listed = await cmc.call(poisoned, { name: 'prov:listings' });
  ok(listed.meta && !String(listed.meta.params).includes(SECRET), 'a key placed in the query is stripped from params');
  const listedEv = cmc.evidence().find((e) => e.endpoint === '/v1/cryptocurrency/listings/latest');
  ok(listedEv && typeof listedEv.excerpt === 'string' && listedEv.excerpt.length <= 2000, 'excerpt is capped at 2000 characters');
  ok(quoteEv && quoteEv.excerpt.includes('tokenized_market_cap') && quoteEv.excerpt.includes('"tokens"'), 'tokenised RWA fields are not mistaken for credentials');
  ok(listedEv && listedEv.excerpt.includes('keep-1') && !listedEv.excerpt.includes('hide-secret') && !listedEv.excerpt.includes(SECRET), 'a capped excerpt still drops secret-named fields');

  const global = await cmc.call('/v1/global-metrics/quotes/latest?convert=USD', { name: 'prov:global' });
  const globalEv = cmc.evidence().find((e) => e.endpoint === global.meta.endpoint);
  ok(global.meta && global.meta.endpoint === '/v1/global-metrics/quotes/latest', 'an object response records its endpoint');
  ok(globalEv && globalEv.excerpt.includes('row1') && globalEv.excerpt.includes('total_size') && !globalEv.excerpt.includes('row4-should-drop'), 'an object excerpt cuts nested arrays to 3 items');
  ok(globalEv && !globalEv.excerpt.includes('hide-secret') && !globalEv.excerpt.includes('hide-token') && !globalEv.excerpt.includes('hide-auth') && !globalEv.excerpt.includes(SECRET), 'an object excerpt strips secret-named fields');

  const before = fetches;
  const again = await cmc.call(quotesPath, { name: 'prov:quotes' });
  ok(fetches === before, 'a cached call does not fetch again');
  ok(again.cached === true && again.meta && again.meta.cached === true, 'a cached call is marked cached');
  ok(again.meta && again.meta.fetchedAt === first.meta.fetchedAt, 'a cached call keeps the original fetchedAt');
  ok(again.meta && typeof again.meta.ageMs === 'number' && again.meta.ageMs >= 0, 'a cached call reports ageMs');
  const cachedEv = cmc.evidence().find((e) => e.endpoint === '/v1/cryptocurrency/quotes/latest');
  ok(cachedEv && cachedEv.cached === true && cachedEv.fetchedAt === first.meta.fetchedAt, 'evidence keeps the original fetchedAt on a cached hit');

  for (let i = 0; i < 45; i++) {
    await cmc.call('/v1/extra/item-' + i + '?n=' + i, { name: 'prov:extra:' + i });
  }
  ok(cmc.evidence().length <= 40, 'evidence keeps at most 40 endpoints');

  console.log(fail ? '\n' + fail + ' FAILED' : '\nall passed');
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.log('  FAIL threw ' + (e && e.message ? e.message : 'error'));
  process.exit(1);
});
