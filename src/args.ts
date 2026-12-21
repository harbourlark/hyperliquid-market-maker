import type { QuoteParams } from './quotes.js';
import { validateQuoteParams } from './quotes.js';

export const USAGE = `hyperliquid-market-maker: Avellaneda-Stoikov market making bot for Hyperliquid perpetuals

Usage:
  hl-mm quote  --coin <COIN> [options]            Show current quotes and L2 book metrics for a market
  hl-mm run    --coin <COIN> [options]            Quote on the live WebSocket feeds (dry-run by default)
  hl-mm status [--coin <COIN>] [--address 0x...]  Show account equity, inventory and open orders
  hl-mm cancel [--coin <COIN>] [--live]           Cancel open orders (dry-run lists them)

Quoting options:
  --coin <COIN>              Perpetual to quote, for example BTC, ETH or HYPE (required)
  --order-usd <USD>          Notional per quote (default 25, minimum 10)
  --gamma <N>                Risk aversion (default 0.1)
  --kappa <N>                Order arrival decay (default 1.5)
  --horizon <MINUTES>        Risk horizon (default 10)
  --min-spread-bps <BPS>     Minimum full spread (default 2)
  --max-spread-bps <BPS>     Maximum full spread (default 40)
  --max-inventory-usd <N>    Inventory cap per side (default 250)
  --max-loss-usd <USD>       Kill switch on session loss (default 25, 0 turns it off)
  --max-drawdown-usd <USD>   Circuit breaker on peak-to-trough drawdown (default 0, off)
  --maker-fee-bps <BPS>      Dry-run maker fee or negative rebate in bps (default 1.5)
  --depth-levels <N>         L2 order book levels per side for depth and imbalance (default 5)
  --requote-bps <BPS>        Keep a resting quote within this distance of the target (default 1)
  --refresh <SECONDS>        Minimum seconds between requotes (default 2)
  --stale <SECONDS>          Kill switch when market data stops (default 30)
  --vol-window <MINUTES>     One minute candles used for volatility (default 60)
  --inventory <COINS>        Starting inventory for quote and dry-run (default 0, or the live position)
  --duration <SECONDS>       Stop run after this many seconds (default: run until Ctrl+C)
  --out <PATH>               Export quotes, fills and session summary as JSONL
  --address <0x...>          Account address (or HYPERLIQUID_ACCOUNT_ADDRESS)

Modes:
  --dry-run                  Simulate quoting on live feeds without submitting orders (default)
  --live                     Place real post-only orders (needs HYPERLIQUID_PRIVATE_KEY)
  --testnet                  Use Hyperliquid testnet
  --json                     Print quote as JSON
  -h, --help                 Show this help`;

export interface CommonOptions {
  testnet: boolean;
  live: boolean;
  dryRun: boolean;
  json: boolean;
  address?: string;
}

export interface QuoteOptions extends CommonOptions, QuoteParams {
  coin: string;
  volWindow: number;
  depthLevels: number;
  inventory?: number;
}

export interface RunOptions extends QuoteOptions {
  maxLossUsd: number;
  maxDrawdownUsd: number;
  makerFeeBps: number;
  requoteBps: number;
  refreshSeconds: number;
  staleSeconds: number;
  duration?: number;
  outPath?: string;
}

export interface StatusOptions extends CommonOptions {
  coin?: string;
}

export interface CancelOptions extends CommonOptions {
  coin?: string;
}

export type ParsedArgs =
  | { command: 'help' }
  | { command: 'quote'; options: QuoteOptions }
  | { command: 'run'; options: RunOptions }
  | { command: 'status'; options: StatusOptions }
  | { command: 'cancel'; options: CancelOptions };

const BOOLEAN_FLAGS = new Set(['live', 'dry-run', 'testnet', 'json', 'help', 'h']);

interface RawFlags {
  values: Map<string, string>;
  booleans: Set<string>;
}

function readFlags(argv: string[]): RawFlags {
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (!arg.startsWith('-')) {
      throw new Error('Unexpected argument "' + arg + '". Options start with --.');
    }
    let name = arg.replace(/^--?/, '');
    let inline: string | undefined;
    const eq = name.indexOf('=');
    if (eq >= 0) {
      inline = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    if (BOOLEAN_FLAGS.has(name)) {
      booleans.add(name === 'h' ? 'help' : name);
      continue;
    }
    const value = inline ?? argv[i + 1];
    if (inline === undefined) {
      i += 1;
    }
    if (value === undefined || value.startsWith('--')) {
      throw new Error('Option --' + name + ' needs a value');
    }
    values.set(name, value);
  }
  return { values, booleans };
}

function numberFlag(flags: RawFlags, name: string, fallback: number): number {
  const raw = flags.values.get(name);
  if (raw === undefined) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error('--' + name + ' must be a number, received "' + raw + '"');
  }
  return value;
}

function optionalNumber(flags: RawFlags, name: string): number | undefined {
  return flags.values.has(name) ? numberFlag(flags, name, 0) : undefined;
}

const KNOWN = new Set([
  'coin', 'order-usd', 'gamma', 'kappa', 'horizon', 'min-spread-bps', 'max-spread-bps', 'max-inventory-usd',
  'max-loss-usd', 'max-drawdown-usd', 'maker-fee-bps', 'depth-levels', 'requote-bps', 'refresh', 'stale',
  'vol-window', 'inventory', 'duration', 'out', 'address',
]);

function checkKnown(flags: RawFlags): void {
  for (const name of flags.values.keys()) {
    if (!KNOWN.has(name)) {
      throw new Error('Unknown option --' + name + '. Run with --help to see the options.');
    }
  }
}

function common(flags: RawFlags): CommonOptions {
  const live = flags.booleans.has('live');
  const explicitDryRun = flags.booleans.has('dry-run');
  if (live && explicitDryRun) {
    throw new Error('Cannot combine --live and --dry-run. Choose one mode.');
  }
  const address = flags.values.get('address');
  return {
    testnet: flags.booleans.has('testnet'),
    live,
    dryRun: !live,
    json: flags.booleans.has('json'),
    ...(address !== undefined ? { address } : {}),
  };
}

function requireCoin(flags: RawFlags): string {
  const coin = flags.values.get('coin')?.trim();
  if (!coin) {
    throw new Error('--coin is required, for example --coin BTC');
  }
  return coin;
}

function quoteOptions(flags: RawFlags): QuoteOptions {
  const base = common(flags);
  const orderUsd = numberFlag(flags, 'order-usd', 25);
  const depthLevels = Math.round(numberFlag(flags, 'depth-levels', 5));
  const options: QuoteOptions = {
    ...base,
    coin: requireCoin(flags),
    orderUsd,
    gamma: numberFlag(flags, 'gamma', 0.1),
    kappa: numberFlag(flags, 'kappa', 1.5),
    horizonMinutes: numberFlag(flags, 'horizon', 10),
    minSpreadBps: numberFlag(flags, 'min-spread-bps', 2),
    maxSpreadBps: numberFlag(flags, 'max-spread-bps', 40),
    maxInventoryUsd: numberFlag(flags, 'max-inventory-usd', Math.max(250, orderUsd * 10)),
    volWindow: Math.round(numberFlag(flags, 'vol-window', 60)),
    depthLevels,
  };
  const inventory = optionalNumber(flags, 'inventory');
  if (inventory !== undefined) {
    options.inventory = inventory;
  }
  validateQuoteParams(options);
  if (options.volWindow < 5 || options.volWindow > 5000) {
    throw new Error('--vol-window must be between 5 and 5000 minutes');
  }
  if (options.depthLevels < 1 || options.depthLevels > 20) {
    throw new Error('--depth-levels must be between 1 and 20');
  }
  return options;
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  const [command, ...rest] = argv;
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    return { command: 'help' };
  }
  const flags = readFlags(rest);
  if (flags.booleans.has('help')) {
    return { command: 'help' };
  }
  checkKnown(flags);

  switch (command) {
    case 'quote': {
      const options = quoteOptions(flags);
      if (options.live) {
        throw new Error('quote only reads market data. Use run --live to place orders.');
      }
      return { command: 'quote', options };
    }
    case 'run': {
      const options = quoteOptions(flags);
      const run: RunOptions = {
        ...options,
        maxLossUsd: numberFlag(flags, 'max-loss-usd', 25),
        maxDrawdownUsd: numberFlag(flags, 'max-drawdown-usd', 0),
        makerFeeBps: numberFlag(flags, 'maker-fee-bps', 1.5),
        requoteBps: numberFlag(flags, 'requote-bps', 1),
        refreshSeconds: numberFlag(flags, 'refresh', 2),
        staleSeconds: numberFlag(flags, 'stale', 30),
      };
      const duration = optionalNumber(flags, 'duration');
      if (duration !== undefined) {
        if (duration <= 0) {
          throw new Error('--duration must be a positive number of seconds');
        }
        run.duration = duration;
      }
      const outPath = flags.values.get('out')?.trim();
      if (flags.values.has('out')) {
        if (!outPath) {
          throw new Error('--out requires a non-empty file path');
        }
        run.outPath = outPath;
      }
      if (run.maxLossUsd < 0 || run.maxDrawdownUsd < 0 || run.requoteBps < 0) {
        throw new Error('--max-loss-usd, --max-drawdown-usd and --requote-bps must be zero or more');
      }
      if (run.makerFeeBps < -50 || run.makerFeeBps > 50) {
        throw new Error('--maker-fee-bps must be between -50 and 50 basis points');
      }
      if (run.refreshSeconds < 0.5) {
        throw new Error('--refresh must be at least 0.5 seconds');
      }
      if (run.staleSeconds < 5) {
        throw new Error('--stale must be at least 5 seconds');
      }
      return { command: 'run', options: run };
    }
    case 'status': {
      const coin = flags.values.get('coin');
      return { command: 'status', options: { ...common(flags), ...(coin ? { coin } : {}) } };
    }
    case 'cancel': {
      const coin = flags.values.get('coin');
      return { command: 'cancel', options: { ...common(flags), ...(coin ? { coin } : {}) } };
    }
    default:
      throw new Error('Unknown command "' + command + '". Run with --help to see the commands.');
  }
}
