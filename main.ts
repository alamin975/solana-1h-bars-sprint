// Solana 1H bars bot: hello -> batch -> orders, one reply per bar.
// Strategy: cross-sectional 12h/6h momentum (vol-normalised, EMA-trend aware),
// top 3 positive-trend symbols, rebalanced every 12 bars, cash when nothing
// trends up, 5% trailing stop between rebalances. With no warm-up history it
// starts with a small 30% starter basket so an immediate rally is not missed,
// then rotates into momentum names once 12 bars of history exist.
import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TOP_N = 3;
const LOOKBACK = 12;
const REBALANCE_EVERY = 12;
const TRAILING_STOP = 0.05;
const MAX_SLIPPAGE_BPS = 500;
const STARTER_FRACTION_BPS = 3000n; // 30% of equity when history is empty
const STARTER_PREFERENCE = ['SOL', 'WETH', 'JITOSOL', 'RAY'];

const closes = new Map<string, number[]>();
const emaFast = new Map<string, number>();
const emaSlow = new Map<string, number>();
const peak = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let starterDone = false;
let pendingBuys: string[] | null = null;
let lastRebalanceSeq = -1;

function priceOf(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(bar.c) / 10 ** meta.price_scale;
}

function recordBar(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    const p = priceOf(state, symbol);
    if (p === null || !(p > 0)) continue;
    const hist = closes.get(symbol) ?? [];
    hist.push(p);
    if (hist.length > 96) hist.shift();
    closes.set(symbol, hist);
    const kf = 2 / 7;
    const ks = 2 / 19;
    emaFast.set(symbol, (emaFast.get(symbol) ?? p) * (1 - kf) + p * kf);
    emaSlow.set(symbol, (emaSlow.get(symbol) ?? p) * (1 - ks) + p * ks);
    if (state.positions.has(symbol)) {
      peak.set(symbol, Math.max(peak.get(symbol) ?? p, p));
    }
  }
}

interface Scored { symbol: string; score: number; ret12: number }

function scoreSymbol(symbol: string): Scored | null {
  const hist = closes.get(symbol);
  if (!hist || hist.length <= LOOKBACK) return null;
  const t = hist.length - 1;
  const ret12 = Math.log(hist[t] / hist[t - LOOKBACK]);
  const ret6 = Math.log(hist[t] / hist[t - 6]);
  let sq = 0;
  for (let i = t - LOOKBACK + 1; i <= t; i++) {
    const r = Math.log(hist[i] / hist[i - 1]);
    sq += r * r;
  }
  const vol = Math.sqrt(sq / LOOKBACK);
  const trend = (emaFast.get(symbol) ?? 0) > (emaSlow.get(symbol) ?? 0) ? 0.3 : -0.3;
  const score = (0.6 * ret12 + 0.4 * ret6) / Math.max(vol * Math.sqrt(LOOKBACK), 1e-9) + trend;
  return { symbol, score, ret12 };
}

function buyOrders(state: BarsState, symbols: string[]): OrderInput[] {
  const { caps, fees } = state.hello;
  const room = Math.min(TOP_N, caps.max_open_positions, caps.max_orders_per_bar) - state.positions.size;
  const fresh = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, Math.max(room, 0));
  if (fresh.length === 0 || state.cash === 0n) return [];
  const orders: OrderInput[] = [];
  let budget = state.cash;
  for (const symbol of fresh) {
    const even = budget / BigInt(fresh.length - orders.length);
    const byWeight = state.weightRoom(symbol);
    let slice = even < byWeight ? even : byWeight;
    // Keep modelled pool impact modest: shrink a slice whose impact is large.
    const impact = state.impactBps(symbol, slice);
    if (impact !== null && impact > 50n) slice = (slice * 50n) / impact;
    if (slice < BigInt(fees.min_notional_quote_units)) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
    budget -= slice;
    peak.set(symbol, priceOf(state, symbol) ?? 0);
  }
  return orders;
}

function sellAll(state: BarsState, symbols: string[]): OrderInput[] {
  const cap = state.hello.caps.max_orders_per_bar;
  return symbols
    .filter((s) => state.positions.has(s))
    .slice(0, cap)
    .map((symbol): OrderInput => ({
      side: 'sell',
      symbol,
      qty: state.positions.get(symbol)!.qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    }));
}

await runBars({
  onBatch(state, batch) {
    recordBar(state);
    if (state.warmingUp) return [];

    // Buys queued after a rebalance's sells: proceeds are in cash now.
    if (pendingBuys !== null) {
      const want = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, want);
    }

    const tradableSeq = batch.seq - state.warmupBars;
    const haveHistory = [...closes.values()].some((h) => h.length > LOOKBACK);

    // No warm-up and no history yet: small starter basket, rotated later.
    if (!starterDone && !haveHistory && state.positions.size === 0) {
      starterDone = true;
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      const picks = [...STARTER_PREFERENCE.filter((s) => priced.includes(s)), ...priced.filter((s) => !STARTER_PREFERENCE.includes(s))]
        .slice(0, Math.min(TOP_N, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar));
      if (picks.length === 0) return [];
      const total = (state.equity * STARTER_FRACTION_BPS) / BPS;
      const each = total / BigInt(picks.length);
      const min = BigInt(state.hello.fees.min_notional_quote_units);
      return picks
        .map((symbol) => {
          const room = state.weightRoom(symbol);
          const slice = each < room ? each : room;
          peak.set(symbol, priceOf(state, symbol) ?? 0);
          return { side: 'buy' as const, symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS };
        })
        .filter((o) => o.notional_quote_units >= min);
    }
    starterDone = true;

    // Trailing-stop / trend-break exits between rebalances.
    const exits: string[] = [];
    for (const symbol of state.positions.keys()) {
      const p = priceOf(state, symbol);
      if (p === null) continue;
      const pk = peak.get(symbol) ?? p;
      const hist = closes.get(symbol) ?? [];
      const ret6 = hist.length > 6 ? Math.log(p / hist[hist.length - 7]) : 0;
      const trendBreak = p < (emaSlow.get(symbol) ?? p) && ret6 < -0.02;
      if (p < pk * (1 - TRAILING_STOP) || trendBreak) exits.push(symbol);
    }
    if (exits.length > 0) {
      for (const s of exits) {
        cooldownUntil.set(s, batch.seq + REBALANCE_EVERY);
        peak.delete(s);
      }
      return sellAll(state, exits);
    }

    if (!haveHistory) return [];
    const due = lastRebalanceSeq < 0 || tradableSeq % REBALANCE_EVERY === 0;
    if (!due || batch.seq === lastRebalanceSeq) return [];
    lastRebalanceSeq = batch.seq;

    const scored = state.hello.symbols
      .map((s) => scoreSymbol(s.symbol))
      .filter((x): x is Scored => x !== null)
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    const want = scored
      .filter((x) => x.score > 0.3 && x.ret12 > 0 && batch.seq >= (cooldownUntil.get(x.symbol) ?? 0))
      .slice(0, Math.min(TOP_N, state.hello.caps.max_open_positions))
      .map((x) => x.symbol);

    const sells = [...state.positions.keys()].filter((s) => !want.includes(s));
    if (sells.length > 0) {
      for (const s of sells) peak.delete(s);
      pendingBuys = want;
      return sellAll(state, sells);
    }
    return buyOrders(state, want);
  },
});
