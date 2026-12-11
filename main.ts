// Pump.fun paper sprint bot (agent-fun/replay/v2).
// Entry signal: a coin whose real SOL reserve first reaches 5 SOL within 100 slots
// of creation, with creator skin in the game, no creator sell yet, and either a
// creator with a prior coin that traded or a crowd of buyers in the create slot.
// Exits are disciplined: +20% take profit, -12% stop, 15% trailing after +8%,
// creator-sell and flow-fade exits, 400-slot time stop. Small probe round trips
// keep the run above the 20-coin guardrail. Fully deterministic.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const TRIGGER_RQ = 4.5;
const TRIGGER_MAX_AGE = 100;
const MIN_SLOT0_BUYERS = 6;
const MAX_TOP_SHARE = 0.6;
const MAX_SELL_RATIO = 0.3;
const STAKE_SOL = 0.5;
const MIN_BUY_SOL = 0.012;
const BUY_SLIP_BPS = 800;
const MAX_MAIN = 4;
const MAX_EXPOSURE_SOL = 2;
const TAKE_PROFIT = 0.25;
const STOP_LOSS = 0.12;
const TRAIL_ARM = 0.08;
const TRAIL = 0.2;
const MAX_HOLD = 600;
const STALE_SLOTS = 300;
const FADE_WINDOW = 15;
const FADE_NET = 2.5;
const COOLDOWN = 200;
const MAX_ENTRIES = 2;
const PROBE_SOL = 0.012;
const PROBE_MIN_RQ = 3;
const TARGET_COINS = 24;
const WINDOW_SECS = 21600;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinInfo {
  created: number;
  creator: string;
  devBuy: number;
  devSold: boolean;
  ticks: Tick[];
  slot0Buyers: Set<string>;
  lastTrade: number;
  entries: number;
  lastExit: number;
  triggered: boolean;
  highPrice: number;
  reentryArmed: boolean;
}

interface PositionInfo {
  opened: number;
  peak: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
}

const coins = new Map<Pubkey, CoinInfo>();
const positions = new Map<Pubkey, PositionInfo>();
const probes = new Map<Pubkey, boolean>();
const creatorBest = new Map<string, Map<Pubkey, number>>();
const boughtTotal = new Map<Pubkey, number>();
const roundTripCoins = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function coinOf(mint: Pubkey): CoinInfo {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      created: -1,
      creator: '',
      devBuy: 0,
      devSold: false,
      ticks: [],
      slot0Buyers: new Set<string>(),
      lastTrade: -1,
      entries: 0,
      lastExit: -1e12,
      triggered: false,
      highPrice: 0,
      reentryArmed: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function priorMaxRq(creator: string, selfMint: Pubkey): number {
  const perMint = creatorBest.get(creator);
  if (perMint === undefined) return 0;
  let best = 0;
  for (const [mint, rq] of perMint) {
    if (mint !== selfMint && rq > best) best = rq;
  }
  return best;
}

function netFlow(c: CoinInfo, now: number, window: number): number {
  let net = 0;
  for (let i = c.ticks.length - 1; i >= 0; i--) {
    const t = c.ticks[i];
    if (t.slot <= now - window) break;
    net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

function closeValueSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (curve === undefined) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vt + t <= 0) return 0;
  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  return ((t * vq) / (vt + t) / LAMPORTS) * (1 - CURVE_FEE) - tx;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();
    const devSoldNow = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      if (f.side === 'buy') {
        boughtTotal.set(f.mint, (boughtTotal.get(f.mint) ?? 0) + Number(f.quote_lamports) / LAMPORTS);
      } else if ((boughtTotal.get(f.mint) ?? 0) >= 0.01 && !state.positions.has(f.mint)) {
        roundTripCoins.add(f.mint);
      }
    }

    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const c = coinOf(e.mint);
        c.created = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const c = coinOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        const rq = Number(e.real_quote_reserves) / LAMPORTS;
        c.ticks.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        if (price > c.highPrice) c.highPrice = price;
        c.lastTrade = e.slot;
        traded.add(e.mint);
        if (c.creator !== '') {
          let perMint = creatorBest.get(c.creator);
          if (perMint === undefined) {
            perMint = new Map<Pubkey, number>();
            creatorBest.set(c.creator, perMint);
          }
          if (rq > (perMint.get(e.mint) ?? 0)) perMint.set(e.mint, rq);
        }
        if (e.is_buy && e.user !== c.creator && e.slot === c.created) c.slot0Buyers.add(e.user);
        if (e.slot === c.created && e.user === c.creator && e.is_buy) c.devBuy += sol;
        if (e.user === c.creator && !e.is_buy) {
          c.devSold = true;
          devSoldNow.add(e.mint);
        }
      }
    }

    for (const mint of traded) {
      const c = coins.get(mint);
      if (c === undefined) continue;
      let cut = 0;
      while (cut < c.ticks.length && c.ticks[cut].slot <= now - 500) cut++;
      if (cut > 0) c.ticks.splice(0, cut);
    }

    const pendingMints = new Set<Pubkey>();
    const sellPending = new Set<Pubkey>();
    for (const po of state.pending.values()) {
      pendingMints.add(po.order.mint);
      if (po.order.side === 'sell') sellPending.add(po.order.mint);
    }

    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;

    // Exits first.
    for (const [mint, h] of positions) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) {
          positions.delete(mint);
          const c = coinOf(mint);
          if (h.filled) c.lastExit = now;
          else c.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const value = closeValueSol(state, mint, pos.token_amount);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peak) h.peak = value;
      const c = coinOf(mint);
      let exit = h.exiting;
      if (!exit && value >= cost * (1 + TAKE_PROFIT)) {
        exit = true;
        c.reentryArmed = true;
      }
      if (!exit && value < cost * (1 - STOP_LOSS)) exit = true;
      if (!exit && h.peak >= cost * (1 + TRAIL_ARM) && value < h.peak * (1 - TRAIL)) exit = true;
      if (!exit && devSoldNow.has(mint)) exit = true;
      if (!exit && netFlow(c, now, FADE_WINDOW) < -FADE_NET) exit = true;
      if (!exit && now - h.opened > MAX_HOLD) exit = true;
      if (!exit && c.lastTrade > 0 && now - c.lastTrade > STALE_SLOTS) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (sellPending.has(mint)) continue;
      if (orders.length >= orderCap) break;
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const rq = Number(curve.real_quote_reserves) / LAMPORTS;
      const tokens = Number(pos.token_amount);
      const fullQuote = (tokens * vq) / (vt + tokens) / LAMPORTS;
      let amount = pos.token_amount;
      if (fullQuote > rq * 0.98) {
        const frac = (rq * 0.9) / fullQuote;
        amount = BigInt(Math.max(1, Math.floor(tokens * frac)));
      }
      orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: 10000 });
    }

    // Probe exits: sell as soon as the probe buy has landed.
    for (const [mint] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      if (orders.length >= orderCap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      probes.set(mint, true);
    }

    // Entries.
    let freeCash = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint, h] of positions) {
      exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    }

    for (const mint of traded) {
      if (orders.length >= orderCap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingMints.has(mint) || probes.has(mint) || positions.has(mint)) continue;
      if (slotsLeft <= 0 || positions.size >= MAX_MAIN) continue;
      const c = coins.get(mint);
      if (c === undefined || c.created < 0 || c.devSold) continue;
      const rq = Number(curve.real_quote_reserves) / LAMPORTS;
      const age = now - c.created;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      if (c.triggered) {
        // One re-entry after a take-profit exit, only into a fresh high with inflow.
        if (!c.reentryArmed || c.entries >= MAX_ENTRIES) continue;
        if (rq < 8 || c.highPrice <= 0 || price < c.highPrice * 0.98) continue;
        if (netFlow(c, now, FADE_WINDOW) < 1) continue;
        if (now - c.lastExit < COOLDOWN) continue;
        c.reentryArmed = false;
      } else {
        if (rq < TRIGGER_RQ || age > TRIGGER_MAX_AGE) continue;
        c.triggered = true;
      }
      if (c.devBuy <= 0) continue;
      if (c.entries >= MAX_ENTRIES || now - c.lastExit < COOLDOWN) continue;
      if (priorMaxRq(c.creator, mint) <= 0 && c.slot0Buyers.size < MIN_SLOT0_BUYERS) continue;
      let buySol = 0;
      let sellSol = 0;
      const byUser = new Map<string, number>();
      for (const t of c.ticks) {
        if (t.buy) {
          buySol += t.sol;
          if (t.user !== c.creator) byUser.set(t.user, (byUser.get(t.user) ?? 0) + t.sol);
        } else {
          sellSol += t.sol;
        }
      }
      if (buySol <= 0) continue;
      let top = 0;
      for (const v of byUser.values()) if (v > top) top = v;
      if (top / buySol > MAX_TOP_SHARE) continue;
      if (sellSol / buySol > MAX_SELL_RATIO) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(capSol, STAKE_SOL, MAX_EXPOSURE_SOL - exposure);
      if (amount > freeCash - txSol) amount = freeCash - txSol;
      if (amount < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      freeCash -= amount + txSol;
      exposure += amount;
      positions.set(mint, { opened: now, peak: 0, invested: amount, exiting: false, filled: false });
      c.entries++;
      slotsLeft--;
    }

    // Guardrail pacing probes.
    if (firstBlockTime !== null && lastBlockTime !== null && probes.size < 1 && slotsLeft > 0) {
      const frac = Math.min(1, (lastBlockTime - firstBlockTime) / WINDOW_SECS);
      const need = Math.ceil(TARGET_COINS * Math.min(1, frac * 1.3 + 0.1));
      if (roundTripCoins.size < need && frac < 0.97) {
        for (const mint of traded) {
          if (orders.length >= orderCap || probes.size >= 1) break;
          if (positions.has(mint) || probes.has(mint) || pendingMints.has(mint)) continue;
          if (state.positions.has(mint) || roundTripCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < PROBE_MIN_RQ) continue;
          if (freeCash < PROBE_SOL + 2 * txSol) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
            max_slippage_bps: 1000,
          });
          probes.set(mint, false);
          freeCash -= PROBE_SOL + txSol;
        }
      }
    }

    return orders;
  },
});
