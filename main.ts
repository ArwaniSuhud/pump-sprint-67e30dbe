// Two-Lane Ledger — a deterministic paper-trading bot for the pump.fun 6h sprint.
//
// The replay charges roughly 1.25% curve fees per side plus a fixed tx fee per
// order, so the bot only pays those tolls when the crowd has already shown up:
// a young curve, several distinct non-creator buyers, buy flow dominating sell
// flow, and the creator still holding. It runs two lanes:
//   lane A (conviction): strict early-momentum filter, meaningful stake, and
//     paced by a long cooldown so fee churn cannot bleed the account;
//   lane B (ledger filler): minimum-size round trips on merely-decent curves,
//     paced so the 20-distinct-mint guardrail is met inside a 6h window even
//     if lane A stays picky. A filler loss is capped near 0.001 SOL by size.
// Exits are mechanical: take-profit, stop-loss, a trailing stop once a trade
// has proven itself, creator-sell ejection, stale/flow-flip exits, max hold.
// No clock, no randomness, no network, no files: hello, batch and orders only.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const lamports = (sol: number): bigint => BigInt(Math.round(sol * 1e9));

// ---- lane A: conviction entries -------------------------------------------
const A_MAX_AGE_SLOTS = 10; // the qualifying bundle lands near the creation slot
const A_MIN_BUYERS = 4; // distinct non-creator buyers
const A_MIN_FLOW = 2.0; // buy SOL / sell SOL since creation
const A_MIN_CREATOR_BUY = 0.3; // creator must have skin in the game (SOL)
const A_RUNUP_MIN = 1.15; // price vs creation price: real money already moved it
const A_RUNUP_MAX = 2.0; // ...but not already vertical
const A_REAL_MIN = 8; // real SOL reserve band (SOL): deep enough for size
const A_REAL_MAX = 30;
const A_STAKE = 0.12; // first buy (SOL), shrunk only by the 1%-of-reserve cap
const A_STAKE_MIN = 0.08;
const A_COOLDOWN_SLOTS = 6000; // pace conviction entries; churn is the enemy
const A_TAKE_PROFIT = 0.25;
const A_MAX_HOLD = 200; // slots

// ---- lane B: guardrail filler ----------------------------------------------
const B_MAX_AGE_SLOTS = 30;
const B_MIN_BUYERS = 5;
const B_MIN_FLOW = 2.0;
const B_RUNUP_MIN = 1.1;
const B_RUNUP_MAX = 2.5;
const B_STAKE = 0.012; // just over the 0.01 SOL round-trip guardrail floor
const B_TAKE_PROFIT = 0.18;
const B_MAX_HOLD = 180;
const B_TARGET_MINTS = 34; // distinct mints to bank, guardrail asks 20
const B_PACE_SLOTS = 1600; // one new mint per this many slots of window

// ---- shared risk ------------------------------------------------------------
const STOP_LOSS = -0.05;
const TRAIL_ARM = 0.08; // trailing stop arms after +8%
const TRAIL_DROP = 0.04; // ...and fires 4 points below the peak return
const STALE_SLOTS = 50; // no trades for this long and not winning: leave
const BIG_SELL_SOL = 0.6; // a single dump this size vetoes entry
const CASH_RESERVE = 0.3; // SOL never committed
const MAX_BUYS_PER_BATCH = 2;
const BUY_SLIPPAGE_BPS = 300; // tolerate the 2-slot latency, not a vertical chase
const SELL_SLIPPAGE_BPS = 300; // exits retry next batch if the price gapped
const VALUE_HAIRCUT = 0.985; // fees + price impact on the way out

interface MintInfo {
  fromCreate: boolean;
  createdSlot: number;
  creator: string;
  firstPrice: number;
  lastPrice: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  creatorBuySol: number;
  creatorSold: boolean;
  biggestSellSol: number;
  lastTradeSlot: number;
}

interface HeldMeta {
  lane: 'A' | 'B';
  entrySlot: number;
  peakRet: number;
}

const mints = new Map<string, MintInfo>();
const held = new Map<string, HeldMeta>();
const everBought = new Set<string>();
const pendingLane = new Map<string, 'A' | 'B'>();
let startSlot = -1;
let peakEquity = 0;
let lastLaneASlot = -1_000_000_000;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function solOf(lamportText: string): number {
  return Number(BigInt(lamportText)) / 1e9;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      mints.set(e.mint, {
        fromCreate: true,
        createdSlot: e.slot,
        creator: e.creator,
        firstPrice: p,
        lastPrice: p,
        buyers: new Set(),
        buySol: 0,
        sellSol: 0,
        creatorBuySol: 0,
        creatorSold: false,
        biggestSellSol: 0,
        lastTradeSlot: e.slot,
      });
    } else if (e.event === 'TradeEvent') {
      let info = mints.get(e.mint);
      if (!info) {
        // First seen mid-life (created before the window): age is unknown, so
        // anchor it now; the age filters will treat it as newborn, which the
        // buyer/flow/run-up filters still have to approve.
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        info = {
          fromCreate: false,
          createdSlot: e.slot,
          creator: e.creator,
          firstPrice: p,
          lastPrice: p,
          buyers: new Set(),
          buySol: 0,
          sellSol: 0,
          creatorBuySol: 0,
          creatorSold: false,
          biggestSellSol: 0,
          lastTradeSlot: e.slot,
          };
        mints.set(e.mint, info);
      }
      const sol = solOf(e.sol_amount);
      info.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      info.lastTradeSlot = e.slot;
      if (e.is_buy) {
        info.buySol += sol;
        if (e.user === info.creator) info.creatorBuySol += sol;
        else info.buyers.add(e.user);
      } else {
        info.sellSol += sol;
        if (sol > info.biggestSellSol) info.biggestSellSol = sol;
        if (e.user === info.creator) info.creatorSold = true;
      }
    }
  }
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled') {
      everBought.add(f.mint);
      if (!held.has(f.mint)) {
        held.set(f.mint, {
          lane: pendingLane.get(f.mint) ?? 'B',
          entrySlot: f.slot,
          peakRet: 0,
        });
      }
      pendingLane.delete(f.mint);
    }
    if (f.side === 'buy' && f.status !== 'filled') pendingLane.delete(f.mint);
  }
}

function flowRatio(info: MintInfo): number {
  return info.buySol / Math.max(info.sellSol, 0.001);
}

function positionReturn(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || pos.cost_lamports <= 0n) return null;
  const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
  if (p <= 0) return null;
  const value = Number(pos.token_amount) * p * VALUE_HAIRCUT;
  return value / Number(pos.cost_lamports) - 1;
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / 1e9;
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve) continue;
    const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    total += (Number(pos.token_amount) * p * VALUE_HAIRCUT) / 1e9;
  }
  return total;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') selling.add(p.order.mint);

  for (const [mint, pos] of state.positions) {
    if (selling.has(mint)) continue;
    const meta = held.get(mint) ?? {
      lane: 'B' as const,
      entrySlot: batch.slot,
      peakRet: 0,
    };
    held.set(mint, meta);
    const info = mints.get(mint);
    const ret = positionReturn(state, mint);
    if (ret !== null && ret > meta.peakRet) meta.peakRet = ret;
    const heldSlots = batch.slot - meta.entrySlot;
    const tp = meta.lane === 'A' ? A_TAKE_PROFIT : B_TAKE_PROFIT;
    const maxHold = meta.lane === 'A' ? A_MAX_HOLD : B_MAX_HOLD;

    let leave = false;
    if (info?.creatorSold) leave = true;
    else if (ret !== null && ret >= tp) leave = true;
    else if (ret !== null && ret <= STOP_LOSS) leave = true;
    else if (ret !== null && meta.peakRet >= TRAIL_ARM && ret <= meta.peakRet - TRAIL_DROP) leave = true;
    else if (heldSlots >= maxHold) leave = true;
    else if (info && batch.slot - info.lastTradeSlot >= STALE_SLOTS && (ret ?? 0) < 0.02) leave = true;
    if (!leave) continue;
    orders.push({
      side: 'sell',
      mint,
      token_amount: pos.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    held.delete(mint);
  }
  return orders;
}

interface Candidate {
  mint: string;
  lane: 'A' | 'B';
  stakeSol: number;
  score: number;
}

function entryCandidates(state: BotState, batch: Batch, drawdown: number): Candidate[] {
  const touched = new Set<string>();
  for (const e of batch.events) if (e.event === 'TradeEvent') touched.add(e.mint);

  const elapsed = Math.max(0, batch.slot - startSlot);
  const desiredMints = Math.min(B_TARGET_MINTS, 4 + Math.floor(elapsed / B_PACE_SLOTS));
  const banked = everBought.size + pendingLane.size;
  const fillerOpen = banked < desiredMints && drawdown < 0.2;
  const stakeScale = drawdown > 0.12 ? 0.5 : 1;

  const out: Candidate[] = [];
  for (const mint of touched) {
    if (everBought.has(mint) || pendingLane.has(mint) || state.positions.has(mint)) continue;
    const info = mints.get(mint);
    const curve = state.curves.get(mint);
    if (!info || !info.fromCreate || !curve || curve.complete || info.firstPrice <= 0) continue;
    if (info.creatorSold || info.biggestSellSol >= BIG_SELL_SOL) continue;
    const age = batch.slot - info.createdSlot;
    const runup = info.lastPrice / info.firstPrice;
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    const maxBuySol = Number(state.maxBuyLamports(mint)) / 1e9;
    const flow = flowRatio(info);

    const laneA =
      batch.slot - lastLaneASlot >= A_COOLDOWN_SLOTS &&
      info.sellSol === 0 &&
      age <= A_MAX_AGE_SLOTS &&
      info.buyers.size >= A_MIN_BUYERS &&
      flow >= A_MIN_FLOW &&
      info.creatorBuySol >= A_MIN_CREATOR_BUY &&
      runup >= A_RUNUP_MIN &&
      runup <= A_RUNUP_MAX &&
      realSol >= A_REAL_MIN &&
      realSol <= A_REAL_MAX;
    if (laneA) {
      const stake = Math.min(A_STAKE * stakeScale, maxBuySol);
      if (stake >= A_STAKE_MIN) {
        out.push({
          mint,
          lane: 'A',
          stakeSol: stake,
          score: 100 + info.buyers.size * 2 + Math.min(flow, 6) + runup,
        });
        continue;
      }
    }
    const laneB =
      fillerOpen &&
      age <= B_MAX_AGE_SLOTS &&
      info.buyers.size >= B_MIN_BUYERS &&
      flow >= B_MIN_FLOW &&
      runup >= B_RUNUP_MIN &&
      runup <= B_RUNUP_MAX &&
      maxBuySol >= B_STAKE;
    if (laneB) {
      out.push({
        mint,
        lane: 'B',
        stakeSol: B_STAKE,
        score: info.buyers.size + Math.min(flow, 4),
      });
    }
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

function prune(slot: number): void {
  if (mints.size < 4000) return;
  for (const [mint, info] of mints) {
    if (slot - info.lastTradeSlot > 3000 && !held.has(mint)) mints.delete(mint);
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startSlot < 0) startSlot = batch.slot;
    ingest(batch);
    prune(batch.slot);

    const equity = equitySol(state);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? Math.max(0, 1 - equity / peakEquity) : 0;

    const orders: OrderInput[] = exitOrders(state, batch);
    const room = state.hello.caps.max_orders_per_batch - orders.length;
    if (room <= 0) return orders.slice(0, state.hello.caps.max_orders_per_batch);

    let freeSol = Number(state.freeCashLamports()) / 1e9 - CASH_RESERVE;
    const buys: OrderInput[] = [];

    let openCount = state.committedPositionCount();
    for (const cand of entryCandidates(state, batch, drawdown)) {
      if (buys.length >= MAX_BUYS_PER_BATCH || buys.length >= room) break;
      // Lane B never takes the last seat: a conviction entry may need it.
      const seatCap = cand.lane === 'A' ? state.hello.caps.max_open_positions : state.hello.caps.max_open_positions - 1;
      if (openCount >= seatCap) continue;
      if (cand.stakeSol > freeSol) continue;
      freeSol -= cand.stakeSol;
      openCount += 1;
      if (cand.lane === 'A') lastLaneASlot = batch.slot;
      pendingLane.set(cand.mint, cand.lane);
      buys.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: lamports(cand.stakeSol),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
    }

    return [...orders, ...buys];
  },
});
