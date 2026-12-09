# makefun-token-radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/ahmadzaindev/makefun-token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/ahmadzaindev/makefun-token-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

**Launch Radar** — a token launch radar for make.fun's "Build the best token launch radar" bounty. It reads the sealed DefiLlama snapshot (758 protocols, as of 2026-11-14), ranks every rankable pre-token protocol by expected launch value (launch value × fitted token odds), accounts for all 758 protocols in named lanes, and gives each ranked row a costed farm plan with a verdict netted against its own gas.

## How it ranks

Two fitted models score every row from the snapshot's own figures — no name is special-cased:

```
launch_value   = tvl_usd × peer_multiple × size_factor × growth_factor
               × maturity_factor × breadth_factor × product_factor
expected_value = launch_value × token_odds
```

- **Peer multiple** — the median market-cap/TVL of live tokens in the same category (peers under $20M TVL excluded as noise), shrunk toward the global median, so TVL is priced at what the market actually pays for comparable protocols.
- **Size factor** — `(TVL / $100M)^-0.25`: big protocols trade at lower multiples, so TVL is damped instead of extrapolated linearly.
- **Growth factor** — `1 + 0.75·tanh(change_7d / 35)`: 7-day momentum counts, but spikes saturate.
- **Maturity factor** — logistic in days since first listing: years running with no token is proven demand a launch can price.
- **Breadth factor** — +5% per extra chain (capped): distribution a launch inherits.
- **Product factor** — bridge/staking infrastructure is discounted to 0.55; wrapped or staked assets themselves (WBTC-style products of tokens that already trade) are excluded with a stated count, like exchanges and versioned pools.
- **Token odds** — a logistic fit on the snapshot's own record (371 protocols: 119 live calibration rows + 252 rankable pre-token rows) over log TVL, 7-day growth, age, chain reach, the category's leave-one-out token rate among large peers, and a product-infrastructure flag. A term is kept only if dropping it worsens the Brier score on both held-out tests (10-fold CV and an older→newer walk-forward split); the selection runs in `lib/model.ts` and the dashboard prints every delta.

The value constants were re-tuned by coordinate descent on a leave-one-out backtest over the 119 live-token protocols and checked on both slug-hash halves: median |log10 error| 0.534 and 43% of predictions within 3× of actual market cap (flat 0.25× TVL model: 0.719 / 35%), walk-forward median error 0.574, category-shuffled placebo 0.600. The odds model scores AUC 0.785 / Brier 0.166 in 10-fold CV and AUC 0.635 / Brier 0.106 walk-forward, against a shuffled-label placebo at the base rate. The dashboard recomputes every test from the snapshot at runtime. Expected value never promises a token comes.

The board covers all 40 watchlist protocols plus 212 early finds below the $50M floor (252 rows), each with a bootstrap rank range (160 peer refits). Every row carries a 7-step farm plan with capital, gas estimates, a dated schedule and total budget, plus a FARM / MARGINAL / SKIP verdict: the plan's expected airdrop share (5% of launch value allocated pro-rata to farming capital against an assumed farming crowd of 0.8% of TVL, weighted by the odds) netted against its gas, per hour of work, with the break-even odds shown.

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
