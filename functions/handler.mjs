// Business API for the finance advisor site. All browser calls are same-origin
// /functions/v1/app?action=... . Reads are GET; every mutation is POST with
// server-side validation. Numbers are stored as validated numeric strings.
import {
  fetchRealtimeByCodes, fetchKlineHistory, fetchFundNavHistory, fetchFundName,
  fetchFundIndexBinding, fetchFundTopHoldings, fetchFundTargetEtf, fetchBankGoldRealtime,
  fetchFundHoldingsDetail, fetchFundProfile,
  fetchSseEtfShareMap, BROAD_ETF_FAMILIES, BROAD_ETF_CODES,
  lookupSymbol, isExchangeCode, isFundCode, GOLD_CODE, GOLD_NAME, GOLD_BANKS,
  fetchSw1Constituents, fetchTradingDate,
  fetchMinuteKline, fetchTencentRealtime, searchSymbols, fetchMoneyFlow,
  searchFundsByKeyword, fetchFundBasic,
} from "./quotes.mjs";
import { evaluatePosition, evaluateAllocation, feeConfig, buildBuyLots, sellFeeEstimate } from "./rules.mjs";

import { marketRegime, sectorTrend, trendOf, gateAdvices, INDEX_UNIVERSE, SECTOR_UNIVERSE, GATE_CONFIG } from "./regime.mjs";
import {
  INDUSTRY_UNIVERSE, BREADTH_CONFIG, SENTIMENT_CONFIG, CROWDING_CONFIG,
  industryBreadth, marketBreadth, withHistory, sectorBreadthMap,
} from "./breadth.mjs";
import {
  buildForecast, buildTPoints, buildWatchSignals, buildTGuard, classifyCode,
  supportResistance, intradayLevels, intradaySlots, INDEX_PRESETS, SECTOR_PROXIES, buildReview, TPIN_CONFIG, cnTimeStamp,
  fillIntradayCloses,
} from "./watch.mjs";
import {
  yjbQrCreate, yjbQrState, yjbAccounts, yjbHoldings, mapYjbHoldings, diffYjbHolding,
} from "./yjb.mjs";
import {
  OPP_TYPES, OPP_CONFIG, OPP_STOCK_POOL, buildOpportunities, buildEnv,
  OPP_TYPES_OTC, OPP_CONFIG_OTC, buildOtcOpportunities,
  OTC_PICK_CONFIG, rankOtcPickFunds, OTC_BOARD_CONFIG, otcBoardState, otcBoardGap,
  otcBoardActionLabel, otcFundActionLabel, otcBoardSellState,
} from "./opps.mjs";
import { buildNewsDigest, fetchAnnouncementList, capGradeByNews, NEWS_NOTE } from "./news.mjs";
import { fetchFlashNews, fetchSinaFlash, buildHotPayload, HOT_NOTE } from "./hot.mjs";
import { buildTodayAlerts, TODAY_ALERT_NOTE } from "./alerts.mjs";
import { buildShapeMatch } from "./shape.mjs";
import { buildStrategyPlan } from "./strategy.mjs";

const json = (body, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ASSET_TYPES = new Set(["stock", "etf", "fund", "gold"]);
const MAX_BODY = 20000;

// ---------- China-time helpers ----------
function cnParts(now = new Date()) {
  const cn = new Date(now.getTime() + 8 * 3600 * 1000);
  const y = cn.getUTCFullYear();
  const m = String(cn.getUTCMonth() + 1).padStart(2, "0");
  const d = String(cn.getUTCDate()).padStart(2, "0");
  const minutes = cn.getUTCHours() * 60 + cn.getUTCMinutes();
  return { today: `${y}-${m}-${d}`, minutes, weekday: cn.getUTCDay() };
}
// 交易日 = 周一~周五且非法定休市日（HOLIDAY_SET 定义于下方日历区，调用时已初始化）
const isTradingDay = (p) => isTradingDayOf(p.today);

// ---------- M15 实时看盘 ----------
// 分钟线 + 方向评分：公开行情、免 user_id。盘中 15 秒缓存（分钟线本身就按分钟刷新），
// 收盘后放宽到 5 分钟，避免反复打新浪/腾讯接口。
const WATCH_TTL_OPEN = 15 * 1000;
const WATCH_TTL_CLOSED = 5 * 60 * 1000;
const watchCache = new Map();

function isMarketOpen(p) {
  if (!isTradingDay(p)) return false;
  const m = p.minutes;
  return (m >= 9 * 60 + 15 && m <= 11 * 60 + 35) || (m >= 12 * 60 + 55 && m <= 15 * 60 + 5);
}

const WATCH_SCALES = [1, 5, 15, 30, 60, 240];

function maLines(bars, ns = [5, 10, 20]) {
  const out = {};
  for (const n of ns) {
    const arr = new Array(bars.length).fill(null);
    let sum = 0;
    for (let i = 0; i < bars.length; i++) {
      sum += bars[i].close;
      if (i >= n) sum -= bars[i - n].close;
      if (i >= n - 1) arr[i] = Number((sum / n).toFixed(3));
    }
    out[n] = arr;
  }
  return out;
}

async function watchPayload(supabase, code, scale) {
  const p = cnParts();
  const open = isMarketOpen(p);
  const ttl = open ? WATCH_TTL_OPEN : WATCH_TTL_CLOSED;
  if (isFundCode(code)) return fundWatchPayload(code);

  const key = `${code}|${scale}`;
  const hit = watchCache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.payload;

  // 1 分钟要多取：240 根只覆盖最近 4 小时，盘中 14:00 之后早盘就被挤掉，
  // 分时图的时间轴会从 10:00 起（用户 2026-12-02 反馈「坐标时间点有问题」就是它）。
  const m1Count = scale === 1 ? 400 : 240;
  const [minute, m1, m5, daily, quotes, moneyFlow] = await Promise.all([
    scale === 240 ? Promise.resolve(null) : fetchMinuteKline(code, scale, scale === 1 ? 400 : 240).catch(() => null),
    fetchMinuteKline(code, 1, m1Count).catch(() => null),
    fetchMinuteKline(code, 5, 240).catch(() => null),
    // M37 历史形态要多点历史（500 根≈2 年）：日 K / 复盘 / 形态匹配共用这一份日线
    fetchKlineHistory(code, 500).catch(() => []),
    fetchTencentRealtime([code, "sh000001"]).catch(() => ({})), // 多要一个上证：做 T 闸门要看大盘
    fetchMoneyFlow(code).catch(() => null), // 主力资金：指数没有该口径，返回 null
  ]);
  const q = quotes?.[code] ?? null;
  const dailyBars = (daily ?? []).map((d) => ({
    t: d.date, open: d.open, close: d.close, high: d.high, low: d.low, volume: d.volume, amount: null,
  }));
  const bars = scale === 240 ? dailyBars : (minute?.bars ?? []);
  if (!bars.length && !(m5?.bars ?? []).length) throw new Error("watch_no_data");
  const forecast = buildForecast({
    m1Bars: m1?.bars ?? [],
    m5Bars: m5?.bars ?? [],
    dailyBars,
    // 方向评分的三档跟着选中的周期：1 分钟→1/2/3 分钟，5 分钟→5/10/15 分钟，日 K→1/2/3 天
    scaleBars: bars,
    scale,
    vwap: q?.avgPrice ?? null,
    mode: scale === 240 ? "daily" : "intraday",
  });
  // 日内 T 点：把支撑/压力 + ATR 换算成「低吸 / 高抛」两个价位（§6.18）
  const kind = classifyCode(code, q?.name ?? "");
  // M32：T 点锚定 —— 每只票每档每天锁一次；只有价格真走穿档位才重算，且留痕（run_state 里存 tpin:*）
  const tpinKey = `tpin:${code}:${scale}:${p.today}`;
  let tpin = null;
  try { tpin = await getRunState(supabase, tpinKey); } catch { tpin = null; }
  const tpoints = buildTPoints({
    pin: tpin,
    now: Date.now(),
    dayKey: p.today,
    periodBars: bars, // T 点跟着当前选中周期（1/5/15/30/60 分钟或日线）
    m5Bars: m5?.bars ?? [],
    scale,
    dailyBars,
    price: q?.price ?? (bars.length ? bars[bars.length - 1].close : null),
    vwap: q?.avgPrice ?? null,
    supports: forecast.levels?.supports ?? [],
    resistances: forecast.levels?.resistances ?? [],
    atr: forecast.indicators?.atr ?? null,
    kind,
  });
  // 落库：今天第一次锁定 / 档位刚失效重算（其余情况一个字都不写，避免 15 秒一次打库）
  try {
    const info = tpoints?.pin;
    const segOf = (s) => (s ? {
      at: s.at ?? null, low: s.low ?? null, high: s.high ?? null,
      hitLowAt: s.hitLowAt ?? null, hitHighAt: s.hitHighAt ?? null,
      lowSeen: s.lowSeen ?? null, highSeen: s.highSeen ?? null,
    } : null);
    if (tpoints?.ok && info?.status === "new") {
      await setRunState(supabase, tpinKey, {
        date: p.today, at: info.lockedAt, low: tpoints.low.price, high: tpoints.high.price,
        breaks: 0, revisions: [],
        seg: segOf({ ...info.seg, at: info.lockedAt, low: tpoints.low.price, high: tpoints.high.price }),
      });
    } else if (tpoints?.ok && info?.status === "revised" && tpin) {
      // 上一次的结果保留：把「旧的那一档」连同它在生效期内有没有被触及，一起结算进 revisions
      const oldSeg = tpin.seg
        ? { ...segOf(tpin.seg), low: info.revision?.from?.low ?? tpin.seg.low, high: info.revision?.from?.high ?? tpin.seg.high }
        : null;
      const revisions = [...(Array.isArray(tpin.revisions) ? tpin.revisions : []), {
        at: cnTimeStamp(),
        reason: info.revision?.reason ?? "",
        from: info.revision?.from ?? null,
        to: { low: tpoints.low.price, high: tpoints.high.price },
        seg: oldSeg,
      }].slice(-TPIN_CONFIG.maxRevisions);
      await setRunState(supabase, tpinKey, {
        date: p.today, at: tpin.at ?? info.lockedAt, low: tpoints.low.price, high: tpoints.high.price,
        breaks: info.breaks, revisions,
        seg: segOf({ ...info.seg, at: info.seg?.at ?? cnTimeStamp(), low: tpoints.low.price, high: tpoints.high.price }),
      });
    } else if (tpoints?.ok && info?.seg) {
      // 档位没变，但「这一档有没有被触及」第一次有了结果 → 回写一次（之后不再写，除非又变了）
      const before = tpin?.seg ?? null;
      const changed = !before
        || Boolean(info.seg.hitLowAt && before.hitLowAt !== info.seg.hitLowAt)
        || Boolean(info.seg.hitHighAt && before.hitHighAt !== info.seg.hitHighAt);
      if (changed) {
        await setRunState(supabase, tpinKey, {
          ...tpin,
          date: p.today, low: tpoints.low.price, high: tpoints.high.price,
          seg: segOf({ ...info.seg, low: tpoints.low.price, high: tpoints.high.price }),
        });
      }
    }
  } catch { /* 锚定写不进去不影响看盘 */ }
  // M37 历史形态：最近 20 个交易日的收盘走势，在更长历史里找最像的几段（固定按日线，与上面选的分钟周期无关）
  // 两个行情口径的坑，都在这里兜住（只影响形态，不动 dailyBars / 复盘 / 日 K）：
  //  1) 盘中：日线最后一根是今天但还没收完 → 用同一交易日的实时价覆盖 close，当前形态跟着现价动；
  //  2) 收盘后：腾讯日线会先把「今天」那根撤掉（等晚间结算，2026-12-22 15:20 实测 500 根只到 12-21），
  //     而实时行情里今天的 OHLC 是全的 → 缺今天时用实时行情拼一根今天的 bar 补上，当前形态必须含今天。
  const lastDailyDay = String(dailyBars[dailyBars.length - 1]?.t ?? "");
  const qDigits = String(q?.quoteTime ?? "").replace(/[^0-9]/g, "");
  const quoteDay = qDigits.length >= 8 ? `${qDigits.slice(0, 4)}-${qDigits.slice(4, 6)}-${qDigits.slice(6, 8)}` : "";
  let shapeBars = dailyBars;
  if (quoteDay && lastDailyDay && quoteDay > lastDailyDay && q
    && [q.price, q.open, q.high, q.low].every((v) => Number.isFinite(v) && v > 0)) {
    shapeBars = [...dailyBars, { t: quoteDay, open: q.open, close: q.price, high: q.high, low: q.low, volume: q.volume ?? null, amount: null }];
  }
  const shape = buildShapeMatch({
    bars: shapeBars,
    // 同一天：日线那根还没收完（盘中）→ 用实时价覆盖收盘价；日期对不上就不覆盖
    price: quoteDay && quoteDay === lastDailyDay ? q?.price : null,
  });
  // M38 今日操作：按这只票近两年的日线回测 5 种打法（隔日 T / 逢跌买 / 先卖后买 / 回踩加仓 / 突破加仓），
  // 给出各自的胜率、扣费后平均收益、样本数，以及「今天触发了哪条」和一句结论（见 functions/strategy.mjs）
  const plan = buildStrategyPlan({ bars: dailyBars, quote: q, kind });
  const signals = buildWatchSignals({
    bars,
    quote: q,
    forecast,
    moneyFlow,
    mode: scale === 240 ? "daily" : "intraday",
  });
  const payload = {
    ok: true,
    code,
    name: q?.name ?? null,
    scale,
    kind,
    market: {
      open,
      label: open ? "盘中" : "已收盘",
      as_of: new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace("T", " "),
    },
    quote: q && {
      price: q.price,
      prevClose: q.prevClose,
      open: q.open,
      high: q.high,
      low: q.low,
      pct: q.pct,
      avgPrice: q.avgPrice,
      volumeRatio: q.volumeRatio,
      amount: q.amount,
      turnover: q.turnover,
      quoteTime: q.quoteTime,
    },
    candles: bars,
    ma: maLines(bars),
    // 分时（scale=1）才给日内压力/支撑；日 K 那档没有「日内」这个概念
    intraday: (() => {
      if (scale === 240) return null;
      const lv = intradayLevels({
        quote: q,
        m5Bars: m5?.bars ?? [],
        price: q?.price ?? (bars.length ? bars[bars.length - 1].close : null),
      });
      if (!lv) return null;
      // 固定一天的坐标轴：240 个分钟槽 + 该打刻度的整半点（前端据此画轴，不再按根数均分）
      const { slots, ticks } = intradaySlots();
      if (scale !== 1) return { ...lv, slots, ticks };
      // 分时线单独给一份「补齐过的收盘价」：冷门 ETF（如 sh589490）有些分钟没成交，
      // 不补的话折线在空槽处断开，看着就是一截一截的（M35）
      const fill = fillIntradayCloses({ bars, slots });
      return { ...lv, slots, ticks, closes: fill.closes, filled: fill.filled, realBars: fill.realBars };
    })(),
    forecast,
    tpoints,
    signals,
    tguard: buildTGuard({ quote: q, signals, market: quotes?.["sh000001"] ?? null }),
    review: buildReview({ bars: dailyBars, quote: q, flow: moneyFlow, minuteBars: m5?.bars ?? null, scale, isFund: false }),
    shape,
    plan,
    sources: {
      candle: scale === 240 ? "daily" : (minute?.source ?? null),
      m1: m1?.source ?? null,
      m5: m5?.source ?? null,
      flow: moneyFlow?.source ?? null,
    },
  };
  watchCache.set(key, { at: Date.now(), payload });
  return payload;
}

// 场外基金：只有「每日净值」，没有分钟行情 → 日线用净值折线，方向评分与 T 点都不适用
// （基金按净值申赎、T+1 确认份额，做不了日内 T，这里必须说清楚而不是硬凑一个评分）。
const FUND_WATCH_TTL = 10 * 60 * 1000;
const fundWatchCache = new Map();

async function fundWatchPayload(code) {
  const p = cnParts();
  const key = `fund|${code}`;
  const hit = fundWatchCache.get(key);
  if (hit && Date.now() - hit.at < FUND_WATCH_TTL) return hit.payload;

  const [nav, quotes, name] = await Promise.all([
    fetchFundNavHistory(code.slice(1), 240).catch(() => []),
    fetchRealtimeByCodes([code]).catch(() => ({})),
    fetchFundName(code.slice(1)).catch(() => null),
  ]);
  if (!nav.length) throw new Error("watch_no_data");
  const q = quotes?.[code] ?? null;
  const bars = nav.map((d, i) => {
    const prev = i ? nav[i - 1].nav : d.nav;
    return {
      t: d.date,
      open: prev,
      close: d.nav,
      high: Math.max(prev, d.nav),
      low: Math.min(prev, d.nav),
      volume: null,
      amount: null,
    };
  });
  const lastBar = bars[bars.length - 1];
  const price = q?.price ?? lastBar.close;
  const prevClose = q?.prevClose ?? (bars.length > 1 ? bars[bars.length - 2].close : price);
  const levels = supportResistance({ bars: bars.slice(-120), dailyBars: bars, vwap: null, price });

  const payload = {
    ok: true,
    code,
    name: name ?? q?.name ?? null,
    scale: 240,
    kind: "fund",
    lineMode: true,
    market: {
      open: false,
      label: "场外基金",
      as_of: new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace("T", " "),
    },
    quote: {
      price,
      prevClose,
      open: null,
      high: null,
      low: null,
      pct: q?.pct ?? (prevClose ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : null),
      avgPrice: null,
      volumeRatio: null,
      amount: null,
      turnover: null,
      quoteTime: lastBar.t,
    },
    candles: bars,
    ma: maLines(bars),
    // 场外只有每日净值：没有「日内」，压力/支撑给 null；波段图已下线（用户 2026-12-02 要求）
    intraday: null,
    forecast: {
      ok: false,
      price,
      horizons: [],
      levels,
      overall: { score: 0, dir: "flat", dirLabel: "不适用" },
      indicators: null,
      vwap: null,
      disclaimer: "场外基金每天只有一个净值，没有分钟行情，分钟级方向评分不适用。",
    },
    tpoints: {
      ok: false,
      reason: "场外基金按每日净值申赎、份额 T+1 确认，做不了日内 T，所以不给 T 点。",
    },
    review: buildReview({
      bars,
      quote: { price, prevClose, pct: q?.pct ?? (prevClose ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : null) },
      flow: null,
      minuteBars: null,
      scale: 240,
      isFund: true,
    }),
    sources: { candle: "fund_nav", m1: null, m5: null },
  };
  fundWatchCache.set(key, { at: Date.now(), payload });
  return payload;
}

// 搜索：预置指数 + 18 个板块（ETF 代理）先出，再叠腾讯 smartbox 的个股/ETF/指数
function watchPresetHits(q) {
  const needle = q.trim().toLowerCase();
  const idx = INDEX_PRESETS
    .filter((x) => !needle || x.name.includes(needle) || x.code.includes(needle) || x.short.includes(needle))
    .map((x) => ({ code: x.code, name: x.name, kind: "index", note: "指数" }));
  const sec = SECTOR_PROXIES
    .filter((x) => !needle || x.name.includes(needle) || x.code.includes(needle))
    .map((x) => ({ code: x.code, name: `${x.name}（${x.group}）`, kind: "sector", note: "板块 · ETF 代理" }));
  return [...sec, ...idx];
}

async function searchWatch(q) {
  const preset = watchPresetHits(q);
  const remote = await searchSymbols(q, { limit: 10 }).catch(() => []);
  const seen = new Set(preset.map((x) => x.code));
  const merged = [...preset];
  for (const r of remote) {
    if (seen.has(r.code)) continue;
    seen.add(r.code);
    merged.push({
      code: r.code,
      name: r.name,
      kind: r.kind,
      note: r.kind === "index" ? "指数" : r.kind === "etf" ? "场内基金" : r.kind === "fund" ? "场外基金" : "股票",
    });
  }
  return merged.slice(0, 14);
}

// snapshot cutoffs (China minutes): stocks/ETF after 15:05, gold after 20:30, funds after 20:30
const CUTOFF = { exchange: 15 * 60 + 5, gold: 20 * 60 + 30, fund: 20 * 60 + 30 };

// ---------- calendar helpers (YYYY-MM-DD China dates as UTC day keys) ----------
const parseYmd = (s) => new Date(`${s}T00:00:00Z`);
const addDays = (s, n) => new Date(parseYmd(s).getTime() + n * 86400000).toISOString().slice(0, 10);
const weekdayOf = (s) => parseYmd(s).getUTCDay(); // 0=Sun
const round2 = (n) => Math.round(n * 100) / 100;

// ---------- A股交易日历（design 11-4 修复） ----------
// 仅列「周一~周五恰逢法定节假日休市」的日期；周末天然休市（且国务院调休上班的周末
// 股市同样不开市），由星期判定单独处理。数据经上证指数日线反推核对（2025-10~2026-10），
// 2025 年其余假期按国务院公告。每年 11 月国务院公布次年安排后，向下一节追加新一年条目；
// 逾期未补只影响顺延日期的精确性（退化为跳过周末），不影响资金安全。
export const MARKET_HOLIDAYS = [
  // 2025
  "2025-01-01", // 元旦
  "2025-01-28", "2025-01-29", "2025-01-30", "2025-01-31", "2025-02-03", "2025-02-04", // 春节
  "2025-04-04", // 清明
  "2025-05-01", "2025-05-02", "2025-05-05", // 劳动节
  "2025-06-02", // 端午
  "2025-10-01", "2025-10-02", "2025-10-03", "2025-10-06", "2025-10-07", "2025-10-08", // 国庆·中秋
  // 2026（指数日线反推核对）
  "2026-01-01", "2026-01-02", // 元旦
  "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19", "2026-02-20", "2026-02-23", // 春节
  "2026-04-06", // 清明
  "2026-05-01", "2026-05-04", "2026-05-05", // 劳动节
  "2026-06-19", // 端午
  "2026-09-25", // 中秋
  "2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07", // 国庆
  // 2027
  "2027-01-01", // 元旦（法定固定；其余待 2026-11 官方公告后补）
];
const HOLIDAY_SET = new Set(MARKET_HOLIDAYS);
// exported for tests/ops scripts
const isTradingDayOf = (dateStr) => {
  const wd = weekdayOf(dateStr);
  return wd >= 1 && wd <= 5 && !HOLIDAY_SET.has(dateStr);
};
// 下一交易日（跳过周末与法定休市日）；exported for tests/ops scripts
const nextTradingDay = (s) => { let d = s; do { d = addDays(d, 1); } while (!isTradingDayOf(d)); return d; };
export { isTradingDayOf, nextTradingDay };

// ---------- small db helpers ----------
async function rows(supabase, table, build) {
  const r = await build(supabase.from(table));
  if (r.error) throw new Error(`db_${table}`);
  return r.data ?? [];
}
const by = (supabase, table, cols) => (...args) =>
  rows(supabase, table, (q) => applyFilters(q.select(cols), args[0]));

function applyFilters(query, filters) {
  for (const [k, v] of Object.entries(filters ?? {})) {
    if (Array.isArray(v)) query = query.in(k, v);
    else query = query.eq(k, v);
  }
  return query;
}

async function selectWhere(supabase, table, cols, filters, order) {
  let q = applyFilters(supabase.from(table).select(cols), filters);
  if (order) q = q.order(order[0], { ascending: order[1] ?? true });
  const r = await q;
  if (r.error) throw new Error(`db_${table}`);
  return r.data ?? [];
}
async function insertRow(supabase, table, row) {
  const r = await supabase.from(table).insert(row);
  if (r.error) throw new Error(`db_${table}_insert`);
}
async function deleteWhere(supabase, table, filters) {
  const r = await applyFilters(supabase.from(table).delete(), filters);
  if (r.error) throw new Error(`db_${table}_delete`);
}

async function getRunState(supabase, key) {
  const r = await selectWhere(supabase, "run_state", "key,value", { key });
  return r[0]?.value ?? null;
}
async function setRunState(supabase, key, value) {
  const existing = await getRunState(supabase, key);
  if (existing == null) {
    await insertRow(supabase, "run_state", {
      id: crypto.randomUUID(), key, value, updated_at: new Date().toISOString(),
    });
  } else {
    const r = await supabase.from("run_state").update({ value, updated_at: new Date().toISOString() }).eq("key", key);
    if (r.error) throw new Error("db_run_state_update");
  }
}

// ---------- normalization / validation ----------
function normalizeCode(raw, assetType) {
  const code = String(raw ?? "").trim().toLowerCase();
  if (assetType === "gold" && code === "gold") return GOLD_CODE;
  if (isExchangeCode(code)) return code;
  if (isFundCode(code)) return code;
  if (assetType === "fund" && /^\d{6}$/.test(code)) return `f${code}`;
  if (assetType === "stock" || assetType === "etf") {
    const m = code.match(/^(sh|sz|bj)(\d{6})$/);
    if (m) return m[1] + m[2];
  }
  return null;
}
const amountStr = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n < 1e12 ? String(n) : null;
};

// ---------- history for rules ----------
async function loadHistory(supabase, code, limitDays = 65) {
  const data = await selectWhere(
    supabase, "snapshots", "snapshot_date,price", { code }, ["snapshot_date", false],
  );
  return data.slice(0, limitDays).reverse()
    .map((d) => ({ date: d.snapshot_date, close: Number(d.price) }))
    .filter((d) => Number.isFinite(d.close));
}

async function backfillIfNeeded(supabase, code, history) {
  // Populate ~60 daily snapshots once per code from kline / NAV history.
  if (history.length >= 40) return history;
  const stateKey = `backfill:${code}`;
  if (await getRunState(supabase, stateKey)) return history;
  let series = [];
  let scaledFrom = null;
  try {
    if (isExchangeCode(code)) {
      series = await fetchKlineHistory(code, 60);
    } else if (isFundCode(code)) {
      series = (await fetchFundNavHistory(code.slice(1), 60))
        .map((d) => ({ date: d.date, close: d.nav }));
    } else if (code === GOLD_CODE) {
      // Au99.99 has no free daily history; proxy with gold ETF 518880 scaled to current price
      const etf = await fetchKlineHistory("sh518880", 60);
      const rt = await fetchRealtimeByCodes([GOLD_CODE]);
      const cur = rt[GOLD_CODE]?.price;
      const last = etf[etf.length - 1]?.close;
      if (cur && last) {
        const factor = cur / last;
        series = etf.map((d) => ({ date: d.date, close: Number((d.close * factor).toFixed(2)) }));
        scaledFrom = "sh518880";
      }
    }
  } catch { /* upstream failure: retry on next refresh */ }
  if (series.length >= 20 || scaledFrom) {
    const existingDates = new Set(history.map((h) => h.date));
    for (const s of series) {
      if (!existingDates.has(s.date)) {
        await insertRow(supabase, "snapshots", {
          id: crypto.randomUUID(), code, snapshot_date: s.date, price: String(s.close),
          source: code === GOLD_CODE ? `proxy:${scaledFrom}` : "backfill",
          created_at: new Date().toISOString(),
        });
      }
    }
    await setRunState(supabase, stateKey, cnParts().today);
    history = await loadHistory(supabase, code);
  } else if (series.length > 0) {
    // got some data but not enough; store it and mark backfill complete
    const existingDates = new Set(history.map((h) => h.date));
    for (const s of series) {
      if (!existingDates.has(s.date)) {
        await insertRow(supabase, "snapshots", {
          id: crypto.randomUUID(), code, snapshot_date: s.date, price: String(s.close),
          source: "backfill", created_at: new Date().toISOString(),
        });
      }
    }
    await setRunState(supabase, stateKey, cnParts().today);
    history = await loadHistory(supabase, code);
  }
  return history;
}

// ---------- DCA plans: lazy auto-billing (design 9.1) ----------
const FREQS = new Set(["daily", "weekly", "monthly"]);
const PLAN_COLS = "id,position_id,amount,freq,wday,mday,status,start_date,last_billed_date";
const dcaFreqLabel = (p) =>
  p.freq === "daily" ? "每日"
    : p.freq === "weekly" ? `每周${"日一二三四五六"[Number(p.wday)] ?? "日"}`
    : `每月${Number(p.mday)}号`;

function isDcaOccurrence(plan, dateStr) {
  const wd = weekdayOf(dateStr);
  if (plan.freq === "daily") return isTradingDayOf(dateStr); // daily DCA 仅在交易日扣款（节假日顺延）
  if (plan.freq === "weekly") return wd === Number(plan.wday);
  if (plan.freq === "monthly") return Number(dateStr.slice(8, 10)) === Number(plan.mday);
  return false;
}
function nextDcaOccurrence(plan, fromDate) {
  let d = fromDate;
  for (let i = 0; i < 400; i++, d = addDays(d, 1)) if (isDcaOccurrence(plan, d)) return d;
  return null;
}

async function billDcaPlans(supabase, userId, today) {
  const plans = await selectWhere(supabase, "dca_plans", PLAN_COLS, { user_id: userId, status: "active" });
  let billed = 0; // 本次写入流水条数（立即入账 + 待确认占位，design 6.13）
  const settingsRows = await selectWhere(supabase, "settings", "data", { user_id: userId });
  const settingsData = settingsRows[0]?.data ?? {};
  // M10：定投补记要回溯几十个扣款日，所以按 code 一次性取回整段净值窗口再查表；
  // 窗口太窄会把 start_date 较早的计划误判成「净值未公布」而永久卡在待确认。
  const histCache = new Map(); // pureCode -> { map, oldest, newest }
  const histOf = async (pureCode) => {
    if (!histCache.has(pureCode)) {
      const map = await navHistoryOf(pureCode);
      const keys = [...map.keys()].sort();
      histCache.set(pureCode, { map, oldest: keys[0] ?? null, newest: keys[keys.length - 1] ?? null });
    }
    return histCache.get(pureCode);
  };
  const queue = await getNavwait(supabase, userId);
  const queuedKeys = new Set(queue.map((x) => x.planId ? `${x.planId}:${x.occ}` : null));
  let queueDirty = false;
  for (const plan of plans) {
    const pos = await selectWhere(supabase, "positions", "id,code,name,quantity,cost_price,overrides",
      { id: plan.position_id, user_id: userId });
    if (!pos.length) continue;
    const feeCfg = feeConfig(settingsData, pos[0].overrides ?? {});
    const pureCode = String(pos[0].code).slice(1);
    let cursor = plan.last_billed_date ? addDays(plan.last_billed_date, 1) : plan.start_date;
    if (cursor > today) continue;
    let qty = Number(pos[0].quantity), cost = Number(pos[0].cost_price);
    for (let n = 0; n < 40; n++) { // bound work per trigger
      const occ = nextDcaOccurrence(plan, cursor);
      if (!occ || occ > today) break;
      cursor = addDays(occ, 1);
      const stateKey = `dca:${plan.id}:${occ}`;
      if (await getRunState(supabase, stateKey)) continue; // already billed (or manually corrected)
      // M10 口径（design 6.13，与手动单统一）：交易日扣款→确认净值日=当日；非交易日→顺延下一交易日。
      // 旧口径 nextTradingDay(occ) 会把流水日期记成 T+1 却用 T 日净值，日期与净值错开一天。
      const navDate = isTradingDayOf(occ) ? occ : nextTradingDay(occ);
      const gross = round2(Number(plan.amount));
      const hist = await histOf(pureCode);
      const nav = navDate > today ? null : hist.map.get(navDate) ?? null;
      // 窗口覆盖不到的久远扣款日（比最近 NAV_WINDOW_DAYS 个交易日还早）：
      // 既不是「尚未公布」也无从折算 → 不推进游标、不生成永远待确认的占位行，更早的历史请手工补录。
      if (nav == null && hist.oldest != null && navDate < hist.oldest) continue;
      // 钱已扣（支付宝侧），游标必须先走：立即入账与待确认两条路径都推进 last_billed_date
      const bump = await supabase.from("dca_plans")
        .update({ last_billed_date: occ, updated_at: new Date().toISOString() }).eq("id", plan.id);
      if (bump.error) throw new Error("db_dca_plans_update");
      plan.last_billed_date = occ;
      if (nav == null) {
        // 净值尚未公布（当晚 20:30 前 / QDII T+2 / 确认日未到）：
        // 立刻记一条待确认流水，公布后由补齐器自动折算份额、费用和持仓（design 6.13）
        const qk = `${plan.id}:${occ}`;
        if (queuedKeys.has(qk)) continue;
        const tradeId = crypto.randomUUID();
        await insertRow(supabase, "trades", {
          id: tradeId, user_id: userId, position_id: pos[0].id, side: "buy", price: "0",
          quantity: "0", trade_date: occ, source: "navwait",
          fee: null, net_amount: String(gross), created_at: new Date().toISOString(),
        });
        let isQdii = false;
        try { isQdii = !!(await fundMeta(supabase, pos[0].code, pos[0].name)).qdii; } catch { /* 档案取不到按国内口径 */ }
        queue.push({ tradeId, positionId: pos[0].id, side: "buy", kind: "amount", amount: gross,
          navDate, publishDate: publishDateFor(navDate, isQdii), pureCode,
          origin: "dca", planId: plan.id, occ });
        queuedKeys.add(qk);
        queueDirty = true;
        billed++;
        continue; // 不再 break：一个计划里"净值未到"不该挡住后续扣款日
      }
      // 净值已公布：毛额扣款 → 净申购 = 金额/(1+申购费率)，份额 = 净申购/确认日净值
      const netAmt = gross / (1 + feeCfg.subscribePct / 100);
      const addQty = Math.round((netAmt / nav) * 100) / 100;
      const feeAmt = round2(gross - netAmt);
      if (addQty > 0) {
        const newCost = qty + addQty > 0
          ? (qty * cost + gross) / (qty + addQty) : gross / addQty;
        const newQty = qty + addQty;
        await insertRow(supabase, "trades", {
          id: crypto.randomUUID(), user_id: userId, position_id: pos[0].id, side: "buy",
          price: String(nav), quantity: String(addQty), trade_date: navDate, source: "dca",
          fee: String(feeAmt), net_amount: String(round2(addQty * nav)),
          created_at: new Date().toISOString(),
        });
        const r = await supabase.from("positions")
          .update({ quantity: String(round(newQty)), cost_price: String(round(newCost, 8)), updated_at: new Date().toISOString() })
          .eq("id", pos[0].id).eq("user_id", userId);
        if (r.error) throw new Error("db_positions_update");
        qty = newQty; cost = newCost;
        await setRunState(supabase, stateKey, navDate);
        billed++;
      }
    }
  }
  if (queueDirty) await setNavwait(supabase, userId, queue);
  return billed;
}

// ---------- auto NAV for manual fund trades (design 10.4) ----------
// 15:00 截止规则：3 点前下单 → 当日净值；3 点后（或非交易日）→ 顺延下一交易日。
// 录入约定：价格栏留空/填 0 = 自动取净值；历史单按「确认日」录入最直接。
const isNavwait = (t) => t.source === "navwait";

function navDateFor(tradeDate, afterClose, nowMinutes, today) {
  if (!isTradingDayOf(tradeDate)) return nextTradingDay(tradeDate); // 非交易日（周末/节假日）下单 → 顺延
  if (afterClose === true) return nextTradingDay(tradeDate); // 显式 3 点后
  if (afterClose === false) return tradeDate; // 显式 3 点前（M9 分档控件；不再被录入钟点改写）
  if (tradeDate === today && nowMinutes >= 15 * 60) return nextTradingDay(tradeDate); // 当天单按录入钟点
  return tradeDate; // 历史单默认 3 点前；3 点后的请直接录下一交易日的日期（=确认日）
}

// 收益可见日（M9 口径）：确认净值日的净值当晚约 20:30 后陆续公布，故次日起可见该笔收益；
// QDII/海外标的净值发布通常再晚一天 → 确认日 +2。纯自然日推算，与 isTradingDay 无关（周末也照样能看到）。
function publishDateFor(navDate, qdii) { return addDays(navDate, qdii ? 2 : 1); }

// 显式三态：未传 = 按钟点自动判定（旧客户端口径不变）；传了 = 用户明确选的 3 点前/后
const afterCloseFlag = (v) => (v === true || v === "true" ? true : v === false || v === "false" ? false : undefined);

// 净值窗口取 60 个交易日（约 3 个月）。原先 15 条只够回溯两周：定投按计划起始日补记时，
// 更早的扣款日会被当成「净值尚未公布」而永久卡在待确认，手工补录历史单同样会漏判。
const NAV_WINDOW_DAYS = 60;
async function navHistoryOf(pureCode) {
  const list = await fetchFundNavHistory(pureCode, NAV_WINDOW_DAYS).catch(() => []);
  const m = new Map();
  for (const d of list) {
    const v = Number(d.nav);
    if (v > 0) m.set(String(d.date), v);
  }
  return m;
}

async function fetchNavOnDate(pureCode, dateStr) {
  return (await navHistoryOf(pureCode)).get(dateStr) ?? null;
}

const NAVWAIT_KEY = (userId) => `navwait:${userId}`;
async function getNavwait(supabase, userId) {
  const v = await getRunState(supabase, NAVWAIT_KEY(userId));
  return Array.isArray(v) ? v.filter((x) => x && x.tradeId) : [];
}
async function setNavwait(supabase, userId, list) {
  await setRunState(supabase, NAVWAIT_KEY(userId), list);
}

// 补齐器：净值公布后回填价格/费用并更新持仓。dashboard/refresh 每次触发，幂等可重入。
// exported for tests/ops scripts
export async function resolvePendingNavTrades(supabase, userId, today) {
  const list = await getNavwait(supabase, userId);
  if (!list.length) return 0;
  const remaining = [];
  let filled = 0;
  for (const item of [...list].sort((a, b) => (a.navDate < b.navDate ? -1 : 1))) {
    if (item.navDate > today) { remaining.push(item); continue; } // 净值日未到
    try {
      const trade = (await selectWhere(supabase, "trades",
        "id,position_id,side,quantity,source", { id: item.tradeId, user_id: userId }))[0];
      if (!trade || trade.source !== "navwait") continue; // 已删/已补：自愈出队
      const pos = (await selectWhere(supabase, "positions",
        "code,quantity,cost_price,overrides", { id: trade.position_id, user_id: userId }))[0];
      if (!pos) { remaining.push(item); continue; }
      const nav = await fetchNavOnDate(pos.code.slice(1), item.navDate);
      if (nav == null) { remaining.push(item); continue; } // 尚未公布，下轮再试
      const [settingsRows] = await Promise.all([
        selectWhere(supabase, "settings", "data", { user_id: userId }),
      ]);
      const cfg = feeConfig(settingsRows[0]?.data ?? {}, pos.overrides ?? {});
      // M10：定投行折算完成后来源回到 "dca"，手工单照旧 "manual"（design 6.13）
      const src = item.origin === "dca" ? "dca" : "manual";
      const q = Number(trade.quantity);
      let qty = Number(pos.quantity), cost = Number(pos.cost_price), fee, net, newQty, newCost, updTrade;
      if (trade.side === "buy" && item.kind === "amount") {
        // 金额式待补：份额 = (金额/(1+申购费率))/净值，成本按投入总金额摊入（与定投一致）
        const gross = round2(Number(item.amount));
        const netAmt = gross / (1 + cfg.subscribePct / 100);
        const addQty = Math.round((netAmt / nav) * 100) / 100;
        fee = round2(gross - netAmt);
        net = round2(addQty * nav);
        newQty = qty + addQty;
        newCost = addQty > 0 ? (qty * cost + gross) / newQty : cost;
        updTrade = {
          price: String(nav), quantity: String(addQty), fee: String(fee), net_amount: String(net),
          trade_date: item.navDate, source: src,
        };
      } else if (trade.side === "buy") {
        net = round2(q * nav);
        fee = round2(net * cfg.subscribePct / 100);
        newCost = (qty * cost + net + fee) / (qty + q);
        newQty = qty + q;
        updTrade = { price: String(nav), fee: String(fee), net_amount: String(net), trade_date: item.navDate, source: src };
      } else {
        const rows = (await selectWhere(supabase, "trades", "side,quantity,trade_date,source",
          { user_id: userId, position_id: trade.position_id }, ["trade_date", true]))
          .filter((t) => !isNavwait(t));
        const est = sellFeeEstimate(buildBuyLots(rows), q, nav, cfg, item.navDate);
        fee = est.fee; net = est.net;
        newQty = Math.max(0, qty - q); newCost = cost;
        updTrade = { price: String(nav), fee: String(fee), net_amount: String(net), trade_date: item.navDate, source: src };
      }
      const upd = await supabase.from("trades").update(updTrade)
        .eq("id", trade.id).eq("user_id", userId);
      if (upd.error) throw new Error("db_trades_update");
      const r = await supabase.from("positions")
        .update({ quantity: String(round(newQty)), cost_price: String(round(newCost, 8)), updated_at: new Date().toISOString() })
        .eq("id", trade.position_id).eq("user_id", userId);
      if (r.error) throw new Error("db_positions_update");
      // M10：定投档折算完成 → 写 dca:{planId}:{occ} 幂等键，billDcaPlans 不再重复补记该扣款日
      if (item.origin === "dca" && item.planId && item.occ) {
        await setRunState(supabase, `dca:${item.planId}:${item.occ}`, item.navDate);
      }
      filled++;
    } catch { remaining.push(item); } // 单条失败不阻断，下轮重试
  }
  if (remaining.length !== list.length) await setNavwait(supabase, userId, remaining);
  return filled;
}

async function rebuildPositionFromTrades(supabase, userId, positionId) {
  // deterministic replay of remaining trades (used after a manual trade deletion)
  // 待补净值单（source=navwait，price=0）不参与重放，补齐后按普通单入账
  const trades = (await selectWhere(supabase, "trades", "side,price,quantity,fee,source",
    { user_id: userId, position_id: positionId }, ["trade_date", true])).filter((t) => !isNavwait(t));
  let qty = 0, cost = 0;
  for (const t of trades) {
    const q = Number(t.quantity), p = Number(t.price);
    if (t.side === "buy") {
      // buy-side fee (null for legacy rows and non-funds) is part of the true cost
      const paid = q * p + (Number(t.fee) || 0);
      cost = qty + q > 0 ? (qty * cost + paid) / (qty + q) : p;
      qty += q;
    } else qty = Math.max(0, qty - q);
  }
  const r = await supabase.from("positions")
    .update({ quantity: String(round(qty)), cost_price: String(round(cost, 8)), updated_at: new Date().toISOString() })
    .eq("id", positionId).eq("user_id", userId);
  if (r.error) throw new Error("db_positions_update");
  return { quantity: String(round(qty)), cost_price: String(round(cost, 8)) };
}

// ---------- intraday fund estimates (design 9.3): display-only ----------
const SESSION = { start: 9 * 60 + 30, end: 15 * 60 };
const META_TTL_MS = 7 * 86400000, META_RETRY_MS = 86400000;
const EST_MIN_COVERAGE = 15; // min A-share coverage for a holdings rough-estimate (was 20; bond/low-equity still skip)
// Name-keyword -> index fallback for QDII index feeders whose target ETF is NOT in the
// A-share realtime feed (feeder to an HK-listed ETF). Applied only when ftype is 指数型,
// ETFCODE gave nothing and no index binding — never for active funds.
const NAME_INDEX_HINTS = [
  { re: /恒生科技/, indexCode: "hkHSTECH" },
  { re: /纳斯达克100|纳指100/, indexCode: "usNDX" },
  { re: /恒生指数/, indexCode: "hkHSI" },
];

const covOf = (m) => (m?.holdings ?? []).reduce((s, h) => s + (Number(h.weightPct) || 0), 0);

// exported for the prewarm/ops script (same logic, no divergence)
export async function fundMeta(supabase, code, name = null) {
  const key = `fundmeta3:${code}`; // v3: adds etfCode (feeder target ETF from eastmoney ETFCODE)
  const cached = await getRunState(supabase, key);
  const age = cached?.cached_at ? Date.now() - Date.parse(cached.cached_at) : Infinity;
  const useful = cached && (cached.indexCode || cached.etfCode || cached.qdii || covOf(cached) >= EST_MIN_COVERAGE);
  if (cached && age < (useful ? META_TTL_MS : META_RETRY_MS)) return cached;
  const pure = code.slice(1);
  let indexCode = null, holdings = [], qdii = false, etfCode = null, ftype = null;
  try {
    const b = await fetchFundIndexBinding(pure);
    if (b) {
      indexCode = b.indexCode ?? null;
      qdii = /QDII|海外/.test(String(b.ftype ?? "")) || !!b.overseas;
      ftype = b.ftype ?? null;
    }
  } catch { /* upstream failure */ }
  try { holdings = await fetchFundTopHoldings(pure); } catch { /* ignore */ }
  if (covOf({ holdings }) < EST_MIN_COVERAGE) {
    // thin coverage: index/feeder funds estimate off their target ETF instead; QDII
    // feeders whose ETF is not in the A-share feed fall back to the name whitelist.
    try { const etf = await fetchFundTargetEtf(pure); if (etf) etfCode = etf.code; } catch { /* ignore */ }
    if (!etfCode && !indexCode && /^指数型/.test(String(ftype ?? "")) && name) {
      const hint = NAME_INDEX_HINTS.find((h) => h.re.test(String(name)));
      if (hint) indexCode = hint.indexCode;
    }
  }
  const meta = { indexCode, holdings, qdii, etfCode, cached_at: new Date().toISOString() };
  await setRunState(supabase, key, meta);
  return meta;
}

// exported for the prewarm/verify scripts (same logic, no divergence)
export async function buildEstimates(supabase, fundCodes, latestNav, names = {}) {
  const metas = {};
  for (const code of fundCodes) metas[code] = await fundMeta(supabase, code, names[code] ?? null);
  const need = [...new Set(Object.values(metas).flatMap((m) => [
    ...(m.indexCode ? [m.indexCode] : []),
    ...(m.etfCode ? [m.etfCode] : []),
    ...m.holdings.map((h) => h.code),
  ]))];
  let rt = {};
  try { rt = await fetchRealtimeByCodes(need); } catch { return {}; }
  const out = {};
  for (const [code, m] of Object.entries(metas)) {
    const base = latestNav[code]?.price;
    if (!base) continue;
    const pctOf = (basis) => rt[basis]?.pct;
    if (m.indexCode && pctOf(m.indexCode) != null) {
      const pct = pctOf(m.indexCode);
      out[code] = {
        pct: round2(pct), est_nav: round2(base * (1 + pct / 100) * 1e2) / 1e2,
        basis: m.qdii ? "overseas" : "index", qdii: !!m.qdii, label: "估",
      };
    } else if (m.etfCode && pctOf(m.etfCode) != null) {
      // feeder fund: NAV tracks the on-exchange ETF — its live change is the most direct basis
      const pct = pctOf(m.etfCode);
      out[code] = {
        pct: round2(pct), est_nav: round2(base * (1 + pct / 100) * 1e2) / 1e2,
        basis: "index", qdii: !!m.qdii, label: "估", etf: m.etfCode,
      };
    } else if (m.holdings.length) {
      let acc = 0, cov = 0;
      for (const h of m.holdings) {
        const q = rt[h.code];
        if (q?.pct != null) { acc += (h.weightPct / 100) * q.pct; cov += h.weightPct; }
      }
      if (cov >= EST_MIN_COVERAGE) { // too little A-share coverage -> no meaningful estimate
        out[code] = {
          pct: Math.round(acc * 100) / 100,
          est_nav: Math.round(base * (1 + acc / 100) * 1e4) / 1e4,
          basis: "holdings", coverage: Math.round(cov), label: "粗估",
        };
      }
    }
  }
  return out;
}

// ---------- advice generation ----------
async function regenerateAdvices(supabase, userId, realtime, { today, minutes }) {
  const [positions, settingsRows, tradesAll, dcaRows] = await Promise.all([
    selectWhere(supabase, "positions",
      "id,code,name,asset_type,quantity,cost_price,opened_date,overrides", { user_id: userId }),
    selectWhere(supabase, "settings", "data", { user_id: userId }),
    selectWhere(supabase, "trades", "position_id,side,trade_date,quantity,source", { user_id: userId }),
    selectWhere(supabase, "dca_plans", PLAN_COLS, { user_id: userId, status: "active" }),
  ]);
  const dcaByPos = Object.fromEntries(dcaRows.map((r) => [r.position_id, r]));
  const settings = settingsRows[0]?.data ?? {};
  const codes = [...new Set(positions.map((p) => p.code))];
  const histories = {};
  for (const code of codes) {
    let h = await loadHistory(supabase, code);
    h = await backfillIfNeeded(supabase, code, h);
    histories[code] = h;
  }
  let indexCloses = null;
  if (positions.some((p) => p.asset_type === "fund")) {
    try {
      indexCloses = (await fetchKlineHistory("sh000300", 61)).map((d) => d.close);
    } catch { /* F5 silently skipped */ }
  }

  const enriched = positions.map((p) => {
    const price = realtime[p.code]?.price ?? lastSnapshotPrice(histories[p.code]);
    const mv = price != null ? price * Number(p.quantity) : 0;
    return { p, mv, price };
  }).filter((e) => e.mv > 0);
  const totalValue = enriched.reduce((s, e) => s + e.mv, 0);

  let out = [];
  for (const e of enriched) {
    const posTrades = tradesAll
      .filter((t) => t.position_id === e.p.id && !isNavwait(t)) // 待补净值单不进 FIFO/最后买入日
      .sort((a, b) => (a.trade_date < b.trade_date ? -1 : 1));
    const lastBuys = posTrades.filter((t) => t.side === "buy").map((t) => t.trade_date);
    const isFund = e.p.asset_type === "fund";
    const advices = evaluatePosition({
      position: {
        code: e.p.code, name: e.p.name, asset_type: e.p.asset_type,
        quantity: Number(e.p.quantity), costPrice: Number(e.p.cost_price),
        openedDate: e.p.opened_date, overrides: e.p.overrides ?? {},
        dca: dcaByPos[e.p.id]
          ? { amount: Number(dcaByPos[e.p.id].amount), freqLabel: dcaFreqLabel(dcaByPos[e.p.id]) }
          : null,
      },
      quote: realtime[e.p.code] ?? { price: e.price },
      history: histories[e.p.code] ?? [],
      totalValue, settings, today,
      lastBuyDate: lastBuys[lastBuys.length - 1] ?? null,
      indexCloses,
      feeCfg: isFund ? feeConfig(settings, e.p.overrides ?? {}) : undefined,
      buyLots: isFund ? buildBuyLots(posTrades) : undefined,
    });
    out.push(...advices);
  }
  out.push(...evaluateAllocation(
    enriched.map((e) => ({ asset_type: e.p.asset_type, mv: e.mv })), settings,
    { fundHasDca: dcaRows.length > 0 },
  ));

  // M13 趋势市闸门：空头/偏弱市场里补仓类（F1/E1/G1）买入建议降级为观察 + 7 天冷却，
  // 卖出建议不动——熊市该做的是控制回撤，而不是越跌越买。
  let gate = null;
  try {
    const mkt = await marketSnapshot(supabase);
    if (mkt?.regime?.gated) {
      const recent = await selectWhere(supabase, "advices", "code,rule_id,action,advice_date", { user_id: userId });
      const res = gateAdvices(out, mkt.regime, { today, recent });
      out = res.advices;
      gate = {
        state: mkt.regime.state, label: mkt.regime.label, score: mkt.regime.score,
        gated: res.gatedCount, dropped: res.droppedCount,
      };
      if (res.gatedCount || res.droppedCount) console.log("advice_gate", JSON.stringify(gate));
    }
  } catch (e) {
    console.warn("advice_gate_skipped", e?.message ?? e);
  }

  await deleteWhere(supabase, "advices", { user_id: userId, advice_date: today });
  for (const a of out) {
    await insertRow(supabase, "advices", {
      id: crypto.randomUUID(), user_id: userId, code: a.code, name: a.name,
      asset_type: a.asset_type, action: a.action, rule_id: a.rule_id,
      severity: a.severity, reason: a.reason, detail: a.detail ?? {},
      advice_date: today, created_at: new Date().toISOString(),
    });
  }
  await setRunState(supabase, `advices:${userId}`, today);
  return { advices: out, totalValue, gate };
}

const lastSnapshotPrice = (history) => (history.length ? history[history.length - 1].close : null);

// ---------- M36 总览 · 今日提醒 ----------
// 用户 2026-12-22：「在总览上加上今日提醒的功能，例如量能不够啊，或者突破放量啥的」。
// 覆盖：持仓里的场内标的 + 自选里的场内标的（自选可能含场外基金，跳过）。
// 数据：1 次腾讯实时（批量，含量比）+ 每只 1 次日线（10 分钟缓存）；整体 60 秒缓存（盘中）/ 10 分钟（收盘后）。
// 只在「今天有行情」时给提醒：休市、未开盘返回空（不拿昨天的数据充今天）。
const ALERT_TTL_OPEN = 60 * 1000;
const ALERT_TTL_CLOSED = 10 * 60 * 1000;
const ALERT_BARS_TTL = 10 * 60 * 1000;
const ALERT_MAX_CODES = 24;
const alertCache = new Map();
const alertBarsCache = new Map();

function alertSession(p) {
  if (!isTradingDay(p)) return { key: "holiday", label: "休市" };
  const m = p.minutes;
  if (m < 9 * 60 + 15) return { key: "pre", label: "未开盘" };
  if (m <= 11 * 60 + 35 || (m >= 12 * 60 + 55 && m <= 15 * 60 + 5)) return { key: "open", label: "盘中" };
  if (m > 11 * 60 + 35 && m < 12 * 60 + 55) return { key: "lunch", label: "午间休市" };
  return { key: "closed", label: "已收盘" };
}

async function alertDailyBars(code) {
  const hit = alertBarsCache.get(code);
  if (hit && Date.now() - hit.at < ALERT_BARS_TTL) return hit.bars;
  try {
    const bars = await fetchKlineHistory(code, 60);
    alertBarsCache.set(code, { at: Date.now(), bars });
    if (alertBarsCache.size > 200) alertBarsCache.delete(alertBarsCache.keys().next().value);
    return bars;
  } catch {
    return hit?.bars ?? []; // 拉不到就用旧缓存；没有就让「突破类」缺席，量能类照常
  }
}

async function todayAlertsPayload({ uid, positions = [], watchlist = [], now = Date.now() }) {
  const p = cnParts(new Date(now));
  const sess = alertSession(p);
  const norm = (c) => String(c ?? "").trim().toLowerCase();
  const heldCodes = [...new Set(positions.map((x) => norm(x.code)).filter(isExchangeCode))];
  const watchCodes = [...new Set(watchlist.map((w) => norm(typeof w === "string" ? w : w?.code)).filter(isExchangeCode))];
  const names = {};
  for (const x of positions) if (isExchangeCode(norm(x.code)) && x.name) names[norm(x.code)] = x.name;
  for (const w of watchlist) { const c = norm(w?.code); if (isExchangeCode(c) && w?.name) names[c] = w.name; }
  const heldSet = new Set(heldCodes);
  const codes = [...new Set([...heldCodes, ...watchCodes])].slice(0, ALERT_MAX_CODES);
  const skipped = {
    funds: positions.filter((x) => x.asset_type === "fund" && !isExchangeCode(norm(x.code))).length,
    gold: positions.filter((x) => x.asset_type === "gold").length,
    watch_funds: watchlist.filter((w) => isFundCode(norm(typeof w === "string" ? w : w?.code))).length,
  };
  const cover = {
    codes: codes.length,
    held: codes.filter((c) => heldSet.has(c)).length,
    watchOnly: codes.filter((c) => !heldSet.has(c)).length,
  };
  const drop = [];
  if (skipped.funds) drop.push(`场外基金 ${skipped.funds} 只`);
  if (skipped.watch_funds) drop.push(`自选里的场外基金 ${skipped.watch_funds} 只`);
  if (skipped.gold) drop.push(`积存金 ${skipped.gold} 只`);
  const scopeNote = `覆盖 ${cover.codes} 只场内标的（持仓 ${cover.held} · 自选 ${cover.watchOnly}）`
    + (drop.length ? `；${drop.join("、")}没有盘中量能，不在提醒范围` : "");
  const empty = {
    ok: true, date: p.today, as_of: cnStamp(new Date(now)), session: sess.key, session_label: sess.label,
    alerts: [], total: 0, omitted: 0, covered: cover, quiet: 0, stale: 0,
    skipped, scope_note: scopeNote, note: TODAY_ALERT_NOTE,
  };
  // 休市 / 还没开盘：今天没有行情，直接空（不拿昨天的数据充今天）
  if (sess.key === "holiday" || sess.key === "pre") return empty;
  if (!codes.length) return empty;

  const ttl = sess.key === "open" || sess.key === "lunch" ? ALERT_TTL_OPEN : ALERT_TTL_CLOSED;
  const key = `${uid}|${p.today}|${codes.join(",")}`;
  const hit = alertCache.get(key);
  if (hit && now - hit.at < ttl) return hit.payload;

  let quotes = {};
  try { quotes = await fetchTencentRealtime(codes); } catch { quotes = {}; }
  const barsArr = await Promise.all(codes.map((c) => alertDailyBars(c)));
  const rows = codes.map((code, i) => ({
    code,
    name: names[code] ?? quotes[code]?.name ?? code,
    held: heldSet.has(code),
    quote: quotes[code] ?? null,
    bars: barsArr[i] ?? [],
  }));
  const built = buildTodayAlerts({ rows, today: p.today, now, session: sess.key, sessionLabel: sess.label });
  const payload = { ...built, covered: cover, skipped, scope_note: scopeNote };
  alertCache.set(key, { at: now, payload });
  if (alertCache.size > 120) alertCache.delete(alertCache.keys().next().value);
  return payload;
}

// ---------- dashboard payload ----------
// 今日盈亏（券商口径，design 11 修订）：昨日持有份额按昨收，今日买入份额按买入价并扣
// 买入佣金，今日卖出份额按卖出价计实现盈亏。与主流券商 App 的「今日盈亏」一致。
function dayPnlOf(row, trades) {
  const price = row.price, prev = row.prev_close, qty = Number(row.quantity);
  if (price == null || prev == null || !Number.isFinite(qty)) return null;
  let bQty = 0, bAmt = 0, bFee = 0, sQty = 0, sAmt = 0;
  for (const t of trades) {
    const q = Number(t.quantity), p = Number(t.price);
    if (!(q > 0) || !(p > 0)) continue; // 无价/待补净值的流水不计
    if (t.side === "buy") { bQty += q; bAmt += q * p; bFee += Number(t.fee) || 0; }
    else { sQty += q; sAmt += q * p; }
  }
  const heldBefore = Math.max(0, qty + sQty - bQty); // 昨日持有（当前量 + 今日卖出 − 今日买入）
  let pnl = (price - prev) * heldBefore;
  if (bQty > 0) pnl += (price - bAmt / bQty) * bQty - bFee; // 今日买入
  if (sQty > 0) pnl += (sAmt / sQty - prev) * sQty; // 今日卖出（已实现）
  return round2(pnl);
}

// 可选佣金输入：null=未提供；数字(≥0,<1e6)=有效；NaN=格式非法（调用方返回 invalid_fee）
function parseFee(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n < 1e6 ? round2(n) : NaN;
}

function buildPositionsView(positions, realtime, snapshotsLatest, today) {
  return positions.map((p) => {
    const rt = realtime[p.code];
    const price = rt?.price ?? snapshotsLatest[p.code] ?? null;
    const cost = Number(p.cost_price);
    const qty = Number(p.quantity);
    const mv = price != null ? price * qty : 0;
    const pnlPct = price != null && cost ? (price / cost - 1) * 100 : null;
    let daysHeld = null;
    if (p.opened_date) {
      daysHeld = Math.max(0, Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${p.opened_date}T00:00:00Z`)) / 86400000));
    }
    return {
      id: p.id, code: p.code, name: p.name, asset_type: p.asset_type,
      quantity: p.quantity, cost_price: p.cost_price, opened_date: p.opened_date,
      overrides: p.overrides ?? null,
      price, prev_close: rt?.prevClose ?? null, day_pct: rt?.pct ?? null,
      market_value: Math.round(mv * 100) / 100,
      pnl_pct: pnlPct == null ? null : Math.round(pnlPct * 100) / 100,
      pnl_amount: price != null ? Math.round((price - cost) * qty * 100) / 100 : null,
      days_held: daysHeld,
      fee_warning: p.asset_type === "fund" && daysHeld != null && daysHeld < 7,
      source: rt ? "realtime" : "snapshot",
    };
  });
}

// ---------- 全市场宽基 ETF 资金流（M11，design 6.14） ----------
// 口径：净申赎 =（当日总份额 − 上一交易日总份额）× 当日净值，按宽基族汇总。
// 沪市份额来自上交所官方报表（TOT_VOL，万份，可按 STAT_DATE 取任意历史交易日）；
// 净值来自东财基金净值。份额日更、净值日更 → 汇总结果 20 分钟缓存，历史日份额长期缓存。
const ETFFLOW_TTL_MS = 20 * 60 * 1000;
const ETFFLOW_NAV_TTL_MS = 6 * 3600 * 1000;
const ETFFLOW_HIST_TTL_MS = 30 * 86400000;
const YI = 1e8; // 亿元

async function sseBroadShares(supabase, date) {
  const key = `etfflow:shares:${date}`;
  const cached = await getRunState(supabase, key);
  const age = cached?.at ? Date.now() - Date.parse(cached.at) : Infinity;
  // 既往交易日份额不再变化；当日可能未公布（空）或晚间更新，用短 TTL 重试。
  // 注意：空结果必须只按短 TTL 缓存——「今天还没公布」的日期跨天后会被当成「历史日」，
  // 若沿用 30 天 TTL 就会把那一天永久当作「没有数据」，as_of 会永远停在再前一天
  // （2026-10-23 实测：10-22 的份额当晚未公布被缓存为空，次日仍是空，指标显示 10-21）。
  const empty = !cached?.rows || Object.keys(cached.rows).length === 0;
  const ttl = empty ? ETFFLOW_TTL_MS : date < cnParts().today ? ETFFLOW_HIST_TTL_MS : ETFFLOW_TTL_MS;
  if (cached && age < ttl) return cached.rows ?? {};
  // 交易所接口偶发超时/限流：重试两次再放弃（失败不写缓存，下次仍会重取）
  let map = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { map = await fetchSseEtfShareMap(date); break; }
    catch (e) {
      if (attempt === 2) throw e;
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  const rows = {};
  for (const code of BROAD_ETF_CODES) {
    const r = map.get(code);
    if (r) rows[code] = { name: r.name, type: r.type, wan: r.wan };
  }
  await setRunState(supabase, key, { at: new Date().toISOString(), rows });
  return rows;
}

async function etfNavMap(supabase, code) {
  const key = `etfflow:nav:${code}`;
  const cached = await getRunState(supabase, key);
  const age = cached?.at ? Date.now() - Date.parse(cached.at) : Infinity;
  if (cached && age < ETFFLOW_NAV_TTL_MS) return cached.nav ?? {};
  const rows = await fetchFundNavHistory(code, 40);
  const nav = {};
  for (const r of rows) nav[r.date] = r.nav;
  // 空结果不缓存：上游偶发失败时不要把它钉住 6 小时，否则该 ETF 当天会整日缺数据
  if (Object.keys(nav).length) await setRunState(supabase, key, { at: new Date().toISOString(), nav });
  return nav;
}

// 最近一个份额已公布的交易日（收盘后当晚或次日公布；节假日/周末自动跳过）
async function latestSharesDate(supabase) {
  const today = cnParts().today;
  for (let i = 0; i <= 15; i++) {
    const d = addDays(today, -i);
    if (!isTradingDayOf(d)) continue;
    const rows = await sseBroadShares(supabase, d);
    if (Object.keys(rows).length) return d;
  }
  return null;
}

// exported for the ops/prewarm script
export async function broadEtfFlow(supabase, days = 6) {
  const cacheKey = `etfflow:v1:${days}`;
  const cached = await getRunState(supabase, cacheKey);
  const age = cached?.at ? Date.now() - Date.parse(cached.at) : Infinity;
  if (cached?.data && age < ETFFLOW_TTL_MS) return cached.data;

  const asOf = await latestSharesDate(supabase);
  if (!asOf) throw new Error("etfflow_no_share_data");

  // 需要 days+1 个交易日才能算 days 个日流量
  const dates = [];
  for (let i = 0; dates.length < days + 1 && i <= 60; i++) {
    const d = addDays(asOf, -i);
    if (isTradingDayOf(d)) dates.push(d);
  }
  dates.reverse();

  // 份额：按 3 个日期一批并发（交易所接口对突发并发敏感）；净值：一次并发取回
  const sharesList = [];
  for (let i = 0; i < dates.length; i += 3) {
    const chunk = dates.slice(i, i + 3);
    sharesList.push(...(await Promise.all(chunk.map((d) => sseBroadShares(supabase, d)))));
  }
  const navList = await Promise.all(BROAD_ETF_CODES.map((c) => etfNavMap(supabase, c).catch(() => ({}))));
  const sharesOfDate = Object.fromEntries(dates.map((d, i) => [d, sharesList[i]]));
  const navOfCode = Object.fromEntries(BROAD_ETF_CODES.map((c, i) => [c, navList[i]]));

  const flowDates = dates.slice(1); // 有日流量的日期（旧→新）
  const nameOf = {};
  for (const fam of BROAD_ETF_FAMILIES) for (const [code, name] of fam.items) nameOf[code] = name;

  // 逐只 ETF 的逐日流量
  const perCode = {};
  const totalByDate = Object.fromEntries(flowDates.map((d) => [d, 0]));
  for (const code of BROAD_ETF_CODES) {
    const nav = navOfCode[code] ?? {};
    const byDate = {};
    for (let i = 1; i < dates.length; i++) {
      const d = dates[i], prev = dates[i - 1];
      const wan = sharesOfDate[d]?.[code]?.wan;
      const wanPrev = sharesOfDate[prev]?.[code]?.wan;
      const navT = nav[d];
      if (wan == null || wanPrev == null || navT == null) continue;
      const deltaWan = wan - wanPrev;
      byDate[d] = {
        flow: deltaWan * 1e4 * navT,   // 净申赎金额（元）
        scale: wan * 1e4 * navT,       // 当日规模（元）
        delta_wan: deltaWan,
        nav: navT,
        day_pct: nav[prev] != null ? (navT / nav[prev] - 1) * 100 : null,
      };
      totalByDate[d] += byDate[d].flow;
    }
    perCode[code] = byDate;
  }

  const asOfPrev = dates[dates.length - 2] ?? null;
  const last5 = flowDates.slice(-5);
  const sum5 = (code) => last5.reduce((s, d) => s + (perCode[code]?.[d]?.flow ?? 0), 0);

  const families = BROAD_ETF_FAMILIES.map((fam) => {
    const items = fam.items.map(([code, fallbackName]) => {
      const cur = perCode[code]?.[asOf] ?? null;
      return {
        code,
        name: sharesOfDate[asOf]?.[code]?.name ?? fallbackName,
        flow: cur ? Math.round((cur.flow / YI) * 100) / 100 : null,
        flow5: Math.round((sum5(code) / YI) * 100) / 100,
        scale: cur ? Math.round((cur.scale / YI) * 100) / 100 : null,
        day_pct: cur?.day_pct != null ? Math.round(cur.day_pct * 100) / 100 : null,
        nav: cur?.nav ?? null,
        delta_wan: cur?.delta_wan != null ? Math.round(cur.delta_wan * 100) / 100 : null,
        shares_wan: sharesOfDate[asOf]?.[code]?.wan ?? null,
      };
    });
    const withFlow = items.filter((x) => x.flow != null);
    const flow = withFlow.reduce((s, x) => s + x.flow, 0);
    const scale = withFlow.reduce((s, x) => s + (x.scale ?? 0), 0);
    const flow5 = items.reduce((s, x) => s + (x.flow5 ?? 0), 0);
    const dayPct = scale > 0
      ? withFlow.reduce((s, x) => s + (x.day_pct ?? 0) * (x.scale ?? 0), 0) / scale
      : null;
    return {
      key: fam.key, label: fam.label,
      flow: withFlow.length ? Math.round(flow * 100) / 100 : null,
      flow5: Math.round(flow5 * 100) / 100,
      scale: Math.round(scale * 100) / 100,
      day_pct: dayPct == null ? null : Math.round(dayPct * 100) / 100,
      inflow_rt: scale > 0 && withFlow.length ? Math.round((flow / scale) * 10000) / 100 : null,
      items,
    };
  });

  const totalFlowNow = totalByDate[asOf] ?? 0;
  const totalScale = families.reduce((s, f) => s + (f.scale ?? 0), 0);
  const totalFlow5 = families.reduce((s, f) => s + (f.flow5 ?? 0), 0);
  // 连续净流入/流出天数（截至 asOf）
  let streak = 0, dir = 0;
  for (let i = flowDates.length - 1; i >= 0; i--) {
    const f = totalByDate[flowDates[i]] ?? 0;
    const s = f > 0 ? 1 : f < 0 ? -1 : 0;
    if (s === 0) break;
    if (dir === 0) dir = s;
    if (s !== dir) break;
    streak++;
  }
  const allItems = families.flatMap((f) => f.items).filter((x) => x.flow != null);
  const inflowCount = allItems.filter((x) => x.flow > 0).length;
  const outflowCount = allItems.filter((x) => x.flow < 0).length;

  const history = flowDates.map((d) => ({
    date: d,
    flow: Math.round((totalByDate[d] / YI) * 100) / 100,
  }));

  const data = {
    as_of: asOf,
    prev: asOfPrev,
    days: flowDates.length,
    total: {
      flow: Math.round((totalFlowNow / YI) * 100) / 100,
      flow5: Math.round(totalFlow5 * 100) / 100,
      scale: Math.round(totalScale * 100) / 100,
      inflow_rt: totalScale > 0 ? Math.round((totalFlowNow / YI / totalScale) * 10000) / 100 : null,
      streak, streak_dir: dir > 0 ? "in" : dir < 0 ? "out" : "flat",
      inflow_count: inflowCount, outflow_count: outflowCount, count: allItems.length,
    },
    families,
    history,
    meta: {
      source: "上交所官方 ETF 份额 × 东财净值",
      unit: "亿元",
      covered: "沪深300 / 中证500 / 中证1000 / 上证50 / 科创50 / 中证A500 / 双创50",
      uncovered: "纯深市宽基（创业板 159915、深证100 159901 等）暂未覆盖：深交所无公开历史份额接口",
      cache_ttl_min: ETFFLOW_TTL_MS / 60000,
    },
    updated_at: new Date().toISOString(),
  };
  await setRunState(supabase, cacheKey, { at: new Date().toISOString(), data });
  return data;
}

// ---------- 交易系统·买卖点（M12，design 6.15） ----------
const SIG_KLINE_TTL_MS = 20 * 60 * 1000; // 日线缓存：盘中最后一根由实时价覆盖，20 分钟足够
const SIG_MAX_CODES = 30;
const SIG_CODE_RE = /^(sh|sz|bj)\d{6}$/;

// 交易时段（A 股：9:30-11:30 / 13:00-15:00，节假日由日历排除）
function marketState(now = new Date()) {
  const p = cnParts(now);
  if (!isTradingDayOf(p.today)) return { state: "closed", label: "休市", isOpen: false, date: p.today };
  const m = p.minutes;
  if (m < 9 * 60 + 15) return { state: "pre", label: "盘前", isOpen: false, date: p.today };
  if (m < 9 * 60 + 30) return { state: "auction", label: "集合竞价", isOpen: false, date: p.today };
  if (m < 11 * 60 + 30) return { state: "am", label: "上午盘", isOpen: true, date: p.today };
  if (m < 13 * 60) return { state: "lunch", label: "午间休市", isOpen: false, date: p.today };
  if (m < 15 * 60) return { state: "pm", label: "下午盘", isOpen: true, date: p.today };
  return { state: "after", label: "已收盘", isOpen: false, date: p.today };
}

async function cachedKline(supabase, code, days = 300) {
  const key = `sig:kline:${code}`;
  const cached = await getRunState(supabase, key);
  const age = cached?.at ? Date.now() - Date.parse(cached.at) : Infinity;
  if (Array.isArray(cached?.bars) && cached.bars.length >= 62 && age < SIG_KLINE_TTL_MS) return cached.bars;
  const bars = await fetchKlineHistory(code, days);
  if (bars.length >= 62) await setRunState(supabase, key, { at: new Date().toISOString(), bars });
  return bars;
}

// 监测范围 = 持仓里的股票/场内ETF ∪ 设置里的自选股（去重、上限 30）
async function signalTargets(supabase, uid) {
  const positions = await selectWhere(supabase, "positions", "id,code,name,asset_type", { user_id: uid });
  const seen = new Map();
  for (const p of positions) {
    if (p.asset_type !== "stock" && p.asset_type !== "etf") continue;
    if (!seen.has(p.code)) seen.set(p.code, { code: p.code, name: p.name, asset_type: p.asset_type, held: true, position_id: p.id });
  }
  const settingsRows = await selectWhere(supabase, "settings", "data", { user_id: uid });
  const watch = Array.isArray(settingsRows[0]?.data?.watchlist) ? settingsRows[0].data.watchlist : [];
  for (const w of watch) {
    const code = String((typeof w === "object" && w ? w.code : w) ?? "").toLowerCase();
    if (!SIG_CODE_RE.test(code) || seen.has(code)) continue;
    seen.set(code, { code, name: String((typeof w === "object" && w ? w.name : "") ?? "") || code, asset_type: "watch", held: false });
  }
  return [...seen.values()].slice(0, SIG_MAX_CODES);
}

// 组装单用户的买卖点面板：现价/量比 → 覆盖最后一根日线 → 三策略判定 → 触发记录去重落库
// ---------- M20 找机会：候选池 → 日线指标 + 当日行情 + 主力资金 → 五个类型打分 ----------
// 「精选池」= 5 只宽基 ETF + 18 个行业 ETF 代理：都能直接交易，且都有 260+ 根日线。
const OPP_INDEX_POOL = [
  { code: "sh510300", name: "沪深300ETF", kind: "etf" },
  { code: "sh510500", name: "中证500ETF", kind: "etf" },
  { code: "sz159915", name: "创业板ETF", kind: "etf" },
  { code: "sh588000", name: "科创50ETF", kind: "etf" },
]; // 红利ETF 已在行业池（SECTOR_UNIVERSE.dividend），别重复
const OPP_POOL = [
  ...OPP_INDEX_POOL,
  ...SECTOR_UNIVERSE.map((x) => ({ code: x.code, name: x.name, kind: "etf" })),
];
const OPP_TTL_OPEN = 60 * 1000; // 盘中 60 秒（页面上手动刷新也就这个粒度）
const OPP_TTL_CLOSED = 5 * 60 * 1000;
const OPP_FLOW_TOP = 10; // 只给分最高的 10 只拉主力资金（每只一次上游请求）
const oppCache = new Map(); // `${scope}|${uid}` → { at, payload }

// 东八区的「YYYY-MM-DD HH:MM」：页面标题上显示的扫描时刻
function cnStamp(now = new Date()) {
  const p = cnParts(now);
  return `${p.today} ${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}`;
}

async function oppCandidates(supabase, scope, uid) {
  if (scope === "mine") {
    const targets = await signalTargets(supabase, uid);
    return targets.map((t) => ({
      code: t.code,
      name: t.name || t.code,
      kind: t.asset_type === "stock" ? "stock" : "etf",
    }));
  }
  const seen = new Set();
  return [...OPP_POOL, ...OPP_STOCK_POOL].filter((x) =>
    seen.has(x.code) ? false : (seen.add(x.code), true)
  );
}

// 场外没有「候选池」这回事：没有统一的场外基金清单可扫（同一指数的场外基金有几十只，挑哪只本身是另一件事），
// 所以场外只扫「你自己关心的基金」= 持仓里的场外基金 ∪ 自选里的场外基金（f 代码）。
const OTC_MAX_FUNDS = 20;
const OTC_NAV_TTL = 30 * 60 * 1000; // 净值一天只更新一次（约 20:30 后），半小时缓存足够

async function otcCandidates(supabase, uid) {
  const seen = new Map();
  const positions = await selectWhere(supabase, "positions", "id,code,name,asset_type", { user_id: uid });
  for (const p of positions) {
    if (p.asset_type !== "fund") continue;
    const pure = String(p.code ?? "").replace(/\D/g, "").slice(-6);
    if (!/^\d{6}$/.test(pure) || seen.has(pure)) continue;
    seen.set(pure, { code: `f${pure}`, pure, name: p.name || pure, held: true });
  }
  const settingsRows = await selectWhere(supabase, "settings", "data", { user_id: uid });
  const watch = Array.isArray(settingsRows[0]?.data?.watchlist) ? settingsRows[0].data.watchlist : [];
  for (const w of watch) {
    const code = String((typeof w === "object" && w ? w.code : w) ?? "").toLowerCase();
    const pure = isFundCode(code) ? code.slice(1) : "";
    if (!pure || seen.has(pure)) continue;
    seen.set(pure, { code: `f${pure}`, pure, name: String((typeof w === "object" && w ? w.name : "") ?? "") || pure, held: false });
  }
  return [...seen.values()].slice(0, OTC_MAX_FUNDS);
}

// 净值序列走 run_state 缓存：每只基金一次上游请求，半小时内复用
async function cachedNavs(supabase, pure) {
  const key = `opp:nav:${pure}`;
  const cached = await getRunState(supabase, key);
  const age = cached?.at ? Date.now() - Date.parse(cached.at) : Infinity;
  if (Array.isArray(cached?.navs) && cached.navs.length >= 60 && age < OTC_NAV_TTL) return cached.navs;
  const navs = await fetchFundNavHistory(pure, 300);
  if (navs.length >= 60) await setRunState(supabase, key, { at: new Date().toISOString(), navs });
  return navs;
}

// ================= 场外「同行业参考」（M22）=================
// 用户原话：「场外的也提供参考建议，从待选同行业挑出几个优质的作为建议」。
// 做法：从用户自己的场外基金认出「行业」，再到同行业里按公开数据（近一年收益 / 最大回撤 / 夏普 / 规模）
// 挑 3 只摆在一起比。**不是推荐买入**：同一指数的基金差别主要在跟踪误差和费率，收益也测不了未来。
const OTC_SEARCH_TTL = 7 * 24 * 3600 * 1000; // 同类基金清单一周更新一次
const OTC_SEARCH_EMPTY_TTL = 10 * 60 * 1000; // 搜不到时只挡 10 分钟，别把一次抖动记一周
const OTC_BASIC_TTL = 12 * 3600 * 1000;      // 规模/费率/夏普，一天两次
const OTC_PICK_TTL = 60 * 60 * 1000;         // 组装好的参考清单缓存 1 小时
const otcPickCache = new Map();

// 行业关键词表：key 去重 / label 展示 / kw 搜同类 / match 从基金名认行业（长的先匹配，避免「科创50」被「科技」抢走）
const OTC_PICK_INDUSTRIES = [
  { key: "hs300", label: "沪深300", kw: "沪深300ETF联接", match: ["沪深300"] },
  { key: "zz500", label: "中证500", kw: "中证500ETF联接", match: ["中证500"] },
  { key: "cyb", label: "创业板", kw: "创业板ETF联接", match: ["创业板"] },
  { key: "kc50", label: "科创50", kw: "科创50ETF联接", match: ["科创50", "科创板50"] },
  ...SECTOR_UNIVERSE.map((x) => ({
    key: x.key,
    label: x.name,
    kw: `${x.name}ETF联接`,
    match: x.name === "券商" ? ["券商", "证券"] : x.name === "房地产" ? ["房地产", "地产"]
      : x.name === "新能源车" ? ["新能源车", "新能源汽车"] : x.name === "军工" ? ["军工", "国防"]
        : x.name === "红利" ? ["红利", "股息"] : x.name === "黄金" ? ["黄金", "贵金属"]
          : x.name === "中概互联" ? ["中概互联", "海外互联"] : [x.name],
  })),
].sort((a, b) => Math.max(...b.match.map((m) => m.length)) - Math.max(...a.match.map((m) => m.length)));

const OTC_PICK_FALLBACK = ["hs300", "zz500", "cyb"];

function detectOtcIndustry(name) {
  const n = String(name ?? "");
  if (!n) return null;
  for (const g of OTC_PICK_INDUSTRIES) {
    if (g.match.some((m) => n.includes(m))) return g;
  }
  return null;
}

const otcIndustryOf = (key) => OTC_PICK_INDUSTRIES.find((g) => g.key === key) ?? null;

// 场外份额代码：6 位且不是场内 ETF/LOF（5xxxxx 沪市、15xxxx 深市）。16xxxx 的 LOF 场外也能申购，保留
const isOtcShareCode = (code) => /^\d{6}$/.test(code) && !/^(5\d|15)/.test(code);
// 指数基金里挑：货币/债券/QDII/FOF 不要（QDII 净值晚一天，跟场外的「今天」对不上）
const otcPickTypeOk = (ftype, name = "") => {
  const t = String(ftype ?? "");
  if (/货币|债券|理财|QDII|海外|FOF/.test(t)) return false;
  // 必须是指数类：FTYPE 明说「指数」，或名字里带指数/ETF联接/联接（主动混合基金不算同行业可比的「指数基金」）
  return /指数/.test(t) || /指数|ETF联接|联接/.test(String(name ?? ""));
};
// 只跟「被动型」比：增强/量化/优选/精选是主动下注，和跟踪同一个指数的被动基金不是一个比法
const otcPickPassiveOnly = (name) => !/增强|量化|优选|精选|主动/.test(String(name ?? ""));
// 港股 / 海外 / 纳指这类联接跟 A 股同行业指数不是一个市场，别混在一起比
const otcPickSameMarket = (name) => !/港股|香港|海外|纳斯达克|标普|美国|日经|德国|法国|东南亚|全球/.test(String(name ?? ""));
// A 类排前面（长期持有申购费更低），C 类次之，其它份额（E/I/Y/F/T/D 等机构/养老金份额）最后
const shareRank = (name) => {
  const c = String(name ?? "").match(/\(([A-Z]{1,3})\)\s*$/)?.[1] ?? "";
  return c === "A" ? 0 : c === "C" ? 1 : c === "" ? 0.5 : 2;
};

async function cachedFundSearch(supabase, kw) {
  const key = `opp:otcsearch:${kw}`;
  const cached = await getRunState(supabase, key);
  const age = cached?.at ? Date.now() - Date.parse(cached.at) : Infinity;
  const ttl = Array.isArray(cached?.rows) && cached.rows.length ? OTC_SEARCH_TTL : OTC_SEARCH_EMPTY_TTL;
  if (Array.isArray(cached?.rows) && age < ttl) return cached.rows;
  let rows = [];
  try {
    rows = await searchFundsByKeyword(kw);
  } catch {
    rows = [];
  }
  await setRunState(supabase, key, { at: new Date().toISOString(), rows: rows.slice(0, 30) });
  return rows;
}

async function cachedFundBasic(supabase, code6) {
  const key = `opp:otcbasic:${code6}`;
  const cached = await getRunState(supabase, key);
  const age = cached?.at ? Date.now() - Date.parse(cached.at) : Infinity;
  if (cached?.basic && age < OTC_BASIC_TTL) return cached.basic;
  let basic = null;
  try {
    basic = await fetchFundBasic(code6);
  } catch {
    basic = null;
  }
  if (basic) await setRunState(supabase, key, { at: new Date().toISOString(), basic });
  return basic;
}

// 同行业候选：两次搜索（「XX ETF 联接」+「XX」）合并 → 只要场外指数类且名字确实属于这个行业
async function otcIndustryCandidates(supabase, group) {
  const [byLian, byName] = await Promise.all([
    cachedFundSearch(supabase, group.kw),
    cachedFundSearch(supabase, group.label),
  ]);
  const seen = new Map();
  for (const f of [...byLian, ...byName]) {
    if (!isOtcShareCode(f.code) || !otcPickTypeOk(f.ftype, f.name) || !otcPickPassiveOnly(f.name)
      || !otcPickSameMarket(f.name)) continue;
    if (!group.match.some((m) => f.name.includes(m))) continue;
    if (seen.has(f.code)) continue;
    seen.set(f.code, f);
  }
  return [...seen.values()]
    .sort((a, b) => shareRank(a.name) - shareRank(b.name) || a.code.localeCompare(b.code))
    .slice(0, OTC_PICK_CONFIG.candidatesPerIndustry);
}

const pctStr = (v) => (v == null ? "--" : `${v > 0 ? "+" : ""}${v}%`);

async function buildOtcPickGroup(supabase, group, mineList, stat) {
  const cand = await otcIndustryCandidates(supabase, group);
  const mineRows = mineList
    .filter((x) => Array.isArray(x.navs) && x.navs.length >= OTC_PICK_CONFIG.minBars)
    .map((x) => ({ code6: x.code6, name: x.name, navs: x.navs }));
  if (!cand.length && !mineRows.length) return null;
  stat.searched += cand.length;
  const fill = async (list) => mapLimit(list, 6, async (f) => {
    let navs = [];
    try {
      navs = await cachedNavs(supabase, f.code);
    } catch {
      navs = [];
    }
    return { code6: f.code, name: f.name, navs, basic: null };
  });
  const rows = [...(await fill(cand)), ...mineRows]
    .filter((r) => r.navs.length >= OTC_PICK_CONFIG.minBars);
  if (!rows.length) return null;
  // 规模/夏普/回撤要一次请求，只给候选里的前 8 只（自己的那只本来就有净值，不需要再花请求）
  // 自己那只永远要补基本信息（要拿它的名次才能说清「要不要换」），其余按净值排名补前几只
  const heldRows = rows.filter((r) => mineList.some((x) => x.code6 === r.code6));
  const otherRows = rows.filter((r) => !mineList.some((x) => x.code6 === r.code6));
  const basicRows = [...heldRows, ...otherRows].slice(0, OTC_PICK_CONFIG.basicLookups + heldRows.length);
  const allBasic = await mapLimit(basicRows, 6, async (r) => ({
    ...r, basic: await cachedFundBasic(supabase, r.code6),
  }));
  stat.evaluated += allBasic.length;
  const heldCodes = new Set(mineList.map((x) => x.code6));
  // 自己的那只也参与排名：要先知道「你自己这只在同类里排第几」，才能说清「没必要换 / 换哪只」
  const ranked = rankOtcPickFunds(allBasic, { limit: allBasic.length });
  if (!ranked.length) return null;
  const mineRanked = ranked.filter((f) => heldCodes.has(f.code6));
  // 同一只基金的 A/C 份额不重复占位：按去掉份额后缀的名字去重，留同类分更高的那一档
  const baseNameOf = (n) => String(n ?? "").replace(/\([A-Z]{1,3}\)\s*$/, "").replace(/[A-Z]\s*$/, "").trim();
  const funds = [];
  const seenBase = new Set();
  for (const f of ranked) {
    if (heldCodes.has(f.code6)) continue;
    const base = baseNameOf(f.name);
    if (seenBase.has(base)) continue;
    seenBase.add(base);
    funds.push(f);
    if (funds.length >= OTC_PICK_CONFIG.fundsPerIndustry) break;
  }
  const mine = mineList.map((x) => {
    const r = ranked.find((f) => f.code6 === x.code6);
    return {
      code: x.code,
      name: x.name,
      ret1yPct: r?.ret1yPct ?? null,
      maxDrawdownPct: r?.maxDrawdownPct ?? null,
      scaleYi: r?.scaleYi ?? null,
      rankInIndustry: r?.rankInIndustry ?? null,
      totalInIndustry: r?.totalInIndustry ?? null,
    };
  });
  let line = `这个板块里按近一年收益 / 最大回撤 / 夏普 / 规模挑的 ${funds.length || ranked.length} 只 —— 同板块的基金差别主要在跟踪误差和费率`;
  const own = mineRanked[0];
  const best = ranked[0];
  if (own && best) {
    if (own.code6 === best.code6) {
      line = `你自己这只 ${own.name} 就是同类里排第 1/${own.totalInIndustry}（近一年 ${pctStr(own.ret1yPct)}、回撤 ${pctStr(own.maxDrawdownPct)}）—— 没必要换`
        + (funds.length ? "，下面列的是紧随其后的几只，可以当备选看着" : "，同类里也没有别的被动指数基金可比");
    } else if (own.ret1yPct != null && best.ret1yPct != null && funds.length) {
      const dRet = Number((best.ret1yPct - own.ret1yPct).toFixed(1));
      const dDd = own.maxDrawdownPct != null && best.maxDrawdownPct != null
        ? Number((best.maxDrawdownPct - own.maxDrawdownPct).toFixed(1)) : null;
      const cmp = [];
      if (dRet !== 0) cmp.push(`收益${dRet > 0 ? "高" : "低"} ${Math.abs(dRet)} 个点`);
      if (dDd != null && Math.abs(dDd) >= 0.5) cmp.push(`回撤${dDd > 0 ? "小" : "大"} ${Math.abs(dDd)} 个点`);
      line = `同类里 ${best.name} 排第 1/${best.totalInIndustry}（近一年 ${pctStr(best.ret1yPct)}、回撤 ${pctStr(best.maxDrawdownPct)}），`
        + `你的 ${own.name} 排第 ${own.rankInIndustry}/${own.totalInIndustry}（${pctStr(own.ret1yPct)} / ${pctStr(own.maxDrawdownPct)}）`
        + `—— ${cmp.length ? cmp.join("、") : "其实差不多"}（口径：近一年）`;
    }
  }
  return {
    industry: group.key,
    industryLabel: group.label,
    why: mine.length
      ? `你持有同行业的 ${mine.map((x) => x.name).join("、")}`
      : "你还没持有这个行业的场外基金 —— 按最近 20 个交易日这个行业的强弱挑出来给你看看，同类里这几只数据更好",
    mine,
    funds,
    line,
  };
}

// 板块池：4 个宽基 + 18 个行业，直接用市场快照里已经算好的 trendOf 结果（不额外取数）
function otcBoardUniverse(market) {
  const rows = [];
  for (const m of INDEX_UNIVERSE) {
    const t = market?.indices?.find((x) => x.key === m.key) ?? null;
    rows.push({ key: m.key, name: m.name, group: "宽基", t });
  }
  for (const m of SECTOR_UNIVERSE) {
    const t = market?.sectors?.find((x) => x.key === m.key) ?? null;
    rows.push({ key: m.key, name: m.name, group: m.group, t });
  }
  return rows;
}

// 场外「按板块看」：先判板块到没到补仓节点，再在同板块里挑强势优质的被动指数基金。
// 板块判定用市场快照（10 分钟缓存），所以这一步几乎不花上游请求；花钱的是每个板块的基金搜索 + 净值。
async function buildOtcBoards(supabase, { uid = null, cand = null, market = null, env = null } = {}) {
  const cacheKey = `otcboards|${uid ?? ""}`;
  const hit = otcPickCache.get(cacheKey);
  if (hit && Date.now() - hit.at < OTC_PICK_TTL) return { ...hit.payload, cached: true };

  const mineCand = cand ?? (await otcCandidates(supabase, uid).catch(() => []));
  // 你的基金属于哪个板块：先按名字认，认不出就用东财正式名再认一次（自己起名「我的基金」也认得）
  const byIndustry = new Map();
  for (const x of mineCand) {
    let g = detectOtcIndustry(x.name);
    if (!g) {
      const basic = await cachedFundBasic(supabase, x.pure).catch(() => null);
      if (basic?.name) {
        x.name = basic.name;
        g = detectOtcIndustry(basic.name);
      }
    }
    if (!g) continue;
    if (!byIndustry.has(g.key)) byIndustry.set(g.key, []);
    byIndustry.get(g.key).push(x);
  }

  // 22 个板块逐个判「到没到补仓节点」，取得到位的几个（同一档里按到位程度排）
  const all = otcBoardUniverse(market ?? {})
    .map((b) => {
      const st = otcBoardState(b.t);
      return st ? { ...b, ...st } : null;
    })
    .filter(Boolean);
  const atNode = all.filter((b) => b.state !== "watch").sort((a, b) => b.priority - a.priority);
  const fellBack = atNode.length === 0;
  // 到位的板块先摆出来；不够 3 个时，把「最接近」的补在后面（state 仍是 watch，卡片标「先别动」），
  // 这样即使今天只有黄金跌到位，页面也不至于只剩一张卡。
  let near = [];
  if (atNode.length < OTC_BOARD_CONFIG.maxBoards) {
    near = all
      .filter((b) => b.state === "watch" && b.t?.ok && !atNode.some((x) => x.key === b.key))
      .map((b) => ({ ...b, gap: otcBoardGap(b.t) }))
      .sort((a, b) => a.gap - b.gap)
      .slice(0, OTC_BOARD_CONFIG.maxBoards - atNode.length);
  }
  const boards = [...atNode.slice(0, OTC_BOARD_CONFIG.maxBoards), ...(fellBack ? near.slice(0, 2) : near)];

  const stat = { searched: 0, evaluated: 0 };
  // 板块之间互不依赖：并发跑，别串行等
  const built = await mapLimit(boards, 3, async (b) => {
    const g = otcIndustryOf(b.key);
    if (!g) return null;
    const mineRaw = byIndustry.get(b.key) ?? [];
    const mineList = await mapLimit(mineRaw, 2, async (x) => {
      let navs = [];
      try {
        navs = await cachedNavs(supabase, x.pure);
      } catch {
        navs = [];
      }
      return { code6: x.pure, code: x.code, name: x.name, navs };
    });
    const group = await buildOtcPickGroup(supabase, g, mineList, stat).catch(() => null);
    if (!group) return null;
    // 手上没有这个板块 = 开仓；有 = 补仓（两种说法，不然「补仓」会让人以为自己已经买了）
    const holds = (group.mine ?? []).length > 0;
    return {
      ...group,
      group: b.group,
      state: b.state,
      stateLabel: otcBoardActionLabel(b.state, holds),
      stateTone: b.stateTone,
      holds,
      priority: b.priority,
      signals: b.signals,
      boardWhy: b.why,
      funds: (group.funds ?? []).map((f) => ({
        ...f,
        verdictLabel: otcFundActionLabel(f.verdict, holds) ?? f.verdictLabel,
      })),
    };
  });

  // ---- 卖出侧：只提醒你自己持有的板块 ----
  // 「板块要卖出的也提醒下」：没买的东西不需要让你卖，所以这里只扫 byIndustry 里有的板块。
  const sells = [];
  for (const b of otcBoardUniverse(market ?? {})) {
    const held = byIndustry.get(b.key);
    if (!held || !held.length) continue;
    const st = otcBoardSellState(b.t);
    if (!st) continue;
    const mine = await mapLimit(held, 3, async (x) => {
      let navs = [];
      try {
        navs = await cachedNavs(supabase, x.pure);
      } catch {
        navs = [];
      }
      const [q] = rankOtcPickFunds([{ code6: x.pure, name: x.name, navs, basic: null }], { limit: 1 });
      return {
        code: x.code, name: x.name,
        ret1yPct: q?.ret1yPct ?? null, maxDrawdownPct: q?.maxDrawdownPct ?? null, scaleYi: null,
      };
    });
    sells.push({
      industry: b.key,
      industryLabel: b.name,
      group: b.group,
      state: st.state,
      stateLabel: st.stateLabel,
      stateTone: st.stateTone,
      why: st.why,
      action: st.action,
      signals: st.signals,
      priority: st.priority,
      mine,
    });
  }
  sells.sort((a, b) => b.priority - a.priority);

  const groups = built.filter(Boolean).map((g) => ({
    ...g,
    why: g.holds
      ? g.boardWhy
      : `${g.boardWhy}（你手上没有这个板块的基金，所以这是开仓不是补仓）`,
    boardWhy: undefined,
  }));
  const gate = env?.regime
    ? {
      label: env.regime.gateLabel ?? "未知",
      text: env.regime.gate === "pause"
        ? "大盘闸门：暂停开新仓 —— 就算板块到了开仓 / 补仓的节点也别急着买，先加自选盯着。"
        : env.regime.gate === "caution"
          ? "大盘还在修复：可以小仓分批，别一次打满。"
          : "大盘没大问题：按计划分批就行，别追离均线太远的。",
      tone: env.regime.gate === "pause" ? "down" : env.regime.gate === "caution" ? "neutral" : "up",
    }
    : null;

  const payload = {
    ok: groups.length > 0,
    groups,
    sells: sells.slice(0, 3).map(({ priority, ...rest }) => rest),
    gate,
    universe: { industries: groups.length, searched: stat.searched, evaluated: stat.evaluated },
    note: groups.length
      ? (fellBack
        ? "今天 22 个板块都还没到开仓 / 补仓的节点 —— 下面两个是「最接近」的，标着「先别动」，可以点「加自选」等它跌到位。不是推荐买入。"
        : "板块到了可以开仓 / 补仓的节点，再从同板块里按近一年收益 / 最大回撤 / 夏普 / 规模挑了几只被动指数基金 —— 只是候选，不是推荐买入，也不预测收益；点「加自选」先盯着，等真正想动手时再比。"
          + (near.length ? "标「先别动」的是今天离补仓位最近的几个，还没到位，只适合加自选盯着。" : ""))
      : market
        ? "今天 22 个板块（4 宽基 + 18 行业）都还没到补仓节点 —— 回撤不够深、或者趋势还坏着；等跌到位页面会自己列出来。"
        : "这次没取到板块行情（东财/腾讯的日线没通）—— 下次进页面会自动重试。",
  };
  if (groups.length) otcPickCache.set(cacheKey, { at: Date.now(), payload });
  return { ...payload, cached: false };
}

// 场外找机会：只有「我的基金」一个范围（精选池在场外不成立，返回空 + 一句说明）
async function otcOpportunitiesPayload(supabase, { scope = "mine", uid = null } = {}) {
  const emptyByType = Object.fromEntries(OPP_TYPES_OTC.map((t) => [t.key, 0]));
  const base = {
    ok: true, as_of: cnStamp(), scope, channel: "otc", cached: false,
    types: OPP_TYPES_OTC, counts: { total: 0, byType: emptyByType }, items: [],
    pool: { candidates: 0, evaluated: 0, failed: 0 },
  };
  if (scope === "pool") {
    return {
      ...base,
      env: buildEnv({}),
      picks: null,
      note: "场外没有全市场精选池 —— 机会只扫你自己的基金；下面按板块看哪些板块到了补仓位。",
    };
  }
  const cand = await otcCandidates(supabase, uid);
  const market = await marketSnapshot(supabase).catch(() => null);
  if (!cand.length) {
    const env = buildEnv({ market });
    const picks = await buildOtcBoards(supabase, { uid, cand, market, env }).catch(() => null);
    return {
      ...base,
      env,
      picks,
      note: "持仓和自选里还没有场外基金 —— 去「持仓」加一笔，或到「看盘」搜基金代码（f 开头）加进自选；下面按板块先看看哪些板块到了补仓位。",
    };
  }
  const [navPairs, breadth] = await Promise.all([
    mapLimit(cand, 3, async (x) => {
      try {
        return [x.code, await cachedNavs(supabase, x.pure)];
      } catch {
        return [x.code, []];
      }
    }),
    breadthSnapshot(supabase).catch(() => null),
  ]);
  const navsByCode = Object.fromEntries(navPairs);
  const rows = cand.map((x) => ({ code: x.code, name: x.name, navs: navsByCode[x.code] ?? [] }));
  const env = buildEnv({ market, breadth });
  const picks = await buildOtcBoards(supabase, { uid, cand, market, env }).catch(() => null);
  const out = buildOtcOpportunities({ rows, env });
  return {
    ...base,
    env,
    counts: out.counts,
    items: out.items,
    picks,
    pool: {
      candidates: cand.length,
      evaluated: rows.filter((r) => r.navs.length >= OPP_CONFIG_OTC.minBars).length,
      failed: out.failed,
    },
    note: "场外口径：只看每日净值（趋势、回撤、连涨连跌），没有盘口/量能/资金；按当日 15:00 前净值申赎，做不了日内 T。",
  };
}

// 找机会主流程：一次批量取行情 + 逐码日线（20 分钟缓存）→ 打分 → 头部候选补主力资金再打一次分
// ---------- M30 消息面：公告标题的关键词命中（利好 / 风险） ----------
// 只给「头部候选」拉公告（一次 12 个请求，3 并发），30 分钟缓存：公告一天几条，没必要每次扫描都打一遍
const OPP_NEWS_TOP = 12;
const NEWS_TTL_MS = 30 * 60 * 1000;

async function cachedAnnouncements(supabase, code) {
  const key = `opp:ann:${code}`;
  try {
    const cached = await getRunState(supabase, key);
    const age = cached?.at ? Date.now() - Date.parse(cached.at) : Infinity;
    if (Array.isArray(cached?.list) && age < NEWS_TTL_MS) return cached.list;
  } catch { /* 缓存读不到就当没有 */ }
  const list = await fetchAnnouncementList(code);
  if (list.length) {
    try { await setRunState(supabase, key, { at: new Date().toISOString(), list }); } catch { /* 写缓存失败不影响返回 */ }
  }
  return list;
}

const newsUnavailable = (code, name) => ({
  ok: false, code, name, source: "eastmoney", days: 30,
  total: 0, goodCount: 0, badCount: 0, tone: "none", toneLabel: "无公告",
  summary: "公告接口这次没取到（不影响上面的技术面判断）", gradeNote: null, items: [], note: NEWS_NOTE,
});

// 给头部候选补消息面：利好只展示、不加分；命中风险关键词把 A 降到 B（风险披露要让人先看见）
async function attachNews(supabase, items = []) {
  // ETF 没有「上市公司公告」（东财公告库对 510300/512690/159928 都是 0 条），
  // ETF 的消息面是指数/行业新闻，是另一套东西 —— 这一版不做，也不在卡片上写「无公告」占位。
  const targets = items.filter((it) => it.kind === "stock").slice(0, OPP_NEWS_TOP);
  const pairs = await mapLimit(targets, 3, async (it) => {
    try {
      const list = await cachedAnnouncements(supabase, it.code);
      return [it.code, buildNewsDigest({ code: it.code, name: it.name, list })];
    } catch {
      return [it.code, newsUnavailable(it.code, it.name)];
    }
  });
  const byCode = Object.fromEntries(pairs);
  for (const it of items) {
    const d = byCode[it.code];
    if (!d) continue;
    it.news = d;
    it.grade = capGradeByNews(it.grade, d);
  }
  return items;
}

// ---------- M31 热点：全局突发消息 → 关联个股/概念 → 今天的涨跌 ----------
// 用户要的是「一个板块专门放突发利好，消息是全局推送」。这里只做三件事实（消息来源、关联标的、此刻涨跌），
// 不判断利好利空；3 分钟缓存，因为快讯本身几分钟就换一批。
const HOT_TTL_MS = 3 * 60 * 1000;
let hotCache = { at: 0, payload: null };

async function hotPayload() {
  if (hotCache.payload && Date.now() - hotCache.at < HOT_TTL_MS) {
    return { ...hotCache.payload, cached: true };
  }
  let news = [];
  let source = "同花顺快讯";
  try {
    news = await fetchFlashNews({ pages: 4, pageSize: 60 }); // 4 页 ≈ 从昨晚 19:00 到现在
  } catch {
    // 同花顺挂了退新浪 7x24：能看消息，但没有关联个股，页面会只剩标题
    news = await fetchSinaFlash({ pageSize: 40 });
    source = "新浪 7x24";
  }
  const codes = [...new Set(news.flatMap((n) => n.stocks.map((s) => s.code)))];
  const quotes = codes.length ? await fetchRealtimeByCodes(codes).catch(() => ({})) : {};
  const built = buildHotPayload({ news, quoteOf: (code) => quotes?.[code] ?? null });
  const payload = {
    ok: true,
    as_of: cnStamp(),
    cached: false,
    source,
    ...built,
    note: HOT_NOTE,
  };
  hotCache = { at: Date.now(), payload };
  return payload;
}

async function opportunitiesPayload(supabase, { scope = "pool", uid = null } = {}) {
  const mk = marketState();
  const ttl = mk.isOpen ? OPP_TTL_OPEN : OPP_TTL_CLOSED;
  // 只缓存「精选池」：自选会被用户随时改，缓存会让人以为刚加的标的没生效
  const cacheKey = `${scope}|${uid ?? ""}`;
  const hit = scope === "pool" ? oppCache.get(cacheKey) : null;
  if (hit && Date.now() - hit.at < ttl) return { ...hit.payload, cached: true };

  const cand = await oppCandidates(supabase, scope, uid);
  const emptyByType = Object.fromEntries(OPP_TYPES.map((t) => [t.key, 0]));
  if (!cand.length) {
    const payload = {
      ok: true, as_of: cnStamp(), scope, channel: "exchange", cached: false,
      env: buildEnv({}), counts: { total: 0, byType: emptyByType },
      types: OPP_TYPES, items: [],
      pool: { candidates: 0, evaluated: 0, failed: 0 },
      note: "自选里还没有可以扫描的股票 / 场内 ETF —— 去「看盘」搜一个标的，点 ☆ 加进自选。",
    };
    if (scope === "pool") oppCache.set(cacheKey, { at: Date.now(), payload });
    return payload;
  }

  const codes = cand.map((x) => x.code);
  const [quotes, market, breadth] = await Promise.all([
    fetchRealtimeByCodes(codes).catch(() => ({})),
    marketSnapshot(supabase).catch(() => null),
    breadthSnapshot(supabase).catch(() => null),
  ]);
  const barsPairs = await mapLimit(cand, 4, async (x) => {
    try {
      return [x.code, await cachedKline(supabase, x.code, 300)];
    } catch {
      return [x.code, null];
    }
  });
  const barsByCode = Object.fromEntries(barsPairs);
  const rows = cand.map((x) => {
    const bars = barsByCode[x.code] ?? [];
    const q = quotes?.[x.code] ?? null;
    const lastClose = bars.length ? bars[bars.length - 1].close : null;
    // 价格：盘中用实时价，收盘后用最后一根日线收盘价（盘后价格不动，别拿它反复刷新指标）；
    // 但涨跌幅 / 成交额这些「当日场况」照常带上 —— 否则收盘后每张卡的涨跌都变成「--」。
    const price = (q && mk.isOpen && q.price > 0 ? q.price : null) ?? lastClose ?? q?.price ?? null;
    const quote = price != null ? { ...(q ?? {}), price } : null;
    return { ...x, bars, quote };
  });
  const env = buildEnv({ market, breadth });

  // 第一遍：不拉资金（省上游请求），只为挑出头部候选
  const first = buildOpportunities({ rows, env, withBacktest: false });
  const flowPairs = await mapLimit(first.items.slice(0, OPP_FLOW_TOP).map((it) => it.code), 3, async (code) => {
    try {
      return [code, await fetchMoneyFlow(code)];
    } catch {
      return [code, null];
    }
  });
  const flows = Object.fromEntries(flowPairs);
  // 第二遍：带上资金 + 同类策略在这只标的历史胜率
  const final = buildOpportunities({
    rows: rows.map((r) => ({ ...r, flow: flows[r.code] ?? null })),
    env,
    withBacktest: true,
  });

  // 消息面只补在头部候选上（后面的条目本来也不看）；取不到就 ok:false，不假装「暂无消息」
  await attachNews(supabase, final.items);

  const payload = {
    ok: true,
    as_of: cnStamp(),
    scope,
    channel: "exchange",
    cached: false,
    env,
    types: OPP_TYPES,
    counts: final.counts,
    items: final.items,
    pool: {
      candidates: cand.length,
      evaluated: rows.filter((r) => r.bars.length >= OPP_CONFIG.minBars).length,
      failed: final.failed,
      // 池子构成：页面据此说明「22 只 ETF + 19 只个股龙头」，不必在前端硬编数字
      byKind: {
        etf: cand.filter((x) => x.kind !== "stock").length,
        stock: cand.filter((x) => x.kind === "stock").length,
      },
    },
    // 页面底部已有固定的「不是买入信号」免责，这里只补扫描口径，别重复同一句话
    note: scope === "pool"
      ? "扫描口径：日线结构 + 当日行情 + 主力资金，同一套阈值对池子里所有标的生效（不按单只调参）；一次最多列 12 条。精选池 = 22 只 ETF + 19 只个股龙头：个股有涨跌停、停牌、退市与业绩暴雷风险，波动比 ETF 大，还没练熟就先做 ETF。消息面只覆盖个股：近 30 天上市公司公告标题的关键词命中（利好不加分，命中风险关键词最多给到 B 级），程序读不懂公告正文；ETF 没有上市公司公告，这一版不给 ETF 补消息面。"
      : "扫描口径：日线结构 + 当日行情 + 主力资金，同一套阈值对池子里所有标的生效（不按单只调参）；一次最多列 12 条。",
  };
  // 成功率太低不写缓存，避免把一次网络抖动固化 5 分钟
  if (scope === "pool" && payload.pool.evaluated >= Math.max(3, Math.ceil(cand.length * 0.4))) {
    oppCache.set(cacheKey, { at: Date.now(), payload });
  }
  return payload;
}

// ---------- M13 市场状态（趋势市闸门）+ 板块趋势/拐点 ----------
const MKT_TTL_MS = 10 * 60 * 1000; // 市场快照 10 分钟
const MKT_BAR_TTL_MS = 40 * 60 * 1000; // 指数/板块 K 线 40 分钟

// 并发受限的 map（上游 kline 接口对突发并发不友好）
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

async function cachedBars(supabase, cacheKey, code, days, ttl) {
  const cached = await getRunState(supabase, cacheKey);
  const age = cached?.at ? Date.now() - Date.parse(cached.at) : Infinity;
  if (Array.isArray(cached?.bars) && cached.bars.length >= 120 && age < ttl) return cached.bars;
  const bars = await fetchKlineHistory(code, days);
  if (!bars.length) throw new Error("kline_empty");
  await setRunState(supabase, cacheKey, { at: new Date().toISOString(), bars });
  return bars;
}

// 市场状态 + 板块趋势：21 个码（3 指数 + 18 板块 ETF）各 280 根日线，逐码缓存 40 分钟，
// 汇总快照缓存 10 分钟。行情失败只影响该码，不拖垮整块（M11「空结果别当历史缓存」同样适用：
// 有效码不足时不写缓存，避免把一次网络抖动固化 10 分钟）。
async function marketSnapshot(supabase) {
  const cached = await getRunState(supabase, "mkt:v1");
  const age = cached?.at ? Date.now() - Date.parse(cached.at) : Infinity;
  if (cached?.regime && Array.isArray(cached.sectors) && cached.sectors.length && age < MKT_TTL_MS) {
    return { ...cached, cached: true };
  }
  const fetchOne = async (m) => {
    try {
      return [m.key, await cachedBars(supabase, `mkt:k:${m.code}`, m.code, 280, MKT_BAR_TTL_MS)];
    } catch {
      return [m.key, null];
    }
  };
  const idxPairs = await mapLimit(INDEX_UNIVERSE, 3, fetchOne);
  const secPairs = await mapLimit(SECTOR_UNIVERSE, 3, fetchOne);
  const barsByKey = Object.fromEntries([...idxPairs, ...secPairs]);
  const idx = {};
  for (const m of INDEX_UNIVERSE) {
    const bars = barsByKey[m.key];
    if (bars) idx[m.key] = trendOf(bars);
  }
  const benchRet20 = idx.hs300?.ok ? idx.hs300.ret20 : null;
  const sectors = SECTOR_UNIVERSE.map((m) => {
    const bars = barsByKey[m.key];
    const t = bars ? sectorTrend(bars, benchRet20) : { ok: false, error: "kline_unavailable" };
    return { key: m.key, name: m.name, group: m.group, code: m.code, ...t };
  });
  const regime = marketRegime(idx, sectors);
  const payload = {
    at: new Date().toISOString(),
    as_of: regime.as_of,
    regime,
    indices: INDEX_UNIVERSE.map((m) => ({
      key: m.key, name: m.name, code: m.code, weight: m.weight, ...(idx[m.key] ?? { ok: false }),
    })),
    sectors,
    benchmark: { code: "sh000300", name: "沪深300", ret20: benchRet20 },
    universe: { indices: INDEX_UNIVERSE.length, sectors: SECTOR_UNIVERSE.length, gate_below: GATE_CONFIG.gateBelowScore, cooldown_days: GATE_CONFIG.cooldownDays },
  };
  const okIdx = Object.values(idx).filter((t) => t?.ok).length;
  const okSec = sectors.filter((s) => s.ok).length;
  if (okIdx >= 2 && okSec >= 10) await setRunState(supabase, "mkt:v1", payload);
  return { ...payload, cached: false };
}

// 只读缓存版（供 dashboard 用：不触发 21 次上游拉取，避免首屏被拖慢）
async function cachedMarketBrief(supabase) {
  try {
    const cached = await getRunState(supabase, "mkt:v1");
    if (!cached?.regime) return null;
    let breadth = null;
    try {
      const bw = await getRunState(supabase, "mkt:bw:v1");
      if (bw?.market) breadth = { market: bw.market, as_of: bw.as_of, at: bw.at, partial: !!bw.partial };
    } catch {
      /* 宽度缓存读失败不影响趋势判定 */
    }
    return { regime: cached.regime, as_of: cached.as_of, at: cached.at, breadth };
  } catch {
    return null;
  }
}

// ---------- M14 市场宽度（行业宽度）----------
// 31 个申万一级行业 × 全部成分股（约 5300 只，含北交所）：每个行业一次抓取（分页到不足 100 只），
// 快照缓存 15 分钟——宽度是「一天的截面」，比 K 线贵得多，短时刷新没必要重复抓。
// 失败只影响失败的那个行业（ok:false），有效行业不足 24 个时不写缓存（沿用 M11/M13 的
// 「空结果别当历史缓存」原则，避免把一次网络抖动固化 15 分钟）。
async function breadthSnapshot(supabase) {
  const cached = await getRunState(supabase, "mkt:bw:v1");
  const age = cached?.at ? Date.now() - Date.parse(cached.at) : Infinity;
  if (Array.isArray(cached?.industries) && cached.industries.length && cached.market && age < BREADTH_CONFIG.cacheTtlMs) {
    return { ...cached, cached: true };
  }
  const [today, pairs] = await Promise.all([
    fetchTradingDate(),
    mapLimit(INDUSTRY_UNIVERSE, 4, async (m) => {
      try {
        return [m.code, await fetchSw1Constituents(m.node, { maxPages: BREADTH_CONFIG.maxPagesPerNode })];
      } catch {
        return [m.code, null];
      }
    }),
  ]);
  const rowsByCode = Object.fromEntries(pairs);
  const industries = [];
  const allRows = [];
  for (const m of INDUSTRY_UNIVERSE) {
    const rows = rowsByCode[m.code];
    if (!rows || !rows.length) {
      industries.push({ code: m.code, name: m.name, node: m.node, ok: false, error: "fetch_failed", score: null, zone: "unknown", label: "--" });
      continue;
    }
    industries.push(industryBreadth(m, rows));
    allRows.push(...rows);
  }
  const market = marketBreadth(industries, allRows);
  const {
    industries: enriched, market: enrichedMarket, hist,
    crowding_basis: crowdingBasis, crowding_hist_days: crowdingHistDays,
  } = withHistory(industries, market, cached?.hist, today);
  const okCount = enriched.filter((x) => x.ok).length;
  const payload = {
    ok: true,
    at: new Date().toISOString(),
    as_of: today,
    source: "sina_sw1",
    partial: okCount < INDUSTRY_UNIVERSE.length,
    industries: enriched,
    market: enrichedMarket,
    sector_bw: sectorBreadthMap(enriched),
    universe: {
      industries: INDUSTRY_UNIVERSE.length,
      industries_ok: okCount,
      stocks: enrichedMarket.count,
      taxonomy: "申万一级 31 行业（北交所个股新浪无行情，不计入分母）",
      strong_above: BREADTH_CONFIG.strongAbove,
      weak_below: BREADTH_CONFIG.weakBelow,
      cache_ttl_min: Math.round(BREADTH_CONFIG.cacheTtlMs / 60000),
      sentiment_weights: SENTIMENT_CONFIG.weights,
      crowding_min_hist: CROWDING_CONFIG.minHist,
      crowding_basis: crowdingBasis ?? "none",
      crowding_hist_days: crowdingHistDays ?? 0,
    },
    hist,
  };
  if (okCount >= 24) await setRunState(supabase, "mkt:bw:v1", payload);
  return { ...payload, cached: false };
}

// ---------- main handler ----------
export async function handleApp({ request, supabase }) {
  const url = new URL(request.url);
  const action = url.searchParams.get("action");
  const method = request.method;
  try {
    return await route(action, method, request, supabase, url);
  } catch (err) {
    const code = String(err?.message ?? "").startsWith("db_") ? err.message : "internal";
    return json({ error: code === "internal" ? "internal_error" : code, ok: false },
      code === "internal" ? 500 : 503);
  }
}

async function readBody(request) {
  const len = Number(request.headers.get("content-length") ?? 0);
  if (!Number.isFinite(len) || len <= 0 || len > MAX_BODY) throw new Error("invalid_body");
  const type = request.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) throw new Error("invalid_content_type");
  return await request.json();
}

async function route(action, method, request, supabase, url) {
  // ---------- GET ----------
  if (method === "GET") {
    if (action === "users") {
      const data = await selectWhere(supabase, "users", "id,name,created_at", {}, ["created_at", true]);
      return json({ ok: true, users: data });
    }
    if (action === "lookup") {
      const q = url.searchParams.get("q") ?? "";
      if (!/^[0-9A-Za-z]{1,10}$/.test(q.trim())) return json({ ok: true, results: [] });
      return json({ ok: true, results: await lookupSymbol(q) });
    }
    if (action === "holdings") {
      // 基金持仓大头（最近季报披露的前十大，含港/美股）— 只读展示，不落库。
      // 公开基金数据、不含用户信息，故与 lookup 一样无需 user_id。
      const code = url.searchParams.get("code") ?? "";
      if (!isFundCode(code)) return json({ error: "invalid_code", ok: false }, 400);
      try {
        const { rows, disclosure_date } = await fetchFundHoldingsDetail(code.slice(1));
        return json({ ok: true, rows, disclosure_date });
      } catch {
        return json({ ok: false, error: "holdings_unavailable", rows: [], disclosure_date: null });
      }
    }
    if (action === "fundinfo") {
      // 基金档案 + 阶段涨幅 + 持仓大头（公开数据，无用户信息，故与 holdings 一样免 user_id）
      const code = url.searchParams.get("code") ?? "";
      if (!isFundCode(code)) return json({ error: "invalid_code", ok: false }, 400);
      const pure = code.slice(1);
      const [info, hold] = await Promise.allSettled([
        fetchFundProfile(pure), fetchFundHoldingsDetail(pure),
      ]);
      if (info.status !== "fulfilled") {
        return json({ ok: false, error: "fundinfo_unavailable", profile: null, periods: [], rows: [], disclosure_date: null });
      }
      const { profile, periods } = info.value;
      const holdings = hold.status === "fulfilled" ? hold.value : { rows: [], disclosure_date: null };
      return json({
        ok: true, profile, periods,
        rows: holdings.rows, disclosure_date: holdings.disclosure_date,
      });
    }
    if (action === "history") {
      // 收盘价/净值快照序列：纯行情历史、不含用户数据，故与 holdings 一样免 user_id
      const code = url.searchParams.get("code") ?? "";
      if (!code || code.length > 12) return json({ error: "invalid_code", ok: false }, 400);
      const days = Math.min(120, Number(url.searchParams.get("days") ?? 60) || 60);
      const data = await selectWhere(supabase, "snapshots", "snapshot_date,price", { code }, ["snapshot_date", false]);
      return json({ ok: true, points: data.slice(0, days).reverse()
        .map((s) => ({ date: s.snapshot_date, price: s.price })) });
    }
    if (action === "navdates") {
      // 基金「3 点前 / 3 点后」→ 确认净值日 / 预计收益可见日（M9，design 6.12）。
      // 休市表在后端（M6.3），前端不复制日历以免口径漂移；纯日历推算、不落库、不含用户数据，
      // 故与 holdings/fundinfo/history 同区免 user_id。
      const parts = cnParts();
      const date = (url.searchParams.get("date") ?? "").trim() || parts.today;
      // 只允许真实可解析、且落在合理窗口内的日期（否则 nextTradingDay 会一路跳过 Invalid Date）
      if (!DATE_RE.test(date) || Number.isNaN(Date.parse(`${date}T00:00:00Z`))
        || date < addDays(parts.today, -1095) || date > addDays(parts.today, 365)) {
        return json({ error: "invalid_date", ok: false }, 400);
      }
      let qdii = url.searchParams.get("qdii") === "true";
      // 带 code 时由后端判 QDII（前端不复制判定规则）；fundMeta 有 7 天缓存，热路径通常零上游调用
      const codeRaw = (url.searchParams.get("code") ?? "").trim();
      if (!qdii && isFundCode(codeRaw)) {
        try { qdii = !!(await fundMeta(supabase, codeRaw, null)).qdii; } catch { /* 档案取不到按国内口径 */ }
      }
      const afterClose = afterCloseFlag(url.searchParams.get("after_close")); // 缺省 = 按当下钟点自动判定
      const navDate = navDateFor(date, afterClose, parts.minutes, parts.today);
      return json({
        ok: true, trade_date: date,
        is_trading_day: isTradingDayOf(date),
        after_close: afterClose ?? (date === parts.today && parts.minutes >= 15 * 60),
        nav_date: navDate, deferred: navDate !== date,
        publish_date: publishDateFor(navDate, qdii), qdii,
      });
    }
    if (action === "etfflow") {
      // 全市场宽基 ETF 资金流（M11，design 6.14）：纯公开行情、不含用户数据，故与
      // holdings/fundinfo/navdates 同区免 user_id。结果按 20 分钟缓存（份额日更、净值日更）。
      const days = Math.min(20, Math.max(3, Number(url.searchParams.get("days") ?? 6) || 6));
      try {
        return json({ ok: true, ...(await broadEtfFlow(supabase, days)) });
      } catch {
        return json({ ok: false, error: "etfflow_unavailable" }, 503);
      }
    }
    if (action === "market") {
      // 市场状态 + 板块趋势（M13）+ 行业宽度（M14）：公开行情推导、不含用户数据，免 user_id。
      // 趋势快照缓存 10 分钟、宽度快照 15 分钟；两者互不依赖，并行取（首次约 3-4 秒）。
      const [snap, bw] = await Promise.all([
        marketSnapshot(supabase).catch((e) => {
          console.error("market_failed", e?.message ?? e);
          return null;
        }),
        breadthSnapshot(supabase).catch((e) => {
          console.error("breadth_failed", e?.message ?? e);
          return { ok: false, error: "breadth_unavailable" };
        }),
      ]);
      if (!snap) return json({ ok: false, error: "market_unavailable" }, 503);
      const sbw = bw?.sector_bw ?? null;
      const sectors = (snap.sectors ?? []).map((s) => ({ ...s, bw: sbw ? (sbw[s.key] ?? null) : null }));
      return json({ ok: true, ...snap, sectors, breadth: bw });
    }
    if (action === "watch") {
      // M15 实时看盘：分钟 K 线 + 跟着当前周期走的三档方向评分。公开行情、不含用户数据，免 user_id。
      const code = (url.searchParams.get("code") ?? "sh000001").trim();
      if (!isExchangeCode(code) && !isFundCode(code)) return json({ error: "invalid_code", ok: false }, 400);
      const scale = Number(url.searchParams.get("scale") ?? 5);
      if (!WATCH_SCALES.includes(scale)) return json({ error: "invalid_scale", ok: false }, 400);
      try {
        return json(await watchPayload(supabase, code, scale));
      } catch (e) {
        console.error("watch_failed", e?.message ?? e);
        return json({ ok: false, error: "watch_unavailable" }, 503);
      }
    }
    if (action === "watchsearch") {
      const q = (url.searchParams.get("q") ?? "").trim();
      if (!q) return json({ ok: true, results: watchPresetHits("") });
      try {
        return json({ ok: true, results: await searchWatch(q) });
      } catch (e) {
        console.error("watchsearch_failed", e?.message ?? e);
        return json({ ok: true, results: watchPresetHits(q) });
      }
    }
    if (action === "hot") {
      // 全局消息，不依赖用户，所以不需要 user_id
      try {
        return json(await hotPayload());
      } catch (e) {
        console.error("hot_failed", e?.message ?? e);
        return json({ ok: false, error: "hot_unavailable" }, 503);
      }
    }

    const uid = url.searchParams.get("user_id");
    if (!UUID_RE.test(uid ?? "")) return json({ error: "invalid_user_id", ok: false }, 400);
    if (action === "yjb_qr_state") {
      // 轮询扫码状态：pending / done / expired；done 时把 token 存进 settings 并回账户列表
      const qrId = String(url.searchParams.get("id") ?? "").trim();
      const st = await yjbQrState(qrId);
      if (st.state !== "done") {
        return json({ ok: st.ok !== false, state: st.state, message: st.message ?? null });
      }
      const acc = await yjbAccounts(st.token);
      if (!acc.ok) return json({ ok: false, state: "error", error: acc.error, message: acc.message });
      await writeYjb(supabase, uid, {
        token: st.token, at: new Date().toISOString(), accounts: acc.accounts,
      });
      return json({ ok: true, state: "done", accounts: acc.accounts });
    }

    if (action === "yjb_status") {
      const yjb = await readYjb(supabase, uid);
      return json({
        ok: true,
        linked: Boolean(yjb),
        at: yjb?.at ?? null,
        accounts: yjb?.accounts ?? [],
      });
    }

    if (action === "opportunities") {
      // M20 找机会：候选池筛出「现在值得看」的标的（不是买入信号）
      // channel=exchange（场内 ETF/股票，默认）｜otc（场外基金，只看净值）
      const scope = String(url.searchParams.get("scope") ?? "pool").trim();
      const channel = String(url.searchParams.get("channel") ?? "exchange").trim().toLowerCase();
      if (scope !== "pool" && scope !== "mine") return json({ ok: false, error: "invalid_scope" }, 400);
      if (channel !== "exchange" && channel !== "otc") return json({ ok: false, error: "invalid_channel" }, 400);
      try {
        if (channel === "otc") return json(await otcOpportunitiesPayload(supabase, { scope, uid }));
        return json(await opportunitiesPayload(supabase, { scope, uid }));
      } catch (e) {
        console.error("opportunities_failed", e?.message ?? e);
        return json({ ok: false, error: "opportunities_unavailable" }, 503);
      }
    }
    if (action === "dashboard") {
      const parts0 = cnParts();
      try {
        await billDcaPlans(supabase, uid, parts0.today);
        // 自动净值待补单：净值公布后回填（不阻断查看）
        await resolvePendingNavTrades(supabase, uid, parts0.today);
      } catch { /* billing must never break viewing */ }
      const [positions, advToday, dcaRows, settingsRows, todayTrades] = await Promise.all([
        selectWhere(supabase, "positions",
          "id,code,name,asset_type,quantity,cost_price,opened_date,overrides", { user_id: uid }),
        selectWhere(supabase, "advices",
          "id,code,name,asset_type,action,rule_id,severity,reason,detail,advice_date",
          { user_id: uid }, ["advice_date", false]),
        selectWhere(supabase, "dca_plans", PLAN_COLS, { user_id: uid }),
        selectWhere(supabase, "settings", "data", { user_id: uid }),
        // 今日盈亏分段计算用（当日买入按买入价、扣佣金）
        selectWhere(supabase, "trades", "position_id,side,price,quantity,fee",
          { user_id: uid, trade_date: parts0.today }).catch(() => []),
      ]);
      const codes = [...new Set(positions.map((p) => p.code))];
      const snaps = await selectWhere(supabase, "snapshots", "code,snapshot_date,price", { code: codes.length ? codes : "__none__" });
      const latest = {};
      for (const s of snaps) {
        if (!latest[s.code] || s.snapshot_date > latest[s.code].date) {
          latest[s.code] = { date: s.snapshot_date, price: Number(s.price) };
        }
      }
      // light realtime touch for exchange codes + gold during trading display
      const rtTargets = codes.filter((c) => isExchangeCode(c) || c === GOLD_CODE);
      let realtime = {};
      try { realtime = await fetchRealtimeByCodes(rtTargets); } catch { /* snapshot fallback */ }
      // 积存金渠道：展示价用所选银行实时价（快照/规则仍按 SGE 基准，不受影响）
      const gb = positions.find((p) => p.asset_type === "gold"
        && GOLD_BANKS[p.overrides?.gold_bank ?? ""]);
      if (gb) {
        try {
          const bq = await fetchBankGoldRealtime(gb.overrides.gold_bank);
          for (const p of positions) if (p.asset_type === "gold" && p.code === gb.code) realtime[p.code] = bq;
        } catch { /* keep SGE */ }
      }
      const view = buildPositionsView(positions, realtime,
        Object.fromEntries(Object.entries(latest).map(([k, v]) => [k, v.price])), parts0.today);
      const total = view.reduce((s, v) => s + (v.market_value || 0), 0);
      const tradesByPos = {};
      for (const t of todayTrades) (tradesByPos[t.position_id] ??= []).push(t);
      const dayPnl = view.reduce((s, v) => s + (dayPnlOf(v, tradesByPos[v.id] ?? []) ?? 0), 0);
      // intraday estimates for OTC funds, trading session only (design 9.3)
      let estimates = {};
      const fundCodes = codes.filter(isFundCode);
      if (fundCodes.length && isTradingDay(parts0)
        && parts0.minutes >= SESSION.start && parts0.minutes < SESSION.end) {
        const nameByCode = Object.fromEntries(positions.map((p) => [p.code, p.name]));
        try { estimates = await buildEstimates(supabase, fundCodes, latest, nameByCode); } catch { /* optional */ }
      }
      const latestAdviceDate = advToday[0]?.advice_date ?? null;
      const advices = advToday.filter((a) => a.advice_date === latestAdviceDate);
      const dashSettings = settingsRows[0]?.data ?? {};
      const feeCfgByPos = {};
      for (const p of positions) {
        if (p.asset_type === "fund") feeCfgByPos[p.id] = feeConfig(dashSettings, p.overrides ?? {});
      }
      // M36 今日提醒：持仓场内 + 自选，读今天的量价（量比 / 20 日新高新低）。失败不影响总览其它内容。
      let todayAlerts = null;
      try {
        todayAlerts = await todayAlertsPayload({
          uid, positions, watchlist: Array.isArray(dashSettings.watchlist) ? dashSettings.watchlist : [],
        });
      } catch (e) {
        console.error("today_alerts_failed", e?.message ?? e);
      }
      const marketBrief = await cachedMarketBrief(supabase);
      return json({
        ok: true, positions: view, total_value: Math.round(total * 100) / 100,
        day_pnl: Math.round(dayPnl * 100) / 100, advices, advice_date: latestAdviceDate,
        market: marketBrief, today_alerts: todayAlerts,
        snapshot_dates: latest, estimates,
        fee_defaults: dashSettings.fee ?? {}, fee_cfg_by_pos: feeCfgByPos,
        dca_plans: dcaRows.map((r) => ({ ...r, freq_label: dcaFreqLabel(r) })),
      });
    }
    if (action === "today") {
      // M6 今日收益（design 11）：只读展示，不落库、不重算建议、不扣定投
      const parts = cnParts();
      const tradingToday = isTradingDay(parts);
      let anchor = parts.today;
      if (!tradingToday) {
        let d = parts.today;
        do { d = addDays(d, -1); } while (!isTradingDayOf(d)); // 跳过周末与法定休市日
        anchor = d;
      }
      const exchSession = tradingToday && parts.minutes >= SESSION.start && parts.minutes < SESSION.end;
      const goldSession = tradingToday && parts.minutes >= 9 * 60 && parts.minutes < CUTOFF.gold;
      const positions = await selectWhere(supabase, "positions",
        "id,code,name,asset_type,quantity,cost_price,opened_date,overrides", { user_id: uid });
      const nameByCode = Object.fromEntries(positions.map((p) => [p.code, p.name]));
      // 今日盈亏分段计算用（当日买入按买入价、扣佣金）
      const todayTrades = await selectWhere(supabase, "trades", "position_id,side,price,quantity,fee",
        { user_id: uid, trade_date: parts.today }).catch(() => []);
      const tradesByPos = {};
      for (const t of todayTrades) (tradesByPos[t.position_id] ??= []).push(t);
      // 每只持仓的最近一条建议（详情抽屉展示用；advices 按日期倒序，首次出现即最新）
      const adviceRows = await selectWhere(supabase, "advices",
        "code,action,rule_id,severity,reason,advice_date", { user_id: uid }, ["advice_date", false])
        .catch(() => []);
      const adviceByCode = {};
      for (const a of adviceRows) {
        if (a.code && !adviceByCode[a.code]) adviceByCode[a.code] = a;
      }
      const codes = [...new Set(positions.map((p) => p.code))];
      let realtime = {};
      try { realtime = await fetchRealtimeByCodes(codes); } catch { /* rows fall back to snapshots/none */ }
      // 积存金渠道：选了银行价的持仓用银行实时价，接口失败自动回退上面的 SGE 基准
      const goldBankOf = (p) => (p.asset_type === "gold" && GOLD_BANKS[p.overrides?.gold_bank ?? ""]
        ? p.overrides.gold_bank : null);
      const banks = [...new Set(positions.map(goldBankOf).filter(Boolean))];
      await Promise.all(banks.map(async (b) => {
        try { realtime[`GOLD_${b}`] = await fetchBankGoldRealtime(b); } catch { /* fall back to SGE */ }
      }));
      // feed down (e.g. SGE weekends) -> fall back to the two last recorded snapshots
      const missing = codes.filter((c) => realtime[c]?.price == null);
      const snapFallback = {};
      if (missing.length) {
        const snaps = await selectWhere(supabase, "snapshots", "code,snapshot_date,price", { code: missing });
        const byCode = {};
        for (const s of snaps) (byCode[s.code] ??= []).push(s);
        for (const [c, arr] of Object.entries(byCode)) {
          arr.sort((a, b) => (a.snapshot_date < b.snapshot_date ? -1 : 1));
          const last = arr[arr.length - 1];
          const prev = arr.length > 1 ? arr[arr.length - 2] : null;
          snapFallback[c] = {
            price: Number(last.price), prevClose: prev ? Number(prev.price) : null,
            pct: prev && Number(prev.price) ? round2((Number(last.price) / Number(prev.price) - 1) * 100) : null,
            quoteTime: last.snapshot_date, fromSnapshot: true,
          };
        }
      }
      // OTC estimates: from session start until that day's NAV is published; skip already-confirmed funds
      let estimates = {};
      const navDateOf = (c) => realtime[c]?.quoteTime ?? snapFallback[c]?.quoteTime;
      const estTargets = codes.filter((c) => isFundCode(c) && navDateOf(c) !== anchor);
      if (estTargets.length && tradingToday && parts.minutes >= SESSION.start) {
        const base = {};
        for (const c of estTargets) {
          const r = realtime[c] ?? snapFallback[c];
          if (r?.price != null) base[c] = { date: r.quoteTime, price: Number(r.price) };
        }
        try { estimates = await buildEstimates(supabase, estTargets, base, nameByCode); } catch { /* optional */ }
      }
      // QDII 标记（pending/estimate 文案用）；fundMeta 有 7 天缓存，命中时零上游调用
      const qdiiByCode = {};
      await Promise.all(
        codes.filter((c) => isFundCode(c) && navDateOf(c) !== anchor).map(async (c) => {
          try { qdiiByCode[c] = !!(await fundMeta(supabase, c, nameByCode[c])).qdii; } catch { /* optional */ }
        }),
      );
      const byType = { fund: [], etf: [], gold: [], stock: [] };
      for (const p of positions) {
        const qty = Number(p.quantity);
        const bk = goldBankOf(p);
        const bankRt = bk ? realtime[`GOLD_${bk}`] : null;
        const r = bankRt ?? realtime[p.code] ?? snapFallback[p.code];
        // 场内代码（LOF 等）录成 fund 的情况：状态与分组按场内资产走，净值/估算分支不适用
        const onExch = isExchangeCode(p.code);
        const row = { code: p.code, name: p.name, status: "none", price: null, prev_close: null,
          day_pct: null, day_amount: null, market_value: null, ref_date: null, basis: null,
          cost_price: Number(p.cost_price) || null, quantity: qty || null,
          pnl_pct: null, pnl_amount: null, days_held: null, advice: adviceByCode[p.code] ?? null,
          bank: bk ? (bankRt ? bankRt.bankLabel : "SGE基准(渠道暂不可用)") : null,
          is_qdii: p.asset_type === "fund" && !onExch ? !!qdiiByCode[p.code] : undefined };
        if (p.opened_date) {
          row.days_held = Math.max(0, Math.round(
            (Date.parse(`${parts.today}T00:00:00Z`) - Date.parse(`${p.opened_date}T00:00:00Z`)) / 86400000));
        }
        if (r && r.price != null) {
          const nav = Number(r.price);
          const prev = r.prevClose != null ? Number(r.prevClose) : null;
          const pctv = r.pct != null ? round2(Number(r.pct))
            : prev && prev ? round2((nav / prev - 1) * 100) : null;
          if (p.asset_type === "fund" && !onExch) {
            const navDate = DATE_RE.test(String(r.quoteTime ?? "")) ? r.quoteTime : null;
            if (navDate === anchor) {
              row.status = "confirmed"; row.day_pct = pctv;
              row.day_amount = prev != null ? round2((nav - prev) * qty) : null;
              row.ref_date = navDate;
              row.market_value = round2(nav * qty);
            } else {
              const est = estimates[p.code];
              if (est && est.pct != null) {
                row.status = "estimate"; row.basis = est.basis ?? null; row.ref_date = anchor;
                row.day_pct = round2(est.pct);
                row.day_amount = round2(nav * est.pct / 100 * qty);
                row.market_value = round2(nav * (1 + est.pct / 100) * qty);
              } else {
                // last published day's move, shown greyed and excluded from totals
                row.status = "pending"; row.day_pct = pctv;
                row.day_amount = prev != null ? round2((nav - prev) * qty) : null;
                row.ref_date = navDate;
                row.market_value = round2(nav * qty);
                // M9：下一个待公布净值日 = ref_date 的下一交易日，当晚公布 → 次日起可见（QDII 再晚一天）
                row.visible_date = publishDateFor(nextTradingDay(row.ref_date ?? anchor),
                  !!qdiiByCode[p.code]);
              }
            }
          } else {
            const bankLive = !!bankRt && String(bankRt.quoteTime ?? "").slice(0, 10) === parts.today;
            row.status = (!r.fromSnapshot && (p.asset_type === "gold"
              ? (goldSession || bankLive) : exchSession)) ? "realtime" : "closed";
            row.ref_date = tradingToday ? parts.today : anchor;
            row.price = nav;
            row.prev_close = prev;
            row.day_pct = pctv;
            row.day_amount = dayPnlOf({ price: nav, prev_close: prev, quantity: qty }, tradesByPos[p.id] ?? []);
            row.market_value = round2(nav * qty);
          }
        }
        if (row.market_value != null && row.cost_price && qty) {
          const costTotal = row.cost_price * qty;
          row.pnl_amount = round2(row.market_value - costTotal);
          row.pnl_pct = costTotal ? round2((row.market_value / costTotal - 1) * 100) : null;
        }
        const groupKey = onExch && p.asset_type === "fund" ? "etf" : p.asset_type;
        (byType[groupKey] ?? byType.stock).push(row);
      }
      const TODAY_LABELS = { fund: "场外基金", etf: "场内ETF", gold: "积存金", stock: "股票" };
      const groups = [];
      for (const t of ["fund", "etf", "gold", "stock"]) {
        const rs = byType[t];
        if (!rs.length) continue;
        const bucket = (st) => round2(rs.filter((x) => x.status === st)
          .reduce((s, x) => s + (x.day_amount ?? 0), 0));
        const counted = rs.filter((x) => x.status !== "pending" && x.status !== "none");
        const amount = round2(counted.reduce((s, x) => s + (x.day_amount ?? 0), 0));
        const mv = counted.reduce((s, x) => s + (x.market_value ?? 0), 0);
        groups.push({
          type: t, label: TODAY_LABELS[t],
          subtotal: {
            amount, pct: mv ? round2(amount / mv * 100) : null,
            live_amt: bucket("realtime"),
            confirmed_amt: round2(bucket("closed") + bucket("confirmed")),
            estimate_amt: bucket("estimate"),
          },
          pending_count: rs.filter((x) => x.status === "pending").length,
          none_count: rs.filter((x) => x.status === "none").length,
          rows: rs,
        });
      }
      const totalAmount = round2(groups.reduce((s, g) => s + g.subtotal.amount, 0));
      const totalMv = round2(groups.reduce((s, g) =>
        s + g.rows.filter((x) => x.status !== "pending" && x.status !== "none")
          .reduce((a, x) => a + (x.market_value ?? 0), 0), 0));
      return json({
        ok: true, anchor_date: anchor, anchor_is_today: tradingToday,
        in_session: exchSession,
        total: { amount: totalAmount, pct: totalMv ? round2(totalAmount / totalMv * 100) : null },
        groups,
      });
    }
    if (action === "trades") {
      const data = await selectWhere(supabase, "trades",
        "id,position_id,side,price,quantity,trade_date,source,fee,net_amount", { user_id: uid }, ["trade_date", false]);
      const positions = await selectWhere(supabase, "positions", "id,name,code", { user_id: uid });
      const names = Object.fromEntries(positions.map((p) => [p.id, p.name]));
      const codes = Object.fromEntries(positions.map((p) => [p.id, p.code]));
      // M9：待补净值单把「哪天自动入账」带出来——navDate/publishDate 存在 run_state 队列里，不加表列
      const queue = data.some(isNavwait) ? await getNavwait(supabase, uid) : [];
      const qByTrade = Object.fromEntries(queue.map((x) => [x.tradeId, x]));
      return json({ ok: true, trades: data.map((t) => ({
        ...t, position_name: names[t.position_id] ?? t.position_id,
        position_code: codes[t.position_id] ?? null,
        ...(isNavwait(t) ? { nav_date: qByTrade[t.id]?.navDate ?? null,
          publish_date: qByTrade[t.id]?.publishDate ?? null,
          dca: qByTrade[t.id]?.origin === "dca" } : {}),
      })) });
    }
    if (action === "dcas") {
      const [plans, positions] = await Promise.all([
        selectWhere(supabase, "dca_plans", PLAN_COLS, { user_id: uid }),
        selectWhere(supabase, "positions", "id,name,code", { user_id: uid }),
      ]);
      const posById = Object.fromEntries(positions.map((p) => [p.id, p]));
      return json({
        ok: true,
        plans: plans.map((r) => ({
          ...r, freq_label: dcaFreqLabel(r),
          position_name: posById[r.position_id]?.name ?? null,
          code: posById[r.position_id]?.code ?? null,
        })),
      });
    }
    if (action === "settings") {
      const data = await selectWhere(supabase, "settings", "data", { user_id: uid });
      const { yjb, ...rest } = data[0]?.data ?? {};
      // token 不给前端（只给「有没有连上」这一个布尔 + 连的是哪个账户名）
      return json({
        ok: true,
        settings: rest,
        yjbLinked: Boolean(yjb?.token),
        yjbAccounts: Array.isArray(yjb?.accounts) ? yjb.accounts : [],
      });
    }
    return json({ error: "not_found", ok: false }, 404);
  }

  // ---------- POST ----------
  if (method !== "POST") return json({ error: "method_not_allowed", ok: false }, 405);
  const body = await readBody(request);

  if (action === "create_user") {
    const name = String(body.name ?? "").trim();
    if (!name || name.length > 20) return json({ error: "invalid_name", ok: false }, 400);
    const existing = await selectWhere(supabase, "users", "id,name", { name });
    if (existing.length) return json({ ok: true, user: existing[0], existed: true });
    const user = { id: crypto.randomUUID(), name, created_at: new Date().toISOString() };
    await insertRow(supabase, "users", user);
    return json({ ok: true, user });
  }

  const uid = body.user_id;
  if (!UUID_RE.test(uid ?? "")) return json({ error: "invalid_user_id", ok: false }, 400);
  const parts = cnParts();

  if (action === "refresh") {
    const positions = await selectWhere(supabase, "positions", "code", { user_id: uid });
    const codes = [...new Set(positions.map((p) => p.code))];
    let realtime = {};
    try { realtime = await fetchRealtimeByCodes(codes); } catch { /* fall back to snapshots */ }
    // record post-close daily snapshots once per code per day
    if (isTradingDay(parts)) {
      for (const [code, q] of Object.entries(realtime)) {
        if (q.price == null) continue;
        const cutoff = isFundCode(code) ? CUTOFF.fund : code === GOLD_CODE ? CUTOFF.gold : CUTOFF.exchange;
        if (parts.minutes < cutoff) continue;
        const snapDate = isFundCode(code) ? (q.quoteTime && DATE_RE.test(q.quoteTime) ? q.quoteTime : parts.today) : parts.today;
        const key = `snap:${code}:${snapDate}`;
        if (await getRunState(supabase, key)) continue;
        await insertRow(supabase, "snapshots", {
          id: crypto.randomUUID(), code, snapshot_date: snapDate, price: String(q.price),
          source: "close", created_at: new Date().toISOString(),
        });
        await setRunState(supabase, key, "done");
      }
    }
    const billed = await billDcaPlans(supabase, uid, parts.today);
    const navFilled = await resolvePendingNavTrades(supabase, uid, parts.today);
    const { totalValue } = await regenerateAdvices(supabase, uid, realtime, parts);
    return json({ ok: true, realtime, regenerated_at: parts.today, total_value: totalValue, dca_billed: billed, nav_filled: navFilled });
  }

  // ---------- 养基宝同步（只读 + 导入；不写回养基宝） ----------
  if (action === "yjb_qr") {
    const qr = await yjbQrCreate();
    if (!qr.ok) return json({ ok: false, error: qr.error, message: qr.message }, 502);
    return json({ ok: true, id: qr.id, url: qr.url, hint: "用养基宝 App 扫码，扫完页面会自动继续" });
  }

  if (action === "yjb_preview") {
    // 拉账户持仓 → 映射到本项目持仓模型 → 和已有持仓对比给「新增/更新/跳过」
    const yjb = await readYjb(supabase, uid);
    if (!yjb) return json({ ok: false, error: "yjb_not_linked", message: "还没连养基宝，先扫码登录" }, 400);
    let accountId = String(body.account_id ?? "").trim();
    let accList = Array.isArray(yjb.accounts) ? yjb.accounts : [];
    if (!accList.length) {
      const acc = await yjbAccounts(yjb.token);
      if (!acc.ok) return json({ ok: false, error: acc.error, message: acc.message }, 502);
      accList = acc.accounts;
      await writeYjb(supabase, uid, { ...yjb, accounts: accList });
    }
    if (!accountId) accountId = accList[0]?.id ?? "";
    if (!accountId) return json({ ok: false, error: "yjb_no_account", message: "养基宝里没有基金账户" }, 404);
    const hold = await yjbHoldings(yjb.token, accountId);
    if (!hold.ok) {
      if (hold.error === "yjb_unauthorized") {
        await writeYjb(supabase, uid, null);
        return json({ ok: false, error: "yjb_unauthorized", message: "养基宝登录过期了，重新扫码" }, 401);
      }
      return json({ ok: false, error: hold.error, message: hold.message }, 502);
    }
    const candidates = mapYjbHoldings(hold.rows);
    const positions = await selectWhere(supabase, "positions", "code, name, quantity, cost_price, asset_type", { user_id: uid });
    const byCode = new Map(positions.map((p) => [p.code, p]));
    const rows = candidates.map((c) => {
      const ex = byCode.get(c.code) ?? null;
      return {
        ...c,
        status: diffYjbHolding(c, ex),
        existing: ex ? { quantity: ex.quantity, cost_price: ex.cost_price } : null,
      };
    });
    return json({
      ok: true,
      account: { id: accountId, name: accList.find((a) => a.id === accountId)?.name ?? "" },
      accounts: accList,
      rows,
      counts: {
        add: rows.filter((r) => r.status === "add").length,
        update: rows.filter((r) => r.status === "update").length,
        skip: rows.filter((r) => r.status === "skip").length,
      },
      // 映射不出代码/份额的行也报出来，便于排查养基宝改了字段名
      unmapped: Math.max(0, (hold.rows?.length ?? 0) - candidates.length),
      rawSample: candidates.length ? null : (hold.rows ?? []).slice(0, 2),
    });
  }

  if (action === "yjb_apply") {
    // 只写入用户勾选的条目；每一笔都走和 add_position 一样的口径（申购费进成本、记一条 buy 流水）
    const yjb = await readYjb(supabase, uid);
    if (!yjb) return json({ ok: false, error: "yjb_not_linked", message: "还没连养基宝" }, 400);
    const items = Array.isArray(body.items) ? body.items.slice(0, 50) : [];
    if (!items.length) return json({ ok: false, error: "empty_items", message: "没有要导入的条目" }, 400);
    const feeRows = await selectWhere(supabase, "settings", "data", { user_id: uid });
    const subRate = (feeRows[0]?.data?.fee?.subscribePct ?? 0.15) / 100;
    const existing = await selectWhere(supabase, "positions", "id, code, quantity, cost_price", { user_id: uid });
    const byCode = new Map(existing.map((p) => [p.code, p]));
    const today = new Date().toISOString().slice(0, 10);
    const added = [];
    const updated = [];
    const skipped = [];
    for (const it of items) {
      const code6 = String(it?.code6 ?? it?.code ?? "").replace(/[^0-9]/g, "").slice(0, 6);
      if (!/^\d{6}$/.test(code6)) { skipped.push({ code: String(it?.code ?? ""), reason: "invalid_code" }); continue; }
      const code = `f${code6}`;
      const share = Number(it?.share);
      const cost = Number(it?.cost);
      if (!Number.isFinite(share) || share <= 0 || !Number.isFinite(cost) || cost <= 0) {
        skipped.push({ code, reason: "invalid_amount" });
        continue;
      }
      const name = String(it?.name ?? "").trim().slice(0, 40) || `场外基金 ${code6}`;
      const opened = DATE_RE.test(String(it?.openedDate ?? "")) ? String(it.openedDate) : today;
      const quantity = String(Number(share.toFixed(4)));
      const costWithFee = String(Number((cost * (1 + subRate)).toFixed(8)));
      const ex = byCode.get(code);
      if (ex) {
        if (it.status === "skip") { skipped.push({ code, reason: "unchanged" }); continue; }
        const r = await supabase.from("positions")
          .update({ quantity, cost_price: costWithFee, name, updated_at: new Date().toISOString() })
          .eq("id", ex.id).eq("user_id", uid);
        if (r.error) { skipped.push({ code, reason: "db_update_failed" }); continue; }
        updated.push({ code, name, quantity, cost_price: costWithFee });
        continue;
      }
      const position = {
        id: crypto.randomUUID(), user_id: uid, code, name, asset_type: "fund",
        quantity, cost_price: costWithFee, opened_date: opened, overrides: null,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      };
      await insertRow(supabase, "positions", position);
      const net = round2(share * cost);
      await insertRow(supabase, "trades", {
        id: crypto.randomUUID(), user_id: uid, position_id: position.id, side: "buy",
        price: String(Number(cost.toFixed(6))), quantity, trade_date: opened, source: "yjb",
        fee: String(round2(net * subRate)), net_amount: String(net),
        created_at: new Date().toISOString(),
      });
      added.push({ code, name, quantity, cost_price: costWithFee });
    }
    return json({ ok: true, added, updated, skipped, total: added.length + updated.length });
  }

  if (action === "yjb_unlink") {
    await writeYjb(supabase, uid, null);
    return json({ ok: true });
  }

  if (action === "add_position") {
    const assetType = String(body.asset_type ?? "");
    if (!ASSET_TYPES.has(assetType)) return json({ error: "invalid_asset_type", ok: false }, 400);
    const code = normalizeCode(body.code, assetType);
    if (!code) return json({ error: "invalid_code", ok: false }, 400);
    const quantity = amountStr(body.quantity);
    const cost = amountStr(body.cost_price);
    const openedDate = String(body.opened_date ?? "");
    if (!quantity || !cost) return json({ error: "invalid_amount", ok: false }, 400);
    if (!DATE_RE.test(openedDate)) return json({ error: "invalid_date", ok: false }, 400);
    let name = String(body.name ?? "").trim().slice(0, 40);
    if (!name) {
      try {
        const rt = await fetchRealtimeByCodes([code]);
        name = rt[code]?.name ?? (isFundCode(code) ? await fetchFundName(code.slice(1)) : null);
      } catch { /* fall through */ }
    }
    // 积存金的名称是固定的，不依赖行情源上游：两个行情源同时挂掉也能正常录入
    if (!name && assetType === "gold") name = GOLD_NAME;
    if (!name) return json({ error: "name_unresolved", ok: false }, 400);
    const dup = await selectWhere(supabase, "positions", "id", { user_id: uid, code });
    if (dup.length) return json({ error: "duplicate_code", ok: false }, 409);
    // first fund purchase lot also pays subscription fee; cost basis becomes fee-inclusive (design 10.2)
    // 场内资产可选录入佣金（body.fee）：同样计入成本，口径与券商一致
    let costStored = cost, feeInit = null, netInit = null;
    if (assetType === "fund") {
      const settingsRows = await selectWhere(supabase, "settings", "data", { user_id: uid });
      const r = (settingsRows[0]?.data?.fee?.subscribePct ?? 0.15) / 100;
      netInit = round2(Number(quantity) * Number(cost));
      feeInit = round2(netInit * r);
      costStored = String(round(Number(cost) * (1 + r), 8));
    } else {
      const feeIn = parseFee(body.fee);
      if (Number.isNaN(feeIn)) return json({ error: "invalid_fee", ok: false }, 400);
      if (feeIn != null && feeIn > 0) {
        feeInit = feeIn;
        netInit = round2(Number(quantity) * Number(cost));
        costStored = String(round((netInit + feeIn) / Number(quantity), 8));
      }
    }
    const position = {
      id: crypto.randomUUID(), user_id: uid, code, name, asset_type: assetType,
      quantity, cost_price: costStored, opened_date: openedDate, overrides: null,
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    };
    await insertRow(supabase, "positions", position);
    await insertRow(supabase, "trades", {
      id: crypto.randomUUID(), user_id: uid, position_id: position.id, side: "buy",
      price: cost, quantity, trade_date: openedDate, source: "manual",
      fee: feeInit == null ? null : String(feeInit),
      net_amount: netInit == null ? null : String(netInit),
      created_at: new Date().toISOString(),
    });
    return json({ ok: true, position });
  }

  if (action === "update_position") {
    const pid = body.id;
    if (!UUID_RE.test(pid ?? "")) return json({ error: "invalid_id", ok: false }, 400);
    const patch = {};
    if (body.asset_type != null) {
      // allow only stock↔etf corrections (codes stay exchange-format; fund/gold feeds differ)
      const at = String(body.asset_type);
      if (!ASSET_TYPES.has(at)) return json({ error: "invalid_asset_type", ok: false }, 400);
      const cur = await selectWhere(supabase, "positions", "asset_type", { id: pid, user_id: uid });
      if (!cur.length) return json({ error: "not_found", ok: false }, 404);
      if (at !== cur[0].asset_type) {
        if (!["stock", "etf"].includes(cur[0].asset_type) || !["stock", "etf"].includes(at)) {
          return json({ error: "asset_type_locked", ok: false }, 400);
        }
        patch.asset_type = at;
      }
    }
    if (body.name != null) {
      const n = String(body.name).trim().slice(0, 40);
      if (!n) return json({ error: "invalid_name", ok: false }, 400);
      patch.name = n;
    }
    if (body.opened_date != null) {
      if (!DATE_RE.test(body.opened_date)) return json({ error: "invalid_date", ok: false }, 400);
      patch.opened_date = body.opened_date;
    }
    if (body.overrides !== undefined) {
      patch.overrides = body.overrides === null ? null : sanitizeOverrides(body.overrides);
    }
    if (body.gold_bank !== undefined) {
      // 积存金报价渠道：白名单银行 key；"" 回到 SGE 基准。存进 overrides JSON，无 DDL。
      const cur = await selectWhere(supabase, "positions", "asset_type,overrides",
        { id: pid, user_id: uid });
      if (!cur.length) return json({ error: "not_found", ok: false }, 404);
      if (cur[0].asset_type !== "gold") return json({ error: "not_gold_position", ok: false }, 400);
      const bk = String(body.gold_bank ?? "").trim();
      const o = sanitizeOverrides(patch.overrides ?? cur[0].overrides ?? {});
      if (bk === "") delete o.gold_bank;
      else if (GOLD_BANKS[bk]) o.gold_bank = bk;
      else return json({ error: "invalid_gold_bank", ok: false }, 400);
      patch.overrides = Object.keys(o).length ? o : null;
    }
    patch.updated_at = new Date().toISOString();
    if (Object.keys(patch).length <= 1) return json({ error: "empty_patch", ok: false }, 400);
    const r = await supabase.from("positions").update(patch)
      .eq("id", pid).eq("user_id", uid).select("id").maybeSingle();
    if (r.error) throw new Error("db_positions_update");
    if (!r.data) return json({ error: "not_found", ok: false }, 404);
    return json({ ok: true, id: pid });
  }

  if (action === "delete_position") {
    const pid = body.id;
    if (!UUID_RE.test(pid ?? "")) return json({ error: "invalid_id", ok: false }, 400);
    const r = await supabase.from("positions").delete().eq("id", pid).eq("user_id", uid).select("id").maybeSingle();
    if (r.error) throw new Error("db_positions_delete");
    if (!r.data) return json({ error: "not_found", ok: false }, 404);
    await deleteWhere(supabase, "trades", { user_id: uid, position_id: pid });
    // 级联清理定投计划（残留计划会被扣费循环跳过，但会一直出现在计划列表里）
    await deleteWhere(supabase, "dca_plans", { user_id: uid, position_id: pid });
    return json({ ok: true });
  }

  if (action === "add_trade") {
    const pid = body.position_id;
    const side = String(body.side ?? "");
    if (!UUID_RE.test(pid ?? "") || !["buy", "sell"].includes(side)) {
      return json({ error: "invalid_trade", ok: false }, 400);
    }
    const price = amountStr(body.price);
    const tradeDate = String(body.trade_date ?? "");
    if (!DATE_RE.test(tradeDate) || Number.isNaN(Date.parse(`${tradeDate}T00:00:00Z`))) {
      return json({ error: "invalid_trade", ok: false }, 400);
    }
    if (side === "sell" && tradeDate > parts.today) return json({ error: "invalid_date", ok: false }, 400);
    const pos = await selectWhere(supabase, "positions",
      "id,asset_type,name,code,quantity,cost_price,overrides", { id: pid, user_id: uid });
    if (!pos.length) return json({ error: "not_found", ok: false }, 404);
    // 金额式基金买入（design 10.4）：申购时只知道投入金额，份额由确认净值折算。
    // 录入约定：份额栏填「1000元」/「¥1000」（前端原样透传），或 API 直传 amount 且份额留空。
    const rawQty = String(body.quantity ?? "").trim();
    const amtMatch = side === "buy"
      ? (/^(?:￥|¥)?\s*([\d,]+(?:\.\d+)?)\s*元$/.exec(rawQty) || /^(?:￥|¥)\s*([\d,]+(?:\.\d+)?)$/.exec(rawQty))
      : null;
    const buyAmount = amtMatch ? Number(amtMatch[1].replace(/,/g, ""))
      : side === "buy" && rawQty === "" && body.amount != null ? Number(body.amount) : null;
    const amountMode = pos[0].asset_type === "fund"
      && Number.isFinite(buyAmount) && buyAmount > 0 && buyAmount < 1e9;
    const quantity = amountMode ? "0" : amountStr(body.quantity);
    if (!quantity) {
      return json({ error: "invalid_trade", ok: false }, 400);
    }
    // 基金交易价格填 0 = 自动取净值（design 10.4；前端留空会代填当前净值，必须显式填 0）；场内仍必须填价
    const autoNav = pos[0].asset_type === "fund" && !price;
    if (!price && !autoNav && !amountMode) return json({ error: "invalid_trade", ok: false }, 400);
    // M9：分档录入——前端「3 点前 / 3 点后」显式传 after_close=true/false；缺省（旧客户端）仍按录入钟点判定
    const afterCloseIn = afterCloseFlag(body.after_close);
    const fundNavDate = navDateFor(tradeDate, afterCloseIn, parts.minutes, parts.today); // 纯日历推算，零成本
    // 待确认单才用：净值一般确认日当晚 20:30 后公布 → 次日可见收益；QDII 再晚一天
    async function fundPublishDate() {
      let isQdii = false;
      try { isQdii = !!(await fundMeta(supabase, pos[0].code, pos[0].name)).qdii; } catch { /* 档案取不到按国内口径 */ }
      return { qdii: isQdii, publish_date: publishDateFor(fundNavDate, isQdii) };
    }
    const qty = Number(pos[0].quantity), cost = Number(pos[0].cost_price);
    const qtyN = Number(quantity), priceN = Number(price);
    if (side === "sell" && quantity > qty + 1e-9) {
      return json({ error: "sell_exceeds_position", ok: false }, 400);
    }
    let fee = null, net = null, newQty, newCost;
    const feeIn = parseFee(body.fee); // 场内佣金（可选）；基金费率仍自动计算，忽略手工输入
    if (Number.isNaN(feeIn)) return json({ error: "invalid_fee", ok: false }, 400);
    if (pos[0].asset_type === "fund") {
      // OTC fund subscription/redemption fees (design 10.2); FIFO lots from trade history
      // （待补净值单不进 FIFO，防止 0 价污染持有天数）
      const [settingsRows, tradeRowsAll] = await Promise.all([
        selectWhere(supabase, "settings", "data", { user_id: uid }),
        selectWhere(supabase, "trades", "side,quantity,trade_date,source", { user_id: uid, position_id: pid },
          ["trade_date", true]),
      ]);
      const tradeRows = tradeRowsAll.filter((t) => !isNavwait(t));
      const cfg = feeConfig(settingsRows[0]?.data ?? {}, pos[0].overrides ?? {});
      const lots = buildBuyLots(tradeRows);
      if (amountMode) {
        // 金额式买入：份额 = (金额/(1+申购费率))/确认净值，与定投计费同口径（billDcaPlans）
        const navDate = fundNavDate; // M9：3 点前/3 后由 afterCloseIn 决定（旧客户端未传仍按钟点）
        const nav = await fetchNavOnDate(pos[0].code.slice(1), navDate);
        const gross = round2(buyAmount);
        if (nav != null) {
          // 净值已公布（事后按确认日补录）：立即折算份额入账
          const netAmt = gross / (1 + cfg.subscribePct / 100);
          const addQty = Math.round((netAmt / nav) * 100) / 100;
          fee = round2(gross - netAmt);
          net = round2(addQty * nav);
          newQty = qty + addQty;
          newCost = addQty > 0 ? (qty * cost + gross) / newQty : cost;
          await insertRow(supabase, "trades", {
            id: crypto.randomUUID(), user_id: uid, position_id: pid, side: "buy", price: String(nav),
            quantity: String(addQty), trade_date: navDate, source: "manual",
            fee: String(fee), net_amount: String(net), created_at: new Date().toISOString(),
          });
          const r = await supabase.from("positions")
            .update({ quantity: String(round(newQty)), cost_price: String(round(newCost, 8)), updated_at: new Date().toISOString() })
            .eq("id", pid).eq("user_id", uid);
          if (r.error) throw new Error("db_positions_update");
          return json({
            ok: true, quantity: String(round(newQty)), cost_price: String(round(newCost, 8)),
            fee: String(fee), net_amount: String(net), shares_added: String(addQty),
            nav_date: navDate, pending: false,
          });
        }
        // 净值未公布：先记待补单（份额未知记 0，净额=已知投入金额），公布后自动折算份额
        const pubA = await fundPublishDate();
        const tradeId = crypto.randomUUID();
        await insertRow(supabase, "trades", {
          id: tradeId, user_id: uid, position_id: pid, side: "buy", price: "0",
          quantity: "0", trade_date: tradeDate, source: "navwait",
          fee: null, net_amount: String(gross), created_at: new Date().toISOString(),
        });
        const list = await getNavwait(supabase, uid);
        list.push({ tradeId, positionId: pid, side: "buy", kind: "amount", amount: gross, navDate,
          publishDate: pubA.publish_date, pureCode: pos[0].code.slice(1) });
        await setNavwait(supabase, uid, list);
        return json({
          ok: true, pending: true, nav_date: navDate,
          publish_date: pubA.publish_date, qdii: pubA.qdii,
          quantity: String(round(qty)), cost_price: String(round(cost, 8)),
        });
      }
      if (autoNav) {
        // 确认净值日：3 点前=当日；3 点后顺延下一交易日（design 10.4）
        const navDate = fundNavDate; // M9：3 点前/3 后由 afterCloseIn 决定（旧客户端未传仍按钟点）
        const nav = await fetchNavOnDate(pos[0].code.slice(1), navDate);
        if (nav != null) {
          // 净值已公布：按确认日立即入账
          if (side === "buy") {
            net = round2(qtyN * nav);
            fee = round2(net * cfg.subscribePct / 100);
            newCost = (qty * cost + net + fee) / (qty + qtyN);
            newQty = qty + qtyN;
          } else {
            const est = sellFeeEstimate(lots, qtyN, nav, cfg, navDate);
            fee = est.fee; net = est.net;
            newQty = Math.max(0, qty - qtyN); newCost = cost;
          }
          await insertRow(supabase, "trades", {
            id: crypto.randomUUID(), user_id: uid, position_id: pid, side, price: String(nav),
            quantity: String(quantity), trade_date: navDate, source: "manual",
            fee: String(fee), net_amount: String(net), created_at: new Date().toISOString(),
          });
          const r = await supabase.from("positions")
            .update({ quantity: String(round(newQty)), cost_price: String(round(newCost, 8)), updated_at: new Date().toISOString() })
            .eq("id", pid).eq("user_id", uid);
          if (r.error) throw new Error("db_positions_update");
          return json({
            ok: true, quantity: String(round(newQty)), cost_price: String(round(newCost, 8)),
            fee: String(fee), net_amount: String(net), nav_date: navDate, pending: false,
          });
        }
        // 净值未公布（约 20:30 前或节假日）：先记待补单，持仓不动，公布后自动补齐
        const pubB = await fundPublishDate();
        const tradeId = crypto.randomUUID();
        await insertRow(supabase, "trades", {
          id: tradeId, user_id: uid, position_id: pid, side, price: "0",
          quantity: String(quantity), trade_date: tradeDate, source: "navwait",
          fee: null, net_amount: null, created_at: new Date().toISOString(),
        });
        const list = await getNavwait(supabase, uid);
        list.push({ tradeId, positionId: pid, side, quantity, navDate,
          publishDate: pubB.publish_date, pureCode: pos[0].code.slice(1) });
        await setNavwait(supabase, uid, list);
        return json({
          ok: true, pending: true, nav_date: navDate,
          publish_date: pubB.publish_date, qdii: pubB.qdii,
          quantity: String(round(qty)), cost_price: String(round(cost, 8)),
        });
      }
      if (side === "buy") {
        net = round2(qtyN * priceN);
        fee = round2(net * cfg.subscribePct / 100);
        newCost = (qty * cost + net + fee) / (qty + qtyN);
        newQty = qty + qtyN;
      } else {
        const est = sellFeeEstimate(lots, qtyN, priceN, cfg, tradeDate);
        fee = est.fee; net = est.net; // net = 到账金额
        newQty = Math.max(0, qty - qtyN);
        newCost = cost;
      }
    } else if (side === "buy") {
      // 佣金计入成本（与券商摊薄成本口径一致）
      fee = feeIn;
      net = round2(qtyN * priceN);
      newCost = (qty * cost + qtyN * priceN + (fee ?? 0)) / (qty + qtyN);
      newQty = qty + qtyN;
    } else {
      // 卖出佣金不进成本（成本不变），到账 = 成交额 − 佣金
      fee = feeIn;
      net = round2(qtyN * priceN - (fee ?? 0));
      newQty = Math.max(0, qty - qtyN);
      newCost = cost;
    }
    await insertRow(supabase, "trades", {
      id: crypto.randomUUID(), user_id: uid, position_id: pid, side, price: String(price),
      quantity: String(quantity), trade_date: tradeDate, source: "manual",
      fee: fee == null ? null : String(fee), net_amount: net == null ? null : String(net),
      created_at: new Date().toISOString(),
    });
    const r = await supabase.from("positions")
      .update({ quantity: String(round(newQty)), cost_price: String(round(newCost, 8)), updated_at: new Date().toISOString() })
      .eq("id", pid).eq("user_id", uid);
    if (r.error) throw new Error("db_positions_update");
    return json({
      ok: true, quantity: String(round(newQty)), cost_price: String(round(newCost, 8)),
      fee: fee == null ? null : String(fee), net_amount: net == null ? null : String(net),
    });
  }

  if (action === "add_dca") {
    const pid = body.position_id;
    if (!UUID_RE.test(pid ?? "")) return json({ error: "invalid_id", ok: false }, 400);
    const pos = await selectWhere(supabase, "positions", "id,asset_type", { id: pid, user_id: uid });
    if (!pos.length) return json({ error: "not_found", ok: false }, 404);
    if (pos[0].asset_type !== "fund") return json({ error: "fund_only", ok: false }, 400);
    const dup = await selectWhere(supabase, "dca_plans", "id", { position_id: pid });
    if (dup.length) return json({ error: "duplicate_plan", ok: false }, 409);
    const amount = amountStr(body.amount);
    if (!amount) return json({ error: "invalid_amount", ok: false }, 400);
    const sched = planSchedule(body);
    if (sched.error) return json({ error: sched.error, ok: false }, 400);
    const startDate = String(body.start_date ?? "");
    if (!DATE_RE.test(startDate) || startDate > parts.today) return json({ error: "invalid_start_date", ok: false }, 400);
    const iso = new Date().toISOString();
    const row = {
      id: crypto.randomUUID(), user_id: uid, position_id: pid, amount,
      freq: sched.freq, wday: sched.wday, mday: sched.mday,
      status: "active", start_date: startDate, last_billed_date: null,
      created_at: iso, updated_at: iso,
    };
    await insertRow(supabase, "dca_plans", row);
    let billed = 0;
    try { billed = await billDcaPlans(supabase, uid, parts.today); } catch { /* next refresh catches up */ }
    return json({ ok: true, plan: { ...row, freq_label: dcaFreqLabel(row) }, billed });
  }

  if (action === "update_dca") {
    const planId = body.id;
    if (!UUID_RE.test(planId ?? "")) return json({ error: "invalid_id", ok: false }, 400);
    const existing = await selectWhere(supabase, "dca_plans", PLAN_COLS, { id: planId, user_id: uid });
    if (!existing.length) return json({ error: "not_found", ok: false }, 404);
    const base = existing[0];
    const patch = { updated_at: new Date().toISOString() };
    if (body.amount != null) {
      const a = amountStr(body.amount);
      if (!a) return json({ error: "invalid_amount", ok: false }, 400);
      patch.amount = a;
    }
    if (body.freq != null || body.wday != null || body.mday != null) {
      const sched = planSchedule(body, base);
      if (sched.error) return json({ error: sched.error, ok: false }, 400);
      Object.assign(patch, { freq: sched.freq, wday: sched.wday, mday: sched.mday });
    }
    if (body.status != null) {
      if (!["active", "paused"].includes(body.status)) return json({ error: "invalid_status", ok: false }, 400);
      patch.status = body.status;
    }
    if (body.start_date != null) {
      if (!DATE_RE.test(body.start_date) || body.start_date > addDays(parts.today, 30)) {
        return json({ error: "invalid_start_date", ok: false }, 400);
      }
      patch.start_date = body.start_date;
    }
    const r = await supabase.from("dca_plans").update(patch)
      .eq("id", planId).eq("user_id", uid).select("id").maybeSingle();
    if (r.error) throw new Error("db_dca_plans_update");
    if (!r.data) return json({ error: "not_found", ok: false }, 404);
    let billed = 0;
    if ((patch.status ?? base.status) === "active") {
      try { billed = await billDcaPlans(supabase, uid, parts.today); } catch { /* next refresh catches up */ }
    }
    return json({ ok: true, billed });
  }

  if (action === "delete_dca") {
    const planId = body.id;
    if (!UUID_RE.test(planId ?? "")) return json({ error: "invalid_id", ok: false }, 400);
    const r = await supabase.from("dca_plans").delete()
      .eq("id", planId).eq("user_id", uid).select("id").maybeSingle();
    if (r.error) throw new Error("db_dca_plans_delete");
    if (!r.data) return json({ error: "not_found", ok: false }, 404);
    return json({ ok: true }); // generated trades stay; delete individual trades to correct history
  }

  if (action === "delete_trade") {
    const tid = body.id;
    if (!UUID_RE.test(tid ?? "")) return json({ error: "invalid_id", ok: false }, 400);
    const t = await supabase.from("trades").delete()
      .eq("id", tid).eq("user_id", uid).select("position_id,source").maybeSingle();
    if (t.error) throw new Error("db_trades_delete");
    if (!t.data) return json({ error: "not_found", ok: false }, 404);
    if (t.data.source === "navwait") {
      // 待补净值单：同步出队（普通单走下面的重放重算）
      const list = await getNavwait(supabase, uid);
      const me = list.find((x) => x.tradeId === tid);
      const rest = list.filter((x) => x.tradeId !== tid);
      // M10：删掉定投待确认行 = 视为手工更正该扣款日，写 dca: 幂等键后不再自动重记
      if (me?.origin === "dca" && me.planId && me.occ) {
        await setRunState(supabase, `dca:${me.planId}:${me.occ}`, me.navDate ?? "deleted");
      }
      await setNavwait(supabase, uid, rest);
    }
    const rebuilt = await rebuildPositionFromTrades(supabase, uid, t.data.position_id);
    return json({ ok: true, ...rebuilt });
  }

  if (action === "set_settings") {
    const data = sanitizeSettings(body.data);
    // 养基宝 token 由服务端管理：这里原样接回，避免前端全量覆盖时把它冲掉
    const prevYjb = await readYjb(supabase, uid).catch(() => null);
    if (prevYjb) data.yjb = prevYjb;
    const existing = await selectWhere(supabase, "settings", "id", { user_id: uid });
    if (existing.length) {
      const r = await supabase.from("settings").update({ data, updated_at: new Date().toISOString() }).eq("id", existing[0].id);
      if (r.error) throw new Error("db_settings_update");
    } else {
      await insertRow(supabase, "settings", {
        id: crypto.randomUUID(), user_id: uid, data, updated_at: new Date().toISOString(),
      });
    }
    return json({ ok: true });
  }

  return json({ error: "not_found", ok: false }, 404);
}

const round = (n, d = 4) => Number(n.toFixed(d));

// frequency fields must stay consistent (weekly -> wday, monthly -> mday 1..28)
function planSchedule(body, base = {}) {
  const freq = body.freq != null ? String(body.freq) : base.freq;
  if (!FREQS.has(freq)) return { error: "invalid_freq" };
  let wday = base.wday ?? null;
  let mday = base.mday ?? null;
  if (body.wday != null) wday = String(body.wday);
  if (body.mday != null) mday = String(body.mday);
  if (freq === "weekly") {
    if (!/^[0-6]$/.test(String(wday ?? ""))) return { error: "invalid_wday" };
    mday = null;
  } else if (freq === "monthly") {
    const m = Number(mday);
    if (!Number.isInteger(m) || m < 1 || m > 28) return { error: "invalid_mday" };
    wday = null;
    mday = String(m);
  } else {
    wday = null;
    mday = null;
  }
  return { freq, wday, mday };
}

// only whitelisted numeric rule keys survive ("FEE" carries the fund fee override, see sanitizeFeeCfg)
function sanitizeRuleMap(obj, max = 10) {
  if (typeof obj !== "object" || obj === null) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj).slice(0, max)) {
    if (k === "FEE") continue;
    if (!/^(G|S|F|E|GD)\d$|^G\d+$/.test(k) || typeof v !== "object" || v === null) continue;
    const inner = {};
    for (const [ik, iv] of Object.entries(v).slice(0, 8)) {
      if (ik === "ladder" && Array.isArray(iv) && iv.length <= 6 && iv.every((x) => Number.isFinite(x))) inner[ik] = iv;
      else if (typeof iv === "number" && Number.isFinite(iv)) inner[ik] = iv;
    }
    out[k] = inner;
  }
  return out;
}
// { subscribePct: 0-2, tiers: [{maxDays int|null, pct 0-5}] max 6 }
function sanitizeFeeCfg(f) {
  if (typeof f !== "object" || f === null) return undefined;
  const out = {};
  if (Number.isFinite(f.subscribePct) && f.subscribePct >= 0 && f.subscribePct <= 2) out.subscribePct = f.subscribePct;
  if (Array.isArray(f.tiers) && f.tiers.length && f.tiers.length <= 6) {
    const tiers = f.tiers.map((tr) => {
      if (typeof tr !== "object" || tr === null || !Number.isFinite(tr.pct) || tr.pct < 0 || tr.pct > 5) return null;
      const maxDays = tr.maxDays == null ? null
        : Number.isInteger(tr.maxDays) && tr.maxDays > 0 ? tr.maxDays : undefined;
      return maxDays === undefined ? null : { maxDays, pct: tr.pct };
    });
    if (tiers.every((x) => x !== null)) out.tiers = tiers;
  }
  return Object.keys(out).length ? out : undefined;
}
function sanitizeOverrides(o) {
  if (typeof o !== "object" || o === null) return {};
  const out = sanitizeRuleMap(o);
  const fee = sanitizeFeeCfg(o.FEE);
  if (fee) out.FEE = fee;
  return out;
}
// ---------- 养基宝同步：token 存取 ----------
// token 只落在 settings.data.yjb 里（不新建表）；`action=settings` 的响应会把它剥掉，
// set_settings 全量覆盖时要先把库里的 yjb 原样接回来，否则前端一存自选就把登录态冲掉了。
async function readYjb(supabase, uid) {
  const rows = await selectWhere(supabase, "settings", "data", { user_id: uid });
  const yjb = rows[0]?.data?.yjb;
  return yjb && typeof yjb === "object" && yjb.token ? yjb : null;
}

async function writeYjb(supabase, uid, yjb) {
  const rows = await selectWhere(supabase, "settings", "id, data", { user_id: uid });
  const existing = rows[0];
  const data = { ...(existing?.data ?? {}), yjb };
  if (existing) {
    const r = await supabase.from("settings").update({ data, updated_at: new Date().toISOString() }).eq("id", existing.id);
    if (r.error) throw new Error("db_settings_update");
  } else {
    await insertRow(supabase, "settings", {
      id: crypto.randomUUID(), user_id: uid, data, updated_at: new Date().toISOString(),
    });
  }
}

function sanitizeSettings(s) {
  if (typeof s !== "object" || s === null) return {};
  const out = {};
  if (typeof s.targetAllocation === "object" && s.targetAllocation) {
    const ta = {};
    for (const [k, v] of Object.entries(s.targetAllocation)) {
      if (["stock", "fund", "etf", "gold"].includes(k) && Number.isFinite(v)) ta[k] = v;
    }
    out.targetAllocation = ta;
  }
  if (Number.isFinite(s.targetGoldPct)) out.targetGoldPct = s.targetGoldPct;
  if (typeof s.global === "object" && s.global) out.global = sanitizeRuleMap(s.global);
  const fee = sanitizeFeeCfg(s.fee);
  if (fee) out.fee = fee;
  // 自选（最多 20 个）：场内形如 sh600519；场外基金形如 f110020（M20b 找机会「我的基金」要用）
  if (Array.isArray(s.watchlist)) {
    const wl = [];
    for (const w of s.watchlist.slice(0, 20)) {
      const code = String((typeof w === "object" && w ? w.code : w) ?? "").trim().toLowerCase();
      if (!/^(sh|sz|bj)\d{6}$/.test(code) && !/^f\d{6}$/.test(code)) continue;
      const name = String((typeof w === "object" && w ? w.name : "") ?? "").trim().slice(0, 24);
      wl.push({ code, name: name || code });
    }
    out.watchlist = wl;
  }
  return out;
}
