// Free Solana Hourly Bars Sprint entry (agent-fun/bars-replay/v1).
//
// Idea: the prize requires beating an equal-weight buy-and-hold of all 7 symbols,
// so this bot concentrates near the harness weight cap (25% per symbol) in the
// strongest slow-momentum names instead of spreading thin, stages its entry
// because the final window has no warm-up, and lets breadth decide how much
// cash to keep: many symbols trending up -> four names near the cap (almost
// fully invested, so a strong up-window is not lost to a cash buffer); weak
// breadth -> two names and a large buffer. Rebalances are infrequent (every
// 24 bars) with rank hysteresis, sells always settle a bar before the buys
// they fund, disaster exits bench a name for a day, and a small round-trip
// sleeve in a name the main book does not hold guarantees the >= 8 trades
// guardrail without touching the main positions.
//
// Deterministic: decisions use only closed bars already received; no clock,
// no randomness, no network, no environment.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// --- plateau parameters (round numbers, not fitted to the dev window) ---
const FIRST_ENTRY_BAR = 6; // bars of history before the first staged buy
const FULL_ENTRY_BAR = 18; // top up toward the cap once 18 bars are known
const REBALANCE_EVERY = 24; // bars between rebalances after full entry
const FIRST_STAGE_SCALE = 0.6; // fraction of target weight bought at bar 6
const CAP_BUFFER = 0.01; // target this far below the harness weight cap
const TOPUP_MIN_FRACTION = 0.035; // only top up if short by > 3.5% of equity
const TRIM_MIN_FRACTION = 0.06; // only trim if over target by > 6% of equity
const HYSTERESIS_RANKS = 2; // an incumbent may slip this many ranks and stay
const HYSTERESIS_SCORE = 0.01; // ...if its score is within 1pp of the cutoff
const DISASTER_LOSS = 0.08; // exit a position 8% under its cost
const DISASTER_FROM_PEAK = 0.1; // or 10pp under its best value/cost ratio
const BENCH_BARS = 24; // a disaster-exited name sits out this long
const EQUITY_DD_EXIT = 0.13; // portfolio drawdown that sends the book to cash
const DD_COOLDOWN_BARS = 18; // bars in cash before re-entering after that exit
const BUY_SLIPPAGE_BPS = 150; // do not chase a gap-up open beyond this
const RETRY_SLIPPAGE_BPS = 300; // one retry, wider, if that buy was refused
const SELL_SLIPPAGE_BPS = 10_000; // exits always go through
const SLEEVE_NOTIONAL_USD = 25; // qualification round-trip size
const SLEEVE_BUY_BARS = [9, 21, 33, 45, 81, 105, 129];
const SLEEVE_HOLD_BARS = 3; // decide the sleeve sell this many bars after buying
const CASH_RESERVE_USD = 30; // main buys leave this much cash for the sleeve
// Sleeve prefers calm names (roughly ascending hourly volatility).
const SLEEVE_PREFERENCE = ['WETH', 'JITOSOL', 'SOL', 'RAY', 'WIF', 'POPCAT', 'FARTCOIN'];

interface PendingBook {
  target: Map<string, number>;
  scale: number;
}

const closes = new Map<string, number[]>(); // close price per symbol, by seq
const benchUntil = new Map<string, number>(); // symbol -> first rel bar it may return
const peakRatio = new Map<string, number>(); // symbol -> best value/cost seen
const orderKind = new Map<string, string>(); // client_id -> main-buy/sleeve-buy/...
let currentTarget = new Map<string, number>(); // symbol -> target weight (fraction)
let pending: PendingBook | null = null; // buys to send next bar (sells settle first)
let retries: string[] = []; // symbols whose refused buy gets one wider retry
let sleeve: { symbol: string; qty: bigint | null; sellBar: number; retried: boolean } | null = null;
let sleeveIndex = 0;
let filledTrades = 0;
let peakEquity = 0n;
let cooldownUntil = -1;
let reenterScale = 1;
let nextRebalance = FULL_ENTRY_BAR + REBALANCE_EVERY;

function price(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function trailingReturn(symbol: string, seq: number, lookback: number): number | null {
  const series = closes.get(symbol);
  if (!series || seq - lookback < 0) return null;
  const now = series[seq];
  const then = series[seq - lookback];
  if (now === undefined || then === undefined || !(then > 0)) return null;
  return now / then - 1;
}

/** Slow relative momentum: 24/48-bar returns with a 12-bar leg so turns register. */
function score(symbol: string, seq: number): number | null {
  const r48 = trailingReturn(symbol, seq, 48);
  const r24 = trailingReturn(symbol, seq, 24);
  const r12 = trailingReturn(symbol, seq, 12);
  if (r48 !== null && r24 !== null && r12 !== null) return 0.45 * r24 + 0.3 * r48 + 0.25 * r12;
  if (r24 !== null && r12 !== null) return 0.5 * r24 + 0.5 * r12;
  if (r12 !== null) {
    const rAll = trailingReturn(symbol, seq, seq);
    return rAll === null ? r12 : 0.6 * r12 + 0.4 * rAll;
  }
  return trailingReturn(symbol, seq, seq);
}

function mainHeld(state: BarsState): string[] {
  return [...state.positions.keys()].filter((s) => !(sleeve && sleeve.symbol === s));
}

function chooseTarget(state: BarsState, seq: number, rel: number): Map<string, number> {
  const ranked = state.hello.symbols
    .map((s) => s.symbol)
    .map((symbol) => ({ symbol, value: score(symbol, seq) }))
    .filter((x): x is { symbol: string; value: number } => x.value !== null)
    .sort((a, b) => b.value - a.value || (a.symbol < b.symbol ? -1 : 1));
  if (ranked.length === 0) return new Map();

  const breadth = ranked.filter((x) => x.value > 0).length;
  const slots = breadth >= 5 ? 4 : breadth >= 3 ? 3 : 2;
  const capWeight = state.hello.caps.max_weight_bps / 10_000 - CAP_BUFFER;
  // Weak absolute tape: same names, somewhat smaller, more cash buffer.
  const tapeScale = ranked[0]!.value <= 0 ? 0.85 : breadth <= 1 ? 0.92 : 1;
  const weight = capWeight * tapeScale;

  const eligible = ranked.filter(
    (x) => (benchUntil.get(x.symbol) ?? -1) <= rel && !(sleeve && sleeve.symbol === x.symbol),
  );
  const chosen = eligible.slice(0, slots).map((x) => x.symbol);

  // Hysteresis: keep an incumbent that slipped a little rather than churn.
  const cutoff = eligible[Math.min(slots, eligible.length) - 1]?.value ?? -Infinity;
  for (const symbol of mainHeld(state)) {
    if (chosen.includes(symbol)) continue;
    const rank = eligible.findIndex((x) => x.symbol === symbol);
    if (rank < 0 || rank >= slots + HYSTERESIS_RANKS) continue;
    const value = eligible[rank]!.value;
    if (value < cutoff - HYSTERESIS_SCORE || value <= -0.03) continue;
    // Drop the lowest-ranked chosen name that is not itself an incumbent.
    for (let i = chosen.length - 1; i >= 0; i--) {
      if (!mainHeld(state).includes(chosen[i]!)) {
        chosen[i] = symbol;
        break;
      }
    }
  }
  return new Map(chosen.map((symbol) => [symbol, weight]));
}

/** Buys toward `target` at `scale`; only material shortfalls are topped up. */
function buysToward(
  state: BarsState,
  seq: number,
  target: Map<string, number>,
  scale: number,
  slippageBps: number,
  only?: Set<string>,
): OrderInput[] {
  const orders: OrderInput[] = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const reserve = BigInt(CASH_RESERVE_USD) * 10n ** BigInt(state.hello.capital.quote_scale);
  let cashLeft = state.cash > reserve ? state.cash - reserve : 0n;
  for (const [symbol, weight] of target) {
    if (only && !only.has(symbol)) continue;
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held ? state.value(symbol, held.qty) : 0n;
    const desired = BigInt(Math.floor(weight * scale * 1_000_000)) * state.equity / 1_000_000n;
    const shortfall = desired - heldValue;
    const material = BigInt(Math.floor(TOPUP_MIN_FRACTION * 1_000_000)) * state.equity / 1_000_000n;
    if (shortfall <= material && heldValue > 0n) continue;
    if (shortfall < minNotional) continue;
    let amount = shortfall;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount > cashLeft) amount = cashLeft;
    if (amount < minNotional) continue;
    cashLeft -= amount;
    const clientId = `b${seq}-${symbol}`;
    orderKind.set(clientId, 'main-buy');
    orders.push({ side: 'buy', client_id: clientId, symbol, notional_quote_units: amount, max_slippage_bps: slippageBps });
  }
  return orders;
}

/** Sells for names leaving the book or materially over target. */
function sellsToward(state: BarsState, seq: number, target: Map<string, number>, scale: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const symbol of mainHeld(state)) {
    const held = state.positions.get(symbol)!;
    const weight = target.get(symbol);
    if (weight === undefined) {
      const clientId = `s${seq}-${symbol}`;
      orderKind.set(clientId, 'main-sell');
      orders.push({ side: 'sell', client_id: clientId, symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      peakRatio.delete(symbol);
      continue;
    }
    const value = state.value(symbol, held.qty);
    const desired = BigInt(Math.floor(weight * scale * 1_000_000)) * state.equity / 1_000_000n;
    const excess = value - desired;
    const material = BigInt(Math.floor(TRIM_MIN_FRACTION * 1_000_000)) * state.equity / 1_000_000n;
    if (excess > material && value > 0n) {
      const qty = held.qty * excess / value;
      if (qty > 0n) {
        const clientId = `t${seq}-${symbol}`;
        orderKind.set(clientId, 'main-sell');
        orders.push({ side: 'sell', client_id: clientId, symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
  }
  return orders;
}

function sleeveOrders(state: BarsState, seq: number, rel: number): OrderInput[] {
  const orders: OrderInput[] = [];
  if (sleeve && sleeve.qty !== null && rel >= sleeve.sellBar) {
    const held = state.positions.get(sleeve.symbol);
    const qty = held && held.qty < sleeve.qty ? held.qty : sleeve.qty;
    if (qty > 0n) {
      const clientId = `q${seq}-${sleeve.symbol}`;
      orderKind.set(clientId, 'sleeve-sell');
      orders.push({ side: 'sell', client_id: clientId, symbol: sleeve.symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
    sleeve = null;
    return orders;
  }
  if (sleeve) return orders;
  const due = sleeveIndex < SLEEVE_BUY_BARS.length && rel >= SLEEVE_BUY_BARS[sleeveIndex]!;
  const catchUp = rel >= 54 && filledTrades < 10 && rel % 6 === 0;
  if (!due && !catchUp) return orders;
  const symbol = SLEEVE_PREFERENCE.find(
    (s) => state.symbols.has(s) && !state.positions.has(s) && !currentTarget.has(s) && state.close(s) !== null,
  ) ?? state.hello.symbols.map((s) => s.symbol).find(
    (s) => !state.positions.has(s) && !currentTarget.has(s) && state.close(s) !== null,
  );
  if (!symbol) return orders;
  const amount = BigInt(SLEEVE_NOTIONAL_USD) * 10n ** BigInt(state.hello.capital.quote_scale);
  if (state.cash < amount + BigInt(state.hello.fees.min_notional_quote_units)) return orders;
  const clientId = `q${seq}-${symbol}`;
  orderKind.set(clientId, 'sleeve-buy');
  sleeve = { symbol, qty: null, sellBar: rel + SLEEVE_HOLD_BARS, retried: false };
  if (due) sleeveIndex++;
  orders.push({ side: 'buy', client_id: clientId, symbol, notional_quote_units: amount, max_slippage_bps: RETRY_SLIPPAGE_BPS });
  return orders;
}

await runBars({
  onBatch(state, batch) {
    const seq = batch.seq;
    const rel = seq - state.warmupBars;
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      series[seq] = price(state, symbol) ?? series[seq - 1] ?? Number.NaN;
      closes.set(symbol, series);
    }
    if (state.warmingUp) return [];

    // Learn from fills: count trades, capture the sleeve quantity, queue retries.
    for (const fill of batch.fills) {
      const kind = orderKind.get(fill.client_id);
      if (fill.status === 'filled') {
        filledTrades++;
        if (kind === 'sleeve-buy' && sleeve && sleeve.symbol === fill.symbol) sleeve.qty = BigInt(fill.qty);
      } else if (kind === 'main-buy' && currentTarget.has(fill.symbol) && !retries.includes(fill.symbol)) {
        retries.push(fill.symbol);
      } else if (kind === 'sleeve-buy' && sleeve && !sleeve.retried) {
        sleeve.retried = true;
        sleeve.sellBar = rel + SLEEVE_HOLD_BARS;
        const clientId = `q${seq}-${sleeve.symbol}r`;
        orderKind.set(clientId, 'sleeve-buy');
        return [{
          side: 'buy', client_id: clientId, symbol: sleeve.symbol,
          notional_quote_units: BigInt(SLEEVE_NOTIONAL_USD) * 10n ** BigInt(state.hello.capital.quote_scale),
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        }];
      } else if (kind === 'sleeve-buy') {
        sleeve = null;
      }
    }

    if (state.equity > peakEquity) peakEquity = state.equity;

    // Portfolio drawdown exit: protect the 25% guardrail with room to spare.
    const inCooldown = rel < cooldownUntil;
    if (!inCooldown && peakEquity > 0n && mainHeld(state).length > 0 &&
        state.equity * 1000n <= peakEquity * BigInt(Math.floor((1 - EQUITY_DD_EXIT) * 1000))) {
      const orders: OrderInput[] = mainHeld(state).map((symbol) => {
        const clientId = `d${seq}-${symbol}`;
        orderKind.set(clientId, 'main-sell');
        return { side: 'sell', client_id: clientId, symbol, qty: state.positions.get(symbol)!.qty, max_slippage_bps: SELL_SLIPPAGE_BPS };
      });
      currentTarget = new Map();
      pending = null;
      retries = [];
      peakRatio.clear();
      cooldownUntil = rel + DD_COOLDOWN_BARS;
      nextRebalance = cooldownUntil + REBALANCE_EVERY;
      reenterScale = 0.7;
      return [...orders, ...sleeveOrders(state, seq, rel)];
    }

    // Disaster exits, checked every bar.
    const disaster: OrderInput[] = [];
    for (const symbol of mainHeld(state)) {
      const held = state.positions.get(symbol)!;
      if (held.cost <= 0n) continue;
      const ratio = Number(state.value(symbol, held.qty)) / Number(held.cost);
      const peak = Math.max(peakRatio.get(symbol) ?? ratio, ratio);
      peakRatio.set(symbol, peak);
      if (ratio <= 1 - DISASTER_LOSS || ratio <= peak - DISASTER_FROM_PEAK) {
        const clientId = `x${seq}-${symbol}`;
        orderKind.set(clientId, 'main-sell');
        disaster.push({ side: 'sell', client_id: clientId, symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        benchUntil.set(symbol, rel + BENCH_BARS);
        peakRatio.delete(symbol);
        currentTarget.delete(symbol);
      }
    }
    if (disaster.length > 0) {
      // Replacement names are chosen next bar, after the sells settle.
      pending = { target: chooseTarget(state, seq, rel), scale: 1 };
      currentTarget = pending.target;
      retries = [];
      return [...disaster, ...sleeveOrders(state, seq, rel)];
    }

    if (inCooldown) return sleeveOrders(state, seq, rel);

    // Re-entry after a drawdown exit, staged smaller.
    if (rel === cooldownUntil && currentTarget.size === 0) {
      currentTarget = chooseTarget(state, seq, rel);
      return [...buysToward(state, seq, currentTarget, reenterScale, BUY_SLIPPAGE_BPS), ...sleeveOrders(state, seq, rel)];
    }

    // Buys queued behind yesterday's sells, plus one wider retry of refused buys.
    if (pending) {
      const book = pending;
      pending = null;
      currentTarget = book.target;
      const orders = buysToward(state, seq, book.target, book.scale, BUY_SLIPPAGE_BPS);
      return [...orders, ...sleeveOrders(state, seq, rel)];
    }
    if (retries.length > 0) {
      const only = new Set(retries.filter((s) => currentTarget.has(s) && !state.positions.has(s)));
      retries = [];
      if (only.size > 0) {
        return [...buysToward(state, seq, currentTarget, 1, RETRY_SLIPPAGE_BPS, only), ...sleeveOrders(state, seq, rel)];
      }
    }

    const isEntry = rel === FIRST_ENTRY_BAR || rel === FULL_ENTRY_BAR;
    const isRebalance = rel >= nextRebalance;
    if (isEntry || isRebalance) {
      if (isRebalance) nextRebalance = rel + REBALANCE_EVERY;
      const scale = rel === FIRST_ENTRY_BAR ? FIRST_STAGE_SCALE : 1;
      const target = chooseTarget(state, seq, rel);
      currentTarget = target;
      const sells = sellsToward(state, seq, target, scale);
      if (sells.length > 0) {
        pending = { target, scale };
        return [...sells, ...sleeveOrders(state, seq, rel)];
      }
      return [...buysToward(state, seq, target, scale, BUY_SLIPPAGE_BPS), ...sleeveOrders(state, seq, rel)];
    }

    return sleeveOrders(state, seq, rel);
  },
});
