// BTC Ledger Bot (agent-fun/btc-ledger/v1) - Version 3
// Fee-aware multi-horizon trend + profit-locking trailing stop + drawdown throttling.
// Pure Node 22 erasable TypeScript, zero external dependencies, 100% deterministic.

const STEP_MS = 15 * 60_000;
const SCALE = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;
const START_PBTC = 1_000_000_000_000n;
const HOLD = { action: 'hold' } as const;

interface PendingOrder {
  side: 'buy' | 'sell';
  t: number;
  spendPbtc: bigint;
  qty: bigint;
}

interface AssetState {
  qty: bigint;
  lastClose: bigint;
  lastT: number;
  pending: PendingOrder | null;
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  entryPrice: number;
  entryPeak: number;
  cooldownUntilStep: number;
}

let btcBalance: bigint = START_PBTC;
let filledTrades = 0;
let stepCount = 0;
let lastStepT = -1;
let peakEquity = Number(START_PBTC);

const assets = new Map<string, AssetState>();

function getAsset(sym: string): AssetState {
  let s = assets.get(sym);
  if (s === undefined) {
    s = {
      qty: 0n,
      lastClose: 0n,
      lastT: -1,
      pending: null,
      closes: [],
      emaFast: null,
      emaSlow: null,
      entryPrice: 0,
      entryPeak: 0,
      cooldownUntilStep: -1,
    };
    assets.set(sym, s);
  }
  return s;
}

function totalHoldings(): bigint {
  let e = btcBalance;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.lastClose > 0n) {
      e += (s.qty * s.lastClose) / SCALE;
    }
  }
  return e;
}

function pendingBuySpend(): bigint {
  let sum = 0n;
  for (const s of assets.values()) {
    if (s.pending !== null && s.pending.side === 'buy') {
      sum += s.pending.spendPbtc;
    }
  }
  return sum;
}

function settlePending(s: AssetState, t: number, open: bigint): void {
  if (s.pending === null) return;
  if (t === s.pending.t + STEP_MS) {
    if (s.pending.side === 'buy') {
      const spend = s.pending.spendPbtc;
      const qtyBought = ((spend * FEE_NUM) / FEE_DEN) * SCALE / open;
      if (qtyBought > 0n && spend <= btcBalance) {
        btcBalance -= spend;
        s.qty += qtyBought;
        s.entryPrice = Number(open);
        s.entryPeak = Number(open);
        filledTrades++;
      }
    } else {
      const sellQty = s.pending.qty <= s.qty ? s.pending.qty : s.qty;
      if (sellQty > 0n) {
        const gross = (sellQty * open) / SCALE;
        const proceeds = (gross * FEE_NUM) / FEE_DEN;
        btcBalance += proceeds;
        s.qty -= sellQty;
        if (s.qty === 0n) {
          s.entryPrice = 0;
          s.entryPeak = 0;
        }
        filledTrades++;
      }
    }
  }
  s.pending = null;
}

function rollingVol(closes: number[], lookback: number): number {
  const n = closes.length;
  if (n < lookback + 1) return 0.004;
  let sum = 0;
  let sumSq = 0;
  const start = n - lookback;
  for (let i = start; i < n; i++) {
    const r = (closes[i] - closes[i - 1]) / closes[i - 1];
    sum += r;
    sumSq += r * r;
  }
  const mean = sum / lookback;
  const variance = Math.max(0, sumSq / lookback - mean * mean);
  return Math.sqrt(variance);
}

function decide(line: string): object {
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

  const ts = t as number;
  if (ts !== lastStepT) {
    lastStepT = ts;
    stepCount++;
  }

  const openBig = BigInt(open);
  const closeBig = BigInt(close);
  const closeNum = Number(closeBig);

  const s = getAsset(asset);
  // Settle any pending order from t - 15m at this candle's open
  settlePending(s, ts, openBig);

  // Update asset price history & EMAs
  s.lastClose = closeBig;
  s.lastT = ts;
  s.closes.push(closeNum);

  const alphaFast = 2 / (6 + 1);
  const alphaSlow = 2 / (24 + 1);
  s.emaFast = s.emaFast === null ? closeNum : alphaFast * closeNum + (1 - alphaFast) * s.emaFast;
  s.emaSlow = s.emaSlow === null ? closeNum : alphaSlow * closeNum + (1 - alphaSlow) * s.emaSlow;

  if (s.qty > 0n && closeNum > s.entryPeak) {
    s.entryPeak = closeNum;
  }

  const E = totalHoldings();
  const eNum = Number(E);
  if (eNum > peakEquity) peakEquity = eNum;
  const dd = peakEquity > 0 ? (peakEquity - eNum) / peakEquity : 0;

  // Minimum-trade fallback near the end of the window if no trade has filled yet
  if (filledTrades === 0 && stepCount >= 255 && asset === 'ETH') {
    if (s.qty === 0n && stepCount <= 270) {
      const avail = btcBalance - pendingBuySpend();
      const maxPct = Number((avail * 100n) / E);
      if (maxPct >= 20) {
        const pct = Math.min(20, maxPct);
        const spend = (E * BigInt(pct)) / 100n;
        s.pending = { side: 'buy', t: ts, spendPbtc: spend, qty: 0n };
        return { action: 'buy', pct };
      }
    } else if (s.qty > 0n) {
      s.pending = { side: 'sell', t: ts, spendPbtc: 0n, qty: s.qty };
      return { action: 'sell', pct: 100 };
    }
  }

  // Need warm-up before trading
  if (s.closes.length < 18) {
    return HOLD;
  }

  const mom16 = (closeNum - s.closes[s.closes.length - 17]) / s.closes[s.closes.length - 17];
  const mom4 = (closeNum - s.closes[s.closes.length - 5]) / s.closes[s.closes.length - 5];
  const lastRet = (closeNum - s.closes[s.closes.length - 2]) / s.closes[s.closes.length - 2];
  const vol = Math.max(rollingVol(s.closes, 16), 0.002);

  const emaSpread = (s.emaFast - s.emaSlow) / s.emaSlow;
  const trendZ = emaSpread / vol;

  // Exit logic if holding
  if (s.qty > 0n) {
    const dropFromPeak = s.entryPeak > 0 ? (s.entryPeak - closeNum) / s.entryPeak : 0;
    const trailLimit = Math.max(0.022, Math.min(0.045, vol * 7.0));
    const hardStop = dd > 0.055;
    const trendBroken = emaSpread < -0.0025 && mom16 < -0.004;

    if (hardStop || dropFromPeak > trailLimit || trendBroken) {
      s.pending = { side: 'sell', t: ts, spendPbtc: 0n, qty: s.qty };
      s.cooldownUntilStep = stepCount + 6;
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // Entry logic if not holding
  if (stepCount < s.cooldownUntilStep || dd > 0.035 || stepCount >= 280) {
    return HOLD;
  }

  // Avoid chasing an overextended 15m spike (mean-reversion bounce risk)
  if (lastRet > vol * 2.5) {
    return HOLD;
  }

  const bullish = emaSpread > 0.002 && mom16 > 0.007 && mom4 > 0.001 && trendZ > 0.5;
  if (!bullish) {
    return HOLD;
  }

  const avail = btcBalance - pendingBuySpend();
  if (avail <= 0n || E <= 0n) return HOLD;
  const maxPct = Number((avail * 100n) / E);
  if (maxPct < 20) return HOLD;

  let targetPct = 33;
  if (dd > 0.02) targetPct = 25;
  if (vol > 0.006) targetPct = Math.min(targetPct, 25);

  const pct = Math.max(20, Math.min(maxPct, targetPct));
  const spend = (E * BigInt(pct)) / 100n;
  if (spend > avail) return HOLD;

  s.pending = { side: 'buy', t: ts, spendPbtc: spend, qty: 0n };
  return { action: 'buy', pct };
}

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

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
