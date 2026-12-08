#!/usr/bin/env node
// Deterministic sample of the dislocation recorder. No network.
// Same six ids as scripts/mock-cmc.mjs. One line per snapshot, the shape
// lib/history.js writes: {t, d: {assetId: [weightedBps, rawBps, vwap, concentration]}}.

import { mkdirSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const STEP = 15 * 60;
const DAY = 24 * 60 * 60;
const DAYS = 13;
const START = 1700000000;
const SEED = 20261208;
const GAP_AT = 640;
const GAP_STEPS = 12;
const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'spread-history.sample.jsonl');

const SPECS = [
  { id: 9001, mu: 28, kappa: 0.08, sigma: 1.6, vwap: 40, conc: 0.42 },
  { id: 9002, mu: 14, kappa: 0.07, sigma: 1.1, vwap: 77, conc: 0.55 },
  { id: 9003, mu: 42, kappa: 0.09, sigma: 2.2, vwap: 114, conc: 0.36 },
  { id: 9004, mu: 9, kappa: 0.06, sigma: 0.7, vwap: 151, conc: 0.62 },
  { id: 9005, mu: 21, kappa: 0.08, sigma: 1.4, vwap: 188, conc: 0.33 },
  { id: 9006, mu: 33, kappa: 0.08, sigma: 1.8, vwap: 225, conc: 0.48 },
];

const SPIKES = [
  { step: 180, id: 9001, add: 70 },
  { step: 420, id: 9003, add: 95 },
  { step: 860, id: 9005, add: 60 },
  { step: 1100, id: 9006, add: 80 },
];

let state = SEED % 2147483647;
if (state <= 0) state += 2147483646;
const rnd = () => {
  state = (state * 16807) % 2147483647;
  return state / 2147483647;
};
const gauss = () => {
  const u = Math.max(rnd(), 1e-12);
  const v = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
};
const r1 = (n) => Math.round(n * 10) / 10;
const r2 = (n) => Math.round(n * 100) / 100;
const r3 = (n) => Math.round(n * 1000) / 1000;

const assets = SPECS.map((s) => ({ ...s, x: s.mu, price: s.vwap, c: s.conc }));

function stepOne(a, i) {
  a.x = a.x + a.kappa * (a.mu - a.x) + a.sigma * gauss();
  const spike = SPIKES.find((s) => s.step === i && s.id === a.id);
  if (spike) a.x = a.mu + spike.add;
  if (a.x < 0.4) a.x = 0.4;
  a.price = a.price + 0.05 * (a.vwap - a.price) + a.vwap * 0.0015 * (rnd() - 0.5);
  a.c = a.c + 0.15 * (a.conc - a.c) + 0.015 * (rnd() - 0.5);
  if (a.c < 0.15) a.c = 0.15;
  if (a.c > 0.9) a.c = 0.9;
  const weighted = r1(a.x);
  return [weighted, r1(weighted * (1.2 + 0.08 * rnd())), r2(a.price), r3(a.c)];
}

const steps = (DAYS * DAY) / STEP;
const records = [];
for (let i = 0; i <= steps; i++) {
  const row = {};
  for (const a of assets) row[String(a.id)] = stepOne(a, i);
  if (i > GAP_AT && i < GAP_AT + GAP_STEPS) continue;
  records.push({ t: START + i * STEP, d: row });
}

// Put the last reading of each asset at a different part of its own range,
// so an overview sorted by percentile has a real order to show.
const last = records[records.length - 1];
const aim = { 9001: 0.97, 9002: 0.04, 9003: 0.82, 9004: 0.5, 9005: 0.18, 9006: 0.66 };
for (const a of assets) {
  const past = [];
  for (let i = 0; i < records.length - 1; i++) past.push(records[i].d[String(a.id)][0]);
  past.sort((x, y) => x - y);
  const at = Math.min(past.length - 1, Math.max(0, Math.round(aim[a.id] * (past.length - 1))));
  const weighted = past[at];
  last.d[String(a.id)][0] = weighted;
  last.d[String(a.id)][1] = r1(weighted * 1.25);
}

let gap = 0;
for (let i = 1; i < records.length; i++) {
  const dt = records[i].t - records[i - 1].t;
  if (dt > gap) gap = dt;
}
const text = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, text);
const bytes = statSync(OUT).size;
const spanDays = (records[records.length - 1].t - records[0].t) / DAY;
if (gap !== 3 * 60 * 60) {
  console.error(`expected a 3 hour gap, got ${gap} seconds`);
  process.exit(1);
}
if (bytes >= 300 * 1024) {
  console.error(`fixture is ${bytes} bytes, over 300KB`);
  process.exit(1);
}
console.log(`wrote ${records.length} snapshots, ${bytes} bytes, span ${spanDays} days, gap ${gap / 60} min`);
