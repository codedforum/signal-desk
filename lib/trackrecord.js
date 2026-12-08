'use strict';
// Summaries over a recorded dislocation history. The file format lives in
// lib/history.js. These functions only read it.

const history = require('./history');

const STEP_SEC = 15 * 60;
const GAP_SEC = 20 * 60;

const SOURCE = 'read from the recorder file, fed by /v5/real-world-assets/assets/list and /v5/real-world-assets/quotes/latest';
const BANNER = 'Synthetic sample. These readings were generated and were not recorded from CoinMarketCap.';
const DETAIL_MAX_POINTS = 400;

const nowSec = () => Math.floor(Date.now() / 1000);

function pointOf(t, v) {
  return { t, weighted: v[0], raw: v[1], vwap: v[2], concentration: v[3] };
}

function summarise(series, now) {
  const cap = typeof now === 'number' ? now : null;
  const pts = (Array.isArray(series) ? series : [])
    .filter((p) => p && typeof p.t === 'number' && (cap == null || p.t <= cap))
    .sort((a, b) => a.t - b.t);
  if (!pts.length) {
    return {
      readings: 0, firstAt: null, lastAt: null, spanDays: 0,
      expectedReadings: 0, coverage: 0, gaps: [], largestGapMinutes: 0,
      verdict: null,
    };
  }
  const firstAt = pts[0].t;
  const lastAt = pts[pts.length - 1].t;
  const spanSec = Math.max(0, lastAt - firstAt);
  const expectedReadings = spanSec / STEP_SEC;
  const gaps = [];
  for (let i = 1; i < pts.length; i++) {
    const dt = pts[i].t - pts[i - 1].t;
    if (dt > GAP_SEC) {
      gaps.push({ start: pts[i - 1].t, end: pts[i].t, minutes: Math.round(dt / 60) });
    }
  }
  let largestGapMinutes = 0;
  for (const g of gaps) if (g.minutes > largestGapMinutes) largestGapMinutes = g.minutes;
  const weights = [];
  for (const p of pts) if (typeof p.weighted === 'number') weights.push(p.weighted);
  const latest = weights.length ? weights[weights.length - 1] : null;
  return {
    readings: pts.length,
    firstAt,
    lastAt,
    spanDays: spanSec / history.DAY,
    expectedReadings,
    coverage: expectedReadings > 0 ? pts.length / expectedReadings : 1,
    gaps,
    largestGapMinutes,
    latestWeightedBps: latest,
    verdict: history.verdict(weights, latest),
  };
}

// Min and max of each bucket, then the series extremes, capped at maxPoints.
function downsample(series, maxPoints) {
  const pts = (Array.isArray(series) ? series : [])
    .filter((p) => p && typeof p.t === 'number')
    .sort((a, b) => a.t - b.t);
  const cap = Math.floor(Number(maxPoints));
  if (!cap || cap < 1) return [];
  if (pts.length <= cap) return pts;
  if (cap < 2) return pts.slice(0, cap);

  let minP = pts[0];
  let maxP = pts[0];
  for (const p of pts) {
    if (p.weighted < minP.weighted) minP = p;
    if (p.weighted > maxP.weighted) maxP = p;
  }

  const buckets = Math.floor(cap / 2);
  const picked = [];
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * pts.length / buckets);
    const end = Math.floor((b + 1) * pts.length / buckets);
    let lo = start;
    let hi = start;
    for (let i = start + 1; i < end; i++) {
      if (pts[i].weighted < pts[lo].weighted) lo = i;
      if (pts[i].weighted > pts[hi].weighted) hi = i;
    }
    const a = Math.min(lo, hi);
    const c = Math.max(lo, hi);
    picked.push(pts[a]);
    if (c !== a) picked.push(pts[c]);
  }

  const seen = new Set();
  const out = [];
  const push = (p) => {
    if (!p || seen.has(p) || out.length >= cap) return;
    seen.add(p);
    out.push(p);
  };
  push(minP);
  push(maxP);
  for (const p of picked) push(p);
  out.sort((a, b) => a.t - b.t);
  return out;
}

function nameOf(names, id) {
  if (names) {
    const hit = names[id] || names[String(id)] || names[Number(id)];
    if (hit) return hit;
  }
  return `Asset ${id}`;
}

function recordsInWindow(hist, now) {
  const at = typeof now === 'number' ? now : nowSec();
  const since = at - history.RETAIN_DAYS * history.DAY;
  return hist.read(since)
    .filter((r) => r && typeof r.t === 'number' && r.t >= since && r.t <= at && r.d)
    .sort((a, b) => a.t - b.t);
}

function overview(hist, names, now) {
  const recs = recordsInWindow(hist, now);
  if (!recs.length) return [];
  const latest = recs[recs.length - 1];
  const ids = Object.keys(latest.d);
  const byId = {};
  for (const id of ids) byId[id] = [];
  for (const rec of recs) {
    for (const id of ids) {
      const v = rec.d[id];
      if (!v) continue;
      byId[id].push(pointOf(rec.t, v));
    }
  }
  const at = typeof now === 'number' ? now : nowSec();
  const rows = ids.map((id) => {
    const summary = summarise(byId[id], at);
    return {
      id: Number(id),
      name: nameOf(names, id),
      percentile: summary.verdict ? summary.verdict.percentile : null,
      ...summary,
    };
  });
  rows.sort((a, b) => {
    const pa = a.percentile == null ? -Infinity : a.percentile;
    const pb = b.percentile == null ? -Infinity : b.percentile;
    if (pb !== pa) return pb - pa;
    return a.id - b.id;
  });
  return rows;
}

function recordedRows(hist, now) {
  const rows = [];
  for (const rec of recordsInWindow(hist, now)) {
    const ids = Object.keys(rec.d).sort((a, b) => Number(a) - Number(b));
    for (const id of ids) {
      const v = rec.d[id];
      if (!v) continue;
      rows.push({
        t: rec.t,
        iso: new Date(rec.t * 1000).toISOString(),
        assetId: Number(id),
        weightedBps: v[0],
        rawBps: v[1],
        vwap: v[2],
        concentration: v[3],
      });
    }
  }
  return rows;
}

const CSV_HEADER = 't,iso,assetId,weightedBps,rawBps,vwap,concentration';

function csvCell(v) {
  if (v == null) return '';
  return String(v);
}

function toCsv(rows) {
  const lines = [CSV_HEADER];
  for (const r of rows) {
    lines.push([r.t, r.iso, r.assetId, csvCell(r.weightedBps), csvCell(r.rawBps), csvCell(r.vwap), csvCell(r.concentration)].join(','));
  }
  return lines.join('\n') + '\n';
}

// Same read and series surface as SpreadHistory, with every timestamp moved
// so the newest stored line lands on nowSec. The file is not rewritten.
function shiftedHistory(file, now) {
  const at = typeof now === 'number' ? now : nowSec();
  const base = new history.SpreadHistory(file);
  const raw = base.read(0);
  let newest = 0;
  for (const r of raw) if (r.t > newest) newest = r.t;
  const shift = newest ? at - newest : 0;
  const records = raw.map((r) => ({ t: r.t + shift, d: r.d }));
  return {
    file,
    shift,
    read(sinceSec = 0) {
      const since = sinceSec || 0;
      const out = [];
      for (const r of records) if (r.t >= since) out.push(r);
      return out;
    },
    series(id, sinceSec = 0) {
      const key = String(id);
      const since = sinceSec || 0;
      const out = [];
      for (const rec of records) {
        if (rec.t < since) continue;
        const v = rec.d[key];
        if (!v) continue;
        out.push(pointOf(rec.t, v));
      }
      return out;
    },
  };
}

module.exports = {
  summarise, downsample, overview, recordedRows, toCsv, shiftedHistory,
  SOURCE, BANNER, DETAIL_MAX_POINTS, CSV_HEADER, STEP_SEC,
};
