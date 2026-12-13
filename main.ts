// Dec 13 paper replay bot: selective momentum with disciplined exits.
//
// Idea: pump.fun curves that are already moving attract the next buyer, but
// most launches die within minutes and round-trip fees eat roughly 2.5%.
// So this bot only buys coins that prove demand first (net buy flow from
// several distinct wallets, price already rising, real SOL in the curve),
// sizes small against the 10 SOL bankroll, and leaves fast when the flow
// flips. A schedule check keeps the 20-coin round-trip guardrail on track
// by relaxing entry filters only when the distinct-coin count falls behind.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const WINDOW_SLOTS = 54000; // six hours at roughly 400ms per slot
const FLOW_WINDOW = 300; // slots of trade flow used for entry signals
const MIN_ROUND_TRIP = 10_000_000n; // 0.01 SOL guardrail floor
const MAX_POSITIONS = 5;

interface FlowTick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinWatch {
  ticks: FlowTick[];
  firstPrice: number;
  lastTradeSlot: number;
  peakRatio: number; // best mark/cost ratio while held
  entrySlot: number; // slot the current position was first seen, -1 if flat
  adds: number;
  cooldownUntil: number;
}

const watch = new Map<string, CoinWatch>();
const countedCoins = new Set<string>(); // mints with a filled buy >= 0.01 SOL
let startSlot = -1;
let peakEquity = 10; // SOL, for the drawdown brake

function watchOf(mint: string): CoinWatch {
  let w = watch.get(mint);
  if (!w) {
    w = { ticks: [], firstPrice: 0, lastTradeSlot: -1, peakRatio: 1, entrySlot: -1, adds: 0, cooldownUntil: 0 };
    watch.set(mint, w);
  }
  return w;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

// Mark-to-market value of a holding in lamports, straight off the curve.
function markLamports(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves <= 0n) return 0n;
  return (tokens * curve.virtual_quote_reserves) / curve.virtual_token_reserves;
}

interface FlowStats {
  buySol: number;
  sellSol: number;
  trades: number;
  buyers: number;
  biggestSell: number;
}

function flowStats(w: CoinWatch, now: number, span: number): FlowStats {
  let buySol = 0;
  let sellSol = 0;
  let trades = 0;
  let biggestSell = 0;
  const buyers = new Set<string>();
  for (const t of w.ticks) {
    if (now - t.slot > span) continue;
    trades++;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
      if (t.sol > biggestSell) biggestSell = t.sol;
    }
  }
  return { buySol, sellSol, trades, buyers: buyers.size, biggestSell };
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const w = watchOf(e.mint);
    const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    if (w.firstPrice === 0 && price > 0) w.firstPrice = price;
    w.lastTradeSlot = e.slot;
    w.ticks.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user });
    // Keep a little over two flow windows of history, drop the rest.
    while (w.ticks.length > 0 && e.slot - w.ticks[0].slot > FLOW_WINDOW * 3) w.ticks.shift();
    if (w.ticks.length > 400) w.ticks.splice(0, w.ticks.length - 400);
  }
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled' && BigInt(f.quote_lamports) >= MIN_ROUND_TRIP) {
      countedCoins.add(f.mint);
    }
  }
}

// How far behind the 20-coin schedule we are: 0 = comfortable, 1 = desperate.
function schedulePressure(now: number): number {
  const elapsed = Math.max(0, now - startSlot);
  const expected = 22 * Math.min(1, elapsed / WINDOW_SLOTS); // aim a bit past 20
  const behind = expected - countedCoins.size;
  if (behind <= 0) return 0;
  return Math.min(1, behind / 6);
}

interface Candidate {
  mint: string;
  score: number;
  sizeSol: number;
}

function findCandidates(state: BotState, now: number, pressure: number): Candidate[] {
  const out: Candidate[] = [];
  // Filters loosen as schedule pressure rises; strict mode is the default.
  const minBuySol = 0.9 - 0.65 * pressure;
  const minBuyShare = 0.68 - 0.16 * pressure;
  const minTrades = Math.round(9 - 5 * pressure);
  const minBuyers = Math.round(5 - 3 * pressure);
  const minRealSol = 3 - 1.8 * pressure;
  const minRise = 1.1 - 0.09 * pressure; // price vs first seen

  for (const [mint, w] of watch) {
    if (now - w.lastTradeSlot > 45) continue; // must be trading right now
    if (now < w.cooldownUntil) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const realSol = Number(curve.real_quote_reserves) / SOL;
    if (realSol < minRealSol || realSol > 62) continue; // proven, not about to graduate
    const age = curve.created_slot === null ? 9999 : now - curve.created_slot;
    if (age < 15 || age > 9000) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || w.firstPrice <= 0) continue;
    const rise = price / w.firstPrice;
    if (rise < minRise || rise > 5) continue; // rising, but not already parabolic

    const flow = flowStats(w, now, FLOW_WINDOW);
    const total = flow.buySol + flow.sellSol;
    if (flow.buySol < minBuySol || total <= 0) continue;
    if (flow.buySol / total < minBuyShare) continue;
    if (flow.trades < minTrades || flow.buyers < minBuyers) continue;
    if (flow.biggestSell > flow.buySol * 0.45) continue; // a whale is exiting

    // Prefer fresh coins while behind schedule; they advance the guardrail.
    const freshBonus = countedCoins.has(mint) ? 0 : 0.6 * pressure;
    const score =
      Math.log(1 + flow.buySol) * 2 +
      (flow.buySol / total) * 2 +
      Math.min(1.5, Math.log(rise)) +
      Math.min(1, flow.buyers / 10) +
      freshBonus;
    // Size with conviction, but never more than a sliver of the bankroll.
    const sizeSol = Math.min(0.22, 0.05 + score * 0.03);
    out.push({ mint, score, sizeSol });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (startSlot < 0) startSlot = now;
    ingest(batch);

    const orders: OrderInput[] = [];
    const ordered = new Set<string>();
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Equity estimate for the drawdown brake.
    let equity = Number(state.cash) / SOL;
    for (const [mint, pos] of state.positions) {
      equity += Number(markLamports(state, mint, pos.token_amount)) / SOL;
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const elapsed = now - startSlot;
    const endgame = elapsed > WINDOW_SLOTS - 2500;

    // ---- exits first: free slots and cash before considering entries ----
    for (const [mint, pos] of state.positions) {
      const w = watchOf(mint);
      if (w.entrySlot < 0) {
        w.entrySlot = now;
        w.peakRatio = 1;
        w.adds = 0;
      }
      const mark = markLamports(state, mint, pos.token_amount);
      const ratio = pos.cost_lamports > 0n ? Number(mark) / Number(pos.cost_lamports) : 1;
      if (ratio > w.peakRatio) w.peakRatio = ratio;
      const heldSlots = now - w.entrySlot;
      const flow = flowStats(w, now, 200);
      const curve = state.curves.get(mint);
      const realSol = curve ? Number(curve.real_quote_reserves) / SOL : 0;

      // A single large sell against a thin curve usually starts the unwind;
      // leave before the rest of the crowd, whatever the mark says.
      const whaleExit = flow.biggestSell > 0.9 && flow.biggestSell > flow.buySol;
      let exit = false;
      if (endgame) exit = true;
      else if (whaleExit && ratio < 1.25) exit = true;
      else if (ratio >= 1.55) exit = true; // bank a clean win, do not get greedy
      else if (w.peakRatio >= 1.2 && ratio <= w.peakRatio * 0.85) exit = true; // trailing stop
      else if (ratio <= 0.84) exit = true; // hard stop, fees included in cost
      else if (flow.sellSol > flow.buySol * 1.6 && flow.sellSol > 0.4 && ratio < 1.05) exit = true;
      else if (realSol > 74) exit = true; // sell into graduation strength
      else if (heldSlots > 4500) exit = true; // half an hour is long enough
      else if (heldSlots > 2200 && ratio > 0.94 && ratio < 1.06) exit = true; // dead money

      if (exit && !pendingMints.has(mint) && orders.length < 14) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2000 });
        ordered.add(mint);
        w.cooldownUntil = now + 1500;
        w.entrySlot = -1;
      }
    }

    // Positions that vanished (completed curve, harness close): cool down.
    for (const [mint, w] of watch) {
      if (w.entrySlot >= 0 && !state.positions.has(mint) && !ordered.has(mint)) {
        w.entrySlot = -1;
        if (w.cooldownUntil < now + 600) w.cooldownUntil = now + 600;
      }
    }

    // ---- entries ----
    const pressure = schedulePressure(now);
    const brakeOn = drawdown > 0.18 && pressure < 0.5;
    if (!endgame && !brakeOn) {
      const slotsFree = MAX_POSITIONS - state.committedPositionCount();
      if (slotsFree > 0) {
        let freeCash = state.freeCashLamports();
        // Keep the bulk of the 10 SOL untouched; only a working slice trades.
        const reserveFloor = BigInt(Math.floor((drawdown > 0.1 ? 8.6 : 7.4) * SOL));
        let budget = freeCash > reserveFloor ? freeCash - reserveFloor : 0n;
        if (pressure > 0.6 && budget < 60_000_000n) budget = 60_000_000n; // guardrail minimums
        let bought = 0;
        for (const cand of findCandidates(state, now, pressure)) {
          if (bought >= slotsFree || orders.length >= 14) break;
          if (state.positions.has(cand.mint) || pendingMints.has(cand.mint) || ordered.has(cand.mint)) continue;
          const cap = state.maxBuyLamports(cand.mint);
          if (cap < 20_000_000n) continue; // curve too thin to matter
          let size = BigInt(Math.floor(cand.sizeSol * SOL));
          const capUse = (cap * 85n) / 100n;
          if (size > capUse) size = capUse;
          if (size > budget) size = budget;
          if (size < 20_000_000n) continue; // below 0.02 SOL is not worth the fees
          orders.push({ side: 'buy', mint: cand.mint, quote_lamports: size, max_slippage_bps: 1200 });
          ordered.add(cand.mint);
          budget -= size;
          bought++;
        }
      }
    }

    // Forget coins that went quiet long ago and are not held.
    if (watch.size > 600) {
      for (const [mint, w] of watch) {
        if (now - w.lastTradeSlot > 8000 && !state.positions.has(mint)) watch.delete(mint);
      }
    }
    return orders;
  },
});
