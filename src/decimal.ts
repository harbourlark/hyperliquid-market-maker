/**
 * Fixed-point decimal helpers backed by bigint.
 *
 * Hyperliquid sends prices and sizes as decimal strings. Working with scaled
 * bigints keeps formatting, rounding and weighted averages free of binary
 * floating point drift.
 */

export interface Decimal {
  /** Signed, unscaled value. */
  readonly units: bigint;
  /** Number of decimal places represented by {@link units}. */
  readonly scale: number;
}

const DECIMAL_PATTERN = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

/** Parses a decimal string or finite number (including exponent notation). */
export function parseDecimal(input: string | number): Decimal {
  const text = typeof input === 'number' ? numberToString(input) : input.trim();
  const match = DECIMAL_PATTERN.exec(text);
  if (!match) {
    throw new Error(`Invalid decimal value: "${String(input)}"`);
  }
  const sign = match[1] === '-' ? -1n : 1n;
  const whole = match[2] ?? '0';
  const fraction = match[3] ?? '';
  const exponent = match[4] ? Number(match[4]) : 0;

  let digits = whole + fraction;
  let scale = fraction.length - exponent;
  if (scale < 0) {
    digits += '0'.repeat(-scale);
    scale = 0;
  }
  return { units: sign * BigInt(digits), scale };
}

function numberToString(value: number): string {
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid decimal value: ${value}`);
  }
  return value.toString();
}

function pow10(n: number): bigint {
  return 10n ** BigInt(n);
}

/** Returns the same value expressed with at least `scale` decimal places. */
export function rescale(value: Decimal, scale: number): Decimal {
  if (scale < value.scale) {
    throw new Error('rescale cannot reduce precision');
  }
  return { units: value.units * pow10(scale - value.scale), scale };
}

function align(a: Decimal, b: Decimal): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale);
  return [rescale(a, scale).units, rescale(b, scale).units, scale];
}

export function addDecimal(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = align(a, b);
  return { units: x + y, scale };
}

export function subtractDecimal(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = align(a, b);
  return { units: x - y, scale };
}

export function multiplyDecimal(a: Decimal, b: Decimal): Decimal {
  return { units: a.units * b.units, scale: a.scale + b.scale };
}

export function compareDecimal(a: Decimal, b: Decimal): -1 | 0 | 1 {
  const [x, y] = align(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function isPositive(value: Decimal): boolean {
  return value.units > 0n;
}

export function absDecimal(value: Decimal): Decimal {
  return { units: value.units < 0n ? -value.units : value.units, scale: value.scale };
}

function divideRounded(numerator: bigint, denominator: bigint, mode: 'half-up' | 'down' | 'up'): bigint {
  if (denominator === 0n) {
    throw new Error('Division by zero');
  }
  let n = numerator;
  let d = denominator;
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const negative = n < 0n;
  const absN = negative ? -n : n;
  let quotient = absN / d;
  const remainder = absN % d;
  if (remainder !== 0n) {
    if (mode === 'half-up' && remainder * 2n >= d) {
      quotient += 1n;
    } else if (mode === 'up' && !negative) {
      quotient += 1n;
    } else if (mode === 'down' && negative) {
      quotient += 1n;
    }
  }
  return negative ? -quotient : quotient;
}

/**
 * Divides two decimals and returns the result rounded to `scale` decimal
 * places (half away from zero).
 */
export function divideDecimal(a: Decimal, b: Decimal, scale: number): Decimal {
  const numerator = a.units * pow10(b.scale + scale);
  const denominator = b.units * pow10(a.scale);
  return { units: divideRounded(numerator, denominator, 'half-up'), scale };
}

/** Rounds to `decimals` decimal places, half away from zero. */
export function roundToDecimals(value: Decimal, decimals: number): Decimal {
  if (decimals >= value.scale) {
    return rescale(value, decimals);
  }
  const divisor = pow10(value.scale - decimals);
  return { units: divideRounded(value.units, divisor, 'half-up'), scale: decimals };
}

/** Truncates towards zero to `decimals` decimal places. */
export function truncateToDecimals(value: Decimal, decimals: number): Decimal {
  if (decimals >= value.scale) {
    return rescale(value, decimals);
  }
  const divisor = pow10(value.scale - decimals);
  return { units: value.units / divisor, scale: decimals };
}

/** Converts to a plain decimal string without trailing zeros or exponent notation. */
export function decimalToString(value: Decimal): string {
  const negative = value.units < 0n;
  let digits = (negative ? -value.units : value.units).toString();
  if (value.scale > 0) {
    digits = digits.padStart(value.scale + 1, '0');
    const whole = digits.slice(0, digits.length - value.scale);
    let fraction = digits.slice(digits.length - value.scale);
    fraction = fraction.replace(/0+$/, '');
    digits = fraction.length > 0 ? `${whole}.${fraction}` : whole;
  }
  return negative && /[1-9]/.test(digits) ? `-${digits}` : digits;
}

/** Converts to a number (for display and sorting only). */
export function decimalToNumber(value: Decimal): number {
  return Number(decimalToString(value));
}

/** Number of significant digits, ignoring leading zeros. */
export function significantDigits(value: Decimal): number {
  const digits = (value.units < 0n ? -value.units : value.units).toString().replace(/^0+/, '');
  return digits.length;
}
