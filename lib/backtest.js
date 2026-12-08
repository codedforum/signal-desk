'use strict';
// Backtest of the "unusually wide" flag.
//
// For each asset, walk the series in time order. A flag event fires at reading
// i when, using only readings before i (no look ahead, expanding window, at
// least MIN_READINGS prior readings), the weighted spread's percentile is at
// least 0.90.
//
// Debounce: after an event, ignore new flags for that asset for 6 hours, so
// one episode is one event. A reading exactly 6 hours later may start a new
// event.
//
// Horizons are 1h, 6h and 24h. An event reverted at horizon h when the first
// reading at or after t+h has a weighted spread at or below the median of the
// prior readings used at flag time. If no such reading exists, the horizon is
// beyond the end of the data: the event is unresolved, it is counted, and it
// is excluded from rates.
//
// The baseline applies the same revert test to every reading whose percentile
// is under 0.90. A rate (hit rate, Wilson interval, share that got wider) is
// withheld when fewer than 5 events are resolved.

const history = require('./history');

const FLAG_PERCENTILE = 0.90;
const DEBOUNCE_SEC = 6 * 60 * 60;
const MIN_RESOLVED = 5;
const WILSON_Z = 1.96;
const HORIZONS = [
  { hours: 1, sec: 60 * 60 },
  { hours: 6, sec: 6 * 60 * 60 },
  { hours: 24, sec: 24 * 60 * 60 },
];

const METHOD = 'Expanding window over each asset in time order. A flag event uses only readings before that point, at least 12 of them, and fires when the weighted spread percentile is at least 0.90. Flags on the same asset are ignored for the next 6 hours. At 1 hour, 6 hours and 24 hours, reverted means the first reading at or after the horizon is at or below the median of the readings used at flag time. Unresolved horizons are counted and left out of the rates. The baseline is the same test on readings whose percentile is under 0.90.';
const SOURCE = 'recorder file, fed by /v5/real-world-assets/quotes/latest';
const CAVEAT = 'This is a descriptive statistic over a short window, not a trading signal and not financial advice.';

function clamp01(x) {
  if (x < 0) return 0;
  if (x > 1) return 1;
  return x;
}

// 95 percent Wilson score interval for k successes in n trials.
function wilsonInterval(successes, n, z = WILSON_Z) {
  if (!n || n < 0) return null;
  const p = successes / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (z / denom) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return { low: clamp01(center - margin), high: clamp01(center + margin) };
}

function prepare(points) {
  const out = [];
  if (!Array.isArray(points)) return out;
  for (const p of points) {
    if (!p) continue;
    if (typeof p.t !== 'number' || !isFinite(p.t)) continue;
    if (typeof p.weighted !== 'number' || !isFinite(p.weighted)) continue;
    out.push({ t: p.t, weighted: p.weighted });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

// Priors are strictly before i. The current reading and anything later stay out.
function classify(points, i) {
  const value = points[i].weighted;
  if (i < history.MIN_READINGS) return null;
  const priors = [];
  for (let j = 0; j < i; j++) priors.push(points[j].weighted);
  const percentile = history.percentileOf(priors, value);
  if (percentile == null) return null;
  return {
    index: i,
    t: points[i].t,
    spread: value,
    percentile,
    median: history.quantile(priors, 0.5),
  };
}

function rawOf(points) {
  const sorted = prepare(points);
  const flagged = [];
  const ordinary = [];
  let muteUntil = -Infinity;
  for (let i = 0; i < sorted.length; i++) {
    const row = classify(sorted, i);
    if (!row) continue;
    if (row.percentile >= FLAG_PERCENTILE) {
      // Earlier than 6 hours after the last event is the same episode.
      if (row.t < muteUntil) continue;
      flagged.push(row);
      muteUntil = row.t + DEBOUNCE_SEC;
    } else {
      ordinary.push(row);
    }
  }
  return { readings: sorted.length, points: sorted, flagged, ordinary };
}

function firstAtOrAfter(points, start, tMin) {
  for (let j = start; j < points.length; j++) {
    if (points[j].t >= tMin) return points[j];
  }
  return null;
}

function measure(rows, points, horizonSec) {
  const changes = [];
  const misses = [];
  let resolved = 0;
  let reverted = 0;
  let wider = 0;
  for (const row of rows) {
    const later = firstAtOrAfter(points, row.index + 1, row.t + horizonSec);
    if (!later) continue;
    resolved += 1;
    changes.push(later.weighted - row.spread);
    if (later.weighted <= row.median) reverted += 1;
    else misses.push({ time: row.t, spreadThen: row.spread, spreadAtHorizon: later.weighted });
    if (later.weighted > row.spread) wider += 1;
  }
  return {
    events: rows.length,
    resolved,
    unresolved: rows.length - resolved,
    reverted,
    wider,
    changes,
    misses,
  };
}

function poolMeasures(list) {
  const acc = {
    events: 0, resolved: 0, unresolved: 0, reverted: 0, wider: 0, changes: [], misses: [],
  };
  for (const m of list) {
    acc.events += m.events;
    acc.resolved += m.resolved;
    acc.unresolved += m.unresolved;
    acc.reverted += m.reverted;
    acc.wider += m.wider;
    for (const c of m.changes) acc.changes.push(c);
    for (const miss of m.misses) acc.misses.push(miss);
  }
  return acc;
}

function presentMeasure(m) {
  const enough = m.resolved >= MIN_RESOLVED;
  const misses = m.misses.slice().sort((a, b) => a.time - b.time);
  return {
    events: m.events,
    resolved: m.resolved,
    unresolved: m.unresolved,
    reverted: m.reverted,
    hitRate: enough ? m.reverted / m.resolved : 'not enough events',
    wilson95: enough ? wilsonInterval(m.reverted, m.resolved) : null,
    medianChangeBps: m.changes.length ? history.quantile(m.changes, 0.5) : null,
    widerShare: enough ? m.wider / m.resolved : 'not enough events',
    misses,
  };
}

function fmtNum(x) {
  const n = Math.round(x * 10000) / 10000;
  if (n === 0) return '0';
  return String(n);
}

function plainDifference(flagRate, baseRate) {
  const diff = flagRate - baseRate;
  if (diff > 0) {
    return `Flagged readings reverted more often than ordinary readings, ${fmtNum(flagRate)} versus ${fmtNum(baseRate)}, a difference of ${fmtNum(diff)}.`;
  }
  if (diff < 0) {
    return `Flagged readings reverted less often than ordinary readings, ${fmtNum(flagRate)} versus ${fmtNum(baseRate)}, a difference of ${fmtNum(diff)}.`;
  }
  return `Flagged readings reverted as often as ordinary readings, ${fmtNum(flagRate)}, a difference of 0.`;
}

function compareRates(flag, base) {
  if (typeof flag.hitRate !== 'number' || typeof base.hitRate !== 'number') {
    return { hitRate: null, text: 'not enough events' };
  }
  return { hitRate: flag.hitRate - base.hitRate, text: plainDifference(flag.hitRate, base.hitRate) };
}

function presentHorizon(h) {
  const flag = presentMeasure(h.flag);
  const baseline = presentMeasure(h.baseline);
  return {
    hours: h.hours,
    seconds: h.sec,
    events: flag.events,
    resolved: flag.resolved,
    unresolved: flag.unresolved,
    reverted: flag.reverted,
    hitRate: flag.hitRate,
    wilson95: flag.wilson95,
    medianChangeBps: flag.medianChangeBps,
    widerShare: flag.widerShare,
    misses: flag.misses,
    baseline,
    difference: compareRates(flag, baseline),
  };
}

function horizonsOf(raw) {
  return HORIZONS.map((h) => ({
    hours: h.hours,
    sec: h.sec,
    flag: measure(raw.flagged, raw.points, h.sec),
    baseline: measure(raw.ordinary, raw.points, h.sec),
  }));
}

function keepHorizon(h, horizonHours) {
  return horizonHours == null || h.hours === horizonHours;
}

function backtest(assets, opts = {}) {
  const horizonHours = opts.horizonHours == null ? null : Number(opts.horizonHours);
  const rows = (Array.isArray(assets) ? assets : []).map((a) => {
    const raw = rawOf(a && a.points);
    return {
      id: a ? a.id : null,
      name: a && a.name != null ? a.name : null,
      raw,
      horizons: horizonsOf(raw),
    };
  });
  const overallHorizons = HORIZONS.map((h, i) => ({
    hours: h.hours,
    sec: h.sec,
    flag: poolMeasures(rows.map((r) => r.horizons[i].flag)),
    baseline: poolMeasures(rows.map((r) => r.horizons[i].baseline)),
  }));
  return {
    overall: {
      readings: rows.reduce((n, r) => n + r.raw.readings, 0),
      events: rows.reduce((n, r) => n + r.raw.flagged.length, 0),
      horizons: overallHorizons.filter((h) => keepHorizon(h, horizonHours)).map(presentHorizon),
    },
    assets: rows.map((r) => ({
      id: r.id,
      name: r.name,
      readings: r.raw.readings,
      events: r.raw.flagged.length,
      horizons: r.horizons.filter((h) => keepHorizon(h, horizonHours)).map(presentHorizon),
    })),
  };
}

function evaluate(points, opts) {
  const row = backtest([{ id: null, name: null, points }], opts).assets[0];
  return { readings: row.readings, events: row.events, horizons: row.horizons };
}

function walkSeries(points) {
  const raw = rawOf(points);
  const pub = (row) => ({
    t: row.t, spread: row.spread, percentile: row.percentile, median: row.median,
  });
  return { flagged: raw.flagged.map(pub), ordinary: raw.ordinary.map(pub) };
}

function assetName(names, id) {
  if (names && typeof names === 'object') {
    if (names[id]) return names[id];
    const key = String(id);
    if (names[key]) return names[key];
    const n = Number(id);
    if (Number.isFinite(n) && names[n]) return names[n];
  }
  return `Asset ${id}`;
}

function collect(store, now) {
  const at = typeof now === 'number' ? now : Math.floor(Date.now() / 1000);
  const since = at - history.RETAIN_DAYS * history.DAY;
  const read = store && typeof store.read === 'function' ? store.read(since) : [];
  const recs = (Array.isArray(read) ? read : [])
    .filter((r) => r && typeof r.t === 'number' && isFinite(r.t) && r.t >= since && r.t <= at && r.d && typeof r.d === 'object')
    .sort((a, b) => a.t - b.t);
  const byId = new Map();
  for (const rec of recs) {
    for (const id of Object.keys(rec.d)) {
      const v = rec.d[id];
      const weighted = Array.isArray(v) ? v[0] : null;
      if (typeof weighted !== 'number' || !isFinite(weighted)) continue;
      let arr = byId.get(id);
      if (!arr) {
        arr = [];
        byId.set(id, arr);
      }
      arr.push({ t: rec.t, weighted });
    }
  }
  return {
    snapshots: recs.length,
    byId,
    firstAt: recs.length ? recs[0].t : null,
    lastAt: recs.length ? recs[recs.length - 1].t : null,
  };
}

function reportFromStore(store, opts = {}) {
  const collected = collect(store, opts.now);
  const assets = [];
  for (const [id, points] of collected.byId) {
    assets.push({ id: Number(id), name: assetName(opts.names, id), points });
  }
  assets.sort((a, b) => a.id - b.id);
  const result = backtest(assets, { horizonHours: opts.horizonHours });
  const spanSec = collected.firstAt == null ? 0 : collected.lastAt - collected.firstAt;
  return {
    span: {
      firstAt: collected.firstAt,
      lastAt: collected.lastAt,
      spanDays: spanSec / history.DAY,
      readings: result.overall.readings,
      snapshots: collected.snapshots,
    },
    overall: result.overall,
    assets: result.assets,
  };
}

module.exports = {
  FLAG_PERCENTILE,
  DEBOUNCE_SEC,
  MIN_RESOLVED,
  WILSON_Z,
  HORIZONS,
  METHOD,
  SOURCE,
  CAVEAT,
  wilsonInterval,
  walkSeries,
  evaluate,
  backtest,
  reportFromStore,
};
