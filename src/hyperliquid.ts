/**
 * Thin helpers around @siebly/hyperliquid-api.
 */
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import {
  RestClient,
  WebsocketClient,
  type PerpAsset,
  type PerpAssetContext,
} from '@siebly/hyperliquid-api';

export function loadDotEnv(): void {
  if (existsSync('.env')) {
    try {
      loadEnvFile('.env');
    } catch {
      // Ignore unreadable .env files; explicit environment variables still apply.
    }
  }
}

export function createRestClient(testnet: boolean, withSigner = false): RestClient {
  const privateKey = process.env.HYPERLIQUID_PRIVATE_KEY?.trim();
  const accountAddress = process.env.HYPERLIQUID_ACCOUNT_ADDRESS?.trim();
  return new RestClient({
    testnet,
    ...(withSigner && privateKey ? { privateKey } : {}),
    ...(accountAddress ? { accountAddress } : {}),
  });
}

const quietLogger = {
  trace: (): void => {},
  info: (): void => {},
  error: (...params: unknown[]): void => {
    console.error(...params);
  },
};

/** WebSocket client with a 10 second connection timeout for reliable connections on slower links. */
export function createWebsocketClient(testnet: boolean): WebsocketClient {
  return new WebsocketClient({ testnet, connectionTimeout: 10_000 }, quietLogger);
}

export function requirePrivateKey(): string {
  const key = process.env.HYPERLIQUID_PRIVATE_KEY?.trim();
  if (!key) {
    throw new Error(
      'HYPERLIQUID_PRIVATE_KEY is required with --live. Use a dedicated Hyperliquid API Wallet (Agent Wallet), never your main wallet.',
    );
  }
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) {
    throw new Error('HYPERLIQUID_PRIVATE_KEY must be a 32 byte hex private key');
  }
  return key;
}

export function normaliseAddress(value: string | undefined, label: string): string {
  const address = value?.trim();
  if (!address) {
    throw new Error(`${label} is required. Pass --address 0x... or set HYPERLIQUID_ACCOUNT_ADDRESS.`);
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error(`${label} must be a 42 character hex address starting with 0x`);
  }
  return address.toLowerCase();
}

export interface PerpMarket {
  index: number;
  asset: PerpAsset;
  context: PerpAssetContext;
}

export async function loadPerpMarkets(client: RestClient): Promise<PerpMarket[]> {
  const [meta, contexts] = await client.getPerpAssetContexts();
  const markets: PerpMarket[] = [];
  meta.universe.forEach((asset, index) => {
    const context = contexts[index];
    if (context && !asset.isDelisted) {
      markets.push({ index, asset, context });
    }
  });
  return markets;
}

/** Finds a perpetual by name, matching exactly first and then case-insensitively. */
export function findMarket(markets: PerpMarket[], coin: string): PerpMarket {
  const exact = markets.find((market) => market.asset.name === coin);
  if (exact) {
    return exact;
  }
  const lower = coin.toLowerCase();
  const insensitive = markets.filter((market) => market.asset.name.toLowerCase() === lower);
  if (insensitive.length === 1 && insensitive[0]) {
    return insensitive[0];
  }
  throw new Error(`Unknown perpetual "${coin}". Check the coin name, for example BTC, ETH or HYPE.`);
}

export function midPriceOf(market: PerpMarket): string {
  return market.context.midPx ?? market.context.markPx;
}

export function networkName(testnet: boolean): string {
  return testnet ? 'testnet' : 'mainnet';
}

export interface AccountPosition {
  /** Signed size in coins. */
  size: number;
  entryPrice: number;
}

export async function loadPosition(client: RestClient, address: string, coin: string): Promise<AccountPosition> {
  const summary = await client.getPerpAccountSummary({ user: address });
  const entry = summary.assetPositions.find((item) => item.position.coin === coin);
  if (!entry) {
    return { size: 0, entryPrice: 0 };
  }
  return { size: Number(entry.position.szi), entryPrice: Number(entry.position.entryPx ?? 0) };
}

export async function loadVolatilityCloses(client: RestClient, coin: string, minutes: number): Promise<number[]> {
  const endTime = Date.now();
  const candles = await client.getCandles({ coin, interval: '1m', startTime: endTime - minutes * 60_000, endTime });
  return candles.map((candle) => Number(candle.c)).filter((value) => value > 0);
}
