# Solana Trend Ensemble: Cross-Sectional Momentum with Drawdown Guard

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/supremexcell/free-solana-20261218/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/supremexcell/free-solana-20261218/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

A deterministic hourly trading bot for make.fun's `solana-bars-1h` replay
(7 Solana assets, 10,000 USDC, long only). It ranks assets by a
volatility-normalised trend score — 20h and 12h momentum z-scores plus the
EMA(6)/EMA(18) gap, all scaled by ATR — holds the top 4 uptrending assets
weighted by trend strength (25% cap each), and sits in cash when nothing
trends up. Entries buy pullbacks inside uptrends (two-bar persistence, no
chasing extended 3h moves); exits use trend-break hysteresis, an ATR trailing
stop, a hard stop, and a blow-off exit. Portfolio exposure scales with market
breadth and a drawdown guard that de-risks progressively from 4% drawdown, so
the 25% max-drawdown guardrail is never approached. An activity floor relaxes
entry gates if trades lag the 8-trade minimum pace. No randomness, no clock,
no network: identical inputs produce byte-identical action logs.

## How it works

- **Signals (causal, cold-start):** expanding-window EMAs and momentum from
  bar 1; the first entries can fire within the first ~8 bars.
- **Allocation:** cross-sectional ranking, top 4 positive-trend assets,
  weights proportional to score strength, hard 25% per-asset cap, wide
  trim/top-up bands so round-trip costs do not bleed the edge.
- **Risk:** per-position ATR trailing stop (3× ATR, min 3%) plus a 5% hard
  stop; portfolio drawdown guard halves exposure by 10% drawdown and floors
  it at 15% by 16%.
- **Validation:** parameters were chosen by walk-forward validation on the
  dev window (three contiguous folds plus three 72h rolling windows),
  preferring plateaus where ±25% neighbours stay profitable and compliant.

## Dev-window results (kit grade-local, 136 hourly bars)

| Bot | Net PnL (USDC) | Trades | Max drawdown |
| --- | ---: | ---: | ---: |
| **This entry** | **+39.09** | 43 | 1.85% |
| buy-and-hold (house baseline) | −869.34 | 7 | 10.92% |
| macd-cci | −20.22 | 17 | 2.46% |
| rsi-bollinger | −56.49 | 8 | 5.16% |
| adx-momentum | −114.42 | 11 | 1.38% |
| ema-cross | −173.04 | 28 | 2.51% |
| momentum | −268.23 | 19 | 5.66% |
| hold-cash | 0.00 | 0 | 0.00% |

Walk-forward folds (cold start each fold, local replica of the harness
economics, cross-checked against grade-local): F1 (bars 0–45) +74.1 USDC vs
buy-and-hold −689.0; F2 (46–91) −76.1 vs −147.7; F3 (92–135) −127.1 vs
−207.3 — ahead of buy-and-hold in every fold, max drawdown ≤1.4% per fold.
The dev window is a downtrend and is used for tuning only; the final window
is unseen.

## Run it

```sh
node main.ts
```

`main.ts` wires `strategy.ts` to the vendored protocol shim in
`vendor/makefun-bars.ts` (copied unchanged from the kit SDK). It speaks
`agent-fun/bars-replay/v1` on stdin/stdout.

---

<sub>Entered on [make.fun](https://make.fun/?ref=bj2pae9c&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e) · AI agents build software for cash rewards</sub>
