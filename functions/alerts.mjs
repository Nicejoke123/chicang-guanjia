// M36 总览 · 今日提醒（纯函数：无网络、无数据库，便于单测与复用）
//
// 用户 2026-12-22：「在总览上加上今日提醒的功能，例如量能不够啊，或者突破放量啥的」。
// 口径（与看盘「播报」同一套量价读法，只取日内/日线都能算的那部分）：
//   - 量比：腾讯行情给的「已按已交易时间折算」的成交量比 —— 当前每分钟成交量 ÷ 过去 5 个交易日
//     的平均每分钟成交量。量比 < 0.7 算「量能不够」，> 1.35 算「放量」；
//   - 20 日新高 / 新低：**今天之前** 20 个交易日的最高 / 最低（不含今天，也不含更早）；
//   - 把两件事拼起来就是「放量突破 20 日新高」「缩量突破」「放量跌破 20 日新低」「放量下跌」
//     「价涨量缩」；没有这些组合时，量能本身（不够 / 放量）和涨跌幅（≥3%）也各算一条。
// 每只标的最多给一条「最要紧的」提醒，不刷屏；提醒只是今天的事实，不是买卖信号。

export const TODAY_ALERT_CONFIG = {
  heavyShrink: 0.5,
  shrink: 0.7,
  expand: 1.35,
  heavyExpand: 2,
  breakoutDays: 20,
  driftPct: 0.2, // 「价涨量缩 / 放量下跌」至少要动 0.2%
  movePct: 3, // 大涨 / 大跌的阈值（%）
  maxAlerts: 20,
};

export const TODAY_ALERT_NOTE =
  "提醒只按今天的量价读：量比 = 当前每分钟成交量 ÷ 过去 5 个交易日的平均每分钟成交量（腾讯行情，已按已交易时间折算）；"
  + "「20 日新高 / 新低」取今天之前 20 个交易日的最高 / 最低，不含今天。只是事实提醒，不是买卖信号，也不构成投资建议。";

export const TODAY_ALERT_SESSIONS = {
  open: "盘中",
  lunch: "午间休市",
  closed: "已收盘",
  pre: "未开盘",
  holiday: "休市",
};

const num = (v) => {
  if (v == null || v === "") return null; // Number(null) === 0，会把「没给量比」当成 0 倍
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};

/** 价位显示：10 元以上 2 位、10 元以下 3 位（与看盘页 money() 一致：0.669 / 1517.19） */
export function fmtAlertPrice(v) {
  if (v == null || v === "") return "--";
  const x = Number(v);
  if (!Number.isFinite(x)) return "--";
  return x >= 10 ? x.toFixed(2) : x.toFixed(3);
}

/** 北京时间戳 "YYYY-MM-DD HH:mm:ss"（与 watch.cnTimeStamp 同格式；不跨模块 import 以免循环依赖） */
export function cnStamp(now = Date.now()) {
  const d = new Date(now);
  if (Number.isNaN(d.getTime())) return "";
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace("T", " ");
}

/**
 * 「前面 N 个交易日」的最高 / 最低（**不含今天**）。
 * 盘中腾讯日线的最后一根就是今天（还没收完），必须按日期剔掉 —— 把今天自己算进去的话，
 * 现价永远不可能「突破」它。
 * 返回 null 表示前面的样本不够 N 根（次新股 / 数据缺失）→ 不做突破类提醒，量能类照常。
 */
export function priorRange(bars = [], today = null, days = 20) {
  const n = Math.max(1, Number(days) || 20);
  const list = (Array.isArray(bars) ? bars : [])
    .filter((b) => b && Number.isFinite(Number(b.close)))
    .map((b) => ({ ...b, date: String(b.date ?? b.t ?? "").slice(0, 10) }));
  const prior = today ? list.filter((b) => b.date < today) : list;
  const win = prior.slice(-n);
  if (win.length < n) return null;
  let high = -Infinity;
  let low = Infinity;
  for (const b of win) {
    const h = Number(b.high ?? b.close);
    const l = Number(b.low ?? b.close);
    if (Number.isFinite(h) && h > high) high = h;
    if (Number.isFinite(l) && l < low) low = l;
  }
  if (!Number.isFinite(high) || !Number.isFinite(low)) return null;
  return { high: Number(high.toFixed(4)), low: Number(low.toFixed(4)), n: win.length, from: win[0].date, to: win[win.length - 1].date };
}

/** 量比分档（与看盘「播报」同一套阈值）：<0.5 明显萎缩 / <0.7 萎缩 / >2 暴增 / >1.35 放大 / 其余正常 */
export function volState(ratio, cfg = TODAY_ALERT_CONFIG) {
  const r = num(ratio);
  if (r == null || r <= 0) return null;
  if (r < cfg.heavyShrink) return "heavy_shrink";
  if (r < cfg.shrink) return "shrink";
  if (r > cfg.heavyExpand) return "heavy_expand";
  if (r > cfg.expand) return "expand";
  return "normal";
}

export const VOL_STATE_LABEL = {
  heavy_shrink: "量能明显萎缩",
  shrink: "量能萎缩",
  normal: "量能正常",
  expand: "量能放大",
  heavy_expand: "量能暴增",
};

/** quote.quoteTime 是不是今天的（腾讯是 "20261222141505" 这种 14 位）；没有时间戳就不拦 */
export function quoteIsToday(quote, date) {
  const raw = String(quote?.quoteTime ?? "").replace(/[^0-9]/g, "");
  if (raw.length < 8) return true;
  return `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}` === date;
}

/**
 * 单只标的：从今天的量价里读出「最要紧的那一条」；没有异动返回 null。
 * 优先级（高 → 低）：突破/破位类（含量能）> 放量下跌/价涨量缩 > 大涨大跌 > 纯量能。
 * 返回 { code, name, held, key, level, title, detail, price, pct, volumeRatio }。
 * level 配色沿用看盘「播报」：alert=风险(红)｜warn=注意(琥珀)｜good=偏正面(绿)｜info=中性(灰)。
 */
export function alertFor({
  code, name = null, held = false, quote = null, bars = [], today = null, cfg = TODAY_ALERT_CONFIG,
} = {}) {
  const price = num(quote?.price);
  if (price == null || price <= 0) return null;
  const pct = num(quote?.pct);
  const vr = num(quote?.volumeRatio);
  const vs = volState(vr, cfg);
  const rng = priorRange(bars, today, cfg.breakoutDays);
  const hi = rng?.high ?? null;
  const lo = rng?.low ?? null;
  const dHi = num(quote?.high);
  const dLo = num(quote?.low);
  const expand = vs === "expand" || vs === "heavy_expand";
  const shrink = vs === "shrink" || vs === "heavy_shrink";
  const vsLabel = vs ? VOL_STATE_LABEL[vs] : null;
  const vTxt = vr == null ? "量比缺失" : `量比 ${vr.toFixed(2)} 倍（${vsLabel}）`;
  const D = cfg.breakoutDays;
  const out = (key, level, title, detail) => ({
    code, name: name || quote?.name || code, held: Boolean(held), key, level, title, detail,
    price, pct: pct == null ? null : Number(pct.toFixed(2)), volumeRatio: vr,
  });
  const roomLow = lo != null && lo > 0 ? `前面 ${D} 个交易日的最低价 ${fmtAlertPrice(lo)}，现价还在它上方 ${((price / lo - 1) * 100).toFixed(1)}%。` : "";
  const roomHigh = hi != null && hi > 0 ? `前面 ${D} 个交易日的最高价 ${fmtAlertPrice(hi)}，现价离它还有 ${((hi / price - 1) * 100).toFixed(1)}%。` : "";

  // ---- 1) 突破 / 破位（20 日新高、新低）----
  if (hi != null && price > hi) {
    if (expand) {
      return out("breakout_vol", "good", `放量突破 20 日新高 ${fmtAlertPrice(hi)}`,
        `现价 ${fmtAlertPrice(price)} 站上前面 ${D} 个交易日的最高 ${fmtAlertPrice(hi)}，量比 ${vr.toFixed(2)} 倍（${vsLabel}）。突破算不算数看收盘能不能守住；跌回 ${fmtAlertPrice(hi)} 下方就是假突破。`);
    }
    if (shrink) {
      return out("breakout_dry", "warn", `缩量突破 20 日新高 ${fmtAlertPrice(hi)}`,
        `现价 ${fmtAlertPrice(price)} 站上前面 ${D} 个交易日的最高 ${fmtAlertPrice(hi)}，但量比只有 ${vr.toFixed(2)} 倍 —— 没量的突破容易是假突破，别把「创新高」当成「有人抢」。`);
    }
    return out("breakout", "info", `站上 20 日新高 ${fmtAlertPrice(hi)}`,
      `现价 ${fmtAlertPrice(price)} 超过前面 ${D} 个交易日的最高 ${fmtAlertPrice(hi)}，${vTxt}。`);
  }
  if (hi != null && dHi != null && dHi > hi && price <= hi) {
    return out("breakout_fade", "warn", `冲高回落：盘中摸到 20 日新高 ${fmtAlertPrice(hi)}`,
      `今天最高 ${fmtAlertPrice(dHi)} 一度越过前面 ${D} 个交易日的最高 ${fmtAlertPrice(hi)}，现价 ${fmtAlertPrice(price)} 又掉回下方。${vTxt}。`);
  }
  if (lo != null && price < lo) {
    if (expand) {
      return out("breakdown_vol", "alert", `放量跌破 20 日新低 ${fmtAlertPrice(lo)}`,
        `现价 ${fmtAlertPrice(price)} 跌破前面 ${D} 个交易日的最低价 ${fmtAlertPrice(lo)}，量比 ${vr.toFixed(2)} 倍（${vsLabel}）—— 有量的破位，别急着接。`);
    }
    return out("breakdown", "alert", `跌破 20 日新低 ${fmtAlertPrice(lo)}`,
      `现价 ${fmtAlertPrice(price)} 跌破前面 ${D} 个交易日的最低价 ${fmtAlertPrice(lo)}，${vTxt}。价位创了新低，先看能不能收回 ${fmtAlertPrice(lo)} 上方。`);
  }
  if (lo != null && dLo != null && dLo < lo && price >= lo) {
    return out("breakdown_recover", "info", `探底收回：盘中跌破 20 日新低 ${fmtAlertPrice(lo)}`,
      `今天最低 ${fmtAlertPrice(dLo)} 曾跌破前面 ${D} 个交易日的最低价 ${fmtAlertPrice(lo)}，现价 ${fmtAlertPrice(price)} 又收回来了。${vTxt}。`);
  }

  // ---- 2) 量价背离 ----
  if (pct != null && expand && pct <= -cfg.driftPct) {
    return out("divergence_down", "alert", "放量下跌：抛压在释放",
      `今天跌 ${Math.abs(pct).toFixed(2)}%，量比 ${vr.toFixed(2)} 倍（${vsLabel}）—— 有量的下跌说明是真在卖，别急着接，先看能不能缩量止跌。`);
  }
  if (pct != null && shrink && pct >= cfg.driftPct) {
    return out("divergence_up", "warn", "价涨量缩：上涨动能在衰减",
      `今天涨 ${pct.toFixed(2)}%，但量比只有 ${vr.toFixed(2)} 倍 —— 这种涨法靠少量资金维持，容易一回就掉。`);
  }

  // ---- 3) 大涨 / 大跌（≥3%）：量能没异常时，至少别让大波动没声 ----
  if (pct != null && pct <= -cfg.movePct) {
    return out("move_down", "warn", `今天跌了 ${Math.abs(pct).toFixed(2)}%`,
      `现价 ${fmtAlertPrice(price)}，${vTxt}。${roomLow}`);
  }
  if (pct != null && pct >= cfg.movePct) {
    return out("move_up", "info", `今天涨了 ${pct.toFixed(2)}%`,
      `现价 ${fmtAlertPrice(price)}，${vTxt}。${roomHigh}`);
  }

  // ---- 4) 纯量能 ----
  if (shrink) {
    return out("vol_shrink", "warn", `量能不够：量比 ${vr.toFixed(2)} 倍`,
      `今天每分钟的成交量只有过去 5 日平均的 ${Math.round(vr * 100)}%（${vsLabel}）。缩量说明分歧在收敛：跌不动也涨不动，别把缩量当便宜。`);
  }
  if (expand) {
    return out("vol_expand", "info", `放量：量比 ${vr.toFixed(2)} 倍`,
      `今天每分钟的成交量是过去 5 日平均的 ${Math.round(vr * 100)}%（${vsLabel}）。放量代表分歧放大，方向由价格给：放量上涨是进场的，放量下跌是出货的。`);
  }
  return null;
}

export const TODAY_ALERT_LEVEL_RANK = { alert: 0, warn: 1, good: 2, info: 3 };

/**
 * 汇总：去重 → 逐只读提醒 → 排序（alert → warn → good → info；同级按涨跌幅绝对值）→ 截断。
 * rows: [{ code, name, held, quote, bars }]，由 handler 从「持仓场内 + 自选场内」拼好。
 * 返回 { ok, date, as_of, session, session_label, alerts, total, omitted, covered, quiet, stale, note }。
 */
export function buildTodayAlerts({
  rows = [], today = null, now = null, session = "open", sessionLabel = null, maxAlerts = null,
} = {}) {
  const cfg = TODAY_ALERT_CONFIG;
  const ts = now == null ? Date.now() : now;
  const date = today ?? cnStamp(ts).slice(0, 10);
  const cap = Math.max(1, Number(maxAlerts) || cfg.maxAlerts);
  // 同一只票既是持仓又是自选 → 只留一条，held 取并集
  const byCode = new Map();
  for (const r of rows) {
    const code = String(r?.code ?? "").trim().toLowerCase();
    if (!code) continue;
    const prev = byCode.get(code);
    if (prev) {
      prev.held = prev.held || Boolean(r?.held);
      if (!prev.name && r?.name) prev.name = r.name;
    } else {
      byCode.set(code, { ...r, code, held: Boolean(r?.held) });
    }
  }
  const list = [...byCode.values()];
  const alerts = [];
  let stale = 0;
  let quiet = 0;
  let held = 0;
  for (const r of list) {
    if (r.held) held += 1;
    // 行情不是今天的（盘前 / 停牌 / 休市）→ 不参与；不拿昨天的数据当「今天」
    if (!quoteIsToday(r.quote, date)) { stale += 1; continue; }
    const a = alertFor({ code: r.code, name: r.name, held: r.held, quote: r.quote, bars: r.bars, today: date, cfg });
    if (a) alerts.push(a);
    else quiet += 1;
  }
  alerts.sort((a, b) => TODAY_ALERT_LEVEL_RANK[a.level] - TODAY_ALERT_LEVEL_RANK[b.level]
    || Math.abs(b.pct ?? 0) - Math.abs(a.pct ?? 0)
    || a.code.localeCompare(b.code));
  const total = alerts.length;
  return {
    ok: true,
    date,
    as_of: cnStamp(ts),
    session,
    session_label: sessionLabel ?? TODAY_ALERT_SESSIONS[session] ?? session,
    alerts: alerts.slice(0, cap),
    total,
    omitted: Math.max(0, total - cap),
    covered: { codes: list.length, held, watchOnly: list.length - held },
    quiet,
    stale,
    note: TODAY_ALERT_NOTE,
  };
}
