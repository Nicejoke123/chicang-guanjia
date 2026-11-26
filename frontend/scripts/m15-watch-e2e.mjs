// M15 实时看盘 —— 纯函数口径 + HTTP e2e
// 用法：先起测试服务（PORT=8011 DB_DEV=memory node server.mjs），再 node scripts/m15-watch-e2e.mjs
// 纯函数部分直接 import 生产模块（不另写一套公式，避免「自证」）。
import {
  HORIZONS, STRATEGY_WEIGHTS, INDEX_PRESETS, SECTOR_PROXIES,
  aggregateBars, emaSeries, macdSeries, atrSeries, bollingerSeries, swingPoints,
  supportResistance, buildForecast,
} from "../../functions/watch.mjs";

const B = process.env.BASE ?? "http://127.0.0.1:8011/functions/v1/app";

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
};
const near = (a, b, tol = 1e-6) => typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= tol;

async function get(action, params = {}) {
  const qs = new URLSearchParams({ action, ...params });
  const t0 = Date.now();
  const r = await fetch(`${B}?${qs}`);
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body, ms: Date.now() - t0 };
}

// 合成行情：给定收盘序列，按 ±0.15% 造 O/H/L/V
function synth(closes, startMinute = 570) {
  return closes.map((c, i) => {
    const open = i === 0 ? c : closes[i - 1];
    const hi = Math.max(open, c) * 1.0008;
    const lo = Math.min(open, c) * 0.9992;
    const hh = String(Math.floor(startMinute / 60)).padStart(2, "0");
    const mm = String(startMinute % 60).padStart(2, "0");
    return {
      t: `2026-11-26 ${hh}:${mm}:00`,
      open: Number(open.toFixed(3)),
      close: Number(c.toFixed(3)),
      high: Number(hi.toFixed(3)),
      low: Number(lo.toFixed(3)),
      volume: 1000 + i * 10,
      amount: (1000 + i * 10) * c,
    };
  });
}

// ============ 1) 序列工具 ============
const bars4 = synth([10, 11, 10.5, 12]);
const agg2 = aggregateBars(bars4, 2);
ok(agg2.length === 2, "aggregateBars 4 根 → 2 根", String(agg2.length));
ok(agg2[0].open === bars4[0].open && agg2[0].close === bars4[1].close, "aggregateBars 取首开末收");
ok(near(agg2[0].high, Math.max(bars4[0].high, bars4[1].high)), "aggregateBars 高点取 max");
ok(near(agg2[0].low, Math.min(bars4[0].low, bars4[1].low)), "aggregateBars 低点取 min");
ok(agg2[0].volume === bars4[0].volume + bars4[1].volume, "aggregateBars 成交量求和");
ok(aggregateBars(bars4, 1).length === 4, "aggregateBars k=1 原样返回");

const ema = emaSeries([5, 5, 5, 5], 3);
ok(ema.length === 4 && ema.every((v) => near(v, 5)), "emaSeries 常数序列保持常数");
const emaUp = emaSeries([1, 2, 3, 4, 5], 3);
ok(emaUp[4] > emaUp[2] && emaUp[4] < 5, "emaSeries 单调上涨序列落在区间内");

const macd = macdSeries(Array.from({ length: 60 }, (_, i) => 100 + i));
ok(macd.hist.every((h, i) => near(h, macd.dif[i] - macd.dea[i])), "macdSeries 柱=DIF-DEA");
ok(macd.hist[59] > 0, "macdSeries 单边上涨时末柱为正");
ok(macdSeries(Array.from({ length: 60 }, (_, i) => 200 - i)).hist[59] < 0, "macdSeries 单边下跌时末柱为负");

const atr = atrSeries(synth([10, 10.2, 10.1, 10.4]), 3);
ok(atr.length === 4 && atr.every((v) => v > 0), "atrSeries 全为正");

const bollFlat = bollingerSeries(Array(30).fill(20), 20, 2);
ok(near(bollFlat.up[29], 20) && near(bollFlat.low[29], 20), "bollingerSeries 常数序列三轨重合");
const bollMove = bollingerSeries(Array.from({ length: 40 }, (_, i) => 10 + i * 0.1), 20, 2);
ok(bollMove.up[39] > bollMove.mid[39] && bollMove.mid[39] > bollMove.low[39], "bollingerSeries 上轨>中轨>下轨");

// 分形：中间放一个尖峰
const spike = synth([10, 10.1, 10.2, 12, 10.3, 10.2, 10.1]).map((b, i) => (i === 3
  ? { ...b, high: 12.5, close: 12.2, open: 10.2, low: 10.1 } : b));
const sw = swingPoints(spike, 2);
ok(sw.highs.some((h) => near(h.price, 12.5)), "swingPoints 抓到尖峰高点");
// V 形底：中间那根的最低点必须被认成支撑候选
const vBars = [11, 10.5, 10, 9.5, 10, 10.5, 11].map((c, i) => ({
  t: `2026-11-26 10:0${i}:00`, open: c, close: c, high: Number((c * 1.001).toFixed(4)),
  low: Number((c * 0.999).toFixed(4)), volume: 1000, amount: 0,
}));
const swV = swingPoints(vBars, 2);
ok(swV.lows.some((l) => near(l.price, 9.5 * 0.999, 1e-6)), "swingPoints 抓到 V 形底低点",
  JSON.stringify(swV.lows));

// ============ 2) 支撑 / 压力 ============
const upBars = synth(Array.from({ length: 80 }, (_, i) => 10 + i * 0.05));
const lvUp = supportResistance({ bars: upBars, dailyBars: [], vwap: null, price: upBars.at(-1).close });
ok(lvUp.resistances.every((l) => l.price > upBars.at(-1).close), "压力位都在现价之上");
ok(lvUp.supports.every((l) => l.price < upBars.at(-1).close), "支撑位都在现价之下");
ok(lvUp.supports.every((l) => l.distPct < 0), "支撑 distPct 为负");
ok(lvUp.resistances.every((l) => l.distPct > 0), "压力 distPct 为正");
ok(lvUp.supports.length <= 3 && lvUp.resistances.length <= 3, "支撑/压力各最多 3 档");
const lvFlat = supportResistance({ bars: [], dailyBars: [], vwap: null, price: 10 });
ok(lvFlat.supports.length === 0 && lvFlat.resistances.length === 0, "空数据返回空档位");

// ============ 3) 方向评分 ============
const weightsSum = Object.values(STRATEGY_WEIGHTS).reduce((s, v) => s + v, 0);
ok(near(weightsSum, 1, 1e-9), "策略权重合计 = 1", String(weightsSum));
ok(HORIZONS.map((h) => h.key).join(",") === "m1,m5,m10", "三档预测为 1/5/10 分钟");
ok(INDEX_PRESETS.some((x) => x.code === "sh000001") && INDEX_PRESETS[0].code === "sh000001", "预置指数含上证且排第一");
ok(INDEX_PRESETS.length >= 4, "预置指数至少 4 个");
ok(SECTOR_PROXIES.length === 18, "板块代理 18 个", String(SECTOR_PROXIES.length));

const short = buildForecast({ m1Bars: synth([10, 10.1, 10.2]), m5Bars: [], dailyBars: [] });
ok(short.horizons.length === 3, "样本不足时仍返回三档结构");
ok(short.horizons.every((h) => h.ok === false), "样本不足时三档都标 ok=false");
ok(short.horizons.every((h) => typeof h.reason === "string" && h.reason.length > 0), "样本不足给出原因");
ok(short.ok === false, "样本不足时整体 ok=false");

const rise = Array.from({ length: 90 }, (_, i) => 10 * (1 + i * 0.0015));
const upBars2 = synth(rise);
const fcUp = buildForecast({ m1Bars: upBars2, m5Bars: upBars2, dailyBars: upBars2 });
ok(fcUp.ok === true, "样本充足时整体 ok=true");
ok(fcUp.horizons.every((h) => h.ok === true), "三档都有结论");
ok(fcUp.horizons.every((h) => h.votes.length === 8), "每档 8 个策略维度");
ok(fcUp.horizons.every((h) => h.score >= -100 && h.score <= 100), "score ∈ [-100,100]");
ok(fcUp.horizons.every((h) => h.probUp >= 0 && h.probUp <= 100), "probUp ∈ [0,100]");
ok(fcUp.horizons.every((h) => ["up", "down", "flat"].includes(h.dir)), "dir 取值合法");
ok(fcUp.horizons.every((h) => Math.sign(h.score) === 0 ? h.dir === "flat" : true), "score 为 0 时判震荡");
ok(fcUp.horizons[0].dir === "up", "单边上涨时 1 分钟档偏多", `${fcUp.horizons[0].dir} ${fcUp.horizons[0].score}`);
ok(fcUp.horizons.every((h) => h.votes.every((v) => typeof v.detail === "string" && v.detail.length > 0)), "每个维度都有中文依据");
ok(typeof fcUp.disclaimer === "string" && fcUp.disclaimer.includes("不构成投资建议"), "响应带免责声明");

const fall = synth(Array.from({ length: 90 }, (_, i) => 10 * (1 - i * 0.0015)));
const fcDown = buildForecast({ m1Bars: fall, m5Bars: fall, dailyBars: fall });
ok(fcDown.horizons[0].score < 0 && fcDown.horizons[0].dir === "down", "单边下跌时 1 分钟档偏空",
  `${fcDown.horizons[0].dir} ${fcDown.horizons[0].score}`);
ok(fcDown.horizons[0].probUp < 50, "偏空时偏多概率 < 50", String(fcDown.horizons[0].probUp));

// 数据不变时评分稳定（纯函数、无随机）
const fcSame = buildForecast({ m1Bars: upBars2, m5Bars: upBars2, dailyBars: upBars2 });
ok(fcSame.horizons[0].score === fcUp.horizons[0].score, "同一输入评分可复现");

// ============ 4) HTTP：action=watch ============
let w = await get("watch", { code: "sh000001", scale: "5" });
if (w.status !== 200 || w.body.ok !== true) {
  await new Promise((r) => setTimeout(r, 1200));
  w = await get("watch", { code: "sh000001", scale: "5" });
}
ok(w.status === 200 && w.body.ok === true, "GET watch 200 ok",
  `${w.status} ${JSON.stringify(w.body).slice(0, 160)}`);
const wb = w.body;
ok(wb.code === "sh000001", "回包带 code");
ok(typeof wb.name === "string" && wb.name.includes("上证"), "上证指数名称正确", String(wb.name));
ok(Array.isArray(wb.candles) && wb.candles.length >= 30, "5 分钟 K 线 ≥ 30 根", String(wb.candles?.length));
ok(wb.candles.every((b) => typeof b.open === "number" && typeof b.close === "number"), "K 线 OHLC 为数字");
ok(wb.candles.every((b) => b.high >= Math.max(b.open, b.close) - 1e-6 && b.low <= Math.min(b.open, b.close) + 1e-6),
  "每根 K 线 high ≥ max(开,收)、low ≤ min(开,收)");
ok(wb.candles.every((b, i) => i === 0 || String(b.t) >= String(wb.candles[i - 1].t)), "K 线时间递增");
ok(Object.keys(wb.ma ?? {}).length === 3, "带 MA5/10/20 三条均线");
ok(Object.values(wb.ma).every((arr) => arr.length === wb.candles.length), "均线数组与 K 线等长");
ok(wb.ma["5"].slice(-5).every((v) => typeof v === "number"), "MA5 尾部有值");
ok(wb.market && ["盘中", "已收盘"].includes(wb.market.label), "带市场状态标签", JSON.stringify(wb.market));
ok(typeof wb.market.as_of === "string" && wb.market.as_of.length >= 19, "带数据时间 as_of");
ok(wb.quote && typeof wb.quote.price === "number" && wb.quote.price > 0, "带实时快照");
ok(wb.forecast && wb.forecast.horizons.length === 3, "带三档方向评分");
ok(wb.forecast.horizons.every((h) => typeof h.dirLabel === "string"), "每档有中文方向标签");
ok(Array.isArray(wb.forecast.levels?.supports) && Array.isArray(wb.forecast.levels?.resistances), "带支撑/压力结构");
ok(typeof wb.forecast.indicators?.rsi === "number", "带 RSI 指标");
ok(typeof wb.sources?.candle === "string", "回包标数据源", JSON.stringify(wb.sources));

const d = await get("watch", { code: "sh000001", scale: "240" });
ok(d.status === 200 && d.body.ok === true, "GET watch scale=240 200 ok");
ok(d.body.candles.length >= 60, "日 K ≥ 60 根", String(d.body.candles?.length));
ok(d.body.candles[0].t.length === 10, "日 K 时间字段是日期", d.body.candles?.[0]?.t);
ok(d.body.sources.candle === "daily", "日 K 标源为 daily");

const m1 = await get("watch", { code: "sz399001", scale: "1" });
ok(m1.status === 200 && m1.body.ok === true, "GET watch 深成 1 分钟 200 ok");
ok(m1.body.name.includes("深证"), "深证成指名称正确", String(m1.body.name));
ok(m1.body.candles.every((b) => String(b.t).includes(":")), "1 分钟 K 线带时分");

const stock = await get("watch", { code: "sh600519", scale: "5" });
ok(stock.status === 200 && stock.body.ok === true, "GET watch 个股 200 ok");
ok(stock.body.name.includes("茅台"), "个股名称正确", String(stock.body.name));
ok(stock.body.quote.price > 100, "个股价格量级合理", String(stock.body.quote?.price));

const etf = await get("watch", { code: "sh512690", scale: "5" });
ok(etf.status === 200 && etf.body.ok === true, "GET watch 板块 ETF 200 ok");

// 缓存：连续两次调用的 as_of 相同（15 秒/5 分钟缓存内不会重算）
const c1 = await get("watch", { code: "sh000001", scale: "5" });
const c2 = await get("watch", { code: "sh000001", scale: "5" });
ok(c1.body.market?.as_of === c2.body.market?.as_of, "缓存期内 as_of 不变（命中缓存）");
ok(c2.ms <= Math.max(200, c1.ms), "命中缓存不必更慢", `${c1.ms}ms → ${c2.ms}ms`);

const badCode = await get("watch", { code: "000001", scale: "5" });
ok(badCode.status === 400 && badCode.body.error === "invalid_code", "非法代码 400 invalid_code", String(badCode.status));
const badScale = await get("watch", { code: "sh000001", scale: "7" });
ok(badScale.status === 400 && badScale.body.error === "invalid_scale", "非法周期 400 invalid_scale", String(badScale.status));

// ============ 5) HTTP：action=watchsearch ============
const s1 = await get("watchsearch", { q: "白酒" });
ok(s1.status === 200 && s1.body.ok === true, "GET watchsearch 200 ok");
const rs1 = s1.body.results ?? [];
ok(rs1.some((r) => r.code === "sh512690" && r.kind === "sector"), "白酒 搜到板块 ETF 代理");
ok(rs1.some((r) => r.code === "sz399997"), "白酒 搜到中证白酒指数");
ok(rs1.every((r) => typeof r.code === "string" && typeof r.name === "string" && typeof r.kind === "string"), "搜索结果字段齐备");
ok(new Set(rs1.map((r) => r.code)).size === rs1.length, "搜索结果无重复代码");

const s2 = await get("watchsearch", { q: "半导体" });
ok((s2.body.results ?? []).some((r) => r.code === "sh512480"), "半导体 搜到 512480");
const s3 = await get("watchsearch", { q: "茅台" });
ok((s3.body.results ?? []).some((r) => r.code === "sh600519" && r.kind === "stock"), "茅台 搜到个股");
const s4 = await get("watchsearch", { q: "上证" });
ok((s4.body.results ?? []).some((r) => r.code === "sh000001" && r.kind === "index"), "上证 搜到指数");
const s5 = await get("watchsearch", {});
ok((s5.body.results ?? []).length >= 4, "空查询返回预置清单", String((s5.body.results ?? []).length));
ok((s5.body.results ?? []).some((r) => r.code === "sh000001"), "预置清单含上证指数");

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
