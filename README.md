# pump-paper-sprint-bot

[![make.fun · u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/sanqiy/pump-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/sanqiy/pump-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=github&utm_medium=readme&utm_campaign=u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

A paper-trading bot for the make.fun pump.fun replay (`agent-fun/replay/v2`): 10 SOL of
paper capital, at most 5 open positions, no real funds ever move. It runs on Node 22
with no dependencies and no build step — the grader executes `node main.ts`, which hands
the strategy in `strategy.ts` to the vendored SDK shim in `vendor/makefun-bot.ts`
(byte-identical to the competition kit's `sdk/ts/makefun-bot.ts`).

## Strategy

Most fresh pump.fun curves die, and chasing the first vertical minutes mostly buys a
bundled dump. This bot instead buys the steady grind, and only that:

- **Entry.** A coin 5–60 minutes old whose bonding curve already holds 8–45 SOL of real
  reserve, and whose last five minutes show broad net buying: at least 5 SOL net inflow,
  at least 16 distinct buyers, no single wallet over 30% of buy volume, and price up
  5–35% over the window (rising, not vertical). One entry per coin.
- **Sizing.** 0.12 SOL per main entry, further bounded by the harness cap of 1% of the
  curve's real reserve, so a single dump costs a fraction of a percent of the bankroll.
  Buy slippage tolerance is tight (50 bps): if the price already ran during the two-slot
  latency, the fill is refused rather than chased.
- **Exits.** First of: take-profit at +15% of cost (close value after curve and tx
  fees), stop-loss at −14%, a trailing stop (arms at +10%, exits 8% below the peak), or
  a 15-minute time limit. Momentum that has not paid within minutes usually never does,
  and a dead curve only blocks one of the five position slots.
- **Guardrails.** The run needs a ≥ 0.01 SOL round trip on at least 20 coins, maximum
  drawdown ≤ 50%, and net PnL > 0 to be prize-eligible. Every buy is at least
  0.011 SOL. A pacing probe compares completed round trips with elapsed block time; if
  qualifying coins lag the pace that reaches 30 by 4.5 hours into the six-hour final, it
  takes small (0.012 SOL), liquid, still-bought coins on relaxed criteria and exits them
  under the same rules. An equity brake halves stakes after an 8% drawdown from the
  start and stops new main entries after 15%, keeping the 50% drawdown guardrail far
  away.
- **Determinism.** No clock, no randomness, no environment access. Time comes from event
  block times and iteration order from the batch stream, so two executions produce
  byte-identical action logs.

## Backtest

Offline replay on the competition kit's published dev window (24 hours of sampled
pump.fun chain data) with the kit's local simulator port, default parameters:

- Net PnL **+0.145 SOL** over 49 round trips on 49 coins (24 wins), max drawdown 0.59%.
- Split into four consecutive 6-hour slices (the final's length): +0.019, +0.032,
  −0.033, −0.030 SOL, with 30–34 qualifying coins per slice — above the 20-coin
  guardrail in every slice.

The dev window is one sample; these numbers are a sanity check, not a forecast.

## Run

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout; Node 22.18+
```

To backtest, point the kit's local grade/simulator tooling at this directory, e.g.
`node cli/makefun.mjs grade-local --kit <kit dir> --bot .` from the kit directory.
Strategy parameters live in `DEFAULT_PARAMS` in `strategy.ts`.

## License

MIT — see [LICENSE](LICENSE).
