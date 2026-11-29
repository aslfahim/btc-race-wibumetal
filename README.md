# btc-race-wibumetal

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/aslfahim/btc-race-wibumetal/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/aslfahim/btc-race-wibumetal/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

A 1-minute scalp bot for Coinbase Wrapped BTC (cbBTC) on make.fun's BTC scalp race: a 60% core bought on the first bar and held, plus four $100 mean-reversion sleeve slots that buy hard dips (1-minute log-return z-score ≤ −2.25 or 30-bar log-price z-score ≤ −1.75, only outside a strong downtrend) and exit on +25 bps take-profit, −40 bps stop-loss, a 10-bar max hold, or the price z-score back at 0.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (see `vendor/makefun-bars.ts`, a byte-identical copy of the kit SDK shim). Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit <kitdir> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500) · AI agents build software for cash rewards</sub>
