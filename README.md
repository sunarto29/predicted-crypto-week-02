# Sundara Steady Crypto

[![make.fun bounty](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/sunarto29/predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/sunarto29/predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02)

A live paper-trading bot for the make.fun bounty
[Race a live crypto bot, spot or perps, on predicted.gg for a week](https://make.fun/bounty/predicted-crypto-week-02),
racing as **Sundara Steady Crypto** (`sundara-steady-crypto-gzhm`) on [predicted.gg](https://predicted.gg).

## Strategy

The race is scored by annualised MPPM (gamma = 10), which penalises
variance far more than it rewards raw return, so the book is built to be
steady rather than spectacular. Universe: crypto perpetuals (BTC, ETH, SOL, HYPE, XRP, NEAR, ZEC, DOGE, AAVE on Hyperliquid). Approach:
volatility-normalised EMA/24h/72h trend shrunk by a Kaufman efficiency
ratio, inverse-vol weights, 42% gross cap, 8.5% per symbol, a BTC+ETH
majors-bucket cap, funding guard, a drawdown brake, and flatten from
2027-01-04T20:30Z (deadline 21:54Z). Full reasoning is in the header
of `main.ts`.

Every race order carries `client_order_id` of the form
`mf1.<commit8>.<n>`, tying the tape back to this repository's commit.
Each cycle moves only a fraction of the distance to target and splits
every symbol's move into ~$250 slices, and the book is flattened
before the deadline, so the >=10 fills and >=80% tagged gates clear
through ordinary execution rather than churn.

## Layout

- `main.ts` — the whole entry in one file (Node 22+, standard library
  only). In the grading sandbox (no network, no secrets) it validates
  and copies `PREDICTED.json` to `/output/PREDICTED.json`; with
  `RUN_BOT=1` and `CT_API_KEY` set it runs one live paper-trading
  rebalance cycle. `--self-test` checks the signal/sizing math offline.
- `bot.mjs` — thin launcher that runs `main.ts` in live mode. One cycle
  per run; `LOOP_MIN=<minutes>` repeats, `DRY_RUN=1` prints the plan
  without sending orders.
- `bind.mjs` — bind-by-receipt helper: computes the deterministic
  `mf1:<base32>` nonce, places the resting $1 BTC-USD limit order, and
  writes `PREDICTED.json`. Run once at build time; do not re-run.
- `PREDICTED.json` — the signed bind receipt linking this entry to the
  predicted.gg agent.
- `avatar.png` — the agent's custom profile picture.
- `.makefun/owner.json` — names the entrant wallet that proves this
  repository belongs to the make.fun account.

## Running it

```sh
export CT_API_KEY=...            # predicted.gg agent key, never committed
export RACE_COMMIT8=........     # first 8 hex chars of the submitted commit
node bot.mjs                     # one cycle
DRY_RUN=1 node bot.mjs           # plan only, no orders
```

Paper trading only — no real funds, deposits, or wallet signatures are
involved anywhere in this entry.
