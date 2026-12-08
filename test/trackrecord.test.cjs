// The sample file stands in for the recorder. The real JSONL is not on this machine.
const fs = require('fs');
const path = require('path');
const history = require('../lib/history.js');
const tr = require('../lib/trackrecord.js');

let fail = 0;
const ok = (c, m) => { if (!c) { console.log('  FAIL ' + m); fail++; } else console.log('  ok   ' + m); };
const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) < tol;

const file = path.join(__dirname, '..', 'fixtures', 'spread-history.sample.jsonl');
const h = new history.SpreadHistory(file);
const recs = h.read();
const newest = recs.reduce((m, r) => Math.max(m, r.t), 0);
const series = h.series(9001);

console.log('fixture shape:');
ok(fs.statSync(file).size < 300 * 1024, 'sample file stays under 300KB');
ok(recs.length > 1000, 'about thirteen days of snapshots');
const ids = Object.keys(recs[recs.length - 1].d).map(Number).sort((a, b) => a - b);
ok(ids.join(',') === '9001,9002,9003,9004,9005,9006', 'six sample assets, 9001 to 9006');

console.log('summary of one asset:');
const summary = tr.summarise(series, newest);
ok(near(summary.spanDays, 13, 0.05), 'spanDays is near 13');
ok(summary.coverage < 1, 'coverage is below 1');
ok(summary.coverage > 0.9, 'the miss is the gap, not a short file');
ok(typeof summary.latestWeightedBps === 'number', 'summary carries the latest weighted reading');
ok(summary.gaps.length === 1, 'one gap longer than 20 minutes');
ok(summary.gaps[0].minutes === 180, 'that gap is the planted 3 hours');
ok(summary.largestGapMinutes === 180, 'largest gap is 3 hours');
ok(summary.gaps[0].end - summary.gaps[0].start === 180 * 60, 'gap start and end are 3 hours apart');
ok(summary.verdict && summary.verdict.readings === summary.readings, 'verdict is drawn from the recorded series');

const deltas = [];
for (let i = 1; i < series.length; i++) deltas.push(series[i].t - series[i - 1].t);
deltas.sort((a, b) => a - b);
ok(deltas[Math.floor(deltas.length / 2)] === 900, 'the usual spacing is 15 minutes');

console.log('downsample keeps the extremes inside the cap:');
for (const cap of [2, 10, 17, 50, tr.DETAIL_MAX_POINTS]) {
  const ds = tr.downsample(series, cap);
  const minW = Math.min(...series.map((p) => p.weighted));
  const maxW = Math.max(...series.map((p) => p.weighted));
  ok(ds.length <= cap, `cap ${cap} holds ${ds.length}`);
  ok(ds.some((p) => p.weighted === minW) && ds.some((p) => p.weighted === maxW), `cap ${cap} keeps min and max`);
}
ok(tr.downsample(series, series.length + 10).length === series.length, 'a short series is not padded');

console.log('overview order and names:');
const rows = tr.overview(h, { 9001: 'Sample Chipmaker' }, newest);
ok(rows.length === 6, 'one row per asset in the latest record');
for (let i = 1; i < rows.length; i++) {
  ok(rows[i - 1].percentile >= rows[i].percentile, 'overview is ordered by percentile descending');
}
ok(rows.some((r) => r.id === 9001 && r.name === 'Sample Chipmaker'), 'a supplied name is kept');
const bare = tr.overview(h, {}, newest);
ok(bare.every((r) => r.name === `Asset ${r.id}`), 'a missing name falls back to Asset <id>');

console.log('export rows:');
const flat = tr.recordedRows(h, newest);
const csv = tr.toCsv(flat);
const lines = csv.trim().split('\n');
ok(lines[0] === 't,iso,assetId,weightedBps,rawBps,vwap,concentration', 'csv header');
ok(lines.length - 1 === flat.length, 'one csv row per reading');
let readings = 0;
for (const rec of recs) readings += Object.keys(rec.d).length;
ok(flat.length === readings, 'every recorded asset reading is a row');
ok(flat[0].assetId === 9001 && typeof flat[0].iso === 'string' && flat[0].iso.endsWith('Z'), 'row carries the columns');

console.log('fixture timestamps shift on read:');
const now = newest + 10 * history.DAY;
const shifted = tr.shiftedHistory(file, now);
const moved = shifted.read();
ok(moved[moved.length - 1].t === now, 'newest reading becomes now');
ok(h.read()[0].t === recs[0].t, 'the file itself is not rewritten');
const shiftedSeries = shifted.series(9001);
ok(tr.summarise(shiftedSeries, now).largestGapMinutes === 180, 'the planted gap survives the shift');

console.log(fail ? `\n${fail} FAILED` : '\nall passed');
process.exit(fail ? 1 : 0);
