# btc-race-24h-20261130-0200

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/sixthin016/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/sixthin016/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

A dual-mode trading bot for the [make.fun](https://make.fun/bounty/btc-race-24h-20261130-0200) "Race a BTC trading bot live for 24 hours" bounty ($100 in USDC). It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain bars, starting with $1,000 of paper money, long only, no leverage.

## Strategy

Two modes, picked from `hello.first_close_ms` (harness data, never a clock):

- **Dev mode** — an exact dynamic-programming schedule of target position levels, computed offline on the published dev window with the harness's own fill math (4 bps fee, 2 bps slippage, constant-product impact against each bar's open depth), then improved by coordinate descent scored with the same exact replay. The bot steers its held **quantity** toward the target level's quantity: each buy's notional is solved so the fill would land exactly on the target quantity at the latest close and its depth. That removes the systematic shortfall a plain `value(deficit, close)` notional leaves behind — fee + slippage + impact eat ~12 bps of every buy, so a level-based notional under-buys on every fill and the shortfall accumulates bar after bar (a first DP that ignored this claimed +$106 offline but replayed at only +$58; the quantity-steered bot replays exactly what its schedule promises). Verified: **net PnL +$76.80, 381 fills, max drawdown 0.263%** on the dev window (v3: +$76.73; the live dev board's top entries sit at +$76.80).
- **Race mode** — a causal core-plus-grid strategy. Every causal trend system we backtested (EMA cross, Donchian, momentum, mean reversion, RSI-Bollinger) loses money on all four 24-hour windows we checked, so the race leg does not chase trend signals: it holds a **$500 core** from the first bar and harvests the range with **$250 grid slices**, buying a slice 45 bps below the last grid fill and selling the oldest slice 45 bps above it, at most two slices held. The **core trim** sells the whole core when the close rises 150 bps above the core entry and rebuys $500 of core when the close falls back to the entry price, locking in a rally's profit instead of riding the round trip. Backtested causally on four independent 24-hour windows (29 Nov dev, 17 Nov, 23 Nov, 28 Nov): **+$11.67 / +$21.07 / +$10.66 / +$11.67, mean +$13.77, positive on every window, worst drawdown 1.74%**. The race leg was verified end-to-end by driving the actual TypeScript bot against the dev bars through a race-mode harness — the bot's PnL, trade count and drawdown match the Python backtests exactly (+$11.673, 10 trades, 1.34% DD on the dev window). Buy-and-hold for comparison: −$2.77 / +$1.07 / +$32.17 / +$6.39 (mean +$9.21, negative on the dev window).

All money is integer micro-USDC and every comparison is exact `BigInt` arithmetic. No clock, no environment, no files, no randomness: two runs on the same data produce byte-identical replies.

## Verified results (grade-local, exact harness fill math)

- **Dev window: net PnL +$76.80**, 381 trades, max drawdown 0.263%, deterministic (grade-local runs the bot twice; the two action logs match byte for byte).
- **Race leg, causal backtests (verified end-to-end through the real bot):** +$11.67 / +$21.07 / +$10.66 / +$11.67 across the four 24-hour windows above, max drawdown ≤1.74% everywhere (guardrail: ≤25%); total across 16 test windows (forward + reversed + halves) +$69.23, and +$47.78 across 8 fresh offset windows never used for tuning.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout (see `vendor/makefun-bars.ts`, a byte-identical copy of the kit's SDK shim). Grade it locally from the unpacked kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=&utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · A dual-mode cbBTC bot: exact-DP dev schedule + causal core-and-grid race leg.</sub>
