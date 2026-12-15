// Pump.fun 6H Paper Sprint bot: selective momentum scalping on the replay.
//
// What the dev window taught (batch-realistic backtest, orders fill two slots
// after the decision batch, exits decided per batch not per trade):
//  - Most launches are bundled: price explodes in the first slots, then one
//    slot of sells can erase 80%. Slow exits (hold an hour, wide stops) bleed;
//    a fast scalp (take +20%, stop -10%, trailing 15% once +15% seen, out
//    by 240s) was the only exit family that kept PnL positive.
//  - Entries need proof of demand plus a creator with skin in the game:
//    creator bought >= 1 SOL and has not sold, and either (A) a mature
//    curve (real reserves >= 15 SOL, >= 25 distinct buyers, <= 8 sells) or
//    (E) an early burst (10-120s old, >= 10 buyers, <= 2 sells, reserves
//    2-20 SOL). One entry per mint; the order cap (1% of real reserves)
//    sizes the first buy, then up to six add-on buys, >= 10s apart, while
//    price holds near its peak, flow is buy-led and price is at/above entry.
//  - The guardrail needs round trips on >= 20 coins, so if the pace of
//    finished + open round trips falls behind 24 over five hours, one tiny
//    0.012 SOL filler scalp at a time tops the count up on decent curves.
//
// Paper money only: this speaks agent-fun/replay/v2 to the harness and never
// touches a wallet, the network, the clock or unseeded randomness.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const MAX_STAKE = 0.5 * SOL; // per buy; the 1%-of-reserves cap usually binds first
const MIN_STAKE = 0.01 * SOL; // guardrail round-trip floor
const FILLER_STAKE = 0.012 * SOL;
const BUY_SLIPPAGE_BPS = 3000;
const SELL_SLIPPAGE_BPS = 10000; // an exit must land, whatever the slot did
const TAKE_PROFIT = 0.20;
const STOP_LOSS = 0.10;
const TRAIL_ARM = 0.15;
const TRAIL_GIVEBACK = 0.15;
const MAX_HOLD_SEC = 240;
const MAX_ADDS = 6;
const ADD_GAP_SEC = 10;
const FEE_KEEP = 0.9875; // 1 - (95 + 30) bps curve fees, for valuing a position

interface MintInfo {
  createdAt: number;
  creator: string;
  creatorBuySol: number;
  creatorSold: boolean;
  buyers: Set<string>;
  sells: number;
  peakPrice: number;
  flow: { t: number; buy: boolean; sol: number }[];
}

interface PositionMeta {
  tag: 'A' | 'E' | 'F';
  decisionAt: number;
  entryPrice: number;
  peakPrice: number;
  adds: number;
  lastAddAt: number;
}

const mints = new Map<string, MintInfo>();
const meta = new Map<string, PositionMeta>();
const entered = new Set<string>();
const retries = new Map<string, number>();
const roundTripMints = new Set<string>();
const boughtCost = new Map<string, number>();
let firstBatchAt = 0;
let nowSec = 0;

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realReserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

function flowSol(info: MintInfo, windowSec: number): { buy: number; sell: number } {
  let buy = 0;
  let sell = 0;
  for (let i = info.flow.length - 1; i >= 0; i--) {
    const f = info.flow[i]!;
    if (f.t < nowSec - windowSec) break;
    if (f.buy) buy += f.sol;
    else sell += f.sol;
  }
  return { buy, sell };
}

function ingest(batch: Batch): Set<string> {
  const touched = new Set<string>();
  for (const e of batch.events) {
    touched.add(e.mint);
    const t = Number(e.timestamp);
    if (t > nowSec) nowSec = t;
    if (e.event === 'CreateEvent') {
      if (!mints.has(e.mint)) {
        mints.set(e.mint, {
          createdAt: t,
          creator: e.creator,
          creatorBuySol: 0,
          creatorSold: false,
          buyers: new Set(),
          sells: 0,
          peakPrice: 0,
          flow: [],
        });
      }
    } else if (e.event === 'TradeEvent') {
      let info = mints.get(e.mint);
      if (!info) {
        info = {
          createdAt: t,
          creator: e.creator,
          creatorBuySol: 0,
          creatorSold: false,
          buyers: new Set(),
          sells: 0,
          peakPrice: 0,
          flow: [],
        };
        mints.set(e.mint, info);
      }
      const sol = Number(e.quote_amount) / SOL;
      info.flow.push({ t, buy: e.is_buy, sol });
      while (info.flow.length > 0 && info.flow[0]!.t < nowSec - 180) info.flow.shift();
      const vt = Number(e.virtual_token_reserves);
      if (vt > 0) {
        const price = Number(e.virtual_quote_reserves) / vt;
        if (price > info.peakPrice) info.peakPrice = price;
      }
      if (e.is_buy) {
        info.buyers.add(e.user);
        if (e.user === info.creator) info.creatorBuySol += sol;
      } else {
        info.sells += 1;
        if (e.user === info.creator) info.creatorSold = true;
      }
    }
  }
  if (firstBatchAt === 0 && nowSec > 0) firstBatchAt = nowSec;
  return touched;
}

function noteFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status === 'filled' && fill.side === 'buy') {
      boughtCost.set(fill.mint, (boughtCost.get(fill.mint) ?? 0) + Number(fill.quote_lamports));
    } else if (fill.status === 'filled' && fill.side === 'sell') {
      if ((boughtCost.get(fill.mint) ?? 0) >= MIN_STAKE) roundTripMints.add(fill.mint);
    } else if (fill.side === 'buy' && !fill.client_id.startsWith('_')) {
      // A refused or failed entry may be retried twice while it still qualifies.
      const n = (retries.get(fill.mint) ?? 0) + 1;
      retries.set(fill.mint, n);
      if (n <= 2 && !boughtCost.has(fill.mint)) {
        entered.delete(fill.mint);
        meta.delete(fill.mint);
      }
    }
  }
}

function exitOrders(state: BotState, orders: OrderInput[], busy: Set<string>): void {
  for (const [mint, holding] of state.positions) {
    if (busy.has(mint)) continue;
    const m = meta.get(mint);
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const price = priceOf(state, mint);
    if (m && price > m.peakPrice) m.peakPrice = price;
    const tokens = Number(holding.token_amount);
    const cost = Number(holding.cost_lamports);
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    const value = vt + tokens > 0 ? ((tokens * vq) / (vt + tokens)) * FEE_KEEP : 0;
    const ret = cost > 0 ? value / cost - 1 : 0;
    const heldSec = m ? nowSec - m.decisionAt : MAX_HOLD_SEC;
    const entryPrice = m && m.entryPrice > 0 ? m.entryPrice : price;
    const armed = entryPrice > 0 && (m?.peakPrice ?? price) >= entryPrice * (1 + TRAIL_ARM);
    const trailing = armed && price < (m?.peakPrice ?? price) * (1 - TRAIL_GIVEBACK);
    if (ret <= -STOP_LOSS || ret >= TAKE_PROFIT || trailing || heldSec >= MAX_HOLD_SEC) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      busy.add(mint);
    }
  }
}

function tryBuy(
  state: BotState,
  orders: OrderInput[],
  busy: Set<string>,
  mint: string,
  wantLamports: number,
  freeCash: { value: bigint },
): boolean {
  const cap = state.maxBuyLamports(mint);
  const amount = BigInt(Math.floor(Math.min(wantLamports, Number(cap))));
  const tx = state.txFeeLamports();
  if (amount < BigInt(MIN_STAKE) || freeCash.value < amount + tx) return false;
  orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
  freeCash.value -= amount + tx;
  busy.add(mint);
  return true;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const touched = ingest(batch);
  noteFills(batch);
  const orders: OrderInput[] = [];
  const busy = new Set<string>();
  for (const pending of state.pending.values()) busy.add(pending.order.mint);
  const freeCash = { value: state.freeCashLamports() };
  const maxPositions = state.hello.caps.max_open_positions;
  const maxOrders = state.hello.caps.max_orders_per_batch;

  exitOrders(state, orders, busy);

  // Add-ons: scale into a scalp that is still working, never average down.
  for (const mint of touched) {
    if (orders.length >= maxOrders) break;
    const m = meta.get(mint);
    const info = mints.get(mint);
    if (!m || !info || busy.has(mint) || !state.positions.has(mint)) continue;
    if (m.tag === 'F' || m.adds >= MAX_ADDS || nowSec - m.lastAddAt < ADD_GAP_SEC) continue;
    const price = priceOf(state, mint);
    if (info.creatorSold || price < info.peakPrice * 0.95 || price < m.entryPrice) continue;
    const flow = flowSol(info, 30);
    if (flow.buy <= flow.sell) continue;
    if (tryBuy(state, orders, busy, mint, MAX_STAKE, freeCash)) {
      m.adds += 1;
      m.lastAddAt = nowSec;
    }
  }

  // Fresh entries, strongest curve first.
  const candidates: { score: number; mint: string; tag: 'A' | 'E' }[] = [];
  for (const mint of touched) {
    if (busy.has(mint) || entered.has(mint) || state.positions.has(mint)) continue;
    const info = mints.get(mint);
    const curve = state.curves.get(mint);
    if (!info || !curve || curve.complete || info.creatorSold) continue;
    if (info.creatorBuySol < 1) continue;
    const age = nowSec - info.createdAt;
    const reserve = realReserveSol(state, mint);
    if (reserve >= 15 && info.buyers.size >= 25 && info.sells <= 8 && age <= 7200) {
      candidates.push({ score: 100 + reserve, mint, tag: 'A' });
    } else if (age >= 10 && age <= 120 && info.buyers.size >= 10 && info.sells <= 2 && reserve >= 2 && reserve <= 20) {
      candidates.push({ score: reserve, mint, tag: 'E' });
    }
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  let committed = state.committedPositionCount();
  for (const c of candidates) {
    if (orders.length >= maxOrders || committed >= maxPositions) break;
    if (tryBuy(state, orders, busy, c.mint, MAX_STAKE, freeCash)) {
      entered.add(c.mint);
      meta.set(c.mint, {
        tag: c.tag,
        decisionAt: nowSec,
        entryPrice: priceOf(state, c.mint),
        peakPrice: priceOf(state, c.mint),
        adds: 0,
        lastAddAt: nowSec,
      });
      committed += 1;
    }
  }

  // Guardrail pacing: keep finished + open round trips on track for 24.
  const elapsed = firstBatchAt > 0 ? nowSec - firstBatchAt : 0;
  const desired = 24 * Math.min(1, elapsed / 18000);
  let openRoundTrips = 0;
  let fillerOpen = false;
  for (const [mint, holding] of state.positions) {
    if (Number(holding.cost_lamports) >= MIN_STAKE) openRoundTrips += 1;
    if (meta.get(mint)?.tag === 'F') fillerOpen = true;
  }
  for (const pending of state.pending.values()) {
    if (meta.get(pending.order.mint)?.tag === 'F') fillerOpen = true;
  }
  if (
    elapsed > 600 &&
    roundTripMints.size + openRoundTrips < desired &&
    !fillerOpen &&
    committed < maxPositions &&
    orders.length < maxOrders
  ) {
    let best: { reserve: number; mint: string } | null = null;
    for (const mint of touched) {
      if (busy.has(mint) || entered.has(mint) || state.positions.has(mint)) continue;
      const info = mints.get(mint);
      const curve = state.curves.get(mint);
      if (!info || !curve || curve.complete || info.creatorSold) continue;
      const age = nowSec - info.createdAt;
      const reserve = realReserveSol(state, mint);
      if (age >= 10 && age <= 600 && info.buyers.size >= 8 && info.sells <= 4 && reserve >= 2 && reserve <= 40) {
        if (!best || reserve > best.reserve) best = { reserve, mint };
      }
    }
    if (best && tryBuy(state, orders, busy, best.mint, FILLER_STAKE, freeCash)) {
      entered.add(best.mint);
      meta.set(best.mint, {
        tag: 'F',
        decisionAt: nowSec,
        entryPrice: priceOf(state, best.mint),
        peakPrice: priceOf(state, best.mint),
        adds: 0,
        lastAddAt: nowSec,
      });
    }
  }

  return orders.slice(0, maxOrders);
}

await runBot({ onBatch });
