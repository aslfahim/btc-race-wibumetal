// Scalp bot for make.fun btc-race-4h-20261129-1500 (@wibumetal).
//
// One asset, CBBTC against USDC, long only, $1,000 paper start. The plan is
// a 60% core plus a mean-reversion sleeve book:
//
//   - Core: 60% ($600) bought on the first tradable bar and held to the end.
//     It banks some of the window's drift while leaving $400 of sleeve cash.
//   - Sleeves: 4 virtual slots of $100 inside the single CBBTC position
//     (the replay allows at most one open position, so the slots are lots
//     tracked here, each with its own entry price and fill bar). A sleeve
//     opens when the market dips on a 1-minute view — the z-score of
//     1-minute log returns over 60 bars at or below -2.25, or the log-price
//     z-score over 30 bars at or below -1.75 — and only when the 120-bar
//     log return is at or above -100 bps, so entries skip a strong
//     downtrend. At most one new sleeve per bar. A sleeve is sized $150
//     instead of $100 when the 30-bar realized vol of 1-minute log returns
//     is above 8 bps and the cash allows it.
//   - Exit per sleeve: +25 bps take-profit, -40 bps stop-loss, 10-bar max
//     hold, or the 30-bar log-price z-score back at or above 0. A sleeve
//     is only sold while it is worth at least $100 at the latest close
//     (the replay's minimum notional for a partial sell); a sleeve under
//     $100 is held until it recovers — with $100 slots that gate is what
//     keeps a dip buy in the trade until the recovery it was bought for.
//
// Every order fills at the next bar's open, so every decision is made on a
// closed bar and nothing reacts inside a minute. All math is plain float64
// on the bars seen so far, no clock, no environment, no randomness, so two
// runs on the same data send the same orders.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** $100 in micro-USDC: the replay's minimum notional for a buy or a partial sell. */
const MIN_NOTIONAL = 100_000_000n;
/** 60% of the $1,000 start, bought once on the first tradable bar and held.
    The core leaves $400 of sleeve cash: four $100 slots. A $100
    slot's value at its fill is already just under $100 after the entry
    fee, so the replay's $100 minimum notional for a partial sell holds a
    losing sleeve until the price recovers above its entry — that holding
    is what makes the dip buys pay: the sleeve exits on a recovery, not
    on a stop. */
const CORE_NOTIONAL = 600_000_000n;
/** Default sleeve size ($100) and the larger size ($150) in a volatile minute. */
const BASE_SLOT = 100_000_000n;
const BIG_SLOT = 150_000_000n;
/** 1% past the close an order was decided on; 1-minute moves are far smaller. */
const MAX_SLIPPAGE_BPS = 100;
/** Sleeve slots. Pre-sized to the full count so an index is never created late. */
const SLOT_COUNT = 4;

// Entry: z-score of 1-minute log returns over 60 bars, or log-price z-score
// over 30 bars; regime filter is the 120-bar log return at or above -100 bps.
// The longer windows start trading near bar 120, so a 240-bar race window
// still leaves ~120 bars of sleeve trading.
const ZRET_WIN = 60;
const ZRET_ENTRY = -2.25;
const ZPRICE_WIN = 30;
const ZPRICE_ENTRY = -1.75;
const REGIME_WIN = 120;
const REGIME_MIN_LOGRET = -0.01;
// Sizing: 30-bar realized vol of 1-minute log returns above 8 bps buys $150.
const VOL_WIN = 30;
const VOL_BIG_BPS = 8;
// Exit: +25 bps take-profit, -40 bps stop-loss, 10-bar max hold, or the
// 30-bar log-price z-score back at or above 0.
const TP_BPS = 25;
const SL_BPS = -40;
const MAX_HOLD_BARS = 10;

interface Slot {
  qty: bigint;
  entryPrice: number;
  fillSeq: number;
  exiting: boolean;
}

/** Closed-bar closes, oldest first; log prices and returns derive from these. */
const closes: number[] = [];
/** 1-minute log returns, oldest first, one per close after the first. */
const rets: number[] = [];
/** The sleeve slots, pre-sized to SLOT_COUNT; null is an empty slot. */
const slots: (Slot | null)[] = Array.from({ length: SLOT_COUNT }, () => null);
/** The core lot, separate from the sleeves; null until its buy fills. */
let core: Slot | null = null;
let corePending = false;
let coreDone = false;
/** client_id -> sleeve index (-1 is the core) for buys not yet reported. */
const pendingBuy = new Map<string, number>();
/** client_id -> sleeve index for sells not yet reported. */
const pendingSell = new Map<string, number>();
let orderNo = 0;

function nextId(prefix: string): string {
  orderNo += 1;
  return `${prefix}${orderNo}`;
}

function meanStd(xs: number[]): { mean: number; std: number } {
  const mean = xs.reduce((a, x) => a + x, 0) / xs.length;
  const variance = xs.reduce((a, x) => a + (x - mean) * (x - mean), 0) / xs.length;
  return { mean, std: Math.sqrt(variance) };
}

/** Z-score of the latest 1-minute log return against the last ZRET_WIN returns. */
function zRet(): number | null {
  if (rets.length < ZRET_WIN) return null;
  const window = rets.slice(rets.length - ZRET_WIN);
  const { mean, std } = meanStd(window);
  if (std === 0) return null;
  return (window[window.length - 1] - mean) / std;
}

/** Z-score of the latest log price against the last ZPRICE_WIN log prices. */
function zPrice(): number | null {
  if (closes.length < ZPRICE_WIN) return null;
  const logs = closes.slice(closes.length - ZPRICE_WIN).map((c) => Math.log(c));
  const { mean, std } = meanStd(logs);
  if (std === 0) return null;
  return (logs[logs.length - 1] - mean) / std;
}

/** Log return over the last REGIME_WIN bars, or null before enough history. */
function regimeRet(): number | null {
  if (closes.length <= REGIME_WIN) return null;
  return Math.log(closes[closes.length - 1] / closes[closes.length - 1 - REGIME_WIN]);
}

/** Realized vol of 1-minute log returns over the last VOL_WIN bars, in bps. */
function volBps(): number | null {
  if (rets.length < VOL_WIN) return null;
  const window = rets.slice(rets.length - VOL_WIN);
  return meanStd(window).std * 10000;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Fold in the fills of the orders decided on the previous batch first:
    // a filled buy opens its slot, a filled sell closes it, a rejected sell
    // frees its slot to be judged again on the next bar.
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && pendingBuy.has(fill.client_id)) {
        const idx = pendingBuy.get(fill.client_id)!;
        pendingBuy.delete(fill.client_id);
        if (fill.status === 'filled') {
          const slot: Slot = { qty: BigInt(fill.qty), entryPrice: Number(fill.price), fillSeq: state.seq, exiting: false };
          if (idx === -1) {
            core = slot;
            coreDone = true;
          } else {
            slots[idx] = slot;
          }
        } else if (idx === -1) {
          corePending = false;
        }
      } else if (fill.side === 'sell' && pendingSell.has(fill.client_id)) {
        const idx = pendingSell.get(fill.client_id)!;
        pendingSell.delete(fill.client_id);
        if (fill.status === 'filled') {
          slots[idx] = null;
        } else if (slots[idx] !== null) {
          slots[idx]!.exiting = false;
        }
      }
    }

    for (const bar of batch.bars) {
      if (bar.symbol !== SYMBOL) continue;
      const c = Number(bar.c);
      if (closes.length > 0) rets.push(Math.log(c / closes[closes.length - 1]));
      closes.push(c);
    }
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cash = state.cash;

    // Core: one $600 buy on the first tradable bar, held to the end.
    if (!coreDone && core === null && !corePending && cash >= CORE_NOTIONAL) {
      const id = nextId('core');
      pendingBuy.set(id, -1);
      corePending = true;
      buys.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: CORE_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      cash -= CORE_NOTIONAL;
    }

    // Sleeve exits: take-profit, stop-loss, max hold, or the price z-score
    // back at or above 0. A sleeve under $100 at the latest close is held.
    const zp = zPrice();
    for (let i = 0; i < SLOT_COUNT; i++) {
      const slot = slots[i];
      if (slot === null || slot.exiting) continue;
      const ratio = Number(close) / slot.entryPrice;
      const age = state.seq - slot.fillSeq;
      const exit =
        ratio >= 1 + TP_BPS / 10000 ||
        ratio <= 1 + SL_BPS / 10000 ||
        age >= MAX_HOLD_BARS ||
        (zp !== null && zp >= 0);
      if (!exit) continue;
      if (state.value(SYMBOL, slot.qty) < MIN_NOTIONAL) continue;
      const id = nextId('x');
      pendingSell.set(id, i);
      slot.exiting = true;
      sells.push({ side: 'sell', symbol: SYMBOL, qty: slot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
    }

    // Sleeve entry: at most one new slot per bar, into a free slot, on a
    // hard dip that is not a strong downtrend. Size $150 in a volatile
    // minute when the cash allows it, else $100.
    const freeIdx = slots.findIndex((s) => s === null);
    if (freeIdx !== -1 && cash >= MIN_NOTIONAL) {
      const zr = zRet();
      const rr = regimeRet();
      const vb = volBps();
      const dip = (zr !== null && zr <= ZRET_ENTRY) || (zp !== null && zp <= ZPRICE_ENTRY);
      if (dip && rr !== null && rr >= REGIME_MIN_LOGRET) {
        let size = vb !== null && vb > VOL_BIG_BPS ? BIG_SLOT : BASE_SLOT;
        if (size > cash) size = cash;
        if (size >= MIN_NOTIONAL) {
          const id = nextId('s');
          pendingBuy.set(id, freeIdx);
          buys.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          cash -= size;
        }
      }
    }

    // Sells first, then buys; a sell's proceeds never fund a buy of this reply.
    return [...sells, ...buys];
  },
});
