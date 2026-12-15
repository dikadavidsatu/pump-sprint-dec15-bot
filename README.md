# Pump Sprint Dec 15 Bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/dikadavidsatu/pump-sprint-dec15-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/dikadavidsatu/pump-sprint-dec15-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL): 10 SOL of paper money on a live
6-hour Pump.fun bonding-curve replay. Paper money only; no real funds traded.

## Strategy

Selectivity first, because most fresh curves die and curve fees plus the
fixed per-order tx fee punish churn. Parameters were tuned by local grading
on the kit's dev window (momentum-chasing and pyramiding variants lost
materially more there and were dropped):

- **Entry (rare, evidence-based).** A curve must be 200–2,500 slots old,
  hold 1.2–15 SOL of real reserve, and show broad buy pressure over a
  200-slot tape: net inflow ≥ 0.45 SOL, ≥ 5 buys from ≥ 4 distinct wallets,
  buy share ≥ 85%, no single buyer over 55% of buy volume, price up
  4%–160% over the window but pulled back to 76–94% of its window high
  (buying the dip inside an uptrend, not the vertical top), newer-half
  inflow holding up, no outsized single sell, and the creator has never
  sold. One entry per coin, ever.
- **Sizing.** One 0.045 SOL ticket per coin (capped by the 1%-of-reserve
  rule, minimum 0.015 SOL), at most 5 positions open (the harness cap).
  No averaging down and no pyramiding.
- **Exits.** Hard stop at −12% liquidation value vs cost; half sold once
  at +18%; trailing stop armed at +18%, exiting 20% below peak value;
  immediate exit if the creator sells, flow turns sharply negative, the
  curve goes stale, or reserves collapse; soft time exit after ~6 minutes
  unless clearly winning, hard exit after ~13 minutes.
- **Guardrail pacing.** The template requires ≥ 20 coins with a ≥ 0.01 SOL
  round trip and ≤ 50% drawdown. If round trips lag the pace a 6-hour
  window needs, small 0.025 SOL probe tickets on liquid curves showing the
  same pullback shape with weaker counts fill the gap and are flipped
  within ~3 minutes. New entries halve below 92% of starting equity and
  halt below 85% (probes excepted).
- **Determinism.** No clock, no randomness, no network; the bot is a pure
  function of the harness batch stream, so both graded executions produce
  byte-identical action logs.

## Run

Node 22.18+ runs the TypeScript entrypoint as-is; the bot speaks the
`agent-fun/replay/v2` line protocol on stdin/stdout:

```sh
node main.ts
```

Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker
```

Entered on [make.fun](https://make.fun/r/vyqgkf3p)
