import type { StatusOptions } from '../args.js';
import { formatNumber, formatPriceDisplay, formatSigned, networkLabel, padTable } from '../format.js';
import { createRestClient, normaliseAddress } from '../hyperliquid.js';

export async function runStatus(options: StatusOptions): Promise<void> {
  const address = normaliseAddress(options.address ?? process.env.HYPERLIQUID_ACCOUNT_ADDRESS, 'Account address');
  const client = createRestClient(options.testnet);
  const [summary, openOrders] = await Promise.all([
    client.getPerpAccountSummary({ user: address }),
    client.getFrontendOpenOrders({ user: address }),
  ]);
  const coin = options.coin?.toLowerCase();
  const positions = summary.assetPositions.filter((item) => !coin || item.position.coin.toLowerCase() === coin);
  const orders = openOrders.filter((order) => !coin || order.coin.toLowerCase() === coin);

  console.log('Account ' + address + ' on ' + networkLabel(options.testnet));
  console.log('Account value ' + formatNumber(Number(summary.marginSummary.accountValue)) + ' USD, withdrawable ' +
    formatNumber(Number(summary.withdrawable)) + ' USD\n');

  console.log('Positions');
  if (positions.length === 0) {
    console.log('  none');
  } else {
    console.log(
      padTable([
        ['Coin', 'Size', 'Entry', 'Value (USD)', 'Unrealised (USD)'],
        ...positions.map((item) => [
          item.position.coin,
          item.position.szi,
          item.position.entryPx ? formatPriceDisplay(item.position.entryPx) : '-',
          formatNumber(Number(item.position.positionValue)),
          formatSigned(Number(item.position.unrealizedPnl)),
        ]),
      ]).replace(/^/gm, '  '),
    );
  }

  console.log('\nOpen orders');
  if (orders.length === 0) {
    console.log('  none');
  } else {
    console.log(
      padTable([
        ['Coin', 'Side', 'Price', 'Size', 'Type', 'Order id'],
        ...orders.map((order) => [
          order.coin,
          order.side === 'B' ? 'buy' : 'sell',
          formatPriceDisplay(order.limitPx),
          order.sz,
          order.orderType ?? '-',
          String(order.oid),
        ]),
      ]).replace(/^/gm, '  '),
    );
  }
}
