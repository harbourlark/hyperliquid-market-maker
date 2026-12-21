import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseCliArgs } from '../src/args.js';
import { computeBookMetrics } from '../src/book.js';
import { formatPrice, formatSize } from '../src/precision.js';
import {
  applyFill,
  computeDrawdownUsd,
  computeMakerFeeUsd,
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
import { SessionLogger } from '../src/session-log.js';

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

describe('computeBookMetrics', () => {
  const bids = [
    { px: '100', sz: '10' },
    { px: '99.9', sz: '20' },
    { px: '99.8', sz: '30' },
  ];
  const asks = [
    { px: '100.1', sz: '5' },
    { px: '100.2', sz: '5' },
    { px: '100.3', sz: '5' },
  ];

  it('computes market spread, depth and positive bid imbalance', () => {
    const metrics = computeBookMetrics(bids, asks, 2);
    assert.equal(metrics.bestBid, 100);
    assert.equal(metrics.bestAsk, 100.1);
    assert.ok(Math.abs(metrics.mid - 100.05) < 1e-9);
    assert.ok(Math.abs(metrics.marketSpreadBps - (0.1 / 100.05) * 10_000) < 1e-6);
    assert.equal(metrics.depthLevels, 2);
    assert.ok(Math.abs(metrics.bidDepthUsd - (1000 + 1998)) < 1e-6);
    assert.ok(Math.abs(metrics.askDepthUsd - (500.5 + 501)) < 1e-6);
    assert.ok(metrics.imbalance > 0.45 && metrics.imbalance < 0.55);
  });

  it('reports negative imbalance when asks dominate', () => {
    const metrics = computeBookMetrics([{ px: '100', sz: '1' }], [{ px: '100.1', sz: '9' }], 5);
    assert.ok(metrics.imbalance < -0.75);
  });

  it('rejects empty or crossed books', () => {
    assert.throws(() => computeBookMetrics([], asks), /no top bid or ask/);
    assert.throws(() => computeBookMetrics([{ px: '101', sz: '1' }], [{ px: '100', sz: '1' }]), /not usable/);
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

  it('computes maker fees and negative maker rebates', () => {
    assert.ok(Math.abs(computeMakerFeeUsd(1, 10_000, 1.5) - 1.5) < 1e-9);
    assert.ok(Math.abs(computeMakerFeeUsd(1, 10_000, -0.3) - -0.3) < 1e-9);
    const state = createInventory();
    const rebate = computeMakerFeeUsd(1, 1000, -0.2);
    applyFill(state, 'buy', 1, 1000, rebate);
    assert.ok(totalPnl(state, 1000) > 0);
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
  it('trips on peak-to-trough drawdown', () => {
    assert.equal(computeDrawdownUsd(12, 7), 5);
    assert.equal(computeDrawdownUsd(12, 15), 0);
    assert.match(
      killSwitchReason({ ...base, sessionPnl: 4, peakSessionPnl: 10, maxDrawdownUsd: 6 }) ?? '',
      /peak-to-trough drawdown/,
    );
    assert.equal(
      killSwitchReason({ ...base, sessionPnl: 5, peakSessionPnl: 10, maxDrawdownUsd: 6 }),
      undefined,
    );
  });
  it('trips on stale market data', () => {
    assert.match(killSwitchReason({ ...base, nowMs: 40_000 }) ?? '', /no market data/);
  });
  it('ignores the loss limit when it is off', () => {
    assert.equal(killSwitchReason({ ...base, maxLossUsd: 0, sessionPnl: -1000 }), undefined);
  });
});

describe('SessionLogger', () => {
  it('writes newline-delimited JSON records and creates parent directories', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hl-mm-log-'));
    try {
      const file = join(dir, 'nested', 'session.jsonl');
      const logger = new SessionLogger(file);
      logger.write({
        type: 'session_start',
        timestamp: '2026-12-21T15:00:00.000Z',
        version: '1.1.0',
        coin: 'BTC',
        network: 'mainnet',
        mode: 'dry-run',
        orderUsd: 25,
        minSpreadBps: 2,
        maxSpreadBps: 40,
        maxInventoryUsd: 250,
        maxLossUsd: 25,
        maxDrawdownUsd: 10,
        makerFeeBps: 1.5,
        depthLevels: 5,
      });
      logger.write({
        type: 'circuit_breaker',
        timestamp: '2026-12-21T15:00:05.000Z',
        coin: 'BTC',
        reason: 'peak-to-trough drawdown of 10.00 USD reached the 10 USD limit',
        sessionPnlUsd: -10,
        peakSessionPnlUsd: 0,
        drawdownUsd: 10,
      });
      assert.equal(logger.recordsWritten, 2);
      const lines = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(lines.length, 2);
      assert.equal(lines[0].type, 'session_start');
      assert.equal(lines[1].type, 'circuit_breaker');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('parseCliArgs', () => {
  it('parses quote with defaults', () => {
    const parsed = parseCliArgs(['quote', '--coin', 'BTC']);
    assert.equal(parsed.command, 'quote');
    if (parsed.command === 'quote') {
      assert.equal(parsed.options.orderUsd, 25);
      assert.equal(parsed.options.live, false);
      assert.equal(parsed.options.dryRun, true);
      assert.equal(parsed.options.depthLevels, 5);
    }
  });
  it('parses run options, explicit dry-run, drawdown, maker fee and out path', () => {
    const parsed = parseCliArgs([
      'run', '--coin=ETH', '--dry-run', '--duration', '30', '--gamma', '0.2',
      '--max-drawdown-usd', '10', '--maker-fee-bps', '-0.2', '--depth-levels', '10',
      '--out', '/tmp/session.jsonl',
    ]);
    assert.equal(parsed.command, 'run');
    if (parsed.command === 'run') {
      assert.equal(parsed.options.live, false);
      assert.equal(parsed.options.dryRun, true);
      assert.equal(parsed.options.duration, 30);
      assert.equal(parsed.options.gamma, 0.2);
      assert.equal(parsed.options.maxDrawdownUsd, 10);
      assert.equal(parsed.options.makerFeeBps, -0.2);
      assert.equal(parsed.options.depthLevels, 10);
      assert.equal(parsed.options.outPath, '/tmp/session.jsonl');
    }
  });
  it('parses live mode options', () => {
    const parsed = parseCliArgs(['run', '--coin=ETH', '--live', '--testnet', '--duration', '30']);
    assert.equal(parsed.command, 'run');
    if (parsed.command === 'run') {
      assert.equal(parsed.options.live, true);
      assert.equal(parsed.options.dryRun, false);
      assert.equal(parsed.options.testnet, true);
    }
  });
  it('shows help', () => {
    assert.equal(parseCliArgs([]).command, 'help');
    assert.equal(parseCliArgs(['run', '--help']).command, 'help');
  });
  it('rejects bad input', () => {
    assert.throws(() => parseCliArgs(['quote']), /--coin is required/);
    assert.throws(() => parseCliArgs(['quote', '--coin', 'BTC', '--live']), /only reads market data/);
    assert.throws(() => parseCliArgs(['run', '--coin', 'BTC', '--live', '--dry-run']), /Cannot combine --live and --dry-run/);
    assert.throws(() => parseCliArgs(['run', '--coin', 'BTC', '--order-usd', '5']), /at least 10 USD/);
    assert.throws(() => parseCliArgs(['run', '--coin', 'BTC', '--min-spread-bps', '50']), /maximum spread/);
    assert.throws(() => parseCliArgs(['run', '--coin', 'BTC', '--max-drawdown-usd', '-1']), /zero or more/);
    assert.throws(() => parseCliArgs(['run', '--coin', 'BTC', '--maker-fee-bps', '100']), /between -50 and 50/);
    assert.throws(() => parseCliArgs(['run', '--coin', 'BTC', '--depth-levels', '0']), /between 1 and 20/);
    assert.throws(() => parseCliArgs(['run', '--coin', 'BTC', '--gamma', 'abc']), /must be a number/);
    assert.throws(() => parseCliArgs(['dance']), /Unknown command/);
    assert.throws(() => parseCliArgs(['run', '--coin', 'BTC', '--colour', 'red']), /Unknown option/);
  });
  it('validates parameters directly', () => {
    assert.throws(() => validateQuoteParams({ ...params, maxInventoryUsd: 10 }), /max inventory/);
  });
});
