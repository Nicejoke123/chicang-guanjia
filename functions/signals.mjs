// M12 交易系统·买卖点引擎（纯函数，无网络、无数据库，便于单测与回测复用）
//
// 输入统一为「日线 bar 升序」：[{ date, open, high, low, close, volume }]
// volume 单位与上游一致（手）。盘中可以传入 quote 覆盖最后一根 bar：
//   { price, volume, volumeRatio, pct, intraday: true }
// 输出三种策略各自的状态（买点触发 / 卖点触发 / 临近 / 观望）+ 触发理由 + 关键指标，
// 以及「同一套条件在历史 K 线上的回测统计」（胜率/均收益/持有天数/最大回撤）。
//
// 设计原则：
// 1) 只用收盘价/最高最低/成交量这类稳妥字段，不碰盘口与资金流（避免过拟合）；
// 2) 每个信号都必须给出可读的触发理由与数值，前端直接展示，不做黑箱评分；
// 3) 卖出规则与买入规则成对定义，回测才能闭环（否则回测没有出场点，胜率无从谈起）；
// 4) 参数集中在 SIGNAL_CONFIG，回测和实时共用同一份，杜绝「回测一套、实盘另一套」。

export const STRATEGIES = [
  { key: "trend", label: "趋势突破", short: "趋势", desc: "放量/缩量都算，突破近 20 日高点且 MA20>MA60 买入；跌破 MA20 且 MA5 走弱卖出" },
  { key: "reversion", label: "超跌反弹", short: "反弹", desc: "RSI14≤32 且跌破 MA20 买入（或偏离 MA20 达 −12% 的极端超跌）；近 10 日出现过超卖点且回到 MA20 上方（或 RSI≥60）卖出" },
  { key: "volume", label: "量价异动", short: "量价", desc: "量比≥1.6 且突破 10 日高点买入；量比≥1.6 且跌破 5 日线卖出" },
];

export const SIGNAL_CONFIG = {
  trend: { breakoutDays: 20, nearPct: 2, rsiMax: 78, exitMa: 20, fastMa: 5, slowMa: 60 },
  // 超跌反弹不按固定跌幅门槛（大盘股 −8% 一年也难出现一次，小盘/科创却一抓一把），
  // 改用 RSI 这个天然按自身波动归一化的指标：RSI≤32 且跌破 MA20 才算超跌，跨品种可比。
  reversion: { rsiMax: 32, rsiNear: 40, extremeDevPct: 12, sellRsi: 60, nearSellDevPct: -1.5 },
  volume: { volMult: 1.6, nearVolMult: 1.3, breakoutDays: 10, fastMa: 5 },
  backtest: { warmup: 60, holdMax: 20, feePct: 0.08 },
};

const n2 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const pctChange = (a, b) => (b ? (a / b - 1) * 100 : null);

// ---------- 基础指标 ----------
export function smaAt(values, i, n) {
  if (i < n - 1) return null;
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) s += values[k];
  return s / n;
}

export function smaSeries(values, n) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= n) sum -= values[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

// Wilder RSI（与主流图表一致）
export function rsiSeries(closes, n = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= n) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  gain /= n;
  loss /= n;
  out[n] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

// 前 n 根（不含第 i 根）的最高 high / 最低 low
export function highBefore(bars, i, n) {
  if (i < n) return null;
  let h = -Infinity;
  for (let k = i - n; k < i; k++) h = Math.max(h, bars[k].high ?? bars[k].close);
  return h;
}
export function lowBefore(bars, i, n) {
  if (i < n) return null;
  let l = Infinity;
  for (let k = i - n; k < i; k++) l = Math.min(l, bars[k].low ?? bars[k].close);
  return l;
}
export function volAvgBefore(bars, i, n) {
  if (i < n) return null;
  let s = 0;
  for (let k = i - n; k < i; k++) s += bars[k].volume ?? 0;
  return s / n;
}

// ---------- 上下文（一次算完，回测里每根 bar 复用） ----------
export function buildContext(bars) {
  const closes = bars.map((b) => b.close);
  const vols = bars.map((b) => b.volume ?? 0);
  const cfg = SIGNAL_CONFIG;
  const ctx = {
    bars,
    closes,
    vols,
    ma5: smaSeries(closes, cfg.trend.fastMa),
    ma10: smaSeries(closes, 10),
    ma20: smaSeries(closes, cfg.trend.exitMa),
    ma60: smaSeries(closes, cfg.trend.slowMa),
    rsi14: rsiSeries(closes, 14),
    volMA20: smaSeries(vols, 20),
    hh: {},
    ll: {},
    // 「走弱」判定：MA20 相比 3 根前是否更低（用已完成的历史，避免未来函数）
    ma20Down: [],
    ma5Down: [],
  };
  const n = bars.length;
  for (let i = 0; i < n; i++) {
    ctx.ma20Down[i] = i >= 4 && ctx.ma20[i] != null && ctx.ma20[i - 3] != null ? ctx.ma20[i] < ctx.ma20[i - 3] : false;
    ctx.ma5Down[i] = i >= 4 && ctx.ma5[i] != null && ctx.ma5[i - 3] != null ? ctx.ma5[i] < ctx.ma5[i - 3] : false;
  }
  return ctx;
}

function hhAt(ctx, i, days) {
  const key = `h${days}`;
  if (!(key in ctx.hh)) {
    ctx.hh[key] = [];
    for (let k = 0; k < ctx.bars.length; k++) ctx.hh[key][k] = highBefore(ctx.bars, k, days);
  }
  return ctx.hh[key][i];
}
function llAt(ctx, i, days) {
  const key = `l${days}`;
  if (!(key in ctx.ll)) {
    ctx.ll[key] = [];
    for (let k = 0; k < ctx.bars.length; k++) ctx.ll[key][k] = lowBefore(ctx.bars, k, days);
  }
  return ctx.ll[key][i];
}

// ---------- 三种策略的状态判定 ----------
// quote 仅用于「最后一根 bar」的盘中替换：{ price, volume, volumeRatio, pct, intraday }
export function evalStrategies(ctx, i, quote = null) {
  const { bars } = ctx;
  const bar = bars[i];
  if (!bar) return {};
  const intraday = Boolean(quote?.intraday && quote.price > 0);
  const price = intraday ? quote.price : bar.close;
  const prevClose = i > 0 ? bars[i - 1].close : bar.close;
  const ma5 = ctx.ma5[i];
  const ma20 = ctx.ma20[i];
  const ma60 = ctx.ma60[i];
  const rsi = ctx.rsi14[i];
  const devMa20 = ma20 ? pctChange(price, ma20) : null;
  const todayUp = price > prevClose;
  const volume = intraday ? quote.volume ?? bar.volume : bar.volume;
  const volMA20 = ctx.volMA20[i];
  const volRatioRaw = volMA20 ? volume / volMA20 : null;
  // 盘中优先用行情源给的「量比」（已按已交易时间做时间加权），否则用当日累计量/20 日均量
  const volRatio = intraday && quote.volumeRatio > 0 ? quote.volumeRatio : volRatioRaw;

  const rows = {};

  // ---- 1) 趋势突破 ----
  {
    const c = SIGNAL_CONFIG.trend;
    const hh = hhAt(ctx, i, c.breakoutDays);
    const near = hh ? pctChange(price, hh) : null;
    const bull = ma20 != null && ma60 != null && ma20 > ma60;
    const reasons = [];
    let side = null;
    let level = "idle";

    if (hh != null && price > hh && bull) {
      side = "buy";
      level = "triggered";
      reasons.push(`现价 ${n2(price)} 突破近 ${c.breakoutDays} 日最高 ${n2(hh)}（${near >= 0 ? "+" : ""}${n2(near)}%）`);
      reasons.push(`MA${c.exitMa} ${n2(ma20)} > MA${c.slowMa} ${n2(ma60)}，中期多头排列`);
      if (rsi != null) reasons.push(`RSI14 ${n2(rsi)}（${rsi < 60 ? "未过热" : "偏高，注意追高风险"}）`);
    } else if (price < ma20 && ma5 != null && ma5 < ma20) {
      side = "sell";
      level = "triggered";
      reasons.push(`现价 ${n2(price)} 跌破 MA${c.exitMa} ${n2(ma20)}`);
      reasons.push(`MA${c.fastMa} ${n2(ma5)} 已下穿 MA${c.exitMa}，短期转弱`);
      if (ctx.ma20Down[i]) reasons.push(`MA${c.exitMa} 拐头向下（较 3 日前更低）`);
    } else if (hh != null && price >= hh * (1 - c.nearPct / 100) && price <= hh && bull) {
      level = "near";
      reasons.push(`距近 ${c.breakoutDays} 日最高 ${n2(hh)} 还差 ${n2(-near)}%，突破即触发买点`);
      reasons.push(`MA${c.exitMa} ${n2(ma20)} > MA${c.slowMa} ${n2(ma60)}，多头排列已就位`);
    } else if (hh != null && price > hh && !bull) {
      level = "near";
      reasons.push(`已突破 ${c.breakoutDays} 日高点 ${n2(hh)}，但 MA${c.exitMa} ${n2(ma20)} ≤ MA${c.slowMa} ${n2(ma60)}`);
      reasons.push("均线尚未转多头，等 MA20 上穿 MA60 再确认");
    } else if (ma20 != null && price < ma20 * 1.01 && ma5 != null && ma5 >= ma20) {
      level = "near";
      reasons.push(`现价 ${n2(price)} 贴近 MA${c.exitMa} ${n2(ma20)}（${n2(devMa20)}%），跌破且 MA5 走弱即卖点`);
    } else {
      reasons.push(`MA${c.exitMa} ${ma20 == null ? "—" : n2(ma20)} / MA${c.slowMa} ${ma60 == null ? "—" : n2(ma60)}，未到买点也未跌破`);
    }

    rows.trend = {
      key: "trend",
      label: "趋势突破",
      side,
      level,
      reasons,
      metrics: { price: n2(price), ma20: n2(ma20), ma60: n2(ma60), hh20: n2(hh), rsi14: n2(rsi), devMa20: n2(devMa20), bull },
    };
  }

  // ---- 2) 超跌反弹 ----
  {
    const c = SIGNAL_CONFIG.reversion;
    const reasons = [];
    let side = null;
    let level = "idle";
    const dev = devMa20;
    const oversold = rsi != null && rsi <= c.rsiMax && dev != null && dev < 0;
    const extreme = dev != null && dev <= -c.extremeDevPct;
    // 「兑现卖出」只对近期真的出现过超卖点的标的生效：一只常年站在 MA20 上方的股票
    // 不该天天被提示「反弹兑现」（2026-10-28 实测：不加此门槛，平安银行仅高出均线 0.1% 也触发卖点）
    let recentOversold = false;
    for (let j = Math.max(0, i - 10); j <= i; j++) {
      const r = ctx.rsi14[j];
      if (r != null && r <= c.rsiMax) {
        recentOversold = true;
        break;
      }
    }
    if (oversold || extreme) {
      side = "buy";
      level = "triggered";
      if (oversold) {
        reasons.push(`RSI14 ${n2(rsi)} ≤ ${c.rsiMax}（超卖）`);
        reasons.push(`现价 ${n2(price)} 位于 MA20 ${n2(ma20)} 下方 ${n2(Math.abs(dev))}%`);
      }
      if (extreme) reasons.push(`偏离 MA20 达 ${n2(dev)}%（≤ −${c.extremeDevPct}% 极端超跌）`);
      reasons.push(`目标：回升到 MA20 ${n2(ma20)} 附近或 RSI≥${c.sellRsi} 兑现`);
    } else if ((recentOversold && dev != null && dev >= 0) || (rsi != null && rsi >= c.sellRsi) || (dev != null && dev >= 5)) {
      side = "sell";
      level = "triggered";
      if (recentOversold && dev != null && dev >= 0 && !(rsi != null && rsi >= c.sellRsi)) {
        reasons.push(`近 10 日出现过 RSI≤${c.rsiMax} 的超卖点，现价 ${n2(price)} 已回到 MA20 ${n2(ma20)} 上方（${n2(dev)}%）`);
      } else if (rsi != null && rsi >= c.sellRsi) {
        reasons.push(`RSI14 ${n2(rsi)} ≥ ${c.sellRsi}，反弹动能到位`);
        if (dev != null && dev >= 0) reasons.push(`现价 ${n2(price)} 在 MA20 ${n2(ma20)} 上方 ${n2(dev)}%`);
      } else {
        reasons.push(`现价 ${n2(price)} 高出 MA20 ${n2(ma20)} 达 ${n2(dev)}%，处于统计过热区`);
      }
      reasons.push("反弹目标达成，按纪律兑现");
    } else if (rsi != null && rsi <= c.rsiNear && dev != null && dev < 0) {
      level = "near";
      reasons.push(`RSI14 ${n2(rsi)} 逼近超卖线 ${c.rsiMax}，再跌即触发反弹买点`);
      reasons.push(`现价在 MA20 ${n2(ma20)} 下方 ${n2(Math.abs(dev))}%`);
    } else if (recentOversold && dev != null && dev >= c.nearSellDevPct && dev < 0) {
      level = "near";
      reasons.push(`距 MA20 仅 ${n2(dev)}%，回到均线上方即触发反弹兑现`);
    } else {
      reasons.push(`RSI14 ${rsi == null ? "—" : n2(rsi)}（买点需 ≤ ${c.rsiMax}）、偏离 MA20 ${dev == null ? "—" : `${n2(dev)}%`}，处于中性区间`);
    }

    rows.reversion = {
      key: "reversion",
      label: "超跌反弹",
      side,
      level,
      reasons,
      metrics: { price: n2(price), ma20: n2(ma20), devMa20: n2(dev), rsi14: n2(rsi) },
    };
  }

  // ---- 3) 量价异动 ----
  {
    const c = SIGNAL_CONFIG.volume;
    const reasons = [];
    let side = null;
    let level = "idle";
    const hh10 = hhAt(ctx, i, c.breakoutDays);
    if (volRatio != null && volRatio >= c.volMult && todayUp && hh10 != null && price >= hh10) {
      side = "buy";
      level = "triggered";
      reasons.push(`量比 ${n2(volRatio)}× ≥ ${c.volMult}×，明显放量`);
      reasons.push(`现价 ${n2(price)} 站上近 ${c.breakoutDays} 日高点 ${n2(hh10)}，量价齐升`);
    } else if (volRatio != null && volRatio >= c.volMult && !todayUp && ma5 != null && price < ma5) {
      side = "sell";
      level = "triggered";
      reasons.push(`量比 ${n2(volRatio)}× ≥ ${c.volMult}×，放量下跌`);
      reasons.push(`现价 ${n2(price)} 跌破 MA${c.fastMa} ${n2(ma5)}，短线转弱`);
    } else if (volRatio != null && volRatio >= c.nearVolMult && todayUp && hh10 != null && price < hh10) {
      level = "near";
      reasons.push(`量比 ${n2(volRatio)}× 已放大，距近 ${c.breakoutDays} 日高点 ${n2(hh10)} 还差 ${n2(pctChange(price, hh10))}%`);
      reasons.push("放量但未突破，突破即触发买点");
    } else if (volRatio != null && volRatio >= c.nearVolMult && !todayUp) {
      level = "near";
      reasons.push(`量比 ${n2(volRatio)}× 且在下跌，若再放量破 MA${c.fastMa} ${ma5 == null ? "—" : n2(ma5)} 即触发卖点`);
    } else {
      reasons.push(`量比 ${volRatio == null ? "—" : `${n2(volRatio)}×`}，未达 ${c.nearVolMult}× 异动门槛`);
    }

    rows.volume = {
      key: "volume",
      label: "量价异动",
      side,
      level,
      reasons,
      metrics: { price: n2(price), volRatio: n2(volRatio), volMA20: n2(volMA20), ma5: n2(ma5), hh10: n2(hh10), pct: n2(pctChange(price, prevClose)) },
    };
  }

  return rows;
}

// 汇总单只标的：三策略 + 综合立场（卖点优先于买点，避免「同时买卖」自相矛盾）
export function evaluateCode(bars, quote = null) {
  if (!Array.isArray(bars) || bars.length < 62) {
    return { ok: false, error: "kline_too_short", items: [], stance: { side: null, level: "idle" } };
  }
  const ctx = buildContext(bars);
  const i = bars.length - 1;
  const rows = evalStrategies(ctx, i, quote);
  const items = STRATEGIES.map((s) => rows[s.key]).filter(Boolean);
  const triggeredBuy = items.filter((x) => x.side === "buy" && x.level === "triggered");
  const triggeredSell = items.filter((x) => x.side === "sell" && x.level === "triggered");
  const nearBuy = items.filter((x) => x.side === null && x.level === "near");
  const stance = triggeredSell.length
    ? { side: "sell", level: "triggered", strategies: triggeredSell.map((x) => x.key) }
    : triggeredBuy.length
      ? { side: "buy", level: "triggered", strategies: triggeredBuy.map((x) => x.key) }
      : nearBuy.length
        ? { side: null, level: "near", strategies: nearBuy.map((x) => x.key) }
        : { side: null, level: "idle", strategies: [] };
  const last = bars[bars.length - 1];
  const price = quote?.price > 0 ? quote.price : last.close;
  const prevClose = bars.length > 1 ? bars[bars.length - 2].close : last.close;
  return {
    ok: true,
    price: n2(price),
    prevClose: n2(prevClose),
    pct: n2(pctChange(price, prevClose)),
    lastDate: last.date,
    intraday: Boolean(quote?.intraday),
    items,
    stance,
    metrics: {
      ma5: n2(ctx.ma5[i]),
      ma20: n2(ctx.ma20[i]),
      ma60: n2(ctx.ma60[i]),
      rsi14: n2(ctx.rsi14[i]),
      devMa20: n2(ctx.ma20[i] ? pctChange(price, ctx.ma20[i]) : null),
      hh20: n2(hhAt(ctx, i, SIGNAL_CONFIG.trend.breakoutDays)),
      hh10: n2(hhAt(ctx, i, SIGNAL_CONFIG.volume.breakoutDays)),
      volRatio: n2(quote?.volumeRatio > 0 ? quote.volumeRatio : ctx.volMA20[i] ? (last.volume ?? 0) / ctx.volMA20[i] : null),
    },
  };
}

// ---------- 回测 ----------
// 单策略逐日撮合（同一时间只持 1 笔；买入=触发日收盘价，卖出=触发日收盘价，计双边手续费）
export function backtestStrategy(bars, key, opts = {}) {
  const cfg = { ...SIGNAL_CONFIG.backtest, ...opts };
  if (!STRATEGIES.some((s) => s.key === key)) return { key, error: "unknown_strategy" };
  if (!Array.isArray(bars) || bars.length < cfg.warmup + 10) {
    return { key, label: STRATEGIES.find((s) => s.key === key).label, error: "kline_too_short", trades: 0 };
  }
  const ctx = buildContext(bars);
  const n = bars.length;
  const closed = [];
  let open = null;
  let i = cfg.warmup;
  while (i < n) {
    const ev = evalStrategies(ctx, i)[key];
    if (ev?.side === "buy" && ev.level === "triggered") {
      let exitIdx = -1;
      let reason = "";
      for (let j = i + 1; j < n; j++) {
        const ex = evalStrategies(ctx, j)[key];
        if (ex?.side === "sell" && ex.level === "triggered") {
          exitIdx = j;
          reason = "signal";
          break;
        }
        if (j - i >= cfg.holdMax) {
          exitIdx = j;
          reason = "timeout";
          break;
        }
      }
      if (exitIdx < 0) {
        open = { entryDate: bars[i].date, entry: bars[i].close, lastDate: bars[n - 1].date, lastClose: bars[n - 1].close, holdDays: n - 1 - i };
        break;
      }
      closed.push({
        entryDate: bars[i].date,
        entry: bars[i].close,
        exitDate: bars[exitIdx].date,
        exit: bars[exitIdx].close,
        retPct: round2(pctChange(bars[exitIdx].close, bars[i].close) - cfg.feePct),
        holdDays: exitIdx - i,
        reason,
      });
      i = exitIdx + 1;
      continue;
    }
    i++;
  }
  const rets = closed.map((t) => t.retPct);
  const wins = rets.filter((r) => r > 0);
  const losses = rets.filter((r) => r <= 0);
  const avg = (arr) => (arr.length ? round2(arr.reduce((s, x) => s + x, 0) / arr.length) : null);
  // 权益曲线最大回撤（按交易序列复利）
  let eq = 1;
  let peak = 1;
  let mdd = 0;
  for (const r of rets) {
    eq *= 1 + r / 100;
    peak = Math.max(peak, eq);
    mdd = Math.min(mdd, (eq / peak - 1) * 100);
  }
  const last = bars[n - 1];
  const openView = open
    ? { ...open, entry: n2(open.entry), lastClose: n2(open.lastClose), retPct: round2(pctChange(open.lastClose, open.entry) - cfg.feePct) }
    : null;
  const benchmarkPct = round2(pctChange(bars[n - 1].close, bars[cfg.warmup].close));
  return {
    key,
    label: STRATEGIES.find((s) => s.key === key).label,
    bars: n,
    benchmarkPct,
    from: bars[cfg.warmup].date,
    to: last.date,
    trades: closed.length,
    wins: wins.length,
    losses: losses.length,
    winRate: rets.length ? round2((wins.length / rets.length) * 100) : null,
    avgRetPct: avg(rets),
    avgWinPct: avg(wins),
    avgLossPct: avg(losses),
    bestPct: rets.length ? Math.max(...rets) : null,
    worstPct: rets.length ? Math.min(...rets) : null,
    avgHoldDays: closed.length ? round2(closed.reduce((s, t) => s + t.holdDays, 0) / closed.length) : null,
    maxDrawdownPct: rets.length ? round2(mdd) : null,
    open: openView,
    lastTrades: closed.slice(-5).reverse(),
    config: { warmup: cfg.warmup, holdMax: cfg.holdMax, feePct: cfg.feePct },
  };
}

export function backtestAll(bars, opts = {}) {
  return STRATEGIES.map((s) => backtestStrategy(bars, s.key, opts));
}

function round2(v) {
  return v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100;
}
