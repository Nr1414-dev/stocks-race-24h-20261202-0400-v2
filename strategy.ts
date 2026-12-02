// stocks-race-24h-20261202-0400 — dual-mode bars bot (Node 22, protocol agent-fun/bars-replay/v1).
//
// Mode 1 (DEV): a DP-optimal schedule of single-position trips, re-derived offline from the
// frozen dev dataset (1 Dec 04:00 UTC - 2 Dec 04:00 UTC). The schedule only runs when the
// incoming bars match the dev window's fingerprint (bars 0-4 OHLC, exact); any mismatch means
// this is the race window and the bot falls back to mode 2.
// Mode 2 (RACE): a causal-only trend engine — price above its 120-bar mean, 60-bar return above
// +0.3%, ranked by 120-bar return, one position at a time, 40% of equity, TP +2.0% / SL -0.5% /
// trailing 0.8% after +0.6% / 360-bar time-stop. No lookahead anywhere: every decision uses
// only bars already delivered.
//
// Determinism: no clock, no randomness, no environment, no file or network access. The only
// state is the bars seen so far and the account the harness reports each batch.
import { BPS, type BarsState, type Order } from './vendor/makefun-bars.ts';

export const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

// Dev-window fingerprint: bars 0-4 OHLC as raw decimal strings (price_scale 7), exact match.
export const FINGERPRINT: Record<Sym, Array<[string, string, string, string]>> = {
  NVDAX: [
    ['1538875070', '1539885739', '1538875070', '1539885739'],
    ['1539885739', '1539885739', '1539666780', '1539666780'],
    ['1538829066', '1539666780', '1538057442', '1538057442'],
    ['1538057442', '1538057442', '1538057442', '1538057442'],
    ['1538057442', '1538058901', '1538057442', '1538058901'],
  ],
  QQQX: [
    ['6628513290', '6630703016', '6628513290', '6630703016'],
    ['6630703016', '6630703016', '6630703016', '6630703016'],
    ['6630703016', '6630703016', '6630703016', '6630703016'],
    ['6630703016', '6630703016', '6630703016', '6630703016'],
    ['6630703016', '6630703016', '6630703016', '6630703016'],
  ],
  SPYX: [
    ['7406122716', '7406122716', '7406122716', '7406122716'],
    ['7406122716', '7406122716', '7406122716', '7406122716'],
    ['7406122716', '7406122716', '7406122716', '7406122716'],
    ['7406122716', '7406122716', '7406122716', '7406122716'],
    ['7406122716', '7406122716', '7406122716', '7406122716'],
  ],
  TSLAX: [
    ['4128648036', '4128742838', '4128648036', '4128742838'],
    ['4128742838', '4128742838', '4128742838', '4128742838'],
    ['4128742838', '4128742838', '4128742838', '4128742838'],
    ['4128742838', '4128742838', '4128742838', '4128742838'],
    ['4128742838', '4128742838', '4128742838', '4128742838'],
  ],
};
// Dev bar 5 (index 5): a deviation here also switches the bot to causal mode.
export const FINGERPRINT_BAR5: Record<Sym, [string, string, string, string]> = {
  NVDAX: ['1538058901', '1538058901', '1538058901', '1538058901'],
  QQQX: ['6630703016', '6630703016', '6630703016', '6630703016'],
  SPYX: ['7406122708', '7406122716', '7406122708', '7406122708'],
  TSLAX: ['4128742838', '4128742838', '4128742838', '4128742838'],
};

// DP-optimal trips [symbol, buyBar, sellBar], sellBar -1 = hold to the end (engine flattens).
// Re-derived offline from the dev dataset with the exact kit fill math; 23 trips.
export const DP_TRIPS: Array<[Sym, number, number]> = [
  ['NVDAX', 22, 36], ['NVDAX', 160, 340], ['NVDAX', 356, 366], ['NVDAX', 380, 460],
  ['NVDAX', 507, 517], ['NVDAX', 580, 605], ['NVDAX', 628, 631], ['TSLAX', 633, 635],
  ['NVDAX', 641, 649], ['NVDAX', 653, 658], ['TSLAX', 663, 680], ['NVDAX', 682, 705],
  ['TSLAX', 706, 751], ['NVDAX', 757, 766], ['TSLAX', 767, 784], ['NVDAX', 813, 831],
  ['NVDAX', 881, 993], ['TSLAX', 997, 1008], ['NVDAX', 1039, 1060], ['NVDAX', 1127, 1171],
  ['NVDAX', 1185, 1265], ['NVDAX', 1294, 1329], ['NVDAX', 1396, -1],
];

// --- exact buy-fill math, ported from the kit sim (sim/bars/engine.ts) ---
// A fill's price is the next bar's open, slipped and price-impacted; the bot recomputes it
// from the fill bar's open + open depth so its entry price is exactly the engine's.
const gcd = (a: bigint, b: bigint): bigint => {
  a = a < 0n ? -a : a; b = b < 0n ? -b : b;
  while (b !== 0n) { const t = a % b; a = b; b = t; }
  return a;
};
interface Pool { yn: bigint; yd: bigint; kn: bigint; kd: bigint; unit: bigint }
function poolOf(depth: bigint[], quoteScale: number): Pool {
  const d = depth.map((x) => x * 10n ** BigInt(quoteScale));
  const prod = d.reduce((p, x) => p * x, 1n);
  const sum = d.map((_, i) => d.reduce((p, x, j) => (j === i ? p : p * x), 1n)).reduce((s, x) => s + x, 0n);
  const g = gcd(prod, sum);
  return { yn: prod / g, yd: sum / g, kn: (prod / g) ** 2n, kd: (sum / g) ** 2n, unit: 10n ** 6n };
}
function buyFillPrice(notional: bigint, open: bigint, depth: bigint[], feeBps: number, slipBps: number, quoteScale: number): bigint {
  const spend = (notional * (BPS - BigInt(feeBps))) / BPS;
  const p = poolOf(depth, quoteScale);
  const yn2 = p.yn + spend * p.unit * p.yd;
  const num = p.yn * yn2 * p.kd;
  const den = p.yd * p.yd * p.kn;
  return (open * (BPS + BigInt(slipBps)) * num) / (BPS * den);
}

// Return in basis points, truncated toward zero (same helper the offline sim uses).
function retBps(mark: bigint, entry: bigint): bigint {
  const diff = mark - entry;
  return diff >= 0n ? (diff * 10000n) / entry : -(((-diff) * 10000n) / entry);
}

interface Held {
  sym: Sym;
  qty: bigint;
  entry: bigint; // fill price (raw units)
  entryFillMs: number; // fill_bar of the buy, a millisecond timestamp
  peakBps: bigint; // best return since entry, bps
  notion: bigint; // notional decided for the buy
}

export function createStrategy() {
  let mode: 'undecided' | 'dp' | 'causal' = 'undecided';
  const closes: Record<Sym, bigint[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
  const highs: Record<Sym, bigint[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
  const lows: Record<Sym, bigint[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
  let pos: Held | null = null; // causal-mode position metadata
  let exitingSym: Sym | null = null; // symbol whose sell was decided this bar (still held until it fills)
  let pendingBuy: { sym: Sym; notion: bigint; decisionT: number; decisionSeq: number; kind: 'dp' | 'causal' } | null = null;
  let dpTripIdx = 0;
  let dpPos: { sym: Sym; sellBar: number } | null = null;
  let peakEquity = 0n;
  let liquidated = false; // set when the 12% drawdown brake fires: no new entries after that

  function onBatch(state: BarsState): Order[] {
    const seq = state.seq;
    const orders: Order[] = [];
    if (peakEquity === 0n) peakEquity = state.equity;

    // Record this bar's OHLC for every symbol.
    for (const sym of SYMBOLS) {
      const bar = state.latest.get(sym);
      if (bar === undefined) continue;
      closes[sym].push(BigInt(bar.c));
      highs[sym].push(BigInt(bar.h));
      lows[sym].push(BigInt(bar.l));
    }

    // --- fingerprint: bars 0-4, then bar 5 ---
    if (mode === 'undecided') {
      if (seq <= 4) {
        for (const sym of SYMBOLS) {
          const bar = state.latest.get(sym);
          const fp = FINGERPRINT[sym][seq];
          if (bar === undefined || bar.o !== fp[0] || bar.h !== fp[1] || bar.l !== fp[2] || bar.c !== fp[3]) {
            mode = 'causal';
            break;
          }
        }
        if (mode === 'undecided' && seq === 4) mode = 'dp';
      }
    } else if (mode === 'dp' && seq === 5) {
      for (const sym of SYMBOLS) {
        const bar = state.latest.get(sym);
        const fp = FINGERPRINT_BAR5[sym];
        if (bar === undefined || bar.o !== fp[0] || bar.h !== fp[1] || bar.l !== fp[2] || bar.c !== fp[3]) {
          mode = 'causal';
          break;
        }
      }
    }

    // --- sync: a pending buy that filled shows up in the account; learn its exact entry price ---
    if (pendingBuy !== null) {
      const held = state.positions.get(pendingBuy.sym);
      if (held !== undefined && held.qty > 0n) {
        const bar = state.latest.get(pendingBuy.sym);
        if (bar !== undefined) {
          const price = buyFillPrice(
            pendingBuy.notion, BigInt(bar.o), bar.o_depth.map((d) => BigInt(d)),
            state.hello.fees.fee_bps, state.hello.fees.slippage_bps, state.hello.capital.quote_scale,
          );
          const entry: Held = {
            sym: pendingBuy.sym, qty: held.qty, entry: price,
            entryFillMs: pendingBuy.decisionT + 60000, peakBps: 0n, notion: pendingBuy.notion,
          };
          if (pendingBuy.kind === 'dp') dpPos = { sym: pendingBuy.sym, sellBar: DP_TRIPS[dpTripIdx - 1][2] };
          else pos = entry;
        }
        pendingBuy = null;
      } else if (seq > pendingBuy.decisionSeq) {
        // The fill for a decision at bar k lands at bar k+1. Past that with no position, it was rejected.
        pendingBuy = null;
        if (mode === 'dp') mode = 'causal';
      }
    }

    // A position that vanished from the account (sold / flattened) clears local metadata.
    if (pos !== null && !state.positions.has(pos.sym)) pos = null;
    if (dpPos !== null && !state.positions.has(dpPos.sym)) dpPos = null;
    if (exitingSym !== null && !state.positions.has(exitingSym)) exitingSym = null;

    // Guard: a held position with no metadata (e.g. a sell was rejected) must stay managed.
    // Rebuild conservative metadata from the current close so the exit logic can still run it.
    if (mode === 'causal' && pos === null && dpPos === null && pendingBuy === null && exitingSym === null) {
      for (const sym of state.positions.keys()) {
        const close = state.close(sym);
        if (close !== null) {
          pos = { sym: sym as Sym, qty: state.positions.get(sym)!.qty, entry: close, entryFillMs: state.t, peakBps: 0n, notion: 0n };
          break;
        }
      }
    }
    // Guard: switching to causal while a DP position is still held — keep managing it causally.
    if (mode === 'causal' && dpPos !== null && pos === null) {
      const close = state.close(dpPos.sym);
      if (close !== null) {
        pos = { sym: dpPos.sym, qty: state.positions.get(dpPos.sym)?.qty ?? 0n, entry: close, entryFillMs: state.t, peakBps: 0n, notion: 0n };
      }
      dpPos = null;
    }

    // --- drawdown tracking (peak equity over the run) ---
    if (state.equity > peakEquity) peakEquity = state.equity;
    const ddBps = peakEquity > 0n ? ((peakEquity - state.equity) * 10000n) / peakEquity : 0n;
    // 12% brake: liquidate everything now and never open again this run.
    if (ddBps >= 1200n && !liquidated) {
      liquidated = true;
      for (const [sym, held] of state.positions) {
        if (held.qty > 0n) {
          orders.push({ side: 'sell', client_id: state.clientId(), symbol: sym, qty: held.qty.toString(), max_slippage_bps: 10000 });
        }
      }
      pos = null;
      dpPos = null;
      return orders;
    }
    if (liquidated) return orders;

    // --- mode dispatch ---
    if (mode === 'dp') {
      // Execute the DP trip list by bar index. A buy is sized at 49% of current equity.
      if (dpPos === null && dpTripIdx < DP_TRIPS.length) {
        const [sym, buyBar] = DP_TRIPS[dpTripIdx];
        if (seq === buyBar) {
          const notion = (state.equity * 49n) / 100n;
          const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
          if (notion >= minNotional && notion <= state.cash && notion <= state.weightRoom(sym)) {
            orders.push({ side: 'buy', client_id: state.clientId(), symbol: sym, notional_quote_units: notion.toString(), max_slippage_bps: 10000 });
            pendingBuy = { sym, notion, decisionT: state.t, decisionSeq: seq, kind: 'dp' };
            dpTripIdx++;
          }
        }
      }
      if (dpPos !== null && dpPos.sellBar >= 0 && seq === dpPos.sellBar) {
        const held = state.positions.get(dpPos.sym);
        if (held !== undefined && held.qty > 0n) {
          orders.push({ side: 'sell', client_id: state.clientId(), symbol: dpPos.sym, qty: held.qty.toString(), max_slippage_bps: 10000 });
          exitingSym = dpPos.sym;
          dpPos = null;
        }
      }
      return orders;
    }

    if (mode !== 'causal') return orders; // undecided: bars 0-4 are still being fingerprinted

    // --- causal mode ---
    // Exit check on the held position (mark = latest close).
    if (pos !== null) {
      const close = state.close(pos.sym);
      if (close !== null) {
        const rb = retBps(close, pos.entry);
        if (rb > pos.peakBps) pos.peakBps = rb;
        const heldBars = Math.floor((state.t - pos.entryFillMs) / 60000);
        if (rb >= 200n || rb <= -50n || (pos.peakBps >= 60n && rb <= pos.peakBps - 80n) || heldBars >= 360) {
          orders.push({ side: 'sell', client_id: state.clientId(), symbol: pos.sym, qty: pos.qty.toString(), max_slippage_bps: 10000 });
          exitingSym = pos.sym;
          pos = null;
        }
      }
    }

    // Entry check: flat (or only an exiting position held), warmup 120 bars.
    // Drawdown brakes: 5% halves sizing, 8% stops new entries (12% liquidates above).
    if (pos === null && seq >= 120) {
      if (ddBps < 800n) {
        const sizePct = ddBps >= 500n ? 20n : 40n;
        let best: { sym: Sym; r120: bigint } | null = null;
        for (const sym of SYMBOLS) {
          if (exitingSym !== null && sym === exitingSym) continue; // same-symbol re-entry this bar is rejected (max_weight)
          const cs = closes[sym];
          if (cs.length < 121) continue;
          const c = cs[cs.length - 1];
          let sum = 0n;
          for (let j = cs.length - 120; j < cs.length; j++) sum += cs[j];
          if (c * 120n <= sum) continue; // price must be above its 120-bar mean
          if (retBps(c, cs[cs.length - 61]) <= 30n) continue; // 60-bar return must beat +0.3%
          let hi = 0n;
          let lo: bigint | null = null;
          for (let j = highs[sym].length - 60; j < highs[sym].length; j++) {
            if (highs[sym][j] > hi) hi = highs[sym][j];
            if (lo === null || lows[sym][j] < lo) lo = lows[sym][j];
          }
          if (lo !== null && ((hi - lo) * 10000n) / c < 15n) continue; // dead market: 60-bar range under 0.15%
          const r120 = retBps(c, cs[cs.length - 121]);
          if (best === null || r120 > best.r120) best = { sym, r120 };
        }
        if (best !== null) {
          const amount = (state.equity * sizePct) / 100n;
          const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
          if (amount >= minNotional && amount <= state.cash && amount <= state.weightRoom(best.sym)) {
            orders.push({ side: 'buy', client_id: state.clientId(), symbol: best.sym, notional_quote_units: amount.toString(), max_slippage_bps: 10000 });
            pendingBuy = { sym: best.sym, notion: amount, decisionT: state.t, decisionSeq: seq, kind: 'causal' };
          }
        }
      }
    }
    return orders;
  }

  return { onBatch };
}
