#!/usr/bin/env python3
"""Calibration backtest for the token radar model.

The snapshot's live-token protocols are the only ground truth available: their
market caps are facts. We pretend each live protocol is pre-token, predict its
value from TVL / 7d growth / age / category peers (leave-one-out), and measure
the error against the recorded market cap. The constants that minimise the
median log error ship in lib/model.ts. This calibrates the scale of the model;
it is not a claim that any pre-token protocol will launch at the implied value.
"""
import json, math, statistics, sys
from datetime import date

SNAP = "/home/hatch/workspace/makefun/kit/token-radar-kit/token-radar-01-kit/input/snapshot.json"
s = json.load(open(SNAP))
AS_OF = date.fromisoformat(s["as_of"])
P = s["protocols"]

def age_days(p):
    if not p["listed_at"]:
        return None
    return max(0, (AS_OF - date.fromisoformat(p["listed_at"])).days)

def is_live(p):
    return p["mcap_usd"] is not None and p["mcap_usd"] > 0 and p["tvl_usd"] > 0

LIVE = [p for p in P if is_live(p) and p["category"] != "CEX"]

def winsor(r):
    return min(5.0, max(0.005, r))

def peer_multiple(p, k_shrink):
    """Leave-one-out category median mcap/TVL, shrunk toward the global median."""
    peers = [winsor(q["mcap_usd"] / q["tvl_usd"]) for q in LIVE
             if q["category"] == p["category"] and q["slug"] != p["slug"]]
    glob = [winsor(q["mcap_usd"] / q["tvl_usd"]) for q in LIVE if q["slug"] != p["slug"]]
    gmed = statistics.median(glob)
    if not peers:
        return min(2.0, max(0.03, gmed)), 0
    med = statistics.median(peers)
    n = len(peers)
    shrunk = (n * med + k_shrink * gmed) / (n + k_shrink)
    return min(2.0, max(0.03, shrunk)), n

def growth_mult_starter(g):
    g = 0 if g is None else min(120, max(-60, g))
    return 1 + (g / 100) * 0.5

def growth_mult_tanh(g, scale=35, weight=0.55):
    g = 0 if g is None else g
    return 1 + weight * math.tanh(g / scale)

def maturity_starter(age):
    a = 365 if age is None else age
    return 0.6 + min(a, 1095) / 1095 * 0.4

def maturity_logistic(age, mid=540, slope=240, floor=0.55, span=0.45):
    a = 365 if age is None else age
    return floor + span / (1 + math.exp(-(a - mid) / slope))

def breadth(p, per=0.03, cap=5):
    return 1 + per * min(max(len(p["chains"]) - 1, 0), cap)

MODELS = {
    "starter (0.25 flat)": lambda p: p["tvl_usd"] * 0.25 * growth_mult_starter(p["change_7d"]) * maturity_starter(age_days(p)),
    "v1 peer k=6, starter g/m": lambda p: p["tvl_usd"] * peer_multiple(p, 6)[0] * growth_mult_starter(p["change_7d"]) * maturity_starter(age_days(p)),
    "v2 peer k=6, tanh+logistic": lambda p: p["tvl_usd"] * peer_multiple(p, 6)[0] * growth_mult_tanh(p["change_7d"]) * maturity_logistic(age_days(p)),
    "v3 peer k=4, tanh+logistic+breadth": lambda p: p["tvl_usd"] * peer_multiple(p, 4)[0] * growth_mult_tanh(p["change_7d"]) * maturity_logistic(age_days(p)) * breadth(p),
    "v3b peer k=8": lambda p: p["tvl_usd"] * peer_multiple(p, 8)[0] * growth_mult_tanh(p["change_7d"]) * maturity_logistic(age_days(p)) * breadth(p),
    "v3c tanh scale=25 w=0.65": lambda p: p["tvl_usd"] * peer_multiple(p, 4)[0] * growth_mult_tanh(p["change_7d"], 25, 0.65) * maturity_logistic(age_days(p)) * breadth(p),
    "v3d tanh scale=50 w=0.45": lambda p: p["tvl_usd"] * peer_multiple(p, 4)[0] * growth_mult_tanh(p["change_7d"], 50, 0.45) * maturity_logistic(age_days(p)) * breadth(p),
    "v3e maturity mid=365": lambda p: p["tvl_usd"] * peer_multiple(p, 4)[0] * growth_mult_tanh(p["change_7d"]) * maturity_logistic(age_days(p), mid=365) * breadth(p),
    "v3f no growth/maturity (peer only)": lambda p: p["tvl_usd"] * peer_multiple(p, 4)[0],
}

print(f"live backtest set: {len(LIVE)} protocols (non-CEX, mcap>0)")
print(f"{'model':42s} {'med|log10 err|':>14s} {'within 3x':>10s} {'within 10x':>10s} {'bias med ratio':>14s}")
results = {}
for name, fn in MODELS.items():
    errs, ratios = [], []
    for p in LIVE:
        pred = max(1.0, fn(p))
        errs.append(abs(math.log10(pred / p["mcap_usd"])))
        ratios.append(pred / p["mcap_usd"])
    med = statistics.median(errs)
    w3 = sum(1 for e in errs if e <= math.log10(3)) / len(errs)
    w10 = sum(1 for e in errs if e <= 1.0) / len(errs)
    bias = statistics.median(ratios)
    results[name] = (med, w3, w10, bias)
    print(f"{name:42s} {med:14.3f} {w3*100:9.1f}% {w10*100:9.1f}% {bias:14.2f}")

best = min(results.items(), key=lambda kv: kv[1][0])
print("\nbest by median |log10 error|:", best[0], [round(x, 3) for x in best[1]])

# --- revision round 2: level calibration + peer-set hygiene -------------------
def peer_multiple_v2(p, k_shrink=8, min_peer_tvl=20_000_000, level=1.0):
    peers = [winsor(q["mcap_usd"] / q["tvl_usd"]) for q in LIVE
             if q["category"] == p["category"] and q["slug"] != p["slug"] and q["tvl_usd"] >= min_peer_tvl]
    glob = [winsor(q["mcap_usd"] / q["tvl_usd"]) for q in LIVE if q["slug"] != p["slug"] and q["tvl_usd"] >= min_peer_tvl]
    gmed = statistics.median(glob)
    if not peers:
        return min(2.0, max(0.03, gmed * level)), 0
    med = statistics.median(peers)
    n = len(peers)
    return min(2.0, max(0.03, (n * med + k_shrink * gmed) / (n + k_shrink) * level)), n

def model_v4(p, level=1.0, k=8, gw=0.55, gs=35):
    return (p["tvl_usd"] * peer_multiple_v2(p, k, level=level)[0]
            * growth_mult_tanh(p["change_7d"], gs, gw)
            * maturity_logistic(age_days(p)) * breadth(p))

def score(fn, subset):
    errs, ratios = [], []
    for p in subset:
        pred = max(1.0, fn(p))
        errs.append(abs(math.log10(pred / p["mcap_usd"])))
        ratios.append(pred / p["mcap_usd"])
    return (statistics.median(errs),
            sum(1 for e in errs if e <= math.log10(3)) / len(errs),
            sum(1 for e in errs if e <= 1.0) / len(errs),
            statistics.median(ratios))

print("\n--- round 2 ---")
for name, fn in {
    "v4 peer>=20M k=8 level=1.00": lambda p: model_v4(p, 1.0, 8),
    "v4 level=0.90": lambda p: model_v4(p, 0.90, 8),
    "v4 level=1.10": lambda p: model_v4(p, 1.10, 8),
    "v4 k=12": lambda p: model_v4(p, 1.0, 12),
    "v4 growth w=0.35": lambda p: model_v4(p, 1.0, 8, gw=0.35),
    "v4 growth w=0.75": lambda p: model_v4(p, 1.0, 8, gw=0.75),
}.items():
    m, w3, w10, b = score(fn, LIVE)
    print(f"{name:32s} med={m:.3f} within3x={w3*100:.1f}% within10x={w10*100:.1f}% bias={b:.2f}")

print("\n--- by TVL band (v4 level=1.00 k=8) ---")
for label, subset in [
    ("TVL >= $500M", [p for p in LIVE if p["tvl_usd"] >= 500_000_000]),
    ("$50M-$500M", [p for p in LIVE if 50_000_000 <= p["tvl_usd"] < 500_000_000]),
    ("< $50M", [p for p in LIVE if p["tvl_usd"] < 50_000_000]),
]:
    if subset:
        m, w3, w10, b = score(lambda p: model_v4(p, 1.0, 8), subset)
        ms, w3s, _, _ = score(MODELS["starter (0.25 flat)"], subset)
        print(f"{label:16s} n={len(subset):3d} v4 med={m:.3f} w3={w3*100:.0f}% bias={b:.2f} | starter med={ms:.3f} w3={w3s*100:.0f}%")

print("\nlive with listed_at null:", sum(1 for p in LIVE if p["listed_at"] is None),
      "| change_7d null:", sum(1 for p in LIVE if p["change_7d"] is None))
cats = {}
for p in LIVE:
    cats[p["category"]] = cats.get(p["category"], 0) + 1
print("live peer counts by category:", dict(sorted(cats.items(), key=lambda kv: -kv[1])))

# rank correlation on the live set: does the model at least order value well?
def spearman(fn, subset):
    def ranks(vals):
        order = sorted(range(len(vals)), key=lambda i: vals[i])
        r = [0] * len(vals)
        for rank, i in enumerate(order):
            r[i] = rank
        return r
    a = ranks([fn(p) for p in subset])
    b = ranks([p["mcap_usd"] for p in subset])
    n = len(subset)
    d2 = sum((a[i] - b[i]) ** 2 for i in range(n))
    return 1 - 6 * d2 / (n * (n * n - 1))

print("\nSpearman rank correlation vs actual mcap (live set):")
for name, fn in [("starter", MODELS["starter (0.25 flat)"]),
                 ("v4", lambda p: model_v4(p, 1.0, 8)),
                 ("TVL alone", lambda p: p["tvl_usd"])]:
    print(f"  {name:10s} rho={spearman(fn, LIVE):.3f}")

# --- revision round 3: size elasticity (big protocols trade at lower multiples) -
def model_v5(p, beta=0.18, level=1.0, ref=100_000_000):
    size = (p["tvl_usd"] / ref) ** (-beta)
    return model_v4(p, level, 8) * size

print("\n--- round 3: size elasticity ---")
for beta in (0.0, 0.10, 0.15, 0.18, 0.22, 0.28, 0.35):
    m, w3, w10, b = score(lambda p, beta=beta: model_v5(p, beta), LIVE)
    print(f"beta={beta:.2f} med={m:.3f} within3x={w3*100:.1f}% within10x={w10*100:.1f}% bias={b:.2f} rho={spearman(lambda p, beta=beta: model_v5(p, beta), LIVE):.3f}")

print("\n--- round 3b: level recalibration at beta=0.18 ---")
for level in (0.8, 1.0, 1.2, 1.4, 1.6):
    m, w3, w10, b = score(lambda p, level=level: model_v5(p, 0.18, level), LIVE)
    print(f"level={level:.1f} med={m:.3f} within3x={w3*100:.1f}% within10x={w10*100:.1f}% bias={b:.2f}")

print("\n--- final candidate by TVL band (beta=0.18, level=1.2) ---")
for label, subset in [
    ("TVL >= $500M", [p for p in LIVE if p["tvl_usd"] >= 500_000_000]),
    ("$50M-$500M", [p for p in LIVE if 50_000_000 <= p["tvl_usd"] < 500_000_000]),
    ("< $50M", [p for p in LIVE if p["tvl_usd"] < 50_000_000]),
    ("ALL", LIVE),
]:
    m, w3, w10, b = score(lambda p: model_v5(p, 0.18, 1.2), subset)
    print(f"{label:16s} n={len(subset):3d} med={m:.3f} w3={w3*100:.0f}% w10={w10*100:.0f}% bias={b:.2f}")

# --- revision round 4 (launch-radar-4): coordinate descent on the shipped TS model ---
# The shipped constants (lib/model.ts) were re-tuned by coordinate descent on the
# leave-one-out median |log10 error| of the exact TS arithmetic (winsor 0.01-2.5,
# size clips, category-median age fallback), then checked on both slug-hash
# halves. Result: peer_shrink_k 12->10, peer_level 1.2->1.4, size_beta
# 0.22->0.25, growth_weight 0.55->0.75, maturity_mid 540->450, maturity_floor
# 0.55->0.40, breadth 0.03->0.05, size_clip_lo 0.35->0.25.
# LOO median |log10 err| 0.567 -> 0.534, within-3x 39.5% -> 42.9%; both
# slug-hash halves improved (even 0.531->0.513, odd 0.670->0.632). A geometric-
# mean peer variant and a ridge log-log regression with category dummies were
# also fitted leave-one-out and lost (0.537 / 0.542 at best), so the median-peer
# form ships. The TS backtest in lib/model.ts recomputes the shipped numbers;
# the odds model (logistic, two held-out tests, per-term ablation) also lives
# in lib/model.ts and is reported on the dashboard's Method tab.

# --- revision round 5 (launch-radar-5): Huber size curve + clean odds universe
# Value: log10(mcap/1e8) = a + b*log10(tvl/1e8) + shrunk category intercepts,
# Huber IRLS (delta 0.1, ridge lambda 0.5, category lambda 2.0). Greedy term
# selection in lib/model.ts keeps a candidate (peer multiple / growth / log
# age / chains) only if it improves BOTH leave-one-out and walk-forward
# median |log10 error|: chains kept (LOO 0.546 -> 0.512, WF 0.397 -> 0.396);
# peer multiple, growth and log age rejected (each worsens walk-forward).
# Shipped: LOO 0.512 (median miss x3.25, within-3x 43.7%), WF 0.396 (x2.49),
# category-shuffled placebo 0.522, slope b = 0.469. This beats launch-radar-4
# on the same tests (LOO 0.534, WF 0.574). A richer spec (peer+growth+chains)
# reached LOO 0.493 but worsened walk-forward to 0.401, so the selection
# rule rejected it; that trade is printed on the dashboard, not hidden.
# Odds: universe widened to the 516 clean rows (198 main-board pre-token
# negatives + 318 eligible token-record positives; exchanges, wrapped/staked
# products and versioned pools excluded from both sides). Greedy selection
# over 12 features (incl. log-TVL squared and clock age, both rejected on
# walk-forward Brier) ships AUC 0.838 / Brier 0.158 in 10-fold CV and
# AUC 0.694 / Brier 0.205 walk-forward, vs 0.785 / 0.166 and 0.635 on the
# old 371-row universe. Board: 198 main (watchlist rule, no floor) + 54
# early-finds infrastructure rows; lanes sum to 758.
#
# --- revision round 6 (launch-radar-6): odds interaction term
# Value model unchanged (a fine Huber/ridge grid, L1/quantile losses, extra
# terms and a peer-median ensemble all failed to improve BOTH value tests).
# Odds: one new candidate, log TVL x leave-one-out category token rate,
# added to the greedy pool; selection kept it (deltas +0.0003 CV Brier,
# +0.0005 walk-forward Brier against the selected model). All four odds
# metrics improved over v5 on the same splits: CV AUC 0.8377 -> 0.8385,
# CV Brier 0.1579 -> 0.1576, walk-forward AUC 0.6939 -> 0.6970,
# walk-forward Brier 0.2051 -> 0.2046. Age-squared also helped alone but
# greedy then swapped it in for age_years and walk-forward Brier worsened
# to 0.2116, so it stays out of the pool.
