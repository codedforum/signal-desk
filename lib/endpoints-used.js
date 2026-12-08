'use strict';
// The CMC endpoints this product calls, and what each one is for.

const QUOTES_HISTORICAL = '/v3/cryptocurrency/quotes/historical';

const ROWS = [
  { endpoint: '/v1/global-metrics/quotes/latest', method: 'GET', usedFor: 'regime: total cap, dominance, 24h change', status: 'used' },
  { endpoint: '/v3/fear-and-greed/latest', method: 'GET', usedFor: 'regime: sentiment side of the divergence', status: 'used' },
  { endpoint: '/v1/cryptocurrency/listings/latest', method: 'GET', usedFor: 'breadth, median change, leaders and laggards', status: 'used' },
  { endpoint: '/v1/cryptocurrency/quotes/latest', method: 'GET', usedFor: 'symbol quotes for lookup and the watchlist', status: 'used' },
  { endpoint: '/v2/cryptocurrency/info', method: 'GET', usedFor: 'asset descriptions and the chain each wrapper lives on', status: 'used' },
  { endpoint: '/v1/cryptocurrency/categories', method: 'GET', usedFor: 'sector rotation', status: 'used' },
  { endpoint: '/v1/cryptocurrency/category', method: 'GET', usedFor: 'one tokenised sector and its coins', status: 'used' },
  { endpoint: '/v1/dex/platform/list', method: 'GET', usedFor: 'chain coverage', status: 'used' },
  { endpoint: '/v1/cryptocurrency/trending/latest', method: 'GET', usedFor: 'wider trending, when the plan allows', status: 'used' },
  { endpoint: '/v1/cryptocurrency/trending/gainers-losers', method: 'GET', usedFor: 'movers, when the plan allows', status: 'used' },
  { endpoint: '/v1/cryptocurrency/listings/new', method: 'GET', usedFor: 'new listings, when the plan allows', status: 'used' },
  { endpoint: '/v1/dex/gainer-loser/list', method: 'POST', usedFor: 'on-chain movers, when the plan allows', status: 'used' },
  { endpoint: '/v1/dex/new/list', method: 'POST', usedFor: 'new on-chain tokens, when the plan allows', status: 'used' },
  { endpoint: '/v5/real-world-assets/assets/list', method: 'GET', usedFor: 'the tokenised asset universe, by tokenised market cap', status: 'used' },
  { endpoint: '/v5/real-world-assets/map', method: 'GET', usedFor: 'asset id and type taxonomy', status: 'used' },
  { endpoint: '/v5/real-world-assets/info', method: 'GET', usedFor: 'the registrant behind a token: industry, founded, employees, SEC CIK', status: 'used' },
  { endpoint: '/v5/real-world-assets/quotes/latest', method: 'GET', usedFor: 'tokenised price and cap, plus the tokens representing the asset', status: 'used' },
  { endpoint: QUOTES_HISTORICAL, method: 'GET', usedFor: 'daily price context on the Track record chart', status: 'used' },
  { endpoint: '/v5/real-world-assets/issuers/list', method: 'GET', usedFor: 'the issuer explorer', status: 'used' },
  { endpoint: '/v5/real-world-assets/issuers', method: 'GET', usedFor: 'one issuer and everything it has tokenised', status: 'used' },
  { endpoint: '/v5/real-world-assets/market-pairs/list', method: 'GET', usedFor: 'per-asset market pairs', status: 'not on this plan' },
];

function mergeEvidence(evidenceRows) {
  const byPath = new Map((evidenceRows || []).map((row) => [row.endpoint, row]));
  return ROWS.map((row) => {
    const ev = byPath.get(row.endpoint);
    if (!ev) return { endpoint: row.endpoint, method: row.method, usedFor: row.usedFor, status: row.status };
    return {
      endpoint: row.endpoint,
      method: row.method,
      usedFor: row.usedFor,
      status: row.status,
      lastStatus: ev.status,
      lastFetchedAt: ev.fetchedAt,
    };
  });
}

module.exports = { QUOTES_HISTORICAL, ROWS, mergeEvidence };
