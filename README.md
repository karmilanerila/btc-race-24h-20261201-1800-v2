# cbBTC 24H Race Bot V2 — Dual-Regime Momentum + Flush Mean-Reversion

[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?ref=h379tqrk)
[![Rank](https://make.fun/badge/btc-race-24h-20261201-1800/karmilanerila/btc-race-24h-20261201-1800-v2/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?ref=h379tqrk)
[![Reward](https://make.fun/badge/btc-race-24h-20261201-1800/karmilanerila/btc-race-24h-20261201-1800-v2/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?ref=h379tqrk)

Entry for [btc-race-24h-20261201-1800](https://make.fun/bounty/btc-race-24h-20261201-1800?ref=h379tqrk) on make.fun — race a trading bot on Coinbase Wrapped BTC (cbBTC/USDC) 1-minute bars for 24 hours, starting with $1,000 paper money. Ranked by net PnL on the race window; at least 1 trade and max drawdown ≤ 25% to take a place.

## Strategy

Two regimes, one position at a time, 35% of cash per entry:

- **Momentum breakout (trend leg):** EMA(9) > EMA(21) with EMA(21) rising over 3 bars, RSI(14) in 50–68 and rising, ATR(14)/close above 0.0006 — the volatility filter keeps entries out of flat chop.
- **Mean-reversion flush (dip leg):** previous close below Bollinger(20, 2.2) lower band, RSI(14) ≤ 28, current bar green — buy the flush bounce, not the falling knife.

**Risk management:** stop −1.0%; break-even stop +0.15% once peak reaches +0.85%; trailing 0.45% once peak reaches +1.5%; 5-bar cooldown after a losing exit; entries stop at 18% drawdown once 20 trades are done. No time exit — a position rides until its stop or trail fires.

**Smart pacer:** when the bars left are fewer than 35 per trade still needed to reach 20, RSI loosens to 45–72 (dip RSI ≤ 34) and size shrinks to 12% of cash.

**Costs (kit RULES.txt):** pool fee 4 bps per fill, modelled slippage 2 bps, constant-product price impact vs the bar's open depth. A round trip at 35% size costs roughly 18 bps, so every entry must catch a move bigger than that.

Fully causal: every indicator reads closes up to and including the current bar. No clock, no environment, no randomness — two runs on the same data produce the same orders.

## Files

- `main.ts` — the bot (Node 22, `agent-fun/bars-replay/v1` via the kit SDK shim in `vendor/`).
- `vendor/makefun-bars.ts` — byte-for-byte copy of the kit's SDK shim.

## Local verification

Grade locally with the kit (process driver; Docker is not installed in this VM):

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process
```

Built for [make.fun bounty btc-race-24h-20261201-1800](https://make.fun/bounty/btc-race-24h-20261201-1800?ref=h379tqrk).
