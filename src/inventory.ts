/**
 * Inventory and profit tracking for the market maker.
 *
 * Uses average cost accounting: fills that add to the position move the
 * average entry price, fills that reduce it realise profit or loss.
 */
import type { Side } from './quotes.js';

export interface InventoryState {
  /** Signed position in coins. Positive is long. */
  position: number;
  /** Average entry price of the open position. */
  averageEntry: number;
  realisedPnl: number;
  /** Cumulative fees paid in USD. Negative values represent net maker rebates. */
  fees: number;
  fills: number;
  boughtSize: number;
  soldSize: number;
}

export interface FillResult {
  realised: number;
}

export function createInventory(position = 0, averageEntry = 0): InventoryState {
  return {
    position,
    averageEntry: position === 0 ? 0 : averageEntry,
    realisedPnl: 0,
    fees: 0,
    fills: 0,
    boughtSize: 0,
    soldSize: 0,
  };
}

const EPSILON = 1e-12;

/** Computes the maker fee (positive) or rebate (negative) in USD for a fill. */
export function computeMakerFeeUsd(size: number, price: number, feeBps: number): number {
  return size * price * (feeBps / 10_000);
}

export function applyFill(state: InventoryState, side: Side, size: number, price: number, fee = 0): FillResult {
  if (!(size > 0) || !(price > 0)) {
    throw new Error('Fill size and price must be positive');
  }
  const signed = side === 'buy' ? size : -size;
  const before = state.position;
  const after = before + signed;
  let realised = 0;

  if (Math.abs(before) < EPSILON || Math.sign(before) === Math.sign(signed)) {
    // Adding to the position (or opening it).
    const total = Math.abs(before) + size;
    state.averageEntry = (Math.abs(before) * state.averageEntry + size * price) / total;
  } else {
    const closed = Math.min(size, Math.abs(before));
    realised = before > 0 ? (price - state.averageEntry) * closed : (state.averageEntry - price) * closed;
    state.realisedPnl += realised;
    if (Math.abs(after) < EPSILON) {
      state.averageEntry = 0;
    } else if (Math.sign(after) !== Math.sign(before)) {
      // The fill flipped the position; the remainder opens at the fill price.
      state.averageEntry = price;
    }
  }

  state.position = Math.abs(after) < EPSILON ? 0 : after;
  state.fees += fee;
  state.fills += 1;
  if (side === 'buy') {
    state.boughtSize += size;
  } else {
    state.soldSize += size;
  }
  return { realised };
}

export function unrealisedPnl(state: InventoryState, mid: number): number {
  if (state.position === 0) {
    return 0;
  }
  return state.position > 0
    ? (mid - state.averageEntry) * state.position
    : (state.averageEntry - mid) * -state.position;
}

/** Realised plus unrealised profit, minus fees (or plus maker rebates when fees are negative). */
export function totalPnl(state: InventoryState, mid: number): number {
  return state.realisedPnl + unrealisedPnl(state, mid) - state.fees;
}

export interface SimulatedQuote {
  side: Side;
  price: number;
  size: number;
}

export interface SimulatedFill {
  side: Side;
  price: number;
  size: number;
}

/**
 * Dry-run fill model. A public trade fills a simulated bid when it prints at
 * or below the bid price, and a simulated ask when it prints at or above the
 * ask price. Each quote fills at most once before it is refreshed.
 */
export function simulateTradeFills(quotes: SimulatedQuote[], tradePrice: number): SimulatedFill[] {
  const fills: SimulatedFill[] = [];
  for (const quote of quotes) {
    if (quote.side === 'buy' && tradePrice <= quote.price) {
      fills.push({ side: 'buy', price: quote.price, size: quote.size });
    } else if (quote.side === 'sell' && tradePrice >= quote.price) {
      fills.push({ side: 'sell', price: quote.price, size: quote.size });
    }
  }
  return fills;
}

export interface KillSwitchInput {
  sessionPnl: number;
  maxLossUsd: number;
  peakSessionPnl?: number;
  maxDrawdownUsd?: number;
  lastMarketUpdateMs: number;
  nowMs: number;
  staleMs: number;
}

/** Returns peak-to-trough drawdown in USD (always zero or positive). */
export function computeDrawdownUsd(peakSessionPnl: number, sessionPnl: number): number {
  return Math.max(0, peakSessionPnl - sessionPnl);
}

/** Returns the reason to stop quoting, or undefined when it is safe to continue. */
export function killSwitchReason(input: KillSwitchInput): string | undefined {
  if (input.maxLossUsd > 0 && input.sessionPnl <= -input.maxLossUsd) {
    return 'session loss of ' + (-input.sessionPnl).toFixed(2) + ' USD reached the ' + input.maxLossUsd + ' USD limit';
  }
  if (input.maxDrawdownUsd !== undefined && input.maxDrawdownUsd > 0 && input.peakSessionPnl !== undefined) {
    const drawdown = computeDrawdownUsd(input.peakSessionPnl, input.sessionPnl);
    if (drawdown >= input.maxDrawdownUsd) {
      return 'peak-to-trough drawdown of ' + drawdown.toFixed(2) + ' USD reached the ' + input.maxDrawdownUsd + ' USD limit';
    }
  }
  if (input.staleMs > 0 && input.lastMarketUpdateMs > 0 && input.nowMs - input.lastMarketUpdateMs > input.staleMs) {
    return 'no market data for ' + Math.round((input.nowMs - input.lastMarketUpdateMs) / 1000) + ' seconds';
  }
  return undefined;
}
