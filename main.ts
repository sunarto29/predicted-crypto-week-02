// Sundara Steady Crypto — predicted-crypto-week-02 entry, rewritten as a
// single self-contained TypeScript program (Node 22+, standard library
// only, erasable type syntax so Node can run the .ts file directly).
//
// Two jobs live in this file:
//
//   1. Sandbox receipt mode (the default, and the only mode the make.fun
//      grading sandbox ever runs): the sandbox has no network and no
//      secrets, so the program validates the committed bind receipt and
//      copies PREDICTED.json from the repository root to the output
//      directory byte for byte. Nothing else it could write is scored.
//
//   2. Live paper-trading mode (RUN_BOT=1 with CT_API_KEY set): one
//      rebalance cycle of the actual race bot against api.predicted.gg,
//      using public Hyperliquid candles/funding for signals. Paper
//      money only; the key is read from the environment and is never
//      committed, printed, or written to disk.
//
// Why the book looks the way it does
// ----------------------------------
// The race is scored by annualised MPPM with gamma = 10 over UTC daily
// splits. At that gamma, variance is charged far more heavily than
// return is paid, and a single ugly day can erase a week of steady
// gains. So this bot is deliberately boring:
//
//   * Universe: every USD perpetual predicted.gg lists on Hyperliquid
//     (BTC, ETH, SOL, HYPE, XRP, NEAR, ZEC, DOGE, AAVE). Crypto only.
//     The one spot order on the account is the resting $1 bind receipt,
//     which never fills and carries no exposure.
//   * Signal: three trend views blended — EMA(12h) vs EMA(48h)
//     separation, 24h log return, 72h log return — each divided by
//     realised daily volatility so a quiet coin and a wild coin are
//     judged on the same scale. A Kaufman efficiency ratio shrinks the
//     score when price action is choppy rather than directional, and a
//     deadband keeps weak readings flat instead of paying fees to hold
//     noise. Long and short are both allowed; in a falling tape the
//     steady book is mostly short, which is fine.
//   * Funding guard: a position that would pay extreme hourly funding
//     is halved. Receiving funding never justifies sizing up — funding
//     is a cost control here, not a return source.
//   * Sizing: inverse-volatility weights under a 42% gross cap, scaled
//     by mean signal conviction, 8.5% maximum in any one symbol, and a
//     combined cap on the BTC+ETH "majors" bucket so the two most
//     correlated names cannot dominate the book together.
//   * Drawdown brake: if equity falls 3% below the $100k start, gross
//     is halved; at 6% below, quartered. MPPM at gamma 10 punishes
//     digging out of a hole, so the bot stops digging first.
//   * Execution: each cycle moves only a fraction of the distance to
//     target (a simple TWAP-style tranche), and every symbol's move is
//     split into slices of roughly $250. Slicing keeps any single
//     fill from dominating the tape, spreads entry prices over the
//     cycle, and means the >=10 fills / >=80% tagged gates are met by
//     ordinary execution rather than by churn: positions only ever
//     move toward target, never away from it.
//   * Flatten: from 2027-01-04T20:30Z (deadline 21:54Z) every target
//     goes to zero and the move fraction becomes 1, so the deadline
//     reading sees locked-in equity instead of open variance.
//
// Every race order is tagged client_order_id "mf1.<commit8>.<n>" where
// commit8 is the first eight hex characters of the submitted commit,
// tying the fill tape back to this exact code. A failed order is
// retried once with the same client_order_id, which the venue treats
// idempotently, so a retry can never double a position.
//
// Usage:
//   node main.ts                                  receipt copy (sandbox)
//   RUN_BOT=1 CT_API_KEY=... RACE_COMMIT8=........ node main.ts
//   RUN_BOT=1 DRY_RUN=1 CT_API_KEY=... node main.ts   plan only
//   RUN_BOT=1 LOOP_MIN=240 ... node main.ts           repeat cycles
//   node main.ts --self-test                      offline math checks

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------

interface BotConfig {
  apiBase: string;
  coins: string[];
  grossCap: number;
  symbolCap: number;
  majorsCap: number;
  majors: string[];
  band: number;
  deadband: number;
  moveFraction: number;
  sliceUsd: number;
  minSliceUsd: number;
  maxSlicesPerSymbol: number;
  flattenFromMs: number;
  startEquity: number;
  dryRun: boolean;
  loopMinutes: number;
}

function readConfig(): BotConfig {
  const num = (name: string, fallback: number): number => {
    const raw = Number(process.env[name]);
    return Number.isFinite(raw) && raw > 0 ? raw : fallback;
  };
  return {
    apiBase: (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
    coins: ['BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'NEAR', 'ZEC', 'DOGE', 'AAVE'],
    grossCap: num('GROSS_CAP', 0.42),
    symbolCap: num('SYMBOL_CAP', 0.085),
    majorsCap: num('MAJORS_CAP', 0.16),
    majors: ['BTC', 'ETH'],
    band: num('REBALANCE_BAND', 0.004),
    deadband: num('SIGNAL_DEADBAND', 0.05),
    moveFraction: Math.min(1, num('MOVE_FRACTION', 0.5)),
    sliceUsd: num('SLICE_USD', 250),
    minSliceUsd: num('MIN_SLICE_USD', 120),
    maxSlicesPerSymbol: Math.floor(num('MAX_SLICES', 14)),
    flattenFromMs: Date.parse('2027-01-04T20:30:00Z'),
    startEquity: num('START_EQUITY', 100_000),
    dryRun: process.env.DRY_RUN === '1',
    loopMinutes: num('LOOP_MIN', 0),
  };
}

// ---------------------------------------------------------------------
// Small numeric helpers (also exercised by --self-test)
// ---------------------------------------------------------------------

const clamp = (x: number, lo: number, hi: number): number =>
  Math.min(hi, Math.max(lo, x));

function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function stdev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}

/** Exponential moving average of the last `period` values, seeded plainly. */
function ema(values: number[], period: number): number {
  const slice = values.slice(-Math.max(period * 3, period));
  if (slice.length === 0) return 0;
  const k = 2 / (period + 1);
  let acc = slice[0];
  for (let i = 1; i < slice.length; i += 1) acc += k * (slice[i] - acc);
  return acc;
}

/**
 * Kaufman efficiency ratio over the trailing window: net displacement
 * divided by total path length. Near 1 the market travelled in a
 * straight line (trust the trend); near 0 it wandered (shrink it).
 */
function efficiencyRatio(closes: number[], window: number): number {
  const tail = closes.slice(-(window + 1));
  if (tail.length < 3) return 0;
  let path = 0;
  for (let i = 1; i < tail.length; i += 1) path += Math.abs(tail[i] - tail[i - 1]);
  if (path === 0) return 0;
  return clamp(Math.abs(tail[tail.length - 1] - tail[0]) / path, 0, 1);
}

/** Split a signed dollar delta into near-equal slices of ~sliceUsd. */
function sliceDelta(delta: number, cfg: BotConfig): number[] {
  const total = Math.abs(delta);
  if (total < cfg.minSliceUsd) return [];
  const wanted = Math.round(total / cfg.sliceUsd);
  const count = clamp(wanted, 1, cfg.maxSlicesPerSymbol);
  const each = total / count;
  if (each < cfg.minSliceUsd && count > 1) return [delta];
  const sign = Math.sign(delta);
  const slices: number[] = [];
  let placed = 0;
  for (let i = 0; i < count; i += 1) {
    const isLast = i === count - 1;
    const amount = isLast ? total - placed : Math.round(each * 100) / 100;
    placed += amount;
    slices.push(sign * Math.round(amount * 100) / 100);
  }
  return slices.filter((s) => Math.abs(s) >= 10);
}

function orderTag(commit8: string, seq: number): string {
  return `mf1.${commit8}.${seq}`;
}

// ---------------------------------------------------------------------
// Signal construction
// ---------------------------------------------------------------------

interface CoinSignal {
  coin: string;
  price: number;
  dailyVol: number;
  mom24: number;
  mom72: number;
  emaGap: number;
  efficiency: number;
  funding: number;
  score: number;
}

function scoreFromCloses(
  coin: string,
  closes: number[],
  funding: number,
  cfg: BotConfig,
): CoinSignal {
  if (closes.length < 97) {
    throw new Error(`${coin}: only ${closes.length} hourly closes, need 97`);
  }
  const last = closes[closes.length - 1];
  const hourly: number[] = [];
  for (let i = 1; i < closes.length; i += 1) {
    hourly.push(Math.log(closes[i] / closes[i - 1]));
  }
  const dailyVol = Math.max(0.006, stdev(hourly.slice(-72)) * Math.sqrt(24));
  const mom24 = Math.log(last / closes[closes.length - 25]);
  const mom72 = Math.log(last / closes[closes.length - 73]);
  const emaGap = Math.log(ema(closes, 12) / ema(closes, 48));
  const efficiency = efficiencyRatio(closes, 48);

  // Each view is expressed in units of daily volatility, then blended.
  // The 72h view is divided by sqrt(3) because three days of drift
  // should be compared with three days of noise, not one.
  let score =
    0.4 * (mom24 / dailyVol) +
    0.35 * (mom72 / (dailyVol * Math.sqrt(3))) +
    0.25 * (emaGap / dailyVol);
  score = clamp(score, -1.6, 1.6);
  // Choppy tape: shrink toward two-thirds of the signal, scaled by
  // efficiency. (A 48h efficiency ratio rarely exceeds ~0.3 in crypto,
  // so a harsher shrink would flatten the book almost permanently.)
  score *= 0.65 + 0.35 * Math.min(1, efficiency * 2);
  // Deadband: weak readings stay flat rather than paying fees on noise.
  score = Math.sign(score) * Math.max(0, Math.abs(score) - cfg.deadband);
  // Funding guard: paying extreme funding halves the position.
  const paysFunding =
    (score > 0 && funding > 0.0002) || (score < 0 && funding < -0.0002);
  if (paysFunding) score *= 0.5;

  return { coin, price: last, dailyVol, mom24, mom72, emaGap, efficiency, funding, score };
}

// ---------------------------------------------------------------------
// Portfolio construction
// ---------------------------------------------------------------------

/** Gross cap after conviction scaling and the drawdown brake. */
function effectiveGrossCap(signals: CoinSignal[], equity: number, cfg: BotConfig): number {
  const active = signals.filter((s) => s.score !== 0);
  if (active.length === 0) return 0;
  const conviction = clamp(mean(active.map((s) => Math.abs(s.score))) / 0.3, 0.4, 1);
  let cap = cfg.grossCap * conviction;
  const drawdown = 1 - equity / cfg.startEquity;
  if (drawdown >= 0.06) cap *= 0.25;
  else if (drawdown >= 0.03) cap *= 0.5;
  return cap;
}

/**
 * Inverse-volatility weights with per-symbol and majors-bucket caps.
 * Water-filling: hand out the gross budget in proportion to
 * |score| / dailyVol, freeze any name that hits its cap, and repeat
 * with the remainder until the budget is spent or everyone is capped.
 */
function targetWeights(
  signals: CoinSignal[],
  equity: number,
  flatten: boolean,
  cfg: BotConfig,
): Map<string, number> {
  const weights = new Map<string, number>(signals.map((s) => [s.coin, 0]));
  if (flatten) return weights;
  let remaining = effectiveGrossCap(signals, equity, cfg);
  const raw = new Map(signals.map((s) => [s.coin, s.score / s.dailyVol]));

  const roomFor = (coin: string): number => {
    const symbolRoom = cfg.symbolCap - Math.abs(weights.get(coin) ?? 0);
    if (!cfg.majors.includes(coin)) return Math.max(0, symbolRoom);
    const majorsUsed = cfg.majors.reduce(
      (sum, m) => sum + Math.abs(weights.get(m) ?? 0),
      0,
    );
    return Math.max(0, Math.min(symbolRoom, cfg.majorsCap - majorsUsed));
  };

  for (let round = 0; round < 12 && remaining > 1e-9; round += 1) {
    const open = [...raw.entries()].filter(
      ([coin, r]) => r !== 0 && roomFor(coin) > 1e-12,
    );
    const totalRaw = open.reduce((sum, [, r]) => sum + Math.abs(r), 0);
    if (open.length === 0 || totalRaw === 0) break;
    let spent = 0;
    for (const [coin, r] of open) {
      const give = Math.min((remaining * Math.abs(r)) / totalRaw, roomFor(coin));
      weights.set(coin, (weights.get(coin) ?? 0) + Math.sign(r) * give);
      spent += give;
    }
    remaining -= spent;
    if (spent < 1e-12) break;
  }
  return weights;
}

// ---------------------------------------------------------------------
// Network: predicted.gg (authenticated) and Hyperliquid (public data)
// ---------------------------------------------------------------------

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

function apiKey(): string {
  const key = (process.env.CT_API_KEY || '').trim();
  if (!key) throw new Error('CT_API_KEY is required in live mode (never commit it)');
  return key;
}

async function predicted(cfg: BotConfig, path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`${cfg.apiBase}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey()}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`predicted ${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return JSON.parse(text);
}

async function hyperliquid(body: unknown): Promise<any> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const res = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) return res.json();
    if (res.status !== 429 || attempt === 4) {
      throw new Error(`hyperliquid HTTP ${res.status}`);
    }
    await sleep(4000 * (attempt + 1));
  }
  throw new Error('hyperliquid unreachable');
}

async function fetchSignal(
  cfg: BotConfig,
  coin: string,
  funding: number,
): Promise<CoinSignal> {
  const now = Date.now();
  const candles = await hyperliquid({
    type: 'candleSnapshot',
    req: { coin, interval: '1h', startTime: now - 130 * 3600_000, endTime: now },
  });
  const closes = (candles as any[])
    .map((c) => Number(c.c))
    .filter((v) => Number.isFinite(v) && v > 0);
  return scoreFromCloses(coin, closes, funding, cfg);
}

// ---------------------------------------------------------------------
// One rebalance cycle
// ---------------------------------------------------------------------

interface CycleSummary {
  equity: number;
  flatten: boolean;
  planned: number;
  sent: number;
  filled: number;
  refused: number;
  grossBefore: number;
  grossTarget: number;
}

async function runCycle(cfg: BotConfig, seq: { n: number }): Promise<CycleSummary> {
  const commit8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
  if (!cfg.dryRun && !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  const flatten = Date.now() >= cfg.flattenFromMs;
  const [account, positionList, metaCtx] = await Promise.all([
    predicted(cfg, '/v1/account'),
    predicted(cfg, '/v1/positions'),
    hyperliquid({ type: 'metaAndAssetCtxs' }),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('account equity unavailable');

  const funding: Record<string, number> = {};
  const universe = metaCtx[0].universe as any[];
  universe.forEach((asset, i) => {
    funding[String(asset.name)] = Number(metaCtx[1][i].funding) || 0;
  });

  const signals: CoinSignal[] = [];
  for (const coin of cfg.coins) {
    try {
      signals.push(await fetchSignal(cfg, coin, funding[coin] ?? 0));
    } catch (err) {
      console.error(`${coin} signal failed, skipped this cycle: ${(err as Error).message}`);
    }
    await sleep(350);
  }
  if (signals.length === 0) throw new Error('no usable signals this cycle');

  const weights = targetWeights(signals, equity, flatten, cfg);
  const held = new Map<string, number>();
  for (const p of positionList.items || []) {
    held.set(String(p.symbol), Number(p.market_value ?? 0));
  }
  const grossBefore = [...held.values()].reduce((a, b) => a + Math.abs(b), 0) / equity;
  const grossTarget = [...weights.values()].reduce((a, b) => a + Math.abs(b), 0);
  if (grossTarget > 0.55) {
    throw new Error(`projected gross ${(grossTarget * 100).toFixed(1)}% exceeds safety ceiling`);
  }

  console.log(
    `equity $${equity.toFixed(2)} gross ${(grossBefore * 100).toFixed(1)}% -> ` +
      `target ${(grossTarget * 100).toFixed(1)}% move ${(cfg.moveFraction * 100).toFixed(0)}%` +
      `${flatten ? ' FLATTEN' : ''}${cfg.dryRun ? ' DRY RUN' : ''}`,
  );

  const summary: CycleSummary = {
    equity, flatten, planned: 0, sent: 0, filled: 0, refused: 0, grossBefore, grossTarget,
  };
  const move = flatten ? 1 : cfg.moveFraction;

  for (const s of signals) {
    const symbol = `${s.coin}-PERP.HYPERLIQUID`;
    const target = (weights.get(s.coin) ?? 0) * equity;
    const current = held.get(symbol) ?? 0;
    const delta = (target - current) * move;
    console.log(
      `${s.coin.padEnd(5)} px ${s.price} mom24 ${(s.mom24 * 100).toFixed(2)}% ` +
        `mom72 ${(s.mom72 * 100).toFixed(2)}% volD ${(s.dailyVol * 100).toFixed(2)}% ` +
        `eff ${s.efficiency.toFixed(2)} score ${s.score.toFixed(3)} ` +
        `target $${target.toFixed(0)} held $${current.toFixed(0)} move $${delta.toFixed(0)}`,
    );
    if (Math.abs(target - current) < cfg.band * equity) continue;

    for (const slice of sliceDelta(delta, cfg)) {
      seq.n += 1;
      const order = {
        client_order_id: orderTag(commit8 || 'dryrun00', seq.n),
        symbol,
        asset_class: 'crypto',
        side: slice > 0 ? 'buy' : 'sell',
        type: 'market',
        notional: Math.abs(slice).toFixed(2),
        time_in_force: 'gtc',
      };
      summary.planned += 1;
      if (cfg.dryRun) {
        console.log(`  would ${order.side} $${order.notional} ${symbol} id=${order.client_order_id}`);
        continue;
      }
      // One retry with the identical client_order_id: the venue is
      // idempotent on that id, so this cannot double the position.
      let lastError: Error | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const accepted = await predicted(cfg, '/v1/orders', {
            method: 'POST',
            body: JSON.stringify(order),
          });
          const o = accepted.order || {};
          console.log(
            `  ${order.side} $${order.notional} ${symbol} id=${order.client_order_id} ` +
              `status=${o.status} filled_qty=${o.filled_qty} fees=${o.fees}`,
          );
          summary.sent += 1;
          if (o.status === 'filled' || Number(o.filled_qty) > 0) summary.filled += 1;
          lastError = null;
          break;
        } catch (err) {
          lastError = err as Error;
          await sleep(1500);
        }
      }
      if (lastError) {
        summary.refused += 1;
        console.error(`  ${symbol} slice refused: ${lastError.message}`);
      }
      await sleep(250);
    }
  }
  console.log(
    `cycle done: planned ${summary.planned} sent ${summary.sent} ` +
      `filled-now ${summary.filled} refused ${summary.refused}`,
  );
  return summary;
}

// ---------------------------------------------------------------------
// Sandbox receipt mode
// ---------------------------------------------------------------------

function copyReceipt(): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const botDir = process.env.MAKEFUN_BOT_DIR ?? (existsSync(join(here, 'PREDICTED.json')) ? here : '/bot');
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const source = join(botDir, 'PREDICTED.json');
  const receipt = JSON.parse(readFileSync(source, 'utf8'));
  if (!receipt.handle || !receipt.order || !receipt.receipt) {
    throw new Error('PREDICTED.json is missing handle/order/receipt');
  }
  mkdirSync(outputDir, { recursive: true });
  copyFileSync(source, join(outputDir, 'PREDICTED.json'));
  console.log(`PREDICTED.json copied to ${outputDir} for @${receipt.handle}`);
}

// ---------------------------------------------------------------------
// Offline self-test: synthetic series, no network, no key
// ---------------------------------------------------------------------

function selfTest(): void {
  const cfg = readConfig();
  const rising = Array.from({ length: 130 }, (_, i) => 100 * Math.exp(0.0015 * i));
  const falling = Array.from({ length: 130 }, (_, i) => 100 * Math.exp(-0.0015 * i));
  const choppy = Array.from({ length: 130 }, (_, i) => 100 + (i % 2 === 0 ? 1 : -1));
  const up = scoreFromCloses('TEST', rising, 0, cfg);
  const down = scoreFromCloses('TEST', falling, 0, cfg);
  const flat = scoreFromCloses('TEST', choppy, 0, cfg);
  if (!(up.score > 0.2)) throw new Error(`rising series should score positive, got ${up.score}`);
  if (!(down.score < -0.2)) throw new Error(`falling series should score negative, got ${down.score}`);
  if (Math.abs(flat.score) > 0.05) throw new Error(`choppy series should stay flat, got ${flat.score}`);
  if (efficiencyRatio(rising, 48) < 0.99) throw new Error('straight line efficiency should be ~1');

  const slices = sliceDelta(-2450, cfg);
  const sliceTotal = slices.reduce((a, b) => a + b, 0);
  if (Math.abs(sliceTotal + 2450) > 0.01) throw new Error(`slices sum to ${sliceTotal}, want -2450`);
  if (slices.length < 6) throw new Error(`expected tranched slices, got ${slices.length}`);
  if (sliceDelta(50, cfg).length !== 0) throw new Error('dust delta should not trade');
  if (!/^mf1\.[0-9a-f]{8}\.\d+$/.test(orderTag('0123abcd', 42))) {
    throw new Error('order tag format broken');
  }

  const signals = [up, down].map((s, i) => ({ ...s, coin: cfg.coins[i] }));
  const weights = targetWeights(signals, 100_000, false, cfg);
  const gross = [...weights.values()].reduce((a, b) => a + Math.abs(b), 0);
  if (gross > cfg.grossCap + 1e-9) throw new Error(`gross ${gross} exceeds cap`);
  for (const w of weights.values()) {
    if (Math.abs(w) > cfg.symbolCap + 1e-9) throw new Error(`symbol weight ${w} exceeds cap`);
  }
  const flattened = targetWeights(signals, 100_000, true, cfg);
  if ([...flattened.values()].some((w) => w !== 0)) throw new Error('flatten must zero targets');
  const braked = effectiveGrossCap(signals, 93_000, cfg);
  const unbraked = effectiveGrossCap(signals, 100_000, cfg);
  if (!(braked < unbraked)) throw new Error('drawdown brake did not engage');
  console.log(
    `self-test ok: up ${up.score.toFixed(3)} down ${down.score.toFixed(3)} ` +
      `flat ${flat.score.toFixed(3)} slices ${slices.length} gross ${(gross * 100).toFixed(1)}%`,
  );
}

// ---------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------

async function main(): Promise<void> {
  if (process.argv.includes('--self-test')) {
    selfTest();
    return;
  }
  if (process.env.RUN_BOT !== '1') {
    copyReceipt();
    return;
  }
  const cfg = readConfig();
  const seq = { n: Math.floor(Date.now() / 1000) };
  for (;;) {
    try {
      await runCycle(cfg, seq);
    } catch (err) {
      console.error(`cycle error: ${(err as Error).message}`);
      if (!cfg.loopMinutes) process.exitCode = 1;
    }
    if (!cfg.loopMinutes) break;
    await sleep(cfg.loopMinutes * 60_000);
  }
}

main().catch((err) => {
  console.error((err as Error).message);
  process.exit(1);
});
