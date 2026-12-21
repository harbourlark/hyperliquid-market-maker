/**
 * L2 order book metrics: market spread, top-N depth and book imbalance.
 */
import type { BookTop } from './quotes.js';

export interface L2Level {
  px: string;
  sz: string;
  n?: number;
}

export interface BookMetrics extends BookTop {
  mid: number;
  /** Top-of-book spread in basis points of the mid price. */
  marketSpreadBps: number;
  /** Number of L2 levels aggregated per side. */
  depthLevels: number;
  /** Total notional USD on the top N bid levels. */
  bidDepthUsd: number;
  /** Total notional USD on the top N ask levels. */
  askDepthUsd: number;
  /** Order book imbalance in [-1, 1]: (bidDepth - askDepth) / (bidDepth + askDepth). */
  imbalance: number;
}

export function computeBookMetrics(
  bids: ReadonlyArray<L2Level>,
  asks: ReadonlyArray<L2Level>,
  depthLevels = 5,
): BookMetrics {
  const topBid = bids[0];
  const topAsk = asks[0];
  if (!topBid || !topAsk) {
    throw new Error('Order book has no top bid or ask');
  }
  const bestBid = Number(topBid.px);
  const bestAsk = Number(topAsk.px);
  if (!(bestBid > 0) || !(bestAsk > 0) || bestAsk < bestBid) {
    throw new Error('Order book top is not usable');
  }
  const mid = (bestBid + bestAsk) / 2;
  const marketSpreadBps = mid > 0 ? ((bestAsk - bestBid) / mid) * 10_000 : 0;

  const limit = Math.max(1, Math.floor(depthLevels));
  let bidDepthUsd = 0;
  for (let i = 0; i < Math.min(limit, bids.length); i += 1) {
    const level = bids[i];
    if (level) {
      const px = Number(level.px);
      const sz = Number(level.sz);
      if (px > 0 && sz > 0) {
        bidDepthUsd += px * sz;
      }
    }
  }

  let askDepthUsd = 0;
  for (let i = 0; i < Math.min(limit, asks.length); i += 1) {
    const level = asks[i];
    if (level) {
      const px = Number(level.px);
      const sz = Number(level.sz);
      if (px > 0 && sz > 0) {
        askDepthUsd += px * sz;
      }
    }
  }

  const totalDepth = bidDepthUsd + askDepthUsd;
  const imbalance = totalDepth > 0 ? (bidDepthUsd - askDepthUsd) / totalDepth : 0;

  return {
    bestBid,
    bestAsk,
    mid,
    marketSpreadBps,
    depthLevels: Math.min(limit, Math.max(bids.length, asks.length)),
    bidDepthUsd,
    askDepthUsd,
    imbalance,
  };
}
