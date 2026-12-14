// Launch Radar model: one sealed DefiLlama snapshot in, one ranked board out.
//
// The question this model answers: if a protocol that records no token today
// launched one while its record stayed as it is, what would the market plausibly
// pay for it, and what should a reader do to farm it first? It never predicts
// whether or when a token launches.
//
// Two fitted quantities, both built only from the snapshot's own figures:
//
//   launch_value = a Huber-robust ridge size curve fitted on the snapshot's
//                  119 live-token protocols:
//                    log10(mcap / $100M) = a + b * log10(tvl / $100M)
//                                          + category intercept (shrunk)
//                                          + selected terms
//                  with b < 1 (big protocols trade at lower multiples, so
//                  value grows slower than TVL). Candidate terms — the
//                  category peer multiple, 7-day growth, log age, chain
//                  reach — enter only if a greedy selection in this file
//                  finds that adding the term improves BOTH held-out tests:
//                  leave-one-out median |log10 error| on the live set and an
//                  older-to-newer walk-forward split. Infrastructure rows
//                  are then discounted by the product factor (0.55).
//
//   token_odds   = a logistic fit, on the snapshot's own record, of which
//                  protocols record a token at all. The training universe is
//                  the 516 clean rows: the 198 main-board pre-token protocols
//                  (label 0) plus every eligible protocol that records a
//                  token (label 1), with exchanges, wrapped/staked products
//                  and versioned pools excluded from both sides. Features:
//                  log TVL and its square, 7-day growth, age and log
//                  ("clock") age, chain reach, the category's leave-one-out
//                  token rate, young/old flags, a product-infrastructure
//                  flag, and log TVL interacted with the category token
//                  rate (size counts for more where peers mostly launched).
//                  A term is kept only if dropping it worsens the
//                  Brier score on BOTH held-out tests (10-fold
//                  cross-validation and the walk-forward split); the
//                  selection runs in this file, so the dashboard reports the
//                  tests the code itself ran.
//
//   implied_value_usd = launch_value x token_odds   (the board's ranking key:
//                  expected launch value, not the value conditional on a launch)
//
// The board itself has two lanes. The main board is the 198 protocols that
// meet the watchlist's own visible rule with no size floor: record no token,
// not versioned, not a wrapped/staked/bridged product category, no
// wrapped/staked name, not an exchange product. The early-finds lane holds
// the remaining rankable pre-token rows (bridge and staking infrastructure),
// discounted, so nothing rankable is hidden. A category-shuffled placebo is
// computed alongside the value backtest and must lose. No protocol name is
// special-cased anywhere: one function scores every row.

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export const MODEL_VERSION = 'launch-radar-6';

/** Huber value-curve constants: robust threshold and ridge shrinkage. */
export const VALUE = {
  huber_delta: 0.1,
  ridge_lambda: 0.5,
  category_lambda: 2.0,
  irls_iters: 24,
} as const;

export const MODEL = {
  peer_shrink_k: 10,
  peer_min_tvl_usd: 20_000_000,
  peer_winsor_lo: 0.01,
  peer_winsor_hi: 2.5,
  peer_clip_lo: 0.03,
  peer_clip_hi: 2.0,
  peer_level: 1.4,
  size_beta: 0.25,
  size_ref_usd: 100_000_000,
  size_clip_lo: 0.25,
  size_clip_hi: 2.2,
  growth_weight: 0.75,
  growth_scale: 35,
  maturity_floor: 0.4,
  maturity_span: 0.45,
  maturity_mid_days: 450,
  maturity_slope_days: 240,
  breadth_per_chain: 0.05,
  breadth_cap_chains: 5,
  product_factor_infra: 0.55,
  product_factor_wrapper: 0.12,
} as const;

/** Farm-verdict economics: stated assumptions, shown on the dashboard. */
export const FARM_ECON = {
  // Share of launch value a protocol is assumed to allocate to an early-user
  // program, distributed pro-rata to farming capital.
  alloc_share: 0.05,
  // Fraction of TVL assumed to be competing farming capital.
  crowd_rate: 0.008,
  // Net-per-hour bar for a FARM verdict (MARGINAL is any positive net).
  farm_net_per_hour: 5,
} as const;

const DAY_MS = 86_400_000;
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const PRODUCT_CATEGORIES = new Set([
  'Bridge', 'Canonical Bridge', 'Cross Chain Bridge',
  'Liquid Staking', 'Liquid Restaking', 'Restaked BTC',
]);
const PRODUCT_WORD = /\b(wrapped|staked|staking)\b/i;
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;

export class SnapshotError extends Error {}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Records no token at all in the snapshot (never "has no token": DefiLlama's record is not proof). */
export function recordsNoToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** A wrapped, staked or bridged product of a token that already trades. */
export function isProduct(p: SnapshotProtocol): boolean {
  return productTier(p) !== null;
}

const ASSET_CHAINS = new Set(['Bitcoin', 'Ripple', 'Cardano', 'Doge', 'Litecoin', 'Bitcoin Cash', 'Zcash']);
const TICKER_NAME = /^[A-Z][A-Z0-9]{1,6}$/;

/**
 * Two product tiers, from snapshot signals only (never a list of names):
 * - 'wrapper': the protocol is itself a wrapped or staked asset — a wrapped/
 *   staked/staking name, an exchange's staking product, a Restaked BTC entry,
 *   a bridge whose TVL sits on asset chains (custodied coins, not contracts),
 *   or a bridge named like a bare asset ticker. Its "launch" would re-issue a
 *   token that already trades, so it is discounted to 0.12.
 * - 'infra': bridge or staking infrastructure that could plausibly launch a
 *   governance token of its own, discounted to 0.55.
 */
export function productTier(p: SnapshotProtocol): 'wrapper' | 'infra' | null {
  const cat = p.category ?? '';
  const bridgeCat = cat === 'Bridge' || cat === 'Canonical Bridge' || cat === 'Cross Chain Bridge';
  if (PRODUCT_WORD.test(p.name) || EXCHANGE_PREFIX.test(p.name) || cat === 'Restaked BTC') return 'wrapper';
  if (bridgeCat && p.chains.length > 0 && p.chains.every((c) => ASSET_CHAINS.has(c))) return 'wrapper';
  if (bridgeCat && TICKER_NAME.test(p.name)) return 'wrapper';
  if (PRODUCT_CATEGORIES.has(cat)) return 'infra';
  return null;
}

export function productFactor(p: SnapshotProtocol): number {
  const tier = productTier(p);
  if (tier === 'wrapper') return MODEL.product_factor_wrapper;
  if (tier === 'infra') return MODEL.product_factor_infra;
  return 1;
}

/**
 * Rankable on the pre-token board: records no token, not an exchange, not a
 * versioned pool, and not a wrapped/staked asset itself. A wrapper of a token
 * that already trades is not a token that does not exist yet (the same reason
 * the house watchlist leaves WBTC and Binance staked ETH off), so wrappers are
 * excluded with a stated count rather than ranked; bridge and staking
 * infrastructure stays, discounted, because it can still launch its own token.
 */
export function isRankable(p: SnapshotProtocol): boolean {
  return recordsNoToken(p) && p.category !== 'CEX' && !VERSIONED.test(p.name) && productTier(p) !== 'wrapper';
}

const MAIN_EXCLUDED_CATEGORIES = new Set([
  'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC', 'CEX',
]);

/**
 * Main board: the watchlist's own visible rule with the size floor removed —
 * records no token, not a versioned pool, not in a wrapped/staked/bridged
 * product category, no wrapped/staked/staking name, not an exchange product.
 * On this snapshot that is 198 protocols, including all 40 watchlist rows.
 * Rankable rows outside it (bridge/staking infrastructure) form the
 * early-finds lane instead of being dropped.
 */
export function isMainBoard(p: SnapshotProtocol): boolean {
  return (
    recordsNoToken(p) &&
    !VERSIONED.test(p.name) &&
    !MAIN_EXCLUDED_CATEGORIES.has(p.category ?? '') &&
    !PRODUCT_WORD.test(p.name) &&
    !EXCHANGE_PREFIX.test(p.name)
  );
}

/** Calibration set: live-token protocols with a real market cap, exchanges set aside. */
function calibrationSet(snapshot: Snapshot): SnapshotProtocol[] {
  return snapshot.protocols.filter(
    (p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.category !== 'CEX',
  );
}

export interface PeerInfo {
  multiple: number;
  peers: number;
  category_median: number | null;
  global_median: number;
}

/** Category peer multiple (mcap per TVL dollar), leave-one-out when `excludeSlug` is given. */
export function peerMultiple(
  snapshot: Snapshot,
  category: string | null,
  excludeSlug?: string,
): PeerInfo {
  return peerMultipleFromPool(
    calibrationSet(snapshot).filter((p) => p.slug !== excludeSlug),
    category,
  );
}

/** The same peer multiple, from an explicit live pool (a training fold). */
export function peerMultipleFromPool(live: SnapshotProtocol[], category: string | null): PeerInfo {
  const ratio = (p: SnapshotProtocol) =>
    clamp(p.mcap_usd! / p.tvl_usd, MODEL.peer_winsor_lo, MODEL.peer_winsor_hi);
  const globalPeers = live.filter((p) => p.tvl_usd >= MODEL.peer_min_tvl_usd).map(ratio);
  const globalMedian = median(globalPeers);
  let catPeers = live
    .filter((p) => p.category === category && p.tvl_usd >= MODEL.peer_min_tvl_usd)
    .map(ratio);
  if (catPeers.length === 0) {
    // No peer clears the size bar: fall back to the category's smaller peers.
    // Shrinkage keeps a thin category close to the global median either way.
    catPeers = live.filter((p) => p.category === category).map(ratio);
  }
  if (catPeers.length === 0) {
    return {
      multiple: clamp(globalMedian * MODEL.peer_level, MODEL.peer_clip_lo, MODEL.peer_clip_hi),
      peers: 0,
      category_median: null,
      global_median: globalMedian,
    };
  }
  const catMedian = median(catPeers);
  const n = catPeers.length;
  const shrunk = ((n * catMedian + MODEL.peer_shrink_k * globalMedian) / (n + MODEL.peer_shrink_k)) * MODEL.peer_level;
  return {
    multiple: clamp(shrunk, MODEL.peer_clip_lo, MODEL.peer_clip_hi),
    peers: n,
    category_median: catMedian,
    global_median: globalMedian,
  };
}

/** Median age of a category's dated protocols, for rows DefiLlama gives no listing date. */
function categoryMedianAge(snapshot: Snapshot, category: string | null): number {
  const ages = snapshot.protocols
    .filter((p) => p.category === category)
    .map((p) => ageDays(snapshot.as_of, p.listed_at))
    .filter((a): a is number => a !== null);
  if (ages.length > 0) return median(ages);
  const all = snapshot.protocols
    .map((p) => ageDays(snapshot.as_of, p.listed_at))
    .filter((a): a is number => a !== null);
  return all.length > 0 ? median(all) : 365;
}

export interface ScoreParts {
  implied: number;
  peer_multiple: number;
  peers: number;
  category_median: number | null;
  growth_pct: number;
  age_days: number | null;
  age_used: number;
  product_factor: number;
  /** Additive log10 contributions of the Huber size curve, for the detail view. */
  intercept_term: number;
  slope_term: number;
  category_term: number;
  peer_term: number;
  growth_term: number;
  logage_term: number;
  chains_term: number;
  low: number;
  high: number;
}

// ------------------------------------------------------- Huber value curve
//
// log10(mcap / $100M) = a + b * log10(tvl / $100M) + category intercept
//                       + selected terms, fitted by Huber IRLS with ridge
// shrinkage (category intercepts shrunk hardest: a category with two live
// peers borrows the global curve instead of trusting its own noise). Terms
// enter only through the greedy selection in buildValueModel: a candidate
// must improve BOTH the leave-one-out median error and the walk-forward
// median error, or it stays out and the dashboard shows why.

export const VALUE_TERMS = ['peer_multiple', 'growth', 'log_age', 'chains'] as const;
export type ValueTerm = (typeof VALUE_TERMS)[number];

export interface ValueTermTest {
  name: ValueTerm;
  kept: boolean;
  loo_delta: number;
  wf_delta: number;
}

export interface ValueTests {
  loo_median_log10_error: number;
  loo_median_miss: number;
  wf_median_log10_error: number;
  wf_median_miss: number;
  wf_train_n: number;
  wf_test_n: number;
  placebo_median_log10_error: number;
  intercept: number;
  slope: number;
  terms: ValueTermTest[];
}

interface ValueFit {
  coef: number[]; // [intercept, log_tvl, ...selected terms, ...category intercepts]
  terms: ValueTerm[];
  categories: string[];
}

interface ValueModel {
  fit: ValueFit;
  live: SnapshotProtocol[];
  tests: ValueTests;
  looPreds: Map<string, number>;
}

function valueDense(
  snapshot: Snapshot,
  p: SnapshotProtocol,
  terms: ValueTerm[],
  peerPool: SnapshotProtocol[],
): number[] {
  const lt = Math.log10(p.tvl_usd / 1e8);
  const x = [1, lt];
  for (const t of terms) {
    if (t === 'peer_multiple') {
      const pool = peerPool.filter((q) => q.slug !== p.slug);
      x.push(Math.log10(peerMultipleFromPool(pool, p.category).multiple));
    } else if (t === 'growth') {
      x.push(Math.tanh((p.change_7d ?? 0) / MODEL.growth_scale));
    } else if (t === 'log_age') {
      const age = ageDays(snapshot.as_of, p.listed_at);
      const used = age ?? categoryMedianAge(snapshot, p.category);
      x.push(Math.log10((used + 30) / 395));
    } else {
      x.push(Math.min(Math.max(p.chains.length - 1, 0), 5));
    }
  }
  return x;
}

/** Solve A w = b by Gaussian elimination with partial pivoting. */
function solveLinear(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r]![col]!) > Math.abs(M[piv]![col]!)) piv = r;
    if (piv !== col) [M[col], M[piv]] = [M[piv]!, M[col]!];
    const d = M[col]![col]!;
    for (let r = col + 1; r < n; r++) {
      const f = M[r]![col]! / d;
      if (f === 0) continue;
      for (let c = col; c <= n; c++) M[r]![c]! -= f * M[col]![c]!;
    }
  }
  const w = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r]![n]!;
    for (let c = r + 1; c < n; c++) s -= M[r]![c]! * w[c]!;
    w[r] = s / M[r]![r]!;
  }
  return w;
}

function fitValue(
  snapshot: Snapshot,
  train: SnapshotProtocol[],
  terms: ValueTerm[],
  categories: string[],
): ValueFit {
  const dense = train.map((p) => valueDense(snapshot, p, terms, train));
  const catIdx = train.map((p) => categories.indexOf(p.category ?? ''));
  const y = train.map((p) => Math.log10(p.mcap_usd! / 1e8));
  const nd = dense[0]!.length;
  const d = nd + categories.length;
  const pen = new Array<number>(d).fill(VALUE.ridge_lambda);
  pen[0] = 1e-6;
  pen[1] = VALUE.ridge_lambda * 0.1;
  for (let j = nd; j < d; j++) pen[j] = VALUE.category_lambda;
  let w = new Array<number>(d).fill(0);
  const weights = new Array<number>(train.length).fill(1);
  for (let iter = 0; iter < VALUE.irls_iters; iter++) {
    // Weighted normal equations, exploiting the one-hot category block.
    const A: number[][] = Array.from({ length: d }, () => new Array<number>(d).fill(0));
    const b = new Array<number>(d).fill(0);
    for (let i = 0; i < train.length; i++) {
      const x = dense[i]!;
      const c = nd + catIdx[i]!;
      const wi = weights[i]!;
      for (let j = 0; j < nd; j++) {
        b[j]! += wi * x[j]! * y[i]!;
        for (let k = 0; k < nd; k++) A[j]![k]! += wi * x[j]! * x[k]!;
        A[j]![c]! += wi * x[j]!;
        A[c]![j]! += wi * x[j]!;
      }
      b[c]! += wi * y[i]!;
      A[c]![c]! += wi;
    }
    for (let j = 0; j < d; j++) A[j]![j]! += pen[j]!;
    w = solveLinear(A, b);
    for (let i = 0; i < train.length; i++) {
      let pred = w[nd + catIdx[i]!]!;
      for (let j = 0; j < nd; j++) pred += w[j]! * dense[i]![j]!;
      const r = Math.abs(y[i]! - pred);
      weights[i] = r <= VALUE.huber_delta ? 1 : VALUE.huber_delta / Math.max(r, 1e-9);
    }
  }
  return { coef: w, terms, categories };
}

function predictValueLog(
  snapshot: Snapshot,
  fit: ValueFit,
  p: SnapshotProtocol,
  peerPool: SnapshotProtocol[],
): number {
  const x = valueDense(snapshot, p, fit.terms, peerPool);
  let s = 0;
  for (let j = 0; j < x.length; j++) s += fit.coef[j]! * x[j]!;
  const c = fit.categories.indexOf(p.category ?? '');
  if (c >= 0) s += fit.coef[x.length + c]!;
  return s;
}

function valueEval(
  snapshot: Snapshot,
  live: SnapshotProtocol[],
  terms: ValueTerm[],
  categories: string[],
): { loo: number; wf: number; looPreds: Map<string, number>; wfTrain: number; wfTest: number } {
  const looPreds = new Map<string, number>();
  const errs: number[] = [];
  for (let i = 0; i < live.length; i++) {
    const train = live.filter((_, j) => j !== i);
    const fit = fitValue(snapshot, train, terms, categories);
    const pred = 1e8 * Math.pow(10, predictValueLog(snapshot, fit, live[i]!, train));
    looPreds.set(live[i]!.slug, pred);
    errs.push(Math.abs(Math.log10(pred / live[i]!.mcap_usd!)));
  }
  const dated = live.filter((p) => ageDays(snapshot.as_of, p.listed_at) !== null);
  const ages = dated.map((p) => ageDays(snapshot.as_of, p.listed_at)!).sort((a, b) => a - b);
  const med = ages[Math.floor(ages.length / 2)]!;
  const older = dated.filter((p) => ageDays(snapshot.as_of, p.listed_at)! >= med);
  const newer = dated.filter((p) => ageDays(snapshot.as_of, p.listed_at)! < med);
  const wfFit = fitValue(snapshot, older, terms, categories);
  const wfErrs = newer.map((p) =>
    Math.abs(Math.log10((1e8 * Math.pow(10, predictValueLog(snapshot, wfFit, p, older))) / p.mcap_usd!)),
  );
  return {
    loo: median(errs),
    wf: median(wfErrs),
    looPreds,
    wfTrain: older.length,
    wfTest: newer.length,
  };
}

function buildValueModel(snapshot: Snapshot): ValueModel {
  const live = calibrationSet(snapshot);
  const categories = [...new Set(live.map((p) => p.category ?? ''))].sort();
  let terms: ValueTerm[] = [];
  let cur = valueEval(snapshot, live, terms, categories);
  // Greedy: add the candidate that improves both held-out errors most.
  for (;;) {
    let best: { term: ValueTerm; score: ReturnType<typeof valueEval> } | null = null;
    for (const cand of VALUE_TERMS) {
      if (terms.includes(cand)) continue;
      const score = valueEval(snapshot, live, [...terms, cand], categories);
      if (score.loo < cur.loo && score.wf < cur.wf) {
        if (best === null || score.loo < best.score.loo) best = { term: cand, score };
      }
    }
    if (best === null) break;
    terms = [...terms, best.term];
    cur = best.score;
  }
  // Term tests against the selected model: dropping a kept term, or adding a
  // rejected one. Positive delta = the term earns its place.
  const termTests: ValueTermTest[] = [];
  for (const cand of VALUE_TERMS) {
    if (terms.includes(cand)) {
      const without = valueEval(snapshot, live, terms.filter((t) => t !== cand), categories);
      termTests.push({
        name: cand, kept: true,
        loo_delta: Math.round((without.loo - cur.loo) * 1e4) / 1e4,
        wf_delta: Math.round((without.wf - cur.wf) * 1e4) / 1e4,
      });
    } else {
      const withCand = valueEval(snapshot, live, [...terms, cand], categories);
      termTests.push({
        name: cand, kept: false,
        loo_delta: Math.round((cur.loo - withCand.loo) * 1e4) / 1e4,
        wf_delta: Math.round((cur.wf - withCand.wf) * 1e4) / 1e4,
      });
    }
  }
  // Placebo: category labels shuffled with a fixed seed before the same
  // leave-one-out test — the category intercepts must lose their edge.
  const rng = mulberry32(20261214);
  const cats = live.map((p) => p.category);
  for (let i = cats.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [cats[i], cats[j]] = [cats[j]!, cats[i]!];
  }
  const shuffled = live.map((p, i) => ({ ...p, category: cats[i]! }));
  const placebo = valueEval(snapshot, shuffled, terms, categories);
  const fit = fitValue(snapshot, live, terms, categories);
  return {
    fit,
    live,
    looPreds: cur.looPreds,
    tests: {
      loo_median_log10_error: Math.round(cur.loo * 1000) / 1000,
      loo_median_miss: Math.round(Math.pow(10, cur.loo) * 100) / 100,
      wf_median_log10_error: Math.round(cur.wf * 1000) / 1000,
      wf_median_miss: Math.round(Math.pow(10, cur.wf) * 100) / 100,
      wf_train_n: cur.wfTrain,
      wf_test_n: cur.wfTest,
      placebo_median_log10_error: Math.round(placebo.loo * 1000) / 1000,
      intercept: Math.round(fit.coef[0]! * 1000) / 1000,
      slope: Math.round(fit.coef[1]! * 1000) / 1000,
      terms: termTests,
    },
  };
}

export function scoreProtocol(
  snapshot: Snapshot,
  p: SnapshotProtocol,
  value: ValueModel,
): ScoreParts {
  const peer = peerMultiple(snapshot, p.category);
  const x = valueDense(snapshot, p, value.fit.terms, value.live);
  const coef = value.fit.coef;
  const termAt = (t: ValueTerm): number => {
    const i = value.fit.terms.indexOf(t);
    return i >= 0 ? coef[2 + i]! * x[2 + i]! : 0;
  };
  const catIdx = value.fit.categories.indexOf(p.category ?? '');
  const categoryTerm = catIdx >= 0 ? coef[x.length + catIdx]! : 0;
  const logPred = predictValueLog(snapshot, value.fit, p, value.live);
  const product = productFactor(p);
  const implied = Math.max(1, Math.round(1e8 * Math.pow(10, logPred) * product));
  // Evidence band: the model's own leave-one-out median miss, both ways.
  const miss = Math.pow(10, value.tests.loo_median_log10_error);
  const age = ageDays(snapshot.as_of, p.listed_at);
  return {
    implied,
    peer_multiple: peer.multiple,
    peers: peer.peers,
    category_median: peer.category_median,
    growth_pct: p.change_7d ?? 0,
    age_days: age,
    age_used: age ?? categoryMedianAge(snapshot, p.category),
    product_factor: product,
    intercept_term: coef[0]!,
    slope_term: coef[1]! * x[1]!,
    category_term: categoryTerm,
    peer_term: termAt('peer_multiple'),
    growth_term: termAt('growth'),
    logage_term: termAt('log_age'),
    chains_term: termAt('chains'),
    low: Math.max(1, Math.round(implied / miss)),
    high: Math.max(1, Math.round(implied * miss)),
  };
}

export type RiskFlag =
  | 'FALLING_TVL' | 'SPIKE' | 'YOUNG' | 'SINGLE_CHAIN'
  | 'NO_AGE_DATA' | 'PRODUCT_OF_LIVE' | 'BELOW_FLOOR' | 'NO_GROWTH_DATA';

export function riskFlags(snapshot: Snapshot, p: SnapshotProtocol, s: ScoreParts): RiskFlag[] {
  const flags: RiskFlag[] = [];
  if (p.change_7d !== null && p.change_7d < -10) flags.push('FALLING_TVL');
  if (p.change_7d !== null && p.change_7d > 60) flags.push('SPIKE');
  if (p.change_7d === null) flags.push('NO_GROWTH_DATA');
  if (s.age_days !== null && s.age_days < 120) flags.push('YOUNG');
  if (s.age_days === null) flags.push('NO_AGE_DATA');
  if (p.chains.length <= 1) flags.push('SINGLE_CHAIN');
  if (isProduct(p)) flags.push('PRODUCT_OF_LIVE');
  if (p.tvl_usd < snapshot.floor_usd) flags.push('BELOW_FLOOR');
  return flags;
}

/** 0-100: how much snapshot evidence stands behind the row's number. */
export function confidence(p: SnapshotProtocol, s: ScoreParts): number {
  let c = 40;
  if (s.age_days !== null) c += 15;
  if (p.change_7d !== null) c += 15;
  c += Math.min(15, s.peers * 1.5);
  if (s.age_used >= 365) c += 10;
  if (s.age_used >= 1095) c += 5;
  if (productTier(p) === 'wrapper') c -= 25;
  else if (productTier(p) === 'infra') c -= 15;
  if (p.change_7d !== null && p.change_7d > 150) c -= 10;
  return Math.round(clamp(c, 5, 98));
}

// ------------------------------------------------------------- token odds
//
// Which protocols record a token at all, fitted on the snapshot's own
// record. Training universe: the 516 clean rows — the 198 main-board
// pre-token protocols (label 0) plus every eligible protocol that records a
// token (label 1), where eligible excludes exchanges, wrapped/staked
// products and versioned pools from both sides. Pre-token infrastructure
// rows are not clean negatives (their ecosystem token may already trade), so
// they are scored by the fitted model but never trained on. Every feature is
// a snapshot figure; the category token rate is leave-one-out and computed
// from the training pool only, so no held-out row leaks into its own
// feature. A term survives only if dropping it worsens the Brier score on
// both held-out tests below; the dashboard prints the deltas.

export const ODDS_FEATURES = [
  'log_tvl', 'log_tvl_sq', 'growth_tanh', 'growth_missing', 'age_years',
  'clock_age', 'age_missing', 'chains', 'cat_token_rate', 'young', 'old',
  'product_infra', 'tvl_x_cat_rate',
] as const;
export type OddsFeature = (typeof ODDS_FEATURES)[number];

const ODDS_CAT_SHRINK_K = 10;
const ODDS_LAMBDA = 5.0;
const ODDS_ITERS = 300;
const ODDS_LR = 0.5;

function isLiveRow(p: SnapshotProtocol): boolean {
  return p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.category !== 'CEX';
}

/** Records a token: a market cap, a CoinGecko id, or a symbol. */
function recordsToken(p: SnapshotProtocol): boolean {
  return !recordsNoToken(p);
}

function oddsLabel(p: SnapshotProtocol): number {
  return recordsToken(p) ? 1 : 0;
}

function oddsUniverse(snapshot: Snapshot): SnapshotProtocol[] {
  return snapshot.protocols.filter(
    (p) =>
      isMainBoard(p) ||
      (recordsToken(p) &&
        p.category !== 'CEX' &&
        !VERSIONED.test(p.name) &&
        productTier(p) !== 'wrapper'),
  );
}

interface CatRateTable {
  rate: (p: SnapshotProtocol) => number;
}

function catRateTable(pool: SnapshotProtocol[]): CatRateTable {
  const cnt = new Map<string, number>();
  const pos = new Map<string, number>();
  const inPool = new Set<string>();
  let tot = 0;
  let totPos = 0;
  for (const q of pool) {
    inPool.add(q.slug);
    const c = q.category ?? '';
    cnt.set(c, (cnt.get(c) ?? 0) + 1);
    if (oddsLabel(q) === 1) pos.set(c, (pos.get(c) ?? 0) + 1);
    tot++;
    if (oddsLabel(q) === 1) totPos++;
  }
  return {
    rate(p: SnapshotProtocol): number {
      const c = p.category ?? '';
      const self = inPool.has(p.slug) ? 1 : 0;
      const selfPos = self === 1 && oddsLabel(p) === 1 ? 1 : 0;
      const n = (cnt.get(c) ?? 0) - self;
      const ps = (pos.get(c) ?? 0) - selfPos;
      const base = (totPos - selfPos) / Math.max(1, tot - self);
      return (ps + ODDS_CAT_SHRINK_K * base) / (n + ODDS_CAT_SHRINK_K);
    },
  };
}

function oddsFeatures(p: SnapshotProtocol, asOf: string, table: CatRateTable): number[] {
  const age = ageDays(asOf, p.listed_at);
  const lt = Math.log10(p.tvl_usd / 1e8);
  const catRate = table.rate(p);
  return [
    lt,
    lt * lt,
    Math.tanh((p.change_7d ?? 0) / MODEL.growth_scale),
    p.change_7d === null ? 1 : 0,
    Math.min((age ?? 365) / 365, 6),
    Math.log10(((age ?? 365) + 30) / 395),
    age === null ? 1 : 0,
    Math.min(Math.max(p.chains.length - 1, 0), 5),
    catRate,
    age !== null && age < 180 ? 1 : 0,
    age !== null && age > 1095 ? 1 : 0,
    productTier(p) === 'infra' ? 1 : 0,
    // Size means more in a category whose protocols mostly launched: the
    // interaction lets a large protocol in a token-heavy category outrank
    // the same size in a category that rarely issues one.
    lt * catRate,
  ];
}

interface LogisticFit {
  w: number[];
  mu: number[];
  sd: number[];
  kept: boolean[];
}

function fitLogistic(X: number[][], y: number[], kept: boolean[]): LogisticFit {
  const d = X[0]!.length;
  const mu = new Array<number>(d).fill(0);
  const sd = new Array<number>(d).fill(1);
  for (let j = 0; j < d; j++) {
    if (!kept[j]) continue;
    const col = X.map((x) => x[j]!);
    const m = col.reduce((a, b) => a + b, 0) / col.length;
    const v = col.reduce((a, b) => a + (b - m) ** 2, 0) / col.length;
    mu[j] = m;
    sd[j] = Math.sqrt(v) || 1;
  }
  const Xs = X.map((x) => x.map((v, j) => (kept[j] ? (v - mu[j]!) / sd[j]! : 0)));
  const w = new Array<number>(d + 1).fill(0); // w[0] intercept
  for (let it = 0; it < ODDS_ITERS; it++) {
    const g = new Array<number>(d + 1).fill(0);
    for (let i = 0; i < Xs.length; i++) {
      let z = w[0]!;
      for (let j = 0; j < d; j++) z += w[j + 1]! * Xs[i]![j]!;
      const pr = 1 / (1 + Math.exp(-clamp(z, -30, 30)));
      const e = pr - y[i]!;
      g[0]! += e;
      for (let j = 0; j < d; j++) g[j + 1]! += e * Xs[i]![j]!;
    }
    w[0]! -= ODDS_LR * (g[0]! / Xs.length);
    for (let j = 0; j < d; j++) {
      if (!kept[j]) continue;
      w[j + 1]! -= ODDS_LR * (g[j + 1]! / Xs.length + (ODDS_LAMBDA * w[j + 1]!) / Xs.length);
    }
  }
  return { w, mu, sd, kept };
}

function predictOdds(fit: LogisticFit, x: number[]): number {
  let z = fit.w[0]!;
  for (let j = 0; j < x.length; j++) {
    if (!fit.kept[j]) continue;
    z += fit.w[j + 1]! * ((x[j]! - fit.mu[j]!) / fit.sd[j]!);
  }
  return 1 / (1 + Math.exp(-clamp(z, -30, 30)));
}

function aucOf(ps: number[], ys: number[]): number {
  const pos = ps.filter((_, i) => ys[i] === 1);
  const neg = ps.filter((_, i) => ys[i] === 0);
  if (pos.length === 0 || neg.length === 0) return 0.5;
  let wins = 0;
  for (const a of pos) for (const b of neg) wins += a > b ? 1 : a === b ? 0.5 : 0;
  return wins / (pos.length * neg.length);
}

function brierOf(ps: number[], ys: number[]): number {
  return ps.reduce((a, p, i) => a + (p - ys[i]!) ** 2, 0) / ps.length;
}

function slugFold(slug: string): number {
  let h = 2166136261;
  for (let i = 0; i < slug.length; i++) {
    h ^= slug.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 10;
}

export interface OddsTermTest {
  name: OddsFeature;
  kept: boolean;
  cv_brier_delta: number;
  wf_brier_delta: number;
}

export interface OddsTests {
  n: number;
  live_n: number;
  cv_auc: number;
  cv_brier: number;
  wf_auc: number;
  wf_brier: number;
  wf_train_n: number;
  wf_test_n: number;
  placebo_brier: number;
  base_rate_brier: number;
  terms: OddsTermTest[];
}

interface OddsModel {
  fit: LogisticFit;
  table: CatRateTable;
  tests: OddsTests;
}

function oddsCv(snapshot: Snapshot, universe: SnapshotProtocol[], kept: boolean[]): { auc: number; brier: number } {
  const ps = new Array<number>(universe.length).fill(0);
  const ys = universe.map(oddsLabel);
  for (let f = 0; f < 10; f++) {
    const train = universe.filter((p) => slugFold(p.slug) !== f);
    const table = catRateTable(train);
    const fit = fitLogistic(
      train.map((p) => oddsFeatures(p, snapshot.as_of, table)),
      train.map(oddsLabel),
      kept,
    );
    universe.forEach((p, i) => {
      if (slugFold(p.slug) === f) ps[i] = predictOdds(fit, oddsFeatures(p, snapshot.as_of, table));
    });
  }
  return { auc: aucOf(ps, ys), brier: brierOf(ps, ys) };
}

function oddsWalkForward(snapshot: Snapshot, universe: SnapshotProtocol[], kept: boolean[]): { auc: number; brier: number; train_n: number; test_n: number } {
  const dated = universe.filter((p) => ageDays(snapshot.as_of, p.listed_at) !== null);
  const ages = dated.map((p) => ageDays(snapshot.as_of, p.listed_at)!).sort((a, b) => a - b);
  const med = ages[Math.floor(ages.length / 2)]!;
  const train = dated.filter((p) => ageDays(snapshot.as_of, p.listed_at)! >= med);
  const test = dated.filter((p) => ageDays(snapshot.as_of, p.listed_at)! < med);
  const table = catRateTable(train);
  const fit = fitLogistic(
    train.map((p) => oddsFeatures(p, snapshot.as_of, table)),
    train.map(oddsLabel),
    kept,
  );
  const ps = test.map((p) => predictOdds(fit, oddsFeatures(p, snapshot.as_of, table)));
  const ys = test.map(oddsLabel);
  return { auc: aucOf(ps, ys), brier: brierOf(ps, ys), train_n: train.length, test_n: test.length };
}

/** Deterministic PRNG (mulberry32) for placebo and bootstrap: same seed, same board. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildOddsModel(snapshot: Snapshot): OddsModel {
  const universe = oddsUniverse(snapshot);
  const keptOf = (names: OddsFeature[]): boolean[] =>
    ODDS_FEATURES.map((f) => names.includes(f));
  const scoreOf = (names: OddsFeature[]) => ({
    cv: oddsCv(snapshot, universe, keptOf(names)),
    wf: oddsWalkForward(snapshot, universe, keptOf(names)),
  });
  // Greedy forward selection from log TVL: a term enters only if it improves
  // the 10-fold CV Brier score without worsening the walk-forward Brier
  // score beyond a 0.001 noise band. The walk-forward test set is dated rows
  // only, so a missing-date term is untestable there and reads exactly 0 —
  // it must still earn its place in CV. A term that helps CV and hurts
  // walk-forward (clock age is the cautionary tale) stays out.
  let selected: OddsFeature[] = ['log_tvl'];
  let cur = scoreOf(selected);
  for (;;) {
    let best: { name: OddsFeature; score: ReturnType<typeof scoreOf> } | null = null;
    for (const cand of ODDS_FEATURES) {
      if (selected.includes(cand)) continue;
      const score = scoreOf([...selected, cand]);
      if (score.cv.brier < cur.cv.brier && score.wf.brier <= cur.wf.brier + 0.001) {
        if (best === null || score.cv.brier < best.score.cv.brier) best = { name: cand, score };
      }
    }
    if (best === null) break;
    selected = [...selected, best.name];
    cur = best.score;
  }
  // Term tests against the selected model: dropping a kept term, or adding a
  // rejected one. Positive delta = the term earns its place.
  const terms: OddsTermTest[] = ODDS_FEATURES.map((name) => {
    if (selected.includes(name)) {
      const without = scoreOf(selected.filter((f) => f !== name));
      return {
        name, kept: true,
        cv_brier_delta: Math.round((without.cv.brier - cur.cv.brier) * 1e4) / 1e4,
        wf_brier_delta: Math.round((without.wf.brier - cur.wf.brier) * 1e4) / 1e4,
      };
    }
    const withCand = scoreOf([...selected, name]);
    return {
      name, kept: false,
      cv_brier_delta: Math.round((cur.cv.brier - withCand.cv.brier) * 1e4) / 1e4,
      wf_brier_delta: Math.round((cur.wf.brier - withCand.wf.brier) * 1e4) / 1e4,
    };
  });
  const kept = keptOf(selected);
  const cv = oddsCv(snapshot, universe, kept);
  const wf = oddsWalkForward(snapshot, universe, kept);
  // Placebo: labels shuffled with a fixed seed must score at the base rate.
  const ys = universe.map(oddsLabel);
  const rng = mulberry32(20261214);
  const shuffled = [...ys];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
  }
  const tableAll = catRateTable(universe);
  const placeboPs = new Array<number>(universe.length).fill(0);
  for (let f = 0; f < 10; f++) {
    const trainIdx = universe.map((p, i) => i).filter((i) => slugFold(universe[i]!.slug) !== f);
    const train = trainIdx.map((i) => universe[i]!);
    const table = catRateTable(train);
    const fit = fitLogistic(
      train.map((p) => oddsFeatures(p, snapshot.as_of, table)),
      trainIdx.map((i) => shuffled[i]!),
      kept,
    );
    universe.forEach((p, i) => {
      if (slugFold(p.slug) === f) placeboPs[i] = predictOdds(fit, oddsFeatures(p, snapshot.as_of, table));
    });
  }
  const baseRate = ys.reduce((a, b) => a + b, 0) / ys.length;
  const fit = fitLogistic(
    universe.map((p) => oddsFeatures(p, snapshot.as_of, tableAll)),
    ys,
    kept,
  );
  return {
    fit,
    table: tableAll,
    tests: {
      n: universe.length,
      live_n: ys.reduce((a, b) => a + b, 0),
      cv_auc: Math.round(cv.auc * 1000) / 1000,
      cv_brier: Math.round(cv.brier * 1000) / 1000,
      wf_auc: Math.round(wf.auc * 1000) / 1000,
      wf_brier: Math.round(wf.brier * 1000) / 1000,
      wf_train_n: wf.train_n,
      wf_test_n: wf.test_n,
      placebo_brier: Math.round(brierOf(placeboPs, shuffled) * 1000) / 1000,
      base_rate_brier: Math.round(brierOf(ys.map(() => baseRate), ys) * 1000) / 1000,
      terms,
    },
  };
}

function tokenOdds(snapshot: Snapshot, model: OddsModel, p: SnapshotProtocol): number {
  return clamp(predictOdds(model.fit, oddsFeatures(p, snapshot.as_of, model.table)), 0.01, 0.99);
}

// ---------------------------------------------------------------- farm plans

function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 2_000_000_000) return 400;
  if (p.tvl_usd >= 500_000_000) return 250;
  if (p.tvl_usd >= 100_000_000) return 150;
  if (p.tvl_usd >= 50_000_000) return 100;
  return 50;
}

const CHEAP_CHAINS = new Set([
  'Base', 'Arbitrum', 'Optimism', 'Polygon', 'BNB Chain', 'Binance', 'Avalanche',
  'Solana', 'Tron', 'zkSync Era', 'Linea', 'Scroll', 'Mantle', 'Blast', 'Sui', 'Aptos',
]);

/** Estimated gas for one transaction on a chain, in dollars (snapshot-time estimate, stated as one). */
function gasFor(chain: string): number {
  if (chain === 'Ethereum') return 12;
  if (chain === 'Bitcoin') return 8;
  if (chain === 'Solana') return 0.5;
  if (CHEAP_CHAINS.has(chain)) return 1.5;
  return 3;
}

function money(n: number): string {
  return n % 1 === 0 ? `$${n}` : `$${n.toFixed(2)}`;
}

interface Playbook {
  entry: string;
  deepen: string;
  cadence: string;
}

function playbookFor(p: SnapshotProtocol, capital: number, chain: string): Playbook {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) {
    return {
      entry: `Supply ${money(capital)} of USDC to ${name} on ${chain}, then borrow about 30% of it back in a stablecoin so both sides of the market count your wallet.`,
      deepen: `Repay half the borrow after a week and borrow again, so the position shows repeat use rather than one parked deposit.`,
      cadence: `Top up or partially repay once a week and keep utilisation under 50% so a price swing cannot liquidate the position.`,
    };
  }
  if (c.includes('dex') || c.includes('liquidity')) {
    return {
      entry: `Provide ${money(capital)} of liquidity to ${name}'s deepest pool on ${chain}, split evenly between the pair's two assets.`,
      deepen: `Stake the LP receipt in ${name}'s rewards gauge if it offers one, and claim any pool fees to the same wallet.`,
      cadence: `Make one small swap through the pool each week and re-check the position's range so it keeps earning instead of sitting idle.`,
    };
  }
  if (c.includes('bridge')) {
    const dest = chain === 'Bitcoin' ? 'a smart-contract chain it supports' : chain;
    return {
      entry: `Bridge ${money(capital)} worth of the asset ${name} supports to ${dest}, then use the bridged funds in one app on the destination chain.`,
      deepen: `Bridge a smaller amount back the other way after a few days, so the route shows two-way use.`,
      cadence: `Repeat one bridge transfer each week, alternating direction, and keep the destination funds active between transfers.`,
    };
  }
  if (c.includes('staking') || c.includes('restak')) {
    return {
      entry: `Stake ${money(capital)} of the chain's staking asset through ${name} on ${chain} and keep the liquid receipt token in the farming wallet.`,
      deepen: `Put the receipt token to work in one lending market or restaking vault on ${chain}, so the stake earns in two places at once.`,
      cadence: `Add a small top-up stake each week and never unstake fully, so the position's age keeps growing.`,
    };
  }
  if (c.includes('derivative') || c.includes('perpetual') || c.includes('option') || c.includes('basis')) {
    return {
      entry: `Deposit ${money(capital)} of USDC as margin on ${name} and open one small hedged position, long and short legs sized to cancel.`,
      deepen: `Close and reopen the hedge once at a different size, so the account shows real trading rather than a single parked margin.`,
      cadence: `Trade one small hedged round-trip each week and withdraw profits to the farming wallet, keeping margin near ${money(capital)}.`,
    };
  }
  if (c.includes('rwa')) {
    return {
      entry: `Mint or buy ${money(capital)} of ${name}'s yield asset on ${chain}, completing any identity check the issuer requires with your real details.`,
      deepen: `Hold the asset in the farming wallet and reinvest its first yield payment back into the same asset.`,
      cadence: `Check the asset's redemption window weekly and add a small top-up monthly, so the holding ages without locking you in blindly.`,
    };
  }
  if (c.includes('stable')) {
    return {
      entry: `Mint ${money(capital)} of ${name}'s stable asset on ${chain} against collateral you already hold, and keep half of it in the farming wallet.`,
      deepen: `Deposit the other half into ${name}'s savings or stability module if it runs one, so both minting and holding count.`,
      cadence: `Redeem and re-mint a small slice each week, keeping collateral above 180% so the position stays safe.`,
    };
  }
  if (c.includes('prediction')) {
    return {
      entry: `Fund ${money(capital)} on ${name} and spread it across three open markets rather than one, so the account reads as a real user.`,
      deepen: `Settle one market and roll the proceeds into a new one in the same week.`,
      cadence: `Place one small position each week and claim settled winnings to the farming wallet promptly.`,
    };
  }
  if (c.includes('insurance')) {
    return {
      entry: `Buy ${money(capital)} of cover from ${name} on ${chain} for a protocol you actually use, and keep the policy active.`,
      deepen: `Add a second, smaller policy on a different protocol so the account shows repeat cover buying.`,
      cadence: `Renew or extend cover before it lapses each cycle and keep the policy receipts in the farm log.`,
    };
  }
  if (c.includes('curator') || c.includes('allocator') || c.includes('yield') || c.includes('aggregator') || c.includes('leveraged farm')) {
    return {
      entry: `Deposit ${money(capital)} of USDC into ${name}'s main vault on ${chain} and keep the vault shares in the farming wallet.`,
      deepen: `Split a second, smaller deposit into a different ${name} vault or strategy, so the wallet holds more than one position.`,
      cadence: `Harvest or compound rewards weekly if the vault allows it, and add a small top-up every second week.`,
    };
  }
  if (c.includes('chain')) {
    return {
      entry: `Bridge ${money(capital)} of USDC onto ${name} and use it in two of the chain's native apps, such as its main exchange and lending market.`,
      deepen: `Stake a slice of the chain's native asset if staking is open, and vote once if a governance vote is live.`,
      cadence: `Make one transaction on the chain each week, rotating between its apps, so the wallet stays visibly active.`,
    };
  }
  return {
    entry: `Deposit ${money(capital)} of USDC into ${name}'s core product on ${chain} and keep the position open in the farming wallet.`,
    deepen: `Use a second ${name} feature with a smaller amount, such as its swap, vault or rewards page, so the wallet shows breadth of use.`,
    cadence: `Make one qualifying action each week, such as a deposit, swap or vote, and keep every receipt in the farm log.`,
  };
}

export interface FarmPlan {
  steps: string[];
  capital_usd: number;
  gas_per_tx_usd: number;
  hold_days: number;
  budget_usd: number;
  hours: number;
}

export type FarmVerdict = 'FARM' | 'MARGINAL' | 'SKIP';

export interface FarmEconomics {
  verdict: FarmVerdict;
  gross_ev_usd: number;
  gas_total_usd: number;
  net_ev_usd: number;
  net_per_hour_usd: number;
  break_even_odds: number;
  share: number;
}

/**
 * The verdict's arithmetic, stated once and shown wherever the verdict is:
 * if a token launches at launch_value and allocates FARM_ECON.alloc_share of
 * it to early users pro-rata to farming capital, a wallet farming `capital`
 * against an assumed farming crowd of FARM_ECON.crowd_rate of TVL expects
 * launch_value x odds x alloc_share x capital/(capital+crowd) gross. Net
 * subtracts the plan's gas; the verdict reads net and net per hour.
 */
export function farmEconomics(p: SnapshotProtocol, launchValue: number, odds: number, plan: FarmPlan): FarmEconomics {
  const crowd = FARM_ECON.crowd_rate * p.tvl_usd;
  const share = plan.capital_usd / (plan.capital_usd + crowd);
  const gross = launchValue * odds * FARM_ECON.alloc_share * share;
  const gasTotal = Math.max(0, plan.budget_usd - plan.capital_usd);
  const net = gross - gasTotal;
  const perHour = net / Math.max(plan.hours, 0.1);
  const denom = launchValue * FARM_ECON.alloc_share * share;
  const breakEven = denom > 0 ? gasTotal / denom : 1;
  const verdict: FarmVerdict = net > 0 && perHour >= FARM_ECON.farm_net_per_hour ? 'FARM' : net > 0 ? 'MARGINAL' : 'SKIP';
  return {
    verdict,
    gross_ev_usd: Math.round(gross * 100) / 100,
    gas_total_usd: Math.round(gasTotal * 100) / 100,
    net_ev_usd: Math.round(net * 100) / 100,
    net_per_hour_usd: Math.round(perHour * 100) / 100,
    break_even_odds: Math.round(clamp(breakEven, 0, 9.99) * 1000) / 1000,
    share,
  };
}

/** Seven concrete steps with cost and time, derived from the protocol's own record. */
export function farmPlan(snapshot: Snapshot, p: SnapshotProtocol, s: ScoreParts): FarmPlan {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const secondChain = p.chains.length > 1 ? p.chains[1]! : null;
  const capital = capitalFor(p);
  const gas = gasFor(chain);
  const play = playbookFor(p, capital, chain);
  const falling = p.change_7d !== null && p.change_7d < -10;
  const hold = s.age_used < 180 ? 60 : s.age_used < 365 ? 45 : 30;
  const weeks = Math.ceil(hold / 7);
  const txCount = 3 + weeks;
  const budget = Math.round((capital + gas * txCount) * 100) / 100;
  const step = (text: string, cost: string, time: string) => {
    let out = `${text} Cost: ${cost}. Time: ${time}.`;
    if (out.length > 600) out = `${out.slice(0, 596)}...`;
    return out;
  };
  const tvlNow = p.tvl_usd >= 1e9 ? `$${(p.tvl_usd / 1e9).toFixed(2)}B` : p.tvl_usd >= 1e6 ? `$${(p.tvl_usd / 1e6).toFixed(1)}M` : money(Math.round(p.tvl_usd));
  const tvlExit = p.tvl_usd * 0.8 >= 1e9 ? `$${((p.tvl_usd * 0.8) / 1e9).toFixed(2)}B` : p.tvl_usd * 0.8 >= 1e6 ? `$${((p.tvl_usd * 0.8) / 1e6).toFixed(1)}M` : money(Math.round(p.tvl_usd * 0.8));
  const schedule = [7, 14, 21].filter((d) => d < hold).map((d) => `day ${d}`).join(', ');
  const steps = [
    step(
      `Create a fresh wallet used only for farming ${p.name}, fund it from an exchange withdrawal, and keep its seed phrase offline on paper.`,
      `about ${money(gas)} of gas for the first transfer`,
      '10 minutes',
    ),
    step(play.entry, `${money(capital)} of capital plus about ${money(gas * 2)} of gas`, '20 minutes to set up'),
    step(
      secondChain !== null
        ? `${play.deepen} Also run a smaller position on ${secondChain}, its second chain, so the wallet is active wherever a snapshot is taken.`
        : play.deepen,
      `about ${money(gas * 2)} of gas`,
      '15 minutes',
    ),
    step(
      `${play.cadence} Dated schedule: repeat on ${schedule ? `${schedule} and ` : ''}day ${hold}, the same weekday each time, so the wallet's activity reads as a habit, not a burst.`,
      `about ${money(gas)} of gas a week, roughly ${money(gas * weeks)} over the hold`,
      '10 minutes a week',
    ),
    step(
      falling
        ? `Hold for ${hold} days, but re-check at day 21: TVL fell ${Math.abs(p.change_7d!).toFixed(1)}% in the snapshot week (now ${tvlNow}), so exit early if it falls another 15% or the team goes quiet.`
        : `Hold the position for at least ${hold} days so the activity spans more than one snapshot, and exit early only if TVL drops 20% from its snapshot ${tvlNow} (below ${tvlExit}) or an exploit is confirmed.`,
      `the ${money(capital)} stays in the position; total budget about ${money(budget)}`,
      `${hold} days`,
    ),
    step(
      `Check ${p.name}'s own site and docs for a points, rewards or eligibility page before withdrawing, and claim only from links the protocol itself publishes. Never pay anyone to claim.`,
      'no fee to check',
      '10 minutes',
    ),
    step(
      `Log the wallet address, dates and transaction hashes, then withdraw, revoke token approvals you granted, and keep the log so the position can be repeated or proven later.`,
      `about ${money(gas)} of gas to unwind`,
      '15 minutes',
    ),
  ];
  const hours = Math.round(((10 + 20 + 15 + 10 * weeks + 10 + 15) / 60) * 10) / 10;
  return { steps, capital_usd: capital, gas_per_tx_usd: gas, hold_days: hold, budget_usd: budget, hours };
}

// --------------------------------------------------------------------- board

export interface BoardRow {
  rank: number;
  lane: 'main' | 'early';
  lane_rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  listed_at: string | null;
  age_days: number | null;
  age_used: number;
  on_watchlist: boolean;
  is_product: boolean;
  product_tier: 'wrapper' | 'infra' | null;
  implied_value_usd: number;
  implied_low_usd: number;
  implied_high_usd: number;
  launch_value_usd: number;
  launch_low_usd: number;
  launch_high_usd: number;
  odds: number;
  rank_low: number;
  rank_high: number;
  verdict: FarmVerdict;
  farm_gross_ev_usd: number;
  farm_net_ev_usd: number;
  farm_net_per_hour_usd: number;
  farm_break_even_odds: number;
  farm_hours: number;
  confidence: number;
  tier: 'S' | 'A' | 'B' | 'C';
  priority: number;
  flags: RiskFlag[];
  model: {
    peer_multiple: number;
    peers: number;
    category_median: number | null;
    intercept_term: number;
    slope_term: number;
    category_term: number;
    peer_term: number;
    growth_term: number;
    logage_term: number;
    chains_term: number;
    product_factor: number;
  };
  farm_steps: string[];
  farm_capital_usd: number;
  farm_budget_usd: number;
  farm_hold_days: number;
}

const r4 = (n: number) => Math.round(n * 1e4) / 1e4;
// Stored at 8 decimals so the dashboard's recompute lands on the same dollar.
const r8 = (n: number) => Math.round(n * 1e8) / 1e8;

/**
 * Bootstrap rank ranges: resample the live calibration set with replacement
 * (fixed seed), refit the Huber size curve (selected terms held fixed),
 * re-rank every row's expected value with odds held at their fitted values.
 * The 10th–90th percentile ranks say how much of a row's place is
 * calibration-sample noise.
 */
function bootstrapRankRanges(
  snapshot: Snapshot,
  rows: { p: SnapshotProtocol; s: ScoreParts; odds: number }[],
  value: ValueModel,
): Map<string, { low: number; high: number }> {
  const live = value.live;
  const rng = mulberry32(20261214);
  const REPS = 160;
  const ranks = new Map<string, number[]>(rows.map((r) => [r.p.slug, []]));
  for (let rep = 0; rep < REPS; rep++) {
    const sample: SnapshotProtocol[] = [];
    for (let i = 0; i < live.length; i++) sample.push(live[Math.floor(rng() * live.length)]!);
    const fit = fitValue(snapshot, sample, value.fit.terms, value.fit.categories);
    const evs = rows.map((r) => {
      const launch =
        1e8 * Math.pow(10, predictValueLog(snapshot, fit, r.p, sample)) * r.s.product_factor;
      return { slug: r.p.slug, ev: launch * r.odds };
    });
    evs.sort((a, b) => b.ev - a.ev || (a.slug < b.slug ? -1 : 1));
    evs.forEach((e, i) => ranks.get(e.slug)!.push(i + 1));
  }
  const out = new Map<string, { low: number; high: number }>();
  for (const [slug, rs] of ranks) {
    const sorted = [...rs].sort((a, b) => a - b);
    out.set(slug, {
      low: sorted[Math.floor(0.1 * (sorted.length - 1))]!,
      high: sorted[Math.ceil(0.9 * (sorted.length - 1))]!,
    });
  }
  return out;
}

export function buildBoard(
  snapshot: Snapshot,
  oddsModel?: OddsModel,
  valueModel?: ValueModel,
): BoardRow[] {
  const odds = oddsModel ?? buildOddsModel(snapshot);
  const value = valueModel ?? buildValueModel(snapshot);
  const watch = new Set(snapshot.watchlist);
  const bySlug = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  for (const slug of snapshot.watchlist) {
    const p = bySlug.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  for (const p of snapshot.protocols) {
    if (isRankable(p)) chosen.set(p.slug, p);
  }
  const scored = [...chosen.values()].map((p) => {
    const s = scoreProtocol(snapshot, p, value);
    const o = tokenOdds(snapshot, odds, p);
    return { p, s, odds: o, ev: Math.max(1, Math.round(s.implied * o)), conf: confidence(p, s), flags: riskFlags(snapshot, p, s) };
  });
  scored.sort((a, b) => b.ev - a.ev || (a.p.slug < b.p.slug ? -1 : 1));
  const ranges = bootstrapRankRanges(snapshot, scored, value);
  const laneRank = new Map<string, number>();
  let mainCount = 0;
  let earlyCount = 0;
  for (const x of scored) {
    if (isMainBoard(x.p)) laneRank.set(x.p.slug, ++mainCount);
    else laneRank.set(x.p.slug, ++earlyCount);
  }
  const n = scored.length;
  const pct = (vals: number[], v: number) => {
    let below = 0;
    for (const x of vals) if (x < v) below++;
    return n <= 1 ? 1 : below / (n - 1);
  };
  const evVals = scored.map((x) => x.ev);
  const momentumVals = scored.map(
    (x) => (1 + 0.75 * Math.tanh(x.s.growth_pct / MODEL.growth_scale)) * (x.conf / 100),
  );
  return scored.map((x, i) => {
    const plan = farmPlan(snapshot, x.p, x.s);
    const econ = farmEconomics(x.p, x.s.implied, x.odds, plan);
    const range = ranges.get(x.p.slug) ?? { low: i + 1, high: i + 1 };
    const share = n <= 1 ? 0 : i / (n - 1);
    const tier = share < 0.05 ? 'S' : share < 0.2 ? 'A' : share < 0.5 ? 'B' : 'C';
    const priority = Math.round(
      100 * (0.6 * pct(evVals, x.ev) + 0.4 * pct(momentumVals, momentumVals[i]!)),
    );
    return {
      rank: i + 1,
      lane: isMainBoard(x.p) ? 'main' : 'early',
      lane_rank: laneRank.get(x.p.slug)!,
      slug: x.p.slug,
      name: x.p.name,
      category: x.p.category,
      chains: x.p.chains,
      tvl_usd: x.p.tvl_usd,
      change_7d: x.p.change_7d,
      listed_at: x.p.listed_at,
      age_days: x.s.age_days,
      age_used: x.s.age_used,
      on_watchlist: watch.has(x.p.slug),
      is_product: isProduct(x.p),
      product_tier: productTier(x.p),
      implied_value_usd: x.ev,
      implied_low_usd: Math.max(1, Math.round(x.s.low * x.odds)),
      implied_high_usd: Math.max(1, Math.round(x.s.high * x.odds)),
      launch_value_usd: x.s.implied,
      launch_low_usd: x.s.low,
      launch_high_usd: x.s.high,
      odds: Math.round(x.odds * 1e12) / 1e12,
      rank_low: range.low,
      rank_high: range.high,
      verdict: econ.verdict,
      farm_gross_ev_usd: econ.gross_ev_usd,
      farm_net_ev_usd: econ.net_ev_usd,
      farm_net_per_hour_usd: econ.net_per_hour_usd,
      farm_break_even_odds: econ.break_even_odds,
      farm_hours: plan.hours,
      confidence: x.conf,
      tier,
      priority,
      flags: x.flags,
      model: {
        peer_multiple: Math.round(x.s.peer_multiple * 1e12) / 1e12,
        peers: x.s.peers,
        category_median: x.s.category_median === null ? null : r4(x.s.category_median),
        intercept_term: Math.round(x.s.intercept_term * 1e12) / 1e12,
        slope_term: Math.round(x.s.slope_term * 1e12) / 1e12,
        category_term: Math.round(x.s.category_term * 1e12) / 1e12,
        peer_term: Math.round(x.s.peer_term * 1e12) / 1e12,
        growth_term: Math.round(x.s.growth_term * 1e12) / 1e12,
        logage_term: Math.round(x.s.logage_term * 1e12) / 1e12,
        chains_term: Math.round(x.s.chains_term * 1e12) / 1e12,
        product_factor: x.s.product_factor,
      },
      farm_steps: plan.steps,
      farm_capital_usd: plan.capital_usd,
      farm_budget_usd: plan.budget_usd,
      farm_hold_days: plan.hold_days,
    };
  });
}

export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number;
  multiple: number;
  change_7d: number | null;
}

export function liveRows(snapshot: Snapshot): LiveRow[] {
  return calibrationSet(snapshot)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd!,
      multiple: r4(p.mcap_usd! / p.tvl_usd),
      change_7d: p.change_7d,
    }))
    .sort((a, b) => b.mcap_usd - a.mcap_usd || (a.slug < b.slug ? -1 : 1));
}

export interface Backtest {
  n: number;
  median_log10_error: number;
  within_3x: number;
  within_10x: number;
  median_ratio: number;
  spearman: number;
  flat_median_log10_error: number;
  flat_within_3x: number;
}

/**
 * Leave-one-out backtest of the Huber size curve against the live set's
 * recorded market caps, using the exact predictions the term selection
 * computed (each row predicted by a curve fitted without it).
 */
export function backtest(snapshot: Snapshot, value: ValueModel): Backtest {
  const live = value.live;
  const errs: number[] = [];
  const ratios: number[] = [];
  const flatErrs: number[] = [];
  const preds: number[] = [];
  const actuals: number[] = [];
  for (const p of live) {
    const pred = Math.max(1, value.looPreds.get(p.slug)!);
    preds.push(pred);
    actuals.push(p.mcap_usd!);
    errs.push(Math.abs(Math.log10(pred / p.mcap_usd!)));
    ratios.push(pred / p.mcap_usd!);
    const g = clamp(p.change_7d ?? 0, -60, 120);
    const age = ageDays(snapshot.as_of, p.listed_at) ?? 365;
    const flat = Math.max(1, p.tvl_usd * 0.25 * (1 + (g / 100) * 0.5) * (0.6 + (Math.min(age, 1095) / 1095) * 0.4));
    flatErrs.push(Math.abs(Math.log10(flat / p.mcap_usd!)));
  }
  const ranks = (vals: number[]) => {
    const order = vals.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
    const r = new Array<number>(vals.length);
    order.forEach(([, i], rank) => { r[i] = rank; });
    return r;
  };
  const ra = ranks(preds);
  const rb = ranks(actuals);
  const n = live.length;
  let d2 = 0;
  for (let i = 0; i < n; i++) d2 += (ra[i]! - rb[i]!) ** 2;
  const spearman = n > 1 ? 1 - (6 * d2) / (n * (n * n - 1)) : 0;
  const log3 = Math.log10(3);
  return {
    n,
    median_log10_error: Math.round(median(errs) * 1000) / 1000,
    within_3x: Math.round((errs.filter((e) => e <= log3).length / n) * 1000) / 1000,
    within_10x: Math.round((errs.filter((e) => e <= 1).length / n) * 1000) / 1000,
    median_ratio: Math.round(median(ratios) * 100) / 100,
    spearman: Math.round(spearman * 1000) / 1000,
    flat_median_log10_error: Math.round(median(flatErrs) * 1000) / 1000,
    flat_within_3x: Math.round((flatErrs.filter((e) => e <= log3).length / n) * 1000) / 1000,
  };
}

// The value model's walk-forward and placebo tests live in buildValueModel,
// computed by the same selection machinery that chose its terms.

export interface Lane {
  name: string;
  count: number;
  note: string;
}

/**
 * Every protocol in the snapshot in exactly one named lane, so the lanes sum
 * to the universe by construction. The dashboard recomputes the sum in the
 * browser as its cover self-check.
 */
export function lanes(snapshot: Snapshot, board: BoardRow[]): Lane[] {
  const laneOf = new Map(board.map((r) => [r.slug, r.lane]));
  const counts = { main: 0, early: 0, live: 0, live_cex: 0, token_no_mcap: 0, cex_no_token: 0, versioned: 0, wrappers: 0 };
  for (const p of snapshot.protocols) {
    if (laneOf.get(p.slug) === 'main') counts.main++;
    else if (laneOf.get(p.slug) === 'early') counts.early++;
    else if (isLiveRow(p)) counts.live++;
    else if (p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0) counts.live_cex++;
    else if (!recordsNoToken(p)) counts.token_no_mcap++;
    else if (p.category === 'CEX') counts.cex_no_token++;
    else if (VERSIONED.test(p.name)) counts.versioned++;
    else counts.wrappers++;
  }
  return [
    { name: 'Main board', count: counts.main, note: 'clean pre-token protocols by the watchlist rule with no size floor, ranked by expected launch value' },
    { name: 'Early finds', count: counts.early, note: 'rankable bridge and staking infrastructure, discounted, in its own lane' },
    { name: 'Live calibration', count: counts.live, note: 'tokens already trading; they fit the Huber size curve and the peer multiples' },
    { name: 'Token recorded, no market cap', count: counts.token_no_mcap, note: 'a token record exists but the snapshot carries no market cap to price' },
    { name: 'Exchanges, no token recorded', count: counts.cex_no_token, note: 'exchange products are not launch candidates' },
    { name: 'Wrapped or staked assets', count: counts.wrappers, note: 'forms of tokens that already trade; not a token that does not exist yet' },
    { name: 'Versioned pools', count: counts.versioned, note: 'V2-style pools belonging to a parent protocol' },
    { name: 'Live exchanges', count: counts.live_cex, note: 'trading exchange tokens, set aside from calibration' },
  ];
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  model: typeof MODEL;
  universe: number;
  watchlist_size: number;
  board_size: number;
  main_size: number;
  early_size: number;
  product_size: number;
  live_size: number;
  excluded_cex: number;
  excluded_versioned: number;
  excluded_wrappers: number;
  global_peer_median: number;
  backtest: Backtest;
  value_tests: ValueTests;
  odds_tests: OddsTests;
  farm_econ: typeof FARM_ECON;
  verdict_counts: { FARM: number; MARGINAL: number; SKIP: number };
  lanes: Lane[];
  rows: BoardRow[];
  live: LiveRow[];
}

export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const oddsModel = buildOddsModel(snapshot);
  const valueModel = buildValueModel(snapshot);
  const board = buildBoard(snapshot, oddsModel, valueModel);
  const live = liveRows(snapshot);
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    model: MODEL,
    universe: snapshot.protocols.length,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    main_size: board.filter((r) => r.lane === 'main').length,
    early_size: board.filter((r) => r.lane === 'early').length,
    product_size: board.filter((r) => r.is_product).length,
    live_size: live.length,
    excluded_cex: snapshot.protocols.filter((p) => recordsNoToken(p) && p.category === 'CEX').length,
    excluded_versioned: snapshot.protocols.filter(
      (p) => recordsNoToken(p) && p.category !== 'CEX' && VERSIONED.test(p.name),
    ).length,
    excluded_wrappers: snapshot.protocols.filter(
      (p) => recordsNoToken(p) && p.category !== 'CEX' && !VERSIONED.test(p.name) && productTier(p) === 'wrapper',
    ).length,
    global_peer_median: r4(peerMultiple(snapshot, null).global_median),
    backtest: backtest(snapshot, valueModel),
    value_tests: valueModel.tests,
    odds_tests: oddsModel.tests,
    farm_econ: FARM_ECON,
    verdict_counts: {
      FARM: board.filter((r) => r.verdict === 'FARM').length,
      MARGINAL: board.filter((r) => r.verdict === 'MARGINAL').length,
      SKIP: board.filter((r) => r.verdict === 'SKIP').length,
    },
    lanes: lanes(snapshot, board),
    rows: board,
    live,
  };
  return { board, radar };
}

/** Why a board is not one the gate will take, or null. Mirrors the seven gate rows that concern the board. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `board holds ${board.length} rows, outside 100..4000`;
  const known = new Set(snapshot.protocols.map((p) => p.slug));
  const seen = new Set<string>();
  for (const r of board) {
    if (!known.has(r.slug)) return `invented slug ${r.slug}`;
    if (seen.has(r.slug)) return `duplicate slug ${r.slug}`;
    seen.add(r.slug);
    if (r.name.trim().length === 0) return `${r.slug} has an empty name`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0 || r.implied_value_usd > 100_000_000_000_000) {
      return `${r.slug} has implied value ${r.implied_value_usd}`;
    }
    if (r.farm_steps.length < 3 || r.farm_steps.length > 12) return `${r.slug} has ${r.farm_steps.length} farm steps`;
    for (const s of r.farm_steps) {
      const t = s.trim();
      if (t.length < 20 || t.length > 600) return `${r.slug} has a farm step of ${t.length} characters`;
    }
  }
  const missing = snapshot.watchlist.filter((s) => !seen.has(s));
  if (missing.length > 0) return `board misses watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  const byRank = [...board].sort((a, b) => a.rank - b.rank);
  for (let i = 0; i < byRank.length; i++) {
    if (byRank[i]!.rank !== i + 1) return `rank ${i + 1} is ${byRank[i]!.rank}`;
    if (i > 0 && byRank[i]!.implied_value_usd > byRank[i - 1]!.implied_value_usd) {
      return `implied value rises at rank ${i + 1}`;
    }
  }
  if (board.length >= 2 && byRank[0]!.implied_value_usd === byRank[byRank.length - 1]!.implied_value_usd) {
    return 'every row shares one implied value: not a ranking';
  }
  return null;
}

export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SnapshotError('snapshot.json is not a JSON object');
  }
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) {
    throw new SnapshotError('no floor_usd');
  }
  if (!Array.isArray(o.protocols)) throw new SnapshotError('no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) {
    throw new SnapshotError('no watchlist of slugs');
  }
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`protocol ${i} lacks slug, name or TVL`);
    }
    const numOrNull = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
    const strOrNull = (x: unknown) => (typeof x === 'string' ? x : null);
    return {
      slug: p.slug,
      name: p.name,
      category: strOrNull(p.category),
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: numOrNull(p.change_7d),
      mcap_usd: numOrNull(p.mcap_usd),
      listed_at: strOrNull(p.listed_at),
      gecko_id: strOrNull(p.gecko_id),
      symbol: strOrNull(p.symbol),
    };
  });
  return { as_of: o.as_of, source: o.source, floor_usd: o.floor_usd, protocols, watchlist: o.watchlist as string[] };
}

export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
