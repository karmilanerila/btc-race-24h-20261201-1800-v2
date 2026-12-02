// cbBTC 24H race bot V2 — dual-regime momentum + flush mean-reversion.
// Strategy (from the design brief, implemented fresh here):
//   Trend leg: EMA(9) > EMA(21) with EMA(21) rising over 3 bars, RSI(14) in
//   50-68 and rising, ATR(14)/close above 0.0006 (volatility filter that
//   keeps entries out of flat chop).
//   Dip leg: previous close below Bollinger(20, 2.2) lower band, RSI(14) <= 28,
//   current bar green (close > open) — buy the flush bounce, not the knife.
//   Risk: max 1 open position, 35% of cash per entry (12% when the pacer
//   runs), stop -1.0%, break-even stop +0.15% once peak reaches +0.85%,
//   trailing 0.45% once peak reaches +1.5%, 5-bar cooldown after a losing
//   exit, entries stop at 18% drawdown once 20 trades are done. No time
//   exit: a position rides until its stop or trail fires.
//   Smart pacer: when the bars left are fewer than 35 per trade still needed
//   to reach 20, loosen RSI to 45-72 (dip RSI <= 34) and shrink size to 12%.
// Costs (kit RULES.txt): pool fee 4 bps per fill, modelled slippage 2 bps,
// constant-product impact vs the bar's open depth. A round trip at 35% size
// costs roughly 18 bps, so every entry must catch a move bigger than that.
// Guardrails (kit): >= 1 trade and max drawdown <= 25% on the race window.
// The dev gate needs net PnL > 0 on the dev window to race at all.
//
// Causal only: every indicator reads closes up to and including the current
// bar. No clock, no environment, no randomness — two runs on the same data
// produce the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// Both windows of this competition are 1,440 one-minute bars (RULES.txt).
const TOTAL_BARS = 1440;
const WARMUP_BARS = 25;
const SIZE_BPS = 3500; // 35% of cash per entry
const PACER_SIZE_BPS = 1200; // 12% of cash when the pacer runs
const STOP_BPS = 100; // -1.0% initial stop
const BEP_AT_BPS = 85; // +0.85% peak -> break-even stop
const BEP_LOCK_BPS = 15; // break-even stop locks +0.15%
const TRAIL_AT_BPS = 150; // +1.5% peak -> trailing stop
const TRAIL_BPS = 45; // 0.45% trailing distance
const COOLDOWN_BARS = 5;
const CB_DD_BPS = 1800; // 18% drawdown circuit breaker
const CB_AFTER_TRADES = 20;
const TARGET_TRADES = 20;
const ATR_MIN = 0.0006;
const RSI_LO = 50;
const RSI_HI = 68;
const PACER_RSI_LO = 45;
const PACER_RSI_HI = 72;
const DIP_RSI = 28;
const PACER_DIP_RSI = 34;
const MAX_SLIP_BPS = 100;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in quote units

// ---- running indicator state (causal, updated once per bar) ----
const closes: number[] = [];
let ema9 = 0;
let ema21 = 0;
const ema21Hist: number[] = [];
let rsiPrev = 50;
let rsiAvgGain = 0;
let rsiAvgLoss = 0;
let atr = 0;

// ---- position / account state ----
let entryPrice = 0; // fill price of the open position (0 when flat)
let peakPrice = 0; // highest high since entry
let peakEquity = 1000; // USDC, updated on every bar's close mark
let completedTrades = 0;
let cooldownUntil = -1;
let barsSeen = 0;

function updateIndicators(o: number, h: number, l: number, c: number): { rsi: number; rsiPrev: number; atrRatio: number; bbLower: number | null } {
  const prevClose = closes.length > 0 ? closes[closes.length - 1] : c;
  const prevRsi = rsiPrev;
  closes.push(c);
  if (closes.length === 1) {
    ema9 = c;
    ema21 = c;
  } else {
    ema9 = c * (2 / 10) + ema9 * (1 - 2 / 10);
    ema21 = c * (2 / 22) + ema21 * (1 - 2 / 22);
  }
  ema21Hist.push(ema21);
  // Wilder RSI(14)
  let rsi = 50;
  if (closes.length >= 2) {
    const ch = c - prevClose;
    const g = Math.max(ch, 0);
    const lo = Math.max(-ch, 0);
    if (closes.length === 2) {
      rsiAvgGain = g;
      rsiAvgLoss = lo;
    } else {
      rsiAvgGain = (rsiAvgGain * 13 + g) / 14;
      rsiAvgLoss = (rsiAvgLoss * 13 + lo) / 14;
    }
    rsi = rsiAvgLoss > 0 ? 100 - 100 / (1 + rsiAvgGain / rsiAvgLoss) : 100;
  }
  // Wilder ATR(14)
  if (closes.length >= 2) {
    const tr = Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose));
    atr = atr === 0 ? tr : (atr * 13 + tr) / 14;
  }
  // Bollinger(20, 2.2) lower band, population std
  let bbLower: number | null = null;
  if (closes.length >= 20) {
    const w = closes.slice(-20);
    const m = w.reduce((a, b) => a + b, 0) / 20;
    const sd = Math.sqrt(w.reduce((a, b) => a + (b - m) * (b - m), 0) / 20);
    bbLower = m - 2.2 * sd;
  }
  const out = { rsi, rsiPrev: prevRsi, atrRatio: c > 0 ? atr / c : 0, bbLower };
  rsiPrev = rsi;
  return out;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  // Fills of the orders decided on the previous batch land here first.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled' || fill.symbol !== SYMBOL) continue;
    const price = Number(fill.price);
    if (fill.side === 'buy') {
      entryPrice = price;
      peakPrice = price;
    } else if (fill.side === 'sell') {
      completedTrades += 1;
      if (entryPrice > 0 && price < entryPrice) cooldownUntil = state.seq + COOLDOWN_BARS;
      entryPrice = 0;
      peakPrice = 0;
    }
  }
  const o = Number(bar.o);
  const h = Number(bar.h);
  const l = Number(bar.l);
  const c = Number(bar.c);
  barsSeen += 1;
  const ind = updateIndicators(o, h, l, c);
  // Mark equity at this close and track the drawdown from the peak.
  const equityUsd = Number(state.equity) / 1e6;
  if (equityUsd > peakEquity) peakEquity = equityUsd;
  const ddBps = ((peakEquity - equityUsd) / peakEquity) * 10000;
  if (state.warmingUp) return [];
  if (barsSeen < WARMUP_BARS) return [];

  const held = state.positions.get(SYMBOL);
  const qty = held !== undefined ? BigInt(held.qty) : 0n;

  // ---- manage the open position ----
  if (qty > 0n && entryPrice > 0) {
    if (h > peakPrice) peakPrice = h;
    const peakPnlBps = ((peakPrice - entryPrice) / entryPrice) * 10000;
    let stop = entryPrice * (1 - STOP_BPS / 10000);
    if (peakPnlBps >= TRAIL_AT_BPS) {
      stop = Math.max(stop, peakPrice * (1 - TRAIL_BPS / 10000));
    } else if (peakPnlBps >= BEP_AT_BPS) {
      stop = Math.max(stop, entryPrice * (1 + BEP_LOCK_BPS / 10000));
    }
    if (l <= stop) {
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP_BPS }];
    }
    return [];
  }

  // ---- flat: decide whether to enter ----
  if (state.seq < cooldownUntil) return [];
  if (ddBps >= CB_DD_BPS && completedTrades >= CB_AFTER_TRADES) return [];
  // No new position in the final two batches: an order decided on the last
  // batch is rejected anyway, and a fill on the final open would only pay
  // flatten costs for one bar of exposure.
  if (barsSeen >= TOTAL_BARS - 2) return [];
  const barsRemaining = TOTAL_BARS - barsSeen;
  const tradesNeeded = Math.max(0, TARGET_TRADES - completedTrades);
  const pacer = tradesNeeded > 0 && barsRemaining < tradesNeeded * 35;
  const rsiLo = pacer ? PACER_RSI_LO : RSI_LO;
  const rsiHi = pacer ? PACER_RSI_HI : RSI_HI;
  const ema21ThreeAgo = ema21Hist.length >= 4 ? ema21Hist[ema21Hist.length - 4] : ema21;
  const trend =
    ema9 > ema21 &&
    ema21 > ema21ThreeAgo &&
    ind.rsi >= rsiLo &&
    ind.rsi <= rsiHi &&
    ind.rsi > ind.rsiPrev &&
    ind.atrRatio > ATR_MIN;
  const dip =
    ind.bbLower !== null &&
    closes.length >= 2 &&
    closes[closes.length - 2] < ind.bbLower &&
    ind.rsi <= (pacer ? PACER_DIP_RSI : DIP_RSI) &&
    c > o;
  if (!trend && !dip) return [];
  const sizeBps = pacer ? PACER_SIZE_BPS : SIZE_BPS;
  let spend = (state.cash * BigInt(sizeBps)) / 10000n;
  // Never exceed the position cap: the most a buy may spend under the
  // 100%-of-equity weight room, after the position already held.
  const room = state.weightRoom(SYMBOL);
  if (spend > room) spend = room;
  if (spend < MIN_NOTIONAL) return [];
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS }];
}

await runBars({ onBatch });
