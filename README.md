# hyperliquid-market-maker

![hyperliquid-market-maker demo: live BTC quotes and dry-run WebSocket quoting](https://raw.githubusercontent.com/harbourlark/hyperliquid-market-maker/main/assets/demo.gif)

A TypeScript market making bot for Hyperliquid perpetuals, built with [`@siebly/hyperliquid-api`](https://www.npmjs.com/package/@siebly/hyperliquid-api), the leading community maintained open-source SDK for Hyperliquid.

It computes Avellaneda-Stoikov reservation prices and spreads from realised volatility, skews quotes against inventory, and streams live `bbo` and `trades` WebSocket feeds. Dry-run mode is on by default so you can inspect quoting and simulated fills before sending an order. Add `--live` to place post-only (`Alo`) limit quotes on Hyperliquid.

## Features

- **Avellaneda-Stoikov quoting**: computes reservation price and optimal spread from rolling one-minute realised volatility (`gamma`, `kappa`, `horizon`), then clamps the spread between `--min-spread-bps` and `--max-spread-bps`.
- **Inventory skew and caps**: shifts quotes to shed excess long or short inventory and pauses the side that would breach `--max-inventory-usd`.
- **Post-only quotes**: keeps bids below the best ask and asks above the best bid, submitting `Alo` limit orders in live mode and batch-cancelling stale quotes when the mid moves past `--requote-bps`.
- **Live WebSocket feeds**: subscribes to `bbo`, `trades` and (with an account address) `userFills` via `WebsocketClient` with a 10 second connection timeout.
- **Dry-run simulation**: simulates fills from the live `trades` stream and reports inventory, realised profit and session PnL without placing any orders.
- **Kill switches**: stops quoting and cancels resting live orders if session loss hits `--max-loss-usd` or market data stalls for `--stale` seconds.
- **Account tools**: `quote` previews quotes as a table or JSON, `status` shows account equity, inventory and open orders, and `cancel` lists or cancels open orders.
- **Mainnet and testnet**: pass `--testnet` to any command.

## Requirements

- Node.js 20 or newer

## Installation

```bash
git clone https://github.com/harbourlark/hyperliquid-market-maker.git
cd hyperliquid-market-maker
npm install
npm run build
npm link   # optional, makes the "hl-mm" command available globally
```

Run commands with `node dist/cli.js` or, after `npm link`, with `hl-mm`.

## Configuration

Copy `.env.example` to `.env` and fill in the values you need. `quote`, `status` (with `--address`), dry-run `cancel` and dry-run `run` need no private key.

```bash
cp .env.example .env
```

| Variable | Needed for | Description |
| --- | --- | --- |
| `HYPERLIQUID_PRIVATE_KEY` | `run --live`, `cancel --live` | Private key of a dedicated Hyperliquid API Wallet (Agent Wallet). Never use your main wallet private key. |
| `HYPERLIQUID_ACCOUNT_ADDRESS` | `run --live`, `status`, `cancel` | Public `0x...` address of the main account the API wallet trades for. |

## Examples

### Preview quotes (`quote`)

```bash
node dist/cli.js quote --coin BTC
```

Example output:

```text
BTC perpetual on mainnet
Best bid                     46,579
Best ask                     46,580
Mid                          46,579.5
Volatility (1m, 61 candles)  3.48 bps
Inventory                    0 BTC (0 order sizes)
Reservation price            46,579.5 (skew 0 bps)
Model spread                 13.43 bps
Quoted spread                13.43 bps

Side  Price   Size     Notional (USD)
bid   46,548  0.00054  25.14
ask   46,611  0.00054  25.17
```

With an existing long position, the reservation price shifts down to encourage sells and keep the ask passive:

```bash
node dist/cli.js quote --coin ETH --inventory 0.05
```

Example output:

```text
ETH perpetual on mainnet
Best bid                     1,551.8
Best ask                     1,551.9
Mid                          1,551.85
Volatility (1m, 61 candles)  3.76 bps
Inventory                    0.05 ETH (3.1 order sizes)
Reservation price            1,545.04 (skew -43.89 bps)
Model spread                 15.43 bps
Quoted spread                15.43 bps

Side  Price    Size    Notional (USD)
bid   1,543.8  0.0161  24.86
ask   1,551.9  0.0161  24.99
Note: ask held at the mid after the inventory skew
```

Add `--json` for machine-readable output, or `--testnet` for Hyperliquid testnet.

### Live WebSocket dry-run (`run`)

```bash
node dist/cli.js run --coin HYPE --duration 90 --min-spread-bps 1 --max-spread-bps 4
```

Example output:

```text
Market maker for HYPE on mainnet (dry-run)
Order size 25 USD, gamma 0.1, kappa 1.5, horizon 10 min, spread 1 to 4 bps, inventory cap 250 USD, loss limit 25 USD
Starting inventory 0 HYPE

Streaming bbo and trades. Press Ctrl+C to stop.

[08:58:46.517] [dry-run] quotes mid 66.3735 | bid 66.36 | ask 66.387 | spread 4 bps | skew 0 bps | inv 0
[08:58:46.973] [dry-run] simulated sell filled: 0.38 HYPE at 66.387. Inventory -0.38, session PnL +0.01 USD
[08:58:46.974] [dry-run] quotes mid 66.3735 | bid 66.372 | ask 66.641 | spread 4 bps | skew 38.17 bps | inv -0.38
[08:58:48.425] [dry-run] simulated buy filled: 0.38 HYPE at 66.372. Inventory 0, session PnL +0.01 USD
[08:58:48.426] [dry-run] quotes mid 66.3675 | bid 66.354 | ask 66.381 | spread 4 bps | skew 0 bps | inv 0
...
Stopped.
Summary (dry-run): 4 fills, bought 0.76, sold 0.76 HYPE, 22 quotes placed, 16 requotes.
Ending inventory 0 HYPE, realised 0 USD, session PnL 0 USD at mid 66.3595
Dry-run: no orders were submitted. Add --live to place post-only quotes.
```

### Live quoting (`run --live`)

Start on testnet first with a dedicated API wallet:

```bash
node dist/cli.js run --coin BTC --order-usd 25 --max-inventory-usd 100 --max-loss-usd 15 --testnet --live
```

Press `Ctrl+C` to stop. The bot cancels its resting quotes on exit.

### Account status and cancelling orders

```bash
node dist/cli.js status --address 0x...
node dist/cli.js cancel --coin BTC --address 0x...
node dist/cli.js cancel --coin BTC --live
```

## Model notes

With mid price `s`, inventory `q` (in multiples of `--order-usd`), volatility `sigma` (standard deviation of one-minute log returns in basis points), risk aversion `gamma`, arrival decay `kappa` and horizon `tau` (minutes):

- Reservation shift: `-q * gamma * sigma^2 * tau` bps
- Model full spread: `gamma * sigma^2 * tau + (2 / gamma) * ln(1 + gamma / kappa)` bps
- Bid and ask are placed half a spread around the reservation price, rounded to Hyperliquid's five significant figures and `6 - szDecimals` decimal rule, and kept passive against the top of book.

## Options

| Option | Default | Description |
| --- | --- | --- |
| `--coin <COIN>` | required | Perpetual to quote, for example `BTC`, `ETH`, `HYPE`. |
| `--order-usd <USD>` | `25` | Notional per quote (minimum `10`). |
| `--gamma <N>` | `0.1` | Risk aversion per basis point. |
| `--kappa <N>` | `1.5` | Order arrival decay per basis point. |
| `--horizon <MINUTES>` | `10` | Risk horizon in minutes. |
| `--min-spread-bps <BPS>` | `2` | Minimum full spread in basis points. |
| `--max-spread-bps <BPS>` | `40` | Maximum full spread in basis points. |
| `--max-inventory-usd <USD>` | `max(250, 10x order)` | Maximum absolute inventory per side. |
| `--max-loss-usd <USD>` | `25` | Kill switch on session loss (`0` disables it). |
| `--requote-bps <BPS>` | `1` | Keep a resting quote within this distance of the target price. |
| `--refresh <SECONDS>` | `2` | Minimum seconds between requotes. |
| `--stale <SECONDS>` | `30` | Kill switch when market data stops arriving. |
| `--vol-window <MINUTES>` | `60` | One-minute candles used for realised volatility. |
| `--inventory <COINS>` | `0` (or live position) | Starting inventory for `quote` and dry-run `run`. |
| `--duration <SECONDS>` | unlimited | Stop `run` after this many seconds. |
| `--live` | off | Submit post-only `Alo` orders in `run` or cancel orders in `cancel`. |
| `--testnet` | off | Use Hyperliquid testnet. |
| `--json` | off | Output JSON from `quote`. |

## Safety

- Dry-run is the default for `run` and `cancel`.
- Always use a dedicated Hyperliquid API Wallet (Agent Wallet) for `--live`, never your main wallet private key.
- Start with small notionals on `--testnet` before trading on mainnet.

## Development

```bash
npm run typecheck
npm test
npm run build
```

## Links

- [`@siebly/hyperliquid-api` on npm](https://www.npmjs.com/package/@siebly/hyperliquid-api)
- [Hyperliquid TypeScript SDK docs](https://docs.siebly.com/hyperliquid/)
- [Siebly](https://siebly.com/)
- [Siebly SDK overview](https://siebly.io/)
- [Siebly blog](https://blog.siebly.io/)

## Licence

MIT
