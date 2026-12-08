'use strict';
// The dislocation board, shared by the HTTP route, the snapshot recorder and
// the MCP server, so an agent and a browser answer the same question the same
// way. Building it twice is how the two drift apart.

const cmc = require('./cmc');
const { wrapperSpread } = require('./spread');
const { platformOf } = require('./platform');

const num = (v) => (v == null || v === '' ? null : Number(v));

// v5 returns quotes as an ARRAY of per-currency objects keyed by a `symbol`
// field, not as an object keyed by currency the way v1 and v2 do. Reading it
// like a v1 quote yields undefined for every number with no error anywhere.
const usdQuote = (a) => {
  const arr = a && a.quotes;
  if (Array.isArray(arr)) return arr.find((q) => (q.symbol || '').toUpperCase() === 'USD') || arr[0] || {};
  if (arr && typeof arr === 'object') return arr.USD || arr.usd || {};
  return {};
};



// One tokenised asset row, flattened. The v5 quote nests under quotes.USD and
// carries tokenized_market_cap, which is the number that matters here: the value
// actually on chain, not the market cap of the underlying company.
function rwaAssetRow(a) {
  const q = usdQuote(a);
  return {
    id: a.rwa_id ?? a.id,
    symbol: a.symbol || '',
    name: a.name || '',
    slug: a.slug || '',
    type: a.asset_type || '',
    rank: a.rwa_rank ?? null,
    hasTokens: a.has_tokens ?? null,
    price: num(q.average_tokenized_price ?? a.average_tokenized_price),
    tokenizedMarketCap: num(q.tokenized_market_cap ?? a.tokenized_market_cap),
    tokenizedVolume24h: num(q.tokenized_volume_24h ?? a.tokenized_volume_24h),
    lastUpdated: a.last_updated || q.last_updated || null,
  };
}

// Attaches the network each wrapper lives on, when a resolved platform map is
// supplied. Without one every wrapper simply reports an unknown chain, which is
// honest and keeps the board working when the lookup is unavailable.
function withChains(tokens, platforms) {
  return tokens.map((t) => {
    const rec = platforms ? platforms.get(t.cryptoId) : null;
    const p = platformOf(rec, t.issuer);
    return { ...t, chain: p.chain, chainSymbol: p.chainSymbol, publicChain: p.publicChain };
  });
}

const BRIDGE_KEYS = {
  'same-chain': 'sameChain',
  'cross-chain': 'crossChain',
  'closed-venue': 'closedVenue',
  unknown: 'unknown',
};

function chainName(side) {
  if (!side || side.chain == null) return null;
  const name = String(side.chain).trim();
  return name || null;
}

function unresolvedText(cheap, dear) {
  if (!cheap && !dear) return 'The cheap side chain and the dear side chain are both unresolved.';
  if (!cheap) return `The cheap side chain is unresolved and the dear side is on ${dear}.`;
  return `The cheap side is on ${cheap} and the dear side chain is unresolved.`;
}

// Missing chain stays unknown. A named non-public chain is a closed venue,
// including when both sides share that name.
function bridgeOf(cheapest, dearest) {
  const cheap = chainName(cheapest);
  const dear = chainName(dearest);
  if (!cheap || !dear) return { verdict: 'unknown', text: unresolvedText(cheap, dear) };
  if (!cheapest.publicChain || !dearest.publicChain) {
    return {
      verdict: 'closed-venue',
      text: `The cheap side is on ${cheap} and the dear side is on ${dear}, and at least one side is not a public chain.`,
    };
  }
  if (cheap === dear) {
    return {
      verdict: 'same-chain',
      text: `The cheap side and the dear side both trade on ${cheap}, so the gap could be closed on that chain.`,
    };
  }
  return {
    verdict: 'cross-chain',
    text: `The cheap side is on ${cheap} and the dear side is on ${dear}, so the gap needs a bridge or an issuer redemption.`,
  };
}

function tallyBridges(rows) {
  const summary = { sameChain: 0, crossChain: 0, closedVenue: 0, unknown: 0 };
  for (const row of rows || []) {
    const key = BRIDGE_KEYS[row && row.bridge && row.bridge.verdict] || 'unknown';
    summary[key] += 1;
  }
  return summary;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

// One entry per wrapper. volumeShare is that wrapper's fraction of the asset's
// token volume. premiumBps is the price against this row's vwap, to 1 decimal.
function depthTokens(tokens, vwap) {
  const list = Array.isArray(tokens) ? tokens : [];
  const volumeOf = (t) => {
    const v = t && t.volume24h;
    return typeof v === 'number' && isFinite(v) && v > 0 ? v : 0;
  };
  const total = list.reduce((s, t) => s + volumeOf(t), 0);
  const out = list.map((t) => {
    const volume24h = volumeOf(t);
    let premiumBps = null;
    if (typeof vwap === 'number' && isFinite(vwap) && vwap > 0
        && typeof t.price === 'number' && isFinite(t.price)) {
      premiumBps = round1(((t.price - vwap) / vwap) * 10000);
    }
    return {
      symbol: t.symbol || '',
      issuer: t.issuer || '',
      price: t.price,
      volume24h,
      volumeShare: total > 0 ? volume24h / total : 0,
      chain: t.chain == null ? null : t.chain,
      premiumBps,
    };
  });
  out.sort((a, b) => b.volume24h - a.volume24h);
  return out;
}

// The universe list and the batched quotes call the board is built from.
// Callers that only need the wrappers reuse this so they hit the same cache.
async function quotedAssets(limit = 50) {
  const list = await cmc.rwaAssets({ limit });
  if (!list.ok) return { ok: false, verdict: list.verdict, msg: list.msg, ids: [], rows: [] };
  const ids = cmc.rwaRows(list.data, 'rwa_assets').map((r) => r.rwa_id ?? r.id).filter(Boolean);
  if (!ids.length) return { ok: true, ids, rows: [] };
  const q = await cmc.rwaQuotes(ids);
  if (!q.ok) return { ok: false, verdict: q.verdict, msg: q.msg, ids, rows: [] };
  return { ok: true, ids, rows: cmc.rwaRows(q.data, 'rwa_assets') };
}

async function spreadBoard(limit = 50, platforms = null) {
  const loaded = await quotedAssets(limit);
  if (!loaded.ok) return { ok: false, verdict: loaded.verdict, msg: loaded.msg, data: [] };
  const ids = loaded.ids;
  if (!ids.length) return { ok: true, scanned: 0, ranked: 0, offScaleTotal: 0, bridgeSummary: tallyBridges([]), data: [] };

  const rows = [];
  let offScaleTotal = 0;
  for (const raw of loaded.rows) {
    const asset = rwaAssetRow(raw);
    const tokens = withChains((Array.isArray(raw.tokens) ? raw.tokens : []).map((t) => ({
      symbol: t.symbol || '', name: t.name || '',
      price: num(t.price), marketCap: num(t.market_cap), volume24h: num(t.volume_24h),
      issuer: t.issuer_name || '', issuerId: t.issuer_id || '',
      cryptoId: t.crypto_id ?? null,
    })), platforms);
    const s = wrapperSpread(tokens, asset.price);
    if (!s) continue;
    offScaleTotal += s.offScale.length;
    // One venue cannot disagree with itself, so an asset with a single tradable
    // wrapper has no spread to report and is left out rather than shown as zero.
    if (s.tradableSpreadBps == null) continue;
    rows.push({
      id: asset.id, symbol: asset.symbol, name: asset.name, type: asset.type,
      reference: asset.price,
      tokenizedVolume24h: asset.tokenizedVolume24h,
      wrappers: s.count,
      tradable: s.tradableCount,
      offScale: s.offScale.length,
      spreadBps: s.spreadBps,
      tradableSpreadBps: s.tradableSpreadBps,
      // The figure the board is ordered by. A wide gap between two venues that
      // between them hold a rounding error of the volume is a small fact, and
      // this is what says so.
      weightedSpreadBps: s.weightedSpreadBps,
      vwap: s.vwap,
      liquidVolume: s.liquidVolume,
      concentration: s.concentration,
      cheapest: {
        symbol: s.tradableCheapest.symbol, issuer: s.tradableCheapest.issuer,
        price: s.tradableCheapest.price, volumeShare: s.tradableCheapest.volumeShare,
        chain: s.tradableCheapest.chain, publicChain: s.tradableCheapest.publicChain,
      },
      dearest: {
        symbol: s.tradableDearest.symbol, issuer: s.tradableDearest.issuer,
        price: s.tradableDearest.price, volumeShare: s.tradableDearest.volumeShare,
        chain: s.tradableDearest.chain, publicChain: s.tradableDearest.publicChain,
      },
      // A price difference and a reachable one are not the same fact. Tokenised
      // TSM is cheapest on a closed venue and dearest on Ethereum, and nothing
      // can move between the two, so the gap is real but not actionable.
      sameChain: s.tradableCheapest.chain != null
        && s.tradableCheapest.chain === s.tradableDearest.chain,
      bothPublic: !!(s.tradableCheapest.publicChain && s.tradableDearest.publicChain),
      bridge: bridgeOf(s.tradableCheapest, s.tradableDearest),
      tokens: depthTokens(tokens, s.vwap),
    });
  }
  rows.sort((a, b) => b.weightedSpreadBps - a.weightedSpreadBps);
  return {
    ok: true, scanned: ids.length, ranked: rows.length, offScaleTotal,
    bridgeSummary: tallyBridges(rows), data: rows,
  };
}

module.exports = {
  num, usdQuote, rwaAssetRow, spreadBoard, quotedAssets, withChains, bridgeOf, tallyBridges,
};
