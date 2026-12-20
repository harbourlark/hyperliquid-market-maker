import type { OrderWireInput, Trade, UserFill } from '@siebly/hyperliquid-api';
import type { RunOptions } from '../args.js';
import { formatNumber, formatPriceDisplay, formatSigned, formatTime, networkLabel } from '../format.js';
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
  createInventory,
  killSwitchReason,
  simulateTradeFills,
  totalPnl,
  type InventoryState,
} from '../inventory.js';
import { readOrderOutcomes } from '../orders.js';
import { computeQuotes, quoteStillGood, realisedVolatility, type QuotePlan, type Side } from '../quotes.js';
import { loadBookTop } from './quote.js';

interface RestingQuote {
  price: string;
  size: number;
  oid?: number;
}

const VOL_REFRESH_MS = 60_000;
const POSITION_SYNC_MS = 30_000;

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

  let book = await loadBookTop(client, coin);
  let closes = await loadVolatilityCloses(client, coin, options.volWindow);
  let sigma = realisedVolatility(closes);
  let lastVolRefresh = Date.now();

  const livePosition = address ? await loadPosition(client, address, coin) : { size: 0, entryPrice: 0 };
  const startInventory = options.inventory ?? (options.live ? livePosition.size : 0);
  const inventory: InventoryState = createInventory(
    startInventory,
    options.live && options.inventory === undefined && livePosition.size !== 0
      ? livePosition.entryPrice
      : (book.bestBid + book.bestAsk) / 2,
  );
  const startPnl = totalPnl(inventory, (book.bestBid + book.bestAsk) / 2);

  const mode = options.live ? 'live' : 'dry-run';
  console.log('Market maker for ' + coin + ' on ' + networkLabel(options.testnet) + ' (' + mode + ')');
  console.log(
    'Order size ' + options.orderUsd + ' USD, gamma ' + options.gamma + ', kappa ' + options.kappa +
      ', horizon ' + options.horizonMinutes + ' min, spread ' + options.minSpreadBps + ' to ' + options.maxSpreadBps +
      ' bps, inventory cap ' + options.maxInventoryUsd + ' USD, loss limit ' +
      (options.maxLossUsd > 0 ? options.maxLossUsd + ' USD' : 'off'),
  );
  console.log('Starting inventory ' + formatNumber(inventory.position, 6) + ' ' + coin + '\n');

  const resting: Record<Side, RestingQuote | undefined> = { buy: undefined, sell: undefined };
  const seenFills = new Set<string>();
  let lastMarketUpdate = Date.now();
  let lastRequote = 0;
  let lastPositionSync = Date.now();
  let lastPrinted = '';
  let stopReason: string | undefined;
  let quotesPlaced = 0;
  let requotes = 0;
  let busy: Promise<void> = Promise.resolve();
  let stopped = false;

  const mid = (): number => (book.bestBid + book.bestAsk) / 2;
  const sessionPnl = (): number => totalPnl(inventory, mid()) - startPnl;

  function logFill(side: Side, size: number, price: number, tag: string): void {
    console.log(
      '[' + formatTime() + '] ' + tag + side + ' filled: ' + formatNumber(size, 6) + ' ' + coin + ' at ' +
        formatPriceDisplay(price) + '. Inventory ' + formatNumber(inventory.position, 6) + ', session PnL ' +
        formatSigned(sessionPnl()) + ' USD',
    );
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

    const reason = killSwitchReason({
      sessionPnl: sessionPnl(),
      maxLossUsd: options.maxLossUsd,
      lastMarketUpdateMs: lastMarketUpdate,
      nowMs: now,
      staleMs: options.staleSeconds * 1000,
    });
    if (reason) {
      stopReason = 'Kill switch: ' + reason;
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
      formatNumber(plan.spreadBps, 2) + ' bps | skew ' + formatNumber(plan.skewBps, 2) + ' bps | inv ' +
      formatNumber(inventory.position, 6);
    if ((toCancel.length > 0 || toPlace.length > 0) && line !== lastPrinted) {
      const prefix = options.live ? '' : '[dry-run] ';
      console.log('[' + formatTime() + '] ' + prefix + 'quotes ' + line);
      lastPrinted = line;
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
      applyFill(inventory, fill.side, fill.size, fill.price);
      logFill(fill.side, fill.size, fill.price, '[dry-run] simulated ');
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
    applyFill(inventory, side, size, Number(fill.px), Number(fill.fee) || 0);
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
    logFill(side, size, Number(fill.px), '');
    schedule(() => refreshQuotes(true));
  }

  const ws = createWebsocketClient(options.testnet);
  ws.on('message', (event) => {
    if (event.channel === 'bbo') {
      const data = event.data;
      if (data.coin !== coin) {
        return;
      }
      const bid = data.bbo[0];
      const ask = data.bbo[1];
      if (bid && ask) {
        book = { bestBid: Number(bid.px), bestAsk: Number(ask.px) };
        lastMarketUpdate = Date.now();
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

  await ws.subscribe({ type: 'bbo', coin });
  await ws.subscribe({ type: 'trades', coin });
  if (address) {
    await ws.subscribe({ type: 'userFills', user: address });
  }
  console.log('Streaming bbo and trades' + (address ? ' and account fills' : '') + '. Press Ctrl+C to stop.\n');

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

  console.log('\n' + (stopReason ?? 'Stopped.'));
  console.log(
    'Summary (' + mode + '): ' + inventory.fills + ' fills, bought ' + formatNumber(inventory.boughtSize, 6) + ', sold ' +
      formatNumber(inventory.soldSize, 6) + ' ' + coin + ', ' + quotesPlaced + ' quotes placed, ' + requotes + ' requotes.',
  );
  console.log(
    'Ending inventory ' + formatNumber(inventory.position, 6) + ' ' + coin + ', realised ' +
      formatSigned(inventory.realisedPnl) + ' USD, session PnL ' + formatSigned(sessionPnl()) + ' USD at mid ' +
      formatPriceDisplay(mid()),
  );
  if (!options.live) {
    console.log('Dry-run: no orders were submitted. Add --live to place post-only quotes.');
  }
}
