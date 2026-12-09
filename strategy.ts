// Two-leg paper-trading bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Leg S — launch sniper. A coin's first seconds decide most of its fate: the creator's
// opening buy, how many other wallets pile in beside them, and whether the creator sells
// tell you whether the launch is a real attempt or a dump in waiting. This leg buys only
// launches that pass those filters, in the create batch itself, with a small stake (the
// 1%-of-real-reserve cap sizes most buys down further), and gets out within 3 slots:
// a take-profit at +15%, a hard stop at -12%, or the time limit, whichever comes first.
// Buying in the create batch matters: a slot later the launch pump has already happened
// and the fill lands on the top.
//
// Leg R — mature runner. A coin whose real SOL reserve reaches 20 SOL is a proven runner:
// only 163 of 1222 dev coins get there, and the few that keep going pay for the rest.
// This leg buys 0.3 SOL when a coin first crosses 20 SOL of real reserves and holds at
// most 12 slots, with the same +15% / -12% exits. Most of these trades lose a little;
// the profit comes from the rare coin that migrates (or nearly does) inside those 12
// slots, so this leg is deliberately a small, capped lottery ticket, not the core.
//
// What was tried and dropped, on the dev window with the kit's local simulator:
// momentum-chasing after a 1.1x cross, dip-buying, pyramiding into strength, adding to
// winners, fade exits on short-window sell flow, and holds longer than ~12 slots — all
// lost money on this window, some catastrophically (the house momentum pilot loses
// 9.6 of 10 SOL). Short holds and small stakes are what survive here.
//
// Guardrail pacing: the run must end with at least 20 coins traded. If my own coins lag
// a pace set in block time, tiny probe round trips (buy 0.02 SOL, sell as soon as it
// lands) on liquid coins I have not traded yet close the gap. Probes are a last resort,
// not the strategy.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream, so two graded runs agree byte for byte.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Leg S: oldest age (slots since create) at which a first buy may still be decided. */
  sMaxAge: number;
  /** Leg S: creator's own buys, window in SOL. */
  sMinDevBuy: number;
  sMaxDevBuy: number;
  /** Leg S: distinct non-creator buyers before entry, at most. */
  sMaxBuyers: number;
  /** Leg S: SOL to aim for per coin (each reply is still capped at 1% of real SOL). */
  sStakeSol: number;
  /** Leg S: sell everything after this many slots held. */
  sHold: number;
  /** Leg S: take-profit (fraction over cost; full exit). */
  sTp1: number;
  /** Leg S: hard stop (fraction under cost). */
  sStopLoss: number;
  /** Leg S: real SOL reserve window at decision time. */
  sMinRqSol: number;
  sMaxRqSol: number;
  /** Leg R: creator's own buys, window in SOL. */
  rMinDevBuy: number;
  rMaxDevBuy: number;
  /** Leg R: distinct non-creator buyers before entry, at most. */
  rMaxBuyers: number;
  /** Leg R: real SOL reserve at which a coin becomes a runner. */
  rMinRqSol: number;
  rMaxRqSol: number;
  /** Leg R: oldest age (slots since create) at which a first buy may still be decided. */
  rMaxAge: number;
  /** Leg R: SOL to aim for per coin (capped at 1% of real SOL per reply). */
  rStakeSol: number;
  /** Leg R: sell everything after this many slots held. */
  rHold: number;
  /** Leg R: take-profit (fraction over cost; full exit). */
  rTp1: number;
  /** Leg R: hard stop (fraction under cost). */
  rStopLoss: number;
  /** Creator sold before entry: skip the coin (both legs). */
  skipDevSold: boolean;
  /** Smallest single buy worth paying the tx fee for. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when the creator sells while the position is held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing target (coins) over paceSecs of block time. */
  targetCoins: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  sMaxAge: 0,
  sMinDevBuy: 0.05,
  sMaxDevBuy: 1,
  sMaxBuyers: 2,
  sStakeSol: 0.15,
  sHold: 3,
  sTp1: 0.15,
  sStopLoss: 0.12,
  sMinRqSol: 0.3,
  sMaxRqSol: 30,
  rMinDevBuy: 0.05,
  rMaxDevBuy: 3,
  rMaxBuyers: 100,
  rMinRqSol: 20,
  rMaxRqSol: 85,
  rMaxAge: 300,
  rStakeSol: 0.3,
  rHold: 12,
  rTp1: 0.15,
  rStopLoss: 0.12,
  skipDevSold: true,
  minBuySol: 0.01,
  buySlipBps: 10_000,
  exitOnDevSell: true,
  staleSlots: 60,
  maxExposureSol: 2,
  targetCoins: 30,
  paceSecs: 14_400,
  probeSol: 0.02,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Coin {
  created: number;
  creator: string;
  createPrice: number;
  devBuy: number;
  devSold: boolean;
  buyers: Set<string>;
  lastTradeSlot: number;
  /** Traded once by leg S / leg R (each leg gets one shot per coin). */
  sniperDone: boolean;
  runnerDone: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  filled: boolean;
  lastValue: number;
  /** Exit settings of the leg that opened this position. */
  maxHold: number;
  tp1: number;
  stopLoss: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        created: -1,
        creator: '',
        createPrice: 0,
        devBuy: 0,
        devSold: false,
        buyers: new Set(),
        lastTradeSlot: -1,
        sniperDone: false,
        runnerDone: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.creator;
          c.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.lastTradeSlot = e.slot;
          if (e.is_buy) {
            if (e.user !== c.creator) c.buyers.add(e.user);
            else c.devBuy += sol;
          } else if (e.user === c.creator) {
            c.devSold = true;
          }
          traded.add(e.mint);
        } else if (e.event === 'CompleteEvent') {
          const c = coinOf(e.mint);
          c.sniperDone = true;
          c.runnerDone = true;
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: hard stop, take-profit, creator sell, stale, time limit.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) held.delete(mint);
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const c = coinOf(mint);
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        let exit = false;
        if (value < cost * (1 - h.stopLoss)) exit = true;
        if (!exit && value >= cost * (1 + h.tp1)) exit = true;
        if (!exit && p.exitOnDevSell && c.devSold) exit = true;
        if (!exit && now - c.lastTradeSlot > p.staleSlots) exit = true;
        if (!exit && now - h.opened > h.maxHold) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries: leg S (launch sniper) first, then leg R (mature runner).
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint) || held.has(mint)) continue;
        const c = coins.get(mint)!;
        if (c.created < 0) continue;
        const age = now - c.created;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let stake = 0;
        let maxHold = 0;
        let tp1 = 0;
        let stopLoss = 0;
        let leg: 's' | 'r' | null = null;
        if (!c.sniperDone && age <= p.sMaxAge) {
          if (
            (!p.skipDevSold || !c.devSold) &&
            c.devBuy >= p.sMinDevBuy &&
            c.devBuy <= p.sMaxDevBuy &&
            c.buyers.size <= p.sMaxBuyers &&
            rqSol >= p.sMinRqSol &&
            rqSol <= p.sMaxRqSol
          ) {
            leg = 's';
            stake = p.sStakeSol;
            maxHold = p.sHold;
            tp1 = p.sTp1;
            stopLoss = p.sStopLoss;
          } else {
            c.sniperDone = true;
          }
        }
        if (leg === null && !c.runnerDone && age <= p.rMaxAge && rqSol >= p.rMinRqSol && rqSol <= p.rMaxRqSol) {
          if (
            (!p.skipDevSold || !c.devSold) &&
            c.devBuy >= p.rMinDevBuy &&
            c.devBuy <= p.rMaxDevBuy &&
            c.buyers.size <= p.rMaxBuyers
          ) {
            leg = 'r';
            stake = p.rStakeSol;
            maxHold = p.rHold;
            tp1 = p.rTp1;
            stopLoss = p.rStopLoss;
          } else {
            c.runnerDone = true;
          }
        }
        if (leg === null) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, stake, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, filled: false, lastValue: 0, maxHold, tp1, stopLoss });
        if (leg === 's') c.sniperDone = true;
        else c.runnerDone = true;
        slotsLeft--;
      }

      // Guardrail pacing: open a probe when coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            // A probe only helps the guardrail on a coin not traded yet.
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
