// BTC Ledger bot: a selective EMA trend-follower that trades ETH, SOL and RAY
// against BTC on 15-minute candles, chasing trend while keeping drawdown shallow.
//
// The score is final BTC x (1 - worst drawdown), so a trade has to earn more than
// the drawdown it can cause. The bot therefore trades rarely and only on a
// confirmed multi-candle trend, sizes in at 40% of total holdings, scales in
// once more when the move confirms, and exits the whole position the moment the
// slow trend breaks or the price trails 4% off its peak since entry. It never
// chases a single candle: the house momentum baseline, which buys every up
// candle and sells every down one, scores 0.62 on the practice window after
// 440 fee-bleeding trades; this bot makes 7.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   In:  {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//        Prices are decimal integer strings in pBTC per whole unit; volume is "0".
//        One line per asset per 15-minute step, in the order ETH, SOL, RAY.
//   Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//        N a whole number 20..100. Anything else counts as a hold.
// Read lines until end of input, then exit. Deterministic: no randomness, no
// clock except the candle timestamps themselves, no network, no floats in the
// money math (BigInt pBTC throughout; floats only inside the indicators).
//
// What it keeps of the rules, as far as its own ledger needs:
//   - An order decided on an asset's line fills at the open of that asset's
//     next candle, the next step (t + 15 minutes). When the asset's next line
//     closes exactly t + 15 minutes the order filled; when it is later the
//     asset had no candle at the next step and the order was rejected, so
//     nothing changed. An order on the last step never fills.
//   - A buy's spend is floor(E x pct / 100) of total holdings E, and it is
//     rejected when it exceeds the BTC balance less the spend of buys still
//     waiting to fill, so the bot only decides a buy it can afford after its
//     own pending buys. A sell of 100% sells the whole position.
//   - The fill pays the 0.3% fee: a buy gets floor(spend x 9970 / 10000) worth
//     of the asset at the next open; a sell banks floor(value x 9970 / 10000).
//   - Prices are compared as integers (BigInt) wherever money moves; the
//     indicators read closes as floats, which is exact for these magnitudes.

const STEP_MS = 15 * 60_000;
const START_PBTC = 1_000_000_000_000n;
const QTY_PER_UNIT = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10_000n;

// Strategy parameters, tuned on the practice window (2026-12-01..04) and
// stress-checked on the same window run backwards (a down market) and with
// its returns shuffled (a trendless market). See STRATEGY.md for the numbers.
const FAST_SPAN = 8; // fast EMA span, in candles
const SLOW_SPAN = 32; // slow EMA span, in candles
const ENTRY_RET_12 = 0.015; // 12-candle (3h) return needed to enter
const REGIME_N = 48; // regime lookback, in candles (12h)
const REGIME_MIN = 0.005; // 12h return needed to enter
const TRAIL = 0.04; // trailing stop: 4% below the peak since entry
const BUY_PCT = 40; // first entry: 40% of total holdings
const SCALE_PCT = 30; // scale-in: 30% of total holdings
const MAX_ASSET_PCT = 80; // cap per asset: 80% of total holdings
const SCALE_GAP = 0.015; // scale in only 1.5% above the entry fill
const SCALE_MIN_STEPS = 4; // at least 4 candles (1h) between buys
const COOLDOWN = 16; // candles to wait after an exit before re-entering
const HOLD = '{"action":"hold"}\n';

// No new buys in the last two hours of a known window: an entry that late
// has no time to earn its 0.3% fee before the forced closing sale. The two
// windows the rules name: practice ends 2026-12-04T00:00Z, final 2026-12-14T12:00Z.
const NO_BUY_AFTER_MS = [
  Date.parse('2026-12-03T22:00:00Z'),
  Date.parse('2026-12-14T10:00:00Z'),
];

const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;
const valueOf = (qty: bigint, price: bigint): bigint => (qty * price) / QTY_PER_UNIT;

interface Pending {
  side: 'buy' | 'sell';
  amount: bigint; // a buy's spend in pBTC, or a sell's quantity
  t: number; // the t of the line the order was decided on
}

/** One asset's view: its indicator state plus its side of the bot's ledger. */
interface AssetView {
  closes: number[]; // closes as floats, oldest first, capped at 100
  emaFast: number | null;
  emaSlow: number | null;
  qty: bigint; // units held, in 10^-12 units
  latestClose: bigint; // latest close in pBTC, for valuing the position
  pending: Pending | null;
  peak: number; // highest close since entry, 0 when flat
  entry: number; // fill price of the current position, 0 when flat
  lastBuyT: number; // t of the line where the last buy filled
  seen: number; // candles seen for this asset, never capped
  lastExitSeen: number; // seen count when the last exit was decided, -1 if none
}

const views = new Map<string, AssetView>();

/** The bot's own BTC balance in pBTC; falls at buy fills, rises at sell fills. */
let btc = START_PBTC;

function view(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = {
      closes: [],
      emaFast: null,
      emaSlow: null,
      qty: 0n,
      latestClose: 0n,
      pending: null,
      peak: 0,
      entry: 0,
      lastBuyT: -1,
      seen: 0,
      lastExitSeen: -1,
    };
    views.set(asset, v);
  }
  return v;
}

/** Total holdings E: BTC plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const v of views.values()) {
    if (v.qty > 0n) e += valueOf(v.qty, v.latestClose);
  }
  return e;
}

/** Spend already promised to buys still waiting to fill. */
function pendingBuySpend(): bigint {
  let s = 0n;
  for (const v of views.values()) {
    if (v.pending !== null && v.pending.side === 'buy') s += v.pending.amount;
  }
  return s;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and a
 * last line with no newline is yielded too. Each is answered before the next
 * is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/**
 * The decision for one candle line. A line it cannot read (never sent by the
 * replay: not JSON, a price that is not a U64 decimal of at most 20 digits)
 * is answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const tt = t as number;
  const openB = BigInt(open);
  const closeB = BigInt(close);
  const closeF = Number(close);
  const v = view(asset as string);

  // Settle the order decided on this asset's previous line: it filled at
  // this candle's open when this is the very next step, and was rejected
  // (no candle at the next step) when this line is later than that.
  if (v.pending !== null) {
    const p = v.pending;
    v.pending = null;
    if (tt === p.t + STEP_MS) {
      if (p.side === 'buy') {
        const q = (afterFee(p.amount) * QTY_PER_UNIT) / openB;
        if (q > 0n) {
          btc -= p.amount;
          v.qty += q;
          if (v.entry === 0) v.entry = Number(open);
          if (Number(open) > v.peak) v.peak = Number(open);
          v.lastBuyT = tt;
        }
        // A buy whose quantity floors to 0 is rejected at the fill and takes no BTC.
      } else {
        const gross = valueOf(p.amount, openB);
        btc += afterFee(gross);
        v.qty -= p.amount;
        if (v.qty === 0n) {
          v.entry = 0;
          v.peak = 0;
        }
      }
    }
  }

  v.latestClose = closeB;
  v.closes.push(closeF);
  if (v.closes.length > 100) v.closes.shift();
  v.seen += 1;
  const n = v.closes.length;
  const aF = 2 / (FAST_SPAN + 1);
  const aS = 2 / (SLOW_SPAN + 1);
  v.emaFast = v.emaFast === null ? closeF : aF * closeF + (1 - aF) * v.emaFast;
  v.emaSlow = v.emaSlow === null ? closeF : aS * closeF + (1 - aS) * v.emaSlow;

  const e = equity();
  const holding = v.qty > 0n;
  if (holding && closeF > v.peak) v.peak = closeF;

  // --- Exits first: a trend break or a trailing stop sells the whole position. ---
  if (holding) {
    const trendBroken = v.emaSlow !== null && closeF < v.emaSlow;
    const stoppedOut = v.peak > 0 && closeF < v.peak * (1 - TRAIL);
    if (trendBroken || stoppedOut) {
      const want = e; // sell 100% of total holdings
      let q = (want * QTY_PER_UNIT) / closeB;
      if (q > v.qty) q = v.qty;
      v.pending = { side: 'sell', amount: q, t: tt };
      v.lastExitSeen = v.seen;
      return '{"action":"sell","pct":100}\n';
    }
  }

  // --- Entries: only on a confirmed multi-candle trend, never late in a window. ---
  if (NO_BUY_AFTER_MS.some((cut) => tt >= cut)) return HOLD;
  // Entries need a full slow-EMA warmup and a full regime lookback: the
  // closes array is capped at 100, so the lookback uses the uncapped count.
  if (v.seen >= SLOW_SPAN + 1 && v.seen > REGIME_N && v.emaFast !== null && v.emaSlow !== null) {
    const uptrend = v.emaFast > v.emaSlow;
    const ret12 = closeF / v.closes[n - 13] - 1;
    const regime = closeF / v.closes[n - REGIME_N - 1] - 1;
    const cooled = v.seen - v.lastExitSeen >= COOLDOWN;
    if (uptrend && ret12 > ENTRY_RET_12 && regime > REGIME_MIN && cooled) {
      const free = btc - pendingBuySpend();
      if (!holding) {
        const want = (e * BigInt(BUY_PCT)) / 100n;
        if (want <= free) {
          v.pending = { side: 'buy', amount: want, t: tt };
          return `{"action":"buy","pct":${BUY_PCT}}\n`;
        }
      } else {
        const posVal = valueOf(v.qty, closeB);
        const posPct = Number((posVal * 100n) / e);
        const confirmed = closeF >= v.entry * (1 + SCALE_GAP);
        const spaced = tt - v.lastBuyT >= SCALE_MIN_STEPS * STEP_MS;
        if (posPct < MAX_ASSET_PCT && confirmed && spaced) {
          const want = (e * BigInt(SCALE_PCT)) / 100n;
          if (want <= free) {
            v.pending = { side: 'buy', amount: want, t: tt };
            return `{"action":"buy","pct":${SCALE_PCT}}\n`;
          }
        }
      }
    }
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
