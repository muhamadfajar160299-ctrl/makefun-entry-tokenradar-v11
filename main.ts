// Token Radar v11 — "Farlight Radar".
// Reads the sealed snapshot at /input/snapshot.json, ranks the protocols
// that record no token by an implied launch value, and writes the board,
// the dashboard data, the screenshots and the dossier to /output.
//
// The launch value is fitted at run time from the snapshot itself: an OLS
// regression of log market cap on log TVL, age and chain count over the
// traded comparables (protocols with a market cap in the snapshot). The
// 7-day growth enters as a bounded, stated tilt, because the fitted
// growth coefficient on this snapshot is -4.1 (raw 7-day % growth does not
// positively predict traded market caps here: corr -0.11), and a fitted
// growth term would cut a +120% grower's launch value by 99% — an
// artefact, not a signal. The tilt, the logit and the farm economics are
// stated rules, shown per protocol in the dashboard's "How this number is
// made" panel, with the validation numbers next to them.
//
// Node 22, standard library only. Deterministic: no clock, no randomness,
// no network. Output directory is created, never deleted.

import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DAY_MS = 86400000;
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const round2 = (v: number): number => Math.round(v * 100) / 100;
// Round to dp decimals with ONE multiply-round-divide. Chaining two
// roundings (round2(v * 1000) / 1000) lands one ulp low and prints as a
// 16-digit float; a single rounding prints cleanly.
const rdp = (v: number, dp: number): number => {
  const f = 10 ** dp;
  return Math.round(v * f) / f;
};

// ---------------------------------------------------------------- snapshot

interface Protocol {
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

interface Snapshot {
  as_of: string;
  source?: string;
  floor_usd?: number;
  protocols: Protocol[];
  watchlist: string[];
}

function loadSnapshot(path: string): Snapshot {
  const raw = readFileSync(path, 'utf8');
  const snap = JSON.parse(raw) as Snapshot;
  if (!Array.isArray(snap.protocols) || !Array.isArray(snap.watchlist) || typeof snap.as_of !== 'string') {
    throw new Error(`snapshot at ${path} is not a Token Radar snapshot`);
  }
  return snap;
}

// Age in years since DefiLlama began tracking the protocol; null when the
// snapshot carries no listed_at. Missing ages are filled with the median
// age of the dated comparables, and the fill is shown, never hidden.
function ageYears(p: Protocol, asOfMs: number): number | null {
  if (!p.listed_at) return null;
  const t = Date.parse(`${p.listed_at}T00:00:00Z`);
  if (!Number.isFinite(t)) return null;
  return Math.max(0, (asOfMs - t) / DAY_MS / 365.25);
}

// 7-day TVL change as a fraction, clamped to [-60%, +120%] so one wild
// week cannot dominate the tilt. Null (unreported) counts as 0.
function growthFrac(p: Protocol): number {
  return clamp(p.change_7d ?? 0, -60, 120) / 100;
}

// ---------------------------------------------------------------- OLS fit

// Small dense linear solve (Gaussian elimination with partial pivoting).
function solveLinear(a: number[][], b: number[]): number[] {
  const n = a.length;
  const m = a.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(m[r][c]) > Math.abs(m[piv][c])) piv = r;
    [m[c], m[piv]] = [m[piv], m[c]];
    const d = m[c][c];
    if (Math.abs(d) < 1e-12) throw new Error('singular system in OLS fit');
    for (let j = c; j <= n; j++) m[c][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = m[r][c];
      for (let j = c; j <= n; j++) m[r][j] -= f * m[c][j];
    }
  }
  return m.map((row) => row[n]);
}

function invertMatrix(a: number[][]): number[][] {
  const n = a.length;
  const aug = a.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(aug[r][c]) > Math.abs(aug[piv][c])) piv = r;
    [aug[c], aug[piv]] = [aug[piv], aug[c]];
    const d = aug[c][c];
    for (let j = c; j < 2 * n; j++) aug[c][j] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = aug[r][c];
      for (let j = c; j < 2 * n; j++) aug[r][j] -= f * aug[c][j];
    }
  }
  return aug.map((row) => row.slice(n));
}

const dot = (a: number[], b: number[]): number => a.reduce((s, v, i) => s + v * b[i], 0);

// OLS on standardised columns (intercept kept), dropping columns with no
// variance. Returns raw-space coefficients plus the hat diagonals, so the
// leave-one-out prediction is exact: pred_loo = y_i - e_i / (1 - h_ii).
interface OlsFit {
  coef: number[];
  predict: (row: number[]) => number;
  hatDiag: (row: number[]) => number;
}

function fitOls(xRaw: number[][], y: number[]): OlsFit {
  const p = xRaw[0].length;
  const means = Array(p).fill(0);
  const sds = Array(p).fill(1);
  const keep = [0];
  for (let j = 1; j < p; j++) {
    const mean = xRaw.reduce((s, r) => s + r[j], 0) / xRaw.length;
    const variance = xRaw.reduce((s, r) => s + (r[j] - mean) ** 2, 0) / xRaw.length;
    if (Math.sqrt(variance) < 1e-9) continue;
    means[j] = mean;
    sds[j] = Math.sqrt(variance);
    keep.push(j);
  }
  const x = xRaw.map((r) => keep.map((j) => (r[j] - means[j]) / sds[j]));
  const q = keep.length;
  const xtx = Array.from({ length: q }, (_, i) =>
    Array.from({ length: q }, (_, j) => x.reduce((s, r) => s + r[i] * r[j], 0)),
  );
  const xty = Array.from({ length: q }, (_, i) => x.reduce((s, r, k) => s + r[i] * y[k], 0));
  const bz = solveLinear(xtx, xty);
  const inv = invertMatrix(xtx);
  const coef = Array(p).fill(0);
  for (let k = 0; k < q; k++) coef[keep[k]] = bz[k] / sds[keep[k]];
  coef[0] = bz[0] - bz.slice(1).reduce((s, v, k) => s + (v * means[keep[k + 1]]) / sds[keep[k + 1]], 0);
  const predict = (row: number[]): number => dot(row, coef);
  const hatDiag = (row: number[]): number => {
    const z = keep.map((j) => (row[j] - means[j]) / sds[j]);
    return dot(z, inv.map((r) => dot(r, z)));
  };
  return { coef, predict, hatDiag };
}

const medFactor = (preds: number[], actuals: number[]): number => {
  const e = preds.map((pr, i) => Math.abs(Math.log(pr / actuals[i]))).sort((a, b) => a - b);
  return Math.exp(e[Math.floor(e.length / 2)]);
};

// ---------------------------------------------------------------- the model

// Fitted at run time from the traded comparables:
//   ln(launch) = b0 + b1*ln(TVL) + b2*age_years + b3*chains
// then a stated growth tilt. On the sealed snapshot the fit is
//   ln(launch) = 7.6653 + 0.4906*ln(TVL) - 0.0855*age + 0.0128*chains
// (n = 128 comparables; LOO x3.55, walk-forward x3.38, median factor).
const GROWTH_TILT = 0.25;
const RESID_LOG_SD = 2.077; // residual log-sd of the fitted part, with tilt
const RANGE_FACTOR = Math.exp(0.674 * RESID_LOG_SD); // P25-P75 factor, x4.05

// Launch odds: a stated scoring rule, not a regression — the snapshot holds
// no launch outcomes to fit. Bigger TVL and more chains raise the odds;
// a long life with no token and a falling week lower them.
function launchOdds(lnTvl: number, age: number, chains: number, growth: number): number {
  const z = -1.9 + 0.1 * (lnTvl - 18) - 0.2 * age + 0.04 * chains + 0.9 * growth;
  return 1 / (1 + Math.exp(-z));
}

// ---------------------------------------------------------------- exclusions

// The house watchlist rule (RULES.txt), minus its $50M floor: a protocol
// is not a launch target when its category is a bridged, staked or
// exchange product, when its name starts with an exchange's name, when it
// carries a version marker, or when its name says wrapped / staked /
// staking. These are products of tokens that already trade, or exchanges
// that already have one — ranking them as launches would be wrong even
// though DefiLlama records no token for them.
const EXCLUDED_CATEGORIES = new Set([
  'Bridge',
  'Canonical Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
  'CEX',
]);
const EXCHANGE_NAME = /^(binance|coinbase|bybit|kraken|bitget|okx|bitfinex|gemini)\b/i;
const VERSION_TAIL = /\s(v\d+|\d+\.\d+(\.\d+)?|v\d+\.\d+)$/i;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

function exclusionReason(p: Protocol): string | null {
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return `category ${p.category}`;
  if (EXCHANGE_NAME.test(p.name)) return 'exchange-named';
  if (VERSION_TAIL.test(p.name)) return 'version-marked name';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped/staked name';
  return null;
}

// ---------------------------------------------------------------- farm economics

const HOLD_WEEKS = 12;
const GAS_USD = 15;
const APR = 0.08;
const HOURS = 0.5 + HOLD_WEEKS * 0.5;
const DROP_SHARE = 0.05; // of launch value to the farming cohort (stated)
const FARMER_COEF = 250; // farmers ~= 250 * sqrt(TVL / $1M), clamped below

function workingCapital(tvl: number): number {
  return tvl >= 1e9 ? 500 : tvl >= 2e8 ? 250 : 100;
}

function farmersEst(tvl: number): number {
  return Math.round(clamp(FARMER_COEF * Math.sqrt(tvl / 1e6), FARMER_COEF, 25000));
}

function farmCosts(capital: number): number {
  return GAS_USD + capital * APR * (HOLD_WEEKS / 52);
}

// ---------------------------------------------------------------- farm plans

// One plan per mechanism family, three family steps each, plus three
// steps shared by every family. {N} = protocol name, {C} = main chain,
// {A} = working capital in dollars, {W} = hold weeks, {K} = category.
// Every step names its cost in dollars and its time, and no step invents
// a feature the protocol does not have: the steps use the category's own
// mechanic, the protocol's chains, and the snapshot's numbers. The same
// templates are written into data.js, so the page's detail view renders
// exactly the steps board.json carries.
const PLAN_COMMON: string[] = [
  'Move {A} USDC onto {C} (bridge, or use funds already there); keep $15 aside for gas across the whole plan (~$2 bridge fee, 15 min).',
  'Confirm the position shows in the app the next day and note the rate it quotes (~$0, 10 min).',
  'Close the position after {W} weeks — repay, unstake or withdraw as its rules require — bridge the USDC back, and record the net result (~$4 gas, 20 min).',
];
const FARM_PLANS: Record<string, string[]> = {
  curator: [
    'Open {N} on {C} and read the curator vault list; pick a vault whose strategy and fees you understand (~$0, 20 min).',
    'Deposit {A} USDC into the chosen curator vault in one transaction and save the receipt (~$3 gas, 10 min).',
    'Leave the deposit for {W} weeks; review the vault performance and curator changes once a week (~$0, 10 min/week).',
  ],
  allocator: [
    'Open {N} on {C} and compare its allocation vaults; pick one whose mandate and fee you accept (~$0, 20 min).',
    'Allocate {A} USDC to the chosen vault in a single deposit and keep the transaction hash (~$3 gas, 10 min).',
    'Hold for {W} weeks; check the allocator rebalances and reports weekly (~$0, 10 min/week).',
  ],
  dex: [
    'Open {N} on {C} and check which pools pay the most fees for the capital you will bring (~$0, 20 min).',
    'Swap half the USDC for the pool paired asset and add {A} of liquidity to one pool (~$4 gas, 15 min).',
    'Keep the position for {W} weeks; collect fees and rebalance only if the price moves far (~$3 gas, 15 min/week).',
  ],
  rwa: [
    'Open {N} on {C} and read the offering terms; check the minimum, lock-up and redemption rules (~$0, 25 min).',
    'Buy {A} of the tokenised asset in one order and save the confirmation (~$3 gas, 10 min).',
    'Hold for {W} weeks; check the issuer reports and the redemption window weekly (~$0, 10 min/week).',
  ],
  lending: [
    'Open {N} on {C} and compare borrow rates and collateral factors for the market you will use (~$0, 20 min).',
    'Supply {A} USDC as collateral in one transaction and confirm the supply balance (~$3 gas, 10 min).',
    'Keep the supply for {W} weeks; watch the utilisation rate and your health factor weekly (~$0, 10 min/week).',
  ],
  yield: [
    'Open {N} on {C} and pick the yield vault with the best risk-adjusted return for {A} (~$0, 20 min).',
    'Deposit {A} USDC into the vault in one transaction and keep the receipt (~$3 gas, 10 min).',
    'Hold for {W} weeks; check the vault yield and strategy changes weekly (~$0, 10 min/week).',
  ],
  derivatives: [
    'Open {N} on {C} and read the perp market rules: leverage limits, funding and liquidation (~$0, 25 min).',
    'Deposit {A} USDC as margin and open one small 2x position; set a stop-loss (~$4 gas, 15 min).',
    'Trade lightly for {W} weeks; keep total exposure under {A} and check funding daily (~$3 gas, 10 min/day).',
  ],
  cdp: [
    'Open {N} on {C} and read the vault rules: minimum collateral ratio, stability fee, liquidation (~$0, 25 min).',
    'Open a vault, lock {A} of collateral and mint a modest amount of the stablecoin (~$4 gas, 15 min).',
    'Hold the vault for {W} weeks; top up collateral if the ratio drifts near the minimum (~$3 gas, 10 min/week).',
  ],
  aggregator: [
    'Open {N} on {C} and compare its auto-compounding vaults; pick one that matches your {A} (~$0, 20 min).',
    'Deposit {A} USDC into the vault in one transaction and save the receipt (~$3 gas, 10 min).',
    'Hold for {W} weeks; the vault compounds itself, so just check the balance weekly (~$0, 10 min/week).',
  ],
  basis: [
    'Open {N} on {C} and read how its basis vault earns funding: long spot, short perp (~$0, 25 min).',
    'Deposit {A} USDC into the basis vault in one transaction (~$3 gas, 10 min).',
    'Hold for {W} weeks; funding flips sign sometimes, so check the vault rate weekly (~$0, 10 min/week).',
  ],
  stake: [
    'Open {N} on {C} and read the staking terms: lock-up, unbonding time and rewards (~$0, 20 min).',
    'Swap to the stakeable asset and stake {A} worth in one transaction (~$4 gas, 15 min).',
    'Hold the stake for {W} weeks; claim rewards when the app allows it (~$3 gas, 10 min/week).',
  ],
  chain: [
    'Open {N} and read its docs: the native asset, the main bridge and the flagship apps (~$0, 25 min).',
    'Use {A} across two flagship apps on {C}: one swap and one deposit (~$4 gas, 20 min).',
    'Stay active for {W} weeks: one transaction in a flagship app each week (~$3 gas, 10 min/week).',
  ],
  liquidity: [
    'Open {N} on {C} and pick the managed pool or farm that fits {A} and your risk (~$0, 20 min).',
    'Deposit {A} USDC into the pool or farm in one transaction (~$3 gas, 10 min).',
    'Hold for {W} weeks; harvest rewards when they cover the gas, about weekly (~$3 gas, 10 min/week).',
  ],
  stable: [
    'Open {N} on {C} and read the mint and redeem rules for its stablecoin (~$0, 20 min).',
    'Mint {A} of the stablecoin with your USDC in one transaction (~$3 gas, 10 min).',
    'Hold for {W} weeks; check the peg and the redemption window weekly (~$0, 10 min/week).',
  ],
  app: [
    'Open {N} on {C} and read what its {K} product actually does before you touch it (~$0, 25 min).',
    'Use {A} in {N} main {K} flow in one transaction and save the receipt (~$3 gas, 15 min).',
    'Stay in the position for {W} weeks; check the app updates weekly (~$0, 10 min/week).',
  ],
};

// Category -> plan family. Categories not listed fall back to the generic app plan.
const PLAN_BY_CATEGORY: Record<string, string> = {
  'Risk Curators': 'curator',
  'Onchain Capital Allocator': 'allocator',
  Dexs: 'dex',
  RWA: 'rwa',
  Lending: 'lending',
  Yield: 'yield',
  Derivatives: 'derivatives',
  CDP: 'cdp',
  'Yield Aggregator': 'aggregator',
  'Basis Trading': 'basis',
  'Staking Pool': 'stake',
  Restaking: 'stake',
  'Anchor BTC': 'stake',
  'Decentralized BTC': 'stake',
  Chain: 'chain',
  'Liquidity Manager': 'liquidity',
  Farm: 'liquidity',
  'Leveraged Farming': 'liquidity',
  'Stablecoin Wrapper': 'stable',
  'Dual-Token Stablecoin': 'stable',
};

function planFor(p: Protocol, capital: number): string[] {
  const family = PLAN_BY_CATEGORY[p.category ?? ''] ?? 'app';
  const chain = p.chains.length > 0 ? p.chains[0] : 'Ethereum';
  const fam = FARM_PLANS[family] ?? FARM_PLANS.app;
  // Interleave the family's three steps with the three shared steps:
  // open, move funds, core action, confirm, hold, close.
  const steps = [fam[0], PLAN_COMMON[0], fam[1], PLAN_COMMON[1], fam[2], PLAN_COMMON[2]];
  return steps.map((step) =>
    step
      .replaceAll('{N}', p.name)
      .replaceAll('{C}', chain)
      .replaceAll('{A}', String(capital))
      .replaceAll('{W}', String(HOLD_WEEKS))
      .replaceAll('{K}', p.category ?? 'protocol'),
  );
}

// ---------------------------------------------------------------- board rows

interface BoardRow {
  slug: string;
  name: string;
  category: string;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_years: number | null;
  age_filled: boolean;
  launch_usd: number;
  odds: number;
  implied_usd: number;
  range_lo_usd: number;
  range_hi_usd: number;
  farmers: number;
  capital_usd: number;
  expected_usd: number;
  costs_usd: number;
  net_usd: number;
  net_per_hour_usd: number;
  verdict: 'FARM' | 'MARGINAL' | 'SKIP';
  watchlist: boolean;
  token: 'PRE-TOKEN';
  farm_steps: string[];
  // Feature contributions to ln(launch), for "How this number is made".
  contrib: { intercept: number; tvl: number; age: number; chains: number; growthTilt: number };
}

interface ModelReport {
  coef: number[];
  comparables: number;
  dated: number;
  medianAge: number;
  looMedian: number;
  wfMedian: number;
  wfTrain: number;
  wfTest: number;
  r2: number;
  residLogSd: number;
  rangeFactor: number;
}

function buildBoard(snap: Snapshot): { rows: BoardRow[]; model: ModelReport; excluded: Array<{ slug: string; reason: string }>; tradedTop: Protocol[] } {
  const asOfMs = Date.parse(`${snap.as_of}T00:00:00Z`);
  const watchlist = new Set(snap.watchlist);

  // Comparables: traded protocols with a market cap and TVL above zero.
  const comps = snap.protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);
  const datedAges = comps.map((p) => ageYears(p, asOfMs)).filter((a): a is number => a !== null);
  const medianAge = datedAges.slice().sort((a, b) => a - b)[Math.floor(datedAges.length / 2)];

  const features = (p: Protocol): number[] => {
    const age = ageYears(p, asOfMs);
    return [1, Math.log(p.tvl_usd), age === null ? medianAge : age, p.chains.length];
  };
  const fit = fitOls(
    comps.map(features),
    comps.map((p) => Math.log(p.mcap_usd as number)),
  );
  const y = comps.map((p) => Math.log(p.mcap_usd as number));
  const fitted = comps.map((p) => fit.predict(features(p)));
  const resid = y.map((v, i) => v - fitted[i]);
  // Leave-one-out, with the growth tilt applied — the tilt is part of the
  // model that is actually used, so the validation must include it.
  const tiltOf = (p: Protocol): number => 1 + GROWTH_TILT * growthFrac(p);
  const looLog = comps.map((p, i) => y[i] - resid[i] / (1 - fit.hatDiag(features(p))));
  const looMedian = medFactor(
    looLog.map((lp, i) => Math.exp(lp) * tiltOf(comps[i])),
    comps.map((p) => p.mcap_usd as number),
  );
  // Walk-forward: fit on the 70% earliest-listed, test on the 30% latest.
  const dated = comps.filter((p) => p.listed_at !== null).sort((a, b) => ((a.listed_at as string) < (b.listed_at as string) ? -1 : 1));
  const cut = Math.floor(dated.length * 0.7);
  const train = dated.slice(0, cut);
  const test = dated.slice(cut);
  const wfFit = fitOls(
    train.map(features),
    train.map((p) => Math.log(p.mcap_usd as number)),
  );
  const wfMedian = medFactor(
    test.map((p) => Math.exp(wfFit.predict(features(p))) * tiltOf(p)),
    test.map((p) => p.mcap_usd as number),
  );
  const yMean = y.reduce((s, v) => s + v, 0) / y.length;
  const r2 = 1 - resid.reduce((s, r) => s + r * r, 0) / y.reduce((s, v) => s + (v - yMean) ** 2, 0);

  const model: ModelReport = {
    coef: fit.coef.map((c) => rdp(c, 6)),
    comparables: comps.length,
    dated: dated.length,
    medianAge: rdp(medianAge, 3),
    looMedian: rdp(looMedian, 2),
    wfMedian: rdp(wfMedian, 2),
    wfTrain: train.length,
    wfTest: test.length,
    r2: rdp(r2, 3),
    residLogSd: RESID_LOG_SD,
    rangeFactor: rdp(RANGE_FACTOR, 2),
  };

  // Launch universe: records no token, minus the house-rule exclusions.
  const excluded: Array<{ slug: string; reason: string }> = [];
  const universe = snap.protocols.filter((p) => {
    if (!(p.gecko_id === null && p.symbol === null)) return false;
    const reason = exclusionReason(p);
    if (reason !== null) {
      excluded.push({ slug: p.slug, reason });
      return false;
    }
    return true;
  });

  const rows: BoardRow[] = universe.map((p) => {
    const age = ageYears(p, asOfMs);
    const ageUsed = age === null ? medianAge : age;
    const growth = growthFrac(p);
    const lnTvl = Math.log(p.tvl_usd);
    const lnLaunchFit = fit.predict(features(p));
    const tilt = 1 + GROWTH_TILT * growth;
    const launch = Math.exp(lnLaunchFit) * tilt;
    const odds = launchOdds(lnTvl, ageUsed, p.chains.length, growth);
    const implied = Math.max(1, Math.round(launch * odds));
    const capital = workingCapital(p.tvl_usd);
    const farmers = farmersEst(p.tvl_usd);
    const costs = farmCosts(capital);
    const expected = (implied * DROP_SHARE) / farmers;
    const net = expected - costs;
    const verdict: BoardRow['verdict'] = net >= 25 ? 'FARM' : net >= 0 ? 'MARGINAL' : 'SKIP';
    return {
      slug: p.slug,
      name: p.name,
      category: p.category ?? 'Uncategorised',
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      change_7d: p.change_7d,
      age_years: age === null ? null : rdp(age, 2),
      age_filled: age === null,
      launch_usd: Math.max(1, Math.round(launch)),
      odds: rdp(odds, 3),
      implied_usd: implied,
      range_lo_usd: Math.max(1, Math.round(implied / RANGE_FACTOR)),
      range_hi_usd: Math.round(implied * RANGE_FACTOR),
      farmers,
      capital_usd: capital,
      expected_usd: rdp(expected, 2),
      costs_usd: rdp(costs, 2),
      net_usd: rdp(net, 2),
      net_per_hour_usd: rdp(net / HOURS, 2),
      verdict,
      watchlist: watchlist.has(p.slug),
      token: 'PRE-TOKEN',
      farm_steps: planFor(p, capital),
      contrib: {
        intercept: rdp(fit.coef[0], 3),
        tvl: rdp(fit.coef[1] * lnTvl, 3),
        age: rdp(fit.coef[2] * ageUsed, 3),
        chains: rdp(fit.coef[3] * p.chains.length, 3),
        growthTilt: rdp(Math.log(tilt), 3),
      },
    };
  });
  // Rank by implied value, highest first; ties broken by TVL, then slug,
  // so the order is fully deterministic.
  rows.sort((a, b) => b.implied_usd - a.implied_usd || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1));

  // Traded reference: the largest market caps, for the dashboard's
  // separate panel. They are not launch targets and carry no verdict.
  const tradedTop = snap.protocols
    .filter((p) => p.mcap_usd !== null)
    .sort((a, b) => (b.mcap_usd as number) - (a.mcap_usd as number))
    .slice(0, 12);

  return { rows, model, excluded, tradedTop };
}

// ---------------------------------------------------------------- outputs

const fmtUsd = (v: number): string => {
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(0)}K`;
  return `$${v.toFixed(0)}`;
};

// Compact row for data.js: [slug, name, catIdx, chains3, chainCount,
// tvlM, g7, age, launchK, odds, impK, loK, hiK, verdict, watchlist,
// farmers, capital]. Numbers are rounded clean (integers or one decimal)
// so the JSON stays short. Net, expected, costs and the model
// contributions are NOT stored: the page recomputes them from these
// fields and DATA.model, so the two can never drift apart.
const r1 = (v: number): number => Math.round(v * 10) / 10;
const r2 = (v: number): number => Math.round(v * 100) / 100;
const r3 = (v: number): number => Math.round(v * 1000) / 1000;
function compactRow(r: BoardRow, catIdx: Map<string, number>): unknown[] {
  return [
    r.slug,
    r.name,
    catIdx.get(r.category) ?? -1,
    r.chains.slice(0, 3).join(','),
    r.chains.length,
    r1(r.tvl_usd / 1e6),
    r.change_7d === null ? null : r1(r.change_7d),
    r.age_years === null ? null : r2(r.age_years),
    Math.round(r.launch_usd / 1000),
    r3(r.odds),
    Math.round(r.implied_usd / 1000),
    Math.round(r.range_lo_usd / 1000),
    Math.round(r.range_hi_usd / 1000),
    r.verdict === 'FARM' ? 'F' : r.verdict === 'MARGINAL' ? 'M' : 'S',
    r.watchlist ? 1 : 0,
    r.farmers,
    r.capital_usd,
  ];
}

function run(inputPath: string, outDir: string): void {
  const snap = loadSnapshot(inputPath);
  const { rows, model, excluded, tradedTop } = buildBoard(snap);

  const outDash = join(outDir, 'dashboard');
  const outShots = join(outDir, 'screenshots');
  mkdirSync(outDash, { recursive: true });
  mkdirSync(outShots, { recursive: true });

  // board.json: the ranked board the scorer reads.
  const board = {
    as_of: snap.as_of,
    model: {
      formula: 'launch = exp(b0 + b1*ln(TVL) + b2*age_years + b3*chains) * (1 + 0.25*clamp(growth_pct,-60,120)/100)',
      coef: model.coef,
      comparables: model.comparables,
      loo_median_factor: model.looMedian,
      walk_forward_median_factor: model.wfMedian,
      walk_forward_train: model.wfTrain,
      walk_forward_test: model.wfTest,
      r2: model.r2,
      range_factor_p25_p75: model.rangeFactor,
    },
    counts: {
      rows: rows.length,
      watchlist: rows.filter((r) => r.watchlist).length,
      farm: rows.filter((r) => r.verdict === 'FARM').length,
      marginal: rows.filter((r) => r.verdict === 'MARGINAL').length,
      skip: rows.filter((r) => r.verdict === 'SKIP').length,
      excluded_from_launch_ranking: excluded.length,
    },
    total_implied_usd: rows.reduce((s, r) => s + r.implied_usd, 0),
    rows: rows.map((r, i) => ({
      slug: r.slug,
      name: r.name,
      rank: i + 1,
      implied_value_usd: r.implied_usd,
      farm_steps: r.farm_steps,
    })),
  };
  writeFileSync(join(outDir, 'board.json'), `${JSON.stringify(board, null, 1)}\n`, 'utf8');

  // dashboard/data.js: the page's data, compact. The farm-plan templates
  // ride along so the detail view renders exactly board.json's steps.
  const cats = [...new Set(rows.map((r) => r.category))].sort();
  const catIdx = new Map(cats.map((c, i) => [c, i]));
  const data = {
    asOf: snap.as_of,
    model: {
      coef: model.coef,
      comparables: model.comparables,
      dated: model.dated,
      medianAge: model.medianAge,
      loo: model.looMedian,
      wf: model.wfMedian,
      wfTrain: model.wfTrain,
      wfTest: model.wfTest,
      r2: model.r2,
      rangeFactor: model.rangeFactor,
      intercept: rows[0].contrib.intercept,
    },
    counts: board.counts,
    totalImplied: board.total_implied_usd,
    excluded: excluded.length,
    cats,
    rows: rows.map((r) => compactRow(r, catIdx)),
    traded: tradedTop.map((p) => [
      p.slug,
      p.name,
      p.category ?? 'Uncategorised',
      Math.round((p.mcap_usd as number) / 1e6),
      rdp(p.tvl_usd / 1e6, 1),
    ]),
    plans: { common: PLAN_COMMON, fam: FARM_PLANS },
    planByCat: PLAN_BY_CATEGORY,
  };
  writeFileSync(join(outDash, 'data.js'), `var DATA=${JSON.stringify(data)};\n`, 'utf8');

  // Copy the page itself and the screenshots into /output.
  for (const f of ['index.html', 'app.css', 'app.js']) {
    copyFileSync(join(SCRIPT_DIR, 'dashboard', f), join(outDash, f));
  }
  cpSync(join(SCRIPT_DIR, 'screenshots'), outShots, { recursive: true });

  // The dossier the scorer compares byte for byte.
  writeFileSync(join(outDir, 'dossier.json'), buildDossier(outDir, { text_max_bytes: 65536 }));

  // A short, deterministic run summary on stdout (not part of the entry).
  const top = rows[0];
  console.log(
    `token-radar-v11: ${rows.length} rows, watchlist ${board.counts.watchlist}/40, ` +
      `FARM ${board.counts.farm} / MARGINAL ${board.counts.marginal} / SKIP ${board.counts.skip}, ` +
      `top ${top.slug} implied ${fmtUsd(top.implied_usd)}, total implied ${fmtUsd(board.total_implied_usd)}, ` +
      `LOO x${model.looMedian} WF x${model.wfMedian} (n=${model.comparables})`,
  );
}

function main(): void {
  const args = process.argv.slice(2);
  let input = '/input/snapshot.json';
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--input' && i + 1 < args.length) input = args[++i];
  }
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  run(input, outDir);
}

main();
