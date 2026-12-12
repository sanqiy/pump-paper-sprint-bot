// pump-paper-sprint-bot strategy for the agent-fun/replay/v2 pump.fun paper replay.
//
// Idea, in one paragraph: most fresh pump.fun curves die, and chasing the first vertical
// minutes mostly buys a bundled dump. The least-bad tape is the steady grind: a curve a
// few minutes old, already holding meaningful real SOL, whose last five minutes show
// broad net buying (many distinct buyers, no single wallet dominating, price rising
// gently rather than vertically). This bot buys only that. The stake is small and bounded by the harness size cap (1% of the
// real reserve), so a single dump costs a fraction of a percent of the 10 SOL bankroll.
// Every position leaves on the first of: take-profit, stop-loss, a trailing stop once it
// has been comfortably green, or a hard time limit — pump.fun momentum that has not paid
// within minutes usually never does, and sitting in a dead curve only blocks one of the
// five position slots.
//
// Guardrails: the run needs a >= 0.01 SOL round trip on at least 20 coins, max drawdown
// <= 50%, and net PnL > 0 to be prize-eligible. Every buy here is at least 0.011 SOL.
// A pacing probe watches completed round trips against elapsed block time (the final
// window is six hours); if qualifying coins lag the pace needed to clear 20 with hours to
// spare, it takes small, liquid, still-bought coins on relaxed criteria and exits them
// with the same rules. An equity brake halves stakes after an 8% drawdown from the start
// and stops new main entries after 15%, keeping the 50% drawdown guardrail far away.
//
// Deterministic: no clock, no randomness, no environment. Time comes from event block
// times, iteration is over insertion-ordered maps fed by the batch stream, and ties break
// by mint address. Two executions therefore produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Real SOL reserve a curve must first reach before a main entry is considered. */
  minReserveSol: number;
  /** Above this real reserve the move is considered late for a main entry. */
  maxReserveSol: number;
  /** Entry age window in seconds since the CreateEvent. */
  minAgeSecs: number;
  maxAgeSecs: number;
  /** Tape window (seconds) the entry signal is measured over. */
  tapeSecs: number;
  /** Net SOL inflow (buys minus sells) required over the tape window. */
  minNetSol: number;
  /** Distinct buyers and buy trades required over the tape window. */
  minBuyers: number;
  minBuys: number;
  /** Price change over the tape window must sit inside [minRise, maxRise]. */
  minRise: number;
  maxRise: number;
  /** Largest single buyer's share of tape-window buy SOL. */
  maxBuyerShare: number;
  /** Stake per main entry (SOL), further bounded by the 1%-of-reserve size cap. */
  stakeSol: number;
  /** Smallest buy worth sending (SOL); also keeps every round trip over the 0.01 guardrail. */
  minBuySol: number;
  /** Buy slippage tolerance (bps). */
  buySlipBps: number;
  /** Sell slippage tolerance (bps); wide by default, exiting matters more than price. */
  sellSlipBps: number;
  /** Add-on buys: while a position is green and its tape still nets inflow, add addSol
   *  every addEverySecs up to maxStakeSol total cost. addSol 0 disables pyramiding. */
  addSol: number;
  addEverySecs: number;
  maxStakeSol: number;
  /** Exits, as fractions of position cost (close value after curve + tx fees). */
  takeProfit: number;
  stopLoss: number;
  /** Trailing stop: arms at peak value >= cost*(1+trailArm), exits trail below the peak. */
  trailArm: number;
  trail: number;
  /** Hard time exit in seconds after the buy decision. */
  maxHoldSecs: number;
  /** Seconds before the same coin may be entered again; entries per coin cap. */
  cooldownSecs: number;
  maxEntriesPerCoin: number;
  /** Guardrail pacing: aim for targetCoins completed round trips by paceSecs elapsed. */
  targetCoins: number;
  paceSecs: number;
  /** Probe stake (SOL) and the reserve band a probe coin must sit in. */
  probeSol: number;
  probeMinReserveSol: number;
  probeMaxReserveSol: number;
}

export const DEFAULT_PARAMS: Params = {
  minReserveSol: 8,
  maxReserveSol: 45,
  minAgeSecs: 300,
  maxAgeSecs: 3600,
  tapeSecs: 300,
  minNetSol: 5,
  minBuyers: 16,
  minBuys: 10,
  minRise: 0.05,
  maxRise: 0.35,
  maxBuyerShare: 0.3,
  stakeSol: 0.12,
  minBuySol: 0.011,
  buySlipBps: 50,
  sellSlipBps: 100,
  addSol: 0,
  addEverySecs: 60,
  maxStakeSol: 0.3,
  takeProfit: 0.15,
  stopLoss: 0.14,
  trailArm: 0.1,
  trail: 0.08,
  maxHoldSecs: 900,
  cooldownSecs: 900,
  maxEntriesPerCoin: 1,
  targetCoins: 30,
  paceSecs: 16_200,
  probeSol: 0.012,
  probeMinReserveSol: 3,
  probeMaxReserveSol: 45,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // 95 bps protocol + 30 bps creator fallback, for close-value marks

interface TapeTrade {
  t: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  createdAt: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitAt: number;
  lastAttemptAt: number;
}

interface Held {
  decidedAt: number;
  lastAddAt: number;
  peakValue: number;
  exiting: boolean;
  probe: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  /** Coins with a filled buy of at least 0.01 SOL whose round trip has completed. */
  const tripsDone = new Set<Pubkey>();
  const buyFilledSol = new Map<Pubkey, number>();
  let startTime: number | null = null;
  let now = 0;

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { createdAt: null, trades: [], entries: 0, lastExitAt: -1e18, lastAttemptAt: -1e18 };
      coins.set(mint, c);
    }
    return c;
  };

  /** SOL a full sell would return right now, curve and tx fees deducted (an estimate). */
  const closeValue = (state: BotState, mint: Pubkey): number | null => {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return null;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
    if (tokens <= 0 || vt <= 0) return null;
    const gross = (tokens * vq) / (vt + tokens);
    return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / LAMPORTS;
  };

  const equitySol = (state: BotState): number => {
    let e = Number(state.cash) / LAMPORTS;
    for (const mint of state.positions.keys()) {
      const v = closeValue(state, mint);
      if (v !== null && v > 0) e += v;
    }
    return e;
  };

  interface Signal {
    net: number;
    buyers: number;
    buys: number;
    rise: number;
    topShare: number;
  }

  const tapeSignal = (c: Coin): Signal => {
    const from = now - p.tapeSecs;
    let net = 0;
    let buySol = 0;
    let buys = 0;
    let firstPrice = 0;
    let lastPrice = 0;
    const byBuyer = new Map<string, number>();
    for (const tr of c.trades) {
      if (tr.t < from) continue;
      if (firstPrice === 0) firstPrice = tr.price;
      lastPrice = tr.price;
      if (tr.buy) {
        net += tr.sol;
        buySol += tr.sol;
        buys += 1;
        byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.sol);
      } else {
        net -= tr.sol;
      }
    }
    let top = 0;
    for (const v of byBuyer.values()) if (v > top) top = v;
    return {
      net,
      buyers: byBuyer.size,
      buys,
      rise: firstPrice > 0 ? lastPrice / firstPrice - 1 : 0,
      topShare: buySol > 0 ? top / buySol : 1,
    };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const orders: OrderInput[] = [];
      const caps = state.hello.caps;
      const txFee = state.txFeeLamports();

      // --- fold the batch into the tape and the round-trip ledger
      const touched: Pubkey[] = [];
      const touchedSeen = new Set<Pubkey>();
      for (const e of batch.events) {
        const t = e.block_time ?? Number('timestamp' in e ? e.timestamp : 0);
        if (t > 0) {
          if (startTime === null) startTime = t;
          if (t > now) now = t;
        }
        const c = coinOf(e.mint);
        if (e.event === 'CreateEvent') {
          c.createdAt = t > 0 ? t : now;
        } else if (e.event === 'TradeEvent') {
          const vt = Number(BigInt(e.virtual_token_reserves));
          const vq = Number(BigInt(e.virtual_quote_reserves)) / LAMPORTS;
          c.trades.push({
            t: t > 0 ? t : now,
            buy: e.is_buy,
            sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
            user: e.user,
            price: vt > 0 ? vq / vt : 0,
          });
          // Keep only a little more than the signal window; old tape is dead weight.
          const cutoff = now - p.tapeSecs - 30;
          while (c.trades.length > 0 && c.trades[0]!.t < cutoff) c.trades.shift();
        }
        if (!touchedSeen.has(e.mint)) {
          touchedSeen.add(e.mint);
          touched.push(e.mint);
        }
      }
      for (const f of batch.fills) {
        const c = coinOf(f.mint);
        if (f.side === 'buy' && f.status === 'filled') {
          buyFilledSol.set(f.mint, (buyFilledSol.get(f.mint) ?? 0) + Number(BigInt(f.quote_lamports)) / LAMPORTS);
          c.entries += 1;
        }
        if (f.side === 'sell') {
          const h = held.get(f.mint);
          if (f.status === 'filled' && !state.positions.has(f.mint)) {
            if ((buyFilledSol.get(f.mint) ?? 0) >= 0.01) tripsDone.add(f.mint);
            held.delete(f.mint);
            c.lastExitAt = now;
          } else if (h !== undefined && f.status !== 'filled') {
            h.exiting = false; // rejected/failed exit: try again on a later batch
          }
        }
        if (f.side === 'buy' && f.status !== 'filled' && !state.positions.has(f.mint)) {
          held.delete(f.mint);
        }
      }
      // Positions closed by the harness (curve complete / flatten) arrive as sell fills
      // above; a held entry with no position and no pending order is stale either way.
      const pendingMints = new Set<Pubkey>();
      for (const pend of state.pending.values()) pendingMints.add(pend.order.mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !pendingMints.has(mint)) held.delete(mint);
      }

      // --- exits first: freeing a slot matters more than opening a new position
      for (const [mint, h] of held) {
        if (h.exiting || pendingMints.has(mint)) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        const value = closeValue(state, mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value === null || cost <= 0) continue;
        if (value > h.peakValue) h.peakValue = value;
        const curve = state.curves.get(mint);
        const dead = curve === undefined || curve.complete;
        const takeProfit = value >= cost * (1 + p.takeProfit);
        const stopLoss = value <= cost * (1 - p.stopLoss);
        const trailing =
          h.peakValue >= cost * (1 + p.trailArm) && value <= h.peakValue * (1 - p.trail);
        const timedOut = now - h.decidedAt >= p.maxHoldSecs;
        if (dead || takeProfit || stopLoss || trailing || timedOut) {
          if (orders.length >= caps.max_orders_per_batch) break;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlipBps });
          h.exiting = true;
        }
      }

      // --- entries
      const elapsed = startTime === null ? 0 : now - startTime;
      const startEquity = Number(BigInt(state.hello.capital.lamports)) / LAMPORTS;
      const equity = equitySol(state);
      const drawdown = startEquity > 0 ? 1 - equity / startEquity : 0;
      const stakeScale = drawdown > 0.15 ? 0 : drawdown > 0.08 ? 0.5 : 1;

      let slots = caps.max_open_positions - state.committedPositionCount();
      let free = state.freeCashLamports();
      // A sell sent this batch will free its slot only once it fills; do not spend it yet.
      const openOrPending = new Set<Pubkey>([...state.positions.keys(), ...pendingMints]);

      const tryBuy = (mint: Pubkey, wantSol: number, probe: boolean): boolean => {
        if (slots <= 0 || orders.length >= caps.max_orders_per_batch) return false;
        const cap = state.maxBuyLamports(mint);
        const want = BigInt(Math.round(wantSol * LAMPORTS));
        const amount = cap < want ? cap : want;
        if (amount < BigInt(Math.round(p.minBuySol * LAMPORTS))) return false;
        if (free < amount + txFee) return false;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        held.set(mint, { decidedAt: now, lastAddAt: now, peakValue: 0, exiting: false, probe });
        openOrPending.add(mint);
        free -= amount + txFee;
        slots -= 1;
        return true;
      };

      // Main entries: first reserve crossing with a broad, rising tape.
      if (stakeScale > 0) {
        for (const mint of touched) {
          if (slots <= 0) break;
          const curve = state.curves.get(mint);
          const c = coinOf(mint);
          if (curve === undefined || curve.complete) continue;
          const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
          if (openOrPending.has(mint)) continue;
          if (reserve < p.minReserveSol || reserve > p.maxReserveSol) continue;
          if (c.entries >= p.maxEntriesPerCoin) continue;
          if (now - c.lastExitAt < p.cooldownSecs || now - c.lastAttemptAt < 45) continue;
          const age = c.createdAt === null ? 0 : now - c.createdAt;
          if (age < p.minAgeSecs || age > p.maxAgeSecs) continue;
          const s = tapeSignal(c);
          if (s.net < p.minNetSol || s.buyers < p.minBuyers || s.buys < p.minBuys) continue;
          if (s.rise < p.minRise || s.rise > p.maxRise || s.topShare > p.maxBuyerShare) continue;
          c.lastAttemptAt = now;
          tryBuy(mint, p.stakeSol * stakeScale, false);
        }
      }

      // Pyramid into green positions whose tape still nets inflow (never into a dump).
      if (p.addSol > 0 && stakeScale > 0) {
        for (const mint of touched) {
          if (orders.length >= caps.max_orders_per_batch) break;
          const h = held.get(mint);
          const pos = state.positions.get(mint);
          if (h === undefined || h.exiting || h.probe || pos === undefined || pendingMints.has(mint)) continue;
          if (now - h.lastAddAt < p.addEverySecs) continue;
          const cost = Number(pos.cost_lamports) / LAMPORTS;
          if (cost >= p.maxStakeSol * stakeScale) continue;
          const value = closeValue(state, mint);
          if (value === null || value < cost * 1.02) continue;
          const s = tapeSignal(coinOf(mint));
          if (s.net <= 0 || s.rise > p.maxRise) continue;
          const cap = state.maxBuyLamports(mint);
          const want = BigInt(Math.round(Math.min(p.addSol, p.maxStakeSol * stakeScale - cost) * LAMPORTS));
          const amount = cap < want ? cap : want;
          if (amount < BigInt(Math.round(p.minBuySol * LAMPORTS)) || free < amount + txFee) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
          h.lastAddAt = now;
          free -= amount + txFee;
        }
      }

      // Guardrail pacing probe: only when completed + open qualifying coins lag the pace
      // that clears 20 round trips well inside a six-hour final.
      const qualifying = new Set<Pubkey>([...tripsDone, ...openOrPending]);
      const paceTarget = Math.min(p.targetCoins, Math.floor((elapsed / p.paceSecs) * p.targetCoins));
      if (qualifying.size < paceTarget && slots > 0) {
        const candidates: { mint: Pubkey; net: number }[] = [];
        for (const mint of touched) {
          if (openOrPending.has(mint) || tripsDone.has(mint)) continue;
          const curve = state.curves.get(mint);
          const c = coinOf(mint);
          if (curve === undefined || curve.complete || c.entries > 0) continue;
          const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
          if (reserve < p.probeMinReserveSol || reserve > p.probeMaxReserveSol) continue;
          const age = c.createdAt === null ? 0 : now - c.createdAt;
          if (age < 30 || age > 3600) continue;
          const s = tapeSignal(c);
          if (s.net <= 0 || s.buyers < 3 || s.rise > 1.2) continue;
          candidates.push({ mint, net: s.net });
        }
        candidates.sort((a, b) => b.net - a.net || (a.mint < b.mint ? -1 : 1));
        for (const cand of candidates) {
          if (slots <= 0) break;
          if (qualifying.size >= paceTarget) break;
          if (tryBuy(cand.mint, p.probeSol, true)) qualifying.add(cand.mint);
        }
      }

      return orders;
    },
  };
}
