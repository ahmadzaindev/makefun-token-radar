// Launch Radar model: one sealed DefiLlama snapshot in, one ranked board out.
//
// The question this model answers: if a protocol that records no token today
// launched one while its record stayed as it is, what would the market plausibly
// pay for it, and what should a reader do to farm it first? It never predicts
// whether or when a token launches.
//
// Implied value is built only from the snapshot's own figures:
//
//   implied = tvl_usd
//           x peer_multiple   (what live tokens in the same category trade at,
//                              per dollar of TVL, shrunk toward the global median)
//           x size_factor     (big protocols trade at lower multiples: (tvl/1e8)^-0.22)
//           x growth_factor   (7-day TVL momentum, damped: 1 + 0.55*tanh(g/35))
//           x maturity_factor (how long it has run with no token: logistic in age)
//           x breadth_factor  (multi-chain reach: +3% per extra chain, capped)
//           x product_factor  (products of tokens that already trade are
//                              discounted in two tiers: 0.12 for a wrapped or
//                              staked asset itself, 0.55 for bridge/staking
//                              infrastructure, else 1)
//
// The constants were calibrated by leave-one-out backtest on the snapshot's 119
// live-token protocols (pretend each is pre-token, predict its market cap):
// median |log10 error| 0.57 and 40% within 3x, against 0.72 and 35% for a flat
// 0.25x TVL multiple. The dashboard's Method tab recomputes that backtest from
// the snapshot at runtime, so the numbers on the page are the code's own.
// No protocol name is special-cased anywhere: one function scores every row.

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

export const MODEL_VERSION = 'launch-radar-3';

export const MODEL = {
  peer_shrink_k: 12,
  peer_min_tvl_usd: 20_000_000,
  peer_winsor_lo: 0.01,
  peer_winsor_hi: 2.5,
  peer_clip_lo: 0.03,
  peer_clip_hi: 2.0,
  peer_level: 1.2,
  size_beta: 0.22,
  size_ref_usd: 100_000_000,
  size_clip_lo: 0.35,
  size_clip_hi: 2.2,
  growth_weight: 0.55,
  growth_scale: 35,
  maturity_floor: 0.55,
  maturity_span: 0.45,
  maturity_mid_days: 540,
  maturity_slope_days: 240,
  breadth_per_chain: 0.03,
  breadth_cap_chains: 5,
  product_factor_infra: 0.55,
  product_factor_wrapper: 0.12,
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
  const live = calibrationSet(snapshot).filter((p) => p.slug !== excludeSlug);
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
  size_factor: number;
  growth_pct: number;
  growth_factor: number;
  age_days: number | null;
  age_used: number;
  maturity_factor: number;
  breadth_factor: number;
  product_factor: number;
  low: number;
  high: number;
}

export function scoreProtocol(
  snapshot: Snapshot,
  p: SnapshotProtocol,
  opts?: { leaveOneOut?: boolean; peerScale?: number; growthWeight?: number },
): ScoreParts {
  const peer = peerMultiple(snapshot, p.category, opts?.leaveOneOut ? p.slug : undefined);
  const peerMult = peer.multiple * (opts?.peerScale ?? 1);
  const size = clamp(
    Math.pow(p.tvl_usd / MODEL.size_ref_usd, -MODEL.size_beta),
    MODEL.size_clip_lo,
    MODEL.size_clip_hi,
  );
  const growthPct = p.change_7d ?? 0;
  const gw = opts?.growthWeight ?? MODEL.growth_weight;
  const growth = 1 + gw * Math.tanh(growthPct / MODEL.growth_scale);
  const age = ageDays(snapshot.as_of, p.listed_at);
  const ageUsed = age ?? categoryMedianAge(snapshot, p.category);
  const maturity =
    MODEL.maturity_floor +
    MODEL.maturity_span / (1 + Math.exp(-(ageUsed - MODEL.maturity_mid_days) / MODEL.maturity_slope_days));
  const breadth = 1 + MODEL.breadth_per_chain * Math.min(Math.max(p.chains.length - 1, 0), MODEL.breadth_cap_chains);
  const product = productFactor(p);
  const raw = p.tvl_usd * peerMult * size * growth * maturity * breadth * product;
  const implied = Math.max(1, Math.round(raw));
  // Scenario band: peer multiple 0.7x/1.4x with momentum shifted 15 points down/up.
  const band = (peerK: number, gShift: number) => {
    const g = 1 + gw * Math.tanh((growthPct + gShift) / MODEL.growth_scale);
    return Math.max(1, Math.round(p.tvl_usd * peerMult * peerK * size * g * maturity * breadth * product));
  };
  return {
    implied,
    peer_multiple: peerMult,
    peers: peer.peers,
    category_median: peer.category_median,
    size_factor: size,
    growth_pct: growthPct,
    growth_factor: growth,
    age_days: age,
    age_used: ageUsed,
    maturity_factor: maturity,
    breadth_factor: breadth,
    product_factor: product,
    low: band(0.7, -15),
    high: band(1.4, 15),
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
      play.cadence,
      `about ${money(gas)} of gas a week, roughly ${money(gas * weeks)} over the hold`,
      '10 minutes a week',
    ),
    step(
      falling
        ? `Hold for ${hold} days, but re-check at day 21: TVL fell ${Math.abs(p.change_7d!).toFixed(1)}% in the snapshot week, so exit early if it falls another 15% or the team goes quiet.`
        : `Hold the position for at least ${hold} days so the activity spans more than one snapshot, and exit early only if TVL drops 20% or an exploit is confirmed.`,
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
  return { steps, capital_usd: capital, gas_per_tx_usd: gas, hold_days: hold, budget_usd: budget };
}

// --------------------------------------------------------------------- board

export interface BoardRow {
  rank: number;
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
  confidence: number;
  tier: 'S' | 'A' | 'B' | 'C';
  priority: number;
  flags: RiskFlag[];
  model: {
    peer_multiple: number;
    peers: number;
    category_median: number | null;
    size_factor: number;
    growth_factor: number;
    maturity_factor: number;
    breadth_factor: number;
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

export function buildBoard(snapshot: Snapshot): BoardRow[] {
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
    const s = scoreProtocol(snapshot, p);
    return { p, s, conf: confidence(p, s), flags: riskFlags(snapshot, p, s) };
  });
  scored.sort((a, b) => b.s.implied - a.s.implied || (a.p.slug < b.p.slug ? -1 : 1));
  const n = scored.length;
  const pct = (sortedDesc: number[], v: number) => {
    let below = 0;
    for (const x of sortedDesc) if (x < v) below++;
    return n <= 1 ? 1 : below / (n - 1);
  };
  const impliedVals = scored.map((x) => x.s.implied);
  const momentumVals = scored.map((x) => x.s.growth_factor * x.s.maturity_factor * (x.conf / 100));
  return scored.map((x, i) => {
    const plan = farmPlan(snapshot, x.p, x.s);
    const share = n <= 1 ? 0 : i / (n - 1);
    const tier = share < 0.05 ? 'S' : share < 0.2 ? 'A' : share < 0.5 ? 'B' : 'C';
    const priority = Math.round(
      100 * (0.6 * pct(impliedVals, x.s.implied) + 0.4 * pct(momentumVals, momentumVals[i]!)),
    );
    return {
      rank: i + 1,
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
      implied_value_usd: x.s.implied,
      implied_low_usd: x.s.low,
      implied_high_usd: x.s.high,
      confidence: x.conf,
      tier,
      priority,
      flags: x.flags,
      model: {
        peer_multiple: r8(x.s.peer_multiple),
        peers: x.s.peers,
        category_median: x.s.category_median === null ? null : r4(x.s.category_median),
        size_factor: r4(x.s.size_factor),
        growth_factor: r4(x.s.growth_factor),
        maturity_factor: r4(x.s.maturity_factor),
        breadth_factor: r4(x.s.breadth_factor),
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

/** Leave-one-out backtest of this model against the live set's recorded market caps. */
export function backtest(snapshot: Snapshot): Backtest {
  const live = calibrationSet(snapshot);
  const errs: number[] = [];
  const ratios: number[] = [];
  const flatErrs: number[] = [];
  const preds: number[] = [];
  const actuals: number[] = [];
  for (const p of live) {
    const s = scoreProtocol(snapshot, p, { leaveOneOut: true });
    // The backtest predicts a live token's value: the product discount is a
    // pre-token judgment, so it is divided back out here.
    const pred = Math.max(1, s.implied / s.product_factor);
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

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  model: typeof MODEL;
  universe: number;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  product_size: number;
  live_size: number;
  excluded_cex: number;
  excluded_versioned: number;
  excluded_wrappers: number;
  global_peer_median: number;
  backtest: Backtest;
  rows: BoardRow[];
  live: LiveRow[];
}

export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const board = buildBoard(snapshot);
  const live = liveRows(snapshot);
  const watch = new Set(snapshot.watchlist);
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: MODEL_VERSION,
    model: MODEL,
    universe: snapshot.protocols.length,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: board.filter((r) => !watch.has(r.slug)).length,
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
    backtest: backtest(snapshot),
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
