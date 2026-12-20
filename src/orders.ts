import type { OrderWireInput as MirrorWireOrder } from '@siebly/hyperliquid-api';
import type { ExchangeResponse, OrderResponseData, OrderWireInput } from '@siebly/hyperliquid-api';



export interface OrderOutcome {
  status: 'resting' | 'filled' | 'error' | 'unknown';
  oid?: number;
  filledSize?: string;
  averagePrice?: string;
  message?: string;
}

export function readOrderOutcomes(response: ExchangeResponse<OrderResponseData>, expected: number): OrderOutcome[] {
  if (response.status === 'err') {
    return Array.from({ length: expected }, () => ({ status: 'error' as const, message: response.response }));
  }
  return response.response.data.statuses.map((entry): OrderOutcome => {
    if (typeof entry === 'string') {
      return { status: 'unknown', message: entry };
    }
    if ('error' in entry) {
      return { status: 'error', message: entry.error };
    }
    if ('resting' in entry) {
      return { status: 'resting', oid: entry.resting.oid };
    }
    if ('filled' in entry) {
      return {
        status: 'filled',
        oid: entry.filled.oid,
        filledSize: entry.filled.totalSz,
        averagePrice: entry.filled.avgPx,
      };
    }
    return { status: 'unknown', message: JSON.stringify(entry) };
  });
}

export function describeOutcome(outcome: OrderOutcome): string {
  switch (outcome.status) {
    case 'resting':
      return `resting (oid ${outcome.oid})`;
    case 'filled':
      return `filled ${outcome.filledSize} at ${outcome.averagePrice} (oid ${outcome.oid})`;
    case 'error':
      return `rejected: ${outcome.message ?? 'unknown reason'}`;
    default:
      return outcome.message ?? 'unknown status';
  }
}
