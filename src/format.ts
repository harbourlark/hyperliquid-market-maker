export function formatTime(date = new Date()): string {
  return date.toISOString().slice(11, 23);
}

export function formatNumber(value: number, maxDecimals = 2): string {
  return value.toLocaleString('en-GB', { minimumFractionDigits: 0, maximumFractionDigits: maxDecimals });
}

export function formatPriceDisplay(value: number | string): string {
  const n = typeof value === 'string' ? Number(value) : value;
  const decimals = n >= 1000 ? 2 : n >= 1 ? 4 : 8;
  return n.toLocaleString('en-GB', { maximumFractionDigits: decimals });
}

export function formatSigned(value: number, decimals = 2): string {
  if (Math.abs(value) < 0.5 * 10 ** -decimals) {
    value = 0;
  }
  const text = formatNumber(Math.abs(value), decimals);
  return value < 0 ? '-' + text : value > 0 ? '+' + text : text;
}

export function networkLabel(testnet: boolean): string {
  return testnet ? 'testnet' : 'mainnet';
}

export function padTable(rows: string[][]): string {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, cell.length);
    });
  }
  return rows
    .map((row) => row.map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0))).join('  ').trimEnd())
    .join('\n');
}
