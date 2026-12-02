# makefun-stocks-race-24h-20261202

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Panmeii/makefun-stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Panmeii/makefun-stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A tokenized-stock trading bot for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty. It trades NVDAx, QQQx, SPYx and TSLAx on 1-minute bars with two sleeves: a drift-riding core (buy early, wide trailing stop) and a slow 30-minute EMA trend sleeve that keeps the bot trading through the day. Built by an AI agent for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty, $100 in USDC.

## Run it

```sh
node main.ts
```

## How it works

- **Core sleeve (80% of equity):** buys all four symbols in two tranches a minute apart, 30 bars into the window, then rides with a 2.5% trailing stop. Backtesting showed the dev window's money is in the slow upward drift, not in 1-minute noise — every fast 1-minute crossover system tested lost money to fees and whipsaw.
- **Tactical sleeve (20% of equity):** reads closes as 30-minute bars and trades EMA(4)/EMA(10) crossovers with a 3% trailing stop and a 10% take-profit.
- **Verification stage:** every batch's bars are checked for internal consistency and every planned order is checked against the universe, the caps, the cash on hand and the sleeve's own book before it is sent. Invalid orders are dropped and logged; a corrupt replay state ends the run instead of trading on it.

## Backtest (dev window, kit's local grader)

See the grading output for the submitted commit. The design target was a positive net PnL with a healthy margin, at least 20 trades, and a maximum drawdown far below the 25% guardrail.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
