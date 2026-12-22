// M15 实时看盘 —— 纯函数口径 + HTTP e2e
// 用法：先起测试服务（PORT=8011 DB_DEV=memory node server.mjs），再 node scripts/m15-watch-e2e.mjs
// 纯函数部分直接 import 生产模块（不另写一套公式，避免「自证」）。
import {
  HORIZONS_DAILY, STRATEGY_WEIGHTS, INDEX_PRESETS, SECTOR_PROXIES,
  aggregateBars, emaSeries, macdSeries, atrSeries, bollingerSeries, swingPoints,
  supportResistance, buildForecast, buildTPoints, buildSwingLine, SWING_CONFIG, classifyCode,
  buildWatchSignals, WATCH_SIGNAL_CONFIG, buildTGuard, T_GUARD_CONFIG,
  buildSwingRead, SWING_READ_NOTE, intradayLevels, intradaySlots, horizonsForScale,
  TPIN_CONFIG, cnTimeStamp, tPointTouches, fillIntradayCloses,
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

// ============ 1b) 分时的压力/支撑（intradayLevels） ============
const m5 = [
  { low: 9.9, high: 10.2 }, { low: 9.6, high: 10.0 }, { low: 9.95, high: 10.5 },
  { low: 9.7, high: 10.1 }, { low: 9.85, high: 10.3 },
];
const il = intradayLevels({ quote: { price: 10.0, prevClose: 10.4, high: 10.5, low: 9.6, avgPrice: 9.9 }, m5Bars: m5 });
ok(il && il.supports.length >= 1 && il.resistances.length >= 1, "分时：现价上方给压力、下方给支撑", JSON.stringify(il && ["s", il.supports.length, "r", il.resistances.length]));
ok(il.supports.every((l) => l.price < 10.0) && il.resistances.every((l) => l.price > 10.0), "分时：支撑一律在现价下方、压力一律在上方");
ok(il.supports[0].distPct >= il.supports[il.supports.length - 1].distPct, "分时：支撑按由近到远排");
ok(il.resistances[0].distPct <= il.resistances[il.resistances.length - 1].distPct, "分时：压力按由近到远排");
ok(il.prevClose === 10.4 && il.vwap === 9.9, "分时：昨收和均价原样给出", `${il.prevClose}/${il.vwap}`);
ok(il.supports.some((l) => l.tags[0] === "均价" || l.tags[0] === "当日低") , "分时：支撑里能看到均价/当日低这类名字",
  il.supports.map((l) => l.tags[0]).join(","));
ok(il.resistances.some((l) => l.tags[0] === "前收"), "分时：现价低于昨收时，昨收就是压力",
  il.resistances.map((l) => l.tags[0]).join(","));
const ilDup = intradayLevels({ quote: { price: 10.0, prevClose: 9.9, high: 10.5, low: 9.5, avgPrice: 9.9001 } });
ok(ilDup.supports.filter((l) => Math.abs(l.price - 9.9) < 0.005).length === 1, "分时：同一价位（0.15% 内）只留一条",
  JSON.stringify(ilDup.supports));
ok(intradayLevels({ quote: { price: 0 } }) === null && intradayLevels({}) === null, "分时：没有有效现价给 null（不编）");
const ilWide = intradayLevels({ quote: { price: 10.0, prevClose: 9.0, high: 11.5, low: 8.5, avgPrice: 9.5 }, m5Bars: [] });
ok(ilWide.supports.length <= 3 && ilWide.resistances.length <= 3, "分时：每侧最多 3 条，不会把图糊满",
  `${ilWide.supports.length}/${ilWide.resistances.length}`);

// ============ 1c) 分时的固定坐标轴（intradaySlots） ============
const slotsInfo = intradaySlots();
ok(slotsInfo.slots.length === 240, "分时固定一天 = 240 个分钟槽", String(slotsInfo.slots?.length));
ok(slotsInfo.slots[0] === "09:31" && slotsInfo.slots[119] === "11:30", "上午槽：09:31 起、11:30 止（分钟线标的是结束时刻）",
  `${slotsInfo.slots[0]}/${slotsInfo.slots[119]}`);
ok(slotsInfo.slots[120] === "13:01" && slotsInfo.slots[239] === "15:00", "下午槽：13:01 起、15:00 止",
  `${slotsInfo.slots[120]}/${slotsInfo.slots[239]}`);
ok(slotsInfo.slots.every((x) => !x.startsWith("12:") && !x.startsWith("11:31")), "午休 11:30–13:00 不占槽");
ok(slotsInfo.slots.every((x, i) => i === 0 || x > slotsInfo.slots[i - 1]), "槽位严格递增（图上从早到晚）");
ok(slotsInfo.ticks.length >= 6 && slotsInfo.ticks[0] === "09:31" && slotsInfo.ticks.includes("15:00"),
  "刻度含开盘第一根和收盘", slotsInfo.ticks.join(" "));
ok(slotsInfo.ticks.every((t) => slotsInfo.slots.includes(t) || t === "13:00" || t === "10:00"),
  "刻度都落在固定轴上（13:00/10:00 允许落在整点缝上）", slotsInfo.ticks.join(" "));
ok(intradaySlots().slots.join() === slotsInfo.slots.join(), "同一输入两次结果一致（坐标轴不能抖）");

// ============ 2) 波段线：双阈值 + 反向确认（纯函数仍在用：找机会的方向评分要用） ============
const swingBar = (i, close, high = close + 0.05, low = close - 0.05) => ({
  t: `2026-11-26 10:${String(i).padStart(2, "0")}:00`,
  open: close, close, high, low, volume: 1000, amount: close * 1000,
});
// 100 → 110 → 90 → 105：足够大的波段，中间没有噪音拐点
const waveCloses = [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110,
  109, 108, 107, 106, 105, 104, 103, 102, 101, 100, 99, 98, 97, 96, 95, 94, 93, 92, 91, 90,
  91, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105];
const waveBars = waveCloses.map((c, i) => swingBar(i, c, c + 0.1, c - 0.1));
const wave = buildSwingLine({ bars: waveBars, scale: 5 });
ok(wave.ok === true && wave.points.length >= 3, "波段线识别出多段涨跌", JSON.stringify(wave.points));
ok(wave.points.some((p) => p.kind === "high" && p.confirmed && near(p.price, 110.1)), "确认上涨波段高点");
ok(wave.points.some((p) => p.kind === "low" && p.confirmed && near(p.price, 89.9)), "确认下跌波段低点");
ok(wave.points[wave.points.length - 1].confirmed === false, "最后一个波段点明确标为未确认");
ok(wave.points.slice(0, -1).every((p) => p.confirmed), "除最新点外都已确认");
ok(wave.points.every((p, i) => i === 0 || p.i > wave.points[i - 1].i), "波段点下标严格递增");
ok(wave.points.every((p, i) => i === 0 || p.kind !== wave.points[i - 1].kind), "高低拐点交替");
ok(wave.points.every((p) => p.kind === "high" ? near(p.price, waveBars[p.i].high) : near(p.price, waveBars[p.i].low)),
  "拐点价格落在对应 K 线高低沿");
const waveOffset = buildSwingLine({ bars: waveBars.slice(20), scale: 5, startIndex: 20 });
ok(waveOffset.points.every((p) => p.i >= 20 && p.i < waveBars.length), "切片识别时拐点下标仍映射完整 K 线");
ok(wave.thresholdPct > 0 && typeof wave.note === "string" && wave.note.includes("不构成投资建议"), "带阈值与免责声明");
const waveSame = buildSwingLine({ bars: waveBars, scale: 5 });
ok(JSON.stringify(waveSame) === JSON.stringify(wave), "同一输入波段线可复现");
const waveShort = buildSwingLine({ bars: waveBars.slice(0, 19), scale: 5 });
ok(waveShort.ok === false && waveShort.points.length === 0 && waveShort.reason.includes("20"), "少于 20 根不硬画波段");
const waveFlat = buildSwingLine({ bars: Array.from({ length: 30 }, (_, i) => swingBar(i, 100)), scale: 5 });
ok(waveFlat.ok === false, "零波动不编波段线");
const waveNoise = buildSwingLine({
  bars: Array.from({ length: 40 }, (_, i) => swingBar(i, 100 + (i % 2) * 0.02, 100.03, 99.97)), scale: 1,
});
ok(waveNoise.ok === false, "微小噪音达不到反转阈值，不连成波段");
const thresholdBars = Array.from({ length: 100 }, (_, i) => swingBar(i, 100 + i * 0.1, 100.05 + i * 0.1, 99.95 + i * 0.1));
const wave1 = buildSwingLine({ bars: thresholdBars, scale: 1 });
const waveDaily = buildSwingLine({ bars: thresholdBars, scale: 240 });
ok(SWING_CONFIG.minPct[240] > SWING_CONFIG.minPct[1] && waveDaily.thresholdPct > wave1.thresholdPct,
  "日 K 的最小反转百分比高于 1 分钟", `${wave1.thresholdPct} → ${waveDaily.thresholdPct}`);

// ============ 3) 支撑 / 压力 ============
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
// 三档永远跟着「选中的周期」走：1 分钟图看未来 1/2/3 分钟，5 分钟图看 5/10/15 分钟（用户 2026-12-02 要求）
ok(horizonsForScale(1).map((h) => h.label).join("/") === "未来 1 分钟/未来 2 分钟/未来 3 分钟",
  "1 分钟图：三档是未来 1/2/3 分钟", horizonsForScale(1).map((h) => h.label).join("/"));
ok(horizonsForScale(5).map((h) => h.label).join("/") === "未来 5 分钟/未来 10 分钟/未来 15 分钟",
  "5 分钟图：三档是未来 5/10/15 分钟", horizonsForScale(5).map((h) => h.label).join("/"));
ok(horizonsForScale(15).map((h) => h.minutes).join(",") === "15,30,45", "15 分钟图：三档是 15/30/45 分钟",
  horizonsForScale(15).map((h) => h.minutes).join(","));
ok(horizonsForScale(60).map((h) => h.minutes).join(",") === "60,120,180", "60 分钟图：三档是 60/120/180 分钟",
  horizonsForScale(60).map((h) => h.minutes).join(","));
ok(horizonsForScale(240).map((h) => h.key).join(",") === "d1,d2,d3", "日 K：三档回到未来 1/2/3 天");
ok([1, 5, 15, 30, 60].every((s) => horizonsForScale(s).length === 3), "任何分钟周期都还是三档（不多不少）");
ok(HORIZONS_DAILY.map((h) => h.key).join(",") === "d1,d2,d3", "日 K 三档为未来 1/2/3 天");
ok(HORIZONS_DAILY.map((h) => h.aggregate).join(",") === "1,2,3", "日 K 三档分别按 1/2/3 根日线聚合");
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
ok(fcUp.horizons[0].dir === "up", "单边上涨时第一档偏多", `${fcUp.horizons[0].dir} ${fcUp.horizons[0].score}`);
ok(fcUp.horizons.every((h) => h.votes.every((v) => typeof v.detail === "string" && v.detail.length > 0)), "每个维度都有中文依据");
ok(typeof fcUp.disclaimer === "string" && fcUp.disclaimer.includes("不构成投资建议"), "响应带免责声明");

const fall = synth(Array.from({ length: 90 }, (_, i) => 10 * (1 - i * 0.0015)));
const fcDown = buildForecast({ m1Bars: fall, m5Bars: fall, dailyBars: fall });
ok(fcDown.horizons[0].score < 0 && fcDown.horizons[0].dir === "down", "单边下跌时第一档偏空",
  `${fcDown.horizons[0].dir} ${fcDown.horizons[0].score}`);
ok(fcDown.horizons[0].probUp < 50, "偏空时偏多概率 < 50", String(fcDown.horizons[0].probUp));

// 数据不变时评分稳定（纯函数、无随机）
const fcSame = buildForecast({ m1Bars: upBars2, m5Bars: upBars2, dailyBars: upBars2 });
ok(fcSame.horizons[0].score === fcUp.horizons[0].score, "同一输入评分可复现");

// ============ 3b) 日 K 视图：三档 = 未来 1/2/3 天 ============
ok(fcUp.mode === "intraday", "分钟视图回包标 mode=intraday");
const riseDaily = synth(Array.from({ length: 240 }, (_, i) => 10 * (1 + i * 0.0012)));
const fcDay = buildForecast({ dailyBars: riseDaily, mode: "daily" });
ok(fcDay.mode === "daily", "日 K 视图回包标 mode=daily");
ok(fcDay.horizons.map((h) => h.key).join(",") === "d1,d2,d3", "日 K 三档是 d1/d2/d3");
ok(fcDay.horizons.map((h) => h.label).join("/") === "未来 1 天/未来 2 天/未来 3 天",
  "日 K 档位文案写「未来 1/2/3 天」", fcDay.horizons.map((h) => h.label).join("/"));
ok(fcDay.horizons.every((h) => h.ok === true), "240 根日线下三档都有结论");
// 1 天档 = 原始根数，2 天档 = 240/2，3 天档 = 240/3：证明是按聚合倍数换粒度
ok(fcDay.horizons.map((h) => h.bars).join(",") === "240,120,80", "三档分别用 1/2/3 根日线聚合",
  fcDay.horizons.map((h) => h.bars).join(","));
ok(fcDay.horizons[0].dir === "up", "单边上涨的日线 → 1 日档偏多", `${fcDay.horizons[0].dir} ${fcDay.horizons[0].score}`);
ok(fcDay.horizons.every((h) => h.votes.length === 8), "日 K 三档同样是 8 个策略维度");
ok(Array.isArray(fcDay.levels?.supports) && Array.isArray(fcDay.levels?.resistances), "日 K 视图带支撑压力");
ok(typeof fcDay.indicators?.rsi === "number", "日 K 视图带日线指标");
ok(fcDay.disclaimer.includes("1/2/3 个交易日"), "日 K 免责声明说明是未来 1/2/3 个交易日", fcDay.disclaimer);
// 日线模式只吃日线：分钟数组传空也要能出结论（不因为「没有分钟行情」而报样本不足）
ok(buildForecast({ m1Bars: [], m5Bars: [], dailyBars: riseDaily, mode: "daily" }).ok === true,
  "日 K 视图不依赖分钟数据");
// 日线只有 60 根时：1 天档够、2 天档 30 根够、3 天档 20 根不够 → 只有末档自己降级，结构仍是三档
const fewDaily = synth(Array.from({ length: 300 }, (_, i) => 10 * (1 + i * 0.0008))).slice(0, 60);
const fcFew = buildForecast({ dailyBars: fewDaily, mode: "daily" });
ok(fcFew.horizons.length === 3, "日线偏少时仍返回三档结构");
ok(fcFew.horizons[0].ok === true && fcFew.horizons[1].ok === true, "60 根日线：1 天档和 2 天档仍能出结论");
ok(fcFew.horizons[2].ok === false && typeof fcFew.horizons[2].reason === "string", "3 天档样本不足时给出原因",
  JSON.stringify(fcFew.horizons[2].reason ?? ""));

// ============ 3c) 实时播报（量能 / 资金 / 关键位 → 建议） ============
const sigBars = (vols) => vols.map((v, i) => ({
  t: `2026-11-30 10:${String(i % 60).padStart(2, "0")}`,
  open: 10, close: i % 2 ? 10.02 : 9.99, high: 10.03, low: 9.98,
  volume: v, amount: 0,
}));
const flatVols = [...Array.from({ length: 21 }, () => 1000), ...Array.from({ length: 5 }, () => 1000)];
const shrinkVols = [...Array.from({ length: 21 }, () => 1000), ...Array.from({ length: 5 }, () => 300)];
const expandVols = [...Array.from({ length: 21 }, () => 1000), ...Array.from({ length: 5 }, () => 1600)];
const baseQuote = { price: 10, prevClose: 10, avgPrice: 10, amount: 100000 };

const sigNormal = buildWatchSignals({ bars: sigBars(flatVols), quote: baseQuote, forecast: null, moneyFlow: null });
ok(sigNormal.ok === true, "播报：正常数据回包 ok");
ok(sigNormal.volume.ok === true && sigNormal.volume.state === "normal", "播报：均量持平判为正常", sigNormal.volume.state);
ok(sigNormal.alerts.some((a) => a.key === "vol_normal"), "播报：正常量也给一条说明");
ok(sigNormal.flow.available === false, "播报：没有资金数据时标 available=false");
ok(sigNormal.alerts.some((a) => a.key === "flow_unknown"), "播报：资金不可用要明说，不静默");
ok(sigNormal.alerts.every((a) => a.title && a.detail), "播报：每条提示都有标题与依据");

const sigShrink = buildWatchSignals({ bars: sigBars(shrinkVols), quote: baseQuote, forecast: null, moneyFlow: null });
ok(sigShrink.volume.state === "heavy_shrink", "播报：量缩到 30% 判为明显萎缩", sigShrink.volume.state);
ok(sigShrink.volume.ratio < WATCH_SIGNAL_CONFIG.shrink, "播报：量能比值 < 阈值", String(sigShrink.volume.ratio));
ok(sigShrink.alerts.some((a) => a.key === "vol_shrink" && a.level === "alert"), "播报：明显萎缩给 alert 级提示");

const sigExpand = buildWatchSignals({ bars: sigBars(expandVols), quote: baseQuote, forecast: null, moneyFlow: null });
ok(sigExpand.volume.state === "expand", "播报：量放到 1.6 倍判为放大", sigExpand.volume.state);
ok(sigExpand.alerts.some((a) => a.key === "vol_expand"), "播报：放量给提示");

// 未完成的最后一根不能算进量能（否则每根 K 线刚开盘时都像「缩量」）
const withSmallLast = [...shrinkVols, 1];
const sigTail = buildWatchSignals({ bars: sigBars(withSmallLast), quote: baseQuote, forecast: null, moneyFlow: null });
ok(sigTail.volume.confirmedBars === 26, "播报：剔除最后一根未完成 K 线（27 根 → 26 根）", String(sigTail.volume.confirmedBars));

// 价涨量缩 → 背离提示
const sigDiverge = buildWatchSignals({
  bars: sigBars(shrinkVols),
  quote: { ...baseQuote, price: 10.2, prevClose: 10 },
  forecast: null, moneyFlow: null,
});
ok(sigDiverge.alerts.some((a) => a.key === "divergence_up"), "播报：价涨量缩给出「上涨动能在衰减」");

// 资金流出（新浪口径）→ 结论偏空
const sigOut = buildWatchSignals({
  bars: sigBars(flatVols),
  quote: { ...baseQuote, price: 9.9, prevClose: 10 },
  forecast: { overall: { score: -20 }, levels: { supports: [{ price: 9.8 }], resistances: [{ price: 10.2 }] } },
  moneyFlow: { source: "sina", netMain: -8e7, netXBig: -5e7 },
});
ok(sigOut.flow.available === true && sigOut.flow.state === "heavy_out", "播报：主力净流出占成交额 -8% 判为大幅流出", sigOut.flow.state);
ok(sigOut.flow.mainPct === -8, "播报：净占比按成交额算出来是 -8%", String(sigOut.flow.mainPct));
ok(sigOut.alerts.some((a) => a.key === "flow_out" && a.level === "alert"), "播报：资金撤退给 alert 级提示");
ok(sigOut.stance.dir === "bear", "播报：资金大幅流出 + 价格走弱 → 偏空", sigOut.stance.dir);
ok(sigOut.stance.advice.includes("别急着加"), "播报：偏空时给「别急着加」的可执行建议", sigOut.stance.advice);

// 资金流入 → 偏多
const sigIn = buildWatchSignals({
  bars: sigBars(expandVols),
  quote: { ...baseQuote, price: 10.3, prevClose: 10 },
  forecast: { overall: { score: 30 }, levels: { supports: [{ price: 10.1 }], resistances: [{ price: 10.5 }] } },
  moneyFlow: { source: "sina", netMain: 1e8, netXBig: 7e7 },
});
ok(sigIn.flow.state === "heavy_in", "播报：主力大幅净流入", sigIn.flow.state);
ok(sigIn.stance.dir === "bull", "播报：资金流入 + 放量 + 趋势偏多 → 偏多", sigIn.stance.dir);
ok(sigIn.stance.advice.includes("别追") || sigIn.stance.advice.includes("回踩"), "播报：偏多也提醒别追高", sigIn.stance.advice);

// 关键位：突破压力后不再重复「贴着压力」；跌破支撑后不再重复「贴着支撑」
const sigBreak = buildWatchSignals({
  bars: sigBars(flatVols),
  quote: { ...baseQuote, price: 10.6, prevClose: 10 },
  forecast: { overall: { score: 10 }, levels: { supports: [{ price: 10.2 }], resistances: [{ price: 10.5 }] } },
  moneyFlow: null,
});
ok(sigBreak.alerts.some((a) => a.key === "break_resistance"), "播报：站上压力位给提示");
ok(!sigBreak.alerts.some((a) => a.key === "at_resistance"), "播报：已突破就不再报「贴着压力」（不矛盾）");
const sigBelow = buildWatchSignals({
  bars: sigBars(flatVols),
  quote: { ...baseQuote, price: 9.9, prevClose: 10 },
  forecast: { overall: { score: -10 }, levels: { supports: [{ price: 10.2 }], resistances: [{ price: 10.6 }] } },
  moneyFlow: null,
});
ok(sigBelow.alerts.some((a) => a.key === "break_support"), "播报：跌破支撑位给提示");
ok(!sigBelow.alerts.some((a) => a.key === "at_support"), "播报：已跌破就不再报「贴着支撑」");

// 建议里的价位必须是可读的两位数，不能是 10.402331942262219
ok(!/\d+\.\d{6,}/.test(sigBreak.stance.advice), "播报：建议里的价位做过格式化", sigBreak.stance.advice);
ok(sigBreak.stance.headline.length > 0 && sigBreak.stance.advice.length > 0, "播报：无论哪档都给一句话结论");
ok(typeof sigBreak.disclaimer === "string" && sigBreak.disclaimer.includes("不是买卖指令"), "播报：带免责声明");

// 样本不足 → 明确降级，不编结论
const sigFew = buildWatchSignals({ bars: sigBars(flatVols.slice(0, 10)), quote: baseQuote, forecast: null, moneyFlow: null });
ok(sigFew.volume.ok === false && typeof sigFew.volume.reason === "string", "播报：K 线不足时说明样本不足");
ok(sigFew.alerts.some((a) => a.key === "vol_unknown"), "播报：样本不足也给一条说明而不是空白");

// 日 K：量能优先用量比（已按已交易时间加权）
const sigDaily = buildWatchSignals({
  bars: sigBars(flatVols), quote: { ...baseQuote, volumeRatio: 0.55 }, forecast: null, moneyFlow: null, mode: "daily",
});
ok(sigDaily.mode === "daily", "播报：日 K 模式标记正确");
ok(sigDaily.volume.ratioBasis === "volumeRatio" && sigDaily.volume.ratio === 0.55, "播报：日 K 用腾讯量比做量能口径", String(sigDaily.volume.ratio));

// ============ 3d) 做 T 闸门：行情烂 / 量少 / 抛压重 → 暂停低吸 ============
const gQuote = { price: 10.1, prevClose: 10.05, avgPrice: 10, amount: 100000 }; // 现价在均价上方
const gSigs = (over = {}) => ({
  volume: { ok: true, ratio: 1.2, buyShare: 0.6, state: "normal", ...(over.volume ?? {}) },
  flow: { available: true, state: "in", netMainYi: 1, mainPct: 3, ...(over.flow ?? {}) },
  alerts: over.alerts ?? [],
});

const gOk = buildTGuard({ quote: gQuote, signals: gSigs(), market: { pct: 0.5 } });
ok(gOk.level === "ok" && gOk.buyAllowed === true, "闸门：环境正常 → 允许低吸", gOk.level);
ok(gOk.reasons.length === 0, "闸门：环境正常没有拦阻理由");
ok(gOk.sellAllowed === true, "闸门：高抛（先卖后买）始终允许");

const gMarket = buildTGuard({ quote: gQuote, signals: gSigs(), market: { pct: -1.4 } });
ok(gMarket.level === "pause", "闸门：大盘跌 1.4% → 暂停低吸", gMarket.level);
ok(gMarket.buyAllowed === false, "闸门：暂停时买侧关闭");
ok(gMarket.reasons.some((r) => r.key === "market"), "闸门：给出「大盘烂」这条理由");
ok(gMarket.headline.includes("别做低吸"), "闸门：结论直接写「先别做低吸」", gMarket.headline);
ok(gMarket.advice.includes("先卖后买") || gMarket.advice.includes("高抛"), "闸门：暂停时仍告诉你能先卖后买", gMarket.advice);

const gShrink = buildTGuard({ quote: gQuote, signals: gSigs({ volume: { ratio: 0.45 } }), market: { pct: 0.3 } });
ok(gShrink.level === "pause" && gShrink.reasons.some((r) => r.key === "volume"), "闸门：量能只剩 45% → 暂停低吸（缩量不接刀）", gShrink.level);

const gPress = buildTGuard({ quote: gQuote, signals: gSigs({ volume: { buyShare: 0.33 } }), market: { pct: 0.3 } });
ok(gPress.level === "pause" && gPress.reasons.some((r) => r.key === "pressure"), "闸门：主动买盘 33% → 抛压重，暂停低吸", gPress.level);

const gFlow = buildTGuard({ quote: gQuote, signals: gSigs({ flow: { state: "heavy_out", netMainYi: -5, mainPct: -9 } }), market: { pct: 0.3 } });
ok(gFlow.level === "pause" && gFlow.reasons.some((r) => r.key === "flow"), "闸门：主力大幅净流出 → 暂停低吸", gFlow.level);
ok(gFlow.reasons.find((r) => r.key === "flow").text.includes("-5 亿"), "闸门：理由里带上净流出金额");

const gBreak = buildTGuard({ quote: gQuote, signals: gSigs({ alerts: [{ key: "break_support", level: "alert", title: "x", detail: "y" }] }), market: { pct: 0.3 } });
ok(gBreak.level === "pause" && gBreak.reasons.some((r) => r.key === "support"), "闸门：已跌破支撑 → 暂停低吸", gBreak.level);

// 只有软条件：谨慎但**不**关闭买侧（别把「偏弱」当「禁止」）
const gSoft = buildTGuard({
  quote: { ...gQuote, price: 9.98, avgPrice: 10.05 },
  signals: gSigs({ volume: { ratio: 0.7, buyShare: 0.43 }, flow: { state: "flat", netMainYi: 0.1, mainPct: 0.2 } }),
  market: { pct: -0.6 },
});
ok(gSoft.level === "caution", "闸门：大盘 -0.6% + 量能 0.7 + 买盘 43% → 谨慎不暂停", gSoft.level);
ok(gSoft.buyAllowed === true, "闸门：谨慎档仍然允许低吸（只是挑更狠的价）");
ok(gSoft.reasons.every((r) => r.level === "caution"), "闸门：谨慎档里没有硬拦阻");
ok(gSoft.advice.includes("份数") || gSoft.advice.includes("更"), "闸门：谨慎档给「减半 / 接更低」的具体做法", gSoft.advice);

// 缺数据不能算「行情好」也不能算「禁买」：无信号时按大盘判断
const gBare = buildTGuard({ quote: { price: 10, prevClose: 10 }, signals: null, market: null });
ok(gBare.level === "ok" && gBare.buyAllowed === true, "闸门：没有量价/大盘数据时不乱拦（也给不出多头理由）", gBare.level);
ok(typeof gBare.headline === "string" && gBare.headline.length > 0, "闸门：无论哪档都给一句结论");

ok(T_GUARD_CONFIG.marketPausePct < T_GUARD_CONFIG.marketCautionPct, "闸门：大盘阈值顺序正确（暂停比谨慎更严）");
ok(T_GUARD_CONFIG.volPause < T_GUARD_CONFIG.volCaution, "闸门：量能阈值顺序正确");

// ============ 3e) 波段解读：结构 / 位置 / 关键位 / 波幅 ============
const swOf = (points, thresholdPct = 1.2) => ({ ok: true, points, thresholdPct });
const P3 = (i, price, kind, confirmed = true) => ({ i, t: `2026-11-30 10:${String(i).padStart(2, "0")}:00`, price, kind, confirmed });

// 上升结构：高点抬高 + 低点抬高
const swUp = swOf([P3(0, 100, "low"), P3(12, 112, "high"), P3(24, 104, "low"), P3(36, 120, "high"), P3(48, 108, "low"), P3(60, 124, "high", false)]);
const rUp = buildSwingRead({ swing: swUp, bars: [], price: 118 });
ok(rUp.ok === true, "波段解读：拐点够就能读出结构");
ok(rUp.trend === "up" && rUp.trendLabel === "上升波段", "波段解读：高点抬高 + 低点抬高 → 上升波段", rUp.trend);
ok(rUp.levels.support?.price === 108, "波段解读：波段支撑取最近一个低点", String(rUp.levels.support?.price));
ok(rUp.levels.resistance?.price === 124, "波段解读：波段压力取最近一个高点");
ok(rUp.current.retracePct === 38, "波段解读：回撤比例 =（高点-现价）/（高点-起点）", String(rUp.current.retracePct));
ok(rUp.advice.includes("108.00") && rUp.advice.includes("不破"), "波段解读：上升结构直接说「哪个价不破就还在上升」", rUp.advice);
ok(rUp.headline.includes("回撤"), "波段解读：结论里带上回撤比例", rUp.headline);
ok(typeof rUp.amplitudeNote === "string" && rUp.amplitudeNote.includes("平均"), "波段解读：这一段波幅和历史平均做对比", String(rUp.amplitudeNote));
ok(rUp.stats.confirmedLegs === 4 && rUp.stats.upLegs >= 1 && rUp.stats.downLegs >= 1, "波段解读：只把已确认的段计入统计", JSON.stringify(rUp.stats));
ok(rUp.legs.length === 4 && rUp.legs[0].current === true, "波段解读：最近 4 段，最新一段标记为「进行中」");

// 下降结构：高点压低 + 低点下移
const swDown = swOf([P3(0, 120, "high"), P3(12, 108, "low"), P3(24, 112, "high"), P3(36, 100, "low"), P3(48, 104, "high", false)]);
const rDown = buildSwingRead({ swing: swDown, bars: [], price: 102 });
ok(rDown.trend === "down" && rDown.trendLabel === "下降波段", "波段解读：高点压低 + 低点下移 → 下降波段", rDown.trend);
ok(rDown.advice.includes("别") && rDown.advice.includes("接刀"), "波段解读：下降结构明确说别接刀", rDown.advice);
ok(rDown.headline.includes("距低点"), "波段解读：下降结构看「距低点反弹多少」而不是「回撤」", rDown.headline);
ok(rDown.current.reboundPct === 50, "波段解读：反弹位置 =（现价-低点）/区间", String(rDown.current.reboundPct));

// 震荡：微幅新高不算结构抬高
const swRange = swOf([P3(0, 100, "low"), P3(12, 120, "high"), P3(24, 101, "low"), P3(36, 120.3, "high", false)]);
const rRange = buildSwingRead({ swing: swRange, bars: [], price: 110 });
ok(rRange.trend === "range" && rRange.trendLabel === "震荡区间", "波段解读：只比前高一点点 → 震荡，不硬说成上升", rRange.trend);
ok(rRange.advice.includes("下沿") && rRange.advice.includes("上沿"), "波段解读：震荡结构给「靠下沿低吸、靠上沿高抛」", rRange.advice);
ok(rRange.current.positionPct != null && rRange.current.positionPct > 40 && rRange.current.positionPct < 60,
  "波段解读：算出此刻在区间的百分位", String(rRange.current.positionPct));

// 数据不够 / 没现价
const rThin = buildSwingRead({ swing: swOf([P3(0, 100, "low"), P3(12, 110, "high")]), bars: [], price: 105 });
ok(rThin.ok === false && typeof rThin.reason === "string", "波段解读：拐点少于 3 个时明确说读不出来", String(rThin.reason));
const rNoPx = buildSwingRead({ swing: swUp, bars: [], price: null });
ok(rNoPx.ok === false, "波段解读：没有现价时不瞎给结构");
ok(SWING_READ_NOTE.includes("不构成投资建议"), "波段解读带免责说明");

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
ok(wb.signals && wb.signals.ok === true, "HTTP 回包带实时播报");
ok(Array.isArray(wb.signals.alerts) && wb.signals.alerts.length > 0, "播报带提示列表");
ok(["bull", "bear", "neutral"].includes(wb.signals.stance.dir), "播报结论三档之一", String(wb.signals.stance.dir));
ok(typeof wb.signals.stance.advice === "string" && wb.signals.stance.advice.length > 10, "播报带一句建议");
ok(typeof wb.signals.volume.ratio === "number", "播报带量能倍数");
ok(typeof wb.signals.flow.available === "boolean", "播报标明资金口径是否可用");
ok(wb.tguard && ["ok", "caution", "pause"].includes(wb.tguard.level), "HTTP 回包带做 T 闸门", String(wb.tguard?.level));
ok(wb.intraday && typeof wb.intraday.note === "string" && wb.intraday.note.includes("不是必到"), "HTTP 回包带分时的压力/支撑（并说明不是必到点）", String(wb.intraday?.note?.slice(0, 12)));
ok(Array.isArray(wb.intraday?.supports) && Array.isArray(wb.intraday?.resistances), "分时给支撑和压力两堆");
ok(Number.isFinite(wb.intraday?.prevClose), "分时带昨收（画基准虚线用）", String(wb.intraday?.prevClose));
ok(wb.intraday.supports.every((l) => l.price < (wb.quote?.price ?? Infinity)) && wb.intraday.resistances.every((l) => l.price > (wb.quote?.price ?? 0)),
  "支撑都在现价下方、压力都在现价上方");
ok(wb.intraday.supports.length <= 3 && wb.intraday.resistances.length <= 3, "每侧最多 3 条（图上不糊）",
  `${wb.intraday.supports.length}/${wb.intraday.resistances.length}`);
ok([...wb.intraday.supports, ...wb.intraday.resistances].every((l) => Array.isArray(l.tags) && l.tags.length >= 1 && Number.isFinite(l.distPct)),
  "每条线都带名字（前收/当日低/均价/5分结构高低）和距现价百分比");
ok(Array.isArray(wb.intraday.slots) && wb.intraday.slots.length === 240, "回包带固定一天的 240 个时间槽（前端据此刻度）",
  String(wb.intraday?.slots?.length));
ok(wb.intraday.slots[0] === "09:31" && wb.intraday.slots[239] === "15:00", "时间槽从开盘第一根铺到收盘",
  `${wb.intraday.slots?.[0]}…${wb.intraday.slots?.[239]}`);
ok(Array.isArray(wb.intraday.ticks) && wb.intraday.ticks.length >= 6, "回包带该打的刻度列表", String(wb.intraday?.ticks?.length));
ok(typeof wb.tguard.buyAllowed === "boolean", "闸门标明买侧是否允许");
ok(Array.isArray(wb.tguard.reasons), "闸门带拦阻理由列表");
ok(typeof wb.tguard.advice === "string" && wb.tguard.advice.length > 5, "闸门带一句做法建议");
ok(!("swing" in wb) && !("swingRead" in wb), "回包不再带波段线/波段解读（用户 2026-12-02 要求去掉波段图）",
  `swing=${"swing" in wb} swingRead=${"swingRead" in wb}`);

const d = await get("watch", { code: "sh000001", scale: "240" });
ok(d.status === 200 && d.body.ok === true, "GET watch scale=240 200 ok");
ok(d.body.candles.length >= 60, "日 K ≥ 60 根", String(d.body.candles?.length));
ok(d.body.candles[0].t.length === 10, "日 K 时间字段是日期", d.body.candles?.[0]?.t);
ok(d.body.sources.candle === "daily", "日 K 标源为 daily");
ok(d.body.intraday === null, "日 K 那档没有「日内」概念，intraday 为 null");
ok(d.body.forecast?.mode === "daily", "日 K 回包 forecast.mode=daily", String(d.body.forecast?.mode));
ok(d.body.signals?.mode === "daily", "日 K 回包播报也是 daily 口径", String(d.body.signals?.mode));
ok(d.body.signals?.volume?.ratioBasis === "volumeRatio" || d.body.signals?.volume?.ok === false,
  "日 K 播报量能优先用量比（或明确样本不足）", String(d.body.signals?.volume?.ratioBasis));
ok(d.body.forecast?.horizons.map((h) => h.key).join(",") === "d1,d2,d3", "HTTP 日 K 三档是 d1/d2/d3",
  (d.body.forecast?.horizons ?? []).map((h) => h.key).join(","));
ok((d.body.forecast?.horizons ?? []).every((h) => h.label.includes("天")), "HTTP 日 K 档位文案写「未来 N 天」",
  (d.body.forecast?.horizons ?? []).map((h) => h.label).join("/"));
ok((d.body.forecast?.horizons ?? []).every((h) => h.ok === true || typeof h.reason === "string"),
  "日 K 每档给结论或原因");
ok(wb.forecast?.mode === "intraday" && wb.forecast.horizons.map((h) => h.key).join(",") === "h1,h2,h3",
  "分钟周期三档是 h1/h2/h3", String(wb.forecast?.mode));
ok(wb.forecast?.scale === 5 && wb.forecast.horizons.map((h) => h.minutes).join(",") === "5,10,15",
  "5 分钟图的回包：三档是未来 5/10/15 分钟", `${wb.forecast?.scale}/${(wb.forecast?.horizons ?? []).map((h) => h.minutes).join(",")}`);

// 换周期，三档必须跟着变（这是这次需求的核心）
const hz1 = await get("watch", { code: "sh588940", scale: "1" });
ok(hz1.body.forecast?.horizons.map((h) => h.minutes).join(",") === "1,2,3",
  "1 分钟图回包：三档变未来 1/2/3 分钟", (hz1.body.forecast?.horizons ?? []).map((h) => h.minutes).join(","));
const hz15 = await get("watch", { code: "sh588940", scale: "15" });
ok(hz15.body.forecast?.horizons.map((h) => h.minutes).join(",") === "15,30,45",
  "15 分钟图回包：三档变未来 15/30/45 分钟", (hz15.body.forecast?.horizons ?? []).map((h) => h.minutes).join(","));
ok(hz15.body.forecast.horizons.every((h) => h.bars === 240 || h.bars === 120 || h.bars === 80 || h.ok === false),
  "每档用的是「当前周期」的 K 线聚合（15 分钟 → 240/120/80 根）",
  hz15.body.forecast.horizons.map((h) => h.bars).join(","));

// T 点的档位必须跟着周期变：1 分钟按 1 分钟结构、15 分钟按 15 分钟结构、日 K 按日线结构
const tp1 = await get("watch", { code: "sh600519", scale: "1" });
ok(tp1.body.tpoints?.period?.scale === 1 && tp1.body.tpoints.period.label === "1 分钟结构",
  "1 分钟图：T 点按 1 分钟结构算", JSON.stringify(tp1.body.tpoints?.period));
const tp15 = await get("watch", { code: "sh600519", scale: "15" });
ok(tp15.body.tpoints?.period?.scale === 15 && tp15.body.tpoints.period.label === "15 分钟结构",
  "15 分钟图：T 点按 15 分钟结构算", JSON.stringify(tp15.body.tpoints?.period));
const tpD = await get("watch", { code: "sh600519", scale: "240" });
ok(tpD.body.tpoints?.period?.scale === 240 && tpD.body.tpoints.period.label === "日线结构",
  "日 K：T 点按日线结构算（波段 T 点）", JSON.stringify(tpD.body.tpoints?.period));
ok(tpD.body.tpoints?.period?.intradayLabel === "当日", "日 K：区间文案写「当日」");
// 同一只票、同一时刻：1 分钟档与日线档的 T 点价位不该是同一组数字（否则就是没跟着周期变）
ok(tp1.body.tpoints?.low?.price !== tpD.body.tpoints?.low?.price
  || tp1.body.tpoints?.high?.price !== tpD.body.tpoints?.high?.price,
  "1 分钟档与日线档的 T 点价位不同（确实按周期重算）",
  `${tp1.body.tpoints?.low?.price}/${tp1.body.tpoints?.high?.price} vs ${tpD.body.tpoints?.low?.price}/${tpD.body.tpoints?.high?.price}`);
// 当日区间是「今天的高低点」，不该因为换周期而变
const rg1 = tp1.body.tpoints?.intraday, rgD = tpD.body.tpoints?.intraday;
ok(rg1 && rgD && rg1.high === rgD.high && rg1.low === rgD.low,
  "当日最高/最低与选中周期无关（换周期不该改今天的高低点）",
  `${JSON.stringify(rg1)} vs ${JSON.stringify(rgD)}`);

const m1 = await get("watch", { code: "sz399001", scale: "1" });
ok(m1.status === 200 && m1.body.ok === true, "GET watch 深成 1 分钟 200 ok");
ok(m1.body.name.includes("深证"), "深证成指名称正确", String(m1.body.name));
ok(m1.body.candles.every((b) => String(b.t).includes(":")), "1 分钟 K 线带时分");
ok(m1.body.signals?.flow?.available === false, "指数没有主力资金口径 → 播报明说资金不可用");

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


// ============ 6) 纯函数：日内 T 点（低吸 / 高抛） ============
ok(classifyCode("sh000001", "上证指数") === "index", "分类：sh000001 → index");
ok(classifyCode("sz399997", "中证白酒") === "index", "分类：sz399997 → index（名称兜底也一样）");
ok(classifyCode("sh512690", "酒ETF鹏华") === "etf", "分类：sh512690 → etf");
ok(classifyCode("sz159813", "半导体ETF") === "etf", "分类：sz159813 → etf");
ok(classifyCode("sh600519", "贵州茅台") === "stock", "分类：sh600519 → stock");

// 造一段有支撑压力的分钟线：100 上下摆动，最后落在 100
const tpCloses = [100, 100.4, 99.8, 100.6, 99.9, 101, 100.2, 100.8, 99.7, 100.5,
  101.2, 100.1, 99.6, 100.7, 101.4, 100.3, 99.9, 100.9, 101.1, 100.4,
  99.8, 100.6, 101.3, 100.2, 99.7, 100.8, 101.2, 100.5, 99.9, 100.2];
const tpBars = synth(tpCloses);
const tpPrice = 100.2;
const tpVwap = 100.3;
const tpLv = supportResistance({ bars: tpBars, dailyBars: [], vwap: tpVwap, price: tpPrice });
const tp = buildTPoints({
  m5Bars: tpBars, dailyBars: [], price: tpPrice, vwap: tpVwap,
  supports: tpLv.supports, resistances: tpLv.resistances, atr: 0.4, kind: "stock",
});
ok(tp.ok === true, "buildTPoints 正常出结果");
ok(tp.low.price < tpPrice && tp.high.price > tpPrice, "低吸点在现价下方、高抛点在上方",
  `${tp.low.price} / ${tpPrice} / ${tp.high.price}`);
ok(tp.low.zone[0] < tp.low.price && tp.low.zone[1] > tp.low.price, "低吸区间包住低吸价");
ok(tp.high.zone[0] < tp.high.price && tp.high.zone[1] > tp.high.price, "高抛区间包住高抛价");
ok(tp.low.zone[0] < tp.low.zone[1] && tp.high.zone[0] < tp.high.zone[1], "区间两端不会重合");
ok(near(tp.spreadPct, ((tp.high.price - tp.low.price) / tpPrice) * 100, 0.02), "价差 % 与两端价位自洽",
  `${tp.spreadPct}`);
ok(tp.costPct === 0.16, "个股双边成本口径 0.16%", String(tp.costPct));
ok(near(tp.costRatio, tp.spreadPct / tp.costPct, 0.05), "成本倍数 = 价差 / 成本", String(tp.costRatio));
ok(["good", "ok", "thin"].includes(tp.grade), "grade 取值合法", tp.grade);
ok(tp.low.distPct < 0 && tp.high.distPct > 0, "距现价方向标注正确");
ok(typeof tp.advice === "string" && tp.advice.length > 20, "给出中文建议");
ok(tp.note.includes("T+1"), "提示 A 股 T+1（做 T 只能用底仓）");
ok(tp.intraday && tp.intraday.high > tp.intraday.low, "今日区间有效");
ok(tp.intraday.posPct >= 0 && tp.intraday.posPct <= 100, "现价在今日区间的百分位落在 0~100", String(tp.intraday.posPct));

// 指数：不能直接交易，建议里要指向 ETF
const tpIdx = buildTPoints({
  m5Bars: tpBars, price: tpPrice, vwap: tpVwap,
  supports: tpLv.supports, resistances: tpLv.resistances, atr: 0.4, kind: "index",
});
ok(tpIdx.tradeable === false, "指数 T 点标注不可直接交易");
ok(tpIdx.advice.includes("ETF"), "指数建议里提示用 ETF / 成分股");

// 贴着现价的档位不采用（< 0.15% 没有做 T 的意义）
const tpNear = buildTPoints({
  m5Bars: tpBars, price: 100, atr: 0,
  supports: [{ price: 99.99, hits: 1, tags: ["分钟前低"] }],
  resistances: [{ price: 100.01, hits: 1, tags: ["分钟前高"] }],
  kind: "stock",
});
ok(tpNear.low.from === "atr" && tpNear.high.from === "atr", "贴着现价(<0.15%)的档位不当 T 点");

// 太远的档位（±3% 外）也不用
const tpFar = buildTPoints({
  m5Bars: tpBars, price: 100, atr: 0.5,
  supports: [{ price: 90, hits: 1, tags: ["60 日前低"] }],
  resistances: [{ price: 112, hits: 1, tags: ["60 日前高"] }],
  kind: "stock",
});
ok(tpFar.low.from === "atr" && tpFar.high.from === "atr", "超出 ±3% 的档位不当日内 T 点");
ok(tpFar.low.price < 100 && tpFar.high.price > 100, "ATR 兜底价位仍然分列两侧");

// 没有档位也能出结果（ATR 兜底）
const tpEmpty = buildTPoints({ m5Bars: tpBars, price: 100, supports: [], resistances: [], atr: 2, kind: "stock" });
ok(tpEmpty.ok === true && tpEmpty.low.from === "atr" && tpEmpty.high.from === "atr", "无档位时用 ATR 兜底");
ok(tpEmpty.spreadPct > 0 && tpEmpty.grade === "good", "ATR 兜底价差足够宽", `${tpEmpty.spreadPct}%`);

// 场外基金成本口径高，同样价差应该判「不值得做」
const tpFund = buildTPoints({
  m5Bars: tpBars, price: 100, atr: 0.15,
  supports: [{ price: 99.6, hits: 1, tags: ["分钟前低"] }],
  resistances: [{ price: 100.4, hits: 1, tags: ["分钟前高"] }],
  kind: "fund",
});
ok(tpFund.grade === "thin", "成本 1% 的场外基金判为太窄别折腾", `${tpFund.spreadPct}% / ${tpFund.costRatio}`);

ok(buildTPoints({ price: null }).ok === false, "没有现价时返回 ok:false 而不是瞎算");
ok(buildTPoints({ price: 100, scale: 1 }).period?.label === "1 分钟结构"
  && buildTPoints({ price: 100, scale: 240 }).period?.label === "日线结构",
  "纯函数：period 跟着 scale 变（1 分钟 / 日线）");
ok(buildTPoints({ price: 100 }).period?.scale === 5, "纯函数：不传 scale 默认按 5 分钟");

// 今日最低已经探过这一档 → touched（T 点是从现价推出来的，不能靠「现价穿过自己」判断）
const mkBar = (t, c, hi, lo) => ({ t, open: c, close: c, high: hi, low: lo, volume: 1000, amount: null });
const deepBars = [
  ...Array.from({ length: 12 }, (_, i) => mkBar(`2026-11-26 10:${String(i).padStart(2, "0")}`, 100.5, 100.9, 100.2)),
  mkBar("2026-11-26 10:12", 98.6, 99, 98.1),
  ...Array.from({ length: 8 }, (_, i) => mkBar(`2026-11-26 10:${String(13 + i).padStart(2, "0")}`, 99.6, 100.1, 99.2)),
];
const tpTouched = buildTPoints({
  m5Bars: deepBars, price: 99.6, atr: 0.5,
  supports: [{ price: 98.6, hits: 3, tags: ["分钟前低", "布林下轨"] }],
  resistances: [{ price: 101.2, hits: 2, tags: ["分钟前高"] }],
  kind: "stock",
});
ok(tpTouched.low.state === "touched", "今日最低探过低吸点 → state=touched", tpTouched.low.state);
ok(tpTouched.state === "touched_low", "整体状态标成 touched_low", tpTouched.state);
ok(tpTouched.low.basis.includes("前低") && !tpTouched.low.basis.includes("前高"), "低吸依据只挑低位类标签",
  String(tpTouched.low.basis));
ok(tpTouched.high.basis.includes("前高"), "高抛依据挑高位类标签", String(tpTouched.high.basis));
ok(tpTouched.advice.includes("今日最低"), "已触及低吸点时建议提到今日最低", tpTouched.advice.slice(0, 30));

// 今日最高已摸过高抛点 → touched_high
const tpHigh = buildTPoints({
  m5Bars: deepBars.map((b) => ({ ...b })).concat([mkBar("2026-11-26 10:30", 100, 101.6, 99.8)]),
  price: 100, atr: 0.5,
  supports: [{ price: 98, hits: 2, tags: ["分钟前低"] }],
  resistances: [{ price: 101.2, hits: 2, tags: ["分钟前高"] }],
  kind: "stock",
});
ok(tpHigh.high.state === "touched" && tpHigh.state === "touched_high", "今日最高摸过高抛点 → touched_high",
  `${tpHigh.high.state} / ${tpHigh.state}`);

// ============ 7) HTTP：watch 响应里的 tpoints ============
const tw = await get("watch", { code: "sh000001", scale: "5" });
const tt = tw.body.tpoints;
ok(!!tt && tt.ok === true, "watch 响应带 tpoints");
ok(tt.kind === "index" && tt.tradeable === false, "上证指数 T 点：不可直接交易");
ok(tt.low.price < tw.body.quote.price && tt.high.price > tw.body.quote.price, "上证：低吸 < 现价 < 高抛",
  `${tt.low.price} / ${tw.body.quote.price} / ${tt.high.price}`);
ok(tt.spreadPct > 0 && tt.spreadPct < 6, "上证：价差量级合理", `${tt.spreadPct}%`);
ok(Array.isArray(tt.low.zone) && tt.low.zone.length === 2, "上证：低吸区间是二元数组");
ok(typeof tt.advice === "string" && tt.advice.length > 20, "上证：有中文建议");
// T 点也跟着选中周期走（用户 2026-12-03 要求「日内 T 点也随选择的 K 线时间推测」）
ok(tt.period?.scale === 5 && tt.period?.label === "5 分钟结构", "5 分钟图：T 点按 5 分钟结构算",
  JSON.stringify(tt.period));
ok(typeof tt.note === "string" && tt.note.includes("5 分钟结构"), "T 点口径写明是哪个周期", String(tt.note).slice(0, 60));
ok(tt.note.includes("T+1"), "上证：带 T+1 提示");

const twStock = await get("watch", { code: "sh600519", scale: "5" });
ok(twStock.body.tpoints.kind === "stock" && twStock.body.tpoints.tradeable === true, "茅台：个股 T 点可交易");
ok(twStock.body.tpoints.costPct === 0.16, "茅台：成本口径 0.16%", String(twStock.body.tpoints.costPct));

const twEtf = await get("watch", { code: "sh512690", scale: "5" });
ok(twEtf.body.tpoints.kind === "etf" && twEtf.body.tpoints.costPct === 0.06, "酒ETF：ETF 成本口径 0.06%",
  String(twEtf.body.tpoints.costPct));
ok(twEtf.body.tpoints.low.price < twEtf.body.quote.price, "酒ETF：低吸点在现价下方");


// ============ 8) 场外基金：净值折线 + 明确不给 T 点 ============
const fw = await get("watch", { code: "f110022", scale: "5" });
ok(fw.status === 200 && fw.body.ok === true, "GET watch 场外基金 200 ok");
ok(fw.body.kind === "fund" && fw.body.lineMode === true, "场外基金走净值折线模式（没有开高低可画蜡烛）");
ok((fw.body.candles ?? []).length > 60, "基金日线有 60+ 个净值点", String((fw.body.candles ?? []).length));
ok(/^\d{4}-\d{2}-\d{2}$/.test(fw.body.candles?.[0]?.t ?? ""), "基金时间轴是日期而不是分钟", String(fw.body.candles?.[0]?.t));
const fwLast = fw.body.candles?.[fw.body.candles.length - 1];
ok(near(fwLast?.close, fw.body.quote?.price, 0.01), "净值快照 = 最后一根净值",
  `${fwLast?.close} / ${fw.body.quote?.price}`);
ok(fw.body.tpoints?.ok === false && String(fw.body.tpoints?.reason ?? "").includes("T+1"),
  "场外基金不给 T 点，并说明份额 T+1 确认", String(fw.body.tpoints?.reason));
ok((fw.body.forecast?.horizons ?? []).length === 0, "场外基金没有分钟级方向评分");
ok(fw.body.quote?.volumeRatio === null && fw.body.quote?.amount === null, "基金快照没有量比/成交额（不编）");
ok(fw.body.intraday === null, "场外基金没有分时（只有每日净值），intraday 为 null");
ok(String(fw.body.name ?? "").length > 0, "基金名称取到了", String(fw.body.name));

const badFund = await get("watch", { code: "f12345", scale: "5" });
ok(badFund.status === 400 && badFund.body.error === "invalid_code", "非法基金代码 400", String(badFund.status));

// 交易所标的也要带 payload.kind（前端靠它决定蜡烛/折线、要不要显示分钟评分）
const idxKind = await get("watch", { code: "sh000001", scale: "5" });
ok(idxKind.body.kind === "index", "上证 payload.kind = index", String(idxKind.body.kind));
const stockKind = await get("watch", { code: "sh600519", scale: "5" });
ok(stockKind.body.kind === "stock", "个股 payload.kind = stock", String(stockKind.body.kind));

// ============ 9) trades 带 position_code（图上买卖点靠它对齐 K 线） ============
const post = async (action, body) => {
  const r = await fetch(`${B}?action=${action}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const u9 = await post("create_user", { name: `T点标注${Date.now()}` });
ok(u9.status === 200 && u9.body.ok === true, "create_user 建测试用户", JSON.stringify(u9.body).slice(0, 80));
const uid9 = u9.body.user?.id;
const pos9 = await post("add_position", {
  user_id: uid9, code: "sh510300", asset_type: "etf",
  quantity: "1000", cost_price: "3.8", opened_date: "2026-08-01",
});
ok(pos9.body.ok === true, "add_position 建 ETF 持仓", JSON.stringify(pos9.body).slice(0, 80));
const tr9 = await get("trades", { user_id: uid9 });
const rows9 = tr9.body.trades ?? [];
ok(tr9.body.ok === true && rows9.length === 1, "建仓自动生成一条买入流水", String(rows9.length));
ok(rows9[0]?.position_code === "sh510300", "trades 带 position_code（图上的买卖点靠它对齐）",
  String(rows9[0]?.position_code));
ok(rows9[0]?.side === "buy" && Number(rows9[0]?.price) > 0, "流水方向与价格齐备");


// ============ 10) 1 分钟：够拼出一个完整交易日（前端只画当天） ============
const m1x = await get("watch", { code: "sh000001", scale: "1" });
ok((m1x.body.candles ?? []).length >= 200, "1 分钟返回 >= 200 根（够覆盖一个交易日 240 分钟）",
  String((m1x.body.candles ?? []).length));
ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(m1x.body.candles?.[0]?.t ?? ""), "1 分钟的 t 带日期+时刻",
  String(m1x.body.candles?.[0]?.t));
const m1lastX = String(m1x.body.candles?.[m1x.body.candles.length - 1]?.t ?? "").slice(0, 10);
const m1ofDayX = (m1x.body.candles ?? []).filter((b) => String(b.t).slice(0, 10) === m1lastX);
ok(m1ofDayX.length >= 1 && m1ofDayX.length <= 240, "最后一天的分时不超过 240 根", String(m1ofDayX.length));
ok(m1ofDayX[m1ofDayX.length - 1].t === m1x.body.candles[m1x.body.candles.length - 1].t, "最后一天的分时在末尾（尾部切片对齐）");
ok(m1x.body.intraday && Array.isArray(m1x.body.intraday.supports), "1 分钟（分时）档也带压力/支撑");
{
  // 只取 240 根时盘中下午会把早盘挤掉（时间轴从 10:00 起）—— 现在取 400 根，下午也该有早盘。
  const nowHM = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(11, 16);
  const firstHM = String(m1ofDayX[0]?.t ?? "").slice(11, 16);
  if (m1ofDayX.length && nowHM > "13:00" && nowHM < "15:10") {
    ok(firstHM <= "10:00", "下午跑时分时仍有早盘（不是从 10:00 之后才开始）", `首根 ${firstHM}`);
  }
}
// distPct 会四舍五入到 2 位：贴着现价的那条可能舍成 -0（Number(-0) < 0 为 false），所以用 ≤ 0
ok((m1x.body.intraday?.supports ?? []).every((l) => Number(l.price) > 0 && Number(l.distPct) <= 0),
  "分时支撑：价格为正、距现价不为正", JSON.stringify((m1x.body.intraday?.supports ?? []).map((l) => l.distPct)));
ok([...(m1x.body.intraday?.supports ?? [])].every((l, i, arr) => i === 0 || arr[i - 1].distPct >= l.distPct),
  "分时支撑按离现价由近到远排（先看最近那条）");

// ============ 11) 自选（看盘 ☆ 写入的就是 settings.watchlist） ============
const u11 = await post("create_user", { name: `自选${Date.now()}` });
const uid11 = u11.body.user.id;
await post("set_settings", {
  user_id: uid11,
  data: { watchlist: [{ code: "sh600519", name: "贵州茅台" }, { code: "510300", name: "无前缀" }, { code: "f110022", name: "场外基金" }] },
});
const st11 = await get("settings", { user_id: uid11 });
const wl11 = st11.body.settings?.watchlist ?? [];
// M21 起自选允许场外基金代码（f + 6 位）：找机会「我的基金」要靠它；没有 sh/sz/bj 或 f 前缀的裸代码仍然丢
ok(wl11.length === 2 && wl11[0].code === "sh600519" && wl11[1].code === "f110022",
  "自选收场内代码与场外基金代码（裸数字仍被丢）", JSON.stringify(wl11));

const many11 = Array.from({ length: 25 }, (_, i) => ({ code: `sh6000${String(i).padStart(2, "0")}`, name: `t${i}` }));
await post("set_settings", { user_id: uid11, data: { watchlist: many11 } });
const st11b = await get("settings", { user_id: uid11 });
ok((st11b.body.settings?.watchlist ?? []).length === 20, "自选最多 20 只（超出截断）",
  String((st11b.body.settings?.watchlist ?? []).length));

// 前端是「读整份 settings → 改 watchlist → 整份写回」，这里验证这个策略不会丢别的字段
await post("set_settings", { user_id: uid11, data: { targetGoldPct: 12, watchlist: [{ code: "sh510300", name: "300ETF" }] } });
const st11c = await get("settings", { user_id: uid11 });
ok(st11c.body.settings?.targetGoldPct === 12 && st11c.body.settings?.watchlist?.[0]?.code === "sh510300",
  "整份写回时 watchlist 与其它设置共存", JSON.stringify(st11c.body.settings));


// ============ M32：T 点锚定（用户「日内 T 点一直在变，价格接近低点低点就更低，一直买不到」）============
// 构造一组固定的支撑/压力与行情，专门验「锁定 / 失效重算 / 留痕 / 反复跌破劝退」
const PIN_ARGS = {
  periodBars: [], m5Bars: [], dailyBars: [],
  price: 100, vwap: 100,
  supports: [{ price: 98.5, tag: "前低", hits: 3 }, { price: 97.2, tag: "下轨", hits: 2 }],
  resistances: [{ price: 101.8, tag: "前高", hits: 3 }, { price: 103, tag: "上轨", hits: 2 }],
  atr: 1.2, kind: "stock", scale: 5, dayKey: "2026-12-04",
};
const fresh = buildTPoints(PIN_ARGS);
ok(fresh.ok && fresh.pin.status === "new", "锚定：第一次算出来是 new（今天首次锁定）", JSON.stringify(fresh.pin?.status));
ok(fresh.pin.breaks === 0 && fresh.pin.revision === null, "锚定：new 时没有修订也没有跌破次数");
ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(fresh.pin.lockedAt ?? ""), "锚定：lockedAt 是北京时间字符串",
  String(fresh.pin.lockedAt));
ok(cnTimeStamp(Date.UTC(2026, 11, 4, 2, 54, 16)) === "2026-12-04 10:54:16", "锚定：cnTimeStamp 按北京时间（UTC+8）",
  cnTimeStamp(Date.UTC(2026, 11, 4, 2, 54, 16)));

// 价格从 100 跌到 99.4（档位没走穿）→ 仍用锁定档位，价位不能跟着往下挪
const pinned = { date: "2026-12-04", at: "2026-12-04 09:35:02", low: fresh.low.price, high: fresh.high.price,
  breaks: 0, revisions: [] };
const pinNear = buildTPoints({ ...PIN_ARGS, price: 99.4, pin: pinned });
ok(pinNear.pin.status === "locked", "锚定：价格靠近但没走穿 → locked", pinNear.pin.status);
ok(pinNear.low.price === fresh.low.price && pinNear.high.price === fresh.high.price,
  "锚定：locked 时价格与首次锁定完全一致（不漂移）",
  `${pinNear.low.price}/${fresh.low.price} ${pinNear.high.price}/${fresh.high.price}`);
ok(pinNear.low.from === "pin" && /沿用今天 09:35 锁定/.test(String(pinNear.low.basis)), "锚定：标出这是锁定档位",
  String(pinNear.low.basis));
ok(/锁定/.test(String(pinNear.advice)) && /不随现价往下挪/.test(String(pinNear.advice)), "锚定：建议里说明价位不随现价下移",
  String(pinNear.advice).slice(0, 80));
const spreadPinned = Math.round(((pinNear.high.price - pinNear.low.price) / 99.4) * 10000) / 100;
ok(Math.abs(Number(pinNear.spreadPct) - spreadPinned) < 0.011, "锚定：价差/评级按锁定档位与现价重算",
  `${pinNear.spreadPct} vs ${spreadPinned}`);

// 价格真跌穿（-0.3% 以上）→ 重算，且写明原因是「跌破」
const pinBelow = buildTPoints({ ...PIN_ARGS, price: Number((pinned.low * 0.99).toFixed(2)), pin: pinned });
ok(pinBelow.pin.status === "revised", "锚定：价格走穿低吸档 → revised", pinBelow.pin.status);
ok(pinBelow.pin.breaks === 1, "锚定：跌破次数 +1", String(pinBelow.pin.breaks));
ok(/跌破低吸档/.test(String(pinBelow.pin.revision?.reason)), "锚定：修订原因写「跌破低吸档」",
  String(pinBelow.pin.revision?.reason).slice(0, 60));
ok(pinBelow.pin.revision.from.low === pinned.low, "锚定：修订记录里留着旧档位（可回查）");
ok(pinBelow.low.price <= pinned.low, "锚定：重算后的低吸档不高于旧档位", `${pinBelow.low.price} vs ${pinned.low}`);
ok(/重算/.test(String(pinBelow.advice)), "锚定：建议里说明档位刚重算", String(pinBelow.advice).slice(0, 80));

// 价格突破高抛档 → 同样重算，原因写「突破」
const pinAbove = buildTPoints({ ...PIN_ARGS, price: Number((pinned.high * 1.01).toFixed(2)), pin: pinned });
ok(pinAbove.pin.status === "revised" && /突破高抛档/.test(String(pinAbove.pin.revision?.reason)),
  "锚定：突破高抛档也重算并写明原因", String(pinAbove.pin.revision?.reason).slice(0, 50));

// 昨天的锁定不算今天：换了日期就重新锁定
const pinStale = buildTPoints({ ...PIN_ARGS, pin: { ...pinned, date: "2026-12-03" } });
ok(pinStale.pin.status === "new", "锚定：跨日重新锁定（昨天的档位不沿用）", pinStale.pin.status);

// 一天被跌破 3 次 → 劝退：不是震荡就别接
const pinGiven = buildTPoints({ ...PIN_ARGS, price: Number((pinned.low * 0.99).toFixed(2)),
  pin: { ...pinned, breaks: TPIN_CONFIG.giveUpBreaks - 1 } });
ok(pinGiven.pin.giveUp === true && pinGiven.pin.breaks >= TPIN_CONFIG.giveUpBreaks, "锚定：跌破 3 次判定单边下跌",
  `${pinGiven.pin.breaks}/${pinGiven.pin.giveUp}`);
ok(/单边下跌/.test(String(pinGiven.advice)) && /别接/.test(String(pinGiven.advice)), "锚定：劝退文案说清「单边下跌、今天别接」",
  String(pinGiven.advice).slice(0, 80));
ok(TPIN_CONFIG.breakPct === 0.3 && TPIN_CONFIG.giveUpBreaks === 3, "锚定：阈值写死 0.3% / 3 次");

// 没有 pin（老数据 / 场外基金）照常工作
const pinNone = buildTPoints({ ...PIN_ARGS, pin: null });
ok(pinNone.ok && pinNone.pin.status === "new", "锚定：没有 pin 也能算（等价于今天首次锁定）");
ok(pinNone.high.price === fresh.high.price, "锚定：没有 pin 时与纯函数结果一致");

// HTTP：线上 watch 返回里带 pin，且同一只票短时间内价位不漂移
const uPin = await post("create_user", { name: `锚定${Date.now()}` });
const uidPin = uPin.body.user.id;
await get("watch", { code: "sh600519", scale: 5, user_id: uidPin });
const w1 = (await get("watch", { code: "sh600519", scale: 5, user_id: uidPin })).body;
const w2 = (await get("watch", { code: "sh600519", scale: 5, user_id: uidPin })).body;
ok(["new", "locked", "revised"].includes(w2.tpoints?.pin?.status), "HTTP：watch 带 pin.status", String(w2.tpoints?.pin?.status));
ok(w1.tpoints?.low?.price === w2.tpoints?.low?.price, "HTTP：连续两次刷新低吸档不漂移",
  `${w1.tpoints?.low?.price} vs ${w2.tpoints?.low?.price}`);
ok(Array.isArray(w2.tpoints?.pin?.history), "HTTP：pin.history 是数组");
ok(w2.tpoints?.pin?.date === new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10),
  "HTTP：pin.date 是北京时间今天", String(w2.tpoints?.pin?.date));


// ============ 36) M34：分档触及（「重算也保留上一档，触及按每档自己的生效期算」）============
// 用户 2026-12-10：「虽然价格重新计算了，但是最好还是保留上一次的结果，重新设定有没有触及到上下点」
const segBars = [
  { t: "2026-12-10 09:35", high: 103, low: 101.5 },
  { t: "2026-12-10 11:10", high: 102, low: 101.0 },
  { t: "2026-12-10 11:22", high: 101.2, low: 99.8 },  // 跌破 100
  { t: "2026-12-10 11:40", high: 104.5, low: 100.4 }, // 摸到 104
];
const touchSeg = tPointTouches({ bars: segBars, from: "2026-12-10 11:10", low: 100, high: 104 });
ok(touchSeg.ok && touchSeg.bars === 3, "分档触及：只看起算之后的 K 线（11:10 起 3 根）", String(touchSeg.bars));
ok(touchSeg.lowTouchedAt === "2026-12-10 11:22", "分档触及：低吸第一次触及的时间", String(touchSeg.lowTouchedAt));
ok(touchSeg.highTouchedAt === "2026-12-10 11:40", "分档触及：高抛第一次触及的时间", String(touchSeg.highTouchedAt));
ok(touchSeg.lowSeen === 99.8 && touchSeg.highSeen === 104.5, "分档触及：起算后的最低/最高",
  `${touchSeg.lowSeen}/${touchSeg.highSeen}`);
const touchBefore = tPointTouches({ bars: segBars, from: "2026-12-10 11:10", low: 99, high: 105 });
ok(touchBefore.lowTouchedAt === null && touchBefore.highTouchedAt === null, "分档触及：没到就是 null（不是 0 不是 false）");
const touchEarly = tPointTouches({ bars: segBars, from: "2026-12-10 09:35", to: "2026-12-10 10:00", low: 99, high: 105 });
ok(touchEarly.bars === 1 && touchEarly.lowTouchedAt === null, "分档触及：区间上界也生效（只统计窗口内）",
  `${touchEarly.bars}/${touchEarly.lowTouchedAt}`);
ok(tPointTouches({ bars: [], from: null, low: 1, high: 2 }).ok === false, "分档触及：没有 K 线时 ok=false");

// 起算之前的低点不能算「这一档已触及」
const SEG_ARGS = {
  m5Bars: segBars, price: 100.5, atr: 0.6, kind: "stock", scale: 5, dayKey: "2026-12-10",
  supports: [{ price: 100, hits: 3, tags: ["分钟前低"] }],
  resistances: [{ price: 104, hits: 2, tags: ["分钟前高"] }],
};
const segPin = { date: "2026-12-10", at: "2026-12-10 11:10:03", low: 100, high: 104, breaks: 0, revisions: [],
  seg: { at: "2026-12-10 11:10", low: 100, high: 104, hitLowAt: null, hitHighAt: null } };
const segTp = buildTPoints({ ...SEG_ARGS, pin: segPin, now: Date.UTC(2026, 11, 10, 3, 45) });
ok(segTp.pin.seg?.at === "2026-12-10 11:10", "分档触及：seg 起算时间是这一档的锁定时间", String(segTp.pin.seg?.at));
ok(segTp.pin.seg?.hitLowAt === "2026-12-10 11:22", "分档触及：锁定价 100 在 11:22 才被跌破（旧档的 09:35 不算）",
  String(segTp.pin.seg?.hitLowAt));
ok(segTp.pin.seg?.hitHighAt === "2026-12-10 11:40", "分档触及：高抛 104 在 11:40 被摸到",
  String(segTp.pin.seg?.hitHighAt));
ok(/这一档从 11:10 起算/.test(String(segTp.advice)) && /已触及/.test(String(segTp.advice)),
  "分档触及：建议里写明「这一档从几点起算、触及没有」", String(segTp.advice).slice(-70));

// 存下来的触及时间优先：即使现在翻不到那根 K 线，也不能把「已触及」抹掉
const keepTp = buildTPoints({ ...SEG_ARGS, m5Bars: [], pin: { ...segPin, seg: { ...segPin.seg, hitLowAt: "2026-12-10 11:22" } },
  now: Date.UTC(2026, 11, 10, 3, 45) });
ok(keepTp.pin.seg?.hitLowAt === "2026-12-10 11:22", "分档触及：已记录的触及时间不会因为取不到 K 线而丢",
  String(keepTp.pin.seg?.hitLowAt));

// 重算之后：上一档的结果保留在 pin.prev（含它自己的触及情况）
const revBar = { t: "2026-12-10 11:40", high: 104.5, low: 100.4 };
const prevSeg = { at: "2026-12-10 09:35", low: 101, high: 103, hitLowAt: "2026-12-10 10:02", hitHighAt: null,
  lowSeen: 100.2, highSeen: 103.4 };
const revisedPin = {
  date: "2026-12-10", at: "2026-12-10 09:35:02", low: 101, high: 103, breaks: 0,
  seg: prevSeg,
  revisions: [{ at: "2026-12-10 11:38:11", reason: "价格跌破低吸档 101.00（现价 100.40），下方支撑重算",
    from: { low: 101, high: 103 }, to: { low: 100, high: 104 }, seg: { ...prevSeg } }],
};
const afterRev = buildTPoints({ ...SEG_ARGS, m5Bars: [revBar], price: 100.3, pin: revisedPin, now: Date.UTC(2026, 11, 10, 3, 45) });
ok(afterRev.pin.prev?.low === 101 && afterRev.pin.prev?.high === 103, "上一档保留：旧的低吸/高抛都在",
  `${afterRev.pin.prev?.low}/${afterRev.pin.prev?.high}`);
ok(afterRev.pin.prev?.hitLowAt === "2026-12-10 10:02" && afterRev.pin.prev?.hitHighAt === null,
  "上一档保留：旧档自己的触及情况一起留下来（低吸触及、高抛没到）",
  `${afterRev.pin.prev?.hitLowAt}/${afterRev.pin.prev?.hitHighAt}`);
ok(/跌破低吸档/.test(String(afterRev.pin.prev?.reason)), "上一档保留：为什么重算也留着", String(afterRev.pin.prev?.reason).slice(0, 40));
ok(afterRev.pin.status === "new" || afterRev.pin.status === "revised" || afterRev.pin.status === "locked",
  "上一档保留：状态仍是三选一", afterRev.pin.status);
ok(afterRev.pin.seg && afterRev.pin.seg.at !== afterRev.pin.prev.at, "上一档保留：新一档的起算时间与旧档不同",
  `${afterRev.pin.seg?.at} vs ${afterRev.pin.prev.at}`);
// 没有 prev（今天还没重算过）→ 字段为 null，页面不渲染那块
ok(fresh.pin.prev === null || fresh.pin.prev === undefined, "上一档保留：没重算过时 prev 是 null", JSON.stringify(fresh.pin.prev));
// 今天第一次锁定也要有 seg（页面要显示「这一档从 HH:mm 起算」）
ok(fresh.pin.seg && typeof fresh.pin.seg.at === "string" && fresh.pin.seg.hitLowAt === null,
  "分档触及：首次锁定就有 seg，且尚未触及", JSON.stringify(fresh.pin.seg));

// HTTP：线上 watch 也带 seg（老 pin 也会补上）
const uidSeg = (await post("create_user", { name: `分档${Date.now()}` })).body.user.id;
await get("watch", { code: "sh600519", scale: 5, user_id: uidSeg });
const segBody = (await get("watch", { code: "sh600519", scale: 5, user_id: uidSeg })).body.tpoints;
ok(segBody?.pin?.seg && typeof segBody.pin.seg.at === "string", "HTTP：tpoints.pin.seg 存在", JSON.stringify(segBody?.pin?.seg).slice(0, 120));
ok(Number(segBody.pin.seg.low) === Number(segBody.low?.price) && Number(segBody.pin.seg.low) > 0,
  "HTTP：seg 的低吸价就是当前生效的这一档（和 low.price 一致）",
  `${segBody?.pin?.seg?.low} vs ${segBody?.low?.price}`);
ok("hitLowAt" in segBody.pin.seg && "hitHighAt" in segBody.pin.seg, "HTTP：seg 明确给出两侧触及（null 表示没到）");
ok(segBody.pin.prev === null || (segBody.pin.prev && typeof segBody.pin.prev.at === "string"),
  "HTTP：prev 要么 null，要么是被保留的上一档", JSON.stringify(segBody?.pin?.prev).slice(0, 80));


// ============ 37) M35：分时线要连续（冷门标的的空白分钟用前一笔价补齐）============
// 用户 2026-12-10：「sh589490 这个的分时图，跟啥似的，咋不连续呢」——那只 ETF 当天只有 100 多根有成交的分钟
const fillSlots = intradaySlots().slots;
ok(fillSlots.length === 240 && fillSlots[0] === "09:31" && fillSlots[120] === "13:01" && fillSlots[239] === "15:00",
  "分时槽：240 格，09:31 起、13:01 跨午休、15:00 收", `${fillSlots.length}/${fillSlots[0]}/${fillSlots[120]}/${fillSlots[239]}`);
const thinBars = [
  { t: "2026-12-10 09:31", close: 0.66 },
  { t: "2026-12-10 09:35", close: 0.665 },
  { t: "2026-12-10 09:36", close: 0.664 },
  { t: "2026-12-10 13:05", close: 0.67 },
];
const thin = fillIntradayCloses({ bars: thinBars, slots: fillSlots });
ok(thin.realBars === 4 && thin.filled === 121, "分时补齐：4 根真 bar、中间 121 个空槽被补上",
  `real=${thin.realBars} filled=${thin.filled}`);
ok(thin.closes.length === 240, "分时补齐：闭合序列长度 = 槽数（前端按槽位画）", String(thin.closes.length));
ok(thin.closes[0] === 0.66 && thin.closes[1] === 0.66 && thin.closes[2] === 0.66,
  "分时补齐：空槽沿用前一笔收盘价（不是 0、不是 null）", String(thin.closes.slice(0, 3)));
ok(thin.closes[4] === 0.665 && thin.closes[5] === 0.664, "分时补齐：真 bar 的价格不被覆盖",
  `${thin.closes[4]}/${thin.closes[5]}`);
ok(thin.closes[124] === 0.67 && thin.closes[125] === null,
  "分时补齐：不往未来延伸（最后一根之后仍是空）", `${thin.closes[124]}/${thin.closes[125]}`);
ok(thin.closes[120] === 0.664, "分时补齐：跨午休也连着（11:30 的价接到 13:01）", String(thin.closes[120]));
const holes = thin.closes.slice(thin.firstIdx, thin.lastIdx + 1).filter((v) => v == null).length;
ok(holes === 0, "分时补齐：首尾之间一个洞都没有", String(holes));
const crossDay = fillIntradayCloses({ bars: [...thinBars, { t: "2026-12-09 14:00", close: 9.9 }], slots: fillSlots });
ok(crossDay.closes.every((v) => v !== 9.9) && crossDay.realBars === 4, "分时补齐：前一天的 bar 丢掉，不混进今天",
  `real=${crossDay.realBars}`);
const noBars = fillIntradayCloses({ bars: [], slots: fillSlots });
ok(noBars.filled === 0 && noBars.realBars === 0 && noBars.closes.every((v) => v === null),
  "分时补齐：没有 bar 时不编数据（全 null）");
const fullBars = fillSlots.map((hm, i) => ({ t: `2026-12-10 ${hm}`, close: 1 + i / 1000 }));
const full = fillIntradayCloses({ bars: fullBars, slots: fillSlots });
ok(full.filled === 0 && full.realBars === 240, "分时补齐：本来就满的标的（茅台这种）一根都不补",
  `filled=${full.filled} real=${full.realBars}`);

// HTTP：字段真的上了接口
const thinHTTP = await get("watch", { code: "sh589490", scale: "1" });
const ti = thinHTTP.body.intraday ?? {};
const tiCloses = ti.closes ?? [];
ok(Array.isArray(tiCloses) && tiCloses.length === (ti.slots ?? []).length && tiCloses.length === 240,
  "HTTP：intraday.closes 与 slots 对齐（240 格）", `${tiCloses.length}/${(ti.slots ?? []).length}`);
const tiNN = tiCloses.map((v, i) => (v == null ? -1 : i)).filter((i) => i >= 0);
const tiHoles = tiCloses.slice(tiNN[0], tiNN[tiNN.length - 1] + 1).filter((v) => v == null).length;
ok(tiNN.length > 0 && tiHoles === 0, "HTTP：分时线首尾之间没有空洞（这就是「连续」的意思）",
  `首尾 ${tiNN[0]}..${tiNN[tiNN.length - 1]} 洞 ${tiHoles}`);
ok(Number.isFinite(ti.realBars) && ti.realBars > 0 && Number.isFinite(ti.filled) && ti.filled >= 0,
  "HTTP：realBars / filled 都给出来（脚注说明补了几根）", `real=${ti.realBars} filled=${ti.filled}`);
const maotaiHTTP = await get("watch", { code: "sh600519", scale: "1" });
// 茅台这种流动性好的票基本不缺分钟；收盘后 14:58 / 14:59 没有连续竞价成交（15:00 那根就是收盘价），
// 所以收盘后会补 2 根 —— 不能写死 === 0，否则上午跑绿、收盘后跑红（2026-12-22 踩过）。
ok((maotaiHTTP.body.intraday?.filled ?? 0) <= 3, "HTTP：流动性好的票基本不用补（filled ≤ 3）",
  String(maotaiHTTP.body.intraday?.filled));

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
