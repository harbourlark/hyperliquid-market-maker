# hyperliquid-market-maker

![hyperliquid-market-maker demo: live BTC quotes and dry-run WebSocket quoting](https://raw.githubusercontent.com/harbourlark/hyperliquid-market-maker/main/assets/demo.gif)

A TypeScript market making bot for Hyperliquid perpetuals, built with [`@siebly/hyperliquid-api`](https://www.npmjs.com/package/@siebly/hyperliquid-api), the leading community maintained open-source SDK for Hyperliquid.

It computes Avellaneda-Stoikov reservation prices and spreads from realised volatility, skews quotes against inventory, tracks live L2 order book spread and imbalance, and streams `l2Book`, `bbo` and `trades` WebSocket feeds. Dry-run mode (`--dry-run`) is on by default so you can inspect quoting, maker fee impact and simulated fills before sending an order. Add `--live` to place post-only (`Alo`) limit quotes on Hyperliquid.

## Features

- **Avellaneda-Stoikov quoting**: computes reservation price and optimal spread from rolling one-minute realised volatility (`gamma`, `kappa`, `horizon`), then clamps the spread between `--min-spread-bps` and `--max-spread-bps`.
- **Live L2 order book metrics**: reads top-of-book market spread (in basis points), top-N bid/ask depth in USD (`--depth-levels`) and order book imbalance in both `quote` and `run`.
- **Inventory skew and caps**: shifts quotes to shed excess long or short inventory and pauses the side that would breach `--max-inventory-usd`.
- **Post-only quotes**: keeps bids below the best ask and asks above the best bid, submitting `Alo` limit orders in live mode and batch-cancelling stale quotes when the mid moves past `--requote-bps`.
- **Live WebSocket feeds**: subscribes to `l2Book`, `bbo`, `trades` and (with an account address) `userFills` via `WebsocketClient` with a 10 second connection timeout.
- **Dry-run simulation and maker fee modelling**: simulates fills from the live `trades` stream with configurable `--maker-fee-bps` (positive for fees, negative for maker rebates) and reports realised, unrealised and mark-to-market session PnL without placing any orders.
- **Risk circuit breakers**: stops quoting and cancels resting live orders if session loss hits `--max-loss-usd`, peak-to-trough drawdown hits `--max-drawdown-usd`, or market data stalls for `--stale` seconds.
- **Structured JSONL session export**: pass `--out <path>` to record every quote, fill, circuit breaker trigger and end-of-run summary as newline-delimited JSON.
- **Account tools**: `quote` previews quotes and L2 metrics as a table or JSON, `status` shows account equity, inventory and open orders, and `cancel` lists or cancels open orders.
- **Mainnet and testnet**: pass `--testnet` to any command.

## Requirements

- Node.js 20 or newer

## Installation

From npm, with Node.js 20 or newer:

```bash
# Run without installing
npx --yes hyperliquid-market-maker --help

# Or install globally, which adds the hl-mm command
npm install -g hyperliquid-market-maker
hl-mm --help
```

Or from a clone of this repository:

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

### Preview quotes and L2 book metrics (`quote`)

```bash
node dist/cli.js quote --coin BTC
```

Example output:

```text
BTC perpetual on mainnet
Best bid                     45,231
Best ask                     45,232
Mid                          45,231.5
Market spread                0.22 bps
L2 depth (top 5)             bid 157,506 USD | ask 770,159 USD | imbalance -0.66
Volatility (1m, 61 candles)  10.73 bps
Inventory                    0 BTC (0 order sizes)
Reservation price            45,231.5 (skew 0 bps)
Model spread                 116.39 bps
Quoted spread                40 bps

Side  Price   Size     Notional (USD)
bid   45,141  0.00055  24.83
ask   45,322  0.00055  24.93
```

With an existing long position, the reservation price shifts down to encourage sells and keep the ask passive:

```bash
node dist/cli.js quote --coin ETH --inventory 0.05
```

Add `--json` for machine-readable output (including L2 depth and imbalance fields), `--depth-levels 10` to widen the depth window, or `--testnet` for Hyperliquid testnet.

### Live WebSocket dry-run with JSONL export (`run --dry-run`)

```bash
node dist/cli.js run --coin ETH --dry-run --duration 25 --min-spread-bps 1 --max-spread-bps 4 --max-drawdown-usd 10 --maker-fee-bps 1.5 --out sessions/eth.jsonl
```

Example output:

```text
Market maker for ETH on mainnet (dry-run)
Order size 25 USD, gamma 0.1, kappa 1.5, horizon 10 min, spread 1 to 4 bps, inventory cap 250 USD, loss limit 25 USD, drawdown limit 10 USD, maker fee +1.5 bps
Starting inventory 0 ETH | JSONL export: sessions/eth.jsonl

Streaming l2Book, bbo and trades. Press Ctrl+C to stop.

[15:50:16.926] [dry-run] quotes mid 1,480.35 | bid 1,480 | ask 1,480.7 | spread 4 bps | book 0.68 bps | imb -0.05 | skew 0 bps | inv 0
[15:50:17.441] [dry-run] simulated sell filled: 0.0169 ETH at 1,480.7 (fee +0.0038 USD). Inventory -0.0169, session PnL +0.0022 USD
[15:50:17.443] [dry-run] quotes mid 1,480.35 | bid 1,480.3 | ask 1,500.2 | spread 4 bps | book 0.68 bps | imb -0.02 | skew +131.88 bps | inv -0.0169
[15:50:19.536] [dry-run] simulated buy filled: 0.0169 ETH at 1,480.3 (fee +0.0038 USD). Inventory 0, session PnL -0.0007 USD
[15:50:19.538] [dry-run] quotes mid 1,479.95 | bid 1,479.6 | ask 1,480.3 | spread 4 bps | book 0.68 bps | imb -0.02 | skew 0 bps | inv 0
[15:50:21.664] [dry-run] simulated buy filled: 0.0169 ETH at 1,479.6 (fee +0.0038 USD). Inventory 0.0169, session PnL -0.007 USD
[15:50:21.665] [dry-run] quotes mid 1,479.45 | bid 1,459.6 | ask 1,479.5 | spread 4 bps | book 0.68 bps | imb -0.02 | skew -131.8 bps | inv 0.0169
[15:50:22.547] [dry-run] simulated sell filled: 0.0169 ETH at 1,479.5 (fee +0.0038 USD). Inventory 0, session PnL -0.0099 USD
...
Stopped.
Session summary (dry-run, 25.7s)
Quotes placed               16 (10 requotes)
Fills                       4 (bought 0.0338, sold 0.0338 ETH)
Maker fee / rebate impact   -0.015 USD
Net inventory               0 ETH (0 USD at mid 1,480.35)
Realised PnL                +0.0051 USD
Unrealised PnL              0 USD
Mark-to-market session PnL  -0.0099 USD (peak +0.0022, max drawdown 0.0121 USD)
Session log written: sessions/eth.jsonl (14 JSONL records)
Dry-run: no orders were submitted. Add --live to place post-only quotes.
```

The JSONL export writes structured `session_start`, `quote`, `fill`, `circuit_breaker` and `session_summary` records for post-session analysis.

### Live quoting (`run --live`)

Start on testnet first with a dedicated API wallet:

```bash
node dist/cli.js run --coin BTC --order-usd 25 --max-inventory-usd 100 --max-loss-usd 15 --max-drawdown-usd 10 --testnet --live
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
- Order book imbalance across the top `N` L2 levels is `(bidDepthUsd - askDepthUsd) / (bidDepthUsd + askDepthUsd)`, bounded between `-1` (ask heavy) and `+1` (bid heavy).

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
| `--max-drawdown-usd <USD>` | `0` | Circuit breaker on peak-to-trough drawdown (`0` disables it). |
| `--maker-fee-bps <BPS>` | `1.5` | Dry-run maker fee in basis points (use a negative value for maker rebates). |
| `--depth-levels <N>` | `5` | L2 order book levels per side for depth and imbalance metrics (`1` to `20`). |
| `--requote-bps <BPS>` | `1` | Keep a resting quote within this distance of the target price. |
| `--refresh <SECONDS>` | `2` | Minimum seconds between requotes. |
| `--stale <SECONDS>` | `30` | Kill switch when market data stops arriving. |
| `--vol-window <MINUTES>` | `60` | One-minute candles used for realised volatility. |
| `--inventory <COINS>` | `0` (or live position) | Starting inventory for `quote` and dry-run `run`. |
| `--duration <SECONDS>` | unlimited | Stop `run` after this many seconds. |
| `--out <PATH>` | off | Export quotes, fills, circuit breaker events and summary as JSONL. |
| `--dry-run` | on | Simulate quoting on live WebSocket feeds without submitting orders. |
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
- [Hyperliquid API SDK documentation](https://docs.siebly.com/hyperliquid/)
- [Siebly](https://siebly.com/)
- [Siebly SDK overview](https://siebly.io/)
- [Siebly blog](https://blog.siebly.io/)
- Video walkthrough: [Hyperliquid Market Making Bot in TypeScript: SDK Tutorial](https://youtu.be/f0PlFyxBrk8)

## Licence

MIT
