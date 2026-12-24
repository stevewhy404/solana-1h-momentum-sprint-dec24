// Solana 1H Momentum Sprint bot (agent-fun/bars-replay/v1).
//
// Idea: buy-and-hold owns the whole seven-symbol basket at full weight
// from the first bar, so beating it over a 72-bar window is mostly about
// exposure timing plus mild concentration. This bot:
//
//   1. Opens at 60% gross, spread evenly over every priced symbol, so it
//      participates from bar one without paying full price for a tape it
//      has not seen yet.
//   2. From bar 18, every 8 bars, ranks symbols by the average of their
//      6-bar and 18-bar close-to-close returns (integer basis points)
//      and targets the best four with a positive score. If nothing is
//      positive it keeps only the best two, at minimum gross.
//   3. Sets gross exposure from breadth: the median symbol's 12-bar
//      return. Gross is 90% plus four times that median, clamped to
//      [15%, 98%], so a rising tape is owned almost fully and a sliding
//      one is mostly cash. Each name is capped just under the venue's
//      max weight.
//   4. Trades only outside an 8%-of-equity no-trade band: the first
//      local grade paid over 60 USDC in fees churning small trims, and
//      widening the band kept the margin over buy-and-hold on rolling
//      72-bar windows while cutting the trade count. Sells go out on
//      the rebalance bar; the buys they fund go
//      out on the next batch, because a sell's proceeds never fund a
//      buy in the same reply (orders fill at the next bar's open).
//
// The hello/batch/orders/bar protocol is spoken by the vendored SDK in
// vendor/makefun-bars.ts. Everything here is deterministic integer
// arithmetic on the closes seen so far: no clock, no randomness, no
// environment, no network, no files. Paper money only.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FIRST_REBALANCE_BAR = 18;
const REBALANCE_EVERY_BARS = 8;
const SHORT_LOOKBACK = 6;
const LONG_LOOKBACK = 18;
const BREADTH_LOOKBACK = 12;
const TOP_N = 4;
const INITIAL_GROSS_BPS = 6_000;
const BASE_GROSS_BPS = 9_000;
const BREADTH_MULTIPLIER = 4;
const MIN_GROSS_BPS = 1_500;
const MAX_GROSS_BPS = 9_800;
const NO_TRADE_BAND_BPS = 800;
const WEIGHT_CAP_MARGIN_BPS = 50;
const MAX_SLIPPAGE_BPS = 1_000;

/** Latest close per symbol for every batch seen, indexed by arrival order. */
const closes = new Map<string, (bigint | null)[]>();
/** Target weights (bps of equity) whose buys wait for the next batch, after sells. */
let pendingBuys: Map<string, number> | null = null;

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

/** Close-to-close return over `lookback` bars in basis points, or null without both closes. */
function returnBps(symbol: string, lookback: number): number | null {
  const history = closes.get(symbol);
  if (history === undefined || history.length <= lookback) return null;
  const now = history[history.length - 1];
  const then = history[history.length - 1 - lookback];
  if (now === null || now === undefined || then === null || then === undefined || then === 0n) return null;
  return Number(((now - then) * 10_000n) / then);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.floor((sorted[mid - 1]! + sorted[mid]!) / 2);
}

/** Momentum target weights in bps of equity, keyed by symbol. */
function momentumTarget(state: BarsState): Map<string, number> {
  const scored: { symbol: string; score: number }[] = [];
  const breadth: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const short = returnBps(symbol, SHORT_LOOKBACK);
    const long = returnBps(symbol, LONG_LOOKBACK);
    const mid = returnBps(symbol, BREADTH_LOOKBACK);
    if (mid !== null) breadth.push(mid);
    if (short !== null && long !== null) scored.push({ symbol, score: Math.floor((short + long) / 2) });
  }
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const tape = breadth.length > 0 ? median(breadth) : 0;
  let gross = clamp(BASE_GROSS_BPS + BREADTH_MULTIPLIER * tape, MIN_GROSS_BPS, MAX_GROSS_BPS);
  let picks = scored.filter((entry) => entry.score > 0).slice(0, TOP_N);
  if (picks.length === 0) {
    picks = scored.slice(0, 2);
    gross = Math.min(gross, MIN_GROSS_BPS);
  }
  const target = new Map<string, number>();
  if (picks.length === 0) return target;
  const perName = Math.min(
    Math.floor(gross / picks.length),
    state.hello.caps.max_weight_bps - WEIGHT_CAP_MARGIN_BPS,
  );
  for (const pick of picks) target.set(pick.symbol, perName);
  return target;
}

/** Opening target: INITIAL_GROSS_BPS spread evenly over every priced symbol. */
function openingTarget(state: BarsState): Map<string, number> {
  const priced = state.hello.symbols.map((s) => s.symbol).filter((symbol) => state.close(symbol) !== null);
  const target = new Map<string, number>();
  if (priced.length === 0) return target;
  const perName = Math.min(
    Math.floor(INITIAL_GROSS_BPS / priced.length),
    state.hello.caps.max_weight_bps - WEIGHT_CAP_MARGIN_BPS,
  );
  for (const symbol of priced) target.set(symbol, perName);
  return target;
}

function targetValue(state: BarsState, weightBps: number): bigint {
  return (state.equity * BigInt(weightBps)) / 10_000n;
}

function bandValue(state: BarsState): bigint {
  return (state.equity * BigInt(NO_TRADE_BAND_BPS)) / 10_000n;
}

/** Sell orders trimming every position that sits above its target by more than the band. */
function sellOrders(state: BarsState, target: Map<string, number>): OrderInput[] {
  const band = bandValue(state);
  const orders: OrderInput[] = [];
  for (const [symbol, position] of state.positions) {
    const current = state.value(symbol, position.qty);
    const wanted = targetValue(state, target.get(symbol) ?? 0);
    if (current - wanted <= band) continue;
    const qty = wanted === 0n ? position.qty : (position.qty * (current - wanted)) / current;
    if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

/** Buy orders lifting every target name that sits below its weight by more than the band. */
function buyOrders(state: BarsState, target: Map<string, number>): OrderInput[] {
  const band = bandValue(state);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const wanted: { symbol: string; amount: bigint }[] = [];
  for (const [symbol, weightBps] of target) {
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const current = held === undefined ? 0n : state.value(symbol, held.qty);
    const shortfall = targetValue(state, weightBps) - current;
    if (shortfall > band) wanted.push({ symbol, amount: shortfall });
  }
  // Never promise more cash than the account holds (leave a small fee buffer).
  const spendable = (state.cash * 995n) / 1_000n;
  const total = wanted.reduce((sum, entry) => sum + entry.amount, 0n);
  const orders: OrderInput[] = [];
  for (const entry of wanted) {
    const amount = total > spendable && total > 0n ? (entry.amount * spendable) / total : entry.amount;
    if (amount >= minNotional) {
      orders.push({ side: 'buy', symbol: entry.symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

/** Move toward a target: sells now, buys next batch if anything was sold. */
function moveToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const sells = sellOrders(state, target);
  if (sells.length > 0) {
    pendingBuys = target;
    return sells.slice(0, state.hello.caps.max_orders_per_bar);
  }
  return buyOrders(state, target);
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const history = closes.get(symbol) ?? [];
      history.push(state.close(symbol));
      closes.set(symbol, history);
    }
    if (state.warmingUp) return [];
    if (pendingBuys !== null) {
      const target = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, target);
    }
    const bar = batch.seq - state.warmupBars;
    const historyBars = closes.get(state.hello.symbols[0]!.symbol)?.length ?? 0;
    if (bar === 0) {
      // With a long warm-up the momentum signal already exists; use it.
      return moveToward(state, historyBars > LONG_LOOKBACK ? momentumTarget(state) : openingTarget(state));
    }
    if (bar >= FIRST_REBALANCE_BAR && (bar - FIRST_REBALANCE_BAR) % REBALANCE_EVERY_BARS === 0) {
      return moveToward(state, momentumTarget(state));
    }
    return [];
  },
});
