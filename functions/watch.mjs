// M15 实时看盘：分钟级「方向倾向」评分（纯函数，无网络、无数据库）
//
// 定位与边界（必须诚实）：
// - 这里给的**不是**未来价格预测，而是「此刻按公开量价结构看，短周期更偏多还是偏空」的启发式打分；
//   1/5/10 分钟这种尺度上，任何策略的边际信息都很薄，所以每档都同时给出分歧度（依据条数/score 绝对值）；
// - 只用 OHLCV + 成交额，不猜消息、不看资金流实时推送；
// - 概率是「评分映射出的信心刻度」，不是回测出来的胜率，界面上也这么写；
// - 支撑/压力位来自分形高低点、布林带、日内均价与前高前低，都是「价格曾经密集反应的位置」，
//   不代表不会被击穿；不构成投资建议，不自动下单。
//
// 评分口径（每档按同一套 8 个维度，权重见 STRATEGY_WEIGHTS）：
//   均线结构 EMA5/10/20 · MACD 柱状 · RSI(14) · 量价配合（量比） · 压力支撑剩余空间
//   · 短动量 ROC5/ATR · 日内均价偏离 VWAP · 日线趋势同向加成
// 输出 score ∈ [-100, 100]，|score| ≥ 18 才给方向，否则判「震荡」。

import { rsiSeries } from "./signals.mjs";
import { SECTOR_UNIVERSE } from "./regime.mjs";

// 四大指数（默认上证）+ 沪深300：一键切换的常用标的
export const INDEX_PRESETS = [
  { code: "sh000001", name: "上证指数", short: "上证" },
  { code: "sz399001", name: "深证成指", short: "深成" },
  { code: "sz399006", name: "创业板指", short: "创业板" },
  { code: "sh000688", name: "科创50", short: "科创50" },
  { code: "sh000300", name: "沪深300", short: "沪深300" },
];

// 板块：沿用 M13 的行业/主题 ETF 代理（口径一致，且 ETF 本身可交易）
export const SECTOR_PROXIES = SECTOR_UNIVERSE.map((s) => ({ code: s.code, name: s.name, group: s.group }));

// 三档预测：1 分钟用 1 分钟线；5 分钟用 5 分钟线；10 分钟用 5 分钟线两两合成
export const HORIZONS = [
  { key: "m1", label: "未来 1 分钟", source: "m1", aggregate: 1 },
  { key: "m5", label: "未来 5 分钟", source: "m5", aggregate: 1 },
  { key: "m10", label: "未来 10 分钟", source: "m5", aggregate: 2 },
];

// 日 K 视图的三档：1/3/5 个交易日。日线只有一份（没有「日线的日线」），
// 所以三档的差别来自聚合倍数——3 日档用 3 根日线合成一根，5 日档用 5 根，
// 与分钟档 m10 = 2 根 5 分钟线的思路一致（同一套打分器，只换观察粒度）。
export const HORIZONS_DAILY = [
  { key: "d1", label: "未来 1 个交易日", source: "daily", aggregate: 1 },
  { key: "d3", label: "未来 3 个交易日", source: "daily", aggregate: 3 },
  { key: "d5", label: "未来 5 个交易日", source: "daily", aggregate: 5 },
];

export const STRATEGY_WEIGHTS = {
  ma: 0.21,
  levels: 0.17,
  macd: 0.15,
  volume: 0.14,
  rsi: 0.11,
  momentum: 0.1,
  vwap: 0.05,
  daily: 0.07,
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const last = (arr, n = 1) => arr[arr.length - n];
const round = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : Number(v.toFixed(d)));

// ---------- 基础序列 ----------
export function aggregateBars(bars, k = 2) {
  const step = Math.max(1, Math.round(k));
  if (step === 1) return bars.slice();
  const out = [];
  for (let i = 0; i + step <= bars.length; i += step) {
    const win = bars.slice(i, i + step);
    out.push({
      t: win[win.length - 1].t,
      open: win[0].open,
      close: win[win.length - 1].close,
      high: Math.max(...win.map((b) => b.high)),
      low: Math.min(...win.map((b) => b.low)),
      volume: win.reduce((s, b) => s + (b.volume ?? 0), 0),
      amount: win.reduce((s, b) => s + (b.amount ?? 0), 0),
    });
  }
  return out;
}

export function emaSeries(values, n) {
  const k = 2 / (n + 1);
  const out = [];
  let prev = values[0];
  for (let i = 0; i < values.length; i++) {
    prev = i === 0 ? values[0] : values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

export function macdSeries(closes, fast = 12, slow = 26, signal = 9) {
  const ef = emaSeries(closes, fast);
  const es = emaSeries(closes, slow);
  const dif = closes.map((_, i) => ef[i] - es[i]);
  const dea = emaSeries(dif, signal);
  const hist = dif.map((v, i) => v - dea[i]);
  return { dif, dea, hist };
}

export function atrSeries(bars, n = 14) {
  const trs = bars.map((b, i) => {
    if (i === 0) return b.high - b.low;
    const pc = bars[i - 1].close;
    return Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
  });
  return emaSeries(trs, n);
}

export function bollingerSeries(closes, n = 20, k = 2) {
  const mid = [];
  const up = [];
  const low = [];
  for (let i = 0; i < closes.length; i++) {
    const win = closes.slice(Math.max(0, i - n + 1), i + 1);
    const mean = win.reduce((s, v) => s + v, 0) / win.length;
    const sd = Math.sqrt(win.reduce((s, v) => s + (v - mean) ** 2, 0) / win.length);
    mid.push(mean);
    up.push(mean + k * sd);
    low.push(mean - k * sd);
  }
  return { mid, up, low };
}

// 分形高低点：bar[i] 是前后各 w 根里的最高/最低 → 候选压力/支撑
export function swingPoints(bars, w = 2) {
  const highs = [];
  const lows = [];
  for (let i = w; i < bars.length - w; i++) {
    const win = bars.slice(i - w, i + w + 1);
    if (bars[i].high >= Math.max(...win.map((b) => b.high))) highs.push({ i, price: bars[i].high });
    if (bars[i].low <= Math.min(...win.map((b) => b.low))) lows.push({ i, price: bars[i].low });
  }
  return { highs, lows };
}

// ---------- 波段线（已确认的高低拐点） ----------
// 与支撑压力的分形点不同：这里不把每个局部极值都画出来，而是等价格反向走够
// max(1.15×ATR, 周期最小百分比) 才确认拐点，滤掉分钟图上的微小抖动。
export const SWING_CONFIG = {
  minBars: 20,
  atrK: 1.15,
  minPct: { 1: 0.002, 5: 0.003, 15: 0.0045, 30: 0.0045, 60: 0.006, 240: 0.02 },
};

export function buildSwingLine({ bars = [], scale = 5, startIndex = 0 } = {}) {
  const offset = Number.isInteger(startIndex) && startIndex >= 0 ? startIndex : 0;
  const clean = bars.map((b, i) => ({ b, i })).filter(({ b }) =>
    b && Number.isFinite(b.high) && Number.isFinite(b.low) && Number.isFinite(b.close)
    && b.high > 0 && b.low > 0 && b.close > 0);
  const fail = (reason) => ({
    ok: false, scale, points: [], thresholdPct: null,
    note: "波段线按历史极值确认，会随新 K 线回改未确认段；不构成投资建议。", reason,
  });
  if (clean.length < SWING_CONFIG.minBars) return fail("样本不足（至少需要 20 根 K 线）");
  const atr = atrSeries(clean.map(({ b }) => b), 14);
  if (!atr.every(Number.isFinite) || !(atr[atr.length - 1] > 0)) return fail("波动幅度不可用，暂不画波段线");

  const pct = SWING_CONFIG.minPct[scale] ?? SWING_CONFIG.minPct[5];
  const point = (i, price, kind, confirmed) => ({
    i: offset + i, t: String(clean[i].b.t ?? ""), price: Number(price.toFixed(4)), kind, confirmed,
  });
  // 第一根的真实方向未知，用第二根收盘相对第一根的方向作为初始跟踪方向；
  // 不把窗口左边界硬说成一个已确认低点/高点。
  let dir = clean[1].b.close >= clean[0].b.close ? 1 : -1;
  let extreme = { i: 0, price: dir > 0 ? clean[0].b.high : clean[0].b.low };
  const confirmed = [];
  let thresholdPct = null;

  for (let i = 1; i < clean.length; i++) {
    const b = clean[i].b;
    const threshold = Math.max(atr[i] * SWING_CONFIG.atrK, b.close * pct);
    thresholdPct = threshold / b.close * 100;
    // 先判断反向是否成立，再更新同方向极值：避免同一根长上下影线同时确认两个拐点。
    if (dir > 0 && extreme.price - b.low >= threshold) {
      confirmed.push(point(extreme.i, extreme.price, "high", true));
      dir = -1;
      extreme = { i, price: b.low };
    } else if (dir < 0 && b.high - extreme.price >= threshold) {
      confirmed.push(point(extreme.i, extreme.price, "low", true));
      dir = 1;
      extreme = { i, price: b.high };
    } else if (dir > 0 && b.high > extreme.price) {
      extreme = { i, price: b.high };
    } else if (dir < 0 && b.low < extreme.price) {
      extreme = { i, price: b.low };
    }
  }

  const points = confirmed.slice();
  const tail = point(extreme.i, extreme.price, dir > 0 ? "high" : "low", false);
  const tailI = offset + extreme.i;
  if (!points.length || points[points.length - 1].i !== tailI) points.push(tail);
  if (points.length < 2) return { ...fail("还没有确认出波段拐点"), thresholdPct: round(thresholdPct, 2) };
  return {
    ok: true,
    scale,
    points,
    thresholdPct: round(thresholdPct, 2),
    note: "波段线按历史极值确认，会随新 K 线回改未确认段；不构成投资建议。",
  };
}

// 把候选价位按邻近度合并（0.35% 内算同一档），保留被触及次数
function cluster(list, tol = 0.0035) {
  const sorted = [...list].sort((a, b) => a.price - b.price);
  const groups = [];
  for (const item of sorted) {
    const g = groups[groups.length - 1];
    if (g && Math.abs(item.price - g.price) / g.price <= tol) {
      g.hits += 1;
      g.price = (g.price * (g.hits - 1) + item.price) / g.hits;
      g.tags = [...new Set([...g.tags, item.tag])];
    } else {
      groups.push({ price: item.price, hits: 1, tags: [item.tag] });
    }
  }
  return groups.map((g) => ({
    price: Number(g.price.toFixed(g.price >= 100 ? 2 : 3)),
    hits: g.hits,
    tags: g.tags,
  }));
}

// ---------- 支撑 / 压力 ----------
// 数据来源：分钟分形高低点 + 分钟布林带 + 日线近 60 根前高前低 + 日内均价 VWAP
export function supportResistance({ bars, dailyBars = [], vwap = null, price = null }) {
  const px = price ?? last(bars)?.close ?? null;
  if (px == null || !bars.length) return { supports: [], resistances: [], vwap: vwap ?? null };
  const { highs, lows } = swingPoints(bars, 2);
  const boll = bollingerSeries(bars.map((b) => b.close), 20, 2);
  const candidates = [];
  for (const h of highs.slice(-40)) candidates.push({ price: h.price, tag: "分钟前高" });
  for (const l of lows.slice(-40)) candidates.push({ price: l.price, tag: "分钟前低" });
  const bu = last(boll.up);
  const bl = last(boll.low);
  if (bu && Number.isFinite(bu)) candidates.push({ price: bu, tag: "布林上轨" });
  if (bl && Number.isFinite(bl)) candidates.push({ price: bl, tag: "布林下轨" });
  if (vwap) candidates.push({ price: vwap, tag: "日内均价" });
  if (dailyBars.length >= 20) {
    const recent = dailyBars.slice(-60);
    const hi = Math.max(...recent.map((b) => b.high));
    const lo = Math.min(...recent.map((b) => b.low));
    candidates.push({ price: hi, tag: "60 日前高" }, { price: lo, tag: "60 日前低" });
    const yest = recent[recent.length - 2] ?? recent[recent.length - 1];
    if (yest) candidates.push({ price: yest.high, tag: "昨日前高" }, { price: yest.low, tag: "昨日前低" });
  }
  const merged = cluster(candidates);
  const above = merged.filter((c) => c.price > px * 1.0002).sort((a, b) => a.price - b.price).slice(0, 3);
  const below = merged.filter((c) => c.price < px * 0.9998).sort((a, b) => b.price - a.price).slice(0, 3);
  return {
    supports: below.map((c) => ({ ...c, distPct: round(((c.price - px) / px) * 100, 2) })),
    resistances: above.map((c) => ({ ...c, distPct: round(((c.price - px) / px) * 100, 2) })),
    vwap: vwap ?? null,
  };
}

// ---------- 评分 ----------
function voteMa(bars, ind) {
  const { e5, e10, e20, closes } = ind;
  let s = 0;
  if (e5 > e10) s += 0.45; else s -= 0.45;
  if (e10 > e20) s += 0.35; else s -= 0.35;
  const px = last(closes);
  if (px > e20) s += 0.2; else s -= 0.2;
  return {
    score: clamp(s, -1, 1),
    detail: e5 > e10 && e10 > e20 ? "EMA5>10>20 多头排列"
      : e5 < e10 && e10 < e20 ? "EMA5<10<20 空头排列"
        : px > e20 ? "站上 EMA20，均线缠绕" : "压在 EMA20 下，均线缠绕",
  };
}

function voteMacd(ind) {
  const hist = ind.macdHist;
  const { dif, dea } = ind;
  const h = last(hist);
  const hPrev = last(hist, 2) ?? h;
  let s = 0;
  if (h > 0) s += 0.5; else s -= 0.5;
  if (h > hPrev) s += 0.3; else s -= 0.3;
  if (last(dif) > last(dea)) s += 0.2; else s -= 0.2;
  return {
    score: clamp(s, -1, 1),
    detail: h > 0
      ? (h > hPrev ? "MACD 红柱放大" : "MACD 红柱缩短")
      : (h < hPrev ? "MACD 绿柱放大" : "MACD 绿柱收敛"),
  };
}

function voteRsi(ind) {
  const r = last(ind.rsi);
  if (!Number.isFinite(r)) return { score: 0, detail: "RSI 样本不足" };
  let s;
  if (r >= 80) s = -0.8;
  else if (r >= 70) s = -0.45;
  else if (r <= 20) s = 0.8;
  else if (r <= 30) s = 0.45;
  else s = ((r - 50) / 50) * 0.5;
  return {
    score: clamp(s, -1, 1),
    detail: r >= 70 ? `RSI ${r.toFixed(0)} 超买` : r <= 30 ? `RSI ${r.toFixed(0)} 超卖` : `RSI ${r.toFixed(0)} 中性`,
  };
}

function voteVolume(bars, ind) {
  const vr = ind.volRatio;
  const chg = ind.barChgPct;
  if (!Number.isFinite(vr) || !Number.isFinite(chg)) return { score: 0, detail: "量比样本不足" };
  let s = 0;
  if (chg > 0) s = vr >= 1.3 ? 0.85 : vr >= 0.8 ? 0.45 : 0.15;
  else if (chg < 0) s = vr >= 1.3 ? -0.85 : vr >= 0.8 ? -0.45 : -0.15;
  return {
    score: clamp(s, -1, 1),
    detail: `量比 ${vr.toFixed(2)} · ${chg > 0 ? "放量上涨" : chg < 0 ? "放量下跌" : "缩量整理"}`,
  };
}

function voteLevels(ind, lv) {
  const px = ind.price;
  const up = lv.resistances[0];
  const dn = lv.supports[0];
  if (!up && !dn) return { score: 0, detail: "附近无明显价位" };
  const roomUp = up ? (up.price - px) / px : 0.02;
  const roomDown = dn ? (px - dn.price) / px : 0.02;
  const total = roomUp + roomDown;
  let s = total > 0 ? ((roomUp - roomDown) / total) * 0.8 : 0;
  // 收盘已经站到前高之上/前低之下 → 视为突破，顺突破方向再给一点
  if (up && px > up.price) s += 0.2;
  if (dn && px < dn.price) s -= 0.2;
  return {
    score: clamp(s, -1, 1),
    detail: dn && up
      ? `下方 ${dn.price} 支撑(${dn.distPct}%) · 上方 ${up.price} 压力(${up.distPct}%)`
      : up ? `上方 ${up.price} 压力(${up.distPct}%)，下方无近支撑`
        : `下方 ${dn.price} 支撑(${dn.distPct}%)，上方无近压力`,
  };
}

function voteMomentum(bars, ind) {
  const closes = bars.map((b) => b.close);
  const n = Math.min(5, closes.length - 1);
  const roc = (last(closes) - closes[closes.length - 1 - n]) / closes[closes.length - 1 - n];
  const atr = ind.atr && ind.price ? ind.atr / ind.price : null;
  const norm = atr ? roc / (atr * Math.sqrt(n)) : roc * 80;
  return {
    score: clamp(norm * 0.5, -1, 1),
    detail: `近 ${n} 根 ${(roc * 100).toFixed(2)}%`,
  };
}

function voteVwap(ind, vwap) {
  if (!vwap || !ind.price) return { score: 0, detail: "无日内均价" };
  const dev = (ind.price - vwap) / vwap;
  let s;
  if (Math.abs(dev) < 0.0015) s = 0;
  else if (dev > 0) s = dev > 0.01 ? 0.1 : 0.35; // 偏离过大按均值回归处理
  else s = dev < -0.01 ? -0.1 : -0.35;
  return {
    score: clamp(s, -1, 1),
    detail: `现价${dev >= 0 ? "高于" : "低于"}均价 ${(Math.abs(dev) * 100).toFixed(2)}%`,
  };
}

function voteDaily(ind, dailyCtx) {
  if (!dailyCtx || !Number.isFinite(dailyCtx.ma20) || !Number.isFinite(dailyCtx.ma60)) {
    return { score: 0, detail: "日线样本不足" };
  }
  const above = ind.price > dailyCtx.ma20;
  let s = 0;
  if (dailyCtx.ma20 > dailyCtx.ma60) s += 0.6; else s -= 0.6;
  if (above) s += 0.2; else s -= 0.2;
  return {
    score: clamp(s, -1, 1),
    detail: `日线 MA20${dailyCtx.ma20 > dailyCtx.ma60 ? ">" : "<"}MA60，价${above ? "在" : "破"} MA20`,
  };
}

function dailyContext(dailyBars) {
  if (!Array.isArray(dailyBars) || dailyBars.length < 25) return null;
  const closes = dailyBars.map((b) => b.close);
  const ma = (arr, n) => {
    const win = arr.slice(-n);
    return win.length === n ? win.reduce((s, v) => s + v, 0) / n : null;
  };
  return { ma20: ma(closes, 20), ma60: ma(closes, 60) ?? ma(closes, closes.length) };
}

function indicatorsFor(bars) {
  const closes = bars.map((b) => b.close);
  const price = last(closes);
  const e = (n) => last(emaSeries(closes, n));
  const macd = macdSeries(closes);
  const rsi = rsiSeries(closes, 14);
  const atr = last(atrSeries(bars, 14));
  const boll = bollingerSeries(closes, 20, 2);
  const vols = bars.map((b) => b.volume ?? 0).filter((v) => v > 0);
  const avgVol = vols.length ? vols.slice(-20).reduce((s, v) => s + v, 0) / Math.min(20, vols.length) : null;
  const lastVol = Number.isFinite(bars[bars.length - 1].volume) ? bars[bars.length - 1].volume : null;
  const prevClose = bars.length > 1 ? bars[bars.length - 2].close : null;
  return {
    price,
    closes,
    e5: e(5),
    e10: e(10),
    e20: e(20),
    macdHist: macd.hist,
    dif: macd.dif,
    dea: macd.dea,
    rsi,
    atr,
    boll,
    volRatio: avgVol && lastVol ? lastVol / avgVol : null,
    barChgPct: prevClose ? ((price - prevClose) / prevClose) * 100 : null,
  };
}

function dirOf(score) {
  if (score >= 18) return { dir: "up", dirLabel: "偏多" };
  if (score <= -18) return { dir: "down", dirLabel: "偏空" };
  return { dir: "flat", dirLabel: "震荡" };
}

// 主入口：三档预测 + 支撑压力 + 关键指标
export function buildForecast({ m1Bars = [], m5Bars = [], dailyBars = [], vwap = null, mode = "intraday" }) {
  // mode = "daily"：日 K 视图，三档换成 1/3/5 个交易日，取数用日线本身
  const isDaily = mode === "daily";
  const seriesByKey = isDaily ? { daily: dailyBars } : { m1: m1Bars, m5: m5Bars };
  const dailyCtx = dailyContext(dailyBars);
  const horizons = [];
  for (const h of (isDaily ? HORIZONS_DAILY : HORIZONS)) {
    const raw = seriesByKey[h.source] ?? [];
    const bars = aggregateBars(raw, h.aggregate);
    if (bars.length < 25) {
      horizons.push({
        key: h.key,
        label: h.label,
        ok: false,
        reason: "样本不足（该周期还没攒够 25 根）",
        dir: "flat",
        dirLabel: "待观察",
        score: 0,
        probUp: 50,
        votes: [],
      });
      continue;
    }
    const ind = indicatorsFor(bars);
    const lv = supportResistance({ bars, dailyBars, vwap, price: ind.price });
    const votes = [
      { key: "ma", label: "均线结构", weight: STRATEGY_WEIGHTS.ma, ...voteMa(bars, ind) },
      { key: "levels", label: "压力支撑", weight: STRATEGY_WEIGHTS.levels, ...voteLevels(ind, lv) },
      { key: "macd", label: "MACD", weight: STRATEGY_WEIGHTS.macd, ...voteMacd(ind) },
      { key: "volume", label: "量价配合", weight: STRATEGY_WEIGHTS.volume, ...voteVolume(bars, ind) },
      { key: "rsi", label: "RSI", weight: STRATEGY_WEIGHTS.rsi, ...voteRsi(ind) },
      { key: "momentum", label: "短线动量", weight: STRATEGY_WEIGHTS.momentum, ...voteMomentum(bars, ind) },
      { key: "vwap", label: "日均价偏离", weight: STRATEGY_WEIGHTS.vwap, ...voteVwap(ind, vwap) },
      { key: "daily", label: "日线趋势", weight: STRATEGY_WEIGHTS.daily, ...voteDaily(ind, dailyCtx) },
    ];
    const wsum = votes.reduce((s, v) => s + v.weight, 0) || 1;
    const score = Number(((votes.reduce((s, v) => s + v.score * v.weight, 0) / wsum) * 100).toFixed(1));
    const { dir, dirLabel } = dirOf(score);
    const probUp = Number(clamp(50 + Math.abs(score) * 0.22, 50, 72).toFixed(0));
    horizons.push({
      key: h.key,
      label: h.label,
      ok: true,
      dir,
      dirLabel,
      score,
      probUp: dir === "flat" ? 50 : dir === "up" ? probUp : 100 - probUp,
      bars: bars.length,
      price: round(ind.price, 3),
      atr: round(ind.atr, 3),
      volRatio: round(ind.volRatio, 2),
      rsi: round(last(ind.rsi), 1),
      support: lv.supports[0] ?? null,
      resistance: lv.resistances[0] ?? null,
      votes: votes.map((v) => ({
        key: v.key,
        label: v.label,
        score: Number(v.score.toFixed(2)),
        weight: v.weight,
        detail: v.detail,
      })),
    });
  }

  const baseBars = aggregateBars(isDaily ? dailyBars : m5Bars, 1);
  const price = baseBars.length ? last(baseBars).close : null;
  const levels = supportResistance({
    bars: baseBars.length >= 25 ? baseBars : (isDaily ? dailyBars : m1Bars),
    dailyBars, vwap, price,
  });
  const ind = baseBars.length >= 25 ? indicatorsFor(baseBars) : null;
  const valid = horizons.filter((h) => h.ok);
  const avgScore = valid.length ? Number((valid.reduce((s, h) => s + h.score, 0) / valid.length).toFixed(1)) : 0;
  const { dir: overallDir, dirLabel: overallLabel } = dirOf(avgScore);
  return {
    ok: valid.length > 0,
    mode: isDaily ? "daily" : "intraday",
    price: round(price, 3),
    horizons,
    levels,
    overall: { score: avgScore, dir: overallDir, dirLabel: overallLabel },
    indicators: ind && {
      rsi: round(last(ind.rsi), 1),
      macdHist: round(last(ind.macdHist), 4),
      dif: round(last(ind.dif), 4),
      dea: round(last(ind.dea), 4),
      volRatio: round(ind.volRatio, 2),
      atr: round(ind.atr, 3),
      ema: { e5: round(ind.e5, 3), e10: round(ind.e10, 3), e20: round(ind.e20, 3) },
      boll: { up: round(last(ind.boll.up), 3), mid: round(last(ind.boll.mid), 3), low: round(last(ind.boll.low), 3) },
      daily: dailyCtx && { ma20: round(dailyCtx.ma20, 3), ma60: round(dailyCtx.ma60, 3) },
    },
    vwap: vwap ?? null,
    disclaimer: isDaily
      ? "日线方向评分为公开量价的启发式打分（1/3/5 个交易日按 1/3/5 根日线聚合），概率是信心刻度而非回测胜率；不预测点位、不构成投资建议。"
      : "分钟级方向评分为公开量价的启发式打分，概率是信心刻度而非回测胜率；不预测点位、不构成投资建议。",
  };
}

// ---------- 日内 T 点（低吸 / 高抛） ----------
// 用户要的「T 点」= 拿支撑/压力 + ATR + 日内均价，翻译成两个可执行价位：
// 「回落到哪儿接回来」「反弹到哪儿先卖一手」。它是**价位换算**，不是方向预测：
// 价位来自 M15 的支撑压力，能不能到、到了会不会破位，仍然由市场决定。
export const T_CONFIG = {
  minGapPct: 0.0015,   // 低吸/高抛至少离现价 0.15%，贴着现价报一个「点」没有意义
  atrGapK: 0.35,       // 或 0.35×ATR，取两者中大的那个
  bandPct: 0.03,       // 超过 ±3% 的档位不算日内 T（那是波段），改用 ATR 位
  fallbackK: 0.8,      // 附近没有合适档位时，用 0.8×ATR 当替代位
  zonePct: 0.0012,     // 每个 T 点给一档「能挂单的区间」±0.12%
  // 双边成本粗估（佣金 + 印花税 + 过户费），用来判断这点价差值不值得做
  costPct: { index: 0.0002, etf: 0.0006, stock: 0.0016, fund: 0.01 },
};

// 代码/名称 → 品种（只影响成本口径与「能不能直接交易」的提示）
export function classifyCode(code, name = "") {
  const c = String(code ?? "");
  if (/^(sh000|sz399)/.test(c) || /指数|指$/.test(String(name ?? ""))) return "index";
  if (/^(sh5|sh58|sz15|sz16)/.test(c)) return "etf";
  return "stock";
}

const TAG_TEXT = {
  分钟前高: "分钟前高",
  分钟前低: "分钟前低",
  布林上轨: "布林上轨",
  布林下轨: "布林下轨",
  日内均价: "日内均价",
  "60 日前高": "60 日前高",
  "60 日前低": "60 日前低",
  昨日前高: "昨日前高",
  昨日前低: "昨日前低",
};

function basisOf(tags = [], hits = 0, dir = 0) {
  let list = [...new Set(tags)];
  if (dir < 0) {
    const lows = list.filter((t) => /低|下轨/.test(t));
    if (lows.length) list = lows;
  } else if (dir > 0) {
    const highs = list.filter((t) => /高|上轨/.test(t));
    if (highs.length) list = highs;
  }
  const names = list.map((t) => TAG_TEXT[t] ?? t).slice(0, 3);
  if (!names.length) return null;
  const tail = hits > 1 ? ` · ${hits} 次触及` : "";
  return `${names.join(" + ")}${tail}`;
}

export function buildTPoints({
  m5Bars = [], dailyBars = [], price = null, vwap = null,
  supports = [], resistances = [], atr = null, kind = "stock",
}) {
  const px = Number(price);
  if (!Number.isFinite(px) || px <= 0) return { ok: false, reason: "没有现价，算不出 T 点" };
  // 指数不能直接买卖，实际下单的是它的 ETF 代理，所以成本按 ETF 口径估
  const costKind = kind === "index" ? "etf" : kind;
  const cost = T_CONFIG.costPct[costKind] ?? T_CONFIG.costPct.stock;
  const atrNum = Number.isFinite(atr) && atr > 0 ? atr : 0;
  const gap = Math.max(px * T_CONFIG.minGapPct, atrNum * T_CONFIG.atrGapK);
  const bandLo = px * (1 - T_CONFIG.bandPct);
  const bandHi = px * (1 + T_CONFIG.bandPct);

  const lowLevels = supports
    .filter((l) => Number.isFinite(l.price) && l.price <= px - gap && l.price >= bandLo)
    .sort((a, b) => b.price - a.price);
  const highLevels = resistances
    .filter((l) => Number.isFinite(l.price) && l.price >= px + gap && l.price <= bandHi)
    .sort((a, b) => a.price - b.price);

  const half = Math.min(px * T_CONFIG.zonePct, gap * 0.4);
  const baseDec = px >= 10 ? 2 : 3;
  const zoneOf = (p2) => {
    for (const dec of [baseDec, baseDec + 1, baseDec + 2]) {
      const lo = Number((p2 - half).toFixed(dec));
      const hi = Number((p2 + half).toFixed(dec));
      if (lo < hi) return [lo, hi];
    }
    return [p2, p2];
  };
  const build = (lv, dir) => {
    const fallbackGap = Math.max(gap, atrNum * T_CONFIG.fallbackK);
    const raw = lv
      ? { price: lv.price, hits: lv.hits ?? 0, tags: lv.tags ?? [], from: "level", basis: basisOf(lv.tags ?? [], lv.hits ?? 0, dir) }
      : { price: px + (dir < 0 ? -fallbackGap : fallbackGap), hits: 0, tags: [], from: "atr", basis: null };
    const price2 = Number(raw.price.toFixed(px >= 100 ? 2 : 3));
    const zone = zoneOf(price2);
    const distPct = round(((price2 - px) / px) * 100, 2);
    const distAbs = round(Math.abs((price2 - px) / px) * 100, 2);
    return {
      price: price2,
      zone,
      distPct,
      distAbsPct: distAbs,
      hits: raw.hits,
      tags: raw.tags,
      from: raw.from,
      basis: raw.basis ?? `ATR 波动位（${(fallbackGap).toFixed(px >= 100 ? 2 : 3)}，附近没有合适档位）`,
      state: "wait", // 由下面的「今日是否已经触及」覆盖
    };
  };
  const low = build(lowLevels[0] ?? null, -1);
  const high = build(highLevels[0] ?? null, 1);

  const spreadPct = Math.max(0, ((high.price - low.price) / px) * 100);
  const ratio = cost > 0 ? spreadPct / (cost * 100) : 0;
  const grade = ratio >= 3 ? "good" : ratio >= 1.5 ? "ok" : "thin";

  // 今日区间与现价在区间里的位置（只用最后一天的分钟线）
  let intraday = null;
  if (m5Bars.length) {
    const lastDay = String(m5Bars[m5Bars.length - 1].t ?? "").slice(0, 10);
    const todays = m5Bars.filter((b) => String(b.t ?? "").slice(0, 10) === lastDay);
    if (todays.length) {
      const hi = Math.max(...todays.map((b) => b.high));
      const lo = Math.min(...todays.map((b) => b.low));
      intraday = {
        high: round(hi, 3),
        low: round(lo, 3),
        rangePct: round(((hi - lo) / px) * 100, 2),
        posPct: hi > lo ? Math.round(((px - lo) / (hi - lo)) * 100) : 50,
      };
    }
  }

  // 「是否已经触及」只能拿今天的最高/最低去比：T 点本身是从现价推出来的，现价不可能穿过自己
  if (intraday) {
    low.state = intraday.low <= low.price ? "touched" : low.distAbsPct <= 0.35 ? "near" : "wait";
    high.state = intraday.high >= high.price ? "touched" : high.distAbsPct <= 0.35 ? "near" : "wait";
  } else {
    low.state = low.distAbsPct <= 0.35 ? "near" : "wait";
    high.state = high.distAbsPct <= 0.35 ? "near" : "wait";
  }

  const money = (v) => (px >= 100 ? v.toFixed(2) : px >= 10 ? v.toFixed(2) : v.toFixed(3));
  const costTimes = ratio >= 1 ? `${ratio.toFixed(1)} 倍` : `${ratio.toFixed(2)} 倍`;
  const touchedLow = low.state === "touched";
  const touchedHigh = high.state === "touched";
  const state = touchedLow && touchedHigh ? "touched_both"
    : touchedLow ? "touched_low"
      : touchedHigh ? "touched_high"
        : low.state === "near" ? "near_low"
          : high.state === "near" ? "near_high" : "wait";
  const dayLo = intraday ? money(intraday.low) : null;
  const dayHi = intraday ? money(intraday.high) : null;

  let advice;
  if (!kind || kind === "index") {
    const touchNote = state === "touched_both" ? `今天两头都摸过（最低 ${dayLo}、最高 ${dayHi}），`
      : state === "touched_low" ? `今天最低已经探到 ${dayLo}，`
        : state === "touched_high" ? `今天最高已经摸到 ${dayHi}，` : "";
    advice = `${touchNote}回落 ${money(low.price)} 附近是低吸区、反弹 ${money(high.price)} 附近是高抛区，理论价差 ${spreadPct.toFixed(2)}%（按 ETF 代理口径 ≈${costTimes}双边成本）。指数本身不能直接交易，要做 T 请用对应 ETF 或成分股。`;
  } else if (grade === "thin") {
    advice = `低吸 ${money(low.price)}、高抛 ${money(high.price)}，理论价差只有 ${spreadPct.toFixed(2)}%（≈${costTimes}双边成本）—— 这点空间基本被手续费吃掉，今天更适合不动。`;
  } else if (state === "touched_both") {
    advice = `今天两头都摸到了（最低 ${dayLo}、最高 ${dayHi}）：已经做过一轮的，回到 ${money(low.price)} 附近把这一手补回来，再到 ${money(high.price)} 附近减掉；没底仓的别在中间追。`;
  } else if (state === "touched_low") {
    advice = `今天最低已经探到低吸点 ${money(low.price)}（今日最低 ${dayLo}）：有底仓的可以在这附近把这手接回来，跌破 ${money(low.zone[0])} 就停手；反弹到 ${money(high.price)} 附近再还回去。`;
  } else if (state === "touched_high") {
    advice = `今天最高已经摸到高抛点 ${money(high.price)}（今日最高 ${dayHi}）：有底仓的可以在这附近先减一手落袋，等回落到 ${money(low.price)} 附近再接回；空仓别追。`;
  } else {
    advice = `现价离低吸点 ${low.distAbsPct.toFixed(2)}%、离高抛点 ${high.distAbsPct.toFixed(2)}%，理论价差 ${spreadPct.toFixed(2)}%（≈${costTimes}双边成本）：回落到 ${money(low.price)} 附近接、反弹到 ${money(high.price)} 附近还，两边都不追。`;
  }

  return {
    ok: true,
    kind,
    tradeable: kind !== "index",
    costPct: round(cost * 100, 3),
    costBasis: kind === "index" ? "按对应 ETF 代理估算（指数本身不能下单）" : null,
    low,
    high,
    spreadPct: round(spreadPct, 2),
    costRatio: round(ratio, 2),
    grade,
    state,
    intraday,
    vwap: vwap ?? null,
    advice,
    note: "T 点是把支撑/压力 + ATR 换算成的价位区间，不是方向预测；A 股股票与 ETF 都是 T+1，所谓「做 T」只能用底仓先卖后买（或先买后卖占用底仓额度），本质是摊低成本，不是当日往返套利。不构成投资建议。",
  };
}
