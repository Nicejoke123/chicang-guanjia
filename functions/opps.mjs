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
