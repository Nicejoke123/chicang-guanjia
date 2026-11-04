// M13 市场状态（趋势市）判定 + 板块趋势/拐点（纯函数，无网络、无数据库）
//
// 目的：
// 1) 给买卖建议加「趋势市闸门」——空头趋势里 F1/E1/G1 这类补仓建议会无穷无尽，
//    必须按市场状态降级 + 限频；熊市该做的是止损/观望，而不是越跌越买。
// 2) 全市场板块视角：哪些板块在向上、哪些还在向下，以及最近发生的拐点（金叉/死叉/收复60日线/跌破）。
//
// 设计原则：
// - 指数与板块用同一套趋势判定（MA5/20/60/120 + 斜率 + 20/60 日涨幅 + 250 日回撤），口径可解释；
// - 状态分四档：up（向上）/ recover（修复中）/ range（震荡）/ down（向下），拐点单独标；
// - 拐点只认「最近 10 个交易日内发生」的均线交叉/关键位突破，避免把陈年拐点当新信号；
// - 闸门逻辑是纯函数 gateAdvices()，输入建议列表 + 市场状态，输出降级/限频后的列表，
//   便于单测，不依赖数据库。

import { smaSeries, rsiSeries } from "./signals.mjs";

// 宽基指数（判定「趋势市」）：沪深300 权重最高，上证代表情绪，创业板代表风险偏好
export const INDEX_UNIVERSE = [
  { key: "hs300", name: "沪深300", code: "sh000300", weight: 0.5 },
  { key: "sse", name: "上证指数", code: "sh000001", weight: 0.25 },
  { key: "cyb", name: "创业板指", code: "sz399006", weight: 0.25 },
];

// 板块代理：行业/主题 ETF（可直接交易，且都有 260+ 根日线）
export const SECTOR_UNIVERSE = [
  { key: "semi", name: "半导体", code: "sh512480", group: "科技" },
  { key: "tech", name: "科技", code: "sh515000", group: "科技" },
  { key: "internet", name: "中概互联", code: "sh513050", group: "科技" },
  { key: "medicine", name: "医药", code: "sh512010", group: "医药消费" },
  { key: "medical", name: "医疗", code: "sh512170", group: "医药消费" },
  { key: "liquor", name: "白酒", code: "sh512690", group: "医药消费" },
  { key: "consume", name: "消费", code: "sz159928", group: "医药消费" },
  { key: "farm", name: "农业", code: "sz159825", group: "医药消费" },
  { key: "bank", name: "银行", code: "sh512800", group: "金融地产" },
  { key: "broker", name: "券商", code: "sh512000", group: "金融地产" },
  { key: "estate", name: "房地产", code: "sh512200", group: "金融地产" },
  { key: "military", name: "军工", code: "sh512660", group: "制造能源" },
  { key: "newcar", name: "新能源车", code: "sh515030", group: "制造能源" },
  { key: "solar", name: "光伏", code: "sh515790", group: "制造能源" },
  { key: "coal", name: "煤炭", code: "sh515220", group: "制造能源" },
  { key: "metal", name: "有色", code: "sh512400", group: "制造能源" },
  { key: "dividend", name: "红利", code: "sh510880", group: "防御" },
  { key: "gold", name: "黄金", code: "sh518880", group: "防御" },
];

export const TREND_LABEL = { up: "向上", recover: "修复中", range: "震荡", down: "向下" };

// 闸门参数：低于该分的市场状态会限制补仓类建议
export const GATE_CONFIG = {
  gateBelowScore: 40, // 偏弱/空头趋势
  gateRules: ["F1", "E1", "G1"],
  cooldownDays: 7, // 同一 code+规则 的买入建议冷却期（自然日 ≈5 个交易日）
  stateLabels: { bull: "多头趋势", range: "震荡市", weak: "偏弱市", bear: "空头趋势" },
};

const round2 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);

// 评分按趋势档位收敛：向上 ≥65、修复中 45-80、震荡 30-70、向下 ≤40
function alignScore(trend, raw) {
  const v = clamp(raw, 0, 100);
  if (trend === "up") return Math.max(v, 65);
  if (trend === "recover") return clamp(v, 45, 80);
  if (trend === "range") return clamp(v, 30, 70);
  return Math.min(v, 40);
}
const pct = (a, b) => (b ? (a / b - 1) * 100 : null);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function at(arr, i) {
  return arr?.[i] ?? null;
}

// 单标的趋势判定（指数与板块共用）
export function trendOf(bars) {
  if (!Array.isArray(bars) || bars.length < 130) return { ok: false, error: "kline_too_short" };
  const closes = bars.map((b) => b.close);
  const n = closes.length;
  const i = n - 1;
  const ma5 = smaSeries(closes, 5);
  const ma20 = smaSeries(closes, 20);
  const ma60 = smaSeries(closes, 60);
  const ma120 = smaSeries(closes, 120);
  const rsi14 = rsiSeries(closes, 14);
  const close = closes[i];
  const c20 = at(ma20, i);
  const c60 = at(ma60, i);
  const c120 = at(ma120, i);
  // MA60 的 10 日斜率（%/10日）：中期是在抬升还是下压
  const slope60 = c60 != null && at(ma60, i - 10) ? (c60 / at(ma60, i - 10) - 1) * 100 : null;
  const hi250 = Math.max(...closes.slice(-250));
  const dd250 = hi250 ? (close / hi250 - 1) * 100 : null;

  const above20 = c20 != null && close > c20;
  const above60 = c60 != null && close > c60;
  const above120 = c120 != null && close > c120;
  const bullAlign = c20 != null && c60 != null && c20 > c60;
  const rising = slope60 != null && slope60 > 0.15;

  let trend;
  if (above20 && bullAlign && rising) trend = "up";
  else if (above20 && !bullAlign && (slope60 == null || slope60 >= -0.15)) trend = "recover";
  else if (!above20 && bullAlign) trend = "range";
  else if (!above20 && !bullAlign && (slope60 == null || slope60 <= 0)) trend = "down";
  else trend = "range";

  return {
    ok: true,
    trend,
    close: round2(close),
    date: bars[i].date,
    ma5: round2(at(ma5, i)),
    ma20: round2(c20),
    ma60: round2(c60),
    ma120: round2(c120),
    slope60: round2(slope60),
    rsi14: round2(at(rsi14, i)),
    ret5: round2(pct(close, closes[i - 5])),
    ret20: round2(pct(close, closes[i - 20])),
    ret60: round2(pct(close, closes[i - 60])),
    dd250: round2(dd250),
    above20,
    above60,
    above120,
    bullAlign,
    rising,
    // 0-100：均线结构 40 + 中期斜率 20 + 动量 20 + 相对位置 20，再按趋势档位收敛，
    // 避免出现「震荡却 74 分」这种与档位矛盾的数字（评分用于排序/闸门，档位用于展示）
    score: round2(
      alignScore(
        trend,
        40 * ((above20 ? 0.5 : 0) + (bullAlign ? 0.5 : 0))
        + 20 * (rising ? 1 : slope60 != null && slope60 > -0.15 ? 0.5 : 0)
        + 20 * clamp(((pct(close, closes[i - 20]) ?? 0) + 10) / 20, 0, 1)
        + 20 * clamp(((dd250 ?? -50) + 30) / 30, 0, 1),
      ),
    ),
  };
}

// 拐点识别：最近 10 个交易日内发生的均线交叉 / 关键位突破 / 中期斜率翻转
export function turningPoint(bars, lookback = 10) {
  if (!Array.isArray(bars) || bars.length < 130) return null;
  const closes = bars.map((b) => b.close);
  const ma5 = smaSeries(closes, 5);
  const ma20 = smaSeries(closes, 20);
  const ma60 = smaSeries(closes, 60);
  const n = closes.length;
  const events = [];
  for (let i = n - 1; i > n - 1 - lookback && i >= 65; i--) {
    const prev = i - 1;
    const f5 = at(ma5, i), f5p = at(ma5, prev);
    const f20 = at(ma20, i), f20p = at(ma20, prev);
    const f60 = at(ma60, i), f60p = at(ma60, prev);
    const c = closes[i], cp = closes[prev];
    if (f5 == null || f20 == null || f60 == null || f5p == null || f20p == null || f60p == null) continue;
    // 中期斜率翻转（10 日）
    const s = f60 - at(ma60, i - 10);
    const sp = f60p - at(ma60, prev - 10);
    const daysAgo = n - 1 - i;
    if (cp <= f60p && c > f60) events.push({ type: "up", kind: "reclaim60", daysAgo, date: bars[i].date, why: `收盘 ${round2(c)} 收复 MA60 ${round2(f60)}` });
    else if (cp >= f60p && c < f60) events.push({ type: "down", kind: "break60", daysAgo, date: bars[i].date, why: `收盘 ${round2(c)} 跌破 MA60 ${round2(f60)}` });
    else if (f5p <= f20p && f5 > f20) events.push({ type: "up", kind: "golden", daysAgo, date: bars[i].date, why: `MA5 ${round2(f5)} 上穿 MA20 ${round2(f20)}（金叉）` });
    else if (f5p >= f20p && f5 < f20) events.push({ type: "down", kind: "death", daysAgo, date: bars[i].date, why: `MA5 ${round2(f5)} 下穿 MA20 ${round2(f20)}（死叉）` });
    if (s != null && sp != null && sp <= 0 && s > 0) events.push({ type: "up", kind: "slope60", daysAgo, date: bars[i].date, why: "MA60 斜率由平/降转升" });
    else if (s != null && sp != null && sp >= 0 && s < 0) events.push({ type: "down", kind: "slope60", daysAgo, date: bars[i].date, why: "MA60 斜率由平/升转降" });
  }
  if (!events.length) return null;
  // 越近越优先；同一天内优先「关键位突破 > 均线交叉 > 斜率翻转」
  const rank = { reclaim60: 0, break60: 0, golden: 1, death: 1, slope60: 2 };
  events.sort((a, b) => a.daysAgo - b.daysAgo || rank[a.kind] - rank[b.kind]);
  return { ...events[0], recent: events[0].daysAgo <= 5 };
}

// 单板块：趋势 + 拐点 + 相对沪深300 强弱
export function sectorTrend(bars, benchRet20 = null) {
  const t = trendOf(bars);
  if (!t.ok) return { ok: false, error: t.error };
  const turn = turningPoint(bars);
  return {
    ok: true,
    ...t,
    turn,
    rel20: t.ret20 != null && benchRet20 != null ? round2(t.ret20 - benchRet20) : null,
  };
}

// 市场状态：指数加权分数 55% + 板块广度 45%，四档
export function marketRegime(indexTrends, sectors = []) {
  const byKey = indexTrends ?? {};
  let idxScore = 0;
  let wSum = 0;
  for (const meta of INDEX_UNIVERSE) {
    const t = byKey[meta.key];
    if (!t?.ok) continue;
    idxScore += (t.score ?? 50) * meta.weight;
    wSum += meta.weight;
  }
  idxScore = wSum ? idxScore / wSum : 50;
  const valid = sectors.filter((s) => s?.ok);
  const breadth = valid.length
    ? valid.filter((s) => s.trend === "up" || s.trend === "recover").length / valid.length
    : null;
  const score = round2(breadth == null ? idxScore : idxScore * 0.55 + breadth * 100 * 0.45);
  const state = score >= 65 ? "bull" : score >= 40 ? "range" : score >= 25 ? "weak" : "bear";
  const label = GATE_CONFIG.stateLabels[state];
  const upCount = valid.filter((s) => s.trend === "up").length;
  const recoverCount = valid.filter((s) => s.trend === "recover").length;
  const downCount = valid.filter((s) => s.trend === "down").length;
  return {
    state,
    label,
    score,
    gateBelow: GATE_CONFIG.gateBelowScore,
    cooldownDays: GATE_CONFIG.cooldownDays,
    gated: score < GATE_CONFIG.gateBelowScore,
    indexScore: round2(idxScore),
    breadth: breadth == null ? null : round2(breadth * 100),
    counts: { up: upCount, recover: recoverCount, range: valid.length - upCount - recoverCount - downCount, down: downCount, total: valid.length },
    as_of: valid[0]?.date ?? null,
    advice:
      score >= 65
        ? "顺势：趋势向上，买入信号可执行，卖出按纪律止盈"
        : score >= 40
          ? "震荡：买卖信号都只做半仓，突破确认后再加"
          : "逆势：空头/偏弱市场，补仓类建议已降级限流，优先控制回撤、等拐点确认",
  };
}

// 趋势市闸门：空头/偏弱市场里把补仓类买入建议降级为观察并限频
export function gateAdvices(advices, regime, { today, recent = [] } = {}) {
  const list = Array.isArray(advices) ? advices : [];
  if (!regime?.gated) return { advices: list, gatedCount: 0, droppedCount: 0 };
  const gateRules = new Set(GATE_CONFIG.gateRules);
  const from = today ? addDaysStr(today, -GATE_CONFIG.cooldownDays) : null;
  const recentSet = new Set();
  for (const r of recent) {
    if (r?.action !== "buy") continue;
    if (!gateRules.has(r.rule_id)) continue;
    // 同一天的历史记录是「本次重算前的旧结果」，不算冷却（否则同一天点两次刷新，建议会凭空消失）
    if (today && r.advice_date && r.advice_date >= today) continue;
    if (from && r.advice_date && r.advice_date < from) continue;
    recentSet.add(`${r.code}|${r.rule_id}`);
  }
  let gatedCount = 0;
  let droppedCount = 0;
  const out = [];
  for (const a of list) {
    if (a.action !== "buy" || !gateRules.has(a.rule_id)) {
      out.push(a);
      continue;
    }
    if (recentSet.has(`${a.code}|${a.rule_id}`)) {
      // 冷却期内重复触发 → 直接不生成（这就是「买入无穷无尽」的根治点）
      droppedCount++;
      continue;
    }
    gatedCount++;
    out.push({
      ...a,
      action: "watch",
      severity: "info",
      reason: `${a.reason}｜已限流：当前市场「${regime.label}」（${regime.score}/100），补仓类建议降级为观察，每 ${GATE_CONFIG.cooldownDays} 天最多提示一次`,
      detail: { ...(a.detail ?? {}), gated: { state: regime.state, label: regime.label, score: regime.score } },
    });
  }
  return { advices: out, gatedCount, droppedCount };
}

function addDaysStr(dateStr, n) {
  const t = Date.parse(`${dateStr}T00:00:00Z`) + n * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}
