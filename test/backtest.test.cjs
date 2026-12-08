// Hand built series. The sample file is not required for these proofs.
const history = require('../lib/history.js');
const backtest = require('../lib/backtest.js');

let fail = 0;
const ok = (c, m) => { if (!c) { console.log('  FAIL ' + m); fail++; } else console.log('  ok   ' + m); };
const near = (a, b, tol = 1e-9) => typeof a === 'number' && Math.abs(a - b) < tol;
const horizon = (result, hours) => result.horizons.find((h) => h.hours === hours);
const timesOf = (rows) => rows.map((r) => r.t).join(',');

const HOUR = 3600;
const DEBOUNCE = backtest.DEBOUNCE_SEC;

console.log('thresholds:');
ok(backtest.FLAG_PERCENTILE === 0.90, 'flag fires at percentile 0.90');
ok(backtest.DEBOUNCE_SEC === 6 * HOUR, 'debounce is 6 hours');
ok(backtest.MIN_RESOLVED === 5, 'rates wait for 5 resolved events');
ok(backtest.HORIZONS.map((h) => h.hours).join(',') === '1,6,24', 'horizons are 1h, 6h and 24h');
ok(backtest.CAVEAT === 'This is a descriptive statistic over a short window, not a trading signal and not financial advice.', 'caveat wording');
ok(backtest.SOURCE === 'recorder file, fed by /v5/real-world-assets/quotes/latest', 'source wording');
ok(!backtest.METHOD.includes('\u2014') && !backtest.CAVEAT.includes('\u2014'), 'copy has no em dash');

console.log('Wilson interval against known values:');
const none = backtest.wilsonInterval(0, 5);
const z2 = backtest.WILSON_Z * backtest.WILSON_Z;
ok(none.low === 0, 'zero successes has a lower bound of 0');
ok(near(none.high, z2 / (5 + z2)), 'zero of five matches z^2 / (n + z^2)');
ok(near(none.high, 0.43449149475208104), 'zero of five upper bound');
const all = backtest.wilsonInterval(5, 5);
ok(all.high === 1, 'five of five has an upper bound of 1');
ok(near(all.low, 0.5655085052479191), 'five of five lower bound');
const eight = backtest.wilsonInterval(8, 10);
ok(near(eight.low, 0.49015684672072335), 'eight of ten lower bound');
ok(near(eight.high, 0.9433190520193067), 'eight of ten upper bound');
ok(backtest.wilsonInterval(0, 0) === null, 'an empty trial has no interval');

console.log('the flag uses only earlier readings:');
ok(backtest.walkSeries([
  ...Array.from({ length: history.MIN_READINGS - 1 }, (_, i) => ({ t: i, weighted: 1 })),
  { t: 100, weighted: 999 },
]).flagged.length === 0, 'one short of the minimum does not fire');

// 11 ones and one 100, then 50. Prior percentile is 11/12, which is a flag.
// Scoring 50 inside its own window would be 11.5/13, under 0.90, so a fire
// here means the current point was left out. Thirty later readings sit above
// 50; if they were in the window, 50 would not be a flag.
function lookaheadSeries(future) {
  const pts = [];
  for (let i = 0; i < 11; i++) pts.push({ t: i, weighted: 1 });
  pts.push({ t: 11, weighted: 100 });
  pts.push({ t: 12, weighted: 50 });
  for (let i = 0; i < 30; i++) pts.push({ t: 100 + i, weighted: future });
  return pts;
}
const highFuture = lookaheadSeries(1000);
const lowFuture = lookaheadSeries(0);
const early = (pts) => backtest.walkSeries(pts).flagged.filter((e) => e.t <= 12).map((e) => e.t).join(',');
ok(early(highFuture) === '12', 'the event fires while later readings are far above it');
ok(early(lowFuture) === '12', 'changing those later readings does not change the fire');
ok(early(highFuture) === early(lowFuture), 'the decision at that time is the same either way');

function boundary(below, above, value) {
  const pts = [];
  let t = 0;
  for (let i = 0; i < below; i++) { pts.push({ t, weighted: 1 }); t += 1; }
  for (let i = 0; i < above; i++) { pts.push({ t, weighted: 100 }); t += 1; }
  const mark = 100000;
  pts.push({ t: mark, weighted: value });
  return { pts, mark };
}
const exact = boundary(18, 2, 50);
const exactHit = backtest.walkSeries(exact.pts).flagged.find((e) => e.t === exact.mark);
ok(exactHit && exactHit.percentile === 0.9, 'a percentile of exactly 0.90 fires');
const under = boundary(17, 3, 50);
const underWalk = backtest.walkSeries(under.pts);
ok(!underWalk.flagged.some((e) => e.t === under.mark), 'a percentile under 0.90 does not fire');
ok(underWalk.ordinary.some((e) => e.t === under.mark), 'that reading is in the baseline set');

console.log('debounce keeps one episode as one event:');
{
  const pts = [];
  let t = 0;
  for (let i = 0; i < 12; i++) { pts.push({ t, weighted: 1 }); t += 10; }
  const tFlag = 10000;
  pts.push({ t: tFlag, weighted: 50 });
  pts.push({ t: tFlag + 1000, weighted: 1 });
  pts.push({ t: tFlag + DEBOUNCE - 1, weighted: 50 });
  pts.push({ t: tFlag + DEBOUNCE, weighted: 50 });
  const walked = backtest.walkSeries(pts.slice().reverse());
  ok(timesOf(walked.flagged) === [tFlag, tFlag + DEBOUNCE].join(','), 'a flag a second early is ignored, and one at 6 hours counts');
  ok(walked.ordinary.some((e) => e.t === tFlag + 1000), 'an ordinary reading inside the window still counts');
  ok(!walked.flagged.some((e) => e.t === tFlag + DEBOUNCE - 1), 'the suppressed spike is not a second event');
  ok(!walked.ordinary.some((e) => e.t === tFlag + DEBOUNCE - 1), 'and it is not moved into the baseline');
}

function episodes({ n, outcome, unresolvedLast = false, start = 1700000000 }) {
  const pts = [];
  for (let i = 0; i < 12; i++) pts.push({ t: start + i * 60, weighted: 10 });
  const first = start + 12 * 60;
  for (let s = 0; s < n; s++) {
    const T = first + s * DEBOUNCE;
    pts.push({ t: T, weighted: 100 });
    if (!(unresolvedLast && s === n - 1)) {
      pts.push({ t: T + HOUR, weighted: outcome });
      // Two ordinary readings after the horizon, so a later spike stays in the top decile.
      pts.push({ t: T + HOUR + 60, weighted: 10 });
      pts.push({ t: T + HOUR + 120, weighted: 10 });
    }
  }
  return pts;
}

console.log('unresolved events are counted and left out of the rate:');
{
  const result = backtest.evaluate(episodes({ n: 6, outcome: 10, unresolvedLast: true }));
  const h = horizon(result, 1);
  ok(result.events === 6, 'six flags are counted');
  ok(h.events === 6 && h.resolved === 5 && h.unresolved === 1, 'five have a reading an hour later');
  ok(h.reverted === 5 && h.hitRate === 1, 'the unresolved flag is not in the hit rate');
  ok(h.misses.length === 0, 'a return to the median is not a miss');
  ok(h.medianChangeBps === -90, 'the median change uses only the resolved flags');
  ok(h.widerShare === 0, 'coming back down is not getting wider');
  const day = horizon(result, 24);
  ok(day.resolved === 2 && day.unresolved === 4, `24h keeps only readings at or after the horizon (resolved ${day.resolved}, unresolved ${day.unresolved})`);
}

console.log('a late reading still resolves an earlier horizon:');
{
  const start = 1700000000;
  const pts = [];
  for (let i = 0; i < 12; i++) pts.push({ t: start + i * 60, weighted: 10 });
  const T = start + 12 * 60;
  pts.push({ t: T, weighted: 100 });
  pts.push({ t: T + 30 * HOUR, weighted: 10 });
  const result = backtest.evaluate(pts);
  for (const hours of [1, 6, 24]) {
    const h = horizon(result, hours);
    ok(h.resolved === 1 && h.reverted === 1 && h.unresolved === 0, `${hours}h uses the first reading at or after the horizon`);
  }
}

console.log('a miss records time and both spreads:');
{
  const start = 1700000000;
  const pts = [];
  for (let i = 0; i < 12; i++) pts.push({ t: start + i * 60, weighted: 10 });
  const T = start + 12 * 60;
  pts.push({ t: T, weighted: 100 });
  pts.push({ t: T + HOUR, weighted: 80 });
  const result = backtest.evaluate(pts);
  const h = horizon(result, 1);
  ok(h.resolved === 1 && h.reverted === 0, '80 is above the prior median of 10');
  ok(h.hitRate === 'not enough events' && h.wilson95 === null, 'one resolved event does not get a rate');
  ok(h.misses.length === 1 && h.misses[0].time === T && h.misses[0].spreadThen === 100 && h.misses[0].spreadAtHorizon === 80, 'the miss lists time, spread then, spread at the horizon');
  ok(h.medianChangeBps === -20, 'the change is the horizon spread minus the flag spread');
  ok(horizon(result, 6).resolved === 0 && horizon(result, 6).misses.length === 0 && horizon(result, 6).events === 1, 'no reading at 6h is unresolved, not a miss');
}

console.log('the rate is withheld below 5 resolved events:');
{
  const result = backtest.evaluate(episodes({ n: 4, outcome: 10 }));
  const h = horizon(result, 1);
  ok(h.resolved === 4 && h.reverted === 4, 'four flags all came back');
  ok(h.hitRate === 'not enough events', 'the rate is withheld');
  ok(h.wilson95 === null && h.widerShare === 'not enough events', 'the interval and the wider share are withheld with it');
  ok(h.difference.text === 'not enough events', 'the comparison is withheld with the rate');
}

console.log('baseline, wider share, and a negative difference:');
{
  const start = 1700000000;
  const pts = [];
  for (let i = 0; i < 12; i++) pts.push({ t: start + i * 60, weighted: 10 });
  const first = start + 12 * 60;
  for (let s = 0; s < 5; s++) {
    const T = first + s * DEBOUNCE;
    pts.push({ t: T, weighted: 100 });
    pts.push({ t: T + HOUR, weighted: 50 });
    for (let t = T + 75 * 60; t <= T + 4 * HOUR; t += 900) pts.push({ t, weighted: 10 });
  }
  const result = backtest.evaluate(pts);
  const h = horizon(result, 1);
  ok(h.events === 5 && h.resolved === 5 && h.reverted === 0 && h.hitRate === 0, 'five flags, none back to the median');
  ok(h.widerShare === 0 && h.medianChangeBps === -50, 'they narrowed, so the wider share is zero');
  ok(h.misses.length === 5 && h.misses.every((m) => m.spreadThen === 100 && m.spreadAtHorizon === 50), 'each miss keeps both spreads');
  ok(h.wilson95 && h.wilson95.low === 0 && near(h.wilson95.high, 0.43449149475208104), 'zero of five carries the Wilson interval');
  ok(typeof h.baseline.hitRate === 'number' && h.baseline.resolved >= 5 && h.baseline.hitRate > 0, 'ordinary readings are scored on the same test');
  ok(h.difference.hitRate < 0, 'a negative difference is reported');
  ok(h.difference.text.startsWith('Flagged readings reverted less often'), 'the sentence says less often');
  ok(h.difference.text.includes('a difference of -'), 'the sentence states the signed difference');
  ok(!h.difference.text.includes('\u2014'), 'the sentence has no em dash');
}

console.log('the difference can be zero or positive:');
function gridSeries(dropBeforeSpike) {
  const step = 900;
  const start = 1700000000;
  const spikeAt = [];
  for (let s = 0; s < 5; s++) spikeAt.push(12 + s * 24);
  const spikes = new Set(spikeAt);
  const drop = new Set();
  // Leave the first 12 readings in place. Dropping one of them would leave the
  // first spike short of the minimum, and that slot is not a baseline reading.
  if (dropBeforeSpike) for (const s of spikeAt) if (s - 4 >= 12) drop.add(s - 4);
  const total = spikeAt[spikeAt.length - 1] + 8;
  const pts = [];
  for (let i = 0; i < total; i++) {
    if (drop.has(i)) continue;
    pts.push({ t: start + i * step, weighted: spikes.has(i) ? 100 : 10 });
  }
  return pts;
}
{
  const same = horizon(backtest.evaluate(gridSeries(true)), 1);
  ok(same.hitRate === 1 && same.baseline.hitRate === 1, 'both cohorts revert on the quiet grid');
  ok(same.difference.hitRate === 0, 'a zero difference is reported');
  ok(same.difference.text.includes('as often') && same.difference.text.includes('a difference of 0.'), 'the sentence says the rates match');
}
{
  const ahead = horizon(backtest.evaluate(gridSeries(false)), 1);
  ok(ahead.hitRate === 1 && typeof ahead.baseline.hitRate === 'number' && ahead.baseline.hitRate < 1, 'ordinary readings that land on a spike revert less often');
  ok(ahead.difference.hitRate > 0 && ahead.difference.text.startsWith('Flagged readings reverted more often'), 'a positive difference is stated');
}

console.log('overall pools events, and one horizon can be selected:');
{
  const pooled = backtest.backtest([
    { id: 1, name: 'A', points: episodes({ n: 5, outcome: 10, start: 1700000000 }) },
    { id: 2, name: 'B', points: episodes({ n: 5, outcome: 50, start: 1800000000 }) },
  ]);
  const h = horizon(pooled.overall, 1);
  ok(pooled.overall.events === 10 && h.resolved === 10 && h.reverted === 5 && h.hitRate === 0.5, 'the hit rate is pooled, not averaged per asset');
  ok(h.medianChangeBps === -70, 'the median change is pooled across assets');
  const only = backtest.evaluate(episodes({ n: 5, outcome: 10 }), { horizonHours: 24 });
  ok(only.horizons.length === 1 && only.horizons[0].hours === 24, 'a horizon filter keeps that horizon');
}
{
  const split = backtest.backtest([
    { id: 1, name: 'A', points: episodes({ n: 4, outcome: 10, start: 1700000000 }) },
    { id: 2, name: 'B', points: episodes({ n: 4, outcome: 10, start: 1800000000 }) },
  ]);
  ok(horizon(split.assets[0], 1).hitRate === 'not enough events', 'each asset stays under the minimum');
  ok(horizon(split.overall, 1).resolved === 8 && horizon(split.overall, 1).hitRate === 1, 'the pooled count is allowed to clear it');
}

console.log('the store loader keeps the retention window:');
{
  const now = 1700000000;
  const since = now - history.RETAIN_DAYS * history.DAY;
  let seen = null;
  const store = {
    read(sinceSec) {
      seen = sinceSec;
      return [
        { t: since - 1, d: { 2: [9, 0, 0, 0], 1: [8, 0, 0, 0] } },
        { t: since, d: { 2: [10, 1, 1, 0.2] } },
        { t: now, d: { 2: [12, 1, 1, 0.2], 1: [4, 1, 1, 0.2] } },
        { t: now + 1, d: { 2: [99, 0, 0, 0] } },
        { t: now - 10, d: { 3: 'bad' } },
      ];
    },
  };
  const report = backtest.reportFromStore(store, { now, names: { 1: 'One' } });
  ok(seen === since, 'the store is read from the start of the retention window');
  ok(report.span.snapshots === 3 && report.span.readings === 3, 'old and future snapshots are out, and a bad weight is not a reading');
  ok(report.span.firstAt === since && report.span.lastAt === now, 'the span is the kept snapshots');
  ok(near(report.span.spanDays, history.RETAIN_DAYS), 'span days covers the window');
  ok(report.assets.map((a) => a.id).join(',') === '1,2', 'assets with a reading are ordered by id');
  ok(report.assets[0].name === 'One' && report.assets[1].name === 'Asset 2', 'a known name is kept and a missing one falls back');
  ok(report.assets[0].readings === 1 && report.assets[1].readings === 2, 'each asset keeps its own points');
  ok(report.overall.events === 0 && horizon(report.overall, 1).hitRate === 'not enough events', 'too little history does not invent a rate');
}

console.log(fail ? `\n${fail} FAILED` : '\nall passed');
process.exit(fail ? 1 : 0);
