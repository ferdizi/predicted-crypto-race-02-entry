// Northstar EMA Crypto: live bot for predicted-crypto-race-02.
//
// Strategy in one paragraph: a small-exposure trend basket over BTC, ETH
// and SOL. Every cycle it reads 5-minute candles from a public exchange
// feed (predicted.gg serves no quotes), computes EMA 8 / 24 / 72, and
// steers each symbol toward a target notional whose sign follows the EMA
// stack and whose size is hard-capped. Total exposure never exceeds about
// 10% of the $100k paper equity, one symbol never exceeds about 4%, and
// adjustments move in tranches so no single print can swing the book.
// Scoring is MPPM at gamma 10, which punishes variance hard, so the risk
// rules matter more than the signal: a drawdown stop flattens the book,
// a profit lock banks a good day instead of giving it back, and every
// position is closed well before the race window ends.
//
// Every race order is tagged mf1.<commit8>.<n> with a counter persisted
// in a state file outside the repository, so a restart never reuses an
// id. The API key is read from a file outside the repository and is only
// ever sent as a Bearer header.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const API = process.env.PREDICTED_API_URL ?? "https://api.predicted.gg";
const FEED = process.env.FEED_URL ?? "https://api.exchange.coinbase.com";
const COMMIT8 = (process.env.COMMIT8 ?? "").slice(0, 8);
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
  console.error("COMMIT8 env must be the first 8 hex chars of the submitted commit");
  process.exit(1);
}
const KEY_FILE =
  process.env.PREDICTED_KEY_FILE ??
  join(homedir(), ".predicted-races", "predicted-crypto-race-02.json");
const STATE_FILE =
  process.env.BOT_STATE_FILE ??
  join(homedir(), ".predicted-races", "crypto02-bot-state.json");
const RACE_END = Date.parse(process.env.RACE_END ?? "2026-12-22T21:15:00Z");
const FLATTEN_AT = RACE_END - 10 * 60 * 1000; // flat by 21:05Z
const CYCLE_MS = Number(process.env.CYCLE_MS ?? 240000);
const START_EQUITY = 100000;

const SYMBOLS = [
  { symbol: "BTC-USD", weight: 0.4, qtyDecimals: 6 },
  { symbol: "ETH-USD", weight: 0.35, qtyDecimals: 5 },
  { symbol: "SOL-USD", weight: 0.25, qtyDecimals: 3 },
];
const TOTAL_CAP = 10000; // ~10% of equity across the basket
const SYMBOL_CAP = 4000; // ~4% in any one symbol
const TRANCHE = 2200; // max notional moved per symbol per cycle
const MIN_TRADE = 550; // ignore dust adjustments below this notional
const DRAWDOWN_STOP = -150; // flatten and cool down past this loss
const PROFIT_LOCK = 110; // bank it: flatten and stay flat
const TRAIL_ARM = 60; // trailing lock arms once profit passes this
const TRAIL_GIVEBACK = 35; // ...and fires on this much give-back

const creds = JSON.parse(readFileSync(KEY_FILE, "utf8"));
if (!creds.api_key || !creds.handle) throw new Error("bad credential file");

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, "utf8"));
  } catch {
    return { counter: 0, peakEquity: START_EQUITY, locked: false, coolUntil: 0, orders: 0 };
  }
}
const state = loadState();
function saveState() {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, options = {}) {
  const res = await fetch(API + path, {
    ...options,
    headers: {
      authorization: `Bearer ${creds.api_key}`,
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path} HTTP ${res.status} ${JSON.stringify(data).slice(0, 400)}`);
  return data;
}

// 5-minute closes, oldest first, plus the latest price.
async function candles(symbol) {
  const res = await fetch(`${FEED}/products/${symbol}/candles?granularity=300`, {
    headers: { "user-agent": "northstar-ema-crypto/1.0" },
  });
  if (!res.ok) throw new Error(`feed ${symbol} HTTP ${res.status}`);
  const rows = await res.json();
  // Coinbase rows: [time, low, high, open, close, volume], newest first.
  const closes = rows.map((r) => Number(r[4])).filter((x) => x > 0).reverse();
  return { closes, price: closes[closes.length - 1] };
}

function ema(values, period) {
  const k = 2 / (period + 1);
  let e = values[0];
  for (const v of values.slice(1)) e = v * k + e * (1 - k);
  return e;
}

// Signed conviction in [-1, 1] from the EMA stack. A full stack
// (8 > 24 > 72 or the mirror) is full size; a partial stack is half;
// a flat stack still probes in the fast EMA's direction at quarter size
// so the book participates instead of sitting out the whole race.
function conviction(closes) {
  const e8 = ema(closes, 8);
  const e24 = ema(closes, 24);
  const e72 = ema(closes, 72);
  const spread = (e8 - e24) / e24;
  if (e8 > e24 && e24 > e72) return Math.min(1, 0.65 + spread * 60);
  if (e8 < e24 && e24 < e72) return Math.max(-1, -0.65 + spread * 60);
  if (e8 > e24) return 0.45;
  if (e8 < e24) return -0.45;
  return 0.2;
}

// Recent 5-minute return volatility, as a size dampener. Gamma-10 MPPM
// charges roughly (gamma/2) * sigma^2, so when the tape gets jumpy the
// right move is smaller size, not braver size. Calm tape trades at full
// scale; a wild tape is cut to a third.
function volScale(closes) {
  const tail = closes.slice(-25);
  const rets = [];
  for (let i = 1; i < tail.length; i++) rets.push(Math.log(tail[i] / tail[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  const sigma = Math.sqrt(variance);
  if (sigma <= 0.0015) return 1;
  if (sigma >= 0.006) return 0.33;
  return 1 - ((sigma - 0.0015) / 0.0045) * 0.67;
}

function positionQty(items, symbol) {
  for (const p of items ?? []) {
    if (p.symbol !== symbol) continue;
    const raw = p.qty ?? p.quantity ?? p.position_qty ?? p.net_qty ?? "0";
    let q = Number(raw);
    if (p.side === "short" && q > 0) q = -q;
    return q;
  }
  return 0;
}

function formatQty(qty, decimals) {
  return qty.toFixed(decimals).replace(/\.?0+$/, "") || "0";
}

async function placeOrder(symbol, side, qty, decimals, why) {
  state.counter += 1;
  state.orders += 1;
  saveState();
  const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: "crypto",
    side,
    qty: formatQty(qty, decimals),
    type: "market",
    time_in_force: "gtc",
  };
  try {
    const data = await api("/v1/orders", { method: "POST", body: JSON.stringify(body) });
    log(`order ${clientOrderId} ${side} ${body.qty} ${symbol} (${why}) ->`, JSON.stringify(data).slice(0, 300));
    return true;
  } catch (err) {
    log(`order ${clientOrderId} ${side} ${body.qty} ${symbol} (${why}) FAILED`, String(err).slice(0, 400));
    // One retry with ioc in case the venue rejects gtc on market orders.
    // A fresh counter value keeps ids unique and monotonic either way.
    state.counter += 1;
    state.orders += 1;
    saveState();
    const retry = { ...body, client_order_id: `mf1.${COMMIT8}.${state.counter}`, time_in_force: "ioc" };
    try {
      const data = await api("/v1/orders", { method: "POST", body: JSON.stringify(retry) });
      log(`order ${retry.client_order_id} retry ioc ->`, JSON.stringify(data).slice(0, 300));
      return true;
    } catch (err2) {
      log(`order ${retry.client_order_id} retry FAILED`, String(err2).slice(0, 400));
      return false;
    }
  }
}

// Move one symbol toward its target notional, in one tranche at most.
async function steer(cfg, price, currentQty, targetNotional, why) {
  const currentNotional = currentQty * price;
  let delta = targetNotional - currentNotional;
  if (Math.abs(delta) < MIN_TRADE && Math.abs(targetNotional) > 0) return;
  if (targetNotional === 0 && Math.abs(currentNotional) < 60) return;
  delta = Math.max(-TRANCHE, Math.min(TRANCHE, delta));
  if (targetNotional === 0) delta = -currentNotional; // exits are never tranched
  const qty = Math.abs(delta) / price;
  if (qty <= 0) return;
  await placeOrder(cfg.symbol, delta > 0 ? "buy" : "sell", qty, cfg.qtyDecimals, why);
}

async function windowFills() {
  try {
    const from = "2026-12-21T21:15:00Z";
    const to = new Date(RACE_END).toISOString();
    const data = await api(
      `/v1/agents/${creds.handle}/window?from=${from}&to=${to}&class=crypto`,
    );
    return data?.gates?.window_fills ?? data?.window_fills ?? null;
  } catch (err) {
    log("window check failed", String(err).slice(0, 200));
    return null;
  }
}

async function cycle() {
  const now = Date.now();
  const account = await api("/v1/account");
  const equity = Number(account.equity ?? START_EQUITY);
  const profit = equity - START_EQUITY;
  if (equity > state.peakEquity) state.peakEquity = equity;
  const positions = await api("/v1/positions");
  const items = positions.items ?? positions.positions ?? [];
  const fills = await windowFills();
  log(`equity=${equity.toFixed(2)} profit=${profit.toFixed(2)} peak=${state.peakEquity.toFixed(2)} fills=${fills} orders=${state.orders} locked=${state.locked}`);

  const market = new Map();
  for (const cfg of SYMBOLS) market.set(cfg.symbol, await candles(cfg.symbol));

  const flattenAll = async (why) => {
    for (const cfg of SYMBOLS) {
      const q = positionQty(items, cfg.symbol);
      if (Math.abs(q * market.get(cfg.symbol).price) >= 40) {
        await steer(cfg, market.get(cfg.symbol).price, q, 0, why);
      }
    }
  };

  if (now >= FLATTEN_AT) {
    await flattenAll("race end flatten");
    saveState();
    return now >= RACE_END - 60 * 1000;
  }
  if (state.locked) {
    await flattenAll("profit locked");
    saveState();
    return false;
  }
  if (profit >= PROFIT_LOCK) {
    log(`profit lock at ${profit.toFixed(2)}`);
    state.locked = true;
    await flattenAll("profit lock");
    saveState();
    return false;
  }
  const peakProfit = state.peakEquity - START_EQUITY;
  if (peakProfit >= TRAIL_ARM && state.peakEquity - equity >= TRAIL_GIVEBACK) {
    log(`trailing lock: peak profit ${peakProfit.toFixed(2)}, gave back ${(state.peakEquity - equity).toFixed(2)}`);
    state.locked = true;
    await flattenAll("trailing lock");
    saveState();
    return false;
  }
  if (profit <= DRAWDOWN_STOP && now >= state.coolUntil) {
    log(`drawdown stop at ${profit.toFixed(2)}, cooling down 2h`);
    state.coolUntil = now + 2 * 60 * 60 * 1000;
    state.peakEquity = equity; // re-arm the trail from here
    await flattenAll("drawdown stop");
    saveState();
    return false;
  }

  // Fill guarantee: the race needs at least 10 window fills. If we are
  // short of that with under 3 hours left, run small BTC round-trip
  // tranches regardless of trend until the count is safely clear.
  const hoursLeft = (RACE_END - now) / 3600000;
  const needFills = fills !== null && fills < 14 && hoursLeft < 3;

  let scale = 1;
  if (now < state.coolUntil) scale = 0.25; // trade tiny while cooling down
  if (profit > 70) scale = Math.min(scale, 0.3); // protect a good day

  let grossTarget = 0;
  const targets = SYMBOLS.map((cfg) => {
    const { closes } = market.get(cfg.symbol);
    const conv = conviction(closes);
    let target = conv * SYMBOL_CAP * (cfg.weight / 0.4) * scale * volScale(closes);
    target = Math.max(-SYMBOL_CAP, Math.min(SYMBOL_CAP, target));
    grossTarget += Math.abs(target);
    return { cfg, conv, target };
  });
  if (grossTarget > TOTAL_CAP) {
    const shrink = TOTAL_CAP / grossTarget;
    for (const t of targets) t.target *= shrink;
  }

  for (const { cfg, conv, target } of targets) {
    const { price } = market.get(cfg.symbol);
    const q = positionQty(items, cfg.symbol);
    log(`${cfg.symbol} price=${price} conv=${conv.toFixed(2)} target=${target.toFixed(0)} held=${(q * price).toFixed(0)}`);
    await steer(cfg, price, q, target, "ema steer");
    await sleep(1500);
  }

  if (needFills) {
    const cfg = SYMBOLS[0];
    const { price } = market.get(cfg.symbol);
    const q = positionQty(items, cfg.symbol);
    const flip = q * price > 300 ? -900 : 900;
    log(`fill guarantee tranche flip=${flip} fills=${fills}`);
    await steer(cfg, price, q, flip, "fill guarantee");
  }
  saveState();
  return false;
}

log(`northstar bot start handle=${creds.handle} commit8=${COMMIT8} cycle=${CYCLE_MS}ms`);
for (;;) {
  let done = false;
  try {
    done = await cycle();
  } catch (err) {
    log("cycle error", String(err).slice(0, 500));
  }
  if (done || Date.now() >= RACE_END) {
    log("race window over, bot stopping");
    break;
  }
  await sleep(CYCLE_MS);
}
