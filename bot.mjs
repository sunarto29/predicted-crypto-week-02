// Sundara Steady Crypto — live paper crypto bot for predicted-crypto-week-02.
//
// Race scoring is annualised MPPM (gamma = 10) over UTC daily splits, so
// variance is charged far harder than return is paid. The book therefore
// runs diversified, inverse-volatility weighted, and well under full size:
//
//   * Universe: the liquid USD perpetuals predicted.gg lists on
//     Hyperliquid (BTC, ETH, SOL, HYPE, XRP, NEAR, ZEC, DOGE, AAVE).
//     Crypto only; the single spot order on the account is the resting
//     $1 bind receipt, which never fills.
//   * Signal: volatility-normalised trend from Hyperliquid 1h candles —
//     24h and 72h log returns divided by realised daily volatility,
//     blended 55/45, clipped, and soft-shrunk so weak trends stay flat.
//     Long and short are both allowed.
//   * Sizing: inverse-vol weights, gross exposure capped at 45% of
//     equity and scaled by mean signal conviction, one symbol capped at
//     9% of equity, one order capped at 5% (2.5% while seeding, so the
//     book is built in tranches and the >=10 fills gate is met by
//     ordinary execution rather than churn).
//   * Funding guard: a position that would pay extreme hourly funding
//     is halved; receiving funding never justifies sizing up.
//   * Rebalance band: a symbol trades only when it is at least 0.7% of
//     equity away from target.
//   * Flatten: from 2027-01-04T20:30Z (deadline 21:54Z) every target
//     goes to zero, in the same per-order slices, so the deadline
//     reading sees a locked-in equity.
//
// Every race order is tagged client_order_id "mf1.<commit8>.<n>".
// The API key comes from CT_API_KEY only and is never committed.
//
// Usage:
//   CT_API_KEY=... RACE_COMMIT8=<8 hex> node bot.mjs          one cycle
//   CT_API_KEY=... RACE_COMMIT8=<8 hex> SEED=1 node bot.mjs   seeding tranche
//   CT_API_KEY=... DRY_RUN=1 node bot.mjs                     plan only
//   CT_API_KEY=... RACE_COMMIT8=<8 hex> LOOP_MIN=240 node bot.mjs

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const COINS = ['BTC', 'ETH', 'SOL', 'HYPE', 'XRP', 'NEAR', 'ZEC', 'DOGE', 'AAVE'];
const GROSS_CAP = 0.45;
const SYMBOL_CAP = 0.09;
const ORDER_CAP = process.env.SEED === '1' ? 0.025 : 0.05;
const BAND = 0.007;
const SHRINK = 0.1;
const FLATTEN_FROM = Date.parse('2027-01-04T20:30:00Z');
const DRY_RUN = process.env.DRY_RUN === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

function apiKey() {
  const key = (process.env.CT_API_KEY || '').trim();
  if (!key) throw new Error('CT_API_KEY is required (never commit it)');
  return key;
}

async function predicted(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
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
  if (!res.ok) throw new Error(`predicted ${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function hyperliquid(body) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) return res.json();
    if (res.status !== 429 || attempt === 4) throw new Error(`hyperliquid HTTP ${res.status}`);
    await sleep(5000 * (attempt + 1));
  }
  throw new Error('hyperliquid unreachable');
}

async function signalFor(coin, funding) {
  const now = Date.now();
  const candles = await hyperliquid({
    type: 'candleSnapshot',
    req: { coin, interval: '1h', startTime: now - 80 * 3600_000, endTime: now },
  });
  const closes = candles.map((c) => Number(c.c)).filter((v) => v > 0);
  if (closes.length < 73) throw new Error(`${coin}: only ${closes.length} candles`);
  const hourly = closes.slice(1).map((v, i) => Math.log(v / closes[i]));
  const tail = hourly.slice(-48);
  const m = mean(tail);
  const dailyVol = Math.max(0.006, Math.sqrt(mean(tail.map((r) => (r - m) ** 2))) * Math.sqrt(24));
  const mom24 = Math.log(closes.at(-1) / closes.at(-25));
  const mom72 = Math.log(closes.at(-1) / closes.at(-73));
  let score = 0.55 * (mom24 / dailyVol) + 0.45 * (mom72 / (dailyVol * Math.sqrt(3)));
  score = clamp(score, -1.5, 1.5);
  score = Math.sign(score) * Math.max(0, Math.abs(score) - SHRINK);
  const paysFunding = (score > 0 && funding > 0.0002) || (score < 0 && funding < -0.0002);
  if (paysFunding) score *= 0.5;
  return { coin, price: closes.at(-1), dailyVol, mom24, mom72, score, funding };
}

function targetWeights(signals, flatten) {
  const weights = new Map(signals.map((s) => [s.coin, 0]));
  if (flatten) return weights;
  const active = signals.filter((s) => s.score !== 0);
  if (!active.length) return weights;
  const conviction = clamp(mean(active.map((s) => Math.abs(s.score))) / 0.35, 0.35, 1);
  let remaining = GROSS_CAP * conviction;
  const raw = new Map(signals.map((s) => [s.coin, s.score / s.dailyVol]));
  for (let round = 0; round < 10 && remaining > 1e-9; round++) {
    const open = [...raw.entries()].filter(
      ([c, r]) => r !== 0 && Math.abs(weights.get(c)) < SYMBOL_CAP - 1e-12,
    );
    const totalRaw = open.reduce((a, [, r]) => a + Math.abs(r), 0);
    if (!open.length || totalRaw === 0) break;
    let spent = 0;
    for (const [coin, r] of open) {
      const give = Math.min((remaining * Math.abs(r)) / totalRaw, SYMBOL_CAP - Math.abs(weights.get(coin)));
      weights.set(coin, weights.get(coin) + Math.sign(r) * give);
      spent += give;
    }
    remaining -= spent;
    if (spent < 1e-12) break;
  }
  return weights;
}

async function cycle(seq) {
  const commit8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
  if (!DRY_RUN && !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  const flatten = Date.now() >= FLATTEN_FROM;
  const [account, posList, metaCtx] = await Promise.all([
    predicted('/v1/account'),
    predicted('/v1/positions'),
    hyperliquid({ type: 'metaAndAssetCtxs' }),
  ]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const funding = {};
  metaCtx[0].universe.forEach((a, i) => { funding[a.name] = Number(metaCtx[1][i].funding) || 0; });

  const signals = [];
  for (const coin of COINS) {
    try {
      signals.push(await signalFor(coin, funding[coin] || 0));
    } catch (err) {
      console.error(`${coin} signal failed, skipped: ${err.message}`);
    }
    await sleep(400);
  }
  const weights = targetWeights(signals, flatten);
  const held = new Map();
  for (const p of posList.items || []) {
    held.set(String(p.symbol), Number(p.market_value ?? 0));
  }

  console.log(
    `equity $${equity.toFixed(2)} gross cap ${(GROSS_CAP * 100).toFixed(0)}% ` +
    `order cap ${(ORDER_CAP * 100).toFixed(1)}%${flatten ? ' FLATTEN' : ''}${DRY_RUN ? ' DRY RUN' : ''}`,
  );
  let orders = 0;
  for (const s of signals) {
    const symbol = `${s.coin}-PERP.HYPERLIQUID`;
    const target = (weights.get(s.coin) || 0) * equity;
    const current = held.get(symbol) || 0;
    let delta = target - current;
    console.log(
      `${s.coin.padEnd(5)} px ${s.price} mom24 ${(s.mom24 * 100).toFixed(2)}% ` +
      `mom72 ${(s.mom72 * 100).toFixed(2)}% volD ${(s.dailyVol * 100).toFixed(2)}% ` +
      `score ${s.score.toFixed(3)} target $${target.toFixed(0)} held $${current.toFixed(0)} delta $${delta.toFixed(0)}`,
    );
    if (Math.abs(delta) < BAND * equity) continue;
    delta = clamp(delta, -ORDER_CAP * equity, ORDER_CAP * equity);
    const notional = Math.abs(delta).toFixed(2);
    if (Number(notional) < 10) continue;
    seq.n += 1;
    const order = {
      client_order_id: `mf1.${commit8 || 'dryrun00'}.${seq.n}`,
      symbol,
      asset_class: 'crypto',
      side: delta > 0 ? 'buy' : 'sell',
      type: 'market',
      notional,
      time_in_force: 'gtc',
    };
    if (DRY_RUN) {
      console.log(`  would ${order.side} $${notional} ${symbol} id=${order.client_order_id}`);
      orders += 1;
      continue;
    }
    try {
      const accepted = await predicted('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      const o = accepted.order || {};
      console.log(`  ${order.side} $${notional} ${symbol} id=${order.client_order_id} status=${o.status} filled_qty=${o.filled_qty} fees=${o.fees}`);
      orders += 1;
    } catch (err) {
      console.error(`  ${symbol} order refused: ${err.message}`);
    }
  }
  console.log(`cycle done: ${orders} order(s) ${DRY_RUN ? 'planned' : 'sent'}`);
  return orders;
}

async function main() {
  const seq = { n: Math.floor(Date.now() / 1000) };
  const loopMin = Number(process.env.LOOP_MIN || 0);
  for (;;) {
    try {
      await cycle(seq);
    } catch (err) {
      console.error(`cycle error: ${err.message}`);
      if (!loopMin) process.exitCode = 1;
    }
    if (!loopMin) break;
    await sleep(loopMin * 60_000);
  }
}

main();
