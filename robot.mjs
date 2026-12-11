// LineCheck public track-record robot, v3 (autonomous engine).
// Runs in GitHub Actions. Every 2 seconds it rebuilds all eight markets (BTC, ETH, SOL, XRP x 5 and 15 min) from Coinbase and
// Polymarket and runs the SAME engine the web page runs (the block between the ENGINE CORE markers is copied word for word).
// There are no fixed check times. A signal is logged the moment it OPENS (that is the row's timestamp), its close time and
// close reason are written when it closes, and its result is filled in from Polymarket when the window ends. Rows are never
// edited after that.
// Files it writes (all public):
//   track-record.json      CONFIRMED signals (tier = CONFIRMED)
//   signals/YYYY-MM-DD.json EARLY and RISKIER signals for that UTC day (tier = EARLY / RISKIER, with the rule name)
//   recent.json            the latest 150 EARLY and RISKIER rows (what the page shows)
//   summary.json           totals per tier, per rule, and the lean accuracy table, computed from every row
// Optional phone alerts: posts to a free ntfy.sh topic (NTFY_TOPIC). Information only: this robot never trades.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { execSync } from "node:child_process";

const COINS = { BTC: "BTC-USD", ETH: "ETH-USD", SOL: "SOL-USD", XRP: "XRP-USD" };
const MARKETS = []; for (const m of [15, 5]) for (const a of Object.keys(COINS)) MARKETS.push([a, m]);
const FILE = "track-record.json", DIR = "signals";
const RUN_MIN = +(process.env.RUN_MINUTES || 340), TICK_MS = 2000, COMMIT_MS = +(process.env.COMMIT_SECONDS || 600) * 1000;
const DRY = process.env.DRY_RUN === "1";
const TOPIC = (process.env.NTFY_TOPIC || "").trim(), PUSH_TEST = process.env.PUSH_TEST_EARLY === "1", SITE = process.env.SITE_URL || "";
const t0 = Date.now();
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UA = { "user-agent": "linecheck-record-robot" };
const getJSON = async (u, opt) => { const r = await fetch(u, { ...(opt || {}), headers: { ...UA, ...(opt?.headers || {}) }, signal: AbortSignal.timeout(8000) }); if (!r.ok) throw new Error(`${r.status} ${u}`); return r.json(); };
const parseList = (v) => { if (Array.isArray(v)) return v; try { return JSON.parse(v || "[]"); } catch (e) { return []; } };
const meta = (x) => { let m = x || {}; if (typeof m === "string") { try { m = JSON.parse(m); } catch (e) { m = {}; } } return m; };
const r2 = (x, d = 2) => x == null || !isFinite(x) ? null : +(+x).toFixed(d);
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");
const winStart = (now, minutes) => Math.floor(now / (minutes * 60)) * minutes * 60;
function smartUp(m1, price, strike, minsLeft) {
  if (!price || !strike || !m1 || m1.length < 61) return null;
  const rows = m1.slice(-241), c = rows.map((r) => r[4]);
  const lr = c.slice(1).map((b, i) => Math.log(b / c[i]));
  const sd = (a) => { const m = a.reduce((s, x) => s + x, 0) / a.length; return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
  const s120 = sd(lr.slice(-120)), s30 = sd(lr.slice(-30));
  let ws = 0, wr = 0; lr.forEach((r, i) => { const w = 0.94 ** (lr.length - 1 - i); ws += w; wr += w * r * r; });
  const sew = Math.sqrt(wr / ws);
  const hl = rows.slice(-60).map((r) => Math.log(r[2] / r[1]) ** 2);
  const spk = Math.sqrt(hl.reduce((s, x) => s + x, 0) / hl.length / (4 * Math.log(2)));
  if (!(s120 > 0 && sew > 0 && spk > 0 && s30 > 0)) return null;
  const last = rows[rows.length - 1], clip = (x, a) => Math.max(-a, Math.min(a, x));
  const sq = Math.sqrt(Math.max(minsLeft, 1 / 60)), sl = Math.sqrt(Math.max(minsLeft, 1)), d = price - strike;
  const z = d / (s120 * price * sq), zew = d / (sew * price * sq), zpk = d / (spk * price * sq);
  const vr = Math.log(Math.max(0.2, Math.min(5, s30 / s120)));
  const pos = last[2] > last[1] ? (last[4] - last[1]) / (last[2] - last[1]) - 0.5 : 0;
  const m1r = lr[lr.length - 1] / s120, m60 = lr.slice(-60).reduce((s, x) => s + x, 0) / (s120 * Math.sqrt(60));
  const x = 1.7802 * clip(zew, 8) + 0.1414 * clip(zpk, 8) + 0.542 * clip(z, 8) * vr
          + (0.1771 * pos - 0.0711 * clip(m1r, 6) - 0.1293 * clip(m60, 6)) / sl - 0.0053;
  return Math.min(0.999, Math.max(0.001, 1 / (1 + Math.exp(-x))));
}
// ===== ENGINE CORE START — shared word for word by the page and the record robot. Change both together. =====
// The engine has no clock. On every tick it rebuilds a snapshot of each of the 8 markets from the live feeds and asks
// every rule "do your conditions hold right now?". A signal OPENS the moment they hold, stays LIVE while they hold,
// and CLOSES (with its reason) the moment they break. A lean flip closes the old signal and opens a new one on the other side.
const BANDS = [["STRONG DOWN", 0, 0.30], ["LEAN DOWN", 0.30, 0.45], ["NEUTRAL", 0.45, 0.55], ["LEAN UP", 0.55, 0.70], ["STRONG UP", 0.70, 1.01]];
const bandOf = (p) => BANDS.find(([, lo, hi]) => p >= lo && p < hi)[0];
const ENGINE = {minEdge: 0.02, minSure: {5: 0.5, 15: 0.75}, maxSpread: 0.02, minNear: 50, maxAgeSec: 5,
  momSec: 120, distFrom: 120, distTo: 60, flowMin: 5, earlyThr: 0.60, defaultFeeRate: 0.05,
  mid: {15: [4, 14], 5: [2, 4.5]}, earlier: {15: [13, 14], 5: [4, 4.5]}, revLevel: 0.85, revCheap: 0.20,
  cooldownSec: 15, maxOpensPerWindow: 4};
// Time-left buckets (min left when a signal opened). The backtest sampled whole minutes inside each bucket.
const BUCKETS = {15: [["13–14", 12.5, 15], ["11–12", 10.5, 12.5], ["9–10", 8.5, 10.5], ["7–8", 6.5, 8.5], ["4–5", 3.5, 5.5]], 5: [["4–4.5", 3.5, 5], ["3–4", 2.5, 3.5], ["2–3", 1.5, 2.5]]};
const bucketOf = (minutes, left) => { const b = (BUCKETS[minutes] || []).find(([, lo, hi]) => left >= lo && left < hi); return b ? b[0] : `${Math.max(0, Math.round(left))} min (no bucket)`; };
// One side of one market: price, model chance, fee, EV after fee, and whether it can be filled.
function sideCalc(book, sure, rate) {
  const a = book?.ask ?? null, b = book?.bid ?? null, spread = a != null && b != null ? a - b : null, near = book?.near ?? 0;
  const thin = a == null || b == null || spread > ENGINE.maxSpread + 1e-9 || near < ENGINE.minNear, fe = a == null ? null : rate * a * (1 - a);
  return {a, b, spread, near, thin, fe, sure, ev: a == null || sure == null ? null : sure - a - fe, askSize: book?.askSize ?? null};
}
// The gate every rule has to pass before it may fire live: positive edge after fees, positive in BOTH halves of the
// days with 30+ windows in each, and t >= 3 (many rules are tried, so a weaker t could be luck).
const gatePass = (r) => !!r && r.edge > 0 && r.e1 > 0 && r.e2 > 0 && r.n1 >= 30 && r.n2 >= 30 && r.t >= 3;
// [label, ok, reason it closes]
function earlyConds(x, side, thr) {
  const up = side === "UP", s = up ? x.U : x.D;
  return [["fresh data", x.fresh, "stale data (over 5 s)"],
    ["lean on this side", s.sure != null && s.sure >= 0.5, "lean flipped"],
    [`model ≥${Math.round(thr * 100)}%`, s.sure != null && s.sure >= thr, `model fell below ${Math.round(thr * 100)}%`],
    ["momentum", x.mom != null && (up ? x.mom > 0 : x.mom < 0), "momentum turned"],
    ["order flow", x.flow != null && (up ? x.flow > 0 : x.flow < 0), "order flow turned"],
    [up ? "distance growing" : "distance shrinking", x.dPrev != null && (up ? x.dNow > x.dPrev : x.dNow < x.dPrev), up ? "distance stopped growing" : "distance stopped shrinking"],
    ["EV > 0", s.ev != null && s.ev > 0, "EV went ≤ 0"],
    ["fillable", !s.thin, "market went thin"]];
}
// Part B: a position stays open while EV > 0, data fresh, not thin, lean unchanged; the window end closes everything.
function rideConds(x, side) {
  const s = side === "UP" ? x.U : x.D;
  return [["fresh data", x.fresh, "stale data (over 5 s)"], ["lean on this side", s.sure != null && s.sure >= 0.5, "lean flipped"],
    ["EV > 0", s.ev != null && s.ev > 0, "EV went ≤ 0"], ["fillable", !s.thin, "market went thin"]];
}
const inRange = (rg, x) => !rg || (x.left >= rg[x.minutes][0] && x.left <= rg[x.minutes][1]);
const RULES = [
  {id: "CONFIRMED", tier: "CONFIRMED", name: "Confirmed", always: true,
    open: (x, side) => { const s = side === "UP" ? x.U : x.D;
      return [["fresh data", x.fresh, ""], ["edge ≥ +2¢ after fee", s.ev != null && s.ev >= ENGINE.minEdge - 1e-9, ""],
        [`model ≥${Math.round(ENGINE.minSure[x.minutes] * 100)}%`, s.sure != null && s.sure >= ENGINE.minSure[x.minutes] && s.sure >= 0.5, ""], ["fillable", !s.thin, ""]]; },
    keep: rideConds},
  {id: "EARLY", tier: "EARLY", name: "EARLY (4 trigger rules, model ≥60%)", range: ENGINE.mid, bt: "EARLY (as built)",
    open: (x, side) => earlyConds(x, side, ENGINE.earlyThr), keep: (x, side) => earlyConds(x, side, ENGINE.earlyThr)},
  {id: "earlier", tier: "RISKIER", name: "Earlier entry (13–14 / 4–4.5 min left)", range: ENGINE.earlier, bt: "Earlier entry",
    open: (x, side) => earlyConds(x, side, ENGINE.earlyThr), keep: rideConds},
  {id: "low55", tier: "RISKIER", name: "Lower threshold (model ≥55%)", range: ENGINE.mid, bt: "Lower threshold 55%",
    open: (x, side) => earlyConds(x, side, 0.55), keep: rideConds},
  {id: "strong70", tier: "RISKIER", name: "STRONG band only (model ≥70%)", range: ENGINE.mid, bt: "STRONG band only (70%+)",
    open: (x, side) => earlyConds(x, side, 0.70), keep: rideConds},
  {id: "reversal", tier: "RISKIER", name: "Reversal (fade an 85¢+ favorite)", range: ENGINE.mid, bt: "Reversal / counter-trend", verify: true,
    open: (x, side) => { const up = side === "UP", s = up ? x.U : x.D, o = up ? x.D : x.U;
      return [["fresh data", x.fresh, ""], [`other side ≥${Math.round(ENGINE.revLevel * 100)}¢`, o.a != null && o.a >= ENGINE.revLevel, ""],
        [`this side ≤${Math.round(ENGINE.revCheap * 100)}¢`, s.a != null && s.a <= ENGINE.revCheap, ""],
        ["momentum against the favorite", x.mom != null && (up ? x.mom > 0 : x.mom < 0), ""], ["fillable", !s.thin, ""]]; },
    keep: (x, side) => { const s = side === "UP" ? x.U : x.D; return [["fresh data", x.fresh, "stale data (over 5 s)"], ["fillable", !s.thin, "market went thin"]]; }},
];
// Rows in the "Riskier rules" table that are not signals of their own: they change how the signals above are sized or exited.
const RULE_NOTES = [{id: "evscaled", name: "EV-scaled stake (2x STRONG / 1x LEAN)", bt: "EV-scaled stake (2x STRONG / 1x LEAN)", verify: true},
  {id: "trend", name: "Trend-riding (exit on flip / EV ≤ 0)", bt: "Trend-riding (exit on flip / EV ≤ 0)"}];
// One tick for one market. st = {open: {}, all: [], last: {}, count: {}}; isLive(rule) says whether a rule passed the gate.
// Returns the events of this tick: [{type: "open"|"close", sig}].
function engineStep(st, x, isLive) {
  const ev = [], now = x.now, k0 = `${x.asset}|${x.minutes}`;
  const live = (sig, s) => { sig.cur = s.b; sig.ask = s.a; sig.sureNow = s.sure; sig.evNow = s.ev; if (x.ps != null) sig.bandNow = bandOf(x.ps);
    sig.pnl = s.b == null ? null : s.b - x.rate * s.b * (1 - s.b) - (sig.entry + sig.entryFee); sig.lastAt = now; sig.leftNow = x.left; };
  const close = (sig, reason, s) => { if (s) live(sig, s); sig.status = "CLOSED"; sig.closeAt = now; sig.reason = reason; sig.leftClose = Math.max(0, x.left);
    sig.exitBid = sig.cur; sig.pnlExit = sig.pnl; delete st.open[sig.key]; st.last[`${sig.key}|${sig.side}`] = now; ev.push({type: "close", sig}); };
  for (const R of RULES) {
    const key = `${k0}|${R.id}`, o = st.open[key];
    let flippedFrom = null;
    if (o) {
      if (o.slug !== x.slug || now >= o.end) close(o, "window ended");
      else if (!x.ok) close(o, x.fresh ? "price data missing" : "stale data (over 5 s)");
      else { const s = o.side === "UP" ? x.U : x.D, bad = R.keep(x, o.side).find((c) => !c[1]);
        if (bad) { close(o, bad[2], s); if (bad[2] === "lean flipped") flippedFrom = o; } else live(o, s); }
    }
    if (st.open[key] || !x.ok || now >= x.end || !inRange(R.range, x)) continue;
    for (const side of ["UP", "DOWN"]) {
      if (flippedFrom && flippedFrom.side === side) continue;
      const ck = `${key}|${side}`, wk = `${key}|${x.slug}`;
      if (!flippedFrom && now - (st.last[ck] || -1e9) < ENGINE.cooldownSec) continue;
      if ((st.count[wk] || 0) >= ENGINE.maxOpensPerWindow) continue;
      if (R.open(x, side).some((c) => !c[1])) continue;
      const s = side === "UP" ? x.U : x.D, sig = {id: `${x.slug}|${R.id}|${side}|${Math.round(now)}`, key, tier: R.tier, rule: R.id, ruleName: R.name,
        test: !isLive(R.id), asset: x.asset, minutes: x.minutes, slug: x.slug, url: x.url, start: x.start, end: x.end, side, status: "LIVE",
        band: bandOf(x.ps), openAt: now, leftOpen: x.left, bucket: bucketOf(x.minutes, x.left), entry: s.a, entryFee: s.fe, sureOpen: s.sure, evOpen: s.ev,
        payout: 1 / s.a, rate: x.rate, rateLive: x.rateLive, price: x.price, strike: x.strike, exact: x.exact, near: s.near, spread: s.spread, askSize: s.askSize, bid: s.b,
        ps: x.ps, mom: x.mom, flow: x.flow, dPrev: x.dPrev, flipOf: flippedFrom ? flippedFrom.id : null, out: null};
      live(sig, s); st.open[key] = sig; st.all.push(sig); st.count[wk] = (st.count[wk] || 0) + 1; ev.push({type: "open", sig});
      break;
    }
  }
  return ev;
}
// The snapshot every rule reads. hist = [[t, price], ...] (oldest first); closed = closed 1-minute candles [t, low, high, open, close, vol].
function snapshot(o) {
  const {asset, minutes, start, end, now, price, strike, closed, ps, upBook, dnBook, rate, cbAge, pmAge, hist} = o;
  const left = (end - now) / 60, fresh = cbAge != null && cbAge <= ENGINE.maxAgeSec && pmAge != null && pmAge <= ENGINE.maxAgeSec;
  const priceAt = (T) => { if (hist && hist.length && hist[0][0] <= T) { let p = null; for (const h of hist) { if (h[0] <= T) p = h[1]; else break; } return p; }
    for (let i = closed.length - 1; i >= 0; i--) if (closed[i][0] + 60 <= T) return closed[i][4]; return null; };
  const p2 = priceAt(now - ENGINE.momSec), mom = p2 == null || price == null ? null : price - p2;
  const a = priceAt(now - ENGINE.distFrom), b = priceAt(now - ENGINE.distTo), dPrev = a == null || b == null || !strike ? null : (a + b) / 2 - strike;
  const nowB = Math.floor(now / 60) * 60, last5 = closed.filter((r) => r[0] + 60 <= nowB).slice(-ENGINE.flowMin);
  const flow = last5.length ? last5.reduce((s, r) => s + Math.sign(r[4] - r[3]) * r[5], 0) : null;
  const U = sideCalc(upBook, ps, rate), D = sideCalc(dnBook, ps == null ? null : 1 - ps, rate);
  return {...o, left, fresh, mom, flow, dNow: price != null && strike ? price - strike : null, dPrev, U, D, ok: ps != null && price != null && !!strike};
}
// Close what is still open on a market whose window has ended (used when the next window isn't loaded yet).
function engineExpire(st, key, now) {
  const ev = []; for (const R of RULES) { const o = st.open[`${key}|${R.id}`];
    if (o && now >= o.end) { o.status = "CLOSED"; o.closeAt = now; o.reason = "window ended"; o.leftClose = 0; o.exitBid = o.cur; o.pnlExit = o.pnl; delete st.open[o.key]; ev.push({type: "close", sig: o}); } }
  return ev;
}
// Summary of public-log rows, per tier, per rule and per lean band x time-left bucket. Same numbers on the page and in the robot.
// Halves split the days in two (first half of the dates vs second half). t = mean / (sd / sqrt(n)) of the per-share P&L.
function statsOf(rows) {
  const done = rows.filter((r) => r.outcome === "won" || r.outcome === "lost"), pnl = done.map((r) => +r.pnl_pretend_1usd_after_fee || 0);
  const n = done.length, wins = done.filter((r) => r.outcome === "won").length, sum = pnl.reduce((a, b) => a + b, 0), mean = n ? sum / n : 0;
  const sd = n > 1 ? Math.sqrt(pnl.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : 0;
  const days = [...new Set(done.map((r) => String(r.timestamp_utc).slice(0, 10)))].sort(), cut = days[Math.floor(days.length / 2)];
  const h1 = done.filter((r) => days.length > 1 && String(r.timestamp_utc).slice(0, 10) < cut), h2 = done.filter((r) => !(days.length > 1 && String(r.timestamp_utc).slice(0, 10) < cut));
  const avg = (a) => a.length ? a.reduce((s, r) => s + (+r.pnl_pretend_1usd_after_fee || 0), 0) / a.length : 0;
  return {logged: rows.length, n, wins, finish: n ? wins / n : null, pnl: sum, edge: mean, n1: h1.length, n2: h2.length, e1: avg(h1), e2: avg(h2),
    t: n > 1 && sd > 0 ? mean / (sd / Math.sqrt(n)) : 0, payout: rows.length ? rows.reduce((a, r) => a + (+r.payout_multiplier || 100 / r.market_price_cents || 0), 0) / rows.length : null,
    days: days.length ? [days[0], days[days.length - 1]] : null};
}
function summarize(rows) {
  const tierOf = (r) => r.tier || "CONFIRMED", out = {tiers: {}, rules: {}, lean: {}};
  for (const t of ["CONFIRMED", "EARLY", "RISKIER"]) out.tiers[t] = statsOf(rows.filter((r) => tierOf(r) === t));
  for (const id of [...new Set(rows.map((r) => r.rule).filter(Boolean))]) out.rules[id] = statsOf(rows.filter((r) => r.rule === id));
  for (const r of rows.filter((r) => tierOf(r) === "EARLY" && (r.outcome === "won" || r.outcome === "lost") && r.lean_band)) {
    const k = `${r.window_minutes}|${r.open_bucket || bucketOf(r.window_minutes, +r.minutes_left)}|${r.lean_band}`, c = out.lean[k] ||= [0, 0];
    c[0]++; if (r.outcome === "won") c[1]++; }
  return out;
}
// ===== ENGINE CORE END =====

// Backtest numbers (same file as the page): a rule fires live only if it passes the gate here or in the live log.
const RB = {"cb":{"5":{"2–3":{"LEAN DOWN":[4338,0.6196],"LEAN UP":[4187,0.6382],"NEUTRAL":[2649,0.5198],"STRONG DOWN":[14206,0.8794],"STRONG UP":[13317,0.8752]},"3–4":{"LEAN DOWN":[6039,0.6145],"LEAN UP":[5877,0.6289],"NEUTRAL":[3932,0.5341],"STRONG DOWN":[11849,0.8318],"STRONG UP":[11000,0.8295]},"4–4.5":{"LEAN DOWN":[9043,0.6253],"LEAN UP":[8602,0.6146],"NEUTRAL":[6381,0.528],"STRONG DOWN":[7702,0.7775],"STRONG UP":[6969,0.7838]}},"15":{"11–12":{"LEAN DOWN":[5523,0.6035],"LEAN UP":[5337,0.5921],"NEUTRAL":[3534,0.5249],"STRONG DOWN":[5795,0.7883],"STRONG UP":[5605,0.7541]},"13–14":{"LEAN DOWN":[7174,0.6157],"LEAN UP":[6936,0.5947],"NEUTRAL":[5867,0.5245],"STRONG DOWN":[3138,0.7419],"STRONG UP":[2679,0.7242]},"4–5":{"LEAN DOWN":[2404,0.6177],"LEAN UP":[2309,0.6016],"NEUTRAL":[1474,0.5237],"STRONG DOWN":[10250,0.8936],"STRONG UP":[9357,0.8987]},"7–8":{"LEAN DOWN":[3487,0.6272],"LEAN UP":[3509,0.5899],"NEUTRAL":[2128,0.5258],"STRONG DOWN":[8607,0.8449],"STRONG UP":[8063,0.8451]},"9–10":{"LEAN DOWN":[4365,0.6197],"LEAN UP":[4311,0.5808],"NEUTRAL":[2744,0.5204],"STRONG DOWN":[7381,0.8059],"STRONG UP":[6993,0.8012]}}},"pm":{"11–12":{"LEAN DOWN":[1545,0.6214,0.6113,-0.0054],"LEAN UP":[1487,0.5582,0.6162,-0.0733],"NEUTRAL":[1106,0.5226,0.5262,-0.0194],"STRONG DOWN":[1191,0.7523,0.7612,-0.0231],"STRONG UP":[1139,0.7322,0.7708,-0.0523]},"13–14":{"LEAN DOWN":[1623,0.5613,0.5813,-0.0359],"LEAN UP":[1192,0.5327,0.5948,-0.0772],"NEUTRAL":[2647,0.5047,0.5218,-0.0327],"STRONG DOWN":[265,0.7245,0.7286,-0.0187],"STRONG UP":[250,0.728,0.7415,-0.0276]},"4–5":{"LEAN DOWN":[684,0.617,0.6311,-0.0294],"LEAN UP":[697,0.6341,0.639,-0.0199],"NEUTRAL":[432,0.5231,0.5295,-0.0217],"STRONG DOWN":[1928,0.846,0.8509,-0.0177],"STRONG UP":[1531,0.8485,0.8457,-0.01]},"7–8":{"LEAN DOWN":[1020,0.6127,0.628,-0.0305],"LEAN UP":[981,0.5708,0.6242,-0.0685],"NEUTRAL":[629,0.5628,0.5244,0.0228],"STRONG DOWN":[1813,0.8191,0.8197,-0.014],"STRONG UP":[1596,0.8221,0.8225,-0.0135]},"9–10":{"LEAN DOWN":[1215,0.6337,0.6166,0.0019],"LEAN UP":[1211,0.5797,0.6181,-0.0535],"NEUTRAL":[829,0.4946,0.5225,-0.0436],"STRONG DOWN":[1626,0.7977,0.7899,-0.0061],"STRONG UP":[1503,0.7698,0.796,-0.0398]}},"rules":[{"rule":"EARLY (as built)","desc":"four rules + EV > 0, model ≥60%, first moment 4–14 min left, hold to end","n":2636,"finish":0.6555,"edge":-0.0351,"n1":1292,"n2":1344,"e1":-0.0316,"e2":-0.0385,"t":-3.94,"live":false},{"rule":"Earlier entry","desc":"same rules, only 13–14 min left (15-min; no 5-min history)","n":634,"finish":0.5599,"edge":-0.0797,"n1":297,"n2":337,"e1":-0.1073,"e2":-0.0553,"t":-4.15,"live":false},{"rule":"Lower threshold 55%","desc":"same rules, model ≥55%","n":2806,"finish":0.6226,"edge":-0.0337,"n1":1384,"n2":1422,"e1":-0.0311,"e2":-0.0362,"t":-3.83,"live":false},{"rule":"STRONG band only (70%+)","desc":"same rules, model ≥70%","n":2158,"finish":0.7229,"edge":-0.0307,"n1":1050,"n2":1108,"e1":-0.0304,"e2":-0.031,"t":-3.28,"live":false},{"rule":"Reversal / counter-trend","desc":"crowd pays ≥85¢ for a side while the price moves against it → buy the cheap side (best of 85/90/95¢)","n":1012,"finish":0.0751,"edge":-0.0192,"n1":513,"n2":499,"e1":-0.021,"e2":-0.0174,"t":-2.38,"live":false,"level":0.85},{"rule":"EV-scaled stake (2x STRONG / 1x LEAN)","desc":"EARLY entries, stake doubled on STRONG leans","n":2636,"finish":0.6555,"edge":-0.0493,"n1":1292,"n2":1344,"e1":-0.0439,"e2":-0.0544,"t":-3.49,"live":false},{"rule":"Trend-riding (exit on flip / EV ≤ 0)","desc":"EARLY entries, sold early when the lean flips or EV drops to 0, else held","n":2636,"finish":0.4788,"edge":-0.0242,"n1":1292,"n2":1344,"e1":-0.0234,"e2":-0.025,"t":-6.69,"live":false}],"meta":{"pm_windows":3456,"days":12.0}};

// ---------- files (one row per line, so the git history stays small) ----------
const readJ = (f, d) => { try { return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : d; } catch (e) { log("bad file", f, e.message); return d; } };
const writeRows = (f, rows) => writeFileSync(f, "[\n" + rows.map((r) => JSON.stringify(r)).join(",\n") + "\n]\n");
const dayFile = (iso) => `${DIR}/${iso.slice(0, 10)}.json`;
const DB = { conf: readJ(FILE, []), days: {}, dirty: new Set() };
const dayRows = (f) => DB.days[f] ||= readJ(f, []);
function allRows() { const days = existsSync(DIR) ? readdirSync(DIR).filter((f) => /^\d{4}-\d\d-\d\d\.json$/.test(f)).map((f) => `${DIR}/${f}`) : [];
  return DB.conf.concat(...days.map(dayRows)); }
function rowsFor(sigRow) { if (sigRow.tier === "CONFIRMED") return [FILE, DB.conf]; const f = dayFile(sigRow.timestamp_utc); return [f, dayRows(f)]; }
function saveAll(msg) {
  if (!DB.dirty.size) return;
  if (!existsSync(DIR)) mkdirSync(DIR);
  if (!existsSync(`${DIR}/README.md`)) writeFileSync(`${DIR}/README.md`, "EARLY and RISKIER signals, one file per UTC day (timestamp = when the signal opened). Written by the robot; rows are never edited after the result is filled in.\n");
  for (const f of DB.dirty) writeRows(f, f === FILE ? DB.conf : DB.days[f]);
  const all = allRows(), nonC = all.filter((r) => r.tier && r.tier !== "CONFIRMED").sort((a, b) => a.timestamp_utc < b.timestamp_utc ? -1 : 1);
  writeRows("recent.json", nonC.slice(-150));
  const sum = summarize(all); sum.updated_utc = iso(Date.now()); sum.day_files = existsSync(DIR) ? readdirSync(DIR).filter((f) => f.endsWith(".json")).sort() : [];
  writeFileSync("summary.json", JSON.stringify(sum) + "\n");
  DB.dirty.clear();
  if (DRY) { log("DRY commit:", msg); return; }
  for (let i = 0; i < 4; i++) {
    try { execSync(`git add -A ${FILE} recent.json summary.json ${DIR} && (git diff --cached --quiet || git commit -q -m ${JSON.stringify(msg)})`, { stdio: "inherit", shell: "/bin/bash" });
      execSync("git pull -q --rebase -X theirs && git push -q", { stdio: "inherit" }); return; }
    catch (e) { log("push failed, retrying", e.message); try { execSync("git rebase --abort", { stdio: "ignore" }); } catch (_) {} execSync("sleep 3"); }
  }
}
async function push(title, body, tags, url) {
  if (!TOPIC || DRY) return;
  try { await fetch(`https://ntfy.sh/${encodeURIComponent(TOPIC)}`, { method: "POST", body, headers: { Title: title, Tags: tags, ...(url ? { Click: url } : {}) } }); }
  catch (e) { log("push failed", e.message); }
}

// ---------- live data: Coinbase prices and candles, Polymarket markets and books ----------
const MK = {}, PX = {}, CBAT = {}, HIST = {}, M1 = {}, BOOKS = {}; let PMAT = 0;
async function find(asset, minutes) {
  const key = `${asset}|${minutes}`, start = winStart(Date.now() / 1000, minutes), slug = `${asset.toLowerCase()}-updown-${minutes}m-${start}`, old = MK[key];
  if (old && old.slug === slug && (old.exact || Date.now() - old.at < (old.missing ? 5000 : 30000))) return;
  const mk = old && old.slug === slug ? old : { slug, start, end: start + minutes * 60 }; MK[key] = mk; mk.at = Date.now();
  try {
    const ev = (await getJSON(`https://gamma-api.polymarket.com/events?slug=${slug}`))[0], m = ev?.markets?.[0];
    if (!m) { mk.missing = true; return; }
    const outs = parseList(m.outcomes).map((o) => String(o).toLowerCase()), tokens = parseList(m.clobTokenIds), iu = Math.max(0, outs.indexOf("up"));
    let ptb = +meta(ev.eventMetadata || m.eventMetadata).priceToBeat || null;
    if (!ptb) { try { const pe = (await getJSON(`https://gamma-api.polymarket.com/events?slug=${asset.toLowerCase()}-updown-${minutes}m-${start - minutes * 60}`))[0];
      ptb = +meta(pe?.eventMetadata || pe?.markets?.[0]?.eventMetadata).finalPrice || null; } catch (e) {} }
    const fr = m.feeSchedule?.rate ?? ev.feeSchedule?.rate;
    Object.assign(mk, { missing: false, up: tokens[iu], down: tokens[1 - iu], strike: ptb, exact: !!ptb, url: `https://polymarket.com/event/${slug}`,
      feeRate: fr != null && fr !== "" && +fr >= 0 ? +fr : null });
  } catch (e) { mk.missing = true; log("find failed", slug, e.message); }
}
async function candles(asset) {
  try { const rows = await getJSON(`https://api.exchange.coinbase.com/products/${COINS[asset]}/candles?granularity=60`);
    if (Array.isArray(rows)) M1[asset] = rows.map((r) => r.slice(0, 6).map(Number)).sort((a, b) => a[0] - b[0]); } catch (e) { log("candles failed", asset, e.message); }
}
async function prices() {
  await Promise.all(Object.keys(COINS).map(async (a) => { try { const t = await getJSON(`https://api.exchange.coinbase.com/products/${COINS[a]}/ticker`);
    if (+t.price > 0) { PX[a] = +t.price; CBAT[a] = Date.now(); } } catch (e) {} }));
}
function bookSide(b) {
  const bids = (b?.bids || []).map((l) => [+l.price, +l.size]).filter((l) => l[1] > 0).sort((a, c) => c[0] - a[0]);
  const asks = (b?.asks || []).map((l) => [+l.price, +l.size]).filter((l) => l[1] > 0).sort((a, c) => a[0] - c[0]);
  const bid = bids[0]?.[0] ?? null;
  return { bid, ask: asks[0]?.[0] ?? null, askSize: asks[0]?.[1] ?? 0, near: bid == null ? 0 : bids.filter((l) => l[0] >= bid - 0.05 - 1e-9).reduce((a, l) => a + l[0] * l[1], 0) };
}
async function books() {
  const ids = MARKETS.flatMap(([a, m]) => { const k = MK[`${a}|${m}`]; return k && k.up ? [k.up, k.down] : []; }); if (!ids.length) return;
  try { const out = await getJSON("https://clob.polymarket.com/books", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ids.map((token_id) => ({ token_id }))) });
    for (const b of out || []) BOOKS[b.asset_id] = bookSide(b); PMAT = Date.now(); }
  catch (e) { log("books failed", e.message);   // fall back to one request per book
    try { await Promise.all(ids.map(async (id) => { BOOKS[id] = bookSide(await getJSON(`https://clob.polymarket.com/book?token_id=${id}`)); })); PMAT = Date.now(); } catch (e2) {} }
}

// ---------- rows ----------
const ST = { open: {}, all: [], last: {}, count: {} }, ROW = {}, LASTX = {};
const ruleById = (id) => RULES.find((r) => r.id === id);
let LIVESUM = summarize(allRows());
const isLive = (id) => id === "CONFIRMED" || gatePass(RB.rules.find((r) => r.rule === ruleById(id)?.bt)) || gatePass(LIVESUM.rules[id]);
function openRow(s) {
  return { timestamp_utc: iso(s.openAt * 1000), coin: s.asset, window_minutes: s.minutes, direction: s.side,
    model_pct: r2(s.sureOpen * 100, 1), market_price_cents: r2(s.entry * 100, 1), fee_cents_per_share: r2(s.entryFee * 100, 3),
    edge_cents_after_fee: r2(s.evOpen * 100, 2), line_price: s.strike, distance_to_line: r2(s.price - s.strike, 6),
    fillable_usd_within_5c: r2(s.near, 0), spread_cents: r2(s.spread * 100, 1), outcome: "pending", pnl_pretend_1usd_after_fee: null,
    polymarket_url: s.url,
    tier: s.tier, rule: s.rule, rule_name: s.ruleName, test_alarm: !!s.test, lean_band: s.band, open_bucket: s.bucket, minutes_left: r2(s.leftOpen, 2),
    model_up_pct: r2(s.ps * 100, 1), fee_rate: s.rate, fee_rate_source: s.rateLive ? "live" : "default 0.05", payout_multiplier: r2(s.payout, 2),
    shares_at_ask: r2(s.askSize, 0), bid_cents: r2(s.bid * 100, 1), line_exact: !!s.exact,
    momentum_120s: r2(s.mom, 6), flow_5m_updown_volume: r2(s.flow, 4), distance_60_120s_ago: r2(s.dPrev, 6),
    close_time_utc: null, close_reason: null, minutes_left_at_close: null, exit_bid_cents: null, pnl_if_sold_at_close: null, flip_of: s.flipOf,
    window_end_utc: iso(s.end * 1000), slug: s.slug, signal_id: s.id };
}
function onEvent(e) {
  const s = e.sig;
  if (e.type === "open") {
    const row = openRow(s), [f, rows] = rowsFor(row); rows.push(row); ROW[s.id] = row; DB.dirty.add(f);
    log("OPEN", s.tier, s.rule, s.asset, s.minutes, s.side, `${s.leftOpen.toFixed(2)} left`, `ask ${row.market_price_cents}`, `EV ${row.edge_cents_after_fee}`, s.test ? "TEST" : "");
    const url = SITE ? `${SITE}#${s.asset.toLowerCase()}-${s.minutes}` : "";
    if (s.tier === "CONFIRMED") push(`CONFIRMED ${s.side} · ${s.asset} ${s.minutes}-min`, `Model ${row.model_pct}% · ask ${row.market_price_cents}¢ · edge ${row.edge_cents_after_fee}¢ after fee · ${row.payout_multiplier}x · ${row.minutes_left} min left. Info only.`, "white_check_mark", url);
    else if (!s.test || PUSH_TEST) push(`${s.tier === "EARLY" ? "EARLY" : "RISKIER · " + s.ruleName} ${s.side}${s.test ? " (TEST, unproven)" : ""} · ${s.asset} ${s.minutes}-min`,
      `Lean forming: ${s.band}, model ${row.model_pct}% ${s.side}, market ${row.market_price_cents}¢, EV ${row.edge_cents_after_fee}¢ after fee, ${row.payout_multiplier}x, ${row.minutes_left} min left. Lean, not a guarantee. Info only.`, "warning", url);
  } else {
    const row = ROW[s.id]; if (!row) return;
    Object.assign(row, { close_time_utc: iso(s.closeAt * 1000), close_reason: s.reason, minutes_left_at_close: r2(s.leftClose, 2), exit_bid_cents: r2(s.exitBid * 100, 1),
      pnl_if_sold_at_close: s.exitBid == null ? null : r2(s.exitBid - s.rate * s.exitBid * (1 - s.exitBid) - s.entry - s.entryFee, 4) });
    DB.dirty.add(rowsFor(row)[0]); log("CLOSE", s.tier, s.rule, s.asset, s.minutes, s.side, s.reason);
  }
}
// Rows left open by an earlier run: closed when that run stopped (we can't know what happened in between).
function closeOrphans() {
  for (const r of allRows()) if (r.signal_id && !r.close_time_utc && r.outcome === "pending") {
    const end = Date.parse(r.window_end_utc); r.close_time_utc = iso(Math.min(Date.now(), end)); r.close_reason = Date.now() >= end ? "window ended" : "robot restarted";
    r.minutes_left_at_close = r2(Math.max(0, (end - Date.now()) / 60000), 2); DB.dirty.add(rowsFor(r)[0]); }
}
const RES = {};
async function result(slug) {
  if (RES[slug]) return RES[slug];
  const m = (await getJSON(`https://gamma-api.polymarket.com/events?slug=${slug}`))[0]?.markets?.[0]; if (!m || !m.closed) return null;
  const o = parseList(m.outcomes).map((x) => String(x).toLowerCase()), pr = parseList(m.outcomePrices).map(Number), pu = pr[o.indexOf("up")];
  return RES[slug] = pu >= 0.99 ? "UP" : pu <= 0.01 ? "DOWN" : pr.every((x) => Math.abs(x - 0.5) < 0.01) ? "VOID" : null;
}
async function settle() {
  const now = Date.now(); let n = 0;
  const todo = allRows().filter((r) => r.outcome === "pending" && now > Date.parse(r.window_end_utc) + 30000), slugs = [...new Set(todo.map((r) => r.slug))].slice(0, 15);
  for (const slug of slugs) { try { const w = await result(slug); if (w == null) continue;
    for (const r of todo.filter((x) => x.slug === slug)) {
      if (w === "VOID") { r.outcome = "void"; r.pnl_pretend_1usd_after_fee = 0; }
      else { const won = w === r.direction, p = r.market_price_cents / 100, fe = r.fee_cents_per_share / 100; r.outcome = won ? "won" : "lost"; r.pnl_pretend_1usd_after_fee = r2((won ? 1 - p : -p) - fe, 4); }
      DB.dirty.add(rowsFor(r)[0]); n++; } } catch (e) { log("settle error", slug, e.message); } }
  return n;
}

// ---------- one tick: every market through the engine ----------
function tick() {
  const nowMs = Date.now(), now = nowMs / 1000, ev = [];
  for (const a of Object.keys(COINS)) if (PX[a]) { const h = HIST[a] ||= []; h.push([now, PX[a]]); while (h.length && h[0][0] < now - 200) h.shift(); }
  for (const [asset, minutes] of MARKETS) {
    const key = `${asset}|${minutes}`, mk = MK[key];
    if (!mk || mk.missing || !mk.up) { ev.push(...engineExpire(ST, key, now)); continue; }
    const closed = (M1[asset] || []).filter((r) => r[0] + 60 <= now), price = PX[asset] ?? closed[closed.length - 1]?.[4] ?? null;
    let strike = mk.strike; if (!strike) { const c = (M1[asset] || []).find((r) => Math.abs(r[0] - (mk.start - 60)) < 1); strike = c ? (c[1] + c[2] + c[4]) / 3 : null; }
    const left = (mk.end - now) / 60, ps = smartUp(closed, price, strike, Math.max(left, 0)), rateLive = mk.feeRate != null;
    const x = snapshot({ key, asset, minutes, slug: mk.slug, url: mk.url, start: mk.start, end: mk.end, now, price, strike, exact: !!mk.exact, closed, ps,
      upBook: BOOKS[mk.up], dnBook: BOOKS[mk.down], rate: rateLive ? mk.feeRate : ENGINE.defaultFeeRate, rateLive,
      cbAge: CBAT[asset] ? (nowMs - CBAT[asset]) / 1000 : null, pmAge: PMAT ? (nowMs - PMAT) / 1000 : null, hist: HIST[asset] });
    LASTX[key] = x; ev.push(...engineStep(ST, x, isLive));
  }
  ev.forEach(onEvent);
  return ev.length;
}
async function main() {
  log("robot v3 start", DB.conf.length, "confirmed rows", TOPIC ? "push on" : "push off", DRY ? "DRY RUN" : "");
  closeOrphans();
  await Promise.all(Object.keys(COINS).map(candles));
  let lastMin = -1, lastSettle = 0, lastCommit = Date.now(), n = 0;
  while ((Date.now() - t0) / 60000 < RUN_MIN) {
    const ts = Date.now(), min = Math.floor(ts / 60000);
    if (min !== lastMin && ts % 60000 > 2500) { lastMin = min; Object.keys(COINS).forEach(candles); }   // just after each minute closes
    await Promise.all(MARKETS.map(([a, m]) => find(a, m)));
    await Promise.all([prices(), books()]);
    n += tick();
    if (Date.now() - lastSettle > 30000) { lastSettle = Date.now(); const s = await settle(); if (s) log("settled", s); }
    if (Date.now() - lastCommit > COMMIT_MS) { lastCommit = Date.now(); LIVESUM = summarize(allRows()); saveAll(`Signals: ${n} event(s) since last save`); n = 0; }
    await sleep(Math.max(200, TICK_MS - (Date.now() - ts)));
  }
  for (const k of Object.keys(ST.open)) { const s = ST.open[k]; onEvent({ type: "close", sig: Object.assign(s, { status: "CLOSED", closeAt: Date.now() / 1000, reason: "robot run ended", leftClose: Math.max(0, (s.end - Date.now() / 1000) / 60), exitBid: s.cur }) }); }
  await settle(); saveAll("Signals: end of run"); log("robot done");
}
if (process.env.ROBOT_TEST !== "1") main();
export { LASTX, tick, onEvent, settle, saveAll, DB, ST, MK, PX, CBAT, M1, BOOKS, summarize, find, books, prices, candles };
export const setPM = (t) => { PMAT = t; };
