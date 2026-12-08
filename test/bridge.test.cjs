// Bridge verdicts over hand built cheap and dear sides. No network and no key.
const { bridgeOf, tallyBridges } = require('../lib/board.js');
let fail = 0;
const ok = (c, m) => { if (!c) { console.log('  FAIL ' + m); fail++; } else console.log('  ok   ' + m); };

const side = (chain, publicChain) => ({ chain, publicChain });
const row = (cheapChain, cheapPublic, dearChain, dearPublic) => {
  const cheapest = side(cheapChain, cheapPublic);
  const dearest = side(dearChain, dearPublic);
  return { cheapest, dearest, bridge: bridgeOf(cheapest, dearest) };
};

const rows = [
  row('Ethereum', true, 'Ethereum', true),
  row('Ethereum', true, 'Solana', true),
  row('Robinhood', false, 'Ethereum', true),
  row(null, false, 'Base', true),
];

console.log('four verdicts:');
ok(rows[0].bridge.verdict === 'same-chain', 'shared public chain is same-chain');
ok(rows[0].bridge.text.includes('Ethereum'), 'same-chain names the chain');
ok(rows[0].bridge.text.includes('closed on that chain'), 'same-chain says the gap can close there');
ok(!rows[0].bridge.text.includes('bridge'), 'same-chain does not ask for a bridge');

ok(rows[1].bridge.verdict === 'cross-chain', 'two public chains are cross-chain');
ok(rows[1].bridge.text.includes('Ethereum') && rows[1].bridge.text.includes('Solana'),
  'cross-chain names both chains');
ok(rows[1].bridge.text.includes('bridge') && rows[1].bridge.text.includes('issuer redemption'),
  'cross-chain names a bridge or an issuer redemption');

ok(rows[2].bridge.verdict === 'closed-venue', 'a non-public side is closed-venue');
ok(rows[2].bridge.text.includes('Robinhood') && rows[2].bridge.text.includes('Ethereum'),
  'closed-venue names both chains');
ok(rows[2].bridge.text.includes('not a public chain'), 'closed-venue says a side is not public');

ok(rows[3].bridge.verdict === 'unknown', 'a missing chain is unknown');
ok(rows[3].bridge.text.includes('unresolved') && rows[3].bridge.text.includes('Base'),
  'unknown names the resolved chain and says the other is unresolved');

console.log('precedence:');
const closedSame = bridgeOf(side('Ethereum', false), side('Ethereum', true));
ok(closedSame.verdict === 'closed-venue', 'a closed venue keeps that verdict when the names match');
const bothClosed = bridgeOf(side('Robinhood', false), side('Ondo', false));
ok(bothClosed.verdict === 'closed-venue', 'two closed venues stay closed-venue');
const bothMissing = bridgeOf(side(null, false), side('', false));
ok(bothMissing.verdict === 'unknown', 'two missing chains are unknown');
ok(bothMissing.text.includes('both unresolved'), 'and the sentence says so');
ok(bridgeOf(null, side('Ethereum', true)).verdict === 'unknown', 'a missing side is unknown');

console.log('tally:');
const tally = tallyBridges(rows);
ok(tally.sameChain === 1, 'one same-chain row');
ok(tally.crossChain === 1, 'one cross-chain row');
ok(tally.closedVenue === 1, 'one closed-venue row');
ok(tally.unknown === 1, 'one unknown row');
ok(tally.sameChain + tally.crossChain + tally.closedVenue + tally.unknown === rows.length,
  'the tally covers every ranked row');
const empty = tallyBridges([]);
ok(empty.sameChain === 0 && empty.crossChain === 0 && empty.closedVenue === 0 && empty.unknown === 0,
  'an empty board tallies to zero');
ok(tallyBridges([{ cheapest: side('Ethereum', true), dearest: side('Solana', true) }]).unknown === 1,
  'a row with no bridge object counts as unknown');

console.log('copy:');
const banned = '\u2014';
ok(rows.every((r) => !r.bridge.text.includes(banned) && !closedSame.text.includes(banned)),
  'sentences contain no em dash');
ok(rows.every((r) => typeof r.bridge.text === 'string' && r.bridge.text.endsWith('.')),
  'each verdict is one sentence');

console.log(fail ? `\n${fail} FAILED` : '\nall passed');
process.exit(fail ? 1 : 0);
