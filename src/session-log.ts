/**
 * Structured JSONL session export for quotes, fills, circuit breakers and summaries.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Side } from './quotes.js';

export interface SessionStartRecord {
  type: 'session_start';
  timestamp: string;
  version: string;
  coin: string;
  network: string;
  mode: 'dry-run' | 'live';
  orderUsd: number;
  minSpreadBps: number;
  maxSpreadBps: number;
  maxInventoryUsd: number;
  maxLossUsd: number;
  maxDrawdownUsd: number;
  makerFeeBps: number;
  depthLevels: number;
}

export interface SessionQuoteRecord {
  type: 'quote';
  timestamp: string;
  coin: string;
  mid: number;
  marketSpreadBps: number;
  bookImbalance: number;
  bidDepthUsd: number;
  askDepthUsd: number;
  bidPrice: string | null;
  askPrice: string | null;
  quotedSpreadBps: number;
  skewBps: number;
  inventory: number;
  sessionPnlUsd: number;
}

export interface SessionFillRecord {
  type: 'fill';
  timestamp: string;
  coin: string;
  mode: 'dry-run' | 'live';
  side: Side;
  price: number;
  size: number;
  notionalUsd: number;
  feeUsd: number;
  realisedPnlUsd: number;
  inventory: number;
  sessionPnlUsd: number;
  peakSessionPnlUsd: number;
  drawdownUsd: number;
}

export interface SessionCircuitBreakerRecord {
  type: 'circuit_breaker';
  timestamp: string;
  coin: string;
  reason: string;
  sessionPnlUsd: number;
  peakSessionPnlUsd: number;
  drawdownUsd: number;
}

export interface SessionSummaryRecord {
  type: 'session_summary';
  timestamp: string;
  coin: string;
  network: string;
  mode: 'dry-run' | 'live';
  stopReason: string;
  durationSeconds: number;
  quotesPlaced: number;
  requotes: number;
  fills: number;
  boughtSize: number;
  soldSize: number;
  netInventory: number;
  netInventoryUsd: number;
  realisedPnlUsd: number;
  unrealisedPnlUsd: number;
  makerFeeImpactUsd: number;
  sessionPnlUsd: number;
  peakSessionPnlUsd: number;
  maxDrawdownUsd: number;
  endMid: number;
}

export type SessionRecord =
  | SessionStartRecord
  | SessionQuoteRecord
  | SessionFillRecord
  | SessionCircuitBreakerRecord
  | SessionSummaryRecord;

export class SessionLogger {
  private readonly filePath: string;
  private count = 0;

  constructor(filePath: string) {
    this.filePath = filePath;
    mkdirSync(dirname(filePath), { recursive: true });
  }

  write(record: SessionRecord): void {
    appendFileSync(this.filePath, JSON.stringify(record) + '\n', 'utf8');
    this.count += 1;
  }

  get path(): string {
    return this.filePath;
  }

  get recordsWritten(): number {
    return this.count;
  }
}
