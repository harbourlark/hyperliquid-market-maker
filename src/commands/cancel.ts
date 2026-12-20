import type { CancelOptions } from '../args.js';
import { formatPriceDisplay, networkLabel } from '../format.js';
import { createRestClient, normaliseAddress, requirePrivateKey } from '../hyperliquid.js';

export async function runCancel(options: CancelOptions): Promise<void> {
  if (options.live) {
    requirePrivateKey();
  }
  const address = normaliseAddress(options.address ?? process.env.HYPERLIQUID_ACCOUNT_ADDRESS, 'Account address');
  const client = createRestClient(options.testnet, options.live);
  const coin = options.coin?.toLowerCase();
  const orders = (await client.getFrontendOpenOrders({ user: address })).filter(
    (order) => !coin || order.coin.toLowerCase() === coin,
  );
  console.log('Account ' + address + ' on ' + networkLabel(options.testnet) + ': ' + orders.length + ' open order(s)' +
    (options.coin ? ' for ' + options.coin : ''));
  for (const order of orders) {
    console.log('  ' + (order.side === 'B' ? 'buy' : 'sell') + ' ' + order.sz + ' ' + order.coin + ' at ' +
      formatPriceDisplay(order.limitPx) + ' (order id ' + order.oid + ')');
  }
  if (orders.length === 0) {
    return;
  }
  if (!options.live) {
    console.log('Dry-run: no orders were cancelled. Add --live to cancel these orders.');
    return;
  }
  const response = await client.cancelOrders({ cancels: orders.map((order) => ({ a: order.coin, o: order.oid })) });
  if (response.status === 'err') {
    throw new Error('Cancel failed: ' + response.response);
  }
  const ok = response.response.data.statuses.filter((status) => status === 'success').length;
  console.log('Cancelled ' + ok + ' of ' + orders.length + ' order(s).');
}
