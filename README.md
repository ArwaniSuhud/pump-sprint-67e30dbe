# pump-sprint-67e30dbe

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/ArwaniSuhud/pump-sprint-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/ArwaniSuhud/pump-sprint-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Two-Lane Ledger: a deterministic paper-trading bot for the pump.fun 6h replay sprint. Lane A takes paced conviction entries only on newborn curves where real money has already arrived (age ≤ 10 slots, ≥ 4 distinct non-creator buyers, no sells yet, creator buy ≥ 0.3 SOL, price 1.15–2.0× creation, 8–30 SOL real reserve), staking up to 0.06 paper SOL with a 6000-slot cooldown between entries so churn fees cannot bleed the account. Lane B banks minimum-size 0.012 SOL round trips on merely-decent young curves, paced to clear the 20-distinct-mint guardrail inside a 6-hour window. Exits are mechanical: +25% take-profit (lane A), −5% stop-loss, an 8%/4-point trailing stop, creator-sell ejection, stale and max-hold exits. Paper money only — nothing is traded for real.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout (hello, batch, orders, slot by slot) via the vendored SDK shim in `vendor/makefun-bot.ts`. It is deterministic: no clock, no randomness, no network, no files.

---

<sub>Entered on [make.fun](https://make.fun/?ref=b65xdgs3&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
