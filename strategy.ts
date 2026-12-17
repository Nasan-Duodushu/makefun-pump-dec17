// Sell-absorption spring: a coin that just ate a real sell flush and is
// being bought back up by several different wallets, not one whale.
//
// Most pump entries chase the first green candle. This one waits for the
// opposite print: price knocked well off its recent high by selling, then
// a reclaim of roughly half the drop on broad, majority-buy flow while the
// price is still below the old high — the spring is loaded, not spent.
// Exits are mechanical: take-profit, stop-loss, a trailing give-back once
// the trade has worked, a stall cut, and a hard maximum hold.
import type {
  Batch,
  BotState,
  OrderInput,
} from "./vendor/makefun-bot.ts";

const LAMPORTS = 1_000_000_000;

interface Print {
  slot: number;
  price: number; // lamports per token unit, from virtual reserves
  buy: boolean;
  sol: number;
  user: string;
}

interface Note {
  entrySlot: number;
  peakPnl: number;
  leaving: boolean;
}

const WINDOW = 28; // prints remembered per mint
const MIN_RESERVE_SOL = 6;
const MAX_RESERVE_SOL = 150;
const MIN_DROP = 0.12; // flush must knock >=12% off the recent high
const MAX_DROP = 0.5; // deeper than that is a rug, not a spring
const RECLAIM = 0.5; // fraction of the drop already bought back
const MAX_ENTRIES = 45;
const TAKE_PROFIT = 0.18;
const STOP_LOSS = -0.08;
const TRAIL_ARM = 0.09;
const TRAIL_GIVEBACK = 0.05;
const STALL_SLOTS = 500;
const MAX_HOLD_SLOTS = 1400;

export function createStrategy() {
  const prints = new Map<string, Print[]>();
  const notes = new Map<string, Note>();
  const traded = new Set<string>();
  let entries = 0;

  function remember(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event !== "TradeEvent") continue;
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      if (!(vt > 0)) continue;
      const list = prints.get(e.mint) ?? [];
      list.push({
        slot: e.slot,
        price: vq / vt,
        buy: e.is_buy,
        sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
        user: e.user,
      });
      if (list.length > WINDOW) list.splice(0, list.length - WINDOW);
      prints.set(e.mint, list);
    }
  }

  function springLoaded(list: Print[]): boolean {
    if (list.length < 12) return false;
    const recent = list.slice(-7);
    const before = list.slice(0, -4);
    const high = Math.max(...before.map((p) => p.price));
    const low = Math.min(...list.slice(-10).map((p) => p.price));
    const last = list[list.length - 1].price;
    if (!(high > 0) || !(low > 0)) return false;
    const drop = 1 - low / high;
    if (drop < MIN_DROP || drop > MAX_DROP) return false;
    // A genuine flush happened: at least one chunky sell in the dip.
    const flush = list.slice(-10).some((p) => !p.buy && p.sol >= 0.35);
    if (!flush) return false;
    // Buyers have reclaimed a good share of the drop, but not all of it.
    if (last < low + RECLAIM * (high - low)) return false;
    if (last > high * 0.985) return false;
    // The reclaim flow is broad and buy-majority, no single whale.
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Map<string, number>();
    for (const p of recent) {
      if (p.buy) {
        buySol += p.sol;
        buyers.set(p.user, (buyers.get(p.user) ?? 0) + p.sol);
      } else {
        sellSol += p.sol;
      }
    }
    if (buyers.size < 3) return false;
    if (buySol < sellSol * 1.25 + 0.15) return false;
    const biggest = Math.max(...buyers.values());
    if (biggest > buySol * 0.6) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      remember(batch);
      const orders: OrderInput[] = [];

      // Fills that did not land free the position to try leaving again.
      for (const f of batch.fills) {
        if (f.side === "sell" && f.status !== "filled") {
          const note = notes.get(f.mint);
          if (note) note.leaving = false;
        }
      }

      // ---- exits, driven by what the account actually holds ----
      for (const [mint, holding] of state.positions) {
        let note = notes.get(mint);
        if (!note) {
          note = { entrySlot: batch.slot, peakPnl: 0, leaving: false };
          notes.set(mint, note);
        }
        if (note.leaving) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const vt = Number(curve.virtual_token_reserves);
        if (!(vt > 0)) continue;
        const price = Number(curve.virtual_quote_reserves) / vt;
        const value = Number(holding.token_amount) * price;
        const cost = Number(holding.cost_lamports);
        if (!(cost > 0)) continue;
        const pnl = value / cost - 1;
        if (pnl > note.peakPnl) note.peakPnl = pnl;
        const held = batch.slot - note.entrySlot;
        const shouldLeave =
          pnl >= TAKE_PROFIT ||
          pnl <= STOP_LOSS ||
          (note.peakPnl >= TRAIL_ARM && pnl <= note.peakPnl - TRAIL_GIVEBACK) ||
          (held >= STALL_SLOTS && pnl < 0.02) ||
          held >= MAX_HOLD_SLOTS;
        if (shouldLeave) {
          note.leaving = true;
          orders.push({
            side: "sell",
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: 900,
          });
        }
      }
      // Notes for positions that are gone are dead weight.
      for (const mint of [...notes.keys()]) {
        if (!state.positions.has(mint)) notes.delete(mint);
      }

      // ---- entries ----
      const maxOpen = state.hello.caps.max_open_positions;
      for (const e of batch.events) {
        if (entries >= MAX_ENTRIES) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === "buy").length >= maxOpen) break;
        if (e.event !== "TradeEvent" || !e.is_buy) continue;
        const mint = e.mint;
        if (traded.has(mint) || state.positions.has(mint)) continue;
        if ([...state.pending.values()].some((p) => p.order.mint === mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reserveSol < MIN_RESERVE_SOL || reserveSol > MAX_RESERVE_SOL) continue;
        const list = prints.get(mint);
        if (!list || !springLoaded(list)) continue;
        const cap = state.maxBuyLamports(mint);
        let ticket = BigInt(Math.round(Math.min(0.1, Math.max(0.04, reserveSol * 0.005)) * LAMPORTS));
        const capTicket = (cap * 9n) / 10n;
        if (ticket > capTicket) ticket = capTicket;
        if (ticket < 30_000_000n) continue; // under 0.03 SOL the fees eat it
        if (ticket > state.freeCashLamports() / 4n) continue;
        traded.add(mint);
        entries += 1;
        notes.set(mint, { entrySlot: batch.slot, peakPnl: 0, leaving: false });
        orders.push({
          side: "buy",
          mint,
          quote_lamports: ticket,
          max_slippage_bps: 700,
        });
      }
      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
