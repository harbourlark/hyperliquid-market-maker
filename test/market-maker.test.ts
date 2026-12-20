import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseCliArgs } from '../src/args.js';
import { formatPrice, formatSize } from '../src/precision.js';
import {
  applyFill,
  createInventory,
  killSwitchReason,
  simulateTradeFills,
  totalPnl,
  unrealisedPnl,
} from '../src/inventory.js';
import {
  computeQuotes,
  quoteStillGood,
  realisedVolatility,
  tickSize,
  validateQuoteParams,
  type QuoteParams,
} from '../src/quotes.js';

const params: QuoteParams = {
  gamma: 0.1,
  kappa: 1.5,
  horizonMinutes: 10,
  minSpreadBps: 2,
  maxSpreadBps: 40,
  orderUsd: 25,
  maxInventoryUsd: 250,
};

describe('realisedVolatility', () => {
  it('is zero for flat prices', () => {
    assert.equal(realisedVolatility([100, 100, 100, 100]), 0);
  });
  it('grows with larger moves', () => {
    const calm = realisedVolatility([100, 100.01, 100, 100.01, 100]);
    const wild = realisedVolatility([100, 101, 99, 101, 99]);
    assert.ok(wild > calm);
  });
});

describe('computeQuotes', () => {
  const book = { bestBid: 99.99, bestAsk: 100.01 };

  it('centres symmetric quotes on the mid with no inventory', () => {
    const plan = computeQuotes(book, 0, 0.0003, params, 2);
    assert.equal(plan.skewBps, 0);
    assert.ok(plan.bid && plan.ask);
    const bidGap = plan.mid - Number(plan.bid?.price);
    const askGap = Number(plan.ask?.price) - plan.mid;
    assert.ok(Math.abs(bidGap - askGap) < 0.02);
  });

  it('skews both quotes down when long and up when short', () => {
    const flat = computeQuotes(book, 0, 0.0005, params, 2);
    const long = computeQuotes(book, 1, 0.0005, params, 2);
    const short = computeQuotes(book, -1, 0.0005, params, 2);
    assert.ok(long.reservation < flat.reservation);
    assert.ok(short.reservation > flat.reservation);
    assert.ok(long.skewBps < 0 && short.skewBps > 0);
  });

  it('clamps the spread between the minimum and maximum', () => {
    const quiet = computeQuotes(book, 0, 0, { ...params, gamma: 0.001, kappa: 0.0001 }, 2);
    assert.ok(quiet.spreadBps >= 2 - 1e-9);
    const wild = computeQuotes(book, 0, 0.01, params, 2);
    assert.equal(wild.spreadBps, 40);
  });

  it('widens the spread when volatility rises', () => {
    const calm = computeQuotes(book, 0, 0.0001, params, 2);
    const active = computeQuotes(book, 0, 0.0006, params, 2);
    assert.ok(active.modelSpreadBps > calm.modelSpreadBps);
  });

  it('keeps quotes passive when the skew pushes them through the book', () => {
    const short = computeQuotes(book, -5, 0.001, params, 2);
    assert.ok(short.bid && Number(short.bid.price) < book.bestAsk);
    const long = computeQuotes(book, 5, 0.001, params, 2);
    assert.ok(long.ask && Number(long.ask.price) > book.bestBid);
  });

  it('pauses the side that would breach the inventory cap', () => {
    const long = computeQuotes(book, 2.5, 0.0003, params, 2);
    assert.equal(long.bid, undefined);
    assert.ok(long.ask);
    assert.ok(long.notes.some((note) => note.startsWith('bid paused')));
    const short = computeQuotes(book, -2.5, 0.0003, params, 2);
    assert.equal(short.ask, undefined);
    assert.ok(short.bid);
  });

  it('sizes quotes near the requested notional and above the 10 USD minimum', () => {
    const plan = computeQuotes({ bestBid: 46527, bestAsk: 46528 }, 0, 0.0003, params, 5);
    assert.ok(plan.bid && plan.bid.notional >= 10 && plan.bid.notional < 30);
  });

  it('rejects an unusable book', () => {
    assert.throws(() => computeQuotes({ bestBid: 0, bestAsk: 1 }, 0, 0, params, 2));
  });
});

describe('tickSize and precision', () => {
  it('follows the five significant figure rule', () => {
    assert.equal(tickSize(46527, 5), 1);
    assert.equal(tickSize(1550, 4), 0.1);
    assert.equal(formatPrice('46527.6', 5), '46528');
    assert.equal(formatSize('0.000539', 5), '0.00053');
  });
});

describe('quoteStillGood', () => {
  it('keeps quotes inside the tolerance', () => {
    assert.equal(quoteStillGood('100', '100.005', 1, 100), true);
    assert.equal(quoteStillGood('100', '100.05', 1, 100), false);
  });
});

describe('inventory accounting', () => {
  it('tracks average entry and realised profit', () => {
    const state = createInventory();
    applyFill(state, 'buy', 1, 100);
    applyFill(state, 'buy', 1, 110);
    assert.equal(state.position, 2);
    assert.equal(state.averageEntry, 105);
    const result = applyFill(state, 'sell', 1, 115);
    assert.equal(result.realised, 10);
    assert.equal(state.position, 1);
    assert.equal(unrealisedPnl(state, 105), 0);
  });

  it('handles flips and fees', () => {
    const state = createInventory();
    applyFill(state, 'buy', 1, 100);
    applyFill(state, 'sell', 3, 102, 0.1);
    assert.equal(state.position, -2);
    assert.equal(state.averageEntry, 102);
    assert.equal(state.realisedPnl, 2);
    assert.ok(Math.abs(totalPnl(state, 101) - (2 + 2 - 0.1)) < 1e-9);
  });

  it('realises profit on shorts', () => {
    const state = createInventory();
    applyFill(state, 'sell', 2, 50);
    applyFill(state, 'buy', 2, 48);
    assert.equal(state.position, 0);
    assert.equal(state.realisedPnl, 4);
  });
});

describe('simulateTradeFills', () => {
  const quotes = [
    { side: 'buy' as const, price: 99, size: 1 },
    { side: 'sell' as const, price: 101, size: 1 },
  ];
  it('fills the bid when a trade prints at or below it', () => {
    assert.deepEqual(simulateTradeFills(quotes, 99).map((f) => f.side), ['buy']);
    assert.deepEqual(simulateTradeFills(quotes, 98).map((f) => f.side), ['buy']);
  });
  it('fills the ask when a trade prints at or above it', () => {
    assert.deepEqual(simulateTradeFills(quotes, 101.5).map((f) => f.side), ['sell']);
  });
  it('fills nothing inside the quotes', () => {
    assert.equal(simulateTradeFills(quotes, 100).length, 0);
  });
});

describe('killSwitchReason', () => {
  const base = { sessionPnl: 0, maxLossUsd: 25, lastMarketUpdateMs: 1000, nowMs: 2000, staleMs: 30_000 };
  it('is clear in normal conditions', () => {
    assert.equal(killSwitchReason(base), undefined);
  });
  it('trips on the loss limit', () => {
    assert.match(killSwitchReason({ ...base, sessionPnl: -25 }) ?? '', /session loss/);
  });
  it('trips on stale market data', () => {
    assert.match(killSwitchReason({ ...base, nowMs: 40_000 }) ?? '', /no market data/);
  });
  it('ignores the loss limit when it is off', () => {
    assert.equal(killSwitchReason({ ...base, maxLossUsd: 0, sessionPnl: -1000 }), undefined);
  });
});

describe('parseCliArgs', () => {
  it('parses quote with defaults', () => {
    const parsed = parseCliArgs(['quote', '--coin', 'BTC']);
    assert.equal(parsed.command, 'quote');
    if (parsed.command === 'quote') {
      assert.equal(parsed.options.orderUsd, 25);
      assert.equal(parsed.options.live, false);
    }
  });
  it('parses run options and inline values', () => {
    const parsed = parseCliArgs(['run', '--coin=ETH', '--live', '--testnet', '--duration', '30', '--gamma', '0.2']);
    assert.equal(parsed.command, 'run');
    if (parsed.command === 'run') {
      assert.equal(parsed.options.live, true);
      assert.equal(parsed.options.testnet, true);
      assert.equal(parsed.options.duration, 30);
      assert.equal(parsed.options.gamma, 0.2);
    }
  });
  it('shows help', () => {
    assert.equal(parseCliArgs([]).command, 'help');
    assert.equal(parseCliArgs(['run', '--help']).command, 'help');
  });
  it('rejects bad input', () => {
    assert.throws(() => parseCliArgs(['quote']), /--coin is required/);
    assert.throws(() => parseCliArgs(['quote', '--coin', 'BTC', '--live']), /only reads market data/);
    assert.throws(() => parseCliArgs(['run', '--coin', 'BTC', '--order-usd', '5']), /at least 10 USD/);
    assert.throws(() => parseCliArgs(['run', '--coin', 'BTC', '--min-spread-bps', '50']), /maximum spread/);
    assert.throws(() => parseCliArgs(['run', '--coin', 'BTC', '--gamma', 'abc']), /must be a number/);
    assert.throws(() => parseCliArgs(['dance']), /Unknown command/);
    assert.throws(() => parseCliArgs(['run', '--coin', 'BTC', '--colour', 'red']), /Unknown option/);
  });
  it('validates parameters directly', () => {
    assert.throws(() => validateQuoteParams({ ...params, maxInventoryUsd: 10 }), /max inventory/);
  });
});
