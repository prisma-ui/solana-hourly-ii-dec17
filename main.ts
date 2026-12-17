// Tide Table — Solana hourly bars, 72h net PnL sprint.
// Protocol: newline JSON. A hello line names the symbols, capital and
// caps; then each batch carries one hourly bar per symbol plus fills
// and the account, and we reply once per batch with our orders, which
// fill at the next bar's open. The field to beat is buy-and-hold, so
// the bot is a cross-sectional momentum rotator: it holds the four
// strongest trending symbols near the 25% weight cap, steps aside to
// cash when breadth collapses, and rebalances on a slow clock so fees
// (10 bps plus slippage) never eat the edge. At least eight trades and
// a drawdown under 25% are guardrails, not afterthoughts.

type Msg = Record<string, any>;

const TARGET_WEIGHT = 0.24;          // cap is 25% per symbol
const HOLD_COUNT = 4;
const REBALANCE_EVERY = 4;           // bars between scheduled rotations
const STOP_FROM_PEAK = 0.1;          // trailing exit 10% under best close
const HARD_STOP = -0.09;             // exit 9% under entry close
const MIN_TRADES = 10;               // guardrail asks for 8

interface Series {
  closes: number[];
  entryClose: number;                // close when our buy was decided
  peakClose: number;
  orderPending: boolean;
}

const series = new Map<string, Series>();
let warmupBars = 0;
let barsSeen = 0;
let liveBars = 0;                    // bars after warmup
let quoteScale = 6;
let tradesSent = 0;
let orderSeq = 0;
let lastRebalanceBar = -100;
let cashUnits = 0;
let equityUnits = 0;

const asNumber = (v: any): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

function seriesFor(symbol: string): Series {
  let s = series.get(symbol);
  if (!s) {
    s = { closes: [], entryClose: 0, peakClose: 0, orderPending: false };
    series.set(symbol, s);
  }
  return s;
}

function retOver(closes: number[], bars: number): number {
  if (closes.length <= bars) return 0;
  const then = closes[closes.length - 1 - bars];
  const now = closes[closes.length - 1];
  return then > 0 ? now / then - 1 : 0;
}

function ema(closes: number[], span: number): number {
  if (closes.length === 0) return 0;
  const k = 2 / (span + 1);
  let value = closes[0];
  for (let i = 1; i < closes.length; i++) {
    value = closes[i] * k + value * (1 - k);
  }
  return value;
}

function volatility(closes: number[], bars: number): number {
  const start = Math.max(1, closes.length - bars);
  let sum = 0, count = 0;
  for (let i = start; i < closes.length; i++) {
    if (closes[i - 1] > 0) {
      const r = Math.log(closes[i] / closes[i - 1]);
      sum += r * r;
      count++;
    }
  }
  return count > 0 ? Math.sqrt(sum / count) : 0;
}

function rsi(closes: number[], span: number): number {
  if (closes.length <= span) return 50;
  let gains = 0, losses = 0;
  for (let i = closes.length - span; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff; else losses -= diff;
  }
  if (losses === 0) return 100;
  return 100 - 100 / (1 + gains / losses);
}

// Blended momentum quality. Defensive symbols (staked SOL, wrapped ETH)
// get a small stability bonus so a weak tape parks there, not in memes.
function scoreSymbol(symbol: string, s: Series): number {
  const c = s.closes;
  if (c.length < 30) return -999;
  const fast = retOver(c, 6);
  const day = retOver(c, 24);
  const threeDay = retOver(c, Math.min(72, c.length - 1));
  const trend = ema(c, 12) > ema(c, 48) ? 0.02 : -0.02;
  const vol = volatility(c, 48);
  const heat = rsi(c, 14);
  const overbought = heat > 78 ? (heat - 78) * 0.0015 : 0;
  const defensive = symbol === "JITOSOL" || symbol === "WETH" ? 0.008 : 0;
  return fast * 0.9 + day * 1.5 + threeDay * 0.7 + trend
    - vol * 1.1 - overbought + defensive;
}

function decide(batch: Msg): Msg[] {
  const orders: Msg[] = [];
  const account = batch.account ?? {};
  cashUnits = asNumber(account.cash_quote_units);
  equityUnits = asNumber(account.equity_quote_units)
    || cashUnits;
  const heldList: Msg[] = account.positions ?? [];
  const held = new Map<string, Msg>();
  for (const p of heldList) held.set(p.symbol, p);
  for (const fill of batch.fills ?? []) {
    const s = series.get(fill.symbol);
    if (s) s.orderPending = false;
  }
  if (liveBars <= 0) return orders;  // still warming up: just listen

  // Rank every symbol we have enough history for.
  const ranked: Array<{ symbol: string; score: number; dayRet: number }> = [];
  for (const [symbol, s] of series) {
    const score = scoreSymbol(symbol, s);
    if (score > -900) {
      ranked.push({ symbol, score, dayRet: retOver(s.closes, 24) });
    }
  }
  ranked.sort((a, b) => b.score - a.score
    || (a.symbol < b.symbol ? -1 : 1));
  if (ranked.length === 0) return orders;

  // Breadth check: if most symbols fell over the last day and even the
  // leader is weak, cash beats buy-and-hold; wait for a better tide.
  const fallers = ranked.filter((r) => r.dayRet < 0).length;
  const riskOff = fallers >= Math.ceil(ranked.length * 0.7)
    && ranked[0].score < 0.01;
  const targets = new Set<string>(
    riskOff ? [] : ranked.slice(0, HOLD_COUNT).map((r) => r.symbol));

  // Stops run every bar, rotation only on the slow clock — unless a
  // held symbol has fallen out of the target set entirely.
  const rotationDue = liveBars - lastRebalanceBar >= REBALANCE_EVERY
    || heldList.some((p) => !targets.has(p.symbol));
  for (const p of heldList) {
    const s = seriesFor(p.symbol);
    const last = s.closes[s.closes.length - 1] ?? 0;
    if (last > 0) s.peakClose = Math.max(s.peakClose, last);
    if (s.orderPending) continue;
    const stopped = s.entryClose > 0 && last > 0
      && (last / s.entryClose - 1 <= HARD_STOP
        || (s.peakClose > s.entryClose * 1.06
          && last <= s.peakClose * (1 - STOP_FROM_PEAK)));
    const rotatingOut = rotationDue && !targets.has(p.symbol);
    if (!stopped && !rotatingOut) continue;
    const qty = BigInt(p.qty ?? "0");
    if (qty <= 0n) continue;
    orders.push({
      side: "sell",
      client_id: `t${++orderSeq}`,
      symbol: p.symbol,
      qty: qty.toString(),
      max_slippage_bps: 300,
    });
    s.orderPending = true;
    s.entryClose = 0;
    s.peakClose = 0;
    tradesSent++;
  }

  if (!rotationDue && orders.length === 0) return orders;
  if (rotationDue) lastRebalanceBar = liveBars;

  // Buys: bring each target toward the target weight of equity. Sale
  // proceeds land next bar, so size against cash actually in hand.
  let spendable = cashUnits;
  const unit = Math.pow(10, quoteScale);
  // Rank-weighted sizing: the leader gets the full target weight, the
  // fourth name a little less, so conviction tilts without breaching
  // the 25% cap on any single symbol.
  const rankOf = new Map(ranked.map((r, i) => [r.symbol, i]));
  for (const symbol of targets) {
    const s = seriesFor(symbol);
    if (s.orderPending) continue;
    const existing = held.get(symbol);
    const existingValue = existing ? asNumber(existing.cost_quote_units) : 0;
    const rank = rankOf.get(symbol) ?? HOLD_COUNT - 1;
    const weight = TARGET_WEIGHT - rank * 0.015;
    const wantValue = equityUnits * weight;
    const gap = wantValue - existingValue;
    if (gap < equityUnits * 0.05) continue;    // drift too small to pay fees
    const notional = Math.floor(Math.min(gap, spendable * 0.98));
    if (notional < unit) continue;             // minimum notional is 1 USDC
    orders.push({
      side: "buy",
      client_id: `t${++orderSeq}`,
      symbol,
      notional_quote_units: String(notional),
      max_slippage_bps: 300,
    });
    s.orderPending = true;
    const last = s.closes[s.closes.length - 1] ?? 0;
    if (!existing) {
      s.entryClose = last;
      s.peakClose = last;
    }
    spendable -= notional;
    tradesSent++;
  }

  // Late-run guardrail insurance: if rotations somehow produced too
  // few trades, swap the weakest target for the next symbol once.
  if (liveBars >= 58 && tradesSent < MIN_TRADES && ranked.length > HOLD_COUNT
      && orders.length === 0 && !riskOff) {
    const weakest = ranked[HOLD_COUNT - 1].symbol;
    const challenger = ranked[HOLD_COUNT].symbol;
    const heldWeak = held.get(weakest);
    if (heldWeak && !held.has(challenger)) {
      const qty = BigInt(heldWeak.qty ?? "0");
      if (qty > 0n) {
        orders.push({
          side: "sell", client_id: `t${++orderSeq}`, symbol: weakest,
          qty: qty.toString(), max_slippage_bps: 300,
        });
        tradesSent++;
      }
    }
  }
  return orders.slice(0, 16);
}

let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  pending += chunk;
  let cut = pending.indexOf("\n");
  while (cut >= 0) {
    const line = pending.slice(0, cut).trim();
    pending = pending.slice(cut + 1);
    cut = pending.indexOf("\n");
    if (line === "") continue;
    let msg: Msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.type === "hello") {
      warmupBars = asNumber(msg.warmup_bars);
      quoteScale = asNumber(msg.capital?.quote_scale) || 6;
      cashUnits = asNumber(msg.capital?.quote_units);
      equityUnits = cashUnits;
      for (const sym of msg.symbols ?? []) seriesFor(sym.symbol);
      continue;
    }
    if (msg.type !== "batch") continue;
    const bars: Msg[] = msg.bars ?? [];
    if (bars.length > 0) {
      barsSeen++;
      if (barsSeen > warmupBars) liveBars++;
      for (const bar of bars) {
        const s = seriesFor(bar.symbol);
        const close = asNumber(bar.c);
        if (close > 0) s.closes.push(close);
        if (s.closes.length > 400) s.closes.splice(0, s.closes.length - 400);
      }
    }
    let orders: Msg[] = [];
    try { orders = decide(msg); } catch { orders = []; }
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
});
