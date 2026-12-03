// M20 找机会：把「等信号」变成「筛候选」。
//
// 口径（必须诚实）：
// - 机会 = 值得打开看一眼的候选，不是买入信号；每条都带「什么情况算看错了」；
// - 全部用日线 + 当日报价 + 主力资金这类公开数据推导，不做点位预测、不承诺收益；
// - 同一套阈值对所有标的生效（不是在每只标的上调参拟合出来的）；
// - 类型互斥：一只标的只归一个「最像」的类型，避免同一件事被算成两个机会。
//
// 五个类型的判定（都要求「现在这个价位值得看」，不是「涨过了所以好」）：
//   breakout 突破回踩：最近几根创过 20 日新高，现在缩量回踩到突破位附近 → 二次上车
//   trend    趋势延续：波段高低点抬高 + 日线评分偏多，价格离 MA20 不远（不追高）→ 顺趋势回踩买
//   rebound  超跌反弹：5 日跌得多 + RSI 超卖 + 贴着 20 日低点 + 缩量 → 抛压衰竭
//   flow     资金异动：主力净流入占成交额比例够大，但价格还没大涨 → 资金先动价格没动
//   twindow  做 T 窗口：震荡区间宽度合适 + T 点价差够覆盖成本 → 适合反复做 T
import { smaAt, rsiSeries, highBefore, lowBefore, volAvgBefore, backtestStrategy } from "./signals.mjs";
import { buildSwingLine, buildSwingRead, buildForecast, classifyCode, T_CONFIG } from "./watch.mjs";

export const OPP_TYPES = [
  {
    key: "breakout", label: "突破回踩", tone: "up",
    desc: "创过 20 日新高，现在缩量回踩到突破位附近 —— 突破后的二次上车点",
    action: "回踩不破突破位就分批进；跌破突破位再往下 1.5%，说明突破是假的",
  },
  {
    key: "trend", label: "趋势延续", tone: "up",
    desc: "波段高低点抬高 + 日线方向偏多，价格离 MA20 还不远 —— 顺着趋势做回踩",
    action: "靠近 MA20 或波段支撑买，别追已经离均线很远的",
  },
  {
    key: "rebound", label: "超跌反弹", tone: "neutral",
    desc: "5 日跌得多、RSI 进了超卖区、贴着 20 日低点且缩量 —— 抛压正在衰竭",
    action: "只在缩量止跌时小仓试；跌破 20 日低点立刻走，不要补仓摊平",
  },
  {
    key: "flow", label: "资金异动", tone: "up",
    desc: "主力资金明显净流入，但价格还没大涨 —— 资金先动、价格没动",
    action: "跟着资金做，资金转为净流出就撤，别和资金对着干",
  },
  {
    key: "twindow", label: "做 T 窗口", tone: "neutral",
    desc: "在震荡区间里来回，T 点价差够覆盖双边成本 —— 适合反复做 T",
    action: "区间下沿低吸、上沿高抛；有效跌破下沿就停手，别在趋势里做 T",
  },
];

// 个股池（M28）：用户问「为啥精选池里只有 ETF，没有个股」。原来只扫 ETF 是为了「都能直接交易 + 都有 260 根日线」，
// 不是个股不能扫 —— 全市场 5000 只扫不动，但每个行业挑一只龙头（19 只）完全扫得动。
// 挑的是各行业市值/流动性最大的 A 股龙头，跟上面 18 个行业 ETF 代理一一对应；中概互联没有 A 股龙头（跳）。
// 口径提醒（页面上也写）：个股有涨跌停、停牌、退市、业绩暴雷，波动比 ETF 大，新手先用 ETF 练手。
export const OPP_STOCK_POOL = [
  { code: "sz002371", name: "北方华创", kind: "stock", group: "半导体" },
  { code: "sz002415", name: "海康威视", kind: "stock", group: "科技" },
  { code: "sh600276", name: "恒瑞医药", kind: "stock", group: "医药" },
  { code: "sz300760", name: "迈瑞医疗", kind: "stock", group: "医疗" },
  { code: "sh600519", name: "贵州茅台", kind: "stock", group: "白酒" },
  { code: "sh600887", name: "伊利股份", kind: "stock", group: "消费" },
  { code: "sz002714", name: "牧原股份", kind: "stock", group: "农业" },
  { code: "sh600036", name: "招商银行", kind: "stock", group: "银行" },
  { code: "sh600030", name: "中信证券", kind: "stock", group: "券商" },
  { code: "sh600048", name: "保利发展", kind: "stock", group: "房地产" },
  { code: "sh600760", name: "中航沈飞", kind: "stock", group: "军工" },
  { code: "sz300750", name: "宁德时代", kind: "stock", group: "新能源车" },
  { code: "sh601012", name: "隆基绿能", kind: "stock", group: "光伏" },
  { code: "sh601088", name: "中国神华", kind: "stock", group: "煤炭" },
  { code: "sh601899", name: "紫金矿业", kind: "stock", group: "有色" },
  { code: "sh600028", name: "中国石化", kind: "stock", group: "红利" },
  { code: "sh600547", name: "山东黄金", kind: "stock", group: "黄金" },
  { code: "sh601318", name: "中国平安", kind: "stock", group: "保险" },
  { code: "sz000333", name: "美的集团", kind: "stock", group: "家电" },
];
export const OPP_CONFIG = {
  maxItems: 12,
  minScore: 55,
  minBars: 80, // 日线不足 80 根不算机会（指标全是噪声）
  breakout: { lookback: 20, brokenWithin: 6, maxDistPct: 0.8, minDistPct: -2.0, volMax: 1.0 },
  trend: { gapMaxPct: 4.0, gapMinPct: -1.0, rsiMax: 80 },
  rebound: { ret5Max: -4.0, rsiMax: 36, nearLowPct: 3.0, volMax: 1.05 },
  flow: { minFlowPct: 3.0, maxChgPct: 3.5, minGapPct: -4.0 },
  twindow: { minWidthPct: 1.2, maxWidthPct: 7.0, minCostMult: 3.0 },
  grade: { a: 76, b: 62 },
  envPenalty: { pause: 10, caution: 4 }, // 大盘闸门不放行时整体压分
};

const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
// 价格按标的最小价位取整：ETF 常见 0.4xx，用两位就把 0.383 抹成 0.38，止损位就失了意义
const px = (v, d = 3) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const pct = (a, b) => (a == null || b == null || !b ? null : ((a - b) / b) * 100);

const fmt = (v, decimals = 2) =>
  v == null || !Number.isFinite(v) ? "--" : Number(v).toFixed(decimals);

// ---------- 指标（全部只用已收盘的日线，最后一根就是今天） ----------
export function oppMetrics({ bars = [], quote = null, kind = "etf" } = {}) {
  if (!Array.isArray(bars) || bars.length < 40) return null;
  const n = bars.length;
  const last = bars[n - 1];
  const price = quote?.price ?? last.close;
  if (!Number.isFinite(price) || price <= 0) return null;
  const d = kind === "stock" ? 2 : price < 5 ? 3 : 2; // 低价 ETF 用三位小数，否则 MA/高低点全被抹平
  const closes = bars.map((b) => b.close);
  const ma5 = smaAt(closes, n - 1, 5);
  const ma10 = smaAt(closes, n - 1, 10);
  const ma20 = smaAt(closes, n - 1, 20);
  const ma60 = smaAt(closes, n - 1, 60);
  const rsi14 = rsiSeries(closes, 14)[n - 1];
  const high20 = highBefore(bars, n, 20);
  const low20 = lowBefore(bars, n, 20);
  const volAvg5 = volAvgBefore(bars, n - 1, 5); // 前 5 日均量，不含今天
  const ret5 = pct(price, closes[n - 6] ?? null);
  const ret20 = pct(price, closes[n - 21] ?? null);
  const rangeWidthPct = high20 && low20 ? ((high20 - low20) / ((high20 + low20) / 2)) * 100 : null;
  const cost = T_CONFIG.costPct[classifyCodeKind(kind)] ?? T_CONFIG.costPct.etf;
  // 震荡区间里做一次 T 的价差（按区间高度的一半估算，够保守），换算成「几倍双边成本」
  const tGapPct = rangeWidthPct == null ? null : Math.min(rangeWidthPct / 2, 2);
  const tCostMult = tGapPct == null ? null : (tGapPct / 100) / (cost * 2);
  // 最近 brokenWithin 根里是否曾站上 20 日高点（突破是否刚发生）
  let brokeHigh = false;
  for (let i = Math.max(1, n - OPP_CONFIG.breakout.brokenWithin + 1); i < n; i++) {
    const hb = highBefore(bars, i, OPP_CONFIG.breakout.lookback);
    if (hb != null && bars[i].high >= hb) brokeHigh = true;
  }
  return {
    price,
    bars: n,
    ma5: px(ma5, d), ma10: px(ma10, d), ma20: px(ma20, d), ma60: px(ma60, d),
    maAligned: ma5 != null && ma10 != null && ma20 != null ? ma5 > ma10 && ma10 > ma20 : null,
    ma20GapPct: r2(pct(price, ma20)),
    rsi: r1(rsi14),
    ret5: r2(ret5),
    ret20: r2(ret20),
    high20: px(high20, d),
    low20: px(low20, d),
    distHigh20Pct: r2(pct(price, high20)),
    distLow20Pct: r2(pct(price, low20)),
    volRatio: volAvg5 ? r2((last.volume ?? 0) / volAvg5) : null,
    rangeWidthPct: r2(rangeWidthPct),
    tCostMult: r2(tCostMult),
    brokeHigh,
    atrPct: null, // 由调用方用 forecast.indicators.atr 补
  };
}

function classifyCodeKind(kind) {
  if (kind === "stock") return "stock";
  if (kind === "index") return "index";
  if (kind === "fund") return "fund";
  return "etf";
}

// ---------- 分类：每个类型先过门槛，再打分，取分最高且过门槛的那个 ----------
function gateBreakout(m) {
  const c = OPP_CONFIG.breakout;
  if (!m.brokeHigh) return null;
  if (m.distHigh20Pct == null) return null;
  if (m.distHigh20Pct > c.maxDistPct || m.distHigh20Pct < c.minDistPct) return null;
  if (m.volRatio != null && m.volRatio > c.volMax) return null; // 回踩要缩量
  if (m.ma20GapPct != null && m.ma20GapPct < -4) return null; // 已经跌回 MA20 下方太多，不算回踩
  let score = 64;
  score += m.volRatio == null ? 0 : clamp((1 - m.volRatio) * 22, 0, 10);
  score += m.maAligned ? 6 : 0;
  score += (m.ret20 ?? 0) > 0 ? 4 : 0;
  score += m.distHigh20Pct <= 0 ? 4 : 0; // 还没跌回突破位之下，更安全
  // 突破位变成支撑（回踩不破就能拿）；目标用「等距测量」= 突破位 + 区间高度的一半（不预测点位，只是量一下还能走多远）
  const entry = Math.min(m.price, m.high20);
  const height = m.high20 != null && m.low20 != null ? m.high20 - m.low20 : null;
  const target = height != null && height > 0 ? m.high20 + height * 0.5 : null;
  return { score, entry, support: entry, resistance: target };
}

function gateTrend(m, swing) {
  const c = OPP_CONFIG.trend;
  if (!swing || swing.trend !== "up") return null;
  if (m.ma20GapPct == null) return null;
  if (m.ma20GapPct > c.gapMaxPct || m.ma20GapPct < c.gapMinPct) return null; // 离均线太远=追高
  if (m.rsi != null && m.rsi > c.rsiMax) return null;
  let score = 62;
  score += m.maAligned ? 8 : 0;
  score += clamp(4 - Math.abs(m.ma20GapPct) * 1.2, 0, 6); // 越贴近 MA20 越好
  score += (m.ret20 ?? 0) > 0 ? 5 : 0;
  score += (m.volRatio != null && m.volRatio < 0.9) ? 4 : 0; // 缩量回踩更健康
  return { score, entry: swing.levels?.support?.price ?? m.ma20, support: swing.levels?.support?.price ?? m.ma20, resistance: swing.levels?.resistance?.price ?? null };
}

function gateRebound(m) {
  const c = OPP_CONFIG.rebound;
  if (m.ret5 == null || m.ret5 > c.ret5Max) return null;
  if (m.rsi == null || m.rsi > c.rsiMax) return null;
  if (m.distLow20Pct == null || m.distLow20Pct > c.nearLowPct) return null; // 要贴着 20 日低点
  if (m.volRatio != null && m.volRatio > c.volMax) return null; // 还在放量跌就别接
  let score = 60;
  score += clamp((c.rsiMax - m.rsi) * 0.8, 0, 10);
  score += clamp((-m.ret5 - Math.abs(c.ret5Max)) * 1.2, 0, 8);
  score += m.volRatio == null ? 0 : clamp((1 - m.volRatio) * 12, 0, 6);
  return { score, entry: m.low20, support: m.low20, resistance: m.ma20 };
}

function gateFlow(m, flow) {
  const c = OPP_CONFIG.flow;
  const flowPct = m.flowPct;
  if (flowPct == null || flowPct < c.minFlowPct) return null;
  if (m.chg != null && m.chg > c.maxChgPct) return null; // 已经大涨就不是「资金先动价格没动」
  if (m.ma20GapPct != null && m.ma20GapPct < c.minGapPct) return null;
  let score = 58;
  score += clamp(flowPct * 1.6, 0, 16);
  score += m.maAligned ? 6 : 0;
  score += (m.chg ?? 0) < 1.5 ? 4 : 0; // 越没涨越算「还没反应」
  // 资金异动的出手价就是现价附近（资金刚进、价格没动），支撑取 MA20 与现价的较低者
  return {
    score,
    entry: m.price,
    support: Math.min(m.ma20 ?? m.price, m.price),
    resistance: m.high20,
    flowNet: flow?.netMain ?? null,
  };
}

function gateTWindow(m, swing) {
  const c = OPP_CONFIG.twindow;
  if (!swing || swing.trend !== "range") return null;
  if (m.rangeWidthPct == null || m.rangeWidthPct < c.minWidthPct || m.rangeWidthPct > c.maxWidthPct) return null;
  if (m.tCostMult == null || m.tCostMult < c.minCostMult) return null; // 价差不够覆盖成本就别做
  let score = 56;
  score += clamp((m.tCostMult - c.minCostMult) * 3, 0, 12);
  score += clamp(m.rangeWidthPct * 1.5, 0, 6);
  return { score, entry: swing.levels?.support?.price ?? m.low20, support: swing.levels?.support?.price ?? m.low20, resistance: swing.levels?.resistance?.price ?? m.high20 };
}

// 类型优先级（同分时先给的更优先）：突破 > 趋势 > 资金 > 反弹 > 做 T
const TYPE_ORDER = ["breakout", "trend", "flow", "rebound", "twindow"];

/**
 * 单只标的 → 机会（不含：为什么的文字、失效条件，这些在 buildOpportunities 里按类型补）
 * 返回 null 表示这只标的现在没有值得说的机会。
 */
export function evalOpportunity({ code, name, kind = "etf", bars = [], quote = null, flow = null, env = null } = {}) {
  if (!code || !Array.isArray(bars) || bars.length < OPP_CONFIG.minBars) return null;
  const m = oppMetrics({ bars, quote, kind });
  if (!m) return null;
  m.chg = r2(quote?.pct ?? null);
  // 主力净额占成交额：净额是元，腾讯的成交额字段是万元（×1e4），所以 netMain/(amount*100) 就是百分比
  const amtWan = Number(quote?.amount);
  m.flowPct = flow?.netMain != null && Number.isFinite(amtWan) && amtWan > 0
    ? r2((flow.netMain / (amtWan * 1e4)) * 100)
    : null;

  const decimals = kind === "stock" ? 2 : (m.price < 5 ? 3 : 2);
  const scale = 240;
  const swing = buildSwingLine({ bars, scale });
  const swingRead = buildSwingRead({ swing, bars, price: m.price, scale });
  const forecast = buildForecast({ dailyBars: bars, mode: "daily" });
  const dailyDir = forecast?.horizons?.[0]?.dir ?? null;
  const dailyScore = forecast?.horizons?.[0]?.score ?? null;
  m.atrPct = forecast?.indicators?.atr != null ? r2((forecast.indicators.atr / m.price) * 100) : null;

  const gates = {
    breakout: gateBreakout(m),
    trend: gateTrend(m, swingRead?.ok ? swingRead : null),
    flow: gateFlow(m, flow),
    rebound: gateRebound(m),
    twindow: gateTWindow(m, swingRead?.ok ? swingRead : null),
  };
  // 大盘环境：闸门不放行时整体压分（不改变类型判定）
  const gateLevel = env?.regime?.gate ?? "ok";
  const penalty = OPP_CONFIG.envPenalty[gateLevel] ?? 0;

  const passed = TYPE_ORDER
    .map((key) => ({ key, ...(gates[key] ?? {}) , ok: !!gates[key] }))
    .filter((t) => t.ok)
    .map((t) => ({ ...t, score: clamp(t.score - penalty, 0, 100) }))
    .sort((a, b) => b.score - a.score || TYPE_ORDER.indexOf(a.key) - TYPE_ORDER.indexOf(b.key));
  if (!passed.length) return null;
  const best = passed[0];
  if (best.score < OPP_CONFIG.minScore) return null;

  // 日线方向与类型不一致时压分（例如「趋势延续」却日线偏空 → 不能算 A）
  let score = best.score;
  if (best.key === "trend" && dailyDir === "down") score -= 6;
  if (best.key === "breakout" && dailyDir === "down") score -= 4;
  if (best.key === "rebound" && dailyDir === "up") score += 2; // 强趋势里的回调更值得
  score = clamp(Math.round(score), 0, 100);

  const typeMeta = OPP_TYPES.find((t) => t.key === best.key);
  const support = best.support ?? swingRead?.levels?.support?.price ?? m.low20;
  const resistance = best.resistance ?? swingRead?.levels?.resistance?.price ?? m.high20;
  const entry = best.entry ?? m.price;
  const stop = stopOf(best.key, { support, entry, m });
  const rr = riskReward({ entry, support, resistance, stop });
  // 盈亏比是硬门槛：风险收益比 < 1 的机会直接不算（赚 1 块要冒 1 块以上风险的，不值得看）
  if (rr != null && rr < 1.0) return null;
  if (rr != null) {
    if (rr < 1.2) score -= 10;
    else if (rr < 1.6) score -= 4;
    else if (rr >= 2.5) score += 3;
    score = clamp(score, 0, 100);
  }
  // 最低分门槛在「所有压分之后」再判一次：方向不一致 / 盈亏比不足会再扣几分，
  // 只判前面那一次的话，页面上会出现 53 分这种低于门槛的卡片（门槛就形同虚设）。
  if (score < OPP_CONFIG.minScore) return null;

  return {
    code,
    name: name ?? code,
    kind,
    decimals,
    price: px(m.price, decimals),
    chg: m.chg,
    type: best.key,
    typeLabel: typeMeta.label,
    score,
    grade: score >= OPP_CONFIG.grade.a ? "A" : score >= OPP_CONFIG.grade.b ? "B" : "C",
    entry: px(entry, decimals),
    support: px(support, decimals),
    resistance: px(resistance, decimals),
    stop: px(stop, decimals),
    rr,
    reasons: reasonsOf(best.key, { m, swingRead, flow, dailyDir, dailyScore, decimals }),
    invalidate: invalidateOf(best.key, { stop, support, m, decimals }),
    winRate: null,
    samples: null,
    metrics: {
      ma20GapPct: m.ma20GapPct,
      volRatio: m.volRatio,
      rsi: m.rsi,
      flowPct: m.flowPct,
      rangePct: m.rangeWidthPct,
      tCostMult: m.tCostMult,
    },
    _strategyKey: STRATEGY_OF_TYPE[best.key] ?? null,
    _bars: bars,
  };
}

const STRATEGY_OF_TYPE = { breakout: "trend", trend: "trend", rebound: "reversion", flow: "volume", twindow: null };

function stopOf(type, { support, entry, m }) {
  const base = support ?? entry ?? m.price;
  if (type === "rebound") return base * 0.985; // 破 20 日低点 1.5% 认错
  if (type === "trend") return base * 0.985;
  if (type === "breakout") return (entry ?? base) * 0.985;
  if (type === "flow") return m.price * 0.97; // 资金驱动看的是价格没动，止损就近放 3%
  return base * 0.98; // 做 T 窗口：跌破下沿 2%
}

function riskReward({ entry, support, resistance, stop }) {
  if (entry == null || resistance == null || stop == null) return null;
  const reward = resistance - entry;
  const risk = entry - stop;
  if (!(risk > 0) || !(reward > 0)) return null;
  return r2(reward / risk);
}

function reasonsOf(type, { m, swingRead, flow, dailyDir, dailyScore, decimals }) {
  const out = [];
  const px = (v) => fmt(v, decimals);
  if (type === "breakout") {
    out.push(`最近 ${OPP_CONFIG.breakout.brokenWithin} 根里站上过 20 日高点 ${px(m.high20)}，现在回到 ${px(m.price)}（距高点 ${m.distHigh20Pct >= 0 ? "+" : ""}${m.distHigh20Pct}%）`);
    out.push(m.volRatio != null && m.volRatio < 0.95 ? `回踩是缩量的（量比 ${m.volRatio}），不是放量出货` : `量能没明显放大（量比 ${m.volRatio ?? "--"}），观察回踩是否守住`);
    if (m.maAligned) out.push("均线多头排列（MA5 > MA10 > MA20），中期方向没坏");
    if (dailyDir) out.push(`日线方向评分${dailyDir === "up" ? "偏多" : dailyDir === "down" ? "偏空" : "震荡"}${dailyScore != null ? `（${dailyScore > 0 ? "+" : ""}${dailyScore}）` : ""}`);
  } else if (type === "trend") {
    out.push(`波段结构是上升的（${swingRead?.headline ?? "高低点抬高"}）`);
    out.push(`现价 ${px(m.price)} 离 MA20 ${px(m.ma20)} 只有 ${m.ma20GapPct >= 0 ? "+" : ""}${m.ma20GapPct}%，不算追高`);
    if (m.maAligned) out.push("MA5 > MA10 > MA20，多头排列");
    if (m.rsi != null) out.push(`RSI ${m.rsi}，还没到超买区`);
  } else if (type === "rebound") {
    out.push(`近 5 日跌了 ${Math.abs(m.ret5)}%，现在贴着 20 日低点 ${px(m.low20)}（距低点 +${m.distLow20Pct}%）`);
    out.push(`RSI ${m.rsi} 进了超卖区（≤ ${OPP_CONFIG.rebound.rsiMax}）`);
    out.push(m.volRatio != null && m.volRatio < 1 ? `下跌在缩量（量比 ${m.volRatio}），抛压在衰竭` : `量比 ${m.volRatio ?? "--"}，要看能不能缩量止跌`);
  } else if (type === "flow") {
    out.push(`主力资金净流入占成交额 ${m.flowPct}%（门槛 ≥ ${OPP_CONFIG.flow.minFlowPct}%）`);
    if (m.chg != null) out.push(`今天涨幅只有 ${m.chg >= 0 ? "+" : ""}${m.chg}%，价格还没反应`);
    out.push(`距 MA20 ${m.ma20GapPct >= 0 ? "+" : ""}${m.ma20GapPct}%，不在高位追`);
  } else if (type === "twindow") {
    out.push(`震荡区间 ${px(m.low20)}—${px(m.high20)}，区间宽度 ${m.rangeWidthPct}%`);
    out.push(`T 点价差约 ${m.tCostMult} 倍双边成本，做一次 T 有肉`);
    if (swingRead?.current?.positionPct != null) out.push(`现价在区间 ${swingRead.current.positionPct}% 位置`);
  }
  return out.filter(Boolean).slice(0, 4);
}

function invalidateOf(type, { stop, support, m, decimals }) {
  const px = (v) => fmt(v, decimals);
  if (type === "breakout") return `跌破 ${px(stop)}（突破位下方 1.5%）或放量下跌，说明这次突破是假的`;
  if (type === "trend") return `跌破最近波段低点 ${px(stop)}，上升结构就断了`;
  if (type === "rebound") return `跌破 20 日低点 ${px(support)} 再往下 1.5%（${px(stop)}）就认错，不要补仓摊平`;
  if (type === "flow") return `主力资金转为净流出，或跌破 ${px(stop)}`;
  return `有效跌破区间下沿 ${px(stop)}，震荡就结束了，别在趋势里做 T`;
}

/**
 * 批量：rows = [{ code, name, kind, bars, quote, flow }]，env = buildEnv(...)
 * 排序：机会分降序 → 盈亏比降序 → 代码
 */
export function buildOpportunities({ rows = [], env = null, withBacktest = true } = {}) {
  const items = [];
  let failed = 0;
  for (const row of rows) {
    try {
      const it = evalOpportunity({ ...row, env });
      if (!it) continue;
      items.push(it);
    } catch (e) {
      failed++;
      console.error("opp_eval_failed", row?.code, e?.message ?? e);
    }
  }
  items.sort((a, b) => b.score - a.score || (b.rr ?? 0) - (a.rr ?? 0) || String(a.code).localeCompare(String(b.code)));
  const top = items.slice(0, OPP_CONFIG.maxItems);
  if (withBacktest) {
    for (const it of top) {
      const key = it._strategyKey;
      if (!key || !Array.isArray(it._bars)) continue;
      try {
        const bt = backtestStrategy(it._bars, key, { feePct: 0.08 });
        if (bt && !bt.error && bt.trades >= 3) {
          it.winRate = bt.winRate;
          it.samples = bt.trades;
        }
      } catch { /* 回测失败不影响机会本身 */ }
    }
  }
  const byType = {};
  for (const t of OPP_TYPES) byType[t.key] = top.filter((it) => it.type === t.key).length;
  return {
    items: top.map(({ _strategyKey, _bars, ...rest }) => rest),
    counts: { total: top.length, byType },
    failed,
  };
}

/** 环境总结：大盘趋势 + 闸门 + 宽度 → 一句人话 */
export function buildEnv({ market = null, breadth = null } = {}) {
  const regime = market?.regime ?? null;
  // 闸门口径沿用 M13：分数 < gateBelowScore(40) 视为暂停开新仓；40–52 之间算谨慎
  const score = regime?.score ?? null;
  // 取不到趋势分时按「谨慎」兜底：宁可少动手，别因为没数据就当成可以放心做
  const gateKey = regime?.gated ? "pause" : score == null || score < 52 ? "caution" : "ok";
  const gateLabel = gateKey === "pause" ? "暂停开新仓" : gateKey === "caution" ? "谨慎" : "可做";
  const bw = breadth?.market ?? null;
  // 拥挤度最高（也最危险）的几个行业：从宽度快照的行业列表里取，板块级没有拥挤口径
  const hot = (breadth?.industries ?? [])
    .filter((x) => x?.ok && x.crowding?.score != null)
    .sort((a, b) => (b.crowding?.score ?? 0) - (a.crowding?.score ?? 0))
    .slice(0, 3)
    .map((x) => ({ name: x.name, chg: x.avgChg ?? null, crowd: x.crowding.score, crowdLabel: x.crowding.label ?? null }));

  let note;
  if (gateKey === "pause") {
    note = "大盘趋势偏弱、闸门不让开新仓 —— 这里的机会先看着，别急着动手；真要动只能小仓试。";
  } else if (gateKey === "caution") {
    note = "大盘还在修复，机会可以跟但仓位要轻，跌破失效价立刻走。";
  } else if ((bw?.score ?? 0) >= 60) {
    note = "大盘偏暖、宽度还行 —— 结构清楚的机会可以正常跟，但别追离均线太远的。";
  } else {
    note = "大盘不温不火 —— 只做结构最清楚的一两个，剩下的等价格到位。";
  }
  return {
    regime: {
      ok: score != null,
      label: regime?.label ?? "未知",
      score: score,
      gate: gateKey,
      gateLabel,
    },
    breadth: bw ? { ok: true, up: bw.adv ?? null, down: bw.dec ?? null, score: bw.score ?? null, label: bw.label ?? "宽度" } : null,
    note,
    hot,
  };
}

// ==================== 场外（场外基金）口径 ====================
// 场外基金没有盘口、没有量能、没有分钟行情：涨停突破、资金异动、做 T 窗口这些都不成立。
// 只能用「每日净值」看：净值相对均线的偏离、回撤、连涨连跌、长期趋势有没有坏。
// 所以场外只有三类，而且都强调「按计划分批、按净值成交、别用日内思路」。
export const OPP_TYPES_OTC = [
  {
    key: "dca", label: "打折定投", tone: "up",
    desc: "长期趋势向上的基金，净值跌到 60 日均线下方 —— 同样一笔定投能买到更多份额",
    action: "按原定投计划分 2–3 次加，别一次打满；跌破前低再重新评估趋势是不是坏了",
  },
  {
    key: "dip", label: "超跌补仓", tone: "neutral",
    desc: "从近一年高点回撤超过 12%、RSI 进超卖区 —— 抛压在释放，但趋势未必已经转好",
    action: "小仓分批补，不要一次摊平；场外 15:00 前申购按当日净值确认",
  },
  {
    key: "trendhold", label: "趋势持有", tone: "up",
    desc: "净值在 60 日均线上方、20 日均线也没掉头 —— 趋势没坏，按计划持有或继续定投",
    action: "继续按计划持有/定投；跌破 60 日均线再考虑减仓",
  },
];

export const OPP_CONFIG_OTC = {
  maxItems: 8,
  minScore: 55,
  minBars: 120, // 净值不足 120 个交易日（约半年）看不出趋势
  dca: { devMaxPct: -1.5, devMinPct: -12, slopeMa60MinPct: -0.5, rsiMax: 62 },
  dip: { drawdownMinPct: 12, rsiMax: 38 },
  trendhold: { devMa60MinPct: 0, slopeMa20MinPct: -0.3, rsiMax: 78 },
  grade: { a: 76, b: 62 },
};

const OTC_TYPE_ORDER = ["dip", "dca", "trendhold"];
// 场外没有盘中止损（只能按净值申赎），所以盈亏比不能拿「3% 止损」去算，否则一堆 10 倍以上的假数字：
// 目标最多算到 +15%，认错按至少 -4% 估。这是粗口径，只用来横向比较，别当精确值。
export const OTC_RR_NOTE = "场外只能按净值申赎、没有盘中止损：盈亏比按「目标最多 +15%、认错按至少 -4%」粗估，只用来看相对值";

function otcRiskReward(nav, target, stop) {
  if (target == null || !Number.isFinite(nav) || !Number.isFinite(stop)) return null;
  const capped = Math.min(target, nav * 1.15);
  const reward = capped - nav;
  const risk = Math.max(nav - stop, nav * 0.04);
  if (!(reward > 0) || !(risk > 0)) return null;
  return r2(reward / risk);
}

/** 场外基金指标：navs = [{date, nav, pct}]（旧→新）；不足 120 根返回 null */
export function otcMetrics({ navs = [] } = {}) {
  const list = (Array.isArray(navs) ? navs : []).filter((d) => Number.isFinite(d?.nav) && d.nav > 0);
  if (list.length < OPP_CONFIG_OTC.minBars) return null;
  const n = list.length;
  const closes = list.map((d) => d.nav);
  const nav = closes[n - 1];
  const prev = closes[n - 2];
  const ma20 = smaAt(closes, n - 1, 20);
  const ma60 = smaAt(closes, n - 1, 60);
  const ma20Prev = smaAt(closes, n - 21, 20);
  const ma60Prev = smaAt(closes, n - 21, 60);
  const rsi = rsiSeries(closes, 14)[n - 1];
  const high250 = Math.max(...list.slice(-250).map((d) => d.nav));
  const low60 = Math.min(...list.slice(-60).map((d) => d.nav));
  let upDays = 0;
  let downDays = 0;
  for (let i = n - 1; i > 0; i--) {
    if (closes[i] > closes[i - 1]) { if (downDays) break; upDays++; }
    else if (closes[i] < closes[i - 1]) { if (upDays) break; downDays++; }
    else break;
  }
  return {
    nav: Number(nav.toFixed(4)),
    navDate: String(list[n - 1].date ?? ""),
    chgPct: r2(list[n - 1].pct ?? ((nav - prev) / prev) * 100),
    ma20: ma20 == null ? null : Number(ma20.toFixed(4)),
    ma60: ma60 == null ? null : Number(ma60.toFixed(4)),
    ma20GapPct: ma20 == null ? null : r2(pct(nav, ma20)),
    devMa60Pct: ma60 == null ? null : r2(pct(nav, ma60)),
    rsi: r1(rsi),
    ret20: r2(pct(nav, closes[n - 21] ?? null)),
    ret60: r2(pct(nav, closes[n - 61] ?? null)),
    drawdownPct: r2(pct(nav, high250)),
    high250: Number(high250.toFixed(4)),
    low60: Number(low60.toFixed(4)),
    upDays,
    downDays,
    ...(() => {
      const slope20 = ma20 != null && ma20Prev ? r2(pct(ma20, ma20Prev)) : null;
      const slope60 = ma60 != null && ma60Prev ? r2(pct(ma60, ma60Prev)) : null;
      return { slopeMa20Pct: slope20, slopeMa60Pct: slope60 };
    })(),
  };
}

function gateOtcDca(m) {
  const c = OPP_CONFIG_OTC.dca;
  if (m.devMa60Pct == null) return null;
  if (m.devMa60Pct > c.devMaxPct || m.devMa60Pct < c.devMinPct) return null; // 只在「小幅低于 60 日线」的区间才叫打折
  if (m.slopeMa60Pct == null || m.slopeMa60Pct < c.slopeMa60MinPct) return null; // 60 日线还在往上，才敢接
  if (m.rsi != null && m.rsi > c.rsiMax) return null;
  let score = 62;
  score += clamp(-m.devMa60Pct * 1.6, 0, 10); // 离 60 日线越远越便宜
  score += m.slopeMa60Pct >= 1 ? 5 : 0;
  score += m.rsi != null && m.rsi < 45 ? 4 : 0;
  return { score, entry: m.nav, support: Math.min(m.low60, m.ma60 ?? m.low60), resistance: m.high250 };
}

function gateOtcDip(m) {
  const c = OPP_CONFIG_OTC.dip;
  if (m.drawdownPct == null || m.drawdownPct > -c.drawdownMinPct) return null;
  if (m.rsi == null || m.rsi > c.rsiMax) return null;
  let score = 60;
  score += clamp((-m.drawdownPct - c.drawdownMinPct) * 1.2, 0, 12);
  score += clamp((c.rsiMax - m.rsi) * 0.8, 0, 8);
  score += m.slopeMa60Pct != null && m.slopeMa60Pct > 0 ? 5 : 0; // 长期趋势还在，只是短期超跌
  return { score, entry: m.nav, support: m.low60, resistance: m.ma60 ?? m.high250 };
}

function gateOtcTrendHold(m) {
  const c = OPP_CONFIG_OTC.trendhold;
  if (m.devMa60Pct == null || m.devMa60Pct < c.devMa60MinPct) return null;
  if (m.slopeMa20Pct == null || m.slopeMa20Pct < c.slopeMa20MinPct) return null;
  if (m.rsi != null && m.rsi > c.rsiMax) return null;
  if (m.ma20GapPct != null && m.ma20GapPct > 8) return null; // 已经离 20 日线太远，别在这个位置追
  let score = 58;
  score += m.slopeMa60Pct != null && m.slopeMa60Pct > 0 ? 6 : 0;
  score += clamp((m.ret60 ?? 0) * 0.4, 0, 8);
  score += m.ma20GapPct != null && Math.abs(m.ma20GapPct) < 3 ? 4 : 0;
  // 趋势持有：目标只在「离一年高点还有一段距离」时才给，已经贴着新高就不硬编一个目标价
  const target = m.high250 > m.nav * 1.03 ? m.high250 : null;
  return { score, entry: m.nav, support: m.ma60 ?? m.low60, resistance: target };
}

/** 单只场外基金 → 机会（null = 现在没什么可说的） */
export function evalOtcOpportunity({ code, name, navs = [], env = null } = {}) {
  if (!code) return null;
  const m = otcMetrics({ navs });
  if (!m) return null;
  const gates = { dip: gateOtcDip(m), dca: gateOtcDca(m), trendhold: gateOtcTrendHold(m) };
  const penalty = OPP_CONFIG.envPenalty[env?.regime?.gate ?? "ok"] ?? 0;
  const passed = OTC_TYPE_ORDER
    .filter((k) => gates[k])
    .map((k) => ({ key: k, ...gates[k], score: clamp(gates[k].score - penalty, 0, 100) }))
    .sort((a, b) => b.score - a.score || OTC_TYPE_ORDER.indexOf(a.key) - OTC_TYPE_ORDER.indexOf(b.key));
  if (!passed.length) return null;
  const best = passed[0];
  if (best.score < OPP_CONFIG_OTC.minScore) return null;
  // 场外止损：趋势持有看 60 日均线下方 3%，抄底/定投看近 60 日低点下方 3%
  const stopBase = best.key === "trendhold" ? (m.ma60 ?? m.low60) : m.low60;
  const stop = Number((stopBase * 0.97).toFixed(4));
  const rr = otcRiskReward(best.entry, best.resistance, stop);
  if (rr != null && rr < 1) return null;
  let score = Math.round(best.score);
  if (rr != null) {
    if (rr < 1.2) score -= 10;
    else if (rr < 1.6) score -= 4;
    else if (rr >= 2.5) score += 3;
  }
  score = clamp(score, 0, 100);
  // 跟场内一样：压分之后再判一次最低分，别让低于门槛的卡片漏到页面上
  if (score < OPP_CONFIG_OTC.minScore) return null;
  const meta = OPP_TYPES_OTC.find((t) => t.key === best.key);
  return {
    code,
    name: name ?? code,
    kind: "fund",
    channel: "otc",
    decimals: 4,
    price: m.nav,
    chg: m.chgPct,
    navDate: m.navDate,
    type: best.key,
    typeLabel: meta.label,
    score,
    grade: score >= OPP_CONFIG_OTC.grade.a ? "A" : score >= OPP_CONFIG_OTC.grade.b ? "B" : "C",
    entry: Number(best.entry.toFixed(4)),
    support: Number((best.support ?? m.low60).toFixed(4)),
    // 趋势持有在贴着新高时不给目标价（null → 前端显示 --），别硬编一个
    resistance: best.resistance == null ? null : Number(best.resistance.toFixed(4)),
    stop,
    rr,
    reasons: otcReasonsOf(best.key, m),
    invalidate: otcInvalidateOf(best.key, { m, stop }),
    winRate: null,
    samples: null,
    rrNote: OTC_RR_NOTE,
    metrics: {
      devMa60Pct: m.devMa60Pct,
      ma20GapPct: m.ma20GapPct,
      rsi: m.rsi,
      ret20: m.ret20,
      ret60: m.ret60,
      drawdownPct: m.drawdownPct,
      upDays: m.upDays || null,
    },
    tab: "watch",
  };
}

function otcReasonsOf(type, m) {
  const nav = m.nav.toFixed(4);
  const out = [];
  if (type === "dca") {
    out.push(`净值 ${nav}，比 60 日均线（${m.ma60?.toFixed(4) ?? "--"}）低 ${Math.abs(m.devMa60Pct).toFixed(2)}% —— 同样的定投金额能多买一点份额`);
    out.push(`60 日均线这 20 个交易日${m.slopeMa60Pct >= 0 ? `还在往上（${m.slopeMa60Pct > 0 ? "+" : ""}${m.slopeMa60Pct}%）` : `走平/微跌（${m.slopeMa60Pct}%）`}，长期趋势没明显掉头`);
    out.push(`近 60 日 ${m.ret60 == null ? "--" : `${m.ret60 > 0 ? "+" : ""}${m.ret60}%`}，RSI ${m.rsi ?? "--"}，还没到过热区`);
  } else if (type === "dip") {
    out.push(`从近一年高点（${m.high250.toFixed(4)}）回撤 ${Math.abs(m.drawdownPct).toFixed(2)}%，属于深度回调`);
    out.push(`RSI ${m.rsi} 已进超卖区（≤ ${OPP_CONFIG_OTC.dip.rsiMax}），抛压释放得比较充分`);
    out.push(m.slopeMa60Pct != null && m.slopeMa60Pct > 0 ? "60 日均线还在上行 —— 长期趋势没坏，只是短期跌多了" : "60 日均线已经走平/下行，别把它当「便宜」就重仓");
  } else {
    out.push(`净值 ${nav} 在 60 日均线（${m.ma60?.toFixed(4) ?? "--"}）上方 ${m.devMa60Pct.toFixed(2)}%，趋势没坏`);
    out.push(`20 日均线这 20 个交易日${m.slopeMa20Pct >= 0 ? "还在往上" : "略微走平"}（${m.slopeMa20Pct}%），没有掉头`);
    out.push(`近 20 日 ${m.ret20 == null ? "--" : `${m.ret20 > 0 ? "+" : ""}${m.ret20}%`}，距一年高点还有 ${Math.abs(m.drawdownPct).toFixed(2)}%`);
  }
  return out.slice(0, 4);
}

function otcInvalidateOf(type, { m, stop }) {
  if (type === "dip") return `跌破近 60 日低点 ${m.low60.toFixed(4)} 再往下 3%（净值 ${stop.toFixed(4)}）就说明还在下跌通道，别继续补`;
  if (type === "dca") return `净值跌破 ${stop.toFixed(4)}（近 60 日低点/60 日均线下方 3%）就停手，说明趋势可能真的坏了`;
  return `净值跌破 60 日均线 ${m.ma60?.toFixed(4) ?? "--"} 下方的 ${stop.toFixed(4)} 就减仓，趋势持有到趋势坏了为止`;
}

/** 批量：rows = [{ code, name, navs }]，env = buildEnv(...) */
export function buildOtcOpportunities({ rows = [], env = null } = {}) {
  const items = [];
  let failed = 0;
  for (const row of rows) {
    try {
      const it = evalOtcOpportunity({ ...row, env });
      if (it) items.push(it);
    } catch (e) {
      failed++;
      console.error("otc_eval_failed", row?.code, e?.message ?? e);
    }
  }
  items.sort((a, b) => b.score - a.score || (b.rr ?? 0) - (a.rr ?? 0) || String(a.code).localeCompare(String(b.code)));
  const top = items.slice(0, OPP_CONFIG_OTC.maxItems);
  const byType = {};
  for (const t of OPP_TYPES_OTC) byType[t.key] = top.filter((it) => it.type === t.key).length;
  return { items: top, counts: { total: top.length, byType }, failed };
}

// ================= 场外「同行业参考」（M22） =================
// 用户原话：「场外的也提供参考建议，从待选同行业挑出几个优质的作为建议」。
// 所以除了扫自己的基金，还要在**同一个行业里**挑几只数据更好的场外基金，摆在一起让用户比。
// 口径：只用公开数据（近一年收益 / 近一年最大回撤 / 夏普 / 规模 / 费率），**不是推荐买入**，也预测不了收益。
export const OTC_PICK_CONFIG = {
  maxIndustries: 3,       // 一次最多看三个行业，扫太多上游顶不住
  candidatesPerIndustry: 6, // 每个行业先取 6 只算指标，挑前 3
  basicLookups: 5,          // 规模/夏普/费率只给分数靠前的几只补，省上游请求
  fundsPerIndustry: 3,
  minBars: 250,           // 近一年都不到一岁的基金没有「近一年」可比
  minScaleYi: 1,          // 规模 < 1 亿单独标注（有清盘风险），但不直接丢
  weights: { ret: 40, drawdown: 30, sharpe: 20, scale: 10 },
  grade: { a: 75, b: 60 },
};

/** 综合分：同类相对好坏，不是收益预测。40% 近一年收益 + 30% 回撤 + 20% 夏普 + 10% 规模 */
export function otcQualityScore({ ret1yPct = null, maxDrawdownPct = null, sharpe1y = null, scaleYi = null } = {}) {
  const w = OTC_PICK_CONFIG.weights;
  const retN = ret1yPct == null ? 0.5 : clamp((clamp(ret1yPct, -30, 40) + 30) / 70, 0, 1);
  const ddN = maxDrawdownPct == null ? 0.5 : 1 - clamp(Math.abs(maxDrawdownPct), 0, 60) / 60;
  const shN = sharpe1y == null ? 0.5 : clamp((sharpe1y + 1.5) / 3, 0, 1);
  const scN = scaleYi == null ? 0.5 : clamp(Math.log10(Math.max(scaleYi, 0.5) / 0.5) / 2, 0, 1);
  // 保留两位小数：同类里差 0.1 分也要能排出先后（先取整会把大家挤成同一个分）
  const score = Number((retN * w.ret + ddN * w.drawdown + shN * w.sharpe + scN * w.scale).toFixed(2));
  const grade = score >= OTC_PICK_CONFIG.grade.a ? "A" : score >= OTC_PICK_CONFIG.grade.b ? "B" : "C";
  return { score: Number(clamp(score, 0, 100).toFixed(2)), grade };
}

/** 近 245 个净值里的区间最大回撤（%），和东财的 MAXRETRA1 不同源，所以统一自己算，别混着比 */
function otcMaxDrawdownPct(navs = [], days = 245) {
  const win = navs.slice(-days);
  let peak = -Infinity;
  let dd = 0;
  for (const d of win) {
    peak = Math.max(peak, d.nav);
    if (peak > 0) dd = Math.min(dd, ((d.nav - peak) / peak) * 100);
  }
  return Number(dd.toFixed(1));
}

/** 同行业参考里的一条理由（1-3 条，只讲数据，不讲「会涨」） */
export function otcPickReasons({ ret1yPct, maxDrawdownPct, sharpe1y, scaleYi, ratePct } = {}) {
  const out = [];
  if (ret1yPct != null) out.push(`近一年 ${ret1yPct > 0 ? "+" : ""}${ret1yPct}%`);
  if (maxDrawdownPct != null) out.push(`近一年最大回撤 ${maxDrawdownPct}%`);
  // 第三条只挑一条最有信息量的：规模太小要提醒、申购费 0 要说明、夏普好要夸一句，其余给规模
  if (scaleYi != null && scaleYi < OTC_PICK_CONFIG.minScaleYi) out.push(`规模只有 ${scaleYi} 亿，偏小（有清盘风险）`);
  else if (ratePct != null && ratePct === 0) out.push("申购费 0（C 类按销售服务费计）");
  else if (sharpe1y != null && sharpe1y > 0.3) out.push(`夏普 ${sharpe1y}，波动换来的收益还算划算`);
  else if (scaleYi != null) out.push(`规模 ${scaleYi} 亿`);
  return out.slice(0, 3);
}

// ==================== 场外「按板块看」：板块到了补仓节点才推荐，再挑同板块基金（M23）====================
// 用户要的是：「根据不同板块，到了可以补仓的节点就显示这个板块，板块里给几只强势优质的基金，可以加自选」。
// 所以判定在**板块指数**这一层（不是单只基金）：回撤够深 + RSI 进超卖 → 超跌；趋势没坏但跌破 MA60 → 打折定投；
// 站上 MA60 且不超买 → 趋势还在。都不满足 → 先别动（不展示）。
export const OTC_BOARD_CONFIG = {
  maxBoards: 3,          // 一次最多给 3 个板块，多了变清单没用
  dip: { dd250: -12, rsi: 38 },       // 超跌补仓：近一年回撤 ≥ 12% 且 RSI ≤ 38
  dca: { dd250: -25, distMa60: -1 },   // 打折定投：趋势向上/修复中 + 至少跌破 60 日均线 1%（贴着线不算打折）
  trendhold: { rsi: 68, distMa60: 2 }, // 趋势还在：站上 60 日均线但离它不超过 2%（离太远就是追高，不是补仓点）
};

const boardTone = (state) => (state === "dip" ? "down" : state === "watch" ? "neutral" : "up");

/**
 * 板块节点徽标。同一档要分两种说法：你手上**没有**这个板块的基金 → 这是「开仓」；
 * 已经有 → 才是「补仓」。场外既能开仓也能补仓，别把开仓说成补仓。
 */
export function otcBoardActionLabel(state, holds = false) {
  if (state === "dip") return holds ? "超跌了 · 可补仓" : "超跌了 · 可开仓";
  if (state === "dca") return holds ? "打折了 · 可补仓" : "打折了 · 可开仓";
  if (state === "trendhold") return holds ? "趋势还在 · 继续拿" : "趋势还在 · 可开新仓";
  return "先别动";
}
const boardLabel = (state) => otcBoardActionLabel(state, true);

/**
 * 板块指数（trendOf 的结果）→ 补仓节点判定。
 * @returns {{state, stateLabel, stateTone, priority, why, signals}|null}
 */
export function otcBoardState(t) {
  if (!t || t.ok === false) return null;
  const { trend, dd250, rsi14, above60, ret20, ret60, ma60, close, slope60 } = t;
  const dd = dd250 ?? null;
  const rsi = rsi14 ?? null;
  const distMa60 = ma60 && close ? Number(((close / ma60 - 1) * 100).toFixed(1)) : null;
  const signals = [
    { label: "近一年回撤", value: dd == null ? "--" : `${dd}%`, tone: "down" },
    { label: "RSI", value: rsi == null ? "--" : String(rsi), tone: rsi != null && rsi <= 38 ? "down" : rsi != null && rsi >= 70 ? "up" : "neutral" },
    { label: "距60日线", value: distMa60 == null ? "--" : `${distMa60 > 0 ? "+" : ""}${distMa60}%`, tone: distMa60 == null ? "neutral" : distMa60 > 0 ? "up" : "down" },
    { label: "20日", value: ret20 == null ? "--" : `${ret20 > 0 ? "+" : ""}${ret20}%`, tone: ret20 == null ? "neutral" : ret20 > 0 ? "up" : "down" },
    { label: "60日", value: ret60 == null ? "--" : `${ret60 > 0 ? "+" : ""}${ret60}%`, tone: ret60 == null ? "neutral" : ret60 > 0 ? "up" : "down" },
  ];

  // ① 超跌补仓：跌够了才谈补，而且 RSI 得真的进超卖区（光跌不算）
  if (dd != null && dd <= OTC_BOARD_CONFIG.dip.dd250 && rsi != null && rsi <= OTC_BOARD_CONFIG.dip.rsi) {
    const depth = Math.abs(dd) - Math.abs(OTC_BOARD_CONFIG.dip.dd250);
    return {
      state: "dip",
      stateLabel: boardLabel("dip"),
      stateTone: boardTone("dip"),
      // 到位程度：回撤越深、RSI 越低越靠前
      priority: Number((100 + depth + (OTC_BOARD_CONFIG.dip.rsi - rsi)).toFixed(2)),
      why: `板块较近一年高点回撤 ${Math.abs(dd).toFixed(1)}%、RSI ${rsi} 进了超卖区 —— 抛压在释放，但趋势未必已经转好，所以是「分批补」不是「一把梭」`,
      signals,
    };
  }
  // ② 打折定投：趋势没坏（向上/修复中），但已经跌破 60 日均线 —— 同样的钱能多买份额
  const trendOk = trend === "up" || trend === "recover";
  if (trendOk && above60 === false && distMa60 != null && distMa60 <= OTC_BOARD_CONFIG.dca.distMa60
    && (dd == null || dd >= OTC_BOARD_CONFIG.dca.dd250)) {
    return {
      state: "dca",
      stateLabel: boardLabel("dca"),
      stateTone: boardTone("dca"),
      priority: Number((80 + Math.abs(distMa60 ?? 0) + Math.max(0, slope60 ?? 0)).toFixed(2)),
      why: `板块趋势还是${trend === "up" ? "向上" : "修复中"}，但已经跌破 60 日均线 ${Math.abs(distMa60 ?? 0)}% —— 同样一笔定投能买到更多份额（趋势坏了就停）`,
      signals,
    };
  }
  // ③ 趋势还在：站上 60 日均线、不超买 —— 回调可以按计划接，不用等更便宜
  if (trend === "up" && above60 === true && distMa60 != null && distMa60 <= OTC_BOARD_CONFIG.trendhold.distMa60
    && (rsi == null || rsi <= OTC_BOARD_CONFIG.trendhold.rsi)) {
    return {
      state: "trendhold",
      stateLabel: boardLabel("trendhold"),
      stateTone: boardTone("trendhold"),
      priority: Number((50 + (slope60 ?? 0)).toFixed(2)),
      why: `板块趋势向上、站上 60 日均线，RSI ${rsi ?? "--"} 还没超买 —— 回调可以按原计划接，追高就没必要了`,
      signals,
    };
  }
  return {
    state: "watch",
    stateLabel: boardLabel("watch"),
    stateTone: boardTone("watch"),
    priority: 0,
    why: `还没到补仓位（回撤 ${dd == null ? "--" : `${dd}%`}、RSI ${rsi ?? "--"}、${above60 ? "在 60 日线上方" : "在 60 日线下方"}）—— 先加自选盯着`,
    signals,
  };
}

/**
 * 板块卖出侧提醒：只看**你手上有的板块**（没买的东西不需要让你卖）。
 * - exit：趋势已经破坏（跌破 60 日线、120 日线，中期斜率还在往下）→ 该减，别再加；
 * - reduce：趋势转弱（跌破 20 日线且 60 日线开始下压），或者涨到高位超买（离一年高点不到 2%、RSI ≥ 78）→ 先减一点。
 * 卖出侧永远比买入侧保守：宁可说「先减一点」，不说「清仓」。
 */
export function otcBoardSellState(t) {
  if (!t || t.ok === false) return null;
  const { trend, dd250, rsi14, above20, above60, above120, slope60 } = t;
  const dd = dd250 ?? null;
  const rsi = rsi14 ?? null;
  const distMa60 = t.ma60 && t.close ? Number(((t.close / t.ma60 - 1) * 100).toFixed(1)) : null;
  const signals = [
    { label: "近一年回撤", value: dd == null ? "--" : `${dd}%`, tone: "down" },
    { label: "RSI", value: rsi == null ? "--" : String(rsi), tone: rsi != null && rsi >= 70 ? "up" : rsi != null && rsi <= 38 ? "down" : "neutral" },
    { label: "距60日线", value: distMa60 == null ? "--" : `${distMa60 > 0 ? "+" : ""}${distMa60}%`, tone: distMa60 == null ? "neutral" : distMa60 > 0 ? "up" : "down" },
    { label: "20日", value: t.ret20 == null ? "--" : `${t.ret20 > 0 ? "+" : ""}${t.ret20}%`, tone: (t.ret20 ?? 0) > 0 ? "up" : "down" },
    { label: "60日", value: t.ret60 == null ? "--" : `${t.ret60 > 0 ? "+" : ""}${t.ret60}%`, tone: (t.ret60 ?? 0) > 0 ? "up" : "down" },
  ];

  // 趋势破坏：三条均线全丢 + 中期斜率明显下压
  if (trend === "down" && above60 === false && above120 === false && (slope60 ?? 0) < -0.5) {
    return {
      state: "exit",
      stateLabel: "趋势坏了 · 该减",
      stateTone: "down",
      priority: Number((100 + Math.abs(slope60 ?? 0) + Math.abs(dd ?? 0) / 2).toFixed(2)),
      why: `板块跌破 60 日和 120 日均线，中期斜率 ${slope60 ?? "--"}%（还在往下）—— 这不叫回调，是趋势走坏了`,
      action: "别再往里补了：先减一半，剩下的看它能不能重新站回 60 日线；站不回来就继续减",
      signals,
    };
  }
  // 涨到高位：离一年高点很近但 RSI 已经超买 → 分批止盈，不是让你清仓
  if (trend === "up" && (rsi ?? 0) >= 78 && (dd ?? -99) >= -2) {
    return {
      state: "reduce",
      stateLabel: "涨到高位 · 分批减",
      stateTone: "neutral",
      priority: Number((80 + (rsi ?? 0) - 70).toFixed(2)),
      why: `板块离一年高点只剩 ${Math.abs(dd ?? 0).toFixed(1)}%，RSI ${rsi} 已经超买 —— 涨得急的时候先落一部分，比事后后悔强`,
      action: "分批止盈：先减 1/3，剩下的按 20 日线跟，跌破 20 日线再减一档",
      signals,
    };
  }
  // 趋势转弱：跌破 20 日线且 60 日线开始下压
  if (trend === "down" || (above20 === false && (slope60 ?? 0) < 0)) {
    return {
      state: "reduce",
      stateLabel: "走弱了 · 先减一点",
      stateTone: "neutral",
      priority: Number((70 + Math.abs(slope60 ?? 0)).toFixed(2)),
      why: `板块已经跌破 20 日线、60 日线斜率 ${slope60 ?? "--"}% 转平或下压 —— 结构在变弱`,
      action: "先把浮盈落一部分，别再补；等它重新站上 20 日线再考虑加回来",
      signals,
    };
  }
  return null;
}

/**
 * 板块离「最近的一个补仓节点」还差多远（0 = 已经到了）。单位大致是「几个百分点 / 几个 RSI 点」，
 * 只用来给「还没到位」的板块排序（先看谁最接近），不参与任何阈值判定。
 */
export function otcBoardGap(t) {
  if (!t || t.ok === false) return Infinity;
  const dd = t.dd250 ?? 0;
  const rsi = t.rsi14 ?? 50;
  const distMa60 = t.ma60 && t.close ? (t.close / t.ma60 - 1) * 100 : null;
  const gaps = [];
  // 离「超跌」差多远：回撤还差多少、RSI 还高多少（RSI 1 点算 0.4 个百分点）
  gaps.push(Math.max(0, dd - OTC_BOARD_CONFIG.dip.dd250) + Math.max(0, rsi - OTC_BOARD_CONFIG.dip.rsi) * 0.4);
  // 离「打折」差多远：趋势得是对的，再看离 60 日线的距离
  if (t.trend === "up" || t.trend === "recover") {
    gaps.push(distMa60 == null ? 99 : Math.max(0, distMa60 - OTC_BOARD_CONFIG.dca.distMa60));
  }
  // 离「趋势还在」差多远：离 60 日线超过 2% 就是追高，差多少
  if (t.trend === "up") {
    gaps.push(distMa60 == null ? 99 : Math.max(0, distMa60 - OTC_BOARD_CONFIG.trendhold.distMa60));
  }
  return Number(Math.min(...gaps).toFixed(2));
}

/** 份额类别：末尾括号里的（含 LOF）A/C/E/I/Y/F/T，或直接挂在末尾的份额字母；ETF/LOF/QDII 这类词尾不算 */
export function otcShareClass(name) {
  const n = String(name ?? "").trim();
  if (!n) return "";
  const inParen = n.match(/\(([A-Z]{1,3})\)\s*$/);
  if (inParen) return inParen[1];
  if (/(ETF|LOF|QDII|FOF)\s*$/.test(n)) return "";
  const tail = n.match(/([A-Z])\s*$/);
  return tail ? tail[1] : "";
}

/** 单只基金的位置徽标：没持仓时把「补仓」改成「开仓」（同一档，两种说法） */
export function otcFundActionLabel(verdict, holds = false) {
  if (holds) return null;
  if (verdict === "dip") return "超跌 · 可开仓";
  if (verdict === "dca") return "打折 · 可开仓";
  if (verdict === "trendhold") return "趋势还在";
  return null;
}

/** 把一组基金的综合分换成「同类百分位」（100 = 同类最好，0 = 最差），评级也按百分位给 */
export function applyOtcPercentiles(funds = []) {
  const n = funds.length;
  if (!n) return [];
  const sorted = [...funds].sort((a, b) => (b.rawScore ?? b.score ?? 0) - (a.rawScore ?? a.score ?? 0));
  const out = [];
  sorted.forEach((f, i) => {
    const pct = n === 1 ? 100 : Math.round(((n - 1 - i) / (n - 1)) * 100);
    out.push({
      ...f,
      score: pct,
      grade: pct >= 66 ? "A" : pct >= 33 ? "B" : "C",
      rankInIndustry: i + 1,
      totalInIndustry: n,
    });
  });
  return out;
}

/**
 * 同行业候选排序（纯函数）。
 * rows = [{ code6, name, navs, basic }]，basic 可缺（缺就只用净值口径）。
 * 返回按综合分降序的基金对象（已算好 verdict / reasons / 指标），最多 limit 条。
 */
export function rankOtcPickFunds(rows = [], { limit = OTC_PICK_CONFIG.fundsPerIndustry, exclude = [], scoring = "percentile" } = {}) {
  const skip = new Set(exclude.map((c) => String(c).replace(/\D/g, "").slice(-6)));
  const out = [];
  for (const row of rows) {
    const code6 = String(row?.code6 ?? "").replace(/\D/g, "").slice(-6);
    if (!/^\d{6}$/.test(code6) || skip.has(code6)) continue;
    const navs = Array.isArray(row?.navs) ? row.navs : [];
    if (navs.length < OTC_PICK_CONFIG.minBars) continue;
    let m = null;
    try {
      m = otcMetrics({ navs });
    } catch {
      m = null;
    }
    if (!m) continue;
    const basic = row?.basic ?? null;
    // 近一年收益直接按净值算（约 244 个交易日），不依赖东财的区间收益字段
    const first = navs[Math.max(0, navs.length - 1 - 244)];
    const ret1yCalc = first?.nav ? Number((((m.nav - first.nav) / first.nav) * 100).toFixed(2)) : null;
    const q = {
      code6,
      code: `f${code6}`,
      name: String(basic?.name ?? row?.name ?? code6),
      shareClass: otcShareClass(basic?.name ?? row?.name),
      nav: m.nav,
      navDate: m.navDate,
      ret1yPct: ret1yCalc,
      maxDrawdownPct: otcMaxDrawdownPct(navs),
      sharpe1y: basic?.sharpe1y ?? null,
      scaleYi: basic?.scaleYi ?? null,
      ratePct: basic?.ratePct ?? null,
    };
    const { score: rawScore } = otcQualityScore(q);
    let verdict = "none";
    try {
      const it = evalOtcOpportunity({ code: q.code, name: q.name, navs, env: null });
      if (it) verdict = it.type;
    } catch {
      verdict = "none";
    }
    const meta = OPP_TYPES_OTC.find((t) => t.key === verdict);
    out.push({
      ...q,
      verdict,
      verdictLabel: meta?.label ?? "暂无位置",
      verdictTone: meta?.tone ?? "neutral",
      rawScore,
      score: rawScore,
      grade: "C",
      reasons: otcPickReasons(q),
    });
  }
  // 默认把「综合分」换成同类里的百分位（100 = 同类最好）：绝对分在熊市里全挤在中位数，看不出谁强
  const scored = scoring === "percentile" ? applyOtcPercentiles(out) : out;
  scored.sort((a, b) => b.score - a.score || (b.ret1yPct ?? -999) - (a.ret1yPct ?? -999) || a.code6.localeCompare(b.code6));
  return scored.slice(0, limit);
}
