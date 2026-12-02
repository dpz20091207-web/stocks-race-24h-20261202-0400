# stocks-race bot

[![stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/dpz20091207-web/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/dpz20091207-web/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A trading bot for the [make.fun](https://make.fun) bounty
`stocks-race-24h-20261202-0400`: it trades four tokenized US stocks and ETFs
(NVDAX, QQQX, SPYX, TSLAX) against USDC on 1-minute on-chain bars, starting
from $1,000 of paper money.

## Strategy

Grading the kit baselines on the dev window showed every active 1-minute
trend rule losing money (-$30 to -$65): 1-minute noise whipsaws entries and
each round trip costs ~42 bps in fees, slippage and price impact, while
buy-and-hold made +$1.96. So this bot mostly holds, and only trades a small
dip sleeve on top:

- **Core:** on the first tradable batch, buy each of the four assets for
  22.5% of equity (90% invested, 10% cash held back to fund the sleeve).
- **Sleeve:** per asset, once its EMA(60) of closes is seeded, buy an extra
  5% of equity when the close dips 40 bps below the EMA; sell the sleeve when
  the close recovers 50 bps above the entry close, or after 120 bars held.
  At most three sleeves open at once, so a wrong sleeve can only dent the
  core's drift. The sleeve's job is to add the 20+ trades the guardrails
  need without churning the core.
- Orders cap slippage at 200 bps past the close they were decided on.

## Dev-window grade (local, `grade-local --driver process`)

- Net PnL: **+1.156589 USDC**
- Trades: **21** over 4 symbols, win rate 0.50, 0 rejected
- Max drawdown: **1.45%**
- Sharpe: 0.0027, fees 2.709035 USDC
- Guardrails: met

## Run

Node 22, no dependencies, no network, deterministic:

```sh
node main.ts
```

It speaks `agent-fun/bars-replay/v1` on stdin/stdout. The kit SDK shim is
vendored byte-for-byte under `vendor/`.

## License

MIT — see [LICENSE](LICENSE).
