// Few, Fast, Funded — a selective paper bot for the pump.fun 6h replay sprint.
//
// Yesterday's lesson (same template, prior edition): entering 54 coins at up to 0.2 SOL
// each bled about 0.165 SOL to round-trip fees and marginal setups. This edition trades
// far less often and far smaller. A coin must prove itself before it gets a lamport:
// at least ten SOL of real reserve already committed by other people, dozens of trades
// from many distinct wallets, recent flow overwhelmingly on the buy side, price rising
// but not vertical, still near its peak, no creator selling, no single wallet carrying
// the book. Stake is 0.12 SOL on a 10 SOL account with at most five positions open, so
// even a full house of stop-outs costs only a few percent — nowhere near the 50%
// drawdown guardrail.
//
// Exits are quicker than entries: a tight stop, most of the position sold into the
// first solid pop, a trailing stop armed early, a momentum-flip exit, a dead-coin
// exit when trading dries up, and short time stops so slots recycle into fresh coins.
//
// The guardrail needs round trips of at least 0.01 SOL on at least 20 distinct coins.
// Selectivity could starve that count in a quiet window, so the gate relaxes in two
// timed stages (and the stake shrinks with each stage) if entries are running behind
// schedule. Late quota trades are deliberately tiny: they exist to satisfy the count,
// not to make money, and they must not be able to lose much either.
//
// Deterministic by construction: decisions read only the event stream, ranking ties
// break by mint address, and there is no randomness, wall clock, or network anywhere.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ------------------------------------------------------------------ sizing

/** Stake by gate tier: full size only for proven setups, crumbs for quota trades. */
const STAKE_BY_TIER = [120_000_000n, 80_000_000n, 50_000_000n]; // 0.12 / 0.08 / 0.05 SOL
/** Below this a round trip is not worth two tx fees (still 3x the guardrail minimum). */
const MIN_STAKE = 30_000_000n; // 0.03 SOL
/** Cash that is never committed, whatever the tape says. */
const CASH_FLOOR = 1_000_000_000n; // 1 SOL
/** Hard ceiling on distinct coins entered; past this only tier-0 setups may add more. */
const SOFT_ENTRY_CAP = 24;
const HARD_ENTRY_CAP = 40;

const BUY_SLIPPAGE_BPS = 600; // a fill 6% worse than decision price is a different trade
const SELL_SLIPPAGE_BPS = 2_500; // exits must fill; a refused stop is the expensive outcome

// ------------------------------------------------------------------ entry gates

interface Gate {
  minAgeSec: number;
  maxAgeSec: number;
  minTrades: number;
  minBuyers: number;
  minReserveSol: number;
  maxReserveSol: number;
  minFlowRatio: number; // recent buy volume / recent sell volume
  minBuyShare: number; // share of recent trades that are buys
  minRecentBuySol: number; // absolute recent buy volume, so ratios are not built on dust
  maxGainFromLaunch: number; // price multiple vs first observed trade
  minPeakRatio: number; // last price / peak price
  minMomentum: number; // price change over the last minute
  maxMomentum: number;
  maxCreatorSellShare: number; // creator sell volume / total buy volume
  maxSingleBuyerShare: number; // largest single buyer's share of buy volume
  minReserveGrowth: number; // real reserve vs one minute ago
}

/** Tier 0 is the real strategy. Tiers 1-2 exist only to reach the 20-coin guardrail. */
const GATES: Gate[] = [
  {
    minAgeSec: 40, maxAgeSec: 600, minTrades: 40, minBuyers: 22,
    minReserveSol: 10, maxReserveSol: 45, minFlowRatio: 3.5, minBuyShare: 0.75,
    minRecentBuySol: 1.5, maxGainFromLaunch: 2.0, minPeakRatio: 0.95,
    minMomentum: 0.08, maxMomentum: 0.35, maxCreatorSellShare: 0.05,
    maxSingleBuyerShare: 0.25, minReserveGrowth: 1.25,
  },
  {
    minAgeSec: 30, maxAgeSec: 900, minTrades: 25, minBuyers: 15,
    minReserveSol: 6, maxReserveSol: 55, minFlowRatio: 2.5, minBuyShare: 0.7,
    minRecentBuySol: 0.8, maxGainFromLaunch: 2.5, minPeakRatio: 0.92,
    minMomentum: 0.03, maxMomentum: 0.45, maxCreatorSellShare: 0.1,
    maxSingleBuyerShare: 0.35, minReserveGrowth: 1.12,
  },
  {
    minAgeSec: 20, maxAgeSec: 1_500, minTrades: 10, minBuyers: 7,
    minReserveSol: 2, maxReserveSol: 70, minFlowRatio: 1.4, minBuyShare: 0.6,
    minRecentBuySol: 0.3, maxGainFromLaunch: 3.5, minPeakRatio: 0.85,
    minMomentum: -0.02, maxMomentum: 0.6, maxCreatorSellShare: 0.2,
    maxSingleBuyerShare: 0.5, minReserveGrowth: 0.98,
  },
];

/**
 * Which gate tier applies now. Tier 0 always; tier 1 unlocks after 1.5h if fewer than
 * 14 coins entered; tier 2 after 3.25h if fewer than 24 (the guardrail needs 20 round
 * trips, so aim past it in case some buys are rejected or never round-trip).
 */
function activeTier(elapsedSec: number, enteredCount: number): number {
  if (enteredCount < SOFT_ENTRY_CAP && elapsedSec > 11_700) return 2;
  if (enteredCount < 14 && elapsedSec > 5_400) return 1;
  return 0;
}

// ------------------------------------------------------------------ exit rules

const STOP_MULT = 0.93; // cut losers at -7% of cost, fees included
const POP_MULT = 1.18; // first solid pop: sell most of it
const POP_SELL_NUM = 3n; // ...three fifths, keeping a runner
const POP_SELL_DEN = 5n;
const TRAIL_ARM_MULT = 1.1; // trailing stop arms once peak value is +10%
const TRAIL_KEEP = 0.92; // sell if value gives back to 92% of its peak
const STALE_SEC = 300; // not meaningfully up after five minutes: leave
const STALE_MIN_MULT = 1.08;
const MAX_HOLD_SEC = 1_800; // thirty minutes is an eternity in this market
const DEAD_SEC = 240; // no trades at all for four minutes: the coin is done
const RESERVE_BLEED = 0.7; // real reserve under 70% of entry reserve: everyone is leaving

// ------------------------------------------------------------------ tape tracking

interface TapeTrade {
  ts: number;
  buy: boolean;
  sol: number;
}

interface Snapshot {
  ts: number;
  price: number;
  reserveSol: number;
}

interface CoinTape {
  mint: string;
  creator: string | null;
  bornTs: number;
  lastTradeTs: number;
  tradeCount: number;
  buyers: Set<string>;
  buyVolByWallet: Map<string, number>;
  totalBuySol: number;
  creatorSellSol: number;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  reserveSol: number;
  recent: TapeTrade[]; // newest last, capped
  snapshots: Snapshot[]; // sampled every >=10s, newest last, capped
  complete: boolean;
}

const tapes = new Map<string, CoinTape>();
/** Every mint ever bought or with a buy in flight: one shot per coin, no re-entries. */
const entered = new Set<string>();
/** Mints with a sell in flight, so the same tokens are never sold twice. */
const sellInFlight = new Set<string>();

interface HoldingNote {
  entryTs: number;
  entryReserveSol: number;
  peakValue: number; // lamports, marked at curve price before fees and impact
  soldThePop: boolean;
}
const notes = new Map<string, HoldingNote>();

let windowStartTs: number | null = null;
let nowTs = 0;

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

function tapeFor(mint: string, ts: number): CoinTape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = {
      mint,
      creator: null,
      bornTs: ts,
      lastTradeTs: ts,
      tradeCount: 0,
      buyers: new Set(),
      buyVolByWallet: new Map(),
      totalBuySol: 0,
      creatorSellSol: 0,
      firstPrice: 0,
      peakPrice: 0,
      lastPrice: 0,
      reserveSol: 0,
      recent: [],
      snapshots: [],
      complete: false,
    };
    tapes.set(mint, tape);
  }
  return tape;
}

/** Snapshot from about `lookbackSec` ago; the oldest kept one if none reaches that far. */
function snapshotAgo(tape: CoinTape, lookbackSec: number): Snapshot | null {
  const target = nowTs - lookbackSec;
  let found: Snapshot | null = null;
  for (const snap of tape.snapshots) {
    if (snap.ts <= target) found = snap;
    else break;
  }
  return found ?? tape.snapshots[0] ?? null;
}

function ingest(state: BotState, events: readonly unknown[]): void {
  for (const raw of events) {
    const e = raw as {
      event: string;
      mint: string;
      timestamp: string;
      creator?: string;
      user?: string;
      is_buy?: boolean;
      sol_amount?: string;
    };
    const ts = Number(e.timestamp);
    if (Number.isFinite(ts) && ts > 0) {
      nowTs = Math.max(nowTs, ts);
      if (windowStartTs === null) windowStartTs = ts;
    }
    const tape = tapeFor(e.mint, ts);
    if (e.event === 'CreateEvent') {
      tape.creator = e.creator ?? e.user ?? null;
      tape.bornTs = ts;
      continue;
    }
    if (e.event === 'CompleteEvent') {
      tape.complete = true;
      continue;
    }
    if (e.event !== 'TradeEvent') continue;

    tape.lastTradeTs = Math.max(tape.lastTradeTs, ts);
    tape.tradeCount += 1;
    if (tape.creator === null && e.creator !== undefined) tape.creator = e.creator;
    const sol = Number(BigInt(e.sol_amount ?? '0')) / SOL;
    const wallet = e.user ?? '';
    if (e.is_buy) {
      tape.buyers.add(wallet);
      tape.totalBuySol += sol;
      tape.buyVolByWallet.set(wallet, (tape.buyVolByWallet.get(wallet) ?? 0) + sol);
    } else if (tape.creator !== null && wallet === tape.creator) {
      tape.creatorSellSol += sol;
    }
    tape.recent.push({ ts, buy: e.is_buy === true, sol });
    if (tape.recent.length > 40) tape.recent.splice(0, tape.recent.length - 40);

    const curve = state.curves.get(e.mint);
    if (curve !== undefined) {
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      tape.reserveSol = Number(curve.real_quote_reserves) / SOL;
      if (price > 0) {
        if (tape.firstPrice === 0) tape.firstPrice = price;
        tape.lastPrice = price;
        tape.peakPrice = Math.max(tape.peakPrice, price);
        const last = tape.snapshots[tape.snapshots.length - 1];
        if (last === undefined || ts - last.ts >= 10) {
          tape.snapshots.push({ ts, price, reserveSol: tape.reserveSol });
          if (tape.snapshots.length > 180) {
            tape.snapshots.splice(0, tape.snapshots.length - 180);
          }
        }
      }
    }
  }
}

// ------------------------------------------------------------------ entry scoring

/** Buy/sell volume and buy count over the newest `count` trades on the tape. */
function flowWindow(
  tape: CoinTape,
  count: number,
): { buySol: number; sellSol: number; buyShare: number } {
  const window = tape.recent.slice(-count);
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  for (const trade of window) {
    if (trade.buy) {
      buySol += trade.sol;
      buys += 1;
    } else {
      sellSol += trade.sol;
    }
  }
  return {
    buySol,
    sellSol,
    buyShare: window.length === 0 ? 0 : buys / window.length,
  };
}

/**
 * Score a coin against a gate tier. Returns a ranking score when every check passes,
 * null otherwise. Higher is better: flow dominance first, then buyer breadth, then
 * reserve size (a deeper curve absorbs our exit), then momentum.
 */
function scoreAgainstGate(tape: CoinTape, gate: Gate): number | null {
  if (tape.complete || entered.has(tape.mint)) return null;
  const age = nowTs - tape.bornTs;
  if (age < gate.minAgeSec || age > gate.maxAgeSec) return null;
  if (tape.tradeCount < gate.minTrades) return null;
  if (tape.buyers.size < gate.minBuyers) return null;
  if (tape.reserveSol < gate.minReserveSol || tape.reserveSol > gate.maxReserveSol) {
    return null;
  }
  if (tape.firstPrice <= 0 || tape.lastPrice <= 0) return null;
  if (tape.lastPrice / tape.firstPrice > gate.maxGainFromLaunch) return null;
  if (tape.lastPrice < tape.peakPrice * gate.minPeakRatio) return null;
  if (tape.totalBuySol > 0 && tape.creatorSellSol > tape.totalBuySol * gate.maxCreatorSellShare) {
    return null;
  }
  let largestBuyer = 0;
  for (const vol of tape.buyVolByWallet.values()) {
    largestBuyer = Math.max(largestBuyer, vol);
  }
  if (tape.totalBuySol > 0 && largestBuyer > tape.totalBuySol * gate.maxSingleBuyerShare) {
    return null;
  }

  const flow = flowWindow(tape, 20);
  if (flow.buyShare < gate.minBuyShare) return null;
  if (flow.buySol < gate.minRecentBuySol) return null;
  const flowRatio = flow.buySol / Math.max(flow.sellSol, 0.01);
  if (flowRatio < gate.minFlowRatio) return null;

  const minuteAgo = snapshotAgo(tape, 60);
  if (minuteAgo === null || minuteAgo.price <= 0) return null;
  const momentum = tape.lastPrice / minuteAgo.price - 1;
  if (momentum < gate.minMomentum || momentum > gate.maxMomentum) return null;
  if (tape.reserveSol < minuteAgo.reserveSol * gate.minReserveGrowth) return null;

  return (
    Math.min(flowRatio, 8) * 2 +
    Math.min(tape.buyers.size, 60) / 6 +
    Math.min(tape.reserveSol, 45) / 9 +
    momentum * 6
  );
}

// ------------------------------------------------------------------ exits

/** Sell orders for held positions, most urgent rules first. Marks sells in flight. */
function planExits(state: BotState, orderBudget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    if (orders.length >= orderBudget) break;
    if (sellInFlight.has(mint) || holding.token_amount === 0n) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue; // harness closes completions itself
    const tape = tapes.get(mint);

    let note = notes.get(mint);
    if (note === undefined) {
      note = {
        entryTs: nowTs,
        entryReserveSol: tape?.reserveSol ?? Number(curve.real_quote_reserves) / SOL,
        peakValue: 0,
        soldThePop: false,
      };
      notes.set(mint, note);
    }

    const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    const value = Number(holding.token_amount) * price;
    const cost = Number(holding.cost_lamports);
    if (cost <= 0) continue;
    note.peakValue = Math.max(note.peakValue, value);
    const mult = value / cost;
    const heldSec = nowTs - note.entryTs;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;

    // Flow flipped: sellers now dominate the tape while we are barely up, if at all.
    let flipped = false;
    if (tape !== undefined && mult < 1.05) {
      const flow = flowWindow(tape, 15);
      flipped = flow.sellSol > flow.buySol * 1.5 && flow.sellSol > 0.15;
    }
    const dead = tape !== undefined && heldSec > DEAD_SEC && nowTs - tape.lastTradeTs > DEAD_SEC;

    const sellEverything =
      mult <= STOP_MULT ||
      (note.peakValue >= cost * TRAIL_ARM_MULT && value <= note.peakValue * TRAIL_KEEP) ||
      flipped ||
      dead ||
      (heldSec >= STALE_SEC && mult < STALE_MIN_MULT) ||
      heldSec >= MAX_HOLD_SEC ||
      (note.entryReserveSol > 0 && reserveSol < note.entryReserveSol * RESERVE_BLEED);

    if (sellEverything) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      sellInFlight.add(mint);
    } else if (!note.soldThePop && mult >= POP_MULT) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: (holding.token_amount * POP_SELL_NUM) / POP_SELL_DEN,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      sellInFlight.add(mint);
      note.soldThePop = true;
    }
  }
  return orders;
}

// ------------------------------------------------------------------ main loop

await runBot({
  onBatch(state, batch) {
    ingest(state, batch.events);

    // A resolved sell frees the mint for the next exit decision; a refused pop-sale
    // may be attempted again on a later batch.
    for (const fill of batch.fills) {
      if (fill.side !== 'sell') continue;
      sellInFlight.delete(fill.mint);
      if (fill.status !== 'filled') {
        const note = notes.get(fill.mint);
        if (note !== undefined) note.soldThePop = false;
      }
    }
    for (const mint of notes.keys()) {
      if (!state.positions.has(mint) && !sellInFlight.has(mint)) notes.delete(mint);
    }

    const caps = state.hello.caps;
    const orders: OrderInput[] = planExits(state, caps.max_orders_per_batch);

    const elapsed = windowStartTs === null ? 0 : nowTs - windowStartTs;
    const tier = activeTier(elapsed, entered.size);
    const gate = GATES[tier];
    // Past the soft cap, only tier-0 quality may still add a coin; past the hard cap, none.
    const mayEnter =
      entered.size < HARD_ENTRY_CAP && (entered.size < SOFT_ENTRY_CAP || tier === 0);
    let slots = caps.max_open_positions - state.committedPositionCount();
    let spendable = state.freeCashLamports() - CASH_FLOOR;
    const txFee = state.txFeeLamports();

    if (mayEnter && slots > 0 && orders.length < caps.max_orders_per_batch) {
      // Only coins that traded in this batch can have newly qualified; checking the
      // whole universe every batch would waste the wall budget for nothing.
      const touched = new Set<string>();
      for (const e of batch.events) {
        if (e.event === 'TradeEvent') touched.add(e.mint);
      }
      const ranked: { mint: string; score: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint)) continue;
        const tape = tapes.get(mint);
        if (tape === undefined) continue;
        const score = scoreAgainstGate(tape, gate);
        if (score !== null) ranked.push({ mint, score });
      }
      ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      for (const candidate of ranked) {
        if (slots <= 0 || orders.length >= caps.max_orders_per_batch) break;
        if (entered.size >= HARD_ENTRY_CAP) break;
        // The harness caps a buy at 1% of real reserve; never ask for more than that.
        const cap = state.maxBuyLamports(candidate.mint);
        const stake = cap < STAKE_BY_TIER[tier] ? cap : STAKE_BY_TIER[tier];
        if (stake < MIN_STAKE) continue; // curve too thin yet; a later batch may qualify
        if (spendable < stake + txFee) break;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: stake,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        entered.add(candidate.mint);
        spendable -= stake + txFee;
        slots -= 1;
      }
    }

    // Bound memory across a six-hour firehose: forget stale coins never entered.
    if (tapes.size > 20_000) {
      for (const [mint, tape] of tapes) {
        if (!entered.has(mint) && nowTs - tape.lastTradeTs > 3_600) tapes.delete(mint);
      }
    }

    return orders;
  },
});
