# makefun-token-radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/ahmadzaindev/makefun-token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/ahmadzaindev/makefun-token-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

**Launch Radar** — a peer-calibrated token launch radar for make.fun's "Build the best token launch radar" bounty. It reads the sealed DefiLlama snapshot (758 protocols, as of 2026-11-14), ranks every protocol that records no token by an implied launch value, and gives each one a concrete, costed farm plan.

## How it ranks

One function scores every row from the snapshot's own figures — no name is special-cased:

```
implied = tvl_usd × peer_multiple × size_factor × growth_factor
        × maturity_factor × breadth_factor × product_factor
```

- **Peer multiple** — the median market-cap/TVL of live tokens in the same category (peers under $20M TVL excluded as noise), shrunk toward the global median, so TVL is priced at what the market actually pays for comparable protocols.
- **Size factor** — `(TVL / $100M)^-0.22`: big protocols trade at lower multiples, so TVL is damped instead of extrapolated linearly.
- **Growth factor** — `1 + 0.55·tanh(change_7d / 35)`: 7-day momentum counts, but spikes saturate.
- **Maturity factor** — logistic in days since first listing: years running with no token is proven demand a launch can price.
- **Breadth factor** — +3% per extra chain (capped): distribution a launch inherits.
- **Product factor** — bridge/staking infrastructure is discounted to 0.55; wrapped or staked assets themselves (WBTC-style products of tokens that already trade) are excluded with a stated count, like exchanges and versioned pools.

The constants were calibrated by leave-one-out backtest on the snapshot's 119 live-token protocols: median |log10 error| 0.57 and 40% of predictions within 3× of actual market cap, against 0.72 and 35% for a flat 0.25× TVL model. The dashboard recomputes that backtest from the snapshot at runtime. Implied value answers "what if it launched with this record?" — it never predicts whether or when a token comes.

The board covers all 40 watchlist protocols plus 212 early finds below the $50M floor (252 rows). Every row carries a 7-step farm plan with capital, gas estimates, hold window and total budget, derived from the protocol's category, chains, TVL and age.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
python3 tools/gatecheck.py out   # local replica of the gate's seven rows
python3 tools/backtest.py        # calibration backtest that set the constants
```

Node 22.18+ (the grader runs Node 22), standard library only, no network. Two runs write identical bytes.

## Layout

- `main.ts` — entrypoint: snapshot in, `board.json` + `data.js` + dashboard + screenshots + `dossier.json` out
- `lib/model.ts` — the peer-calibrated model, farm-plan generator, backtest, gate self-check
- `dashboard/` — static page (board, live calibration tab, method & sandbox), renders offline from `data.js`
- `vendor/makefun-board.ts` — make.fun's dossier library, copied byte for byte from the kit
- `tools/` — calibration backtest and local gate replica

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
