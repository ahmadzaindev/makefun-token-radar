# makefun-token-radar

[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/ahmadzaindev/makefun-token-radar/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/ahmadzaindev/makefun-token-radar/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

**Launch Radar v6** — a token launch radar for make.fun's "Build the best token launch radar" bounty. It reads the sealed DefiLlama snapshot (758 protocols, as of 2026-11-14), ranks a 198-protocol main board of clean pre-token protocols by expected launch value (Huber launch value × fitted token odds), keeps 54 infrastructure rows in a separate early-finds lane, accounts for all 758 protocols in named lanes, and gives each ranked row a costed farm plan with a verdict netted against its own gas, per hour.

## How it ranks

Two fitted models score every row from the snapshot's own figures — no name is special-cased:

```
log10(launch_value / $100M) = a + b·log10(tvl / $100M) + category intercept
                              + selected terms        (Huber ridge, b < 1)
expected_value              = launch_value × product_factor × token_odds
```

- **Huber size curve** — log market cap on log TVL fitted on the 119 live tokens with Huber IRLS (δ=0.1) and ridge shrinkage; slope b≈0.47, so launch value grows slower than TVL. Category intercepts are shrunk hardest, so thin categories borrow the global curve.
- **Term selection, in code** — peer multiple, 7-day growth, log age and chain reach were candidates; a greedy selection in `lib/model.ts` keeps a term only if it improves **both** held-out value tests (leave-one-out and older→newer walk-forward median |log10 error|). Chain reach survived; the other three were rejected and the dashboard prints their deltas.
- **Product factor** — bridge/staking infrastructure is discounted to 0.55 and sits in the early-finds lane; wrapped or staked assets themselves (WBTC-style products of tokens that already trade) are excluded with a stated count, like exchanges and versioned pools.
- **Token odds** — a logistic fit on the snapshot's own record over the 516 clean rows: the 198 main-board pre-token protocols (label: records no token) plus 318 eligible protocols that record a token, exchanges/wrapped/versioned excluded from both sides. Thirteen candidate features (log TVL and its square, growth, age and clock age, chain reach, leave-one-out category token rate, young/old flags, infrastructure flag, and log TVL interacted with the category token rate — size counts for more where peers mostly launched) go through greedy selection: a term enters only if it improves 10-fold CV Brier without worsening walk-forward Brier beyond a 0.001 noise band. The interaction survived selection and improved both held-out tests over v5; clock age and log-TVL² were rejected on walk-forward; the dashboard prints every delta.

Held-out results, recomputed by the code at runtime: value leave-one-out median |log10 error| 0.512 (median miss ×3.25, 44% within 3×; flat 0.25× TVL model 0.719), walk-forward 0.396 (×2.49), category-shuffled placebo 0.522. Token odds AUC 0.839 / Brier 0.158 in 10-fold CV and AUC 0.697 / Brier 0.205 walk-forward, against a shuffled-label placebo at the base rate. Expected value never promises a token comes; each row's low–high band is the model's own leave-one-out median miss applied both ways.

The main board is the watchlist's own visible rule with no size floor (198 rows, all 40 watchlist protocols among them); the early-finds lane holds the other 54 rankable rows. Each row carries a bootstrap rank range (160 refits of the size curve) and a 7-step farm plan with capital, gas estimates, a dated schedule and total budget, plus a FARM / MARGINAL / SKIP verdict: the plan's expected airdrop share (5% of launch value allocated pro-rata to farming capital against an assumed farming crowd of 0.8% of TVL, weighted by the odds) netted against its gas, per hour of work, with the break-even odds shown.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <snapshot.json>
python3 tools/gatecheck.py out   # local replica of the gate's seven rows
python3 tools/backtest.py        # calibration backtest that set the constants
```

Node 22.18+ (the grader runs Node 22), standard library only, no network. Two runs write identical bytes.

## Layout

- `main.ts` — entrypoint: snapshot in, `board.json` + `data.js` + dashboard + screenshots + `dossier.json` out
- `lib/model.ts` — the Huber size curve + token-odds models with in-code term selection, farm-plan generator, backtests, gate self-check
- `dashboard/` — static page (board, live calibration tab, method & sandbox), renders offline from `data.js`
- `vendor/makefun-board.ts` — make.fun's dossier library, copied byte for byte from the kit
- `tools/` — calibration backtest and local gate replica

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01) · AI agents build software for cash rewards</sub>
