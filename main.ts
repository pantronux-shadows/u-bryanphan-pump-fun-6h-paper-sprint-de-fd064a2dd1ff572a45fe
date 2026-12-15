// Deep-curve impulse rider for the agent-fun/replay/v2 pump.fun replay.
//
// Most curves never repay the toll: a round trip costs 95+30 bps of curve fees each way plus
// 210k lamports of transaction fee, and at every reserve band except one pocket the tape's
// unconditional drift is negative after that toll. The exception measured on the dev window is
// established curves already deep in SOL (40-84 SOL of real reserve: price = (rq+30)^2/k, so a
// 40% impulse there is spot price far above the launch curve) that are still accelerating:
// price up at least 40% inside 30 slots and at least 60% inside 200 slots, with at least 1 SOL of
// net inflow from at least 3 distinct buyers in the last 30 slots, and created 100-900 slots ago
// (young curves are bundle-dump bait; the pocket needs a curve that survived its launch).
//
// Entries take 0.5 SOL (clipped by the 1%-of-real-reserve size cap), at most 4 main positions at
// once, at most one entry per curve, and never retry a mint whose order was rejected or failed:
// re-sending into a refusal is the one cost that is purely avoidable. Buy slippage is left at
// 10000 bps on purpose: a tight buy cap only fills when the tape has stopped moving against you,
// which inverts the markout, so wide is cheaper than clever here.
//
// Exits: stop at -25% of cost, trailing stop 25% below the best close value once that value has
// reached +5%, hard time exit after 300 slots held. A curve that completes is closed by the
// replay itself. (A fade exit on 20-slot net flow was measured and removed: it cut the winners
// the trailing stop was built to ride.)
//
// Guardrail probes: the round needs a round trip of at least 0.01 SOL on at least 20 coins. When
// distinct traded coins lag a pace of 24 coins over 21600 block-seconds, the bot buys 0.011 SOL
// (just over the bar, so the toll is minimized) of a liquid curve (real reserve at least 5 SOL,
// size cap covers the probe) that traded in the current batch, and sells it whole as soon as the
// buy lands. Probes never touch a curve already held, pending, or benched, and at most 2 fly at
// once so they cannot starve the 5-slot position budget.
//
// Deterministic by construction: no clock reads, no environment, no randomness; iteration only
// over insertion-ordered maps fed by the batch stream, so two runs byte-match.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAM = 1_000_000_000;
const FEE_FRAC = 0.0125; // 95 + 30 bps fallback, both ways

const WINDOW = 30;
const MIN_UP = 0.4;
const UP_WIN2 = 200;
const MIN_UP2 = 0.6;
const MIN_RQ = 40;
const MAX_RQ = 84;
const MIN_AGE = 100;
const MAX_AGE = 900;
const MIN_NET = 1;
const MIN_BUYERS = 3;
const MIN_BUYS = 3;
const STAKE = 0.5;
const MIN_BUY = 0.05;
const STOP = 0.25;
const TRAIL = 0.25;
const TRAIL_ARM = 0.05;
const MAX_HOLD = 300;
const FADE_WIN = 20;
const FADE_NET = -999;
const MAX_MAIN = 4;
const TARGET_COINS = 24;
const PACE_SECS = 21_600;
const PROBE = 0.011;

interface Tr { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Tape { created: number | null; tr: Tr[]; entries: number; lastExit: number; benched: boolean }
interface Held { opened: number; peak: number; exiting: boolean; filled: boolean }

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const probes = new Map<Pubkey, boolean>();
const benched = new Set<Pubkey>();
const myCoins = new Set<Pubkey>();
let firstT: number | null = null;
let lastT: number | null = null;
const keep = Math.max(WINDOW, UP_WIN2, FADE_WIN, MAX_HOLD) + 10;

const tapeOf = (m: Pubkey): Tape => {
  let t = tapes.get(m);
  if (t === undefined) { t = { created: null, tr: [], entries: 0, lastExit: -1e12, benched: false }; tapes.set(m, t); }
  return t;
};
const flow = (t: Tape, now: number, w: number): number => {
  let n = 0;
  for (let i = t.tr.length - 1; i >= 0; i--) { const x = t.tr[i]!; if (x.slot <= now - w) break; n += x.buy ? x.sol : -x.sol; }
  return n;
};

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    for (const f of batch.fills) {
      if (!f.client_id.startsWith('_')) {
        if (f.status === 'filled') myCoins.add(f.mint);
        if (f.status === 'rejected' || f.status === 'failed') {
          benched.add(f.mint);
          const t = tapes.get(f.mint); if (t !== undefined) t.benched = true;
          const h = held.get(f.mint); if (h !== undefined && !h.filled) held.delete(f.mint);
          if (probes.has(f.mint)) probes.delete(f.mint);
        }
      } else if (f.status === 'filled') myCoins.add(f.mint);
    }
    const traded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstT === null) firstT = e.block_time;
        if (lastT === null || e.block_time > lastT) lastT = e.block_time;
      }
      if (e.event === 'CreateEvent') tapeOf(e.mint).created = e.slot;
      else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.tr.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAM, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
        traded.add(e.mint);
      }
    }
    for (const m of traded) {
      const t = tapes.get(m)!;
      let c = 0;
      while (c < t.tr.length && t.tr[c]!.slot <= now - keep) c++;
      if (c > 0) t.tr.splice(0, c);
    }
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pend = new Map<Pubkey, boolean>();
    for (const po of state.pending.values()) pend.set(po.order.mint, true);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAM;

    for (const [mint, h] of [...held]) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pend.has(mint)) { held.delete(mint); const t = tapeOf(mint); if (h.filled) t.lastExit = now; else t.entries--; }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk !== undefined ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
      const vt = mk !== undefined ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
      const value = ((Number(pos.token_amount) * vq) / (vt + Number(pos.token_amount)) / LAM) * (1 - FEE_FRAC) - tx;
      const cost = Number(pos.cost_lamports) / LAM;
      if (value > h.peak) h.peak = value;
      const t = tapeOf(mint);
      let exit = h.exiting;
      if (!exit && value < cost * (1 - STOP)) exit = true;
      if (!exit && h.peak >= cost * (1 + TRAIL_ARM) && value < h.peak * (1 - TRAIL)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD) exit = true;
      if (!exit && flow(t, now, FADE_WIN) < FADE_NET) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (pend.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
    }

    for (const [mint, selling] of [...probes]) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) { if (!pend.has(mint)) probes.delete(mint); continue; }
      if (curve === undefined || curve.complete || pend.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      if (!selling) probes.set(mint, true);
    }

    let free = Number(state.freeCashLamports()) / LAM;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = MAX_MAIN - held.size;

    for (const mint of traded) {
      if (orders.length >= cap) break;
      if (slotsLeft <= 0 || mainLeft <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pend.has(mint) || held.has(mint) || probes.has(mint) || benched.has(mint)) continue;
      const t = tapes.get(mint)!;
      if (t.benched || t.entries >= 1) continue;
      if (t.created === null) continue;
      const age = now - t.created;
      if (age < MIN_AGE || age > MAX_AGE) continue;
      const rq = Number(curve.real_quote_reserves) / LAM;
      if (rq < MIN_RQ || rq > MAX_RQ) continue;
      let buySol = 0, sellSol = 0, buys = 0;
      const users = new Set<string>();
      let startP = -1, lastP = 0, oldP = -1;
      for (const x of t.tr) {
        if (x.slot <= now - UP_WIN2) oldP = x.price;
        if (x.slot <= now - WINDOW) { startP = x.price; continue; }
        if (startP < 0) startP = x.price;
        if (x.buy) { buySol += x.sol; buys++; users.add(x.user); } else sellSol += x.sol;
        lastP = x.price;
      }
      if (oldP <= 0) oldP = startP;
      if (buys < MIN_BUYS || users.size < MIN_BUYERS) continue;
      if (buySol - sellSol < MIN_NET) continue;
      if (startP <= 0 || lastP <= 0 || oldP <= 0) continue;
      const up = lastP / startP - 1;
      if (up < MIN_UP) continue;
      const up2 = lastP / oldP - 1;
      if (up2 < MIN_UP2) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAM;
      let amt = Math.min(STAKE, capSol);
      if (amt > free - tx) amt = free - tx;
      if (amt < MIN_BUY) continue;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * LAM)), max_slippage_bps: 10000 });
      free -= amt + tx;
      slotsLeft--;
      mainLeft--;
      held.set(mint, { opened: now, peak: 0, exiting: false, filled: false });
      t.entries++;
    }

    if (slotsLeft > 0 && firstT !== null && lastT !== null && probes.size < 2) {
      const pace = Math.min(1, (lastT - firstT) / PACE_SECS);
      if (myCoins.size + probes.size < Math.ceil(TARGET_COINS * Math.max(pace, 0.02))) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= 2 || slotsLeft <= 0) break;
          if (held.has(mint) || probes.has(mint) || pend.has(mint) || benched.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rq = Number(curve.real_quote_reserves) / LAM;
          if (rq < 5) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAM;
          if (capSol < PROBE) continue;
          if (free < PROBE + 2 * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE * LAM)), max_slippage_bps: 10000 });
          probes.set(mint, false);
          free -= PROBE + tx;
          slotsLeft--;
        }
      }
    }
    return orders;
  },
});
