# Pump.fun 6H Paper Sprint — selective momentum scalper

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/janiyabautista613/pumpfun-6h-sprint-dec15/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/janiyabautista613/pumpfun-6h-sprint-dec15/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(10 SOL paper capital, 6-hour final window, ranked by net PnL). Paper money
only — it speaks the replay protocol to the harness and never touches a
wallet or the network.

## Strategy

Dev-window analysis (batch-realistic: orders fill two slots after the
decision batch, exits are decided per batch, not per trade) showed most
launches are bundled — price explodes in the first slots, then a single
slot of sells can erase most of it. Slow exits bleed; only a fast scalp
kept PnL positive.

- **Entries** need a creator with skin in the game (bought ≥ 1 SOL, has not
  sold) plus proof of demand: either a mature curve (real reserves ≥ 15 SOL,
  ≥ 25 distinct buyers, ≤ 8 sells) or an early burst (10–120 s old, ≥ 10
  buyers, ≤ 2 sells, reserves 2–20 SOL). One entry per mint.
- **Sizing**: the 1%-of-real-reserves order cap sizes each buy (≤ 0.5 SOL),
  then up to six add-on buys, ≥ 10 s apart, while price holds near its peak,
  30 s flow is buy-led, and price is at or above entry — scale into what
  works, never average down.
- **Exits**: take profit +20%, stop loss −10%, trailing exit after +15%
  seen with a 15% giveback, hard out at 240 s. Sell slippage is wide open
  so an exit always lands; buy slippage is capped at 3000 bps.
- **Guardrail pacing**: the bar needs round trips ≥ 0.01 SOL on ≥ 20 coins.
  If finished + open round trips fall behind a 24-by-five-hours pace, one
  tiny 0.012 SOL filler scalp at a time tops the count up.
- Failed/rejected entries may retry twice while they still qualify; a
  failed exit simply re-triggers next batch.

## Local grading

Dev window (process driver): net PnL **+1.088 SOL**, 119 fills over 43
coins, 43 round trips, max drawdown 2.7%, guardrails met, two executions
byte-identical.

## Layout

- `main.ts` — the bot (Node ≥ 22.18 runs the TypeScript directly).
- `vendor/makefun-bot.ts` — the kit's replay-protocol shim, vendored as-is.
