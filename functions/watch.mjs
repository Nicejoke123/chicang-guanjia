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
/**
 * 方向评分的三档**永远跟着「当前选中的周期」走**（用户 2026-12-02 要求）：
 * 1 分钟图看未来 1/2/3 分钟，5 分钟图看未来 5/10/15 分钟，15 分钟图看 15/30/45 ……
 * 日 K 那档看未来 1/2/3 个交易日（见 HORIZONS_DAILY）。
 * 每一档都用「当前周期的 K 线」按 k 根聚合来分析，所以档位里写的是「未来 N 分钟」而不是固定 1/5/10。
 */
export function horizonsForScale(scale = 5) {
  const s = Math.max(1, Math.round(Number(scale) || 5));
  if (s >= 240) return HORIZONS_DAILY;
  return [1, 2, 3].map((k) => ({
    key: `h${k}`,
    label: `未来 ${s * k} 分钟`,
    minutes: s * k,       // 这一档对应多少分钟之后
    bars: k,              // = 未来第 k 根「当前周期」的 K 线
    aggregate: k,         // 分析时把当前周期按 k 根聚合（口径随档位一起放粗）
  }));
}

// 日 K 视图的三档：未来 1 / 2 / 3 天（三个交易日）。日线只有一份（没有「日线的日线」），
// 所以三档的差别来自聚合倍数——2 天档用 2 根日线合成一根，3 天档用 3 根，
// 与分钟档 m10 = 2 根 5 分钟线的思路一致（同一套打分器，只换观察粒度）。
// 用户口径：日线本来就慢，看 5 天太远，缩到 1/2/3 天更贴合做 T 和短线加减仓。
export const HORIZONS_DAILY = [
  { key: "d1", label: "未来 1 天", source: "daily", aggregate: 1 },
  { key: "d2", label: "未来 2 天", source: "daily", aggregate: 2 },
  { key: "d3", label: "未来 3 天", source: "daily", aggregate: 3 },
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
    // 顺序很重要：先把同方向的极值更新到这一根（冲高回落/插针那根本身就是真拐点），
    // 再判断反向够不够阈值。拐点必须记在「更早的那根」上（extreme.i < i），
    // 这样同一根长影线不会同时确认两个拐点，波段点下标也严格递增。
    if (dir > 0 && b.high > extreme.price) extreme = { i, price: b.high };
    else if (dir < 0 && b.low < extreme.price) extreme = { i, price: b.low };

    if (dir > 0 && extreme.i < i && extreme.price - b.low >= threshold) {
      confirmed.push(point(extreme.i, extreme.price, "high", true));
      dir = -1;
      extreme = { i, price: b.low };
    } else if (dir < 0 && extreme.i < i && b.high - extreme.price >= threshold) {
      confirmed.push(point(extreme.i, extreme.price, "low", true));
      dir = 1;
      extreme = { i, price: b.high };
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

// ---------- 波段解读 ----------
/**
 * 分时的「固定一天」时间槽：240 个分钟槽（上午 120 + 下午 120），午休不占位。
 * 前端拿它当固定坐标轴 —— 分时图不缩放、不拖动，一天的长度永远一样，
 * 这样早上开盘时曲线只占左边一小段，收盘时铺满，跟券商的分时图一致。
 * 同时给出该打刻度的整半点（09:31 是 A 股第一根，10:00 之后都是整半点）。
 */
export function intradaySlots() {
  const pad = (h, m) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  const slots = [];
  // 上午 09:31 … 11:30（第 1 根到第 120 根）
  for (let i = 1; i <= 120; i++) {
    const total = 9 * 60 + 30 + i;
    slots.push(pad(Math.floor(total / 60), total % 60));
  }
  // 下午 13:01 … 15:00
  for (let i = 1; i <= 120; i++) {
    const total = 13 * 60 + i;
    slots.push(pad(Math.floor(total / 60), total % 60));
  }
  const ticks = ["09:31", "10:00", "10:30", "11:00", "11:30", "13:00", "13:30", "14:00", "14:30", "15:00"];
  return { slots, ticks };
}

/**
 * 分时的连续收盘价（M35）。
 *
 * 用户 2026-12-10 贴的是 sh589490（科创成长ETF华夏，0.6 元的冷门 ETF）：「分时图跟啥似的，咋不连续呢」。
 * 原因不是画错了，是**这种标的有些分钟根本没有成交**，行情接口就不返回那一根 ——
 * 240 个分钟槽里它当天只有 132 根有 bar，剩下的槽是空的，折线在这些空槽处断开，
 * 画出来就是一截一截的。
 *
 * 这里按券商分时的通行口径补齐：空槽用「前一笔收盘价」连起来（价格没变），
 * - 只补第一根之后、最后一根之前，**不往未来延伸**（收盘后右半段仍然是空的）；
 * - 只给收盘价序列，不动 K 线本身和成交量 —— 不假装这段有成交；
 * - 不同交易日的 bar 会被丢掉（1 分钟接口会多给前一交易日的尾巴）。
 */
export function fillIntradayCloses({ bars = [], slots = [] } = {}) {
  const n = Array.isArray(slots) ? slots.length : 0;
  const closes = new Array(n).fill(null);
  if (!n) return { closes, filled: 0, realBars: 0, firstIdx: null, lastIdx: null };
  const hmOf = (t) => {
    const raw = String(t ?? "");
    const hm = raw.length > 5 ? raw.slice(11, 16) : raw.slice(0, 5);
    return /^\d{2}:\d{2}$/.test(hm) ? Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5)) : null;
  };
  const slotOf = (t) => {
    const m = hmOf(t);
    if (m == null) return null;
    if (m >= 571 && m <= 690) return m - 571;          // 09:31–11:30
    if (m >= 781 && m <= 900) return m - 781 + 120;    // 13:01–15:00
    return null;
  };
  const list = (Array.isArray(bars) ? bars : []).filter((b) => b && Number.isFinite(b.close) && slotOf(b.t) != null);
  if (!list.length) return { closes, filled: 0, realBars: 0, firstIdx: null, lastIdx: null };
  // 只认最后一个交易日：跨日的 bar 会填进同样的槽位，把当天的分时画花。
  // 取「最大的那一天」而不是最后一根那天 —— 上游 bar 顺序不保证严格递增。
  const day = list.map((b) => String(b.t ?? "").slice(0, 10)).sort().pop();
  let realBars = 0;
  let firstIdx = null;
  let lastIdx = null;
  for (const b of list) {
    if (String(b.t ?? "").slice(0, 10) !== day) continue;
    const i = slotOf(b.t);
    closes[i] = Number(b.close);
    realBars += 1;
    if (firstIdx == null) firstIdx = i;
    lastIdx = i;
  }
  let filled = 0;
  for (let i = firstIdx + 1; i <= lastIdx; i++) {
    if (closes[i] != null) continue;
    closes[i] = closes[i - 1];
    filled += 1;
  }
  return { closes, filled, realBars, firstIdx, lastIdx, day };
}

/**
 * 分时图上的压力/支撑（只服务「分时」这一档，日 K 不用）。
 *
 * 候选只有四类，全部来自当天看得见的东西，不预测、不算命：
 * - 昨收（多空分界，最常被当成压力/支撑来用）
 * - 当日最高 / 当日最低（已经走出来的极值）
 * - 当日均价 VWAP（成交成本，跌破/站上都有意义）
 * - 5 分钟结构的高低点（分形拐点里离现价最近的那两个）
 * 分成两堆：价格在现价下方叫支撑、上方叫压力；每堆按离现价由近到远排，最多 3 个，同价位 0.15% 内去重。
 */
export function intradayLevels({ quote = null, m5Bars = [], price = null } = {}) {
  const p = Number(price ?? quote?.price);
  if (!Number.isFinite(p) || p <= 0) return null;
  const prevClose = Number(quote?.prevClose);
  const vwap = Number(quote?.avgPrice);
  const dayHigh = Number(quote?.high);
  const dayLow = Number(quote?.low);

  const raw = [];
  const add = (val, label) => {
    const v = Number(val);
    if (!Number.isFinite(v) || v <= 0) return;
    raw.push({ price: v, label });
  };
  add(prevClose, "前收");
  add(dayLow, "当日低");
  add(dayHigh, "当日高");
  add(vwap, "均价");

  // 5 分钟分形拐点：只取「严格高于/低于左右各一根」的，避免把噪声当结构
  const bars = Array.isArray(m5Bars) ? m5Bars : [];
  let lastLow = null;
  let lastHigh = null;
  for (let i = 1; i < bars.length - 1; i++) {
    const low = Number(bars[i]?.low);
    const high = Number(bars[i]?.high);
    if (Number.isFinite(low) && low < Number(bars[i - 1]?.low) && low < Number(bars[i + 1]?.low)) lastLow = low;
    if (Number.isFinite(high) && high > Number(bars[i - 1]?.high) && high > Number(bars[i + 1]?.high)) lastHigh = high;
  }
  add(lastLow, "5分结构低");
  add(lastHigh, "5分结构高");

  const dedupe = (list) => {
    const out = [];
    for (const lv of list) {
      if (out.some((x) => Math.abs(x.price - lv.price) / p <= 0.0015)) continue;
      out.push(lv);
    }
    return out;
  };
  const withDist = (lv) => ({
    price: Number(lv.price.toFixed(3)),
    distPct: Number(((lv.price / p - 1) * 100).toFixed(2)),
    tags: [lv.label],
  });
  const supports = dedupe(raw.filter((lv) => lv.price < p).sort((a, b) => b.price - a.price)).slice(0, 3).map(withDist);
  const resistances = dedupe(raw.filter((lv) => lv.price > p).sort((a, b) => a.price - b.price)).slice(0, 3).map(withDist);
  return {
    prevClose: Number.isFinite(prevClose) && prevClose > 0 ? prevClose : null,
    vwap: Number.isFinite(vwap) && vwap > 0 ? Number(vwap.toFixed(3)) : null,
    supports,
    resistances,
    note: "压力/支撑看的是当日最高最低、昨收、当日均价（VWAP）和 5 分钟结构的高低点 —— 是位置参考，不是必到的点位",
  };
}

// 输入就是 buildSwingLine 的拐点，把「结构 + 位置 + 关键位 + 历史波幅」翻译成人话。
export const SWING_READ_NOTE = "波段结构按历史拐点读，末段未确认会随新 K 线回改；不构成投资建议。";

const pctOf = (a, b) => (a == null || b == null || !a ? null : ((b - a) / a) * 100);

export function buildSwingRead({ swing = null, bars = [], price = null, scale = 5 } = {}) {
  const fail = (reason) => ({ ok: false, reason, scale, note: SWING_READ_NOTE });
  const pts = (swing?.points ?? []).filter((p) =>
    p && Number.isFinite(p.price) && Number.isInteger(p.i) && (p.kind === "high" || p.kind === "low"));
  if (!swing?.ok || pts.length < 3) return fail("拐点还不够（至少 3 个）才能读出波段结构");
  const lastBar = bars[bars.length - 1];
  const px = Number.isFinite(price) ? price : (Number.isFinite(lastBar?.close) ? lastBar.close : null);
  if (px == null || !(px > 0)) return fail("没有现价，读不出当前位置");

  // 段：相邻拐点之间。最后一根拐点是「未确认的当前极值」，所以最后一段用现价当终点重算。
  const legs = [];
  for (let k = 1; k < pts.length; k++) {
    const a = pts[k - 1];
    const b = pts[k];
    const isTail = k === pts.length - 1 && !b.confirmed;
    const to = isTail ? px : b.price;
    legs.push({
      from: a.price,
      to,
      fromKind: a.kind,
      toKind: b.kind,
      t0: a.t,
      t1: b.t,
      i0: a.i,
      i1: b.i,
      pct: round(pctOf(a.price, to), 2),
      bars: Math.max(1, b.i - a.i),
      dir: to >= a.price ? "up" : "down",
      confirmed: b.confirmed && !isTail,
      current: isTail,
    });
  }
  // 已确认的段才用来做统计（末段会回改，算平均波幅会飘）
  const done = legs.filter((l) => l.confirmed);
  const amps = done.map((l) => Math.abs(l.pct));
  const stats = {
    legs: legs.length,
    confirmedLegs: done.length,
    upLegs: done.filter((l) => l.dir === "up").length,
    downLegs: done.filter((l) => l.dir === "down").length,
    avgAmpPct: amps.length ? round(amps.reduce((a, b) => a + b, 0) / amps.length, 2) : null,
    maxAmpPct: amps.length ? round(Math.max(...amps), 2) : null,
    minAmpPct: amps.length ? round(Math.min(...amps), 2) : null,
    avgBars: done.length ? Math.round(done.reduce((a, b) => a + b.bars, 0) / done.length) : null,
  };

  const highs = pts.filter((p) => p.kind === "high");
  const lows = pts.filter((p) => p.kind === "low");
  const lastHigh = highs[highs.length - 1] ?? null;
  const prevHigh = highs[highs.length - 2] ?? null;
  const lastLow = lows[lows.length - 1] ?? null;
  const prevLow = lows[lows.length - 2] ?? null;

  let trend = "range";
  if (lastHigh && prevHigh && lastLow && prevLow) {
    // 0.4% 容差：只比上一个小高点高一点点，本质还是震荡，别硬说成「结构抬高」
    const tol = 0.004;
    const higher = lastHigh.price > prevHigh.price * (1 + tol) && lastLow.price > prevLow.price * (1 + tol);
    const lower = lastHigh.price < prevHigh.price * (1 - tol) && lastLow.price < prevLow.price * (1 - tol);
    if (higher) trend = "up";
    else if (lower) trend = "down";
  } else {
    const dirs = legs.map((l) => l.dir);
    if (dirs.length >= 2 && dirs[dirs.length - 1] === "up" && dirs[dirs.length - 2] === "up") trend = "up";
    else if (dirs.length >= 2 && dirs[dirs.length - 1] === "down" && dirs[dirs.length - 2] === "down") trend = "down";
  }
  const trendLabel = trend === "up" ? "上升波段" : trend === "down" ? "下降波段" : "震荡区间";

  // 现价在「最近一个低点—高点」之间的位置，以及上一段被回吐了多少
  const hi = lastHigh ? lastHigh.price : null;
  const lo = lastLow ? lastLow.price : null;
  const span = hi != null && lo != null && hi > lo ? hi - lo : null;
  const positionPct = span ? round(clamp1((px - lo) / span) * 100, 0) : null;
  const lastUpLeg = [...legs].reverse().find((l) => l.dir === "up" && hi != null);
  const upFrom = lastUpLeg ? lastUpLeg.from : lo;
  const retracePct = hi != null && upFrom != null && hi > upFrom
    ? round(clamp1((hi - px) / (hi - upFrom)) * 100, 0) : null;
  // 下降结构里该看「从低点反弹了多少」，而不是「从高点回撤多少」
  const reboundPct = span ? round(clamp1((px - lo) / span) * 100, 0) : null;
  const current = {
    dir: legs[legs.length - 1]?.dir ?? null,
    pct: legs[legs.length - 1]?.pct ?? null,
    bars: legs[legs.length - 1]?.bars ?? null,
    current: true,
    positionPct,
    retracePct,
    reboundPct,
  };

  const f = (v) => (v == null ? "--" : Number(v).toFixed(2));
  let headline;
  let advice;
  if (trend === "up") {
    headline = `上升波段 · 高点${lastHigh && prevHigh ? (lastHigh.price > prevHigh.price ? "抬高" : "走平") : "待定"}` +
      `${lastLow && prevLow ? (lastLow.price > prevLow.price ? "、低点抬高" : "、低点未抬高") : ""}` +
      `${retracePct != null ? ` · 回撤 ${retracePct}%` : ""}`;
    advice = retracePct != null && retracePct <= 50
      ? `回撤${retracePct <= 20 ? "很小" : "不到一半"}，结构没坏：${f(lo)} 一带是这段的支撑，不破就还是上升波段；跌破才按走坏处理。`
      : `已经回吐 ${retracePct ?? "--"}%，快到 ${f(lo)} 了：先看这个低点能不能站住，站不住就按震荡/下降处理，别急着补。`;
  } else if (trend === "down") {
    headline = `下降波段 · 高点压低、低点下移${reboundPct != null ? ` · 现价距低点 +${reboundPct}%` : ""}`;
    advice = `反弹到 ${f(hi)} 附近先减，别在下降结构里接刀；跌破 ${f(lo)} 说明还在往下走，站上 ${f(hi)} 才谈结构转强。`;
  } else {
    headline = `震荡区间 ${f(lo)}—${f(hi)}${positionPct != null ? ` · 现价在区间 ${positionPct}% 位置` : ""}`;
    advice = `在 ${f(lo)}—${f(hi)} 之间来回：靠下沿低吸、靠上沿高抛，别在中间追。`;
  }
  // 这一波和历史平均比，是大是小
  const lastAmp = Math.abs(legs[legs.length - 1]?.pct ?? 0);
  const amplitudeNote = stats.avgAmpPct && lastAmp > 0
    ? `这一段走了 ${round(lastAmp, 2)}%，是平均波段（${stats.avgAmpPct}%）的 ${round(lastAmp / stats.avgAmpPct, 2)} 倍`
    : null;

  return {
    ok: true,
    scale,
    price: px,
    trend,
    trendLabel,
    headline,
    advice,
    amplitudeNote,
    levels: {
      support: lastLow ? { price: lastLow.price, i: lastLow.i, t: lastLow.t } : null,
      resistance: lastHigh ? { price: lastHigh.price, i: lastHigh.i, t: lastHigh.t } : null,
    },
    current,
    legs: legs.slice(-4).reverse(),
    stats,
    thresholdPct: swing.thresholdPct ?? null,
    note: SWING_READ_NOTE,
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
export function buildForecast({
  m1Bars = [], m5Bars = [], dailyBars = [], scaleBars = [], scale = 5, vwap = null, mode = "intraday",
}) {
  // mode = "daily"：日 K 视图，三档换成未来 1/2/3 天，取数用日线本身
  const isDaily = mode === "daily";
  // 分钟档用「当前选中周期」的 K 线（scaleBars）；拿不到才退回 5 分钟 / 1 分钟，保证老调用不炸
  const series = isDaily
    ? dailyBars
    : (scaleBars.length ? scaleBars : m5Bars.length ? m5Bars : m1Bars);
  const horizonList = horizonsForScale(isDaily ? 240 : scale);
  const dailyCtx = dailyContext(dailyBars);
  const horizons = [];
  for (const h of horizonList) {
    const bars = aggregateBars(series, h.aggregate);
    if (bars.length < 25) {
      horizons.push({
        key: h.key,
        label: h.label,
        minutes: h.minutes ?? null,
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
      minutes: h.minutes ?? null,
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

  // 价位（支撑/压力）跟着选中周期走（用户 2026-12-03 要求「日内 T 点也随选择的 K 线时间推测」）：
  // 5 分钟图看 5 分钟结构、15 分钟图看 15 分钟结构、日 K 看日线结构；周期太短攒不够 25 根才退回 5 分钟。
  // 代价要knowing：1 分钟图的分形全是噪声，档位会更密、更容易被一次小波动打掉 —— 页面上写明了「是参考，不是必到」。
  const levelSource = isDaily
    ? dailyBars
    : (series.length >= 25 ? series : (m5Bars.length >= 25 ? m5Bars : series));
  const baseBars = aggregateBars(levelSource, 1);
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
    scale: isDaily ? 240 : scale,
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
      ? "日线方向评分为公开量价的启发式打分（未来 1/2/3 个交易日，分别按 1/2/3 根日线聚合），概率是信心刻度而非回测胜率；不预测点位、不构成投资建议。"
      : `方向评分跟着当前周期走（${(horizonList ?? []).map((h) => h.label).join(" / ")}），只用公开量价的启发式打分，概率是信心刻度而非回测胜率；不预测点位、不构成投资建议。`,
  };
}

// ---------- 实时播报（M17）：量能 + 资金 + 关键位 → 一句建议 ----------
// 用户要的是「点开某个单品，实时告诉我量能是不是缩了、资金是不是在撤、给我个建议」。
// 三条硬约束：
//   1) 只用公开量价 + 主力资金（新浪），不编造「预测」；每个提示都写清依据与阈值。
//   2) 数据不全就降级说明（指数没有主力资金口径、样本不足），不硬凑结论。
//   3) 建议是可执行的话术（等回落到哪儿、跌破哪儿别加），不是买卖指令。
export const WATCH_SIGNAL_CONFIG = {
  minBars: 25, // 量能对比至少要 25 根已完成 K 线（5 现 + 20 基准）
  shrink: 0.7, // 最近 5 根均量 / 前 20 根均量 < 0.7 → 缩量
  heavyShrink: 0.5,
  expand: 1.35,
  heavyExpand: 2,
  buyShareBull: 0.6, // 上涨 bar 成交量占比 ≥ 60% → 主动买盘占优
  buyShareBear: 0.4,
  vwapGap: 0.003, // 现价距日内均价 0.3% 以上才算「站上 / 跌破」
  levelGap: 0.003, // 距支撑/压力 0.3% 内算「贴着关键位」
  flowPct: 2, // 主力净额占成交额 ≥ 2% 才算「显著」
  flowPctHeavy: 5,
  neutralBand: 0.15, // 综合分在 ±0.15 内算「没方向」
};

const numOr = (v) => { const x = Number(v); return Number.isFinite(x) ? x : null; };
const clamp1 = (v) => Math.max(-1, Math.min(1, v));
const pct = (x) => Number((x * 100).toFixed(1));
// 价位显示：A 股股票 2 位、ETF/低价品种 3 位，跟界面其它地方一致
const fmtP = (x) => {
  const v = Number(x);
  if (!Number.isFinite(v)) return "--";
  return v >= 10 ? v.toFixed(2) : v >= 1 ? v.toFixed(3) : v.toFixed(4);
};
const yi = (yuan) => Number((yuan / 1e8).toFixed(2)); // 元 → 亿元

// 完成 bar：分钟周期的最后一根是进行中的（成交量不完整，会把量能误判成缩量）
function completedBars(bars, mode) {
  const list = (bars ?? []).filter((b) => b && Number.isFinite(b.close) && b.close > 0);
  if (mode === "daily") return list.slice(0, -1); // 日 K：最后一根是今天
  return list.slice(0, -1); // 分钟：最后一根是当前这一分钟
}

function volumeStats(bars, mode, quote) {
  const done = completedBars(bars, mode);
  if (done.length < WATCH_SIGNAL_CONFIG.minBars) {
    return { ok: false, reason: `样本不足（已完成 ${done.length} 根，至少需要 ${WATCH_SIGNAL_CONFIG.minBars} 根）` };
  }
  const vols = done.map((b) => (Number.isFinite(b.volume) && b.volume > 0 ? b.volume : 0));
  const recent = vols.slice(-5);
  const base = vols.slice(-25, -5);
  const avg = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0);
  const recentAvg = avg(recent);
  const baseAvg = avg(base);
  // 日 K 优先用「量比」（腾讯已按已交易时间加权），它才回答「今天这会儿的量算大还是小」
  const vr = numOr(quote?.volumeRatio);
  const ratio = mode === "daily" && vr != null && vr > 0 ? vr : (baseAvg > 0 ? recentAvg / baseAvg : null);
  const ratioBasis = mode === "daily" && vr != null && vr > 0 ? "volumeRatio" : "bars";
  if (ratio == null || !Number.isFinite(ratio)) return { ok: false, reason: "成交量字段缺失" };

  const cfg = WATCH_SIGNAL_CONFIG;
  const state = ratio < cfg.heavyShrink ? "heavy_shrink"
    : ratio < cfg.shrink ? "shrink"
      : ratio > cfg.heavyExpand ? "heavy_expand"
        : ratio > cfg.expand ? "expand"
          : "normal";
  const label = { heavy_shrink: "量能明显萎缩", shrink: "量能萎缩", heavy_expand: "量能暴增", expand: "量能放大", normal: "量能正常" }[state];

  // 主动买盘占比（量价推算）：收盘 > 开盘记为主动买，< 开盘记为主动卖，按成交量加权
  const win = done.slice(mode === "daily" ? -5 : -30);
  let buy = 0;
  let sell = 0;
  for (const b of win) {
    const v = Number.isFinite(b.volume) && b.volume > 0 ? b.volume : 0;
    if (!v) continue;
    if (b.close > b.open) buy += v;
    else if (b.close < b.open) sell += v;
    else {
      buy += v / 2;
      sell += v / 2;
    }
  }
  const buyShare = buy + sell > 0 ? buy / (buy + sell) : null;
  const buyLabel = buyShare == null ? "无数据"
    : buyShare >= cfg.buyShareBull ? "主动买盘占优"
      : buyShare <= cfg.buyShareBear ? "主动卖盘占优" : "买卖均衡";

  return {
    ok: true,
    ratio: Number(ratio.toFixed(2)),
    ratioBasis,
    state,
    label,
    recentAvg,
    baseAvg,
    confirmedBars: done.length,
    windowBars: win.length,
    buyShare: buyShare == null ? null : Number(buyShare.toFixed(2)),
    buyLabel,
  };
}

function flowStats(moneyFlow, quote) {
  if (!moneyFlow || !Number.isFinite(moneyFlow.netMain)) {
    return { available: false, reason: "该品种没有主力资金口径（指数/部分品种），只看量价" };
  }
  // 占比分母必须是当日成交额（腾讯 amount 单位=万元）；没有成交额就不给占比，只给净额
  const amountYuan = Number.isFinite(quote?.amount) && quote.amount > 0 ? quote.amount * 1e4 : null;
  const rawPct = amountYuan ? (moneyFlow.netMain / amountYuan) * 100 : null;
  const mainPct = rawPct == null ? null : Math.max(-100, Math.min(100, rawPct));
  const cfg = WATCH_SIGNAL_CONFIG;
  const state = mainPct == null ? (moneyFlow.netMain > 0 ? "in" : "out")
    : mainPct <= -cfg.flowPctHeavy ? "heavy_out"
      : mainPct <= -cfg.flowPct ? "out"
        : mainPct >= cfg.flowPctHeavy ? "heavy_in"
          : mainPct >= cfg.flowPct ? "in" : "flat";
  const label = {
    heavy_out: "主力大幅净流出", out: "主力净流出", heavy_in: "主力大幅净流入",
    in: "主力净流入", flat: "主力资金基本持平",
  }[state];
  return {
    available: true,
    source: moneyFlow.source,
    netMain: moneyFlow.netMain,
    netMainYi: yi(moneyFlow.netMain),
    mainPct: mainPct == null ? null : Number(mainPct.toFixed(2)),
    netXBigYi: Number.isFinite(moneyFlow.netXBig) ? yi(moneyFlow.netXBig) : null,
    state,
    label,
  };
}

// 主入口：把量能/资金/位置翻译成「提示 + 建议」
export function buildWatchSignals({ bars = [], quote = null, forecast = null, moneyFlow = null, mode = "intraday" } = {}) {
  const cfg = WATCH_SIGNAL_CONFIG;
  const volume = volumeStats(bars, mode, quote);
  const flow = flowStats(moneyFlow, quote);
  const price = numOr(quote?.price) ?? (bars.length ? numOr(bars[bars.length - 1].close) : null);
  const prevClose = numOr(quote?.prevClose);
  const dayPct = price != null && prevClose ? (price / prevClose - 1) * 100 : null;
  const vwap = numOr(quote?.avgPrice);
  const supports = (forecast?.levels?.supports ?? []).filter((l) => Number.isFinite(l?.price));
  const resistances = (forecast?.levels?.resistances ?? []).filter((l) => Number.isFinite(l?.price));
  const sup = supports[0]?.price ?? null;
  const res = resistances[0]?.price ?? null;
  // 「已突破 / 已跌破」在提示与建议里都要用，先算出来（互斥：突破了就不再报「贴着」）
  const brokeRes = res != null && price != null && price > res;
  const brokeSup = sup != null && price != null && price < sup;
  const alerts = [];
  const add = (key, level, title, detail) => alerts.push({ key, level, title, detail });

  // ---- 1) 量能 ----
  if (volume.ok) {
    if (volume.state === "heavy_shrink" || volume.state === "shrink") {
      add("vol_shrink", volume.state === "heavy_shrink" ? "alert" : "warn", volume.label,
        `最近 5 根均量是之前 20 根的 ${pct(volume.ratio)}%（${volume.ratioBasis === "volumeRatio" ? "按已交易时间加权的量比" : "同周期均量对比"}）。缩量说明分歧在收敛：跌不动也涨不动，别在这时候追。`);
    } else if (volume.state === "heavy_expand" || volume.state === "expand") {
      add("vol_expand", "info", volume.label,
        `最近 5 根均量是之前 20 根的 ${pct(volume.ratio)}%。放量代表分歧放大，方向由价格给：放量上涨是进场的，放量下跌是出货的。`);
    } else {
      add("vol_normal", "info", volume.label, `最近 5 根均量 ≈ 之前 20 根（${volume.ratio} 倍），没有异常量。`);
    }
    // 价量背离
    if (dayPct != null && (volume.state === "shrink" || volume.state === "heavy_shrink") && dayPct > 0.2) {
      add("divergence_up", "warn", "价涨量缩：上涨动能在衰减",
        `价格 +${dayPct.toFixed(2)}% 但量能只有基准的 ${pct(volume.ratio)}%，这种涨法通常靠少量资金维持，容易一回就掉。`);
    }
    if (dayPct != null && (volume.state === "expand" || volume.state === "heavy_expand") && dayPct < -0.2) {
      add("divergence_down", "alert", "放量下跌：抛压在释放",
        `价格 ${dayPct.toFixed(2)}% 且量能 ${volume.ratio} 倍，属于「有量的下跌」，别急着接，等缩量止跌再说。`);
    }
    // 主动买盘
    if (volume.buyShare != null) {
      if (volume.buyShare >= cfg.buyShareBull) {
        add("buy_share_in", "good", `主动买盘 ${pct(volume.buyShare)}%`,
          `最近 ${volume.windowBars} 根里收阳的那部分成交量占 ${pct(volume.buyShare)}%，量价上是买方在推（这是量价推算，不是真实主力资金）。`);
      } else if (volume.buyShare <= cfg.buyShareBear) {
        add("buy_share_out", "warn", `主动卖盘 ${pct(1 - volume.buyShare)}%`,
          `最近 ${volume.windowBars} 根里收阴的那部分成交量占 ${pct(1 - volume.buyShare)}%，抛压偏重（量价推算口径）。`);
      }
    }
  } else {
    add("vol_unknown", "info", "量能数据不足", volume.reason);
  }

  // ---- 2) 资金 ----
  if (flow.available) {
    const amt = flow.mainPct == null ? `${flow.netMainYi} 亿` : `${flow.netMainYi} 亿（占成交额 ${flow.mainPct}%）`;
    if (flow.state === "heavy_out" || flow.state === "out") {
      add("flow_out", flow.state === "heavy_out" ? "alert" : "warn", `资金撤退：${flow.label}`,
        `主力（超大单+大单）今日净流出 ${amt}。${dayPct != null && dayPct < 0 ? "价格同时在跌，是典型的资金撤离，反弹优先减仓而不是加仓。" : "价格还没跌但资金先走，说明有人在借反弹出货，别追高。"}`);
    } else if (flow.state === "heavy_in" || flow.state === "in") {
      add("flow_in", "good", `资金进场：${flow.label}`, `主力今日净流入 ${amt}。`);
    } else {
      add("flow_flat", "info", flow.label, `主力今日净额 ${amt}，没有明显方向。`);
    }
  } else {
    add("flow_unknown", "info", "资金数据不可用", `${flow.reason}；下面的建议只依据量能与价位。`);
  }

  // ---- 3) 关键位 ----
  if (price != null) {
    if (res != null && price > 0 && !brokeRes && Math.abs(res / price - 1) <= cfg.levelGap) {
      add("at_resistance", "warn", `贴着压力 ${fmtP(res)}`,
        `距压力位 ${((res / price - 1) * 100).toFixed(2)}%，这个位置追进去最容易被砸回来：要么放量突破再说，要么先减一半。`);
    }
    if (sup != null && price > 0 && !brokeSup && Math.abs(sup / price - 1) <= cfg.levelGap) {
      add("at_support", "good", `贴着支撑 ${fmtP(sup)}`,
        `距支撑位 ${((sup / price - 1) * 100).toFixed(2)}%，跌破才是真的走弱；撑住了反倒是低吸位。`);
    }
    if (vwap != null && mode !== "daily" && price > 0) {
      const gap = price / vwap - 1;
      if (gap >= cfg.vwapGap) {
        add("above_vwap", "good", `在日内均价上方 ${pct(gap)}%`, `现价 ${fmtP(price)} 高于日内均价 ${fmtP(vwap)}，日内是由买方在主导。`);
      } else if (gap <= -cfg.vwapGap) {
        add("below_vwap", "warn", `跌破日内均价 ${pct(-gap)}%`, `现价 ${fmtP(price)} 低于日内均价 ${fmtP(vwap)}，日内卖方占优，反弹到均价附近先看能不能站回去。`);
      }
    }
    if (brokeSup) {
      add("break_support", "alert", `已跌破支撑 ${fmtP(sup)}`, `现价 ${fmtP(price)} 在支撑位下方，反弹不过 ${fmtP(sup)} 就还是弱势。`);
    }
    if (brokeRes) {
      add("break_resistance", "good", `已突破压力 ${fmtP(res)}`, `现价 ${fmtP(price)} 站上压力位，突破是否有效看能不能放量收在上方。`);
    }
  }

  // ---- 4) 综合建议 ----
  const trendScore = Number.isFinite(forecast?.overall?.score) ? forecast.overall.score / 100 : 0;
  let volScore = 0;
  if (volume.ok) {
    const dirBias = dayPct == null ? 0 : clamp1(dayPct / 1.5); // 当日涨跌 1.5% 打满
    const volBias = volume.state === "expand" || volume.state === "heavy_expand" ? 0.6
      : volume.state === "shrink" || volume.state === "heavy_shrink" ? -0.3 : 0;
    const buyBias = volume.buyShare == null ? 0 : clamp1((volume.buyShare - 0.5) * 4);
    volScore = clamp1(0.45 * dirBias + 0.3 * volBias + 0.25 * buyBias);
  }
  const flowScore = flow.available && flow.mainPct != null ? clamp1(flow.mainPct / 8) : null;
  const dims = [
    { key: "trend", weight: flowScore == null ? 0.55 : 0.45, value: clamp1(trendScore) },
    { key: "volume", weight: flowScore == null ? 0.45 : 0.3, value: volScore },
  ];
  if (flowScore != null) dims.push({ key: "flow", weight: 0.25, value: flowScore });
  const wsum = dims.reduce((s, d) => s + d.weight, 0) || 1;
  const score = Number((dims.reduce((s, d) => s + d.weight * d.value, 0) / wsum).toFixed(3));
  const dir = score > cfg.neutralBand ? "bull" : score < -cfg.neutralBand ? "bear" : "neutral";
  const dirLabel = { bull: "偏多", bear: "偏空", neutral: "没方向" }[dir];

  // 一句人话：先说最要紧的事实，再说怎么做
  const facts = [];
  if (flow.available && (flow.state === "out" || flow.state === "heavy_out")) facts.push("资金在撤");
  else if (flow.available && (flow.state === "in" || flow.state === "heavy_in")) facts.push("资金在进");
  if (volume.ok && (volume.state === "shrink" || volume.state === "heavy_shrink")) facts.push(`量缩到 ${pct(volume.ratio)}%`);
  if (volume.ok && (volume.state === "expand" || volume.state === "heavy_expand")) facts.push(`放量 ${volume.ratio} 倍`);
  if (volume.ok && volume.buyShare != null) facts.push(volume.buyLabel);
  if (dayPct != null) facts.push(`今日 ${dayPct >= 0 ? "+" : ""}${dayPct.toFixed(2)}%`);
  const head = facts.slice(0, 4).join("、");

  const resTxt = res != null ? fmtP(res) : (vwap != null ? fmtP(vwap) : "前高");
  const supTxt = sup != null ? fmtP(sup) : (vwap != null ? fmtP(vwap) : "前低");
  let advice;
  if (dir === "bear") {
    const flowTxt = flow.available && (flow.state === "out" || flow.state === "heavy_out") ? "资金还在往外走，" : "";
    advice = brokeSup
      ? `别急着加：${flowTxt}已经跌破 ${supTxt}，反抽不过 ${supTxt} 就还是弱势，反弹到 ${resTxt} 附近先减一部分。`
      : `别急着加：${flowTxt}反弹到 ${resTxt} 附近先减一部分，跌破 ${supTxt} 就更不该抄。`;
  } else if (dir === "bull") {
    advice = brokeRes
      ? `已站上压力 ${resTxt}：回踩不破 ${resTxt} 可以加，跌回 ${supTxt} 下方就是假突破，先撤。`
      : res != null
        ? `方向偏多，但现价离压力 ${resTxt} 不远就别追：回落靠 ${supTxt} 再加，跌破 ${supTxt} 说明这波是假的。`
        : `方向偏多：回落靠 ${supTxt} 附近再考虑加，跌破 ${supTxt} 说明这波是假的，先撤。`;
  } else {
    advice = `没方向就别动：放量站上 ${resTxt} 再跟，跌破 ${supTxt} 再减，中间都是耗时间。`;
  }

  return {
    ok: true,
    mode,
    asOf: new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace("T", " "),
    price,
    dayPct: dayPct == null ? null : Number(dayPct.toFixed(2)),
    volume,
    flow,
    alerts,
    stance: { score, dir, label: dirLabel, headline: head, advice, dims },
    disclaimer: "播报是公开量价 + 主力资金（新浪）的即时读数，不是买卖指令；缩量/放量阈值见 DESIGN §6.19。",
  };
}

// ---------- 做 T 闸门（M17b）：行情烂 / 量少 / 抛压重 → 暂停低吸 ----------
// 用户说「当前行情烂就暂停，比如量少了或者抛压重，就不建议买入」。
// 这里不改 T 点价位（价位是支撑压力 + ATR 换算出来的，客观），只在**买入这一侧**加一道闸：
// 硬条件命中就 buyAllowed=false（低吸暂停），软条件只提示「挑更狠的价」。
// 高抛（先卖后买）始终允许——烂行情里先卖反而是自保，但会提醒别指望反弹高度。
export const T_GUARD_CONFIG = {
  marketPausePct: -1, // 上证当日 ≤ -1% → 暂停低吸（泥沙俱下别逆势接）
  marketCautionPct: -0.5,
  volPause: 0.6, // 量能比 < 0.6 → 缩量阴跌，暂停低吸
  volCaution: 0.75,
  buySharePause: 0.4, // 主动买盘 ≤ 40% → 抛压重，暂停低吸
  buyShareCaution: 0.45,
  vwapGap: 0.003,
};

export function buildTGuard({ quote = null, signals = null, market = null } = {}) {
  const cfg = T_GUARD_CONFIG;
  const price = numOr(quote?.price);
  const vwap = numOr(quote?.avgPrice);
  const marketPct = numOr(market?.pct);
  const reasons = [];
  const hard = (key, text) => reasons.push({ key, level: "pause", text });
  const soft = (key, text) => reasons.push({ key, level: "caution", text });

  // 1) 大盘环境
  if (marketPct != null) {
    if (marketPct <= cfg.marketPausePct) {
      hard("market", `大盘（上证）${marketPct.toFixed(2)}%，今天是泥沙俱下，逆势低吸容易接在半山腰`);
    } else if (marketPct <= cfg.marketCautionPct) {
      soft("market", `大盘（上证）${marketPct.toFixed(2)}%，环境偏弱，低吸只接更狠的价`);
    }
  }
  // 2) 量能（缩量阴跌里接刀最疼）
  const vol = signals?.volume;
  if (vol?.ok && Number.isFinite(vol.ratio)) {
    if (vol.ratio < cfg.volPause) {
      hard("volume", `量能只剩基准的 ${pct(vol.ratio)}%，缩量阴跌说明卖压还没消化完，这时候低吸就是接刀`);
    } else if (vol.ratio < cfg.volCaution) {
      soft("volume", `量能缩到 ${pct(vol.ratio)}%，就算反弹力度也有限`);
    }
  }
  // 3) 抛压：主动买盘占比（量价推算）+ 主力资金（新浪）
  const buyShare = numOr(vol?.buyShare);
  if (buyShare != null) {
    if (buyShare <= cfg.buySharePause) hard("pressure", `主动买盘只占 ${pct(buyShare)}%，卖盘在主导，抛压重，先别买`);
    else if (buyShare <= cfg.buyShareCaution) soft("pressure", `主动买盘 ${pct(buyShare)}%，略偏卖方`);
  }
  const flow = signals?.flow;
  if (flow?.available) {
    if (flow.state === "heavy_out") {
      hard("flow", `主力净流出 ${flow.netMainYi} 亿${flow.mainPct != null ? `（占成交额 ${flow.mainPct}%）` : ""}，资金在撤，别逆着接`);
    } else if (flow.state === "out") {
      soft("flow", `主力小幅净流出 ${flow.netMainYi} 亿`);
    }
  }
  // 4) 位置：跌破日内均价只算谨慎；跌破支撑直接暂停（下跌没止住）
  if (price != null && vwap != null && price < vwap * (1 - cfg.vwapGap)) {
    soft("vwap", `现价 ${fmtP(price)} 在日内均价 ${fmtP(vwap)} 下方，低吸要等它站回均价`);
  }
  if ((signals?.alerts ?? []).some((a) => a.key === "break_support")) {
    hard("support", "已经跌破支撑位，下跌还没止住，先别接");
  }

  const hardHits = reasons.filter((r) => r.level === "pause");
  const level = hardHits.length ? "pause" : reasons.length ? "caution" : "ok";
  const buyAllowed = level !== "pause";
  const headline = level === "pause" ? "今天先别做低吸（做 T 只能先卖后买）"
    : level === "caution" ? "低吸条件偏弱：只接更狠的价、份数减半"
      : "条件还行，按 T 点执行";
  let advice;
  if (level === "pause") {
    advice = `${hardHits[0].text}。有底仓的话可以先卖后买（高抛照做），但别指望反弹高度：到高抛点一半以上就可以落袋。`;
  } else if (level === "caution") {
    advice = "低吸只接第一档更低的位置、份数按底仓一半；高抛照常，别追着卖。";
  } else {
    advice = "低吸 / 高抛都按 T 点区间挂，份数按底仓 1/3。";
  }
  return {
    ok: true,
    level,
    buyAllowed,
    sellAllowed: true,
    marketPct: marketPct == null ? null : Number(marketPct.toFixed(2)),
    reasons,
    headline,
    advice,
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

// T 点锚定（M32）：T 点如果每 15 秒跟着现价重算，就会出现「越跌低吸点越低、永远买不到」——
// 用户 2026-12-04 正是这么反馈的。正确做法是：**开盘后第一次算出来就锁定**，一天内不随价格漂移；
// 只有「档位真的失效」（价格跌破低吸档 / 突破高抛档）才重算，且每次重算都留痕、写明原因。
/** 北京时间时间戳 "2026-12-04 10:54:16"（服务器时区无关，前端直接 slice(11,16) 取 HH:mm） */
export function cnTimeStamp(now = Date.now()) {
  const d = new Date(Number(now) + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 19).replace("T", " ");
}

/**
 * 一段区间内「有没有触及上下点」的判定（M34）。
 * 用户 2026-12-10：「价格重新计算了，但是最好还是保留上一次的结果，重新设定有没有触及到上下点」
 * —— 关键在于：某一档 T 点只在它**存在的那段时间**里才谈得上被触及。
 * 11:03 才锁出来的低吸档，不能拿 09:35 的低点说它「已触及」。
 * bars: [{t:"2026-12-04 10:35", high, low}]，t 用北京时间字符串，直接按字符串比较（同格式可比）。
 */
export function tPointTouches({ bars = [], from = null, to = null, low = null, high = null } = {}) {
  const fromKey = from ? String(from).slice(0, 16) : null;
  const toKey = to ? String(to).slice(0, 16) : null;
  const lo = Number(low);
  const hi = Number(high);
  let lowTouchedAt = null;
  let highTouchedAt = null;
  let lowSeen = null;
  let highSeen = null;
  let n = 0;
  for (const b of bars) {
    const t = String(b?.t ?? "").slice(0, 16);
    if (!t) continue;
    if (fromKey && t < fromKey) continue;
    if (toKey && t > toKey) continue;
    const bl = Number(b?.low);
    const bh = Number(b?.high);
    if (Number.isFinite(bl)) {
      lowSeen = lowSeen == null ? bl : Math.min(lowSeen, bl);
      if (lowTouchedAt == null && Number.isFinite(lo) && bl <= lo) lowTouchedAt = t;
    }
    if (Number.isFinite(bh)) {
      highSeen = highSeen == null ? bh : Math.max(highSeen, bh);
      if (highTouchedAt == null && Number.isFinite(hi) && bh >= hi) highTouchedAt = t;
    }
    n += 1;
  }
  return { ok: n > 0, bars: n, lowTouchedAt, highTouchedAt, lowSeen, highSeen };
}

export const TPIN_CONFIG = {
  breakPct: 0.3,      // 现价跌破低吸档 0.3%（或突破高抛档 0.3%）才算失效
  maxRevisions: 20,   // 一天最多留 20 条修订记录
  giveUpBreaks: 3,    // 一天被跌破 3 次 → 单边下跌，做 T 环境不成立
};

export function buildTPoints({
  periodBars = [], m5Bars = [], dailyBars = [], price = null, vwap = null,
  supports = [], resistances = [], atr = null, kind = "stock", scale = 5,
  pin = null, now = null, dayKey = null,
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
  let low = build(lowLevels[0] ?? null, -1);
  let high = build(highLevels[0] ?? null, 1);

  // ---- 锚定：今天第一次算出来的档位锁住，之后只在失效时重算 ----
  const today = dayKey ?? new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const pinValid = pin && pin.date === today
    && Number.isFinite(Number(pin.low)) && Number.isFinite(Number(pin.high))
    && Number(pin.low) > 0 && Number(pin.high) > 0;
  const pinnedLow = pinValid ? Number(pin.low) : null;
  const pinnedHigh = pinValid ? Number(pin.high) : null;
  // 失效判定：价格真的走穿了档位（不是「靠近」）。靠近不算失效，否则又变成跟着价格跑。
  const brokeLow = pinValid && px <= pinnedLow * (1 - TPIN_CONFIG.breakPct / 100);
  const brokeHigh = pinValid && px >= pinnedHigh * (1 + TPIN_CONFIG.breakPct / 100);
  const broken = brokeLow || brokeHigh;
  const usePinned = pinValid && !broken;

  // 把锁定价覆盖回去：zone / 距离都要按锁定价重算，否则页面上的「距现价」会跟价位对不上
  const forcedOf = (raw, forced) => {
    if (!Number.isFinite(forced)) return raw;
    const price2 = Number(forced.toFixed(px >= 100 ? 2 : 3));
    const zone = zoneOf(price2);
    return {
      ...raw,
      price: price2,
      zone,
      distPct: round(((price2 - px) / px) * 100, 2),
      distAbsPct: round(Math.abs((price2 - px) / px) * 100, 2),
      from: "pin",
      basis: `沿用今天 ${String(pin?.at ?? "").slice(11, 16)} 锁定的档位（锚定后不随现价漂移）`,
    };
  };
  if (usePinned) {
    low = forcedOf(low, pinnedLow);
    high = forcedOf(high, pinnedHigh);
  }

  const revision = broken ? {
    reason: brokeLow
      ? `价格跌破低吸档 ${pinnedLow.toFixed(px >= 100 ? 2 : 3)}（现价 ${px.toFixed(px >= 100 ? 2 : 3)}），原来那个位置已经不成立，下方支撑重算`
      : `价格突破高抛档 ${pinnedHigh.toFixed(px >= 100 ? 2 : 3)}（现价 ${px.toFixed(px >= 100 ? 2 : 3)}），上方压力重算`,
    from: { low: pinnedLow, high: pinnedHigh },
    to: { low: low.price, high: high.price },
  } : null;
  const pinInfo = {
    // new=今天第一次锁定｜locked=沿用锁定档位｜revised=这一次刚重算
    status: !pinValid ? "new" : (broken ? "revised" : "locked"),
    lockedAt: pinValid ? (pin?.at ?? null) : cnTimeStamp(now ?? Date.now()),
    date: today,
    breaks: Number(pin?.breaks ?? 0) + (broken ? 1 : 0),
    revision,
    giveUp: (Number(pin?.breaks ?? 0) + (broken ? 1 : 0)) >= TPIN_CONFIG.giveUpBreaks,
    history: Array.isArray(pin?.revisions) ? pin.revisions.slice(-3) : [],
  };

  // 档位生效期内的触及（M34）：只看「这一档锁定/重算之后」的 5 分钟 K 线，
  // 加上现价本身（现价穿过去也算，因为 K 线还没收）。
  {
    const nowKey = cnTimeStamp(now ?? Date.now()).slice(0, 16);
    // 今天刚锁定 → 这一档从锁定时刻起算；沿用 → 用存下来的起点；刚重算 → 从现在起算
    const segAt = !pinValid
      ? String(pinInfo.lockedAt ?? nowKey).slice(0, 16)
      : (broken ? nowKey : String(pin?.seg?.at ?? pin?.at ?? "").slice(0, 16));
    const effLow = pinValid ? pinnedLow : low.price;
    const effHigh = pinValid ? pinnedHigh : high.price;
    const segTouch = tPointTouches({ bars: m5Bars, from: segAt, low: effLow, high: effHigh });
    const stored = pinValid ? pin?.seg : null;
    const hitLowAt = stored?.hitLowAt ?? segTouch.lowTouchedAt ?? (px <= effLow ? nowKey : null);
    const hitHighAt = stored?.hitHighAt ?? segTouch.highTouchedAt ?? (px >= effHigh ? nowKey : null);
    pinInfo.seg = {
      at: segAt,
      low: effLow,
      high: effHigh,
      hitLowAt: hitLowAt ?? null,
      hitHighAt: hitHighAt ?? null,
      lowSeen: segTouch.lowSeen,
      highSeen: segTouch.highSeen,
      bars: segTouch.bars,
      // 边界写法，页面直接用
      note: "这一档的价格触及只看它生效之后（锁定/重算时刻起）的走势",
    };
    // 上一次的结果保留下来：重算时 handler 会把「这一档」结算进 revisions[i].seg
    const lastRev = Array.isArray(pin?.revisions) && pin.revisions.length ? pin.revisions[pin.revisions.length - 1] : null;
    pinInfo.prev = lastRev?.seg
      ? { ...lastRev.seg, reason: lastRev.reason ?? "", revisedAt: lastRev.at ?? null }
      : null;
  }

  const spreadPct = Math.max(0, ((high.price - low.price) / px) * 100);
  const ratio = cost > 0 ? spreadPct / (cost * 100) : 0;
  const grade = ratio >= 3 ? "good" : ratio >= 1.5 ? "ok" : "thin";

  // 周期标签：T 点是从「当前选中周期的结构 + 该周期的 ATR」推出来的，页面上要说清是哪一档
  const s = Math.max(1, Math.round(Number(scale) || 5));
  const period = s >= 240
    ? { scale: 240, label: "日线结构", intradayLabel: "当日" }
    : { scale: s, label: `${s} 分钟结构`, intradayLabel: "今天" };

  // 当日区间与现价在区间里的位置：日 K 用最后那根日线的高低点，分钟档用最后一天的分钟线
  // 日线档的「当日区间」不能取最后一根日线：盘中 sina 的日线还没生成今天这根，
  // 那根其实昨天，写「当日」就是错的 —— 所以日线档也优先用今天的分时数据
  const daySource = s >= 240
    ? (m5Bars.length ? m5Bars : dailyBars)
    : (periodBars.length ? periodBars : m5Bars);
  let intraday = null;
  if (daySource.length) {
    const lastDay = String(daySource[daySource.length - 1].t ?? "").slice(0, 10);
    const todays = daySource.filter((b) => String(b.t ?? "").slice(0, 10) === lastDay);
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
  // 档位今天已经反复被跌破 → 说明不是「震荡做 T」的环境，直接劝退，别让人一路接飞刀
  if (pinInfo.giveUp) {
    advice = `今天低吸档已经被跌破 ${pinInfo.breaks} 次 —— 这是单边下跌，不是震荡。档位下调不代表「现在便宜了」，做 T 的环境不成立，今天别接。`
      .concat(kind && kind !== "index" && touchedLow ? "（手上有底仓的，等反弹到高抛位再减，不要摊平。）" : "");
  } else if (pinInfo.status === "locked") {
    advice += `（今天的档位是 ${String(pinInfo.lockedAt ?? "").slice(11, 16)} 锁定的，不随现价往下挪；价格真跌穿 ${money(pinInfo.revision ? pinInfo.revision.to.low : low.price)} 才会重算。）`;
  } else if (pinInfo.status === "revised" && pinInfo.revision) {
    advice += `（档位刚重算过：${pinInfo.revision.reason}。）`;
  }
  // 这一档生效之后的触及情况：只说「从几点起算、有没有摸到」，不改买卖口径
  if (pinInfo.seg) {
    const hm = (v) => String(v ?? "").slice(11, 16);
    const parts = [];
    parts.push(pinInfo.seg.hitLowAt ? `低吸 ${hm(pinInfo.seg.hitLowAt)} 已触及` : "低吸还没到");
    parts.push(pinInfo.seg.hitHighAt ? `高抛 ${hm(pinInfo.seg.hitHighAt)} 已触及` : "高抛还没到");
    advice += `（这一档从 ${hm(pinInfo.seg.at)} 起算：${parts.join("、")}。）`;
  }

  return {
    ok: true,
    kind,
    period,
    tradeable: kind !== "index",
    costPct: round(cost * 100, 3),
    costBasis: kind === "index" ? "按对应 ETF 代理估算（指数本身不能下单）" : null,
    low,
    high,
    spreadPct: round(spreadPct, 2),
    costRatio: round(ratio, 2),
    grade,
    state,
    pin: pinInfo,
    intraday,
    vwap: vwap ?? null,
    advice,
    note: `T 点按当前选中的周期（${period.label}）算：该周期的支撑/压力 + 该周期 ATR 换算成价位区间，不是方向预测；A 股股票与 ETF 都是 T+1，所谓「做 T」只能用底仓先卖后买（或先买后卖占用底仓额度），本质是摊低成本，不是当日往返套利。不构成投资建议。`,
  };
}

// ---------- M20+ 复盘：按今日行情给一段「今天到底发生了什么」的解读（M20b） ----------
// 全部规则化推导（日线 + 当日报价 + 主力资金 + 分时），不做预测：
// 复盘只说「今天怎么走的、量能怎么样、关键位守住没有」，明天怎么走由人决定。
const REVIEW_NOTE = "复盘按今日日线与资金推算，有分时数据时会补上午/下午/尾盘的走势；它是解释今天，不是预测明天。不构成投资建议。";

function smaTail(values, n, idx) {
  if (!Array.isArray(values) || idx < n - 1) return null;
  let sum = 0;
  for (let i = idx - n + 1; i <= idx; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) return null;
    sum += v;
  }
  return sum / n;
}

const reviewNum = (v, d = 2) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);
const signed = (v, d = 2) => (v == null ? "--" : `${v > 0 ? "+" : ""}${v.toFixed(d)}%`);

export function buildReview({ bars = [], quote = null, flow = null, minuteBars = null, scale = 240, isFund = false } = {}) {
  const list = Array.isArray(bars) ? bars.filter((b) => Number.isFinite(b?.close)) : [];
  if (list.length < 20) return { ok: false, reason: "K 线不足 20 根，今天没有可复盘的样本。" };
  const n = list.length;
  const last = list[n - 1];
  const closes = list.map((b) => b.close);
  const price = Number.isFinite(quote?.price) ? quote.price : last.close;
  const prevClose = Number.isFinite(quote?.prevClose) ? quote.prevClose : closes[n - 2];
  const chgPct = Number.isFinite(quote?.pct)
    ? reviewNum(quote.pct)
    : reviewNum(((price - prevClose) / prevClose) * 100);
  const open = Number.isFinite(quote?.open) ? quote.open : null;
  const high = Number.isFinite(quote?.high) ? quote.high : null;
  const low = Number.isFinite(quote?.low) ? quote.low : null;
  const gapPct = open != null && prevClose ? reviewNum(((open - prevClose) / prevClose) * 100) : null;
  const amplitudePct = high != null && low != null && prevClose ? reviewNum(((high - low) / prevClose) * 100) : null;
  const closePos = high != null && low != null && high > low ? reviewNum(((price - low) / (high - low)) * 100, 0) : null;

  const ma20 = smaTail(closes, 20, n - 1);
  const ma60 = n >= 60 ? smaTail(closes, 60, n - 1) : null;
  const ma20GapPct = ma20 ? reviewNum(((price - ma20) / ma20) * 100) : null;
  const ma60GapPct = ma60 ? reviewNum(((price - ma60) / ma60) * 100) : null;
  const high60 = n >= 60 ? Math.max(...list.slice(-60).map((b) => b.high ?? b.close)) : null;
  const low60 = n >= 60 ? Math.min(...list.slice(-60).map((b) => b.low ?? b.close)) : null;
  const high60GapPct = high60 ? reviewNum(((price - high60) / high60) * 100) : null;
  // 连涨 / 连跌天数（按收盘价算，场外基金同样适用）
  // 日线最后一根不一定包含今天（收盘后当天那根要等收盘才并进来），所以按报价时间补一根，别把今天的涨跌漏掉
  // 腾讯的 quoteTime 是 14 位数字（20261201152051），统一成 YYYY-MM-DD 再比
  const qDigits = String(quote?.quoteTime ?? "").replace(/\D/g, "");
  const quoteDay = qDigits.length >= 8 ? `${qDigits.slice(0, 4)}-${qDigits.slice(4, 6)}-${qDigits.slice(6, 8)}` : "";
  const barDay = String(last.t ?? "").slice(0, 10);
  const series = quoteDay && barDay && quoteDay !== barDay && Number.isFinite(price) ? [...closes, price] : closes;
  let upDays = 0;
  let downDays = 0;
  for (let i = series.length - 1; i > 0; i--) {
    if (series[i] > series[i - 1]) { if (downDays) break; upDays++; }
    else if (series[i] < series[i - 1]) { if (upDays) break; downDays++; }
    else break;
  }
  const volAvg5 = n >= 6 ? smaTail(list.map((b) => b.volume ?? null), 5, n - 2) : null;
  const volRatio = Number.isFinite(quote?.volumeRatio) && quote.volumeRatio > 0
    ? reviewNum(quote.volumeRatio)
    : volAvg5 && Number.isFinite(last.volume) && volAvg5 > 0 ? reviewNum(last.volume / volAvg5) : null;
  const amountYi = Number.isFinite(quote?.amount) ? reviewNum(quote.amount / 1e4) : null; // 腾讯成交额单位是万元
  const mainNetYi = Number.isFinite(flow?.netMain) ? reviewNum(flow.netMain / 1e8) : null;

  // 分时形状：上午 / 下午 / 尾盘（尾盘 = 14:30 之后）
  let intraday = null;
  const mb = (Array.isArray(minuteBars) ? minuteBars : []).filter((b) => Number.isFinite(b?.close));
  if (!isFund && mb.length >= 12) {
    const lastMbDay = String(mb[mb.length - 1].t ?? "").slice(0, 10);
    const today = mb.filter((b) => String(b.t ?? "").slice(0, 10) === lastMbDay);
    const src = today.length >= 12 ? today : mb;
    const hhmm = (b) => String(b.t ?? "").slice(11, 16);
    const first = src[0];
    const amEnd = [...src].reverse().find((b) => hhmm(b) <= "11:30") ?? null;
    const pmStart = src.find((b) => hhmm(b) >= "13:00") ?? null;
    const tailStart = [...src].reverse().find((b) => hhmm(b) <= "14:30") ?? null;
    const lastBar = src[src.length - 1];
    const pctOf = (a, b) => (a && b && b.close ? reviewNum(((a.close - b.close) / b.close) * 100) : null);
    intraday = {
      amPct: amEnd ? pctOf(amEnd, first) : null,
      pmPct: pmStart && lastBar ? pctOf(lastBar, pmStart) : null,
      tailPct: tailStart && lastBar ? pctOf(lastBar, tailStart) : null,
      tailLabel: null,
    };
    if (intraday.tailPct != null) {
      intraday.tailLabel = intraday.tailPct >= 0.4 ? "尾盘拉升" : intraday.tailPct <= -0.4 ? "尾盘跳水" : "尾盘走平";
    }
  }

  // ---- 今日性质（打分是解释用的刻度，不是预测）----
  let score = 0;
  if (chgPct > 0.3) score += 1;
  if (chgPct < -0.3) score -= 1;
  if (closePos != null) score += closePos >= 70 ? 1 : closePos <= 30 ? -1 : 0;
  if (volRatio != null && volRatio >= 1.3) score += (chgPct ?? 0) >= 0 ? 1 : -1; // 放量上涨 = 有承接，放量下跌 = 有抛压
  if (volRatio != null && volRatio <= 0.7 && (chgPct ?? 0) < 0) score += 0.5; // 缩量下跌 = 抛压不重
  if (ma20GapPct != null) score += ma20GapPct >= 0 ? 1 : -1;
  if (ma60GapPct != null) score += ma60GapPct >= 0 ? 0.5 : -0.5;
  if (mainNetYi != null) score += mainNetYi > 0 ? 1 : -1;

  let verdict = "震荡";
  let tone = "flat";
  if (gapPct != null && gapPct <= -0.5 && (chgPct ?? 0) > 0.3 && (closePos ?? 0) >= 55) {
    verdict = "低开高走";
    tone = "up";
  } else if (amplitudePct != null && amplitudePct >= 2 && (closePos ?? 100) <= 30 && (chgPct ?? 0) < 0) {
    verdict = "冲高回落";
    tone = "down";
  } else if (score >= 2) {
    verdict = "偏强";
    tone = "up";
  } else if (score <= -2) {
    verdict = "偏弱";
    tone = "down";
  }

  // ---- 标签 ----
  const flags = [];
  if (volRatio != null && volRatio >= 1.3) flags.push({ label: volRatio >= 2 ? "放量 2 倍以上" : "放量", tone: (chgPct ?? 0) >= 0 ? "up" : "down" });
  else if (volRatio != null && volRatio <= 0.7) flags.push({ label: "缩量", tone: "flat" });
  if (ma20GapPct != null) flags.push({ label: ma20GapPct >= 0 ? "站上 MA20" : "跌破 MA20", tone: ma20GapPct >= 0 ? "up" : "down" });
  if (ma60GapPct != null) flags.push({ label: ma60GapPct >= 0 ? "在 MA60 上方" : "在 MA60 下方", tone: ma60GapPct >= 0 ? "up" : "down" });
  if (mainNetYi != null && Math.abs(mainNetYi) >= 0.2) flags.push({ label: mainNetYi > 0 ? `主力净流入 ${mainNetYi.toFixed(2)} 亿` : `主力净流出 ${Math.abs(mainNetYi).toFixed(2)} 亿`, tone: mainNetYi > 0 ? "up" : "down" });
  if (amplitudePct != null && amplitudePct >= 4) flags.push({ label: "振幅偏大", tone: "flat" });
  if (upDays >= 3) flags.push({ label: `连涨 ${upDays} 天`, tone: "up" });
  if (downDays >= 3) flags.push({ label: `连跌 ${downDays} 天`, tone: "down" });

  // ---- 一句话总结 ----
  const money = (v, d = 2) => (v == null ? "--" : Number(v).toFixed(d));
  const gapWord = gapPct == null ? "" : gapPct >= 0.4 ? "高开" : gapPct <= -0.4 ? "低开" : "平开";
  const posWord = closePos == null ? "" : closePos >= 70 ? "收在当日高位" : closePos <= 30 ? "收在当日低位" : "收在当日中间";
  const volWord = volRatio == null ? "" : volRatio >= 1.3 ? `，量能放大到 ${volRatio.toFixed(1)} 倍` : volRatio <= 0.7 ? `，量能缩到 ${volRatio.toFixed(1)} 倍` : "，量能基本持平";
  const headline = isFund
    ? `净值 ${money(price, 4)}（${signed(chgPct)}），${downDays >= 2 ? `已经连跌 ${downDays} 天` : upDays >= 2 ? `已经连涨 ${upDays} 天` : "今天变化不大"}${ma60GapPct != null ? `，${ma60GapPct >= 0 ? "在 60 日均线上方" : "在 60 日均线下方"} ${Math.abs(ma60GapPct).toFixed(2)}%` : ""}。`
    : `${gapWord}，${posWord}${volWord}，收 ${money(price)}（${signed(chgPct)}）。`;

  // ---- 解读条目 ----
  const points = [];
  if (isFund) {
    points.push(`今日净值 ${money(price, 4)}，${signed(chgPct)}；近 20 日 ${signed(reviewNum(((price - closes[Math.max(0, n - 21)]) / closes[Math.max(0, n - 21)]) * 100))}，近 60 日 ${signed(n >= 61 ? reviewNum(((price - closes[n - 61]) / closes[n - 61]) * 100) : null)}。`);
    if (ma20GapPct != null) points.push(`净值距 20 日均线 ${ma20 == null ? "--" : money(ma20, 4)} 有 ${signed(ma20GapPct)}${ma60GapPct != null ? `，距 60 日均线 ${signed(ma60GapPct)}` : ""}。`);
    if (high60GapPct != null) points.push(`距近 60 日高点还有 ${signed(high60GapPct)}${high60GapPct <= -10 ? "，回撤已经超过一成" : high60GapPct <= -5 ? "，属于中等回撤" : "，回撤不深"}。`);
    if (downDays >= 3) points.push(`已经连跌 ${downDays} 天，别急着一次补满；场外只能按当日 15:00 前的净值申赎，做不了日内价差。`);
    else if (upDays >= 3) points.push(`已经连涨 ${upDays} 天，这时候加仓要留意别一次性打满（按 15:00 前的净值成交）。`);
    points.push("场外基金按每日净值成交（15:00 前申购算当日净值、T+1 确认份额），没有盘口和量能，所以这里只讲趋势和回撤，不讲分时。");
  } else {
    points.push(`今天在 ${money(low)}–${money(high)} 之间波动，振幅 ${amplitudePct == null ? "--" : `${amplitudePct.toFixed(2)}%`}，收在 ${money(price)}（${signed(chgPct)}）${closePos == null ? "" : `，位于当日区间的 ${closePos}% 位置`}。`);
    if (volRatio != null) {
      points.push(volRatio >= 1.3
        ? `成交量是前 5 日均量的 ${volRatio.toFixed(1)} 倍（放量），${(chgPct ?? 0) >= 0 ? "放量上涨通常说明有资金愿意在这里接" : "放量下跌说明抛压还没消化完"}。`
        : volRatio <= 0.7
          ? `成交量只有前 5 日均量的 ${volRatio.toFixed(1)} 倍（缩量），${(chgPct ?? 0) >= 0 ? "上涨但没量，追高的人不多" : "缩量下跌通常比放量下跌好一点，抛压在减弱"}。`
          : `成交量是前 5 日均量的 ${volRatio.toFixed(1)} 倍，量能基本持平。`);
    }
    if (ma20GapPct != null) {
      points.push(`收盘${ma20GapPct >= 0 ? "站上" : "跌破"} MA20（${money(ma20)}），差 ${signed(ma20GapPct)}${ma60GapPct == null ? "" : `；MA60 在 ${money(ma60)}，${ma60GapPct >= 0 ? "还在上方" : "已经丢了"}`}${high60GapPct == null ? "" : `；距 60 日高点 ${signed(high60GapPct)}`}。`);
    }
    if (mainNetYi != null) {
      points.push(Math.abs(mainNetYi) < 0.2
        ? `主力资金基本没动（净额 ${mainNetYi.toFixed(2)} 亿），今天的涨跌更多是散户盘。`
        : mainNetYi > 0 && (chgPct ?? 0) >= 0
          ? `主力资金净流入 ${mainNetYi.toFixed(2)} 亿，资金和价格同向，这种走势相对扎实。`
          : mainNetYi > 0 && (chgPct ?? 0) < 0
            ? `主力资金净流入 ${mainNetYi.toFixed(2)} 亿，价格却在跌 —— 有人接盘，但也可能是补跌中继，明天看能不能止住。`
            : (chgPct ?? 0) >= 0
              ? `主力资金净流出 ${Math.abs(mainNetYi).toFixed(2)} 亿，价格却在涨 —— 小心是拉高出货。`
              : `主力资金净流出 ${Math.abs(mainNetYi).toFixed(2)} 亿，资金和价格同向走弱。`);
    }
    if (intraday && intraday.tailLabel && Math.abs(intraday.tailPct ?? 0) >= 0.4) {
      points.push(`分时看：上午 ${signed(intraday.amPct)}、下午 ${signed(intraday.pmPct)}，${intraday.tailLabel}（尾盘 30 分钟 ${signed(intraday.tailPct)}）。`);
    }
    if (upDays >= 3 || downDays >= 3) points.push(`收盘价已经${upDays >= 3 ? `连涨 ${upDays} 天` : `连跌 ${downDays} 天`}，短期节奏偏${upDays >= 3 ? "热" : "冷"}，别在这个位置一次性打满。`);
  }
  // 明天先看哪儿：这是「关注位」，不是预测位
  if (!isFund && high != null && low != null) {
    points.push(`明天先看两头：站上 ${money(high)} 才算把今天的上影吃掉，跌破 ${money(low)} 说明今天的低点没守住。`);
  }

  return {
    ok: true,
    tone,
    verdict,
    headline,
    points: points.slice(0, 6),
    flags: flags.slice(0, 5),
    stats: {
      close: reviewNum(price, isFund ? 4 : 3),
      chgPct,
      open: reviewNum(open, 3),
      high: reviewNum(high, 3),
      low: reviewNum(low, 3),
      prevClose: reviewNum(prevClose, isFund ? 4 : 3),
      gapPct,
      amplitudePct,
      closePos,
      volRatio,
      amountYi,
      mainNetYi,
      ma20GapPct,
      ma60GapPct,
      high60GapPct,
      aboveMa20: ma20GapPct == null ? null : ma20GapPct >= 0,
      aboveMa60: ma60GapPct == null ? null : ma60GapPct >= 0,
      upDays: upDays || null,
      downDays: downDays || null,
    },
    intraday,
    note: REVIEW_NOTE,
  };
}
