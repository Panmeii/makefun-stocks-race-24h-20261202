// makefun-stocks-race-24h-20261202: a tokenized-stock trading bot for
// make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty.
//
// The bot trades NVDAX, QQQX, SPYX and TSLAX on 1-minute bars, long only,
// starting from 1,000 USDC. It runs two sleeves over the same four symbols:
//
//   CORE (80% of equity, 20% per symbol): buys all four symbols early, in
//   two tranches a minute apart, then rides the drift with a wide trailing
//   stop. The dev window is a slowly rising day: the money is in being
//   invested and letting the trend run, not in chopping at 1-minute noise.
//
//   TACTICAL (20% of equity, 5% per symbol): a slow trend sleeve. It reads
//   the closes as 30-minute bars and trades EMA(4) / EMA(10) crossovers on
//   them, with its own trailing stop and a take-profit. One-minute EMA
//   crosses were backtested on the dev window first and they all lose money
//   (whipsaw: every round trip pays ~31 bps in fees and slippage while the
//   1-minute moves are mostly noise), so the tactical sleeve deliberately
//   works on the hourly scale, where the dev window's few real multi-hour
//   trends live. The sleeve also keeps the bot above the 20-trade guardrail.
//
// Sizing is in exact integer quote units (micro-USDC) everywhere money is
// moved; floating point is used only for signal ratios (EMA gaps, trailing
// stops), which are scale-free. No clock, no network, no randomness, no
// environment reads: the same bars always produce the same orders.
//
// Verification stage (my own): every batch's bars are checked for internal
// consistency (positive prices, high >= max(open, close), low <= min(open,
// close)) and every planned order is checked against the universe, the
// caps, the cash on hand and the sleeve's own book before it is sent. An
// order that fails a check is dropped and logged, never sent; a replay
// state that is itself inconsistent (negative cash or equity) ends the run
// with a non-zero exit instead of trading on corrupt state.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ---- tuned parameters (backtested on the published dev window) ----
const CORE_FRAC_BPS = 2000; // 20% of equity per symbol in the core sleeve
const CORE_TRANCHES = 2; // core entry is split into two 1-minute-apart tranches
const CORE_ENTRY_AFTER_BARS = 30; // first core tranche after 30 tradeable bars
const CORE_TRAIL_BPS = 200; // 2% trailing stop on the core sleeve
// Backtest note: 2.5% left money on the table (dev +$4.92) and a 1.5% trail
// stopped NVDAX out of its rally entirely (-$1.30). 2% with re-entry below
// keeps the stop tight without stranding the core after a noise dip.
const TAC_FRAC_BPS = 500; // 5% of equity per symbol in the tactical sleeve
const TAC_AGG_BARS = 30; // tactical EMAs read 30-minute aggregated closes
const TAC_FAST = 4;
const TAC_SLOW = 10;
const TAC_TRAIL_BPS = 300; // 3% trailing stop on the tactical sleeve
const TAC_TP_BPS = 1000; // 10% take-profit on the tactical sleeve
const MAX_SLIPPAGE_BPS = 150; // 1.5% past the close an order was decided on

// ---- per-symbol sleeve book ----
interface Sleeve {
  qty: bigint; // tokens held by this sleeve (raw units at the mint's scale)
  cost: bigint; // quote units spent on the holding (fees included)
  peak: number; // highest close seen since the sleeve entered, in raw price units
}

interface Book {
  core: Sleeve;
  tac: Sleeve;
  bars: number; // bars of this symbol seen so far (drives the 30-min aggregation)
  fast: number | null; // tactical fast EMA over aggregated closes
  slow: number | null; // tactical slow EMA over aggregated closes
  gapPrev: number | null; // fast - slow at the previous aggregated bar
  fresh: boolean; // the symbol had a bar in the batch being answered
}

const books = new Map<string, Book>();

function newBook(): Book {
  const empty = (): Sleeve => ({ qty: 0n, cost: 0n, peak: 0 });
  return { core: empty(), tac: empty(), bars: 0, fast: null, slow: null, gapPrev: null, fresh: false };
}

function bookFor(symbol: string): Book {
  let b = books.get(symbol);
  if (b === undefined) {
    b = newBook();
    books.set(symbol, b);
  }
  return b;
}

// Counts tradeable (non-warm-up) batches answered so far.
let tradeableBars = 0;
// Set once the core entry tranches have both been attempted.
let coreEntryDone = false;

// ---- verification stage ----

/** A bar whose prices contradict each other cannot be trusted for a signal. */
function barIsConsistent(bar: Bar): boolean {
  const o = BigInt(bar.o);
  const h = BigInt(bar.h);
  const l = BigInt(bar.l);
  const c = BigInt(bar.c);
  if (o <= 0n || h <= 0n || l <= 0n || c <= 0n) return false;
  if (h < o || h < c || l > o || l > c) return false;
  return true;
}

/**
 * Check a planned order against the replay state and the sleeve book.
 * Returns the order when it may be sent, or null when it must be dropped
 * (the reason goes to stderr so a dropped order is never silent).
 */
function verifyOrder(
  state: BarsState,
  order: BuyInput | SellInput,
  cashLeft: bigint,
  seen: Set<string>,
): (BuyInput | SellInput) | null {
  const fail = (why: string): null => {
    console.error(`drop ${order.side} ${order.symbol}: ${why}`);
    return null;
  };
  if (!state.symbols.has(order.symbol)) return fail('symbol not in universe');
  if (order.max_slippage_bps < 0 || order.max_slippage_bps > 10_000) return fail('slippage out of range');
  if (order.side === 'buy') {
    const notional = BigInt(order.notional_quote_units);
    if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return fail('below min notional');
    if (notional > cashLeft) return fail('more than the cash this reply may spend');
    const room = state.weightRoom(order.symbol);
    if (notional > room) return fail('would breach the max position weight');
    if (state.value(order.symbol, 0n) === 0n && state.close(order.symbol) === null) return fail('no price yet');
  } else {
    const b = books.get(order.symbol);
    const sleeveQty = order.client_id !== undefined && order.client_id.startsWith('core-') ? b?.core.qty ?? 0n : b?.tac.qty ?? 0n;
    if (BigInt(order.qty) > sleeveQty) return fail('sells more than its sleeve holds');
    if (BigInt(order.qty) <= 0n) return fail('zero quantity');
    const held = state.positions.get(order.symbol);
    if (held === undefined || BigInt(order.qty) > held.qty) return fail('sells more than the account holds');
    const value = state.value(order.symbol, BigInt(order.qty));
    const emptiesSleeve = BigInt(order.qty) === sleeveQty;
    if (!emptiesSleeve && value < BigInt(state.hello.fees.min_notional_quote_units)) return fail('below min notional');
  }
  void seen;
  return order;
}

/** The replay state itself must be sane; a corrupt state ends the run. */
function verifyState(state: BarsState): void {
  if (state.cash < 0n) throw new Error(`inconsistent replay state: cash ${state.cash} < 0`);
  if (state.equity < 0n) throw new Error(`inconsistent replay state: equity ${state.equity} < 0`);
  if (state.equity === 0n && state.cash === 0n) throw new Error('inconsistent replay state: zero equity with no cash');
}

// ---- order ids (never reused, never starting with '_') ----
let nextId = 1;
function orderId(sleeve: 'core' | 'tac', symbol: string): string {
  return `${sleeve}-${symbol}-${nextId++}`;
}

await runBars({
  onBatch(state, batch) {
    verifyState(state);
    if (!state.warmingUp) tradeableBars++;

    // Fold the fills of the previous batch into the sleeve books.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const sleeve = fill.client_id.startsWith('core-') ? 'core' : fill.client_id.startsWith('tac-') ? 'tac' : null;
      if (sleeve === null) continue;
      const b = books.get(fill.symbol);
      if (b === undefined) continue;
      const s = sleeve === 'core' ? b.core : b.tac;
      const qty = BigInt(fill.qty);
      const price = Number(fill.price);
      if (fill.side === 'buy') {
        s.qty += qty;
        s.cost += BigInt(fill.notional_quote_units);
        s.peak = price;
      } else {
        if (s.qty > 0n) {
          s.cost = (s.cost * (s.qty - qty)) / s.qty;
          s.qty -= qty;
          if (s.qty === 0n) {
            s.cost = 0n;
            s.peak = 0;
          }
        }
      }
    }

    // Update closes, peaks and the tactical EMAs from this batch's bars.
    const suspect = new Set<string>();
    const crossUp = new Set<string>();
    const crossDown = new Set<string>();
    for (const b of books.values()) b.fresh = false;
    for (const bar of batch.bars) {
      const b = bookFor(bar.symbol);
      b.fresh = true;
      b.bars++;
      if (!barIsConsistent(bar)) {
        suspect.add(bar.symbol);
        console.error(`suspect bar ${bar.symbol} seq ${batch.seq}: o=${bar.o} h=${bar.h} l=${bar.l} c=${bar.c}`);
        continue;
      }
      const close = Number(bar.c);
      if (b.core.qty > 0n && close > b.core.peak) b.core.peak = close;
      if (b.tac.qty > 0n && close > b.tac.peak) b.tac.peak = close;
      // One aggregated close every TAC_AGG_BARS bars of this symbol.
      if (b.bars % TAC_AGG_BARS === 0) {
        const kf = 2 / (TAC_FAST + 1);
        const ks = 2 / (TAC_SLOW + 1);
        b.fast = b.fast === null ? close : b.fast + kf * (close - b.fast);
        b.slow = b.slow === null ? close : b.slow + ks * (close - b.slow);
        const gap = b.fast - b.slow;
        if (b.gapPrev !== null) {
          if (gap > 0 && b.gapPrev <= 0) crossUp.add(bar.symbol);
          if (gap < 0 && b.gapPrev >= 0) crossDown.add(bar.symbol);
        }
        b.gapPrev = gap;
      }
    }

    const orders: (BuyInput | SellInput)[] = [];
    const seen = new Set<string>();

    // ---- core entry: two tranches, a minute apart, after the open settles ----
    if (!coreEntryDone && !state.warmingUp) {
      const tranche = tradeableBars - CORE_ENTRY_AFTER_BARS;
      if (tranche === 1 || tranche === 2) {
        for (const { symbol } of state.hello.symbols) {
          const b = books.get(symbol);
          if (b === undefined || !b.fresh || suspect.has(symbol)) continue;
          let notional = (state.equity * BigInt(CORE_FRAC_BPS)) / BPS / BigInt(CORE_TRANCHES);
          const room = state.weightRoom(symbol);
          if (notional > room) notional = room;
          if (notional > state.cash) notional = state.cash;
          if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: orderId('core', symbol) });
        }
        if (tranche === 2) coreEntryDone = true;
      }
    }

    if (coreEntryDone) {
      // ---- core trailing stop: the whole core sleeve exits on a real pullback ----
      for (const { symbol } of state.hello.symbols) {
        const b = books.get(symbol);
        if (b === undefined || b.core.qty === 0n || !b.fresh || suspect.has(symbol)) continue;
        const close = Number(state.close(symbol));
        if (b.core.peak > 0 && close < b.core.peak * (1 - CORE_TRAIL_BPS / 10_000)) {
          orders.push({ side: 'sell', symbol, qty: b.core.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: orderId('core', symbol) });
        }
      }

      // ---- tactical exits: cross back, trailing stop, or take-profit ----
      for (const { symbol } of state.hello.symbols) {
        const b = books.get(symbol);
        if (b === undefined || b.tac.qty === 0n || !b.fresh || suspect.has(symbol)) continue;
        const close = Number(state.close(symbol));
        const value = state.value(symbol, b.tac.qty);
        let exit = false;
        if (crossDown.has(symbol)) exit = true;
        if (b.tac.peak > 0 && close < b.tac.peak * (1 - TAC_TRAIL_BPS / 10_000)) exit = true;
        if (b.tac.cost > 0n && value > (b.tac.cost * BigInt(10_000 + TAC_TP_BPS)) / 10_000n) exit = true;
        if (exit) {
          orders.push({ side: 'sell', symbol, qty: b.tac.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: orderId('tac', symbol) });
        }
      }

      // ---- core re-entry: a symbol stopped out on noise buys back on a
      // fresh 30-minute EMA cross up, so one dip cannot strand the core ----
      for (const symbol of crossUp) {
        const b = books.get(symbol);
        if (b === undefined || b.core.qty > 0n || !b.fresh || suspect.has(symbol)) continue;
        // Never buy back a symbol the core just sold in this same reply.
        if (orders.some((o) => o.side === 'sell' && o.symbol === symbol)) continue;
        let notional = (state.equity * BigInt(CORE_FRAC_BPS)) / BPS;
        const room = state.weightRoom(symbol);
        if (notional > room) notional = room;
        if (notional > state.cash) notional = state.cash;
        if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: orderId('core', symbol) });
      }

      // ---- tactical entries on a fresh 30-minute EMA cross up ----
      for (const symbol of crossUp) {
        const b = books.get(symbol);
        if (b === undefined || b.tac.qty > 0n || !b.fresh || suspect.has(symbol)) continue;
        let notional = (state.equity * BigInt(TAC_FRAC_BPS)) / BPS;
        const room = state.weightRoom(symbol);
        if (notional > room) notional = room;
        if (notional > state.cash) notional = state.cash;
        if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: orderId('tac', symbol) });
      }
    }

    // ---- verification: sells first, then buys; drop anything invalid ----
    const sells = orders.filter((o) => o.side === 'sell');
    const buys = orders.filter((o) => o.side === 'buy');
    const verified: (BuyInput | SellInput)[] = [];
    let cashLeft = state.cash;
    for (const o of sells) {
      const ok = verifyOrder(state, o, cashLeft, seen);
      if (ok !== null) verified.push(ok);
    }
    for (const o of buys) {
      const ok = verifyOrder(state, o, cashLeft, seen);
      if (ok !== null) {
        verified.push(ok);
        cashLeft -= BigInt(o.notional_quote_units);
      }
    }
    if (verified.length > state.hello.caps.max_orders_per_bar) {
      // Never send more than the cap: keep the sells, then the earliest buys.
      const keptSells = verified.filter((o) => o.side === 'sell');
      const keptBuys = verified.filter((o) => o.side === 'buy');
      return [...keptSells, ...keptBuys].slice(0, state.hello.caps.max_orders_per_bar);
    }
    return verified;
  },

  onDone(state) {
    console.error(
      `done: cash=${state.cash} equity=${state.equity} positions=${state.positions.size}`,
    );
  },
});
