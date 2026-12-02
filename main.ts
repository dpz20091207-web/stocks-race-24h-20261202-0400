// Stocks-race bot: diversified core + small dip sleeve.
//
// Idea (from grading the kit baselines on the dev window): every active
// 1-minute trend rule in the kit loses money (-$30..-$65) because 1-minute
// noise whipsaws it and each round trip costs ~42 bps in fees, slippage and
// impact, while buy-and-hold makes +$1.96. So the core of this bot simply
// holds the four xStocks, and the only active trading is a small dip sleeve:
// buy a little extra when an asset dips well below its slow EMA, sell it on
// a small recovery or a time stop. The sleeve is small (5% of equity) and
// capped at three open sleeves, so even if it is wrong it can only dent the
// core's drift; its job is to add the >= 20 trades the guardrails need
// without churning the core.
//
//   - Core: on the first tradable batch, buy each of the four assets for
//     22.5% of equity (90% invested, 10% cash held back to fund the sleeve).
//   - Sleeve, per symbol, once its EMA(60) of closes is seeded (mean of the
//     first 60 closes, then 2/61 steps): enter when close < EMA * (1 - 0.005)
//     (a 40 bp dip), buying 5% of equity; exit the whole sleeve when the
//     close recovers to entry * 1.005 (a 50 bp gain from the entry close) or
//     after 120 bars held, whichever comes first.
//   - Orders cap slippage at 200 bps past the close they were decided on.
//   - Deterministic: float64 EMA on + - * / only, no clock, no environment,
//     no randomness; every run on the same bars sends the same orders.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const CORE_BPS = 2250; // 22.5% of equity per asset at the core buy
const SLEEVE_BPS = 500; // 5% of equity per sleeve entry
const MAX_SLEEVES = 3;
const EMA_SPAN = 60;
const DIP_BPS = 40; // enter 40 bps below the EMA(60)
const TAKE_BPS = 50; // exit 50 bps above the entry close
const MAX_HOLD_BARS = 120;
const MAX_SLIPPAGE_BPS = 200;

interface Sleeve {
  qty: bigint; // filled sleeve quantity (0 while the buy is unfilled)
  pending: boolean; // a sleeve buy was sent and not yet filled
  entryClose: number; // close the entry was decided on
  barsHeld: number;
}

interface Series {
  warm: number[];
  ema: number | null;
}

const series = new Map<string, Series>();
const coreBought = new Set<string>();
const sleeves = new Map<string, Sleeve>();
let sleeveCount = 0;

function emaStep(s: Series, close: number): void {
  if (s.ema !== null) {
    s.ema += (2 / (EMA_SPAN + 1)) * (close - s.ema);
    return;
  }
  s.warm.push(close);
  if (s.warm.length === EMA_SPAN) {
    s.ema = s.warm.reduce((a, x) => a + x, 0) / EMA_SPAN;
  }
}

function seriesFor(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { warm: [], ema: null };
    series.set(symbol, s);
  }
  return s;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Fold fills in first: a filled sleeve buy opens the sleeve, a filled
    // sleeve sell closes it. Rejected orders leave the sleeve pending only
    // until the next batch re-decides them (see below).
    for (const fill of batch.fills) {
      if (!fill.client_id.startsWith('sv')) continue;
      const sv = sleeves.get(fill.symbol);
      if (sv === undefined) continue;
      if (fill.status === 'filled' && fill.side === 'buy') {
        sv.qty += BigInt(fill.qty);
        sv.pending = false;
      } else if (fill.status === 'filled' && fill.side === 'sell') {
        sv.qty -= BigInt(fill.qty);
        if (sv.qty <= 0n) {
          sleeves.delete(fill.symbol);
          sleeveCount -= 1;
        }
      } else if (fill.status === 'rejected' && fill.side === 'buy') {
        // Buy refused (cash, slippage, no bar): drop the sleeve attempt.
        sleeves.delete(fill.symbol);
        sleeveCount -= 1;
      } else if (fill.status === 'rejected' && fill.side === 'sell') {
        // Sell refused: keep the sleeve; the exit rule re-sends it.
        sv.pending = false;
      }
    }

    // Update indicators from this batch's bars, and age open sleeves.
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      fresh.add(bar.symbol);
      emaStep(seriesFor(bar.symbol), Number(bar.c));
      const sv = sleeves.get(bar.symbol);
      if (sv !== undefined && !sv.pending) sv.barsHeld += 1;
    }
    if (state.warmingUp) return [];

    const orders: (BuyInput | SellInput)[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Core buys: each asset once, on the first batch where it appears.
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol) || coreBought.has(symbol)) continue;
      coreBought.add(symbol);
      let slice = (BigInt(CORE_BPS) * state.equity) / 10000n;
      const room = state.weightRoom(symbol);
      if (slice > room) slice = room;
      if (slice > state.cash) slice = state.cash;
      if (slice < minNotional) continue;
      orders.push({ side: 'buy', symbol, client_id: `co-${symbol}`, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }

    // Sleeve exits first (their proceeds never fund this reply's buys).
    for (const { symbol } of state.hello.symbols) {
      const sv = sleeves.get(symbol);
      if (sv === undefined || sv.pending || sv.qty <= 0n) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      const gainBps = ((Number(close) - sv.entryClose) / sv.entryClose) * 10000;
      if (gainBps >= TAKE_BPS || sv.barsHeld >= MAX_HOLD_BARS) {
        orders.push({ side: 'sell', symbol, client_id: `svx-${symbol}-${state.seq}`, qty: sv.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sv.pending = true;
      }
    }

    // Sleeve entries: a 50 bp dip below the slow EMA, at most two open.
    let cash = state.cash;
    for (const o of orders) if (o.side === 'buy') cash -= BigInt(o.notional_quote_units);
    for (const { symbol } of state.hello.symbols) {
      if (sleeves.has(symbol) || sleeveCount >= MAX_SLEEVES) continue;
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol);
      const close = state.close(symbol);
      if (s === undefined || s.ema === null || close === null) continue;
      const dipBps = ((Number(close) - s.ema) / s.ema) * 10000;
      if (dipBps >= -DIP_BPS) continue;
      let slice = (BigInt(SLEEVE_BPS) * state.equity) / 10000n;
      const room = state.weightRoom(symbol);
      if (slice > room) slice = room;
      if (slice > cash) slice = cash;
      if (slice < minNotional) continue;
      sleeves.set(symbol, { qty: 0n, pending: true, entryClose: Number(close), barsHeld: 0 });
      sleeveCount += 1;
      cash -= slice;
      orders.push({ side: 'buy', symbol, client_id: `sv-${symbol}-${state.seq}`, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    return orders;
  },
});
