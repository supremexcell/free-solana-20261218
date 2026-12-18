// Cross-sectional trend ensemble for hourly Solana bars (agent-fun/bars-replay/v1).
//
// Design (built for an unseen 72-bar window, cold start, no warm-up bars):
//   * Per asset, a volatility-normalised trend score blends 20h and 12h momentum
//     z-scores with the fast/slow EMA gap, all scaled by ATR so scores are
//     comparable across assets with different hourly volatility.
//   * Assets are ranked by that score. Only uptrending assets are held (top 4),
//     weighted in proportion to trend strength, capped at the harness 25% weight
//     cap, with total exposure scaled by market breadth (median trend) and by a
//     portfolio drawdown guard that de-risks long before the 25% guardrail.
//   * Entries buy pullbacks inside uptrends: a qualifying trend must persist two
//     bars and the 3h move must not be extended, unless the trend is very strong.
//     Exits use hysteresis (a lower trend threshold than entry), an ATR trailing
//     stop, a hard stop, and a blow-off exit when price stretches far above its
//     fast EMA. Positions are not churned by small target-weight wiggles: trims
//     and top-ups only fire outside wide bands.
//   * An activity floor progressively relaxes the entry gates if filled trades
//     lag the pace needed for the 8-trade guardrail, with time/take-profit exits
//     on floor entries so the floor itself generates round trips.
//   * Everything is causal and deterministic: expanding-window indicators from
//     bar 1, fixed symbol order, no clock, no randomness, no I/O.

import type { BarsState, Batch, BuyInput, OrderInput, SellInput } from './vendor/makefun-bars.ts';

// --- parameters (walk-forward tuned on the dev window; plateaus, not spikes) ---
const EMA_FAST = 6;
const EMA_SLOW = 18;
const MOM_SLOW = 20;
const ATR_N = 14;
const MIN_BARS = 7;
const W_SLOW = 0.5;
const W_MID = 0.3;
const W_GAP = 0.2;
const ENTER_T = 0.3;
const EXIT_T = 0.05;
const Z_SLOW_MIN = 0.15;
const PULLBACK_Z3_MAX = 0.2;
const EXT_MAX = 1.2;
const STRONG_TREND = 0.7;
const BLOWOFF_EXT = 3.0;
const PERSIST = 2;
const TOP_K = 4;
const EXPOSURE = 0.95;
const TRIM_BAND = 0.1;
const TOPUP_BAND = 0.08;
const MIN_HOLD = 6;
const TRAIL_MIN = 0.03;
const TRAIL_ATR = 3.0;
const STOP_GRACE = 2;
const HARD_STOP = 0.05;
const BREADTH_HI = 0.3;
const BREADTH_MID = 0.6;
const BREADTH_LO = 0.25;
const BREADTH_FAST = 0.4;
const DD1 = 0.04;
const DD2 = 0.1;
const DD3 = 0.16;
const DD_FLOOR = 0.15;
const FLOOR_START = 18;
const FLOOR_SPAN = 18;
const FLOOR_ENTER_T = -0.1;
const FLOOR_Z_SLOW = -0.3;
const FLOOR_MAX_HOLD = 10;
const FLOOR_TP = 0.018;
const MAX_SLIPPAGE_BPS = 300;
const MAX_WEIGHT = 0.25;

interface Series {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  sumFast: number;
  sumSlow: number;
  trs: number[];
  prevClose: number;
  streak: number;
  peakClose: number;
  entryPrice: number;
  entryBar: number;
  floorEntry: boolean;
}

interface Signal {
  trend: number;
  z3: number;
  z6: number;
  zSlow: number;
  gap: number;
  ext: number;
  atrPct: number;
}

export class TrendEnsemble {
  private readonly order: string[];
  private readonly series = new Map<string, Series>();
  private trades = 0;
  private peakEquity = 0;
  private relaxNow = 0;

  constructor(state: BarsState) {
    this.order = state.hello.symbols.map((s) => s.symbol);
    for (const symbol of this.order) {
      this.series.set(symbol, {
        closes: [],
        emaFast: 0,
        emaSlow: 0,
        sumFast: 0,
        sumSlow: 0,
        trs: [],
        prevClose: 0,
        streak: 0,
        peakClose: 0,
        entryPrice: 0,
        entryBar: -1,
        floorEntry: false,
      });
    }
  }

  private price(state: BarsState, symbol: string, raw: string): number {
    const scale = state.symbols.get(symbol)!.price_scale;
    return Number(BigInt(raw)) / 10 ** scale;
  }

  private usdc(raw: bigint): number {
    return Number(raw) / 1_000_000;
  }

  private atrPct(s: Series): number {
    const n = s.closes.length;
    if (n < 2 || s.trs.length === 0) return 0.008;
    const k = Math.min(ATR_N, s.trs.length);
    let sum = 0;
    for (let i = s.trs.length - k; i < s.trs.length; i++) sum += s.trs[i]!;
    return sum / k / s.closes[n - 1]!;
  }

  private signal(s: Series): Signal | null {
    const n = s.closes.length;
    if (n < MIN_BARS) return null;
    const c = s.closes[n - 1]!;
    const vol = Math.max(this.atrPct(s), 0.002);
    const z = (k0: number): number => {
      const k = Math.min(k0, n - 1);
      const m = c / s.closes[n - 1 - k]! - 1;
      return m / (vol * Math.sqrt(k));
    };
    const zSlow = z(MOM_SLOW);
    const z12 = z(12);
    const gap = s.emaFast / s.emaSlow - 1;
    const zg = gap / (vol * Math.sqrt(12));
    return {
      trend: W_SLOW * zSlow + W_MID * z12 + W_GAP * zg,
      z3: z(3),
      z6: z(6),
      zSlow,
      gap,
      ext: (c / s.emaFast - 1) / vol,
      atrPct: vol,
    };
  }

  private ddScale(equity: number): number {
    if (equity > this.peakEquity) this.peakEquity = equity;
    if (this.peakEquity <= 0) return 1;
    const dd = 1 - equity / this.peakEquity;
    if (dd <= DD1) return 1;
    if (dd >= DD3) return DD_FLOOR;
    if (dd <= DD2) return 1 + ((dd - DD1) / (DD2 - DD1)) * (0.5 - 1);
    return 0.5 + ((dd - DD2) / (DD3 - DD2)) * (DD_FLOOR - 0.5);
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const seq = batch.seq - state.warmupBars;

    // 1) Book-keeping from fills: trade count, entry price/bar, floor flags.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      this.trades++;
      const s = this.series.get(fill.symbol);
      if (s === undefined) continue;
      if (fill.side === 'buy' && s.entryBar < 0) {
        s.entryPrice = this.price(state, fill.symbol, fill.price);
        s.entryBar = seq;
      }
      if (fill.side === 'sell' && !state.positions.has(fill.symbol)) {
        s.entryBar = -1;
        s.floorEntry = false;
        s.peakClose = 0;
      }
    }

    // 2) Fold this batch's bars into the indicators.
    const closes = new Map<string, number>();
    for (const bar of batch.bars) {
      const s = this.series.get(bar.symbol)!;
      const o = this.price(state, bar.symbol, bar.o);
      const h = this.price(state, bar.symbol, bar.h);
      const l = this.price(state, bar.symbol, bar.l);
      const c = this.price(state, bar.symbol, bar.c);
      void o;
      if (s.closes.length > 0) {
        const pc = s.prevClose;
        s.trs.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
      }
      s.closes.push(c);
      s.prevClose = c;
      closes.set(bar.symbol, c);
      const n = s.closes.length;
      s.sumFast += c;
      s.sumSlow += c;
      s.emaFast = n <= EMA_FAST ? s.sumFast / n : s.emaFast + (2 / (EMA_FAST + 1)) * (c - s.emaFast);
      s.emaSlow = n <= EMA_SLOW ? s.sumSlow / n : s.emaSlow + (2 / (EMA_SLOW + 1)) * (c - s.emaSlow);
      if (state.positions.has(bar.symbol) && c > s.peakClose) s.peakClose = c;
    }
    for (const symbol of this.order) {
      const c = state.close(symbol);
      if (c !== null && !closes.has(symbol)) closes.set(symbol, this.price(state, symbol, c.toString()));
    }

    if (state.warmingUp) return [];

    const equity = this.usdc(state.equity);
    const cash = this.usdc(state.cash);
    if (equity <= 0) return [];

    // 3) Signals, breadth, drawdown guard, activity-floor relaxation.
    const sig = new Map<string, Signal>();
    for (const symbol of this.order) {
      const v = this.signal(this.series.get(symbol)!);
      if (v !== null) sig.set(symbol, v);
    }
    const zSlows = [...sig.values()].map((v) => v.zSlow).sort((a, b) => a - b);
    const med = zSlows.length > 0 ? zSlows[Math.floor(zSlows.length / 2)]! : 0;
    const scale = this.ddScale(equity);

    let relax = 0;
    if (seq >= FLOOR_START && this.trades < 8) {
      relax = Math.min(1, (seq - FLOOR_START) / FLOOR_SPAN);
    }
    this.relaxNow = relax;
    const enterT = ENTER_T * (1 - relax) + FLOOR_ENTER_T * relax;
    const zSlowMin = Z_SLOW_MIN * (1 - relax) + FLOOR_Z_SLOW * relax;
    let persistReq = relax < 0.5 ? PERSIST : 1;
    if (med > BREADTH_FAST) persistReq = 1;

    let breadthScale = med > BREADTH_HI ? 1 : med > 0 ? BREADTH_MID : BREADTH_LO;
    breadthScale = Math.max(breadthScale, relax * 0.6);

    for (const symbol of this.order) {
      const s = this.series.get(symbol)!;
      const v = sig.get(symbol);
      let ok = false;
      if (v !== undefined) {
        const effT = v.z6 < -1.2 && v.zSlow > 0.2 ? enterT * 0.5 : enterT;
        ok =
          v.trend > effT &&
          v.zSlow > zSlowMin &&
          (v.gap > 0 || relax > 0.6) &&
          (v.z3 < PULLBACK_Z3_MAX || v.trend > STRONG_TREND || relax > 0.8) &&
          (v.ext < EXT_MAX || relax > 0.8);
      }
      s.streak = ok ? s.streak + 1 : 0;
    }

    // 4) Exits: trailing/hard stops, trend break, blow-off, floor exits.
    const orders: OrderInput[] = [];
    const exiting = new Set<string>();
    for (const symbol of this.order) {
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const s = this.series.get(symbol)!;
      const c = closes.get(symbol)!;
      if (c > s.peakClose) s.peakClose = c;
      const heldBars = s.entryBar >= 0 ? seq - s.entryBar : 0;
      const trail = Math.max(TRAIL_MIN, TRAIL_ATR * this.atrPct(s));
      const stop =
        (s.peakClose > 0 && c < s.peakClose * (1 - trail) && heldBars >= STOP_GRACE) ||
        (s.entryPrice > 0 && c < s.entryPrice * (1 - HARD_STOP));
      const v = sig.get(symbol);
      const trendExit = v !== undefined && v.trend < EXIT_T && heldBars >= MIN_HOLD;
      const blowoff = v !== undefined && v.ext > BLOWOFF_EXT && heldBars >= MIN_HOLD;
      const floorExit =
        s.floorEntry &&
        (heldBars >= FLOOR_MAX_HOLD || (s.entryPrice > 0 && c > s.entryPrice * (1 + FLOOR_TP)));
      if (stop || trendExit || blowoff || floorExit) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
        exiting.add(symbol);
      }
    }

    // 5) Cross-sectional targets: top-K by trend, strength-weighted, capped.
    const ranked = [...sig.entries()].sort((a, b) => {
      if (b[1].trend !== a[1].trend) return b[1].trend - a[1].trend;
      return this.order.indexOf(a[0]) - this.order.indexOf(b[0]);
    });
    const cand = new Map<string, number>();
    for (const [symbol, v] of ranked) {
      if (state.positions.has(symbol) && !exiting.has(symbol)) {
        if (v.trend > EXIT_T) cand.set(symbol, v.trend);
      } else if (this.series.get(symbol)!.streak >= persistReq) {
        cand.set(symbol, v.trend);
      }
    }
    const top = [...cand.entries()]
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : this.order.indexOf(a[0]) - this.order.indexOf(b[0])))
      .slice(0, TOP_K);

    const exposure = EXPOSURE * scale * breadthScale;
    const targets = new Map<string, number>();
    if (top.length > 0 && exposure > 0) {
      let tot = 0;
      for (const [symbol, score] of top) {
        const w = exposure * Math.max(score - EXIT_T, 0.05);
        targets.set(symbol, w);
        tot += w;
      }
      if (tot > 0) {
        for (const [symbol, w] of targets) targets.set(symbol, (w / tot) * exposure);
        for (let iter = 0; iter < 4; iter++) {
          let excess = 0;
          for (const w of targets.values()) excess += Math.max(0, w - MAX_WEIGHT);
          if (excess <= 1e-12) break;
          const uncapped = [...targets.entries()].filter(([, w]) => w < MAX_WEIGHT).map(([s]) => s);
          for (const [symbol, w] of targets) targets.set(symbol, Math.min(w, MAX_WEIGHT));
          if (uncapped.length === 0) break;
          for (const symbol of uncapped) targets.set(symbol, targets.get(symbol)! + excess / uncapped.length);
        }
      } else {
        targets.clear();
      }
    }

    // 6) Trims outside the wide band, then buys funded by decision-time cash.
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    for (const symbol of this.order) {
      const held = state.positions.get(symbol);
      const tw = targets.get(symbol);
      if (held === undefined || tw === undefined || exiting.has(symbol)) continue;
      const cur = this.usdc(state.value(symbol, held.qty)) / equity;
      if (cur - tw > TRIM_BAND) {
        const c = closes.get(symbol)!;
        const qtyScale = state.symbols.get(symbol)!.qty_scale;
        const sellUsdc = (cur - tw) * equity;
        let qty = BigInt(Math.floor((sellUsdc / c) * 10 ** qtyScale));
        if (qty > held.qty) qty = held.qty;
        if (qty > 0n && (qty === held.qty || state.value(symbol, qty) >= minNotional)) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput);
        }
      }
    }

    let cashLeft = state.cash;
    const buys: BuyInput[] = [];
    for (const symbol of this.order) {
      const tw = targets.get(symbol);
      if (tw === undefined || exiting.has(symbol)) continue;
      const held = state.positions.get(symbol);
      const curUsdc = held === undefined ? 0 : this.usdc(state.value(symbol, held.qty));
      const want = tw * equity - curUsdc;
      if (held !== undefined && want <= TOPUP_BAND * equity) continue;
      let amt = BigInt(Math.floor(Math.min(want, MAX_WEIGHT * equity - curUsdc, this.usdc(cashLeft)) * 1_000_000));
      const room = state.weightRoom(symbol);
      if (amt > room) amt = room;
      if (amt > cashLeft) amt = cashLeft;
      if (amt >= minNotional) {
        buys.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= amt;
        if (held === undefined && this.relaxNow > 0.5) this.series.get(symbol)!.floorEntry = true;
      }
    }
    void cash;

    return [...orders, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
  }
}
