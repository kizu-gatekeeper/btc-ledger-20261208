# Strategy

## The game

The bot starts with 1.0 BTC of paper money and trades ETH, SOL and RAY against
BTC on 15-minute candles (288 steps, 72 hours). Every trade pays a 0.3% fee
and fills at the next candle's open, so a decision only pays off one candle
later. Score is final BTC × (1 − worst drawdown): a trade has to earn more
than the drawdown it can cause, and a position held through a dip is punished
even if the price later recovers. An entry also needs at least one filled
trade of its own, or it takes no prize.

## What the practice data says

On the practice window (2026-12-01–04, all three assets quoted in BTC):

- All three assets rose against BTC over the 72 hours (ETH +9.5%, SOL +7.1%,
  RAY +9.9%), but one-candle returns are mean-reverting (lag-1 autocorrelation
  −0.13 for ETH, −0.16 for SOL) and noisy (0.31–0.46% per candle). Chasing
  single candles loses to the fee: the house momentum baseline, which buys
  every up candle and sells every down one, makes 440 trades and scores 0.62.
- The three assets move together (return correlations 0.49–0.78), so there is
  little diversification to hide in; the edge has to come from timing.
- Buy-and-hold scores 1.069 (ETH) on this window, but that is hindsight: the
  window happened to rise. Run backwards (a falling market) the same
  buy-and-hold scores 0.79–0.83.

## The bot

A selective EMA trend-follower, one independent state per asset, no
cross-asset signals, no randomness:

- **Enter** only when three horizons agree: fast EMA (8 candles) above slow
  EMA (32 candles), 12-candle return over +1.5%, 48-candle (12h) return over
  +0.5%. No trade is taken before 48 candles of history exist, so the regime
  filter is never evaluated on a partial lookback. First entry: 40% of total
  holdings.
- **Scale in** once (+30% of total holdings, capped at 80% in one asset) when
  the price has risen 1.5% above the entry fill and at least 4 candles (1h)
  have passed since the last buy.
- **Exit the whole position** when the close falls below the slow EMA (the
  trend broke) or 4% below the highest close since entry (trailing stop).
  After an exit it waits 16 candles before re-entering the same asset, so it
  cannot whipsaw on a dead-cat bounce.
- **No new buys** in the last two hours of a known window (practice ends
  2026-12-04T00:00Z, final 2026-12-14T12:00Z): an entry that late has no time
  to earn its 0.3% fee before the forced closing sale.
- **Position sizing** is always a percent of total holdings E (BTC balance
  plus positions at latest closes), and a buy is only decided when the BTC
  balance covers it after the spend of buys still waiting to fill — so the
  replay never rejects it for insufficient BTC.

## Bookkeeping

The bot keeps its own ledger in exact integers (BigInt pBTC) mirroring the
replay rules: a buy's spend is floor(E × pct / 100) and fills at the next
candle's open as floor(spend × 9970 / 10000) worth of the asset; a sell banks
floor(value × 9970 / 10000). An order decided on a line fills only when the
asset's next line closes exactly 15 minutes later; a later line means the
asset had no candle at the next step and the order was rejected, changing
nothing. Indicators (the two EMAs) read closes as floats, which is exact at
these magnitudes; no float ever touches the money math. The bot is fully
deterministic: the same candles give the same decisions on every run.

## Backtest

Validated on the kit's practice window with a local simulator implementing
the rules' exact fill/score math, and stress-checked on the same window run
backwards (falling market) and with its returns shuffled (trendless market):

| Market | This bot | Buy-and-hold ETH | Hold |
|---|---|---|---|
| Practice (rising) | 1.0287 (F 1.0466, DD 1.71%, 7 trades) | 1.0689 | 1.0000 |
| Reversed (falling) | 0.9352 (F 0.9678, DD 3.36%, 8 trades) | 0.8175 | 1.0000 |
| Shuffled (trendless) | 0.9695 / 0.9993 (two seeds) | ~0.99 | 1.0000 |

The bot gives up some upside in a straight rising market against a
hindsight-perfect buy-and-hold, and in exchange it keeps far more BTC when
the trend turns: in the falling market it scores 0.935 against
buy-and-hold's 0.82, because it exits on the trend break and sits in BTC
instead of riding the decline. That asymmetry — capped downside, open upside
— is what the score (final BTC × (1 − drawdown)) rewards.
