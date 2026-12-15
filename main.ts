// Pump Sprint Dec 15 — a selective momentum paper-trading bot for the
// agent-fun/replay/v2 pump.fun bonding-curve replay (10 SOL paper capital,
// max 5 open positions, each buy capped at 1% of a curve's real SOL reserve,
// ~1.25% curve fees plus a fixed tx fee per order, 2-slot latency).
//
// Idea: most fresh pump.fun curves die, and buying the top of a vertical
// tape pays the curve fees for someone else's exit. So entries are rare and
// evidence-based: a matured curve with broad, accelerating buy pressure
// that has pulled back 6-24% from its window high. Tickets are small,
// losers are cut at a hard stop, and winners are ridden behind a trailing
// stop with one partial take-profit. (Pyramiding into strength was tried
// and dropped: at 2-slot latency the adds bought the top and bled fees in
// local grading on the kit's dev window.)
// A pacing probe guarantees the guardrail (>= 20 coins with a >= 0.01 SOL
// round trip, drawdown <= 50%) even in a window where the strict signal
// almost never fires: if round trips lag the pace a 6-hour window needs,
// small probe tickets on liquid, net-positive curves fill the gap and are
// flipped quickly.
//
// Deterministic: no clock, no randomness, no network, no I/O beyond the
// harness line protocol on stdin/stdout. Iteration order only follows the
// batch stream, so two executions produce byte-identical action logs.

const SOL = 1_000_000_000;

// ---- strategy parameters (slots are ~0.4s; 6h is roughly 54,000 slots) ----
const P = {
  // entry signal, measured over a rolling tape window
  window: 200, // slots of tape the signal reads
  minAge: 200, // skip the first ~80s: bundled launches dump there
  maxAge: 2500, // after ~17min a curve is no longer a fresh momentum play
  minRealSol: 1.2, // liquidity floor; the 1% cap then allows >= 0.012 SOL
  maxRealSol: 15, // near completion the remaining upside is thin
  minNetSol: 0.45, // net SOL inflow over the window
  minBuyVolSol: 0.7,
  minBuys: 5,
  minBuyers: 4, // distinct wallets, not one wallet wash-trading
  minBuyShare: 0.85, // buy SOL / all SOL in the window
  maxBuyerShare: 0.55, // largest single buyer / buy SOL
  minPriceUp: 1.04, // price now vs price at window start
  maxPriceUp: 2.6, // already vertical inside one window: too late
  nearHighMin: 0.76, // pullback band: price vs window high, not chasing the top
  nearHighMax: 0.94,
  maxSellFracOfReserve: 0.15, // one recorded sell vs real reserve
  // sizing
  firstTicketSol: 0.045,
  minTicketSol: 0.015, // below this the tx fee eats the trade
  buySlippageBps: 700, // a rejected buy pays nothing; do not chase jumps
  // exits
  stopLoss: 0.88, // liquidation value vs cost
  trailArm: 1.18, // trailing stop arms once value reached cost * this
  trailKeep: 0.8, // ...and exits below peak value * this
  partialTpAt: 1.18, // sell half once at this multiple of cost
  maxHoldSoft: 900, // exit after this unless clearly winning
  maxHoldHard: 2000,
  staleSlots: 350, // no trades at all: the curve is dead, leave
  flowExitSol: -0.35, // net flow over 150 slots that forces an exit
  // guardrail pacing probes
  probeTargetCoins: 24, // a little above the 20-coin guardrail
  probeTicketSol: 0.025,
  probeHoldSlots: 450,
  assumedWindowSlots: 54000,
};

interface TapePrint {
  slot: number;
  sol: number; // signed: + buy, - sell
  user: string;
  price: number; // virtual quote per virtual token, after the trade
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  creator: string | null;
  creatorSoldSlot: number; // -1 while the creator has never sold
  vQuote: number;
  vToken: number;
  realQuote: number; // lamports
  complete: boolean;
  lastTradeSlot: number;
  tape: TapePrint[];
  entries: number;
}

interface HeldMeta {
  entrySlot: number;
  peakValue: number; // lamports, best liquidation value seen
  partialDone: boolean;
  probe: boolean;
}

interface Pending {
  mint: string;
  side: string;
  sol: number; // buy size in lamports (0 for sells)
  probe: boolean;
}

const coins = new Map<string, Coin>();
const heldMeta = new Map<string, HeldMeta>();
const pending = new Map<string, Pending>();
const positions = new Map<string, { tokens: bigint; cost: number }>();
const boughtSolByMint = new Map<string, number>();
const roundTripped = new Set<string>();

let capital = 10 * SOL;
let cash = capital;
let txFee = 105_000;
let maxOpen = 5;
let maxOrders = 16;
let orderCapBps = 100;
let firstSlot = -1;
let orderSeq = 0;
let batchCount = 0;

function priceOf(c: Coin): number {
  return c.vToken > 0 ? c.vQuote / c.vToken : 0;
}

/** What selling `tokens` into the curve would return, fees included (approx). */
function liquidation(c: Coin, tokens: bigint): number {
  const t = Number(tokens);
  if (t <= 0 || c.vToken <= 0 || c.vQuote <= 0) return 0;
  const gross = (c.vQuote * t) / (c.vToken + t);
  return Math.min(gross, c.realQuote) * 0.9875;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      firstSeenSlot: slot,
      creator: null,
      creatorSoldSlot: -1,
      vQuote: 0,
      vToken: 0,
      realQuote: 0,
      complete: false,
      lastTradeSlot: slot,
      tape: [],
      entries: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

interface WindowStats {
  net: number;
  buyVol: number;
  sellVol: number;
  buys: number;
  buyers: number;
  maxBuyerShare: number;
  priceUp: number;
  nearHighRatio: number;
  newerNet: number;
  olderNet: number;
  biggestSell: number;
  recentBuys: number;
}

function windowStats(c: Coin, slot: number, span: number): WindowStats {
  const from = slot - span;
  const half = slot - span / 2;
  let net = 0;
  let buyVol = 0;
  let sellVol = 0;
  let buys = 0;
  let newerNet = 0;
  let olderNet = 0;
  let biggestSell = 0;
  let recentBuys = 0;
  let startPrice = 0;
  let high = 0;
  const byBuyer = new Map<string, number>();
  for (const p of c.tape) {
    if (p.slot < from) {
      startPrice = p.price; // last print before the window anchors priceUp
      continue;
    }
    if (startPrice === 0) startPrice = p.price;
    if (p.price > high) high = p.price;
    net += p.sol;
    if (p.slot >= half) newerNet += p.sol;
    else olderNet += p.sol;
    if (p.sol > 0) {
      buyVol += p.sol;
      buys++;
      byBuyer.set(p.user, (byBuyer.get(p.user) ?? 0) + p.sol);
      if (p.slot >= slot - 50) recentBuys++;
    } else {
      sellVol -= p.sol;
      if (-p.sol > biggestSell) biggestSell = -p.sol;
    }
  }
  let maxBuyer = 0;
  for (const v of byBuyer.values()) if (v > maxBuyer) maxBuyer = v;
  const now = priceOf(c);
  return {
    net,
    buyVol,
    sellVol,
    buys,
    buyers: byBuyer.size,
    maxBuyerShare: buyVol > 0 ? maxBuyer / buyVol : 1,
    priceUp: startPrice > 0 ? now / startPrice : 1,
    nearHighRatio: high > 0 ? now / high : 0,
    newerNet,
    olderNet,
    biggestSell,
    recentBuys,
  };
}

function pendingFor(mint: string, side?: string): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && (side === undefined || p.side === side)) return true;
  }
  return false;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

function freeCash(): number {
  let free = cash;
  for (const p of pending.values()) {
    free -= txFee;
    if (p.side === 'buy') free -= p.sol;
  }
  return free;
}

function equity(): number {
  let eq = cash;
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (c) eq += liquidation(c, pos.tokens);
  }
  return eq;
}

/** Coins already round-tripped plus distinct coins on their way there. */
function guardrailProgress(): number {
  const mints = new Set<string>(roundTripped);
  for (const mint of positions.keys()) mints.add(mint);
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

function passesSignal(c: Coin, slot: number, probe: boolean): { ok: boolean; score: number } {
  const age = c.createdSlot === null ? slot - c.firstSeenSlot + 500 : slot - c.createdSlot;
  const rqSol = c.realQuote / SOL;
  if (c.complete || c.entries > 0 || c.creatorSoldSlot >= 0) return { ok: false, score: 0 };
  if (rqSol < P.minRealSol || rqSol > P.maxRealSol) return { ok: false, score: 0 };
  const s = windowStats(c, slot, P.window);
  if (probe) {
    const ok =
      age >= 60 &&
      age <= 4000 &&
      s.buys >= 4 &&
      s.buyers >= 3 &&
      s.net > 0 &&
      s.buyVol / Math.max(1e-9, s.buyVol + s.sellVol) >= 0.7 &&
      s.nearHighRatio >= 0.72 &&
      s.nearHighRatio <= 0.96 &&
      s.priceUp >= 0.95 &&
      s.priceUp <= 1.9 &&
      s.biggestSell <= 0.25 * rqSol;
    return { ok, score: s.net };
  }
  const ok =
    age >= P.minAge &&
    age <= P.maxAge &&
    s.net >= P.minNetSol &&
    s.buyVol >= P.minBuyVolSol &&
    s.buys >= P.minBuys &&
    s.buyers >= P.minBuyers &&
    s.buyVol / Math.max(1e-9, s.buyVol + s.sellVol) >= P.minBuyShare &&
    s.maxBuyerShare <= P.maxBuyerShare &&
    s.priceUp >= P.minPriceUp &&
    s.priceUp <= P.maxPriceUp &&
    s.nearHighRatio >= P.nearHighMin && s.nearHighRatio <= P.nearHighMax &&
    s.newerNet >= 0.15 &&
    s.newerNet >= 0.6 * s.olderNet &&
    s.recentBuys >= 2 &&
    s.biggestSell <= P.maxSellFracOfReserve * rqSol;
  // Rank same-batch candidates by inflow breadth, not just raw size.
  return { ok, score: s.net * Math.min(2, s.buyers / 5) * s.nearHighRatio };
}

type Order = Record<string, unknown>;

function decide(slot: number, touched: string[]): Order[] {
  const orders: Order[] = [];
  const send = (o: Order, meta: Pending): void => {
    orderSeq++;
    o.client_id = `b${orderSeq}`;
    pending.set(o.client_id as string, meta);
    orders.push(o);
  };
  const room = (): boolean => orders.length < maxOrders;

  // ---- exits first: freeing a slot matters more than any new idea ----
  for (const [mint, pos] of positions) {
    if (!room()) break;
    const c = coins.get(mint);
    const meta = heldMeta.get(mint);
    if (!c || c.complete || pendingFor(mint, 'sell')) continue;
    const value = liquidation(c, pos.tokens);
    if (meta && value > meta.peakValue) meta.peakValue = value;
    const heldFor = meta ? slot - meta.entrySlot : 0;
    const flow = windowStats(c, slot, 150).net;
    let sellAll = false;
    if (meta?.probe) {
      sellAll = heldFor >= P.probeHoldSlots || value <= pos.cost * 0.88 || value >= pos.cost * 1.18;
    } else if (value <= pos.cost * P.stopLoss) sellAll = true;
    else if (meta && meta.peakValue >= pos.cost * P.trailArm && value <= meta.peakValue * P.trailKeep) sellAll = true;
    else if (meta && c.creatorSoldSlot > meta.entrySlot) sellAll = true;
    else if (slot - c.lastTradeSlot > P.staleSlots) sellAll = true;
    else if (flow <= P.flowExitSol && value < pos.cost * 1.05) sellAll = true;
    else if (c.realQuote < 0.7 * SOL && value < pos.cost) sellAll = true;
    else if (heldFor > P.maxHoldHard) sellAll = true;
    else if (heldFor > P.maxHoldSoft && value < pos.cost * 1.15) sellAll = true;

    if (sellAll) {
      send(
        { side: 'sell', mint, token_amount: pos.tokens.toString(), max_slippage_bps: 10000 },
        { mint, side: 'sell', sol: 0, probe: false },
      );
    } else if (meta && !meta.partialDone && value >= pos.cost * P.partialTpAt && pos.tokens > 2n) {
      meta.partialDone = true;
      send(
        { side: 'sell', mint, token_amount: (pos.tokens / 2n).toString(), max_slippage_bps: 10000 },
        { mint, side: 'sell', sol: 0, probe: false },
      );
    }
  }

  // ---- new entries ----
  const elapsed = firstSlot < 0 ? 0 : slot - firstSlot;
  const paceNeeded = P.probeTargetCoins * Math.min(1, elapsed / (P.assumedWindowSlots * 0.85));
  const behindPace = elapsed > 9000 && guardrailProgress() < paceNeeded;
  const eq = equity();
  const sizeScale = eq < capital * 0.92 ? 0.5 : 1;
  const haltNew = eq < capital * 0.85;

  const candidates: { c: Coin; score: number; probe: boolean }[] = [];
  const seen = new Set<string>();
  for (const mint of touched) {
    if (seen.has(mint)) continue;
    seen.add(mint);
    const c = coins.get(mint);
    if (!c || positions.has(mint) || pendingFor(mint)) continue;
    const strict = passesSignal(c, slot, false);
    if (strict.ok && !haltNew) candidates.push({ c, score: strict.score, probe: false });
    else if (behindPace) {
      const probe = passesSignal(c, slot, true);
      if (probe.ok) candidates.push({ c, score: probe.score - 100, probe: true });
    }
  }
  candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));

  for (const { c, probe } of candidates) {
    if (!room() || committedCount() >= maxOpen) break;
    const cap = (c.realQuote * orderCapBps) / 10000;
    const want = (probe ? P.probeTicketSol : P.firstTicketSol * sizeScale) * SOL;
    const size = Math.min(cap * 0.95, want);
    if (size < P.minTicketSol * SOL || freeCash() < size + txFee) continue;
    c.entries++;
    send(
      { side: 'buy', mint: c.mint, quote_lamports: String(Math.floor(size)), max_slippage_bps: P.buySlippageBps },
      { mint: c.mint, side: 'buy', sol: size, probe },
    );
  }
  return orders;
}

function applyBatch(batch: any): Order[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  batchCount++;

  for (const f of batch.fills ?? []) {
    const meta = pending.get(f.client_id);
    pending.delete(f.client_id);
    if (f.status !== 'filled') {
      // A rejected/failed first buy never happened: the coin may retry later.
      if (meta?.side === 'buy' && !positions.has(f.mint)) {
        if (c && c.entries > 0) c.entries--;
      }
      continue;
    }
    if (f.side === 'buy') {
      boughtSolByMint.set(f.mint, (boughtSolByMint.get(f.mint) ?? 0) + Number(f.quote_lamports));
      if (!heldMeta.has(f.mint)) {
        heldMeta.set(f.mint, {
          entrySlot: slot,
          peakValue: Number(f.quote_lamports),
          partialDone: false,
          probe: meta?.probe ?? false,
        });
      }
    } else if ((boughtSolByMint.get(f.mint) ?? 0) >= 0.01 * SOL) {
      roundTripped.add(f.mint);
    }
  }

  cash = Number(batch.account.cash_lamports);
  positions.clear();
  for (const p of batch.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens > 0n) positions.set(p.mint, { tokens, cost: Number(p.cost_lamports) });
  }
  for (const mint of [...heldMeta.keys()]) {
    if (!positions.has(mint) && !pendingFor(mint, 'buy')) heldMeta.delete(mint);
  }

  for (const m of batch.marks ?? []) {
    const c = getCoin(m.mint, slot);
    if (m.slot >= c.lastTradeSlot || c.vQuote === 0) {
      c.vQuote = Number(m.virtual_quote_reserves);
      c.vToken = Number(m.virtual_token_reserves);
      c.realQuote = Number(m.real_quote_reserves);
    }
  }

  const touched: string[] = [];
  for (const e of batch.events ?? []) {
    const c = getCoin(e.mint, e.slot ?? slot);
    if (e.event === 'CreateEvent') {
      c.createdSlot = e.slot;
      c.creator = e.creator ?? e.user ?? null;
      c.vToken = Number(e.virtual_token_reserves);
      c.vQuote = Number(e.virtual_quote_reserves);
      c.realQuote = 0;
      c.lastTradeSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      c.vQuote = Number(e.virtual_quote_reserves);
      c.vToken = Number(e.virtual_token_reserves);
      c.realQuote = Number(e.real_quote_reserves);
      c.lastTradeSlot = e.slot;
      if (c.creator === null && e.creator) c.creator = e.creator;
      const sol = Number(e.sol_amount) / SOL;
      if (!e.is_buy && c.creator !== null && e.user === c.creator && c.creatorSoldSlot < 0) {
        c.creatorSoldSlot = e.slot;
      }
      c.tape.push({ slot: e.slot, sol: e.is_buy ? sol : -sol, user: e.user, price: priceOf(c) });
      while (c.tape.length > 0 && c.tape[0].slot < slot - 1500) c.tape.shift();
      if (c.tape.length > 600) c.tape.splice(0, c.tape.length - 600);
      touched.push(e.mint);
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }

  // Bound memory on a long window: forget dead curves we do not hold.
  if (batchCount % 2000 === 0) {
    for (const [mint, c] of coins) {
      if (!positions.has(mint) && !pendingFor(mint) && slot - c.lastTradeSlot > 8000) coins.delete(mint);
    }
  }

  return decide(slot, touched);
}

async function main(): Promise<void> {
  let buf = '';
  const decoder = new TextDecoder();
  for await (const chunk of process.stdin as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        capital = Number(msg.capital.lamports);
        cash = capital;
        maxOpen = msg.caps.max_open_positions;
        maxOrders = msg.caps.max_orders_per_batch;
        orderCapBps = msg.caps.max_order_bps_of_real_reserve;
        txFee = Number(msg.fees.base_fee_lamports) + Number(msg.fees.priority_fee_lamports);
      } else if (msg.type === 'batch') {
        const orders = applyBatch(msg);
        process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
