[![make.fun](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/c/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/kizu-gatekeeper/btc-ledger-20261208/rank.svg)](https://make.fun/c/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/kizu-gatekeeper/btc-ledger-20261208/reward.svg)](https://make.fun/c/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

# BTC Ledger bot

A selective trend-following bot for the [make.fun bounty](https://make.fun/c/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4): it starts with 1.0 BTC of paper money and trades ETH, SOL and RAY against BTC on 15-minute candles, paying a 0.3% fee per trade. It reads one JSON candle line per step and answers each line with exactly one JSON decision: `hold`, `buy` or `sell` with a percent of total holdings.

## How it decides

Score is final BTC × (1 − worst drawdown), so a trade has to earn more than the drawdown it can cause. The bot therefore trades rarely and only on a confirmed multi-candle trend:

- **Enter** when the fast EMA (8 candles) is above the slow EMA (32 candles), the 12-candle return is over +1.5%, and the 48-candle (12h) return is over +0.5% — a trend confirmed on three horizons, not a single candle's noise. First entry is 40% of total holdings.
- **Scale in** once more (+30%, capped at 80% of holdings in one asset) when the price has risen 1.5% above the entry fill and at least 4 candles have passed.
- **Exit everything** when the close falls below the slow EMA (trend broken) or 4% below the peak since entry (trailing stop). After an exit it waits 16 candles before re-entering the same asset, so it cannot whipsaw on a bounce.
- **No new buys** in the last two hours of a window — an entry that late has no time to earn its fee before the forced closing sale.
- It keeps its own exact-integer ledger (BigInt pBTC) mirroring the replay rules: orders fill at the next candle's open with the 0.3% fee, a buy is only decided when the BTC balance covers it after pending buys, and a rejected order (missing next candle) changes nothing.

See [STRATEGY.md](STRATEGY.md) for the full reasoning and the backtest numbers.

## Run

```sh
node main.ts
```

Node 22 or later, no installs, no network. It reads JSON candle lines on stdin and writes one JSON decision per line on stdout, stateful and deterministic across the whole run (288 steps run in well under a second).

## Local backtest (practice window 2026-12-01–04)

Validated against a local simulator implementing the rules' exact fill/score math (fill at next open, 0.3% fee, score = final BTC × (1 − drawdown)):

| Bot | Score | Final BTC | Worst drawdown | Trades |
|---|---|---|---|---|
| This bot | **1.0287** | 1.0466 | 1.71% | 7 |
| Buy-and-hold ETH | 1.0689 | 1.0886 | 1.81% | 1 |
| Buy-and-hold RAY | 1.0404 | 1.0921 | 4.73% | 1 |
| House momentum baseline | 0.6209 | 0.7880 | 21.20% | 440 |
| Hold (no trades) | 1.0000 | 1.0000 | 0.00% | 0 |

Buy-and-hold wins on this one strongly rising window — it is hindsight-lucky there. Stress-checked on the same window run backwards (a falling market) and with its returns shuffled (a trendless market), this bot scores 0.9352 / 0.9695 where buy-and-hold scores 0.79–0.83 / ~0.99, so it keeps far more BTC when the trend turns against it.
