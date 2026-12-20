/**
 * Avellaneda-Stoikov quoting with inventory skew.
 *
 * With mid price s, inventory q (in multiples of the order size), risk
 * aversion gamma, order arrival decay kappa, volatility sigma (per minute, in
 * basis points of price) and horizon tau (minutes). Distances are measured in
 * basis points, so the same gamma and kappa give comparable quotes on every
 * market:
 *
 *   reservation shift  = -q * gamma * sigma^2 * tau           (basis points)
 *   optimal spread     = gamma * sigma^2 * tau + (2 / gamma) * ln(1 + gamma / kappa)   (basis points)
 *   bid = r - delta / 2,  ask = r + delta / 2,  with r = s * (1 + shift / 10,000)
 *   bid = r - delta / 2,  ask = r + delta / 2
 *
 * The spread is then clamped between the configured minimum and maximum, and
 * both quotes are kept on the passive side of the book so post-only orders rest.
 */
import { formatPrice, formatSize } from './precision.js';

export type Side = 'buy' | 'sell';

export interface QuoteParams {
  /** Risk aversion, per basis point. Larger values skew quotes harder against inventory. */
  gamma: number;
  /** Order arrival decay, per basis point. Larger values mean fills arrive closer to the mid, giving tighter spreads. */
  kappa: number;
  /** Risk horizon in minutes. */
  horizonMinutes: number;
  /** Minimum full spread between bid and ask, in basis points of the mid. */
  minSpreadBps: number;
  /** Maximum full spread between bid and ask, in basis points of the mid. */
  maxSpreadBps: number;
  /** Order size per quote, in USD notional. */
  orderUsd: number;
  /** Maximum absolute inventory, in USD notional. */
  maxInventoryUsd: number;
}

export interface BookTop {
  bestBid: number;
  bestAsk: number;
}

export interface Quote {
  side: Side;
  price: string;
  size: string;
  /** Notional in USD. */
  notional: number;
}

export interface QuotePlan {
  mid: number;
  reservation: number;
  /** Full spread used, in basis points. */
  spreadBps: number;
  /** Raw Avellaneda-Stoikov spread before clamping, in basis points. */
  modelSpreadBps: number;
  /** Inventory in multiples of the order size, signed (positive is long). */
  inventoryUnits: number;
  /** Shift of the reservation price from the mid, in basis points. */
  skewBps: number;
  sigmaPerMinute: number;
  bid?: Quote;
  ask?: Quote;
  notes: string[];
}

export const MIN_ORDER_USD = 10;

export function validateQuoteParams(params: QuoteParams): void {
  const positive: Array<[string, number]> = [
    ['gamma', params.gamma],
    ['kappa', params.kappa],
    ['horizon', params.horizonMinutes],
    ['order size', params.orderUsd],
    ['max inventory', params.maxInventoryUsd],
  ];
  for (const [name, value] of positive) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(name + ' must be a positive number, received ' + value);
    }
  }
  if (params.orderUsd < MIN_ORDER_USD) {
    throw new Error('order size must be at least ' + MIN_ORDER_USD + ' USD, the Hyperliquid minimum order value');
  }
  if (!Number.isFinite(params.minSpreadBps) || params.minSpreadBps < 0) {
    throw new Error('minimum spread must be zero or more basis points, received ' + params.minSpreadBps);
  }
  if (!Number.isFinite(params.maxSpreadBps) || params.maxSpreadBps <= params.minSpreadBps) {
    throw new Error('maximum spread must be greater than the minimum spread (' + params.minSpreadBps + ' bps)');
  }
  if (params.maxInventoryUsd < params.orderUsd) {
    throw new Error('max inventory must be at least one order size');
  }
}

/** Standard deviation of one minute log returns, as a fraction. */
export function realisedVolatility(closes: number[]): number {
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i += 1) {
    const prev = closes[i - 1] ?? 0;
    const cur = closes[i] ?? 0;
    if (prev > 0 && cur > 0) {
      returns.push(Math.log(cur / prev));
    }
  }
  if (returns.length < 2) {
    return 0;
  }
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (returns.length - 1);
  return Math.sqrt(variance);
}

/** Smallest price increment at a given price for a perpetual with szDecimals. */
export function tickSize(price: number, szDecimals: number): number {
  const maxDecimals = 6 - szDecimals;
  const digits = Math.floor(Math.log10(price)) + 1;
  const sigFigDecimals = 5 - digits;
  const decimals = Math.max(0, Math.min(maxDecimals, sigFigDecimals));
  return 10 ** -decimals;
}

export function midOf(book: BookTop): number {
  return (book.bestBid + book.bestAsk) / 2;
}

export function computeQuotes(
  book: BookTop,
  inventory: number,
  sigmaPerMinute: number,
  params: QuoteParams,
  szDecimals: number,
): QuotePlan {
  if (!(book.bestBid > 0) || !(book.bestAsk > 0) || book.bestAsk < book.bestBid) {
    throw new Error('Order book top is not usable');
  }
  const mid = midOf(book);
  const orderSize = params.orderUsd / mid;
  const inventoryUnits = orderSize > 0 ? inventory / orderSize : 0;
  const sigmaBps = sigmaPerMinute * 10_000;
  const varianceTermBps = params.gamma * sigmaBps ** 2 * params.horizonMinutes;

  const skewBps = inventoryUnits === 0 ? 0 : -inventoryUnits * varianceTermBps;
  const reservation = mid * (1 + skewBps / 10_000);
  const modelSpreadBps = varianceTermBps + (2 / params.gamma) * Math.log(1 + params.gamma / params.kappa);
  const spreadBps = Math.min(params.maxSpreadBps, Math.max(params.minSpreadBps, modelSpreadBps));
  const halfSpread = ((spreadBps / 10_000) * mid) / 2;

  const notes: string[] = [];
  let rawBid = reservation - halfSpread;
  let rawAsk = reservation + halfSpread;

  // Inventory skew can push both quotes past the mid. Keep each quote on its own
  // side of the mid, and never cross the best opposite price, so post-only orders rest.
  const tick = tickSize(mid, szDecimals);
  if (rawBid > mid) {
    rawBid = Math.min(mid, book.bestAsk - tick);
    notes.push('bid held at the mid after the inventory skew');
  } else if (rawBid >= book.bestAsk) {
    rawBid = book.bestAsk - tick;
    notes.push('bid moved one tick below the best ask to stay post-only');
  }
  if (rawAsk < mid) {
    rawAsk = Math.max(mid, book.bestBid + tick);
    notes.push('ask held at the mid after the inventory skew');
  } else if (rawAsk <= book.bestBid) {
    rawAsk = book.bestBid + tick;
    notes.push('ask moved one tick above the best bid to stay post-only');
  }

  const plan: QuotePlan = {
    mid,
    reservation,
    spreadBps,
    modelSpreadBps,
    inventoryUnits,
    skewBps,
    sigmaPerMinute,
    notes,
  };

  const inventoryUsd = inventory * mid;
  const size = formatSize(orderSize, szDecimals, 'nearest');
  const sizeNumber = Number(size);

  // Inventory cap: stop adding to the side that would breach the cap.
  if (inventoryUsd + sizeNumber * mid > params.maxInventoryUsd + 1e-9) {
    notes.push('bid paused: a buy would take inventory above the ' + params.maxInventoryUsd + ' USD cap');
  } else if (rawBid > 0) {
    const price = formatPrice(rawBid, szDecimals, 'down');
    plan.bid = { side: 'buy', price, size, notional: Number(price) * sizeNumber };
  }
  if (-inventoryUsd + sizeNumber * mid > params.maxInventoryUsd + 1e-9) {
    notes.push('ask paused: a sell would take inventory below the -' + params.maxInventoryUsd + ' USD cap');
  } else if (rawAsk > 0) {
    const price = formatPrice(rawAsk, szDecimals, 'up');
    plan.ask = { side: 'sell', price, size, notional: Number(price) * sizeNumber };
  }

  if (plan.bid && plan.ask && Number(plan.bid.price) >= Number(plan.ask.price)) {
    plan.ask.price = formatPrice(Number(plan.bid.price) + tick, szDecimals, 'up');
    plan.ask.notional = Number(plan.ask.price) * sizeNumber;
  }
  return plan;
}

/** True when a resting quote is close enough to the target to keep it (saves cancel and replace traffic). */
export function quoteStillGood(restingPrice: string, targetPrice: string, toleranceBps: number, mid: number): boolean {
  const diff = Math.abs(Number(restingPrice) - Number(targetPrice));
  return diff <= (toleranceBps / 10_000) * mid + 1e-12;
}
