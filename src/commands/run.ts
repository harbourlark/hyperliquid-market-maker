import type { OrderWireInput, Trade, UserFill } from '@siebly/hyperliquid-api';
import type { RunOptions } from '../args.js';
import { computeBookMetrics, type BookMetrics } from '../book.js';
import { formatNumber, formatPriceDisplay, formatSigned, formatTime, networkLabel, padTable } from '../format.js';
import {
  createRestClient,
  createWebsocketClient,
  findMarket,
  loadPerpMarkets,
  loadPosition,
  loadVolatilityCloses,
  normaliseAddress,
  requirePrivateKey,
} from '../hyperliquid.js';
import {
  applyFill,
  computeDrawdownUsd,
  computeMakerFeeUsd,
  createInventory,
  killSwitchReason,
  simulateTradeFills,
  totalPnl,
  unrealisedPnl,
  type InventoryState,
} from '../inventory.js';
import { readOrderOutcomes } from '../orders.js';
import { computeQuotes, quoteStillGood, realisedVolatility, type QuotePlan, type Side } from '../quotes.js';
import { SessionLogger } from '../session-log.js';
import { loadBookMetrics } from './quote.js';

interface RestingQuote {
  price: string;
  size: number;
  oid?: number;
}

const VOL_REFRESH_MS = 60_000;
const POSITION_SYNC_MS = 30_000;
const PACKAGE_VERSION = '1.1.0';

export async function runMarketMaker(options: RunOptions): Promise<void> {
  if (options.live) {
    requirePrivateKey();
  }
  const address = options.live || options.address || process.env.HYPERLIQUID_ACCOUNT_ADDRESS
    ? normaliseAddress(options.address ?? process.env.HYPERLIQUID_ACCOUNT_ADDRESS, 'Account address')
    : undefined;

  const client = createRestClient(options.testnet, options.live);
  const markets = await loadPerpMarkets(client);
  const market = findMarket(markets, options.coin);
  const coin = market.asset.name;
  const szDecimals = market.asset.szDecimals;

  let book: BookMetrics = await loadBookMetrics(client, coin, options.depthLevels);
  let closes = await loadVolatilityCloses(client, coin, options.volWindow);
  let sigma = realisedVolatility(closes);
  let lastVolRefresh = Date.now();

  const livePosition = address ? await loadPosition(client, address, coin) : { size: 0, entryPrice: 0 };
  const startInventory = options.inventory ?? (options.live ? livePosition.size : 0);
  const inventory: InventoryState = createInventory(
    startInventory,
    options.live && options.inventory === undefined && livePosition.size !== 0
      ? livePosition.entryPrice
      : book.mid,
  );
  const startPnl = totalPnl(inventory, book.mid);
  const startTimeMs = Date.now();

  const mode: 'live' | 'dry-run' = options.live ? 'live' : 'dry-run';
  const logger = options.outPath ? new SessionLogger(options.outPath) : undefined;
  logger?.write({
    type: 'session_start',
    timestamp: new Date(startTimeMs).toISOString(),
    version: PACKAGE_VERSION,
    coin,
    network: networkLabel(options.testnet),
    mode,
    orderUsd: options.orderUsd,
    minSpreadBps: options.minSpreadBps,
    maxSpreadBps: options.maxSpreadBps,
    maxInventoryUsd: options.maxInventoryUsd,
    maxLossUsd: options.maxLossUsd,
    maxDrawdownUsd: options.maxDrawdownUsd,
    makerFeeBps: options.makerFeeBps,
    depthLevels: options.depthLevels,
  });

  console.log('Market maker for ' + coin + ' on ' + networkLabel(options.testnet) + ' (' + mode + ')');
  console.log(
    'Order size ' + options.orderUsd + ' USD, gamma ' + options.gamma + ', kappa ' + options.kappa +
      ', horizon ' + options.horizonMinutes + ' min, spread ' + options.minSpreadBps + ' to ' + options.maxSpreadBps +
      ' bps, inventory cap ' + options.maxInventoryUsd + ' USD, loss limit ' +
      (options.maxLossUsd > 0 ? options.maxLossUsd + ' USD' : 'off') + ', drawdown limit ' +
      (options.maxDrawdownUsd > 0 ? options.maxDrawdownUsd + ' USD' : 'off') +
      (!options.live ? ', maker fee ' + formatSigned(options.makerFeeBps, 2) + ' bps' : ''),
  );
  console.log(
    'Starting inventory ' + formatNumber(inventory.position, 6) + ' ' + coin +
      (logger ? ' | JSONL export: ' + logger.path : '') + '\n',
  );

  const resting: Record<Side, RestingQuote | undefined> = { buy: undefined, sell: undefined };
  const seenFills = new Set<string>();
  let lastMarketUpdate = Date.now();
  let lastRequote = 0;
  let lastPositionSync = Date.now();
  let lastPrinted = '';
  let stopReason: string | undefined;
  let quotesPlaced = 0;
  let requotes = 0;
  let peakSessionPnl = 0;
  let maxObservedDrawdownUsd = 0;
  let busy: Promise<void> = Promise.resolve();
  let stopped = false;

  const mid = (): number => (book.bestBid + book.bestAsk) / 2;
  const sessionPnl = (): number => totalPnl(inventory, mid()) - startPnl;

  function updateDrawdownMetrics(): { pnl: number; drawdown: number } {
    const pnl = sessionPnl();
    if (pnl > peakSessionPnl) {
      peakSessionPnl = pnl;
    }
    const drawdown = computeDrawdownUsd(peakSessionPnl, pnl);
    if (drawdown > maxObservedDrawdownUsd) {
      maxObservedDrawdownUsd = drawdown;
    }
    return { pnl, drawdown };
  }

  function logFill(side: Side, size: number, price: number, feeUsd: number, realised: number, tag: string): void {
    const { pnl, drawdown } = updateDrawdownMetrics();
    console.log(
      '[' + formatTime() + '] ' + tag + side + ' filled: ' + formatNumber(size, 6) + ' ' + coin + ' at ' +
        formatPriceDisplay(price) + ' (fee ' + formatSigned(feeUsd, 4) + ' USD). Inventory ' +
        formatNumber(inventory.position, 6) + ', session PnL ' + formatSigned(pnl, 4) + ' USD',
    );
    logger?.write({
      type: 'fill',
      timestamp: new Date().toISOString(),
      coin,
      mode,
      side,
      price,
      size,
      notionalUsd: size * price,
      feeUsd,
      realisedPnlUsd: realised,
      inventory: inventory.position,
      sessionPnlUsd: pnl,
      peakSessionPnlUsd: peakSessionPnl,
      drawdownUsd: drawdown,
    });
  }

  async function cancelResting(sides: Side[]): Promise<void> {
    const targets = sides.filter((side) => resting[side]?.oid !== undefined);
    if (targets.length === 0) {
      for (const side of sides) {
        resting[side] = undefined;
      }
      return;
    }
    if (options.live) {
      const cancels = targets.map((side) => ({ a: coin, o: resting[side]?.oid ?? 0 }));
      try {
        await client.cancelOrders({ cancels });
      } catch (error) {
        console.error('  cancel failed: ' + (error instanceof Error ? error.message : String(error)));
      }
    }
    for (const side of sides) {
      resting[side] = undefined;
    }
  }

  async function placeQuotes(plan: QuotePlan, sides: Side[]): Promise<void> {
    const wanted = sides
      .map((side) => (side === 'buy' ? plan.bid : plan.ask))
      .filter((quote): quote is NonNullable<typeof quote> => quote !== undefined);
    if (wanted.length === 0) {
      return;
    }
    if (!options.live) {
      for (const quote of wanted) {
        resting[quote.side] = { price: quote.price, size: Number(quote.size) };
      }
      quotesPlaced += wanted.length;
      return;
    }
    const orders: OrderWireInput[] = wanted.map((quote) => ({
      a: coin,
      b: quote.side === 'buy',
      p: quote.price,
      s: quote.size,
      r: false,
      t: { limit: { tif: 'Alo' } },
    }));
    try {
      const response = await client.submitOrder({ orders });
      const outcomes = readOrderOutcomes(response, orders.length);
      outcomes.forEach((outcome, index) => {
        const quote = wanted[index];
        if (!quote) {
          return;
        }
        if (outcome.status === 'resting' && outcome.oid !== undefined) {
          resting[quote.side] = { price: quote.price, size: Number(quote.size), oid: outcome.oid };
          quotesPlaced += 1;
        } else if (outcome.status === 'filled') {
          // Post-only orders should rest; a fill here means the order matched straight away.
          quotesPlaced += 1;
        } else {
          console.log('  ' + quote.side + ' quote at ' + quote.price + ' not placed: ' + (outcome.message ?? outcome.status));
        }
      });
    } catch (error) {
      console.error('  quote placement failed: ' + (error instanceof Error ? error.message : String(error)));
    }
  }

  async function refreshQuotes(force = false): Promise<void> {
    if (stopped) {
      return;
    }
    const now = Date.now();
    if (!force && now - lastRequote < options.refreshSeconds * 1000) {
      return;
    }
    lastRequote = now;

    const { pnl, drawdown } = updateDrawdownMetrics();
    const reason = killSwitchReason({
      sessionPnl: pnl,
      maxLossUsd: options.maxLossUsd,
      peakSessionPnl,
      maxDrawdownUsd: options.maxDrawdownUsd,
      lastMarketUpdateMs: lastMarketUpdate,
      nowMs: now,
      staleMs: options.staleSeconds * 1000,
    });
    if (reason) {
      stopReason = 'Kill switch: ' + reason;
      logger?.write({
        type: 'circuit_breaker',
        timestamp: new Date(now).toISOString(),
        coin,
        reason,
        sessionPnlUsd: pnl,
        peakSessionPnlUsd: peakSessionPnl,
        drawdownUsd: drawdown,
      });
      stopped = true;
      return;
    }

    if (now - lastVolRefresh > VOL_REFRESH_MS) {
      try {
        closes = await loadVolatilityCloses(client, coin, options.volWindow);
        sigma = realisedVolatility(closes);
        lastVolRefresh = now;
      } catch {
        // Keep the last volatility estimate when the candle request fails.
      }
    }

    if (options.live && address && now - lastPositionSync > POSITION_SYNC_MS) {
      lastPositionSync = now;
      try {
        const fresh = await loadPosition(client, address, coin);
        if (Math.abs(fresh.size - inventory.position) > 1e-9) {
          console.log('[' + formatTime() + '] inventory synced from the account: ' + formatNumber(fresh.size, 6) + ' ' + coin);
          inventory.position = fresh.size;
          if (fresh.size !== 0 && inventory.averageEntry === 0) {
            inventory.averageEntry = fresh.entryPrice;
          }
        }
      } catch {
        // Position sync is best effort; fills keep the inventory current.
      }
    }

    const plan = computeQuotes(book, inventory.position, sigma, options, szDecimals);
    const toCancel: Side[] = [];
    const toPlace: Side[] = [];
    for (const side of ['buy', 'sell'] as Side[]) {
      const target = side === 'buy' ? plan.bid : plan.ask;
      const current = resting[side];
      if (!target) {
        if (current) {
          toCancel.push(side);
        }
        continue;
      }
      if (current && quoteStillGood(current.price, target.price, options.requoteBps, plan.mid)) {
        continue;
      }
      if (current) {
        toCancel.push(side);
        requotes += 1;
      }
      toPlace.push(side);
    }

    if (toCancel.length > 0) {
      await cancelResting(toCancel);
    }
    if (toPlace.length > 0) {
      await placeQuotes(plan, toPlace);
    }

    const line =
      'mid ' + formatPriceDisplay(plan.mid) + ' | bid ' + (resting.buy ? formatPriceDisplay(resting.buy.price) : 'paused') +
      ' | ask ' + (resting.sell ? formatPriceDisplay(resting.sell.price) : 'paused') + ' | spread ' +
      formatNumber(plan.spreadBps, 2) + ' bps | book ' + formatNumber(book.marketSpreadBps, 2) + ' bps | imb ' +
      formatSigned(book.imbalance, 2) + ' | skew ' + formatSigned(plan.skewBps, 2) + ' bps | inv ' +
      formatNumber(inventory.position, 6);
    if ((toCancel.length > 0 || toPlace.length > 0) && line !== lastPrinted) {
      const prefix = options.live ? '' : '[dry-run] ';
      console.log('[' + formatTime() + '] ' + prefix + 'quotes ' + line);
      lastPrinted = line;
      logger?.write({
        type: 'quote',
        timestamp: new Date().toISOString(),
        coin,
        mid: plan.mid,
        marketSpreadBps: book.marketSpreadBps,
        bookImbalance: book.imbalance,
        bidDepthUsd: book.bidDepthUsd,
        askDepthUsd: book.askDepthUsd,
        bidPrice: resting.buy?.price ?? null,
        askPrice: resting.sell?.price ?? null,
        quotedSpreadBps: plan.spreadBps,
        skewBps: plan.skewBps,
        inventory: inventory.position,
        sessionPnlUsd: pnl,
      });
    }
  }

  function schedule(task: () => Promise<void>): void {
    busy = busy.then(task).catch((error: unknown) => {
      console.error('Quote update failed: ' + (error instanceof Error ? error.message : String(error)));
    });
  }

  function onTrade(trade: Trade): void {
    if (trade.coin !== coin || options.live) {
      return;
    }
    const active = (['buy', 'sell'] as Side[])
      .filter((side) => resting[side] !== undefined)
      .map((side) => ({ side, price: Number(resting[side]?.price), size: resting[side]?.size ?? 0 }));
    const fills = simulateTradeFills(active, Number(trade.px));
    for (const fill of fills) {
      resting[fill.side] = undefined;
      const feeUsd = computeMakerFeeUsd(fill.size, fill.price, options.makerFeeBps);
      const { realised } = applyFill(inventory, fill.side, fill.size, fill.price, feeUsd);
      logFill(fill.side, fill.size, fill.price, feeUsd, realised, '[dry-run] simulated ');
    }
    if (fills.length > 0) {
      schedule(() => refreshQuotes(true));
    }
  }

  function onUserFill(fill: UserFill, snapshot: boolean): void {
    const key = fill.tid + ':' + fill.oid;
    if (snapshot) {
      seenFills.add(key);
      return;
    }
    if (fill.coin !== coin || seenFills.has(key)) {
      return;
    }
    seenFills.add(key);
    const side: Side = fill.side === 'B' ? 'buy' : 'sell';
    const size = Number(fill.sz);
    const price = Number(fill.px);
    const feeUsd = Number(fill.fee) || 0;
    const { realised } = applyFill(inventory, side, size, price, feeUsd);
    for (const quoteSide of ['buy', 'sell'] as Side[]) {
      if (resting[quoteSide]?.oid === fill.oid) {
        const current = resting[quoteSide];
        if (current) {
          current.size -= size;
          if (current.size <= 1e-12) {
            resting[quoteSide] = undefined;
          }
        }
      }
    }
    logFill(side, size, price, feeUsd, realised, '');
    schedule(() => refreshQuotes(true));
  }

  const ws = createWebsocketClient(options.testnet);
  ws.on('message', (event) => {
    if (event.channel === 'l2Book') {
      const data = event.data;
      if (data.coin !== coin) {
        return;
      }
      const bids = data.levels[0] ?? [];
      const asks = data.levels[1] ?? [];
      if (bids.length > 0 && asks.length > 0) {
        try {
          book = computeBookMetrics(bids, asks, options.depthLevels);
          lastMarketUpdate = Date.now();
        } catch {
          // Keep the previous valid L2 snapshot if an update is incomplete.
        }
      }
      return;
    }
    if (event.channel === 'bbo') {
      const data = event.data;
      if (data.coin !== coin) {
        return;
      }
      const bid = data.bbo[0];
      const ask = data.bbo[1];
      if (bid && ask) {
        const bestBid = Number(bid.px);
        const bestAsk = Number(ask.px);
        if (bestBid > 0 && bestAsk >= bestBid) {
          const nextMid = (bestBid + bestAsk) / 2;
          book = {
            ...book,
            bestBid,
            bestAsk,
            mid: nextMid,
            marketSpreadBps: nextMid > 0 ? ((bestAsk - bestBid) / nextMid) * 10_000 : 0,
          };
          lastMarketUpdate = Date.now();
        }
      }
      return;
    }
    if (event.channel === 'trades') {
      lastMarketUpdate = Date.now();
      for (const trade of event.data) {
        onTrade(trade);
      }
      return;
    }
    if (event.channel === 'userFills') {
      const data = event.data;
      for (const fill of data.fills) {
        onUserFill(fill, data.isSnapshot === true);
      }
    }
  });
  ws.on('exception', (event) => {
    console.error('WebSocket notice: ' + JSON.stringify(event.event ?? event));
  });

  await ws.subscribe({ type: 'l2Book', coin });
  await ws.subscribe({ type: 'bbo', coin });
  await ws.subscribe({ type: 'trades', coin });
  if (address) {
    await ws.subscribe({ type: 'userFills', user: address });
  }
  console.log('Streaming l2Book, bbo and trades' + (address ? ' and account fills' : '') + '. Press Ctrl+C to stop.\n');

  await refreshQuotes(true);

  const timer = setInterval(() => {
    schedule(() => refreshQuotes());
  }, Math.max(500, options.refreshSeconds * 500));

  await new Promise<void>((resolve) => {
    const stop = (): void => {
      if (!stopped) {
        stopped = true;
      }
      resolve();
    };
    const watcher = setInterval(() => {
      if (stopped) {
        clearInterval(watcher);
        resolve();
      }
    }, 250);
    if (options.duration !== undefined) {
      setTimeout(stop, options.duration * 1000);
    }
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });

  clearInterval(timer);
  stopped = true;
  await busy;
  ws.close();

  if (options.live) {
    const open = (['buy', 'sell'] as Side[]).filter((side) => resting[side]?.oid !== undefined);
    if (open.length > 0) {
      await cancelResting(open);
      console.log('Cancelled ' + open.length + ' resting quote(s).');
    }
  }

  const endTimeMs = Date.now();
  const durationSeconds = Math.max(0, (endTimeMs - startTimeMs) / 1000);
  const endMid = mid();
  const { pnl: finalSessionPnl } = updateDrawdownMetrics();
  const finalUnrealised = unrealisedPnl(inventory, endMid);
  const makerFeeImpactUsd = -inventory.fees;
  const netInventoryUsd = inventory.position * endMid;
  const finalStopReason = stopReason ?? 'Stopped.';

  logger?.write({
    type: 'session_summary',
    timestamp: new Date(endTimeMs).toISOString(),
    coin,
    network: networkLabel(options.testnet),
    mode,
    stopReason: finalStopReason,
    durationSeconds: Number(durationSeconds.toFixed(2)),
    quotesPlaced,
    requotes,
    fills: inventory.fills,
    boughtSize: inventory.boughtSize,
    soldSize: inventory.soldSize,
    netInventory: inventory.position,
    netInventoryUsd,
    realisedPnlUsd: inventory.realisedPnl,
    unrealisedPnlUsd: finalUnrealised,
    makerFeeImpactUsd,
    sessionPnlUsd: finalSessionPnl,
    peakSessionPnlUsd: peakSessionPnl,
    maxDrawdownUsd: maxObservedDrawdownUsd,
    endMid,
  });

  console.log('\n' + finalStopReason);
  console.log('Session summary (' + mode + ', ' + formatNumber(durationSeconds, 1) + 's)');
  console.log(
    padTable([
      ['Quotes placed', formatNumber(quotesPlaced, 0) + ' (' + formatNumber(requotes, 0) + ' requotes)'],
      ['Fills', formatNumber(inventory.fills, 0) + ' (bought ' + formatNumber(inventory.boughtSize, 6) + ', sold ' + formatNumber(inventory.soldSize, 6) + ' ' + coin + ')'],
      ['Maker fee / rebate impact', formatSigned(makerFeeImpactUsd, 4) + ' USD'],
      ['Net inventory', formatNumber(inventory.position, 6) + ' ' + coin + ' (' + formatSigned(netInventoryUsd, 2) + ' USD at mid ' + formatPriceDisplay(endMid) + ')'],
      ['Realised PnL', formatSigned(inventory.realisedPnl, 4) + ' USD'],
      ['Unrealised PnL', formatSigned(finalUnrealised, 4) + ' USD'],
      ['Mark-to-market session PnL', formatSigned(finalSessionPnl, 4) + ' USD (peak ' + formatSigned(peakSessionPnl, 4) + ', max drawdown ' + formatNumber(maxObservedDrawdownUsd, 4) + ' USD)'],
    ]),
  );
  if (logger) {
    console.log('Session log written: ' + logger.path + ' (' + logger.recordsWritten + ' JSONL records)');
  }
  if (!options.live) {
    console.log('Dry-run: no orders were submitted. Add --live to place post-only quotes.');
  }
}
