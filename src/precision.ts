/**
 * Hyperliquid price and size formatting rules for perpetuals.
 *
 * Prices: up to 5 significant figures, and at most (6 - szDecimals) decimal
 * places. Integer prices are always valid, regardless of significant figures.
 * Sizes: at most szDecimals decimal places.
 * Canonical wire strings never carry trailing zeros.
 */
import {
  type Decimal,
  decimalToString,
  parseDecimal,
  roundToDecimals,
  truncateToDecimals,
} from './decimal.js';

export const PERP_MAX_DECIMALS = 6;
export const MAX_SIGNIFICANT_FIGURES = 5;

export type RoundingMode = 'nearest' | 'down' | 'up';

function assertSzDecimals(szDecimals: number): void {
  if (!Number.isInteger(szDecimals) || szDecimals < 0 || szDecimals > PERP_MAX_DECIMALS) {
    throw new Error(`szDecimals must be an integer between 0 and ${PERP_MAX_DECIMALS}, received ${szDecimals}`);
  }
}

/** Maximum decimal places allowed for a perpetual price. */
export function maxPriceDecimals(szDecimals: number): number {
  assertSzDecimals(szDecimals);
  return PERP_MAX_DECIMALS - szDecimals;
}

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

function absUnits(value: Decimal): bigint {
  return value.units < 0n ? -value.units : value.units;
}

/** True when the decimal has no fractional part. */
export function isIntegerDecimal(value: Decimal): boolean {
  return !decimalToString(value).includes('.');
}

/**
 * Position of the most significant digit, as a power of ten.
 * 1234.5 gives 3, 0.00123 gives -3.
 */
export function magnitude(value: Decimal): number {
  const digits = absUnits(value).toString();
  if (digits === '0') {
    throw new Error('Zero has no magnitude');
  }
  return digits.length - 1 - value.scale;
}

/** Rounds to `decimals` decimal places in the requested direction. `decimals` may be negative. */
function roundAtDecimals(value: Decimal, decimals: number, mode: RoundingMode): Decimal {
  if (decimals >= 0) {
    if (mode === 'nearest') {
      return roundToDecimals(value, decimals);
    }
    if (decimals >= value.scale) {
      return value;
    }
    const factor = pow10(value.scale - decimals);
    const truncated = value.units / factor;
    const exact = value.units % factor === 0n;
    if (exact || mode === 'down') {
      return { units: truncated, scale: decimals };
    }
    return { units: truncated + 1n, scale: decimals };
  }
  // Negative decimals: round to a multiple of 10^(-decimals), then express as an integer.
  const factor = pow10(-decimals);
  const scaled: Decimal = { units: value.units, scale: value.scale - decimals };
  const rounded = roundAtDecimals(scaled, 0, mode);
  return { units: rounded.units * factor, scale: 0 };
}

/**
 * Rounds a perpetual price to a valid Hyperliquid tick and returns the
 * canonical string (no trailing zeros).
 */
export function formatPrice(
  price: string | number | Decimal,
  szDecimals: number,
  mode: RoundingMode = 'nearest',
): string {
  const maxDecimals = maxPriceDecimals(szDecimals);
  const value = typeof price === 'object' ? price : parseDecimal(price);
  if (value.units <= 0n) {
    throw new Error(`Price must be greater than zero, received ${decimalToString(value)}`);
  }
  if (isIntegerDecimal(value)) {
    return decimalToString(truncateToDecimals(value, 0));
  }

  const sigFigDecimals = MAX_SIGNIFICANT_FIGURES - 1 - magnitude(value);
  // Integer prices are always allowed, so never round coarser than whole units.
  const allowedDecimals = Math.max(0, Math.min(maxDecimals, sigFigDecimals));
  const rounded = roundAtDecimals(value, allowedDecimals, mode);
  if (rounded.units <= 0n) {
    throw new Error(`Price ${decimalToString(value)} rounds to zero at Hyperliquid precision`);
  }
  return decimalToString(rounded);
}

/**
 * Formats an order size to szDecimals decimal places, rounding down by
 * default so the submitted size never exceeds the requested size.
 */
export function formatSize(
  size: string | number | Decimal,
  szDecimals: number,
  mode: RoundingMode = 'down',
): string {
  assertSzDecimals(szDecimals);
  const value = typeof size === 'object' ? size : parseDecimal(size);
  if (value.units <= 0n) {
    throw new Error(`Size must be greater than zero, received ${decimalToString(value)}`);
  }
  const rounded = roundAtDecimals(value, szDecimals, mode);
  if (rounded.units <= 0n) {
    throw new Error(`Size ${decimalToString(value)} rounds to zero with szDecimals=${szDecimals}`);
  }
  return decimalToString(rounded);
}
