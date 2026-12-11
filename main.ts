import { runBot } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

function toSol(lamports: bigint): number {
  return Number(lamports) / LAMPORTS;
}

function toLamports(sol: number): bigint {
  return BigInt(Math.floor(sol * LAMPORTS));
}

interface TapeEntry {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface CoinInfo {
  mint: string;
  createSlot: number | null;
  creator: string | null;
  devBuy: number;
  devSold: boolean;
  openingBuyers: Set<string>;
  tape: TapeEntry[];
  highPrice: number;
  lastTradeSlot: number;
  entries: number;
  lastExit: number;
  triggered: boolean;
  reentryArmed: boolean;
}

interface OpenTrade {
  opened: number;
  peak: number;
  invested: number;
  stakeTarget: number;
  lastBuyPrice: number;
  filled: boolean;
  exiting: boolean;
}

const coins = new Map<string, CoinInfo>();
const trades = new Map<string, OpenTrade>();
const probes = new Set<string>();
const roundTripCoins = new Set<string>();
const filledBuySol = new Map<string, number>();
const creatorPeakByCoin = new Map<string, Map<string, number>>();

let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function coinFor(mint: string): CoinInfo {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createSlot: null,
      creator: null,
      devBuy: 0,
      devSold: false,
      openingBuyers: new Set<string>(),
      tape: [],
      highPrice: 0,
      lastTradeSlot: -1,
      entries: 0,
      lastExit: -1_000_000,
      triggered: false,
      reentryArmed: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function creatorPrior(coin: CoinInfo): number {
  if (coin.creator === null) return 0;
  const byCoin = creatorPeakByCoin.get(coin.creator);
  if (byCoin === undefined) return 0;
  let best = 0;
  for (const [mint, peak] of byCoin) {
    if (mint !== coin.mint && peak > best) best = peak;
  }
  return best;
}

function recentFlow(coin: CoinInfo, now: number): number {
  let flow = 0;
  for (const t of coin.tape) {
    if (t.slot > now - 15) flow += t.buy ? t.sol : -t.sol;
  }
  return flow;
}

function closeValueSol(state: BotState, mint: string, txFeeSol: number): number {
  const curve = state.curves.get(mint);
  const holding = state.positions.get(mint);
  if (curve === undefined || holding === undefined) return 0;
  const tokens = Number(holding.token_amount);
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const denom = vt + tokens;
  if (!(denom > 0)) return 0;
  return ((tokens * vq) / denom / LAMPORTS) * (1 - 0.0125) - txFeeSol;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const orderCap = state.hello.caps.max_orders_per_batch;
    const txFeeSol = toSol(state.txFeeLamports());
    const orders: OrderInput[] = [];
    const sentThisBatch = new Set<string>();

    const pendingMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'sell') pendingSellMints.add(p.order.mint);
    }
    const busy = (mint: string): boolean => pendingMints.has(mint) || sentThisBatch.has(mint);

    for (const fill of batch.fills) {
      if (fill.client_id.startsWith('_')) continue;
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const prev = filledBuySol.get(fill.mint) ?? 0;
        filledBuySol.set(fill.mint, prev + toSol(BigInt(fill.quote_lamports)));
      } else {
        const bought = filledBuySol.get(fill.mint) ?? 0;
        if (bought >= 0.01 && !state.positions.has(fill.mint)) {
          roundTripCoins.add(fill.mint);
        }
      }
    }

    const tradedNow: string[] = [];
    const tradedSet = new Set<string>();
    const devSoldNow = new Set<string>();

    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint);
        c.createSlot = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint);
        if (c.creator === null) c.creator = e.creator;
        const sol = toSol(BigInt(e.quote_amount));
        c.tape.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        if (vt > 0) {
          const px = vq / vt;
          if (px > c.highPrice) c.highPrice = px;
        }
        c.lastTradeSlot = e.slot;
        if (!tradedSet.has(e.mint)) {
          tradedSet.add(e.mint);
          tradedNow.push(e.mint);
        }
        const realSol = toSol(BigInt(e.real_quote_reserves));
        let byCoin = creatorPeakByCoin.get(e.creator);
        if (byCoin === undefined) {
          byCoin = new Map<string, number>();
          creatorPeakByCoin.set(e.creator, byCoin);
        }
        const prevPeak = byCoin.get(e.mint) ?? 0;
        if (realSol > prevPeak) byCoin.set(e.mint, realSol);
        if (c.createSlot !== null && e.slot === c.createSlot) {
          if (e.is_buy && e.user === c.creator) c.devBuy += sol;
          if (e.is_buy && e.user !== c.creator) c.openingBuyers.add(e.user);
        }
        if (!e.is_buy && e.user === c.creator) {
          c.devSold = true;
          devSoldNow.add(e.mint);
        }
      }
    }

    for (const mint of tradedNow) {
      const c = coinFor(mint);
      c.tape = c.tape.filter((t) => t.slot >= now - 500);
    }

    for (const [mint, pos] of [...trades]) {
      const coin = coinFor(mint);
      const held = state.positions.has(mint);
      if (!held && !pendingMints.has(mint)) {
        trades.delete(mint);
        if (pos.filled) coin.lastExit = now;
        else coin.entries = Math.max(0, coin.entries - 1);
        continue;
      }
      if (held) pos.filled = true;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (!held) continue;
      const holding = state.positions.get(mint);
      if (holding === undefined) continue;
      const cost = toSol(holding.cost_lamports);
      const close = closeValueSol(state, mint, txFeeSol);
      if (close > pos.peak) pos.peak = close;
      if (!pos.exiting && cost > 0) {
        let leave = false;
        if (close >= cost * 1.25) {
          leave = true;
          coin.reentryArmed = true;
        }
        if (close < cost * 0.88) leave = true;
        // Once a trade has run at least 8% above cost, give back at most 15% of the peak.
        if (pos.peak >= cost * 1.08 && close < pos.peak * 0.85) leave = true;
        if (devSoldNow.has(mint)) leave = true;
        if (recentFlow(coin, now) < -2.5) leave = true;
        if (now - pos.opened > 600) leave = true;
        if (coin.lastTradeSlot >= 0 && now - coin.lastTradeSlot > 300) leave = true;
        if (leave) pos.exiting = true;
      }
      if (pos.exiting && !pendingSellMints.has(mint) && !sentThisBatch.has(mint) && orders.length < orderCap) {
        const tokens = holding.token_amount;
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        const rr = curve.real_quote_reserves;
        let sellTokens = tokens;
        const denom = vt + tokens;
        if (denom > 0n && rr > 0n) {
          const fullQuote = (tokens * vq) / denom;
          if (fullQuote * 100n > rr * 98n) {
            const target = (rr * 90n) / 100n;
            if (vq > target) {
              let partial = (target * vt) / (vq - target);
              if (partial < 1n) partial = 1n;
              if (partial > tokens) partial = tokens;
              sellTokens = partial;
            }
          }
        }
        if (sellTokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10000 });
          sentThisBatch.add(mint);
        }
      }
    }

    for (const mint of [...probes]) {
      const held = state.positions.has(mint);
      if (!held && !pendingMints.has(mint)) {
        probes.delete(mint);
        continue;
      }
      if (!held) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (busy(mint)) continue;
      if (orders.length >= orderCap) continue;
      const holding = state.positions.get(mint);
      if (holding === undefined || holding.token_amount <= 0n) continue;
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10000 });
      sentThisBatch.add(mint);
    }

    let freeCash = toSol(state.freeCashLamports());
    let freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint, pos] of trades) {
      const holding = state.positions.get(mint);
      const cost = holding === undefined ? 0 : toSol(holding.cost_lamports);
      exposure += Math.max(pos.invested, cost);
    }

    for (const mint of tradedNow) {
      if (orders.length >= orderCap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (busy(mint)) continue;
      if (probes.has(mint)) continue;
      const coin = coinFor(mint);
      const vt = Number(curve.virtual_token_reserves);
      if (!(vt > 0)) continue;
      const price = Number(curve.virtual_quote_reserves) / vt;
      const rq = toSol(curve.real_quote_reserves);
      const age = coin.createSlot === null ? Number.POSITIVE_INFINITY : now - coin.createSlot;
      const maxBuySol = toSol(state.maxBuyLamports(mint));

      const existing = trades.get(mint);
      if (existing !== undefined) {
        if (existing.exiting) continue;
        if (!existing.filled) continue;
        if (existing.invested >= existing.stakeTarget - 0.01) continue;
        if (now - existing.opened > 40) continue;
        if (price > existing.lastBuyPrice * 1.15) continue;
        if (recentFlow(coin, now) < -1) continue;
        const amount = Math.min(maxBuySol, existing.stakeTarget - existing.invested, 7 - exposure, freeCash - txFeeSol);
        if (amount < 0.012) continue;
        const lamports = toLamports(amount);
        if (lamports <= 0n) continue;
        const spent = toSol(lamports);
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 800 });
        sentThisBatch.add(mint);
        freeCash -= spent + txFeeSol;
        exposure += spent;
        existing.invested += spent;
        existing.lastBuyPrice = price;
        continue;
      }

      if (freeSlots <= 0) continue;
      if (trades.size >= 4) continue;
      if (coin.createSlot === null) continue;
      if (coin.devSold) continue;
      if (coin.triggered) {
        if (!coin.reentryArmed) continue;
        if (coin.entries >= 2) continue;
        if (rq < 8) continue;
        if (!(coin.highPrice > 0)) continue;
        if (price < 0.98 * coin.highPrice) continue;
        if (recentFlow(coin, now) < 1) continue;
        if (now - coin.lastExit < 200) continue;
        coin.reentryArmed = false;
      } else {
        if (rq < 4.5) continue;
        if (age > 100) continue;
        coin.triggered = true;
      }
      if (!(coin.devBuy > 0) || coin.devBuy > 2) continue;
      if (coin.entries >= 2) continue;
      if (now - coin.lastExit < 200) continue;
      if (!(creatorPrior(coin) > 0 || coin.openingBuyers.size >= 6)) continue;
      let buySol = 0;
      let sellSol = 0;
      const perUser = new Map<string, number>();
      for (const t of coin.tape) {
        if (t.buy) {
          buySol += t.sol;
          if (t.user !== coin.creator) perUser.set(t.user, (perUser.get(t.user) ?? 0) + t.sol);
        } else {
          sellSol += t.sol;
        }
      }
      if (!(buySol > 0)) continue;
      let largest = 0;
      for (const v of perUser.values()) if (v > largest) largest = v;
      if (largest / buySol > 0.6) continue;
      if (sellSol / buySol > 0.3) continue;
      const amount = Math.min(maxBuySol, 0.5, 7 - exposure, freeCash - txFeeSol);
      if (amount < 0.012) continue;
      const lamports = toLamports(amount);
      if (lamports <= 0n) continue;
      const spent = toSol(lamports);
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 800 });
      sentThisBatch.add(mint);
      trades.set(mint, {
        opened: now,
        peak: 0,
        invested: spent,
        stakeTarget: 1.0,
        lastBuyPrice: price,
        filled: false,
        exiting: false,
      });
      coin.entries += 1;
      freeSlots -= 1;
      freeCash -= spent + txFeeSol;
      exposure += spent;
    }

    const span = firstBlockTime !== null && lastBlockTime !== null ? lastBlockTime - firstBlockTime : 0;
    const frac = Math.min(1, span / 21600);
    const need = Math.ceil(24 * Math.min(1, frac * 1.3 + 0.1));
    if (
      roundTripCoins.size < need &&
      frac < 0.97 &&
      freeSlots > 0 &&
      probes.size === 0 &&
      orders.length < orderCap &&
      freeCash >= 0.012 + 2 * txFeeSol
    ) {
      for (const mint of tradedNow) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (toSol(curve.real_quote_reserves) < 3) continue;
        if (state.positions.has(mint)) continue;
        if (trades.has(mint)) continue;
        if (busy(mint)) continue;
        if (roundTripCoins.has(mint)) continue;
        orders.push({ side: 'buy', mint, quote_lamports: 12_000_000n, max_slippage_bps: 1000 });
        sentThisBatch.add(mint);
        probes.add(mint);
        break;
      }
    }

    return orders;
  },
});
