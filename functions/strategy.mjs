// M38 看盘「今日操作」：按这只票自己的日线历史，回测几种打法，给出胜率 + 今天触发了哪条。
//
// 用户 2026-12-23：「重新梳理看盘功能…尤其做 T 功能，我一般来说是第一天买，第二天卖，或者日间先卖后买这种，
// 能不能给我根据不同的股票设计出胜率最高的策略，比如建议持仓，建议加仓等等」。
//
// 纯函数、无网络、无数据库。输入看盘的日线（约两年，最多 500 根）+ 实时行情。
//
// 五种「打法」（都只用收盘价 / 开盘价 / 最高价，规则固定、可复核；都在**已收盘**的日线上回测，今天不算样本）：
//   1) overnight   隔日 T     ：任意一天尾盘买 → 次日尾盘卖           （用户：「第一天买，第二天卖」）
//   2) dip_buy     逢跌买    ：当天跌 ≥2% → 尾盘买 → 次日尾盘卖
//   3) sell_spike  先卖后买  ：盘中冲高 ≥+1% → 卖 → 尾盘接回          （用户：「日间先卖后买」）
//   4) ma20_add    回踩加仓  ：收盘跌破 MA20 → 买 → 持 5 日
//   5) breakout_add 突破加仓 ：收盘创 20 日新高 → 买 → 持 10 日
// 另有一个基准：baseline 任意一天买 → 持 10 日（只做参照，不参与推荐）。
//
// 口径（必须和页面文案一致）：
//   - 胜率 = **扣掉双边成本后**赚钱的比例；平均 = 扣费后平均每次的收益率（%）。
//     双边成本沿用 T 点那套：股票 0.16% / ETF 0.06% / 指数按 ETF 0.06%（指数不能直接买，只作参照）；
//   - 「之后」都用收盘价算（先卖后买的卖价用「昨收 × (1+1%)」这个触价，不用当天最高价，避免拿最高点当成交价）；
//   - 样本不足 minSamples(20) 次的打法不参与「胜率最高」和「今天可做」的评选（只展示，标样本少）；
//   - 回测用的是过去两年的日线，**不是未来概率**；样本少、只比价量、不含大盘与消息面 —— 页面脚注必须写清。

export const PLAN_CONFIG = {
  minBars: 120, // 日线少于 120 根（约半年）就不做回测
  minSamples: 20, // 少于 20 次样本：只展示，不当「胜率最高」也不当「今天可做」
  costPct: { index: 0.0002, etf: 0.0006, stock: 0.0016 }, // 双边成本（与 T 点一致）
  dipPct: 0.02, // 逢跌买：跌 ≥2%
  spikePct: 0.01, // 先卖后买：盘中冲高 ≥+1%
  maDays: 20, // 回踩加仓：跌破 MA20
  maHoldDays: 5,
  breakoutDays: 20, // 突破加仓：创 20 日新高
  breakoutHoldDays: 10,
  baselineHoldDays: 10,
  goodWinRate: 52, // 「可做」还要求胜率 ≥ 52%（光平均为正不够）
};

export const PLAN_NOTE =
  "按这只票最近约两年的日线回测（今天不算样本）：胜率 = 扣掉双边成本后赚钱的比例；"
  + "双边成本按股票 0.16% / ETF 0.06% 估算（与 T 点同口径，「先卖后买」按昨收 +1% 的触价当卖价，不拿当天最高价当成交价）。"
  + "历史胜率不是未来概率：样本只有几十次时 ±几个点都正常，也只比了价量、没算大盘和消息面。不构成投资建议。";

export const PLAN_PLAY_LABELS = {
  overnight: { name: "隔日 T", rule: "尾盘买 → 次日尾盘卖", group: "t", action: "尾盘买、明天尾盘卖" },
  dip_buy: { name: "逢跌买", rule: "当天跌 ≥2% → 尾盘买 → 次日尾盘卖", group: "t", action: "尾盘买、明天尾盘卖" },
  sell_spike: { name: "先卖后买", rule: "盘中冲高 ≥+1% → 卖 → 尾盘接回", group: "t", action: "冲高卖、尾盘接回" },
  ma20_add: { name: "回踩加仓", rule: "收盘跌破 MA20 → 买 → 持 5 日", group: "add", action: "回踩 MA20 加仓、持 5 日" },
  breakout_add: { name: "突破加仓", rule: "收盘创 20 日新高 → 买 → 持 10 日", group: "add", action: "突破 20 日新高加仓、持 10 日" },
  baseline: { name: "基准 · 随便买持 10 日", rule: "任意一天买 → 持 10 日", group: "base", action: "" },
};

const num = (v) => {
  if (v == null || v === "") return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const r1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);

/** 一组毛收益（小数） → 扣费后的胜率 / 平均 / 最好 / 最差 */
export function statOf(returns = [], cost = 0) {
  const xs = (Array.isArray(returns) ? returns : []).filter((v) => Number.isFinite(v));
  const n = xs.length;
  if (!n) return { n: 0, winRate: null, avgNet: null, best: null, worst: null };
  const nets = xs.map((v) => v - cost);
  const win = nets.filter((v) => v > 0).length;
  const avg = nets.reduce((s, v) => s + v, 0) / n;
  return {
    n,
    winRate: r1((win / n) * 100),
    avgNet: r2(avg * 100),
    best: r2(Math.max(...nets) * 100),
    worst: r2(Math.min(...nets) * 100),
  };
}

/**
 * 在**已收盘**的日线上回测所有打法（不含「今天」那一根）。
 * bars: [{ t|date, open, high, low, close }] 升序。
 * 返回 { overnight:[...], dip_buy:[...], sell_spike:[...], ma20_add:[...], breakout_add:[...], baseline:[...] }，都是毛收益（小数）。
 */
export function backtestPlays({ bars = [], cfg = PLAN_CONFIG } = {}) {
  const C = bars.map((b) => num(b.close));
  const O = bars.map((b) => num(b.open));
  const H = bars.map((b) => num(b.high));
  const n = bars.length;
  const out = { overnight: [], dip_buy: [], sell_spike: [], ma20_add: [], breakout_add: [], baseline: [] };
  for (let t = 0; t + 1 < n; t++) {
    if (C[t] > 0 && C[t + 1] > 0) out.overnight.push(C[t + 1] / C[t] - 1);
  }
  for (let t = 1; t + 1 < n; t++) {
    // 9.8/10−1 = −0.019999999999999907 这种浮点误差会让「刚好跌 2%」判不成 ≤−2% → 用百分比 + 1e-9 容差
    const chgPct = C[t - 1] > 0 ? (C[t] / C[t - 1] - 1) * 100 : 0;
    if (C[t - 1] > 0 && chgPct <= -(cfg.dipPct * 100) + 1e-9 && C[t] > 0) out.dip_buy.push(C[t + 1] / C[t] - 1);
  }
  for (let t = 1; t < n; t++) {
    const target = C[t - 1] * (1 + cfg.spikePct);
    if (C[t - 1] > 0 && H[t] != null && H[t] >= target - 1e-6 && target > 0) out.sell_spike.push((target - C[t]) / target);
  }
  for (let t = cfg.maDays - 1; t + cfg.maHoldDays < n; t++) {
    const ma = C.slice(t - cfg.maDays + 1, t + 1).reduce((s, v) => s + v, 0) / cfg.maDays;
    if (C[t] > 0 && C[t] < ma) out.ma20_add.push(C[t + cfg.maHoldDays] / C[t] - 1);
  }
  for (let t = cfg.breakoutDays; t + cfg.breakoutHoldDays < n; t++) {
    const hi = Math.max(...H.slice(t - cfg.breakoutDays, t));
    if (C[t] > 0 && C[t] > hi) out.breakout_add.push(C[t + cfg.breakoutHoldDays] / C[t] - 1);
  }
  for (let t = 0; t + cfg.baselineHoldDays < n; t++) {
    if (C[t] > 0) out.baseline.push(C[t + cfg.baselineHoldDays] / C[t] - 1);
  }
  return out;
}

const PCT = (v, d = 2) => (v == null || !Number.isFinite(Number(v)) ? "--" : `${Number(v) > 0 ? "+" : ""}${Number(v).toFixed(d)}%`);
const px = (v) => (v == null ? "--" : Number(v) >= 10 ? Number(v).toFixed(2) : Number(v).toFixed(3));

/**
 * 主入口。bars：看盘拿到的日线（可含今天那根，会自动按日期剔掉）；quote：腾讯实时；kind：stock/etf/index。
 * 返回 { ok, kind, costPct, from, to, days, plays[], baseline, best, verdict, note }。
 */
export function buildStrategyPlan({ bars = [], quote = null, kind = "stock", cfg = PLAN_CONFIG } = {}) {
  const base = { ok: false, kind, note: PLAN_NOTE };
  const price = num(quote?.price);
  if (price == null || price <= 0) return { ...base, reason: "没有实时行情，算不了今天的触发" };
  // 行情日期（腾讯 quoteTime 是 14 位数字）
  const qd = String(quote?.quoteTime ?? "").replace(/\D/g, "");
  const quoteDay = qd.length >= 8 ? `${qd.slice(0, 4)}-${qd.slice(4, 6)}-${qd.slice(6, 8)}` : "";
  const list = (Array.isArray(bars) ? bars : [])
    .map((b) => ({
      t: String(b?.t ?? b?.date ?? "").slice(0, 10),
      open: num(b?.open), high: num(b?.high), low: num(b?.low), close: num(b?.close),
    }))
    .filter((b) => b.close != null && b.close > 0 && /^\d{4}-\d{2}-\d{2}$/.test(b.t))
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  // 回测只用「今天之前」的已收盘日线；今天只用来算触发
  const hist = quoteDay ? list.filter((b) => b.t < quoteDay) : list;
  const n = hist.length;
  if (n < cfg.minBars) {
    return { ...base, bars: n, reason: `日线只有 ${n} 根（至少 ${cfg.minBars} 根才做得动回测）` };
  }
  const costKind = kind === "index" ? "index" : kind === "etf" ? "etf" : "stock";
  const cost = cfg.costPct[costKind] ?? cfg.costPct.stock;
  const rets = backtestPlays({ bars: hist, cfg });
  const stats = {};
  for (const k of Object.keys(rets)) stats[k] = statOf(rets[k], cost);

  const C = hist.map((b) => b.close);
  const H = hist.map((b) => b.high ?? b.close);
  const prevClose = num(quote?.prevClose) ?? C[n - 1];
  const pct = num(quote?.pct) ?? (prevClose ? (price / prevClose - 1) * 100 : null);
  const dayHigh = num(quote?.high);
  const ma20 = (C.slice(-(cfg.maDays - 1)).reduce((s, v) => s + v, 0) + price) / cfg.maDays;
  const hi20 = Math.max(...H.slice(-cfg.breakoutDays));

  // 今天的触发条件（与回测同一套规则，只是把「当天」换成实时行情）
  const today = {
    overnight: { hit: true, note: "任意一天都能做：今天尾盘买、明天尾盘卖" },
    dip_buy: { hit: pct != null && pct <= -cfg.dipPct * 100, note: pct != null && pct <= -cfg.dipPct * 100 ? `今天跌 ${Math.abs(pct).toFixed(2)}%（≤ −${cfg.dipPct * 100}%）` : `今天 ${PCT(pct)}，没跌到 −${cfg.dipPct * 100}%` },
    sell_spike: { hit: prevClose > 0 && dayHigh != null && dayHigh >= prevClose * (1 + cfg.spikePct), note: prevClose > 0 && dayHigh != null && dayHigh >= prevClose * (1 + cfg.spikePct) ? `今天最高 ${px(dayHigh)}，盘中冲高 ${((dayHigh / prevClose - 1) * 100).toFixed(2)}%（≥ +${cfg.spikePct * 100}%）` : `今天最高 ${px(dayHigh)}，没冲到 +${cfg.spikePct * 100}%` },
    ma20_add: { hit: price < ma20, note: price < ma20 ? `现价 ${px(price)} 在 MA20 ${px(ma20)} 下方 ${((1 - price / ma20) * 100).toFixed(2)}%` : `现价 ${px(price)} 在 MA20 ${px(ma20)} 上方` },
    breakout_add: { hit: price > hi20, note: price > hi20 ? `现价 ${px(price)} 站上 20 日新高 ${px(hi20)}` : `现价 ${px(price)}，20 日新高 ${px(hi20)} 还没突破` },
  };

  const keys = ["overnight", "dip_buy", "sell_spike", "ma20_add", "breakout_add"];
  const plays = keys.map((key) => {
    const L = PLAN_PLAY_LABELS[key];
    const s = stats[key] ?? { n: 0, winRate: null, avgNet: null, best: null, worst: null };
    const enough = s.n >= cfg.minSamples;
    return {
      key, name: L.name, rule: L.rule, group: L.group,
      n: s.n, winRate: s.winRate, avgNet: s.avgNet, best: s.best, worst: s.worst,
      enough,
      todayTrigger: Boolean(today[key]?.hit),
      todayNote: today[key]?.note ?? "",
    };
  });
  // 「胜率最高」：样本够（≥20 次）且扣费后平均为正里，胜率最高的那条；都亏就 null
  const eligible = plays.filter((p) => p.enough);
  const profitable = eligible.filter((p) => p.avgNet != null && p.avgNet > 0);
  const bestPick = (profitable.length ? profitable : eligible).slice().sort((a, b) => (b.winRate ?? 0) - (a.winRate ?? 0))[0] ?? null;
  const best = bestPick ? { key: bestPick.key, name: bestPick.name, rule: bestPick.rule, winRate: bestPick.winRate, avgNet: bestPick.avgNet, n: bestPick.n, positive: (bestPick.avgNet ?? 0) > 0 } : null;

  // 「今天可做」：今天触发 + 样本够 + 扣费后平均为正 + 胜率 ≥ 52%。几条都满足才推荐，按胜率排。
  // 注意：隔日 T「任意一天都能做」→ 它永远算触发；所以下面把「有条件才触发」的四种打法单独拿出来说。
  const CONDITIONAL = ["dip_buy", "sell_spike", "ma20_add", "breakout_add"];
  const strong = plays
    .filter((p) => p.enough && p.todayTrigger && p.avgNet != null && p.avgNet > 0 && (p.winRate ?? 0) >= cfg.goodWinRate)
    .sort((a, b) => (b.winRate ?? 0) - (a.winRate ?? 0));
  const triggeredCond = plays
    .filter((p) => CONDITIONAL.includes(p.key) && p.enough && p.todayTrigger)
    .sort((a, b) => (b.avgNet ?? -99) - (a.avgNet ?? -99));

  let verdict;
  const facts = (p) => `过去 ${p.n} 次这种情形：${p.winRate}% 赚钱，平均 ${PCT(p.avgNet)}（已扣双边成本）`;
  const ov = plays.find((p) => p.key === "overnight");
  const ovTail = ov && ov.enough
    ? `隔日 T 每天可做，但过去 ${ov.n} 次 ${ov.winRate}% 赚钱、平均 ${PCT(ov.avgNet)}${(ov.avgNet ?? 0) <= 0 ? "，扣费后不赚" : `（不到 ${cfg.goodWinRate}% 胜率）`}。`
    : "";
  if (strong.length) {
    const p = strong[0];
    const tag = p.key === "dip_buy" || p.key === "overnight" ? "t_overnight" : p.key === "sell_spike" ? "t_sell" : "add";
    const label = tag === "t_overnight" ? "可做隔日 T" : tag === "t_sell" ? "可做先卖后买" : "可考虑加仓";
    verdict = {
      key: tag, label, tone: "up", playKey: p.key,
      why: `${today[p.key].note}。${facts(p)}。`,
    };
  } else if (triggeredCond.length) {
    const p = triggeredCond[0];
    verdict = {
      key: "none", label: "今天没有划算的打法", tone: "muted", playKey: p.key,
      why: `今天触发了「${p.name}」（${today[p.key].note}），但${facts(p)} —— ${(p.avgNet ?? 0) <= 0 ? "扣费后不赚" : `胜率不到 ${cfg.goodWinRate}%`}，别做。`,
    };
  } else {
    verdict = {
      key: "none", label: "今天没有划算的打法", tone: "muted", playKey: null,
      why: `${best ? `近两年胜率最高的是「${best.name}」${best.winRate}%（${best.n} 次，平均 ${PCT(best.avgNet)}），今天没到触发点。` : "回测里没有样本够的打法。"}${ovTail}`,
    };
  }

  const bl = stats.baseline ?? { n: 0, winRate: null, avgNet: null, best: null, worst: null };
  return {
    ok: true,
    kind,
    costPct: r2(cost * 100),
    from: hist[0].t,
    to: hist[n - 1].t,
    asOf: quoteDay,
    days: n,
    ma20: r2(ma20),
    hi20: r2(hi20),
    plays,
    baseline: { key: "baseline", name: PLAN_PLAY_LABELS.baseline.name, rule: PLAN_PLAY_LABELS.baseline.rule, ...bl },
    best,
    verdict,
    note: PLAN_NOTE,
  };
}
