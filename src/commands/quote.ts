import type { QuoteOptions } from '../args.js';
import { computeBookMetrics, type BookMetrics } from '../book.js';
import { networkLabel, formatNumber, formatPriceDisplay, formatSigned, padTable } from '../format.js';
import { createRestClient, findMarket, loadPerpMarkets, loadVolatilityCloses } from '../hyperliquid.js';
import { computeQuotes, realisedVolatility } from '../quotes.js';

export async function loadBookMetrics(
  client: ReturnType<typeof createRestClient>,
  coin: string,
  depthLevels = 5,
): Promise<BookMetrics> {
  const book = await client.getOrderBook({ coin });
  const bids = book?.levels[0] ?? [];
  const asks = book?.levels[1] ?? [];
  if (bids.length === 0 || asks.length === 0) {
    throw new Error('Order book for ' + coin + ' is empty');
  }
  return computeBookMetrics(bids, asks, depthLevels);
}

export async function runQuote(options: QuoteOptions): Promise<void> {
  const client = createRestClient(options.testnet);
  const markets = await loadPerpMarkets(client);
  const market = findMarket(markets, options.coin);
  const coin = market.asset.name;
  const [book, closes] = await Promise.all([
    loadBookMetrics(client, coin, options.depthLevels),
    loadVolatilityCloses(client, coin, options.volWindow),
  ]);
  const sigma = realisedVolatility(closes);
  const inventory = options.inventory ?? 0;
  const plan = computeQuotes(book, inventory, sigma, options, market.asset.szDecimals);

  if (options.json) {
    console.log(JSON.stringify({ coin, network: networkLabel(options.testnet), book, inventory, ...plan }, null, 2));
    return;
  }

  console.log(coin + ' perpetual on ' + networkLabel(options.testnet));
  console.log(
    padTable([
      ['Best bid', formatPriceDisplay(book.bestBid)],
      ['Best ask', formatPriceDisplay(book.bestAsk)],
      ['Mid', formatPriceDisplay(plan.mid)],
      ['Market spread', formatNumber(book.marketSpreadBps, 2) + ' bps'],
      [
        'L2 depth (top ' + book.depthLevels + ')',
        'bid ' + formatNumber(book.bidDepthUsd, 0) + ' USD | ask ' + formatNumber(book.askDepthUsd, 0) +
          ' USD | imbalance ' + formatSigned(book.imbalance, 2),
      ],
      ['Volatility (1m, ' + closes.length + ' candles)', formatNumber(sigma * 10_000, 2) + ' bps'],
      ['Inventory', formatNumber(inventory, 6) + ' ' + coin + ' (' + formatNumber(plan.inventoryUnits, 2) + ' order sizes)'],
      ['Reservation price', formatPriceDisplay(plan.reservation) + ' (skew ' + formatSigned(plan.skewBps, 2) + ' bps)'],
      ['Model spread', formatNumber(plan.modelSpreadBps, 2) + ' bps'],
      ['Quoted spread', formatNumber(plan.spreadBps, 2) + ' bps'],
    ]),
  );
  console.log('');
  console.log(
    padTable([
      ['Side', 'Price', 'Size', 'Notional (USD)'],
      ['bid', plan.bid ? formatPriceDisplay(plan.bid.price) : 'paused', plan.bid?.size ?? '-', plan.bid ? formatNumber(plan.bid.notional) : '-'],
      ['ask', plan.ask ? formatPriceDisplay(plan.ask.price) : 'paused', plan.ask?.size ?? '-', plan.ask ? formatNumber(plan.ask.notional) : '-'],
    ]),
  );
  for (const note of plan.notes) {
    console.log('Note: ' + note);
  }
}
