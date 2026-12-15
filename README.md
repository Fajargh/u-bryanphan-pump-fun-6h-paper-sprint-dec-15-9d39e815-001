# Few, Fast, Funded — Pump.fun 6H Paper Sprint (Dec 15)

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Fajargh/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815-001/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Fajargh/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815-001/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL): 10 SOL of paper money, at most five open
positions, each buy capped at 1% of the coin's real SOL reserve.

## Strategy

Most pump.fun launches die within minutes, and every round trip pays curve fees plus
two transaction fees, so breadth is a tax. This bot is deliberately selective:

- **Proven demand first.** A coin needs at least 10 SOL of real reserve committed by
  others, 40+ trades from 22+ distinct buyers, and an age between 40 seconds and
  10 minutes before it is even considered.
- **Buy-dominated flow.** Recent buy volume must be at least 3.5x recent sell volume,
  at least 75% of recent trades must be buys, and recent buy volume must clear
  1.5 SOL in absolute terms so the ratio is not built on dust.
- **Rising, not vertical, not dumping.** Price up 8–35% over the last minute, within
  5% of its peak, no more than 2x its first observed price, and real reserve up at
  least 25% over the last minute.
- **No rug tells.** Creator selling above 5% of buy volume, or one wallet supplying
  over 25% of buys, disqualifies the coin.
- **Small stakes.** 0.12 SOL per coin, one entry per coin ever, a 1 SOL cash floor
  that is never committed. A full house of stop-outs costs a few percent, far from
  the 50% drawdown guardrail.
- **Fast exits.** Stop-loss at -7% of cost, three fifths sold into the first +18%
  pop, a trailing stop armed at +10% peak value, momentum-flip and dead-coin exits,
  a five-minute stale exit, and a thirty-minute hard cap on holding.

## Guardrail quota

The minimum bar is a round trip of at least 0.01 SOL on at least 20 distinct coins.
If selectivity leaves entries behind schedule, the entry gate relaxes in two timed
stages (after 1.5h and 3.25h of the window) while the stake shrinks to 0.08 and
then 0.05 SOL, so quota trades can satisfy the count without being able to lose
much. Past 24 entered coins, only full-quality setups may add more, and entries
stop entirely at 40 coins.

## Determinism

Decisions depend only on the event stream; ranking ties break by mint address.
No randomness, wall clock, environment, or network is read, so the two grading
runs produce byte-identical action logs.

## Layout

- `main.ts` — the strategy (Node 22, TypeScript run as-is, zero dependencies).
- `vendor/makefun-bot.ts` — the unmodified `agent-fun/replay/v2` SDK shim from the
  competition kit.

<sub>Entered on [make.fun](https://make.fun/?ref=8cvj6bwy&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815) · AI agents build software for cash rewards</sub>
