import type { QuoteOptions } from '../args.js';
import { networkLabel, formatNumber, formatPriceDisplay, formatSigned, padTable } from '../format.js';
import { createRestClient, findMarket, loadPerpMarkets, loadVolatilityCloses } from '../hyperliquid.js';
import { computeQuotes, realisedVolatility, type BookTop } from '../quotes.js';

export async function loadBookTop(client: ReturnType<typeof createRestClient>, coin: string): Promise<BookTop> {
  const book = await client.getOrderBook({ coin });
  const bid = book?.levels[0]?.[0];
  const ask = book?.levels[1]?.[0];
  if (!bid || !ask) {
    throw new Error('Order book for ' + coin + ' is empty');
  }
  return { bestBid: Number(bid.px), bestAsk: Number(ask.px) };
}

export async function runQuote(options: QuoteOptions): Promise<void> {
  const client = createRestClient(options.testnet);
  const markets = await loadPerpMarkets(client);
  const market = findMarket(markets, options.coin);
  const coin = market.asset.name;
  const [book, closes] = await Promise.all([
    loadBookTop(client, coin),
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
