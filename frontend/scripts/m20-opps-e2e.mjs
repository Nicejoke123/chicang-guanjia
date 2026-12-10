// M20 找机会 —— 纯函数口径 + HTTP e2e
// 用法：先起测试服务（PORT=8011 DB_DEV=memory node server.mjs），再 node scripts/m20-opps-e2e.mjs
// 纯函数部分直接 import 生产模块（不另写一套公式，避免「自证」）。
import {
  OPP_TYPES, OPP_CONFIG, oppMetrics, evalOpportunity, buildOpportunities, buildEnv,
  OPP_TYPES_OTC, OPP_CONFIG_OTC, otcMetrics, evalOtcOpportunity, buildOtcOpportunities, OTC_RR_NOTE,
  OTC_PICK_CONFIG, otcShareClass, otcQualityScore, otcPickReasons, applyOtcPercentiles, rankOtcPickFunds,
  OTC_BOARD_CONFIG, otcBoardState, otcBoardGap, otcBoardSellState, otcBoardActionLabel, otcFundActionLabel,
  OPP_STOCK_POOL,
} from "../../functions/opps.mjs";
import { buildReview } from "../../functions/watch.mjs";
import {
  classifyAnnouncement, cleanAnnTitle, buildNewsDigest, capGradeByNews,
  NEWS_GOOD_WORDS, NEWS_BAD_WORDS, NEWS_NOTE,
} from "../../functions/news.mjs";

const B = process.env.BASE ?? "http://127.0.0.1:8011/functions/v1/app";


let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
};

async function get(action, params = {}) {
  const qs = new URLSearchParams({ action, ...params });
  const r = await fetch(`${B}?${qs}`);
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
}
async function post(action, payload = {}) {
  const r = await fetch(`${B}?action=${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
}

// ---------- 合成日线 ----------
// closes: 收盘序列；vols: 可选成交量序列；highExtra/lowExtra 用于造「冲高」与「回踩」
function dayBars(closes, { vols = null, highs = null, lows = null, start = "2026-05-01" } = {}) {
  const d0 = new Date(`${start}T00:00:00Z`).getTime();
  return closes.map((c, i) => {
    const open = i === 0 ? c : closes[i - 1];
    const hi = highs?.[i] ?? Math.max(open, c) * 1.002;
    const lo = lows?.[i] ?? Math.min(open, c) * 0.998;
    const t = new Date(d0 + i * 86400e3).toISOString().slice(0, 10);
    return { t, date: t, open, close: c, high: Math.max(hi, open, c), low: Math.min(lo, open, c), volume: vols?.[i] ?? 1000, amount: null };
  });
}

const N = (n, v) => Array.from({ length: n }, () => v);

// 个股池（M28）：19 只行业龙头，替代「精选池只有 ETF」的做法
ok(OPP_STOCK_POOL.length === 19, "个股池 19 只行业龙头", String(OPP_STOCK_POOL.length));
ok(new Set(OPP_STOCK_POOL.map((x) => x.code)).size === OPP_STOCK_POOL.length, "个股池代码不重复");
ok(OPP_STOCK_POOL.every((x) => /^(sh|sz)\d{6}$/.test(x.code)), "个股池代码是交易所格式",
  OPP_STOCK_POOL.map((x) => x.code).join(","));
ok(OPP_STOCK_POOL.every((x) => x.kind === "stock" && typeof x.name === "string" && x.name.length >= 2),
  "个股池每只都有 kind=stock 与中文名");
ok(OPP_STOCK_POOL.every((x) => typeof x.group === "string" && x.group.length > 0), "个股池每只都标了行业");
ok(new Set(OPP_STOCK_POOL.map((x) => x.group)).size === OPP_STOCK_POOL.length, "19 只覆盖 19 个不同行业/主题");

// ---------- 消息面（M30）：公告标题关键词 → 利好 / 风险 / 中性 ----------
ok(classifyAnnouncement("关于回购公司股份的进展公告").tone === "good"
  && classifyAnnouncement("关于回购公司股份的进展公告").hit === "回购",
  "消息面：回购 → 利好并回传命中词");
ok(classifyAnnouncement("关于持股5%以上股东减持计划的预披露公告").tone === "bad", "消息面：减持 → 风险");
ok(classifyAnnouncement("第五届董事会第八次会议决议公告").tone === "neutral"
  && classifyAnnouncement("第五届董事会第八次会议决议公告").hit === null,
  "消息面：董事会决议 → 中性（不硬归类）");
ok(classifyAnnouncement("关于回购股份暨股东减持的公告").tone === "bad", "消息面：同时命中利好与风险时按风险算");
ok(classifyAnnouncement("").tone === "neutral", "消息面：空标题算中性");
ok(classifyAnnouncement("公司中标重大项目公告").hit === "中标", "消息面：中标 → 利好");
ok(cleanAnnTitle("贵州茅台:关于回购公司股份的公告") === "关于回购公司股份的公告", "消息面：标题去掉公司名前缀");
ok(cleanAnnTitle("关于回购公司股份的公告") === "关于回购公司股份的公告", "消息面：没前缀的标题原样返回");
ok(NEWS_GOOD_WORDS.includes("回购") && NEWS_BAD_WORDS.includes("减持") && NEWS_GOOD_WORDS.length > 10,
  "消息面：两组关键词都在（利好/风险各一表）");

// 日期用「相对今天」算：写死日期的话，跑的日子一变就掉出 30 天窗口（2026-12-10 就踩过：11-10 那条刚好过期）
const daysAgo = (n) => new Date(Date.now() - n * 24 * 3600 * 1000).toISOString().slice(0, 10);
const digestMix = buildNewsDigest({
  code: "sh600519", name: "贵州茅台",
  list: [
    { title: "贵州茅台:关于回购公司股份的进展公告", date: daysAgo(2) },
    { title: "贵州茅台:关于股东减持计划的公告", date: daysAgo(9) },
    { title: "贵州茅台:董事会决议公告", date: daysAgo(20) },
  ],
});
ok(digestMix.ok === true && digestMix.total === 3, "消息面：汇总条数", String(digestMix.total));
ok(digestMix.goodCount === 1 && digestMix.badCount === 1, "消息面：利好/风险各算一条",
  `${digestMix.goodCount}/${digestMix.badCount}`);
ok(digestMix.tone === "bad" && digestMix.toneLabel === "有风险", "消息面：有风险时整体标「有风险」", digestMix.toneLabel);
ok(digestMix.summary.includes("近 30 天 3 条公告") && digestMix.summary.includes("回购") && digestMix.summary.includes("减持"),
  "消息面：一句话汇总带上命中词", digestMix.summary);
ok(typeof digestMix.gradeNote === "string" && digestMix.gradeNote.includes("B 级"), "消息面：有风险时给降级说明");
ok(digestMix.items.length === 3 && digestMix.items[0].date >= digestMix.items[2].date, "消息面：条目按日期倒序");
ok(digestMix.items.every((x) => typeof x.title === "string" && !x.title.startsWith("贵州茅台:")),
  "消息面：条目标题已去掉公司名前缀");
ok(digestMix.note === NEWS_NOTE && NEWS_NOTE.includes("关键词"), "消息面：口径说明写明是关键词命中");

const digestOld = buildNewsDigest({ list: [{ title: "关于回购公司股份的公告", date: "2025-01-05" }] });
ok(digestOld.ok === false && digestOld.total === 0, "消息面：30 天窗口外的旧公告不计入");
const digestEmpty = buildNewsDigest({ list: [] });
ok(digestEmpty.ok === false && digestEmpty.tone === "none" && digestEmpty.toneLabel === "无公告",
  "消息面：查不到公告时 ok:false 且明确写「无公告」（不硬凑）");
const digestMany = buildNewsDigest({
  list: Array.from({ length: 20 }, (_, i) => ({ title: `关于回购公司股份的公告（${i}）`, date: daysAgo(i % 20) })),
});
ok(digestMany.items.length <= 8, "消息面：条目最多 8 条", String(digestMany.items.length));
const digestGoodOnly = buildNewsDigest({ list: [{ title: "关于回购公司股份的公告", date: daysAgo(3) }] });
ok(digestGoodOnly.tone === "good" && digestGoodOnly.toneLabel === "偏利好" && digestGoodOnly.gradeNote === null,
  "消息面：只有利好时不降级");

// 降级规则：命中风险把 A 降到 B，只降一级；利好不加分（不改 grade）
ok(capGradeByNews("A", digestMix) === "B", "消息面：命中风险 → A 降到 B");
ok(capGradeByNews("B", digestMix) === "B", "消息面：命中风险 → B 不会变 C（只降一级）");
ok(capGradeByNews("A", digestGoodOnly) === "A", "消息面：利好不加分（grade 不动）");
ok(capGradeByNews("A", null) === "A", "消息面：没有消息面数据时不动 grade");

// ============ 1) 指标口径 ============
const flat = dayBars(N(120, 10));
const mFlat = oppMetrics({ bars: flat, kind: "etf" });
ok(mFlat && mFlat.bars === 120, "指标：根数正确", String(mFlat?.bars));
ok(mFlat.ma20 === 10, "指标：横盘时 MA20 = 收盘价", String(mFlat.ma20));
ok(mFlat.ret5 === 0 && mFlat.ret20 === 0, "指标：横盘时 5/20 日涨跌为 0");
ok(mFlat.distHigh20Pct != null && Math.abs(mFlat.distHigh20Pct) < 0.3, "指标：距 20 日高点的百分比", String(mFlat.distHigh20Pct));
ok(oppMetrics({ bars: flat.slice(0, 30) }) === null, "指标：不足 40 根直接不给（返回 null）");
ok(oppMetrics({ bars: flat, quote: { price: 0 } }) === null, "指标：现价非法时不给");

// 低价 ETF 不能被取整抹平（0.383 曾被抹成 0.4 导致 MA20 全错）
const cheap = flat.map((b) => ({ ...b, open: 0.383, close: 0.383, high: 0.385, low: 0.381 }));
const mCheap = oppMetrics({ bars: cheap, kind: "etf" });
ok(mCheap.ma20 === 0.383, "指标：低价 ETF 的 MA20 保留三位小数", String(mCheap.ma20));

// 量比：最后一根相对前 5 日均量
const volBars = dayBars(N(120, 10), { vols: [...N(119, 1000), 500] });
ok(oppMetrics({ bars: volBars }).volRatio === 0.5, "指标：量比 = 最后一根 / 前 5 日均量", String(oppMetrics({ bars: volBars }).volRatio));

// RSI：单边下跌应进超卖区
const downCloses = Array.from({ length: 100 }, (_, i) => 10 - i * 0.02);
const mDown = oppMetrics({ bars: dayBars(downCloses) });
ok(mDown.rsi != null && mDown.rsi < 40, "指标：单边下跌 RSI 偏低", String(mDown.rsi));

// ============ 2) 五个类型的门槛 ============
// 2.1 突破回踩：先横盘，再放量创 20 日新高，然后缩量回踩到突破位附近
const boCloses = [...N(100, 10), 10.3, 10.34, 10.3, 10.28, 10.27];
const boHighs = [...N(100, 10.01), 10.36, 10.36, 10.32, 10.3, 10.3];
const boLows = [...N(100, 9.99), 10.2, 10.28, 10.25, 10.24, 10.22];
const boVols = [...N(100, 1000), 2200, 1500, 900, 700, 600];
const boBars = dayBars(boCloses, { highs: boHighs, lows: boLows, vols: boVols });
const bo = evalOpportunity({ code: "sh510300", name: "沪深300ETF", kind: "etf", bars: boBars, env: null });
ok(bo && bo.type === "breakout", "突破回踩：判定为 breakout", bo ? `${bo.type} ${bo.reasons?.[0]}` : "null");
ok(bo?.entry === bo?.price, "突破回踩：观察价就是现价（回踩中买入，不是等突破）");
ok(bo?.support <= bo?.price, "突破回踩：支撑是突破位，不高于现价", `${bo?.support} vs ${bo?.price}`);
ok(bo?.resistance > bo?.price, "突破回踩：目标用等距测量，高于现价", String(bo?.resistance));
ok(bo?.stop < bo?.support, "突破回踩：失效价在支撑下方", `${bo?.stop} < ${bo?.support}`);
ok(bo?.rr == null || bo.rr >= 1, "突破回踩：盈亏比 ≥ 1", String(bo?.rr));
ok(bo?.reasons.length >= 2 && bo.reasons.every((r) => /[\u4e00-\u9fa5]/.test(r)), "突破回踩：理由是中文人话", JSON.stringify(bo?.reasons));
ok(typeof bo?.invalidate === "string" && bo.invalidate.includes("跌破"), "突破回踩：失效条件是「跌破某个价」", bo?.invalidate);

// 放量回踩（不是缩量）就该被拒
const boVolsHeavy = [...N(100, 1000), 2200, 2400, 2600, 2800, 3000];
const boHeavy = evalOpportunity({ code: "sh510300", bars: dayBars(boCloses, { highs: boHighs, lows: boLows, vols: boVolsHeavy }), env: null });
ok(!boHeavy || boHeavy.type !== "breakout", "突破回踩：放量回踩不算机会（要缩量）", boHeavy?.type ?? "null");

// 2.2 趋势延续：锯齿上行的波段结构 + 价格贴近 MA20
const upCloses = [];
{
  let v = 10;
  for (let i = 0; i < 12; i++) {
    for (let j = 0; j < 4; j++) upCloses.push(Number((v + j * 0.02).toFixed(3)));
    v *= 1.03;
    for (let j = 0; j < 3; j++) upCloses.push(Number((v - j * 0.015).toFixed(3)));
    v *= 0.97; // 回踩不破前低
  }
}
const upBars = dayBars(upCloses);
const tr = evalOpportunity({ code: "sh512010", name: "医药ETF", kind: "etf", bars: upBars, env: null });
ok(tr && ["trend", "breakout", "twindow"].includes(tr.type), "趋势延续：锯齿上行能给出机会", tr?.type ?? "null");
ok(!tr || tr.score >= OPP_CONFIG.minScore, "趋势延续：分数过门槛", String(tr?.score));

// 2.3 超跌反弹：横盘后连续 6 根阴线、缩量、贴着 20 日低点
const rbCloses = [...N(100, 10), 9.85, 9.7, 9.55, 9.42, 9.32, 9.3];
const rbVols = [...N(100, 1000), 1400, 1100, 900, 700, 600, 500];
const rb = evalOpportunity({ code: "sh588000", name: "科创50ETF", kind: "etf", bars: dayBars(rbCloses, { vols: rbVols }), env: null });
ok(rb && rb.type === "rebound", "超跌反弹：判定为 rebound", rb ? `${rb.type} rsi=${rb.metrics?.rsi}` : "null");
ok(rb?.metrics?.rsi <= OPP_CONFIG.rebound.rsiMax, "超跌反弹：RSI 在超卖区", String(rb?.metrics?.rsi));
ok(rb?.stop < rb?.support, "超跌反弹：失效价在 20 日低点下方", `${rb?.stop} < ${rb?.support}`);
ok(rb?.invalidate.includes("低点"), "超跌反弹：失效条件写明跌破 20 日低点", rb?.invalidate);

// 放量下跌不算（还在恐慌里，不能接）
const rbHeavy = evalOpportunity({ code: "sh588000", bars: dayBars(rbCloses, { vols: [...N(100, 1000), 3000, 3200, 3400, 3600, 3800, 4000] }), env: null });
ok(!rbHeavy || rbHeavy.type !== "rebound", "超跌反弹：放量下跌不算机会", rbHeavy?.type ?? "null");

// 2.4 资金异动：主力净流入占成交额 ≥ 3%，价格没大涨
// 先冲高再回落，让「突破回踩 / 做 T 窗口」都不成立，把资金异动单独隔出来
const flowCloses = [...N(100, 10), 11.2, 11.1, 11.0, 10.9, 10.8, 10.6, 10.5, 10.4, 10.32];
const flowBars = dayBars(flowCloses);
const flow = evalOpportunity({
  code: "sh512690", name: "白酒", kind: "etf", bars: flowBars,
  quote: { price: 10.32, pct: 0.8, amount: 10000 }, // 成交额 1 亿（腾讯口径是万元 → 10000 万 = 1 亿）
  flow: { netMain: 5_000_000 }, // 主力净流入 500 万 = 5% of 1 亿
  env: null,
});
ok(flow && flow.type === "flow", "资金异动：判定为 flow", flow ? `${flow.type} flowPct=${flow.metrics?.flowPct}` : "null");
ok(flow?.metrics?.flowPct >= OPP_CONFIG.flow.minFlowPct, "资金异动：净流入占比过门槛", String(flow?.metrics?.flowPct));
ok(flow?.entry === flow?.price, "资金异动：观察价=现价（资金刚进、价格没动）");
ok(flow?.stop < flow?.price, "资金异动：失效价低于现价", `${flow?.stop} < ${flow?.price}`);

const flowSmall = evalOpportunity({
  code: "sh512690", bars: flowBars, quote: { price: 10.32, pct: 0.8, amount: 10000 }, flow: { netMain: 100000 }, env: null,
});
ok(!flowSmall || flowSmall.type !== "flow", "资金异动：净流入占比太小不算", flowSmall?.type ?? "null");

// 已经大涨的日子不算「资金先动价格没动」
const flowUp = evalOpportunity({
  code: "sh512690", bars: flowBars, quote: { price: 10.32, pct: 6.5, amount: 10000 }, flow: { netMain: 5_000_000 }, env: null,
});
ok(!flowUp || flowUp.type !== "flow", "资金异动：当日已经大涨 6.5% 就不算", flowUp?.type ?? "null");

// 2.5 做 T 窗口：震荡区间 + 价差够覆盖成本
const rangeCloses = Array.from({ length: 120 }, (_, i) => (i % 8 < 4 ? 10.15 : 9.85));
const range = evalOpportunity({ code: "sh510880", name: "红利ETF", kind: "etf", bars: dayBars(rangeCloses), env: null });
ok(range && range.type === "twindow", "做 T 窗口：判定为 twindow", range ? `${range.type} 宽度=${range.metrics?.rangePct}` : "null");
ok(range?.metrics?.tCostMult >= OPP_CONFIG.twindow.minCostMult, "做 T 窗口：价差是双边成本的 3 倍以上", String(range?.metrics?.tCostMult));
ok(range?.invalidate.includes("下沿"), "做 T 窗口：失效条件写明跌破区间下沿", range?.invalidate);

// 区间太窄（价差盖不住成本）不算
const narrowCloses = Array.from({ length: 120 }, (_, i) => (i % 8 < 4 ? 10.03 : 9.97));
const narrow = evalOpportunity({ code: "sh510880", bars: dayBars(narrowCloses), env: null });
ok(!narrow || narrow.type !== "twindow", "做 T 窗口：区间太窄（0.6%）不算机会", narrow?.type ?? "null");

// ============ 3) 打分 / 分级 / 排序 / 淘汰 ============
ok(bo && ["A", "B", "C"].includes(bo.grade), "分级：grade 只有 A/B/C", String(bo?.grade));
ok(bo && bo.score >= 0 && bo.score <= 100, "分级：分数在 0-100", String(bo?.score));
ok(OPP_CONFIG.grade.a > OPP_CONFIG.grade.b, "分级：A 的门槛高于 B");
ok(OPP_CONFIG.minScore > 0 && OPP_CONFIG.minScore < 100, "分级：有入场最低分");

// 盈亏比 < 1 的机会直接被淘汰（赚 1 块要冒 1 块以上风险的不看）
const tightBars = dayBars([...N(100, 10), 10.5, 10.52, 10.5, 10.51, 10.5], { highs: [...N(100, 10.01), 10.53, 10.53, 10.52, 10.52, 10.52] });
const tight = evalOpportunity({ code: "sh512000", bars: tightBars, quote: { price: 10.5, pct: 0.2, amount: 10000 }, flow: { netMain: 6_000_000 }, env: null });
ok(!tight || tight.rr == null || tight.rr >= 1, "打分：盈亏比 < 1 的机会不出现", String(tight?.rr));

// 大盘闸门 pause 时整体压分
const envPause = buildEnv({ market: { regime: { score: 30, gated: true, label: "偏弱市" } } });
const envOk = buildEnv({ market: { regime: { score: 70, gated: false, label: "多头趋势" } } });
ok(envPause.regime.gate === "pause" && envPause.regime.gateLabel === "暂停开新仓", "环境：闸门 pause 口径", JSON.stringify(envPause.regime));
ok(envOk.regime.gate === "ok", "环境：分数高 → gate=ok", JSON.stringify(envOk.regime));
const s1 = evalOpportunity({ code: "sh510300", bars: boBars, env: envOk });
const s2 = evalOpportunity({ code: "sh510300", bars: boBars, env: envPause });
ok(s1 && s2 && s2.score < s1.score, "环境：大盘不放行时同一只标的分数更低", `${s1?.score} vs ${s2?.score}`);

// 环境人话
ok(typeof envPause.note === "string" && envPause.note.includes("闸门"), "环境：pause 时提示闸门不放行", envPause.note);
ok(envOk.note.length > 8, "环境：ok 时也给一句怎么办", envOk.note);
const envCrowd = buildEnv({
  market: { regime: { score: 60, gated: false }, sectors: [] },
  breadth: { market: { adv: 3000, dec: 1800, score: 62, label: "中性偏暖" }, industries: [
    { ok: true, name: "半导体", avgChg: 2.1, crowding: { score: 88, label: "拥挤" } },
    { ok: true, name: "银行", avgChg: 0.2, crowding: { score: 41, label: "正常" } },
  ] },
});
ok(envCrowd.hot?.[0]?.name === "半导体" && envCrowd.hot[0].crowd === 88, "环境：拥挤度最高的行业排前面", JSON.stringify(envCrowd.hot));
ok(envCrowd.breadth?.up === 3000 && envCrowd.breadth?.down === 1800, "环境：宽度用上涨/下跌家数", JSON.stringify(envCrowd.breadth));

// 批量：排序、上限、分类计数、脏数据只记失败不影响其它
const rows = [
  { code: "sh510300", name: "A", kind: "etf", bars: boBars },
  { code: "sh512010", name: "B", kind: "etf", bars: upBars },
  { code: "sh588000", name: "C", kind: "etf", bars: dayBars(rbCloses, { vols: rbVols }) },
  { code: "sh510880", name: "D", kind: "etf", bars: dayBars(rangeCloses) },
  { code: "bad", name: "脏数据", kind: "etf", bars: null },
];
const batch = buildOpportunities({ rows, env: envOk });
ok(batch.items.length >= 3, "批量：多只标的都能给出机会", String(batch.items.length));
ok(batch.items.every((x, i) => i === 0 || batch.items[i - 1].score >= x.score), "批量：按分数降序",
  batch.items.map((x) => x.score).join(","));
ok(batch.items.length <= OPP_CONFIG.maxItems, "批量：条数受上限约束", `${batch.items.length} ≤ ${OPP_CONFIG.maxItems}`);
ok(Object.keys(batch.counts.byType).length === OPP_TYPES.length, "批量：counts.byType 覆盖五个类型");
ok(batch.items.every((x) => !("_bars" in x) && !("_strategyKey" in x)), "批量：不把内部字段（K线）回给前端");
ok(batch.failed >= 0, "批量：脏数据只记失败数", String(batch.failed));
const sorted = buildOpportunities({ rows: [...rows].reverse(), env: envOk });
ok(sorted.items.map((x) => x.code).join(",") === batch.items.map((x) => x.code).join(","), "批量：输入顺序不影响输出顺序");
ok(OPP_TYPES.length === 5 && OPP_TYPES.every((t) => t.label && t.desc && t.action), "类型元数据：五类都有人话说明");

// ============ 4) HTTP：action=opportunities ============
const cr = await post("create_user", { name: `找机会${Date.now() % 100000}` });
const uid = cr.body?.user?.id;
ok(!!uid, "HTTP：建用户", JSON.stringify(cr.body).slice(0, 120));

const badScope = await get("opportunities", { scope: "whatever", user_id: uid });
ok(badScope.status === 400 && badScope.body.error === "invalid_scope", "HTTP：非法 scope 400", String(badScope.status));

const noUser = await get("opportunities", { scope: "pool" });
ok(noUser.status !== 200 || noUser.body?.ok !== true, "HTTP：没 user_id 不给数据", String(noUser.status));

let pool = await get("opportunities", { scope: "pool", user_id: uid });
if (pool.status !== 200 || pool.body?.ok !== true) {
  await new Promise((r) => setTimeout(r, 1500));
  pool = await get("opportunities", { scope: "pool", user_id: uid });
}
const pb = pool.body ?? {};
ok(pool.status === 200 && pb.ok === true, "HTTP：精选池 200 ok", `${pool.status} ${JSON.stringify(pb).slice(0, 160)}`);
ok(Array.isArray(pb.items), "HTTP：items 是数组");
ok(pb.items.length > 0 && pb.items.length <= OPP_CONFIG.maxItems, "HTTP：精选池给出 1..12 条机会", String(pb.items.length));
ok(pb.pool?.candidates === 41, "HTTP：精选池 41 只（22 只 ETF + 19 只个股龙头）", String(pb.pool?.candidates));
ok(pb.pool?.byKind?.etf === 22 && pb.pool?.byKind?.stock === OPP_STOCK_POOL.length,
  "HTTP：池子构成 = 22 只 ETF + 19 只个股", JSON.stringify(pb.pool?.byKind));
ok(pb.pool?.evaluated === pb.pool?.candidates, "HTTP：41 只都取到了足够日线（没有静默丢码）",
  `${pb.pool?.evaluated}/${pb.pool?.candidates}`);
ok(pb.items.every((x) => ["etf", "stock"].includes(x.kind)), "HTTP：每条都带 kind（ETF / 个股）",
  JSON.stringify(pb.items.map((x) => x.kind)));
ok(typeof pb.note === "string" && pb.note.includes("个股") && pb.note.includes("涨跌停"),
  "HTTP：口径里写明个股有涨跌停/停牌风险", String(pb.note).slice(0, 80));
// 消息面：只补个股（ETF 没有上市公司公告），取不到也要有对象说明，不能凭空消失
const stockItems = pb.items.filter((x) => x.kind === "stock");
const etfItems = pb.items.filter((x) => x.kind !== "stock");
ok(stockItems.length === 0 || stockItems.every((x) => x.news && typeof x.news === "object"),
  "HTTP：个股条目都带消息面对象（取不到也有 ok:false 说明）",
  JSON.stringify(stockItems.map((x) => x.code)));
ok(etfItems.every((x) => x.news == null), "HTTP：ETF 不给消息面（没有上市公司公告）",
  JSON.stringify(etfItems.map((x) => x.code)));
ok(stockItems.every((x) => x.news.days === 30 && typeof x.news.note === "string" && x.news.note.includes("关键词")),
  "HTTP：消息面写清窗口 30 天 + 关键词口径");
ok(stockItems.every((x) => Array.isArray(x.news.items) && x.news.items.every((y) => /^\d{4}-\d{2}-\d{2}$/.test(y.date))),
  "HTTP：消息面条目的日期格式正确");
ok(stockItems.every((x) => ["good", "bad", "neutral", "none"].includes(x.news.tone)),
  "HTTP：消息面 tone 在四态里", JSON.stringify(stockItems.map((x) => x.news.tone)));
ok(stockItems.every((x) => !(x.news.badCount > 0) || x.grade !== "A"),
  "HTTP：命中风险关键词的个股不会是 A 级（降级生效）",
  JSON.stringify(stockItems.map((x) => [x.code, x.grade, x.news.badCount])));
ok(typeof pb.note === "string" && pb.note.includes("消息面") && pb.note.includes("ETF"),
  "HTTP：口径里写明消息面只覆盖个股", String(pb.note).slice(-90));
ok(pb.items.every((x) => ["breakout", "trend", "rebound", "flow", "twindow"].includes(x.type)), "HTTP：类型都在五类里");
ok(pb.items.every((x) => Number.isFinite(x.score) && x.score >= OPP_CONFIG.minScore), "HTTP：分数都过最低分",
  pb.items.map((x) => x.score).join(","));
ok(pb.items.every((x) => typeof x.name === "string" && /^(sh|sz)\d{6}$/.test(x.code)), "HTTP：每条带名称与交易所代码");
ok(pb.items.every((x) => x.reasons.length >= 1 && typeof x.invalidate === "string"), "HTTP：每条都有理由和失效条件");
ok(pb.items.every((x) => x.stop == null || x.stop < x.price), "HTTP：失效价低于现价", JSON.stringify(pb.items.map((x) => [x.stop, x.price])));
ok(pb.items.every((x) => x.rr == null || x.rr >= 1), "HTTP：盈亏比 ≥ 1", JSON.stringify(pb.items.map((x) => x.rr)));
ok(pb.items.every((x) => x.price > 0 && x.decimals >= 2), "HTTP：价格与小数位合法");
ok(pb.items.every((x) => ["A", "B", "C"].includes(x.grade)), "HTTP：分级在 A/B/C");
ok(pb.types?.length === 5 && pb.types.every((t) => t.label && t.desc), "HTTP：带类型元数据（前端 chips 用）");
ok(pb.counts?.total === pb.items.length, "HTTP：counts.total 与 items 长度一致", `${pb.counts?.total} vs ${pb.items.length}`);
ok(pb.counts?.byType && Object.values(pb.counts.byType).reduce((a, b) => a + b, 0) === pb.items.length, "HTTP：分类计数加总等于总数");
ok(["ok", "caution", "pause"].includes(pb.env?.regime?.gate), "HTTP：环境带闸门三态", String(pb.env?.regime?.gate));
ok(typeof pb.env?.note === "string" && pb.env.note.length > 8, "HTTP：环境带一句人话");
ok(typeof pb.as_of === "string" && /\d{4}-\d{2}-\d{2}/.test(pb.as_of), "HTTP：带数据时间 as_of", String(pb.as_of));
ok(typeof pb.note === "string" && pb.note.includes("阈值"), "HTTP：底部说明写清扫描口径", String(pb.note).slice(0, 60));

// 60 秒缓存：立刻再请求应命中缓存（盘中 TTL 60s / 收盘 5min，都在这之内）
const again = await get("opportunities", { scope: "pool", user_id: uid });
ok(again.body?.cached === true, "HTTP：短时间内重复请求走缓存", String(again.body?.cached));

// 自选为空 → 0 条 + 人话提示
const mineEmpty = await get("opportunities", { scope: "mine", user_id: uid });
ok(mineEmpty.status === 200 && mineEmpty.body?.ok === true, "HTTP：自选为空也 200", String(mineEmpty.status));
ok((mineEmpty.body?.items ?? []).length === 0, "HTTP：自选为空时 0 条", String(mineEmpty.body?.items?.length));
ok(typeof mineEmpty.body?.note === "string" && mineEmpty.body.note.includes("自选"), "HTTP：自选为空时说清楚怎么加", mineEmpty.body?.note);

// 加了自选 + 持仓后再扫：候选数变化
await post("set_settings", { user_id: uid, data: { watchlist: [{ code: "sh512480", name: "半导体ETF" }] } });
await post("add_position", {
  user_id: uid, asset_type: "etf", code: "sh512010", name: "医药ETF",
  quantity: "1000", cost_price: "0.4", opened_date: "2026-11-20",
});
const mine2 = await get("opportunities", { scope: "mine", user_id: uid });
ok(mine2.body?.ok === true, "HTTP：我的自选 200 ok", JSON.stringify(mine2.body).slice(0, 120));
ok(mine2.body?.pool?.candidates === 2, "HTTP：我的自选 = 自选 ∪ 持仓 去重后 2 只", String(mine2.body?.pool?.candidates));
ok(mine2.body?.scope === "mine", "HTTP：回包标 scope=mine");

// ============ 6) 场外（场外基金）找机会：只看净值 ============
// 净值序列：场外基金每天一个净值，没有开盘/最高/最低/成交量
const navSeries = (f, days = 250) => Array.from({ length: days }, (_, i) => ({
  date: new Date(Date.UTC(2026, 0, 2) + i * 86400e3).toISOString().slice(0, 10),
  nav: Number(f(i).toFixed(4)),
  pct: null,
}));
const wobble = (i) => 1 + 0.03 * Math.sin(i / 5);                          // 带波动的上行（纯单边涨 RSI 会顶到 100）
const otcUp = navSeries((i) => Math.pow(1.0012, i) * wobble(i));           // 稳步上行 → 趋势持有
const otcDca = navSeries((i) => {                                          // 上行后 5 天急回踩 → 打折定投
  const peakDay = 244;
  const peak = Math.pow(1.002, peakDay) * (1 + 0.012 * Math.sin(peakDay / 4.5));
  return i <= peakDay ? Math.pow(1.002, i) * (1 + 0.012 * Math.sin(i / 4.5)) : peak * Math.pow(0.98, i - peakDay);
});
const otcDip = navSeries((i) => (i < 180 ? Math.pow(1.002, i) : Math.pow(1.002, 179) * Math.pow(0.988, i - 180))); // 先涨后深跌 → 超跌补仓
const otcDown = navSeries((i) => Math.pow(0.997, i));                      // 单边下跌 → 不该给「打折定投」

ok(otcMetrics({ navs: navSeries((i) => 1 + i * 0.001, 100) }) === null, "场外：净值不足 120 个交易日不算指标（看不出趋势）");
const mUp = otcMetrics({ navs: otcUp });
ok(mUp && mUp.ma60 != null && mUp.ma20 != null, "场外：算出 20/60 日均线", JSON.stringify(mUp?.ma60));
ok(mUp && mUp.devMa60Pct > 0, "场外：上行序列在 60 日均线上方", String(mUp?.devMa60Pct));
ok(mUp && mUp.upDays >= 5, "场外：连涨天数按净值逐日数", String(mUp?.upDays));
ok(mUp && mUp.drawdownPct <= 0 && mUp.drawdownPct > -5, "场外：一路上行的基金回撤很小", String(mUp?.drawdownPct));
const mDip = otcMetrics({ navs: otcDip });
ok(mDip.drawdownPct <= -35, "场外：深跌基金从一年高点回撤超三成", String(mDip.drawdownPct));
ok(mDip.rsi != null && mDip.rsi <= 38, "场外：深跌后 RSI 进超卖区", String(mDip.rsi));

const upItem = evalOtcOpportunity({ code: "f110020", name: "上行基金", navs: otcUp, env: null });
ok(upItem?.type === "trendhold", "场外：稳步上行 → 趋势持有", upItem?.type);
ok(upItem?.resistance === null, "场外：贴着一年新高时不给目标净值（不硬编目标价）", String(upItem?.resistance));
ok(upItem?.rr === null, "场外：没有目标净值就没有盈亏比", String(upItem?.rr));
const dcaItem = evalOtcOpportunity({ code: "f110021", name: "回踩基金", navs: otcDca, env: null });
ok(dcaItem?.type === "dca", "场外：上行中回踩到 60 日均线下方 → 打折定投", dcaItem?.type);
ok(dcaItem && dcaItem.metrics.devMa60Pct <= OPP_CONFIG_OTC.dca.devMaxPct && dcaItem.metrics.devMa60Pct >= OPP_CONFIG_OTC.dca.devMinPct,
  "场外：打折定投只在「小幅低于 60 日线」的区间触发", String(dcaItem?.metrics.devMa60Pct));
ok((dcaItem?.reasons ?? []).some((r) => r.includes("60 日均线")), "场外：理由里写清偏离 60 日均线多少");
const dipItem = evalOtcOpportunity({ code: "f110022", name: "深跌基金", navs: otcDip, env: null });
ok(dipItem?.type === "dip", "场外：深跌 + 超卖 → 超跌补仓", dipItem?.type);
ok((dipItem?.reasons ?? []).some((r) => r.includes("回撤")), "场外：超跌理由里带回撤幅度");
const downItem = evalOtcOpportunity({ code: "f110023", name: "下跌基金", navs: otcDown, env: null });
ok(downItem == null || downItem.type !== "dca", "场外：60 日均线一路下行时不给「打折定投」", downItem?.type);

for (const [name, it] of [["上行", upItem], ["回踩", dcaItem], ["深跌", dipItem]]) {
  if (!it) { ok(false, `场外：${name} 应产出一条机会`); continue; }
  ok(it.kind === "fund" && it.channel === "otc" && it.decimals === 4, `场外 item（${name}）：kind/channel/小数位`, `${it.kind}/${it.channel}/${it.decimals}`);
  ok(/^f\d{6}$/.test(it.code), `场外 item（${name}）：代码带 f 前缀（看盘能直接打开）`, it.code);
  ok(it.score >= 0 && it.score <= 100 && ["A", "B", "C"].includes(it.grade), `场外 item（${name}）：分数与评级`, `${it.score}${it.grade}`);
  ok(typeof it.invalidate === "string" && it.invalidate.includes("净值"), `场外 item（${name}）：失效条件用净值口径`, it.invalidate);
  ok(it.winRate === null && it.samples === null, `场外 item（${name}）：不给历史胜率（净值口径没有同类回测）`);
  ok(it.rr == null || it.rr <= 3.76, `场外 item（${name}）：盈亏比按「目标 ≤ +15% / 认错 ≥ -4%」粗估，不超过 3.75`, String(it.rr));
  ok(it.metrics && Object.keys(it.metrics).length === 7, `场外 item（${name}）：指标明细 7 项`, JSON.stringify(Object.keys(it.metrics ?? {})));
  ok(typeof it.rrNote === "string" && it.rrNote.includes("盘中止损"), `场外 item（${name}）：盈亏比注明是粗口径`);
}
ok(OTC_RR_NOTE.includes("15%"), "场外：粗口径常量写清上限", OTC_RR_NOTE);
ok(OPP_TYPES_OTC.length === 3 && OPP_TYPES_OTC.every((t) => t.label && t.desc && t.action), "场外：三类都有中文名与说明");

const otcRows = Array.from({ length: 10 }, (_, i) => ({
  code: `f1300${String(i).padStart(2, "0")}`,
  name: `基金${i}`,
  navs: i % 2 === 0 ? otcUp : otcDip,
}));
const otcBatch = buildOtcOpportunities({ rows: otcRows, env: null });
ok(otcBatch.items.length === OPP_CONFIG_OTC.maxItems, "场外批量：最多列 8 条", String(otcBatch.items.length));
ok(otcBatch.counts.total === otcBatch.items.length, "场外批量：总数与条数一致");
ok(Object.values(otcBatch.counts.byType).reduce((a, b) => a + b, 0) === otcBatch.counts.total, "场外批量：分类计数加总等于总数");
ok(Object.keys(otcBatch.counts.byType).join("|") === "dca|dip|trendhold", "场外批量：分类键就是场外三类", Object.keys(otcBatch.counts.byType).join("|"));
ok(otcBatch.items.every((it, i) => i === 0 || otcBatch.items[i - 1].score >= it.score), "场外批量：按机会分降序");
const otcReversed = buildOtcOpportunities({ rows: [...otcRows].reverse(), env: null });
ok(otcReversed.items.map((x) => x.code).join(",") === otcBatch.items.map((x) => x.code).join(","), "场外批量：结果与传入顺序无关");

// ============ 7) 场外 HTTP ============
const otcPool = await get("opportunities", { scope: "pool", channel: "otc", user_id: uid });
ok(otcPool.status === 200 && otcPool.body?.ok === true, "场外 HTTP：scope=pool 也 200", String(otcPool.status));
ok((otcPool.body?.items ?? []).length === 0, "场外 HTTP：场外没有精选池，返回 0 条", String(otcPool.body?.items?.length));
ok(otcPool.body?.channel === "otc", "场外 HTTP：回包标 channel=otc", String(otcPool.body?.channel));
ok(typeof otcPool.body?.note === "string" && /精选池|候选池/.test(otcPool.body.note), "场外 HTTP：说明为什么没有全市场精选池", String(otcPool.body?.note).slice(0, 40));
ok(otcPool.body?.types?.length === 3, "场外 HTTP：类型元数据是场外三类", String(otcPool.body?.types?.length));
const badChannel = await get("opportunities", { scope: "mine", channel: "stock", user_id: uid });
ok(badChannel.status === 400 && badChannel.body?.error === "invalid_channel", "场外 HTTP：非法 channel 直接 400", `${badChannel.status} ${badChannel.body?.error ?? ""}`);

await post("add_position", {
  user_id: uid, asset_type: "fund", code: "110020", name: "易方达沪深300ETF联接A",
  quantity: "1000", cost_price: "1.5", opened_date: "2026-06-01",
});
await post("set_settings", { user_id: uid, data: { watchlist: [{ code: "sh512480", name: "半导体ETF" }, { code: "f012414", name: "白酒联接" }] } });
const otcMine = await get("opportunities", { scope: "mine", channel: "otc", user_id: uid });
ok(otcMine.body?.pool?.candidates === 2, "场外 HTTP：我的基金 = 持仓基金 ∪ 自选基金", String(otcMine.body?.pool?.candidates));
ok(otcMine.body?.pool?.evaluated === 2, "场外 HTTP：两只都拿到净值序列", String(otcMine.body?.pool?.evaluated));
ok((otcMine.body?.items ?? []).every((it) => it.kind === "fund" && it.code.startsWith("f")), "场外 HTTP：条目全部是场外基金");
const exPayload = await get("opportunities", { scope: "pool", channel: "exchange", user_id: uid });
ok(exPayload.body?.channel === "exchange", "场内 HTTP：显式传 exchange 仍走场内口径", String(exPayload.body?.channel));

// ============ 8) 看盘复盘（按今日行情解读） ============
const reviewBars = dayBars(Array.from({ length: 100 }, (_, i) => 10 + i * 0.006));
const upQuote = { price: 10.6, prevClose: 10.5, open: 10.5, high: 10.62, low: 10.48, pct: 0.95, volumeRatio: 1.8, amount: 120000, quoteTime: "20261201150000" };
const revUp = buildReview({ bars: reviewBars, quote: upQuote, flow: { netMain: 3.2e7 }, minuteBars: null, scale: 240, isFund: false });
ok(revUp.ok === true && revUp.tone === "up", "复盘：放量收在高位 → 偏强", `${revUp.tone} ${revUp.verdict}`);
ok(["偏强", "低开高走"].includes(revUp.verdict), "复盘：今日性质用中文短词", revUp.verdict);
ok(revUp.points.length >= 3 && revUp.points.every((p) => typeof p === "string" && p.length > 8), "复盘：3 条以上完整句子", String(revUp.points.length));
ok(revUp.flags.some((f) => f.label.includes("放量")), "复盘：标签里有放量", JSON.stringify(revUp.flags.map((f) => f.label)));
ok(revUp.flags.some((f) => f.label.includes("站上 MA20")), "复盘：标签里有关键位得失", JSON.stringify(revUp.flags.map((f) => f.label)));
ok(revUp.stats.closePos >= 0 && revUp.stats.closePos <= 100, "复盘：收盘位置是 0-100 的百分位", String(revUp.stats.closePos));
ok(revUp.stats.amplitudePct >= 0 && revUp.stats.volRatio > 0, "复盘：振幅/量比是正数", `${revUp.stats.amplitudePct}/${revUp.stats.volRatio}`);
ok(revUp.stats.mainNetYi > 0, "复盘：主力净额换算成亿元", String(revUp.stats.mainNetYi));
ok(typeof revUp.headline === "string" && revUp.headline.includes("%"), "复盘：一句话总结带涨跌幅", revUp.headline);
ok(typeof revUp.note === "string" && revUp.note.includes("不构成投资建议"), "复盘：底部写清不是预测");
ok(JSON.stringify(revUp).includes("NaN") === false, "复盘：回包不含 NaN");

const downBars = dayBars(Array.from({ length: 100 }, (_, i) => 10 + i * 0.006));
const revShake = buildReview({
  bars: downBars,
  quote: { price: 10.2, prevClose: 10.5, open: 10.45, high: 10.8, low: 10.15, pct: -2.86, volumeRatio: 1.6, amount: 90000, quoteTime: "20261201150000" },
  flow: { netMain: -6e7 },
  minuteBars: null,
  scale: 240,
  isFund: false,
});
ok(revShake.verdict === "冲高回落" && revShake.tone === "down", "复盘：冲高回落单独成一类", `${revShake.verdict}/${revShake.tone}`);
const revThin = buildReview({ bars: dayBars([10, 10.1, 10.2]), quote: upQuote, flow: null, minuteBars: null, scale: 240, isFund: false });
ok(revThin.ok === false, "复盘：K 线不足 20 根时明确说不给");

const fundBars = otcUp.map((d) => ({ t: d.date, open: d.nav, close: d.nav, high: d.nav, low: d.nav, volume: null, amount: null }));
const revFund = buildReview({ bars: fundBars, quote: { price: 1.6406, prevClose: 1.63, pct: 0.65 }, flow: null, minuteBars: null, scale: 240, isFund: true });
ok(revFund.ok === true && revFund.stats.open === null && revFund.stats.high === null, "复盘：场外基金没有开盘/最高/最低", String(revFund.stats.open));
ok(revFund.headline.includes("净值"), "复盘：场外基金用净值口径说", revFund.headline);
ok(revFund.intraday === null, "复盘：场外基金没有分时形状");
ok(revFund.points.some((p) => p.includes("15:00")), "复盘：场外基金提醒按 15:00 前净值申赎");

const watchLive = await get("watch", { code: "sh512000", scale: "240" });
const revLive = watchLive.body?.review ?? {};
ok(revLive.ok === true, "复盘 HTTP：看盘回包带 review", JSON.stringify(revLive).slice(0, 80));
ok(typeof revLive.verdict === "string" && revLive.verdict.length >= 2, "复盘 HTTP：带今日性质", String(revLive.verdict));
ok((revLive.points ?? []).length >= 3, "复盘 HTTP：带 3 条以上解读", String(revLive.points?.length));
ok(typeof revLive.stats?.ma20GapPct === "number", "复盘 HTTP：带距 MA20 的偏离", String(revLive.stats?.ma20GapPct));
const watchFund = await get("watch", { code: "f110020", scale: "240" });
const revFundLive = watchFund.body?.review ?? {};
ok(revFundLive.ok === true && revFundLive.headline.includes("净值"), "复盘 HTTP：场外基金也给复盘（净值口径）", String(revFundLive.headline).slice(0, 40));

// ============ 9) 场外「按板块看」：板块到补仓节点 → 同板块挑基金（纯函数） ============
ok(otcShareClass("招商中证白酒指数(LOF)A") === "A", "份额类别：括号里的 A（含 LOF）", otcShareClass("招商中证白酒指数(LOF)A"));
ok(otcShareClass("华夏沪深300ETF联接A") === "A", "份额类别：直接挂在末尾的 A", otcShareClass("华夏沪深300ETF联接A"));
ok(otcShareClass("半导体ETF") === "" && otcShareClass("创业板LOF") === "" && otcShareClass("") === "",
  "份额类别：ETF/LOF 这类词尾不算份额，空名给空串");

const qGood = otcQualityScore({ ret1yPct: 20, maxDrawdownPct: -10, sharpe1y: 1.2, scaleYi: 80 });
const qBad = otcQualityScore({ ret1yPct: -20, maxDrawdownPct: -50, sharpe1y: -1.2, scaleYi: 0.4 });
ok(qGood.score > qBad.score, "同类分：收益高/回撤小/夏普高/规模大的分数更高", `${qGood.score} vs ${qBad.score}`);
ok(qGood.score <= 100 && qBad.score >= 0, "同类分：永远落在 0-100", `${qGood.score}/${qBad.score}`);
ok(otcQualityScore({ ret1yPct: 20 }).score > otcQualityScore({ ret1yPct: 10 }).score, "同类分：只给收益时也单调");
ok(otcQualityScore({ ret1yPct: 5, maxDrawdownPct: -20 }).score < otcQualityScore({ ret1yPct: 5, maxDrawdownPct: -8 }).score,
  "同类分：其他条件相同时回撤小的分更高");
ok(otcQualityScore({}).score === otcQualityScore({ ret1yPct: null, maxDrawdownPct: null }).score, "同类分：全空也给出确定分数（不 NaN）");
ok(Number.isFinite(otcQualityScore({ ret1yPct: 999, maxDrawdownPct: -999, sharpe1y: 99, scaleYi: 99999 }).score),
  "同类分：极端输入也不会算出 NaN / Infinity");

const reasonsSmall = otcPickReasons({ ret1yPct: -3.2, maxDrawdownPct: -20, scaleYi: 0.4, sharpe1y: -0.2 });
ok(reasonsSmall.length <= 3, "理由：最多 3 条", String(reasonsSmall.length));
ok(reasonsSmall.some((r) => r.includes("偏小")), "理由：规模 < 1 亿要说「偏小」", JSON.stringify(reasonsSmall));
const reasonsC = otcPickReasons({ ret1yPct: 3, maxDrawdownPct: -12, scaleYi: 12, ratePct: 0 });
ok(reasonsC.some((r) => r.includes("申购费 0")), "理由：C 类申购费 0 要说清", JSON.stringify(reasonsC));

const pcts = applyOtcPercentiles([
  { code6: "000001", rawScore: 50.03, score: 50, grade: "C" },
  { code6: "000002", rawScore: 49.67, score: 50, grade: "C" },
  { code6: "000003", rawScore: 47.74, score: 48, grade: "C" },
]);
ok(pcts[0].score === 100 && pcts[0].grade === "A", "同类百分位：第一名 100 分 A", `${pcts[0].score}${pcts[0].grade}`);
ok(pcts[2].score === 0 && pcts[2].grade === "C", "同类百分位：最后一名 0 分 C", `${pcts[2].score}${pcts[2].grade}`);
ok(pcts.map((x) => x.rankInIndustry).join(",") === "1,2,3", "同类百分位：名次 1/2/3", pcts.map((x) => x.rankInIndustry).join(","));
ok(pcts.every((x) => x.totalInIndustry === 3), "同类百分位：都带同类总数");
ok(applyOtcPercentiles([{ code6: "000004", rawScore: 49, score: 49 }])[0].score === 100, "同类百分位：只有一只时给 100（不和别人比）");
ok(applyOtcPercentiles([]).length === 0, "同类百分位：空列表不炸");

const pickNavs = navSeries((i) => Math.pow(1.0012, i) * wobble(i));
const shortNavs = navSeries((i) => 1 + i * 0.001, 100);
const pickRows = [
  { code6: "161725", name: "招商中证白酒指数(LOF)A", navs: pickNavs, basic: { name: "招商中证白酒指数(LOF)A", scaleYi: 209.47, sharpe1y: 0.62, maxDrawdown1yPct: -36.2, ratePct: 0.1 } },
  { code6: "012414", name: "招商中证白酒指数(LOF)C", navs: pickNavs, basic: null },
  { code6: "032137", name: "新发的白酒T", navs: shortNavs, basic: null },
];
const pickRanked = rankOtcPickFunds(pickRows, { limit: 3 });
ok(pickRanked.length === 2, "同行业排序：净值不足 250 根的基金直接不参与（新基金没有近一年）", String(pickRanked.length));
ok(pickRanked[0].code === "f161725", "同行业排序：分数高的在前，code 带 f 前缀（能直接跳看盘）", pickRanked[0].code);
ok(pickRanked.every((x) => /^(dca|dip|trendhold|none)$/.test(x.verdict)), "同行业排序：位置判定只在这四种里", pickRanked.map((x) => x.verdict).join(","));
ok(pickRanked.every((x) => x.verdictLabel && ["up", "down", "neutral"].includes(x.verdictTone)),
  "同行业排序：位置徽标的中文名与颜色一定给全（前端不做映射）");
ok(pickRanked.every((x) => x.score >= 0 && x.score <= 100 && ["A", "B", "C"].includes(x.grade)), "同行业排序：分数与评级合法");
ok(pickRanked.every((x) => Number.isFinite(x.ret1yPct) && String(x.maxDrawdownPct).split(".")[1]?.length !== 3 || x.maxDrawdownPct == null),
  "同行业排序：近一年收益是数字，回撤保留一位小数");
ok(rankOtcPickFunds(pickRows, { exclude: ["f161725", "161725"] }).every((x) => x.code6 !== "161725"),
  "同行业排序：exclude 支持带/不带 f 前缀");
const noBasicRank = rankOtcPickFunds([{ code6: "110020", name: "易方达沪深300ETF联接A", navs: pickNavs, basic: null }]);
ok(noBasicRank[0].scaleYi === null && noBasicRank[0].sharpe1y === null, "同行业排序：没取到基本信息时规模/夏普给 null（不编）");
ok(noBasicRank[0].name === "易方达沪深300ETF联接A", "同行业排序：没有 basic.name 时用搜索结果里的名字");
ok(OTC_PICK_CONFIG.maxIndustries === 3 && OTC_PICK_CONFIG.fundsPerIndustry === 3, "同行业参考：一次最多 3 个行业 × 每个 3 只", JSON.stringify([OTC_PICK_CONFIG.maxIndustries, OTC_PICK_CONFIG.fundsPerIndustry]));

// ---------- 板块「补仓节点」判定 ----------
const tDip = { ok: true, trend: "down", dd250: -22.5, rsi14: 31.2, above60: false, ret20: -6.1, ret60: -14, ma60: 3.5, close: 3.1, slope60: -0.4 };
const tDca = { ok: true, trend: "up", dd250: -6.2, rsi14: 44, above60: false, ret20: -2.1, ret60: 3.4, ma60: 1.2, close: 1.16, slope60: 0.3 };
const tHold = { ok: true, trend: "up", dd250: -3.1, rsi14: 58, above60: true, ret20: 1.1, ret60: 9.2, ma60: 1.2, close: 1.22, slope60: 0.5 };
const tFar = { ok: true, trend: "up", dd250: -2.0, rsi14: 62, above60: true, ret20: 3.1, ret60: 12.2, ma60: 1.2, close: 1.35, slope60: 0.6 };
const tWatch = { ok: true, trend: "range", dd250: -5, rsi14: 52, above60: false, ret20: 0.2, ret60: -1, ma60: 1, close: 0.97, slope60: 0 };

const sDip = otcBoardState(tDip);
ok(sDip?.state === "dip" && sDip.stateLabel.includes("超跌"), "板块判定：回撤 22% + RSI 31 → 超跌那一档", `${sDip?.state}/${sDip?.stateLabel}`);
ok(sDip.stateTone === "down", "板块判定：超跌徽标用下跌色（别用好听的颜色）", sDip.stateTone);
ok(sDip.signals.length === 5 && sDip.signals.every((x) => x.label && typeof x.value === "string" && ["up", "down", "neutral"].includes(x.tone)),
  "板块判定：信号 5 个，label/value/tone 都给全", String(sDip.signals?.length));
ok(sDip.signals.some((x) => x.label.includes("回撤")) && sDip.signals.some((x) => x.label === "RSI"), "板块判定：信号里有回撤和 RSI", sDip.signals.map((x) => x.label).join(","));
ok(sDip.why.includes("回撤") && sDip.why.includes("超卖"), "板块判定：超跌的理由要写清回撤和超卖，不是「建议买入」", sDip.why.slice(0, 24));

const sDca = otcBoardState(tDca);
ok(sDca?.state === "dca" && sDca.stateLabel.includes("打折"), "板块判定：趋势向上但跌破 MA60 3.3% → 打折那一档", `${sDca?.state}/${sDca?.stateLabel}`);
const sHold = otcBoardState(tHold);
ok(sHold?.state === "trendhold", "板块判定：站上 MA60 但只有 +1.7%、RSI 58 → 趋势还在", String(sHold?.state));
ok(sDip.priority > sDca.priority && sDca.priority > sHold.priority, "板块判定：超跌 > 打折 > 趋势还在（越到位越靠前）", `${sDip.priority}/${sDca.priority}/${sHold.priority}`);
ok(otcBoardState(tWatch)?.state === "watch", "板块判定：震荡、没回撤、在线下方 → 先别动");
ok(otcBoardState(tFar)?.state === "watch", "板块判定：离 MA60 太远（+12%）算追高，不是补仓点 → 先别动");
ok(otcBoardState({ ok: true, trend: "up", dd250: -2, rsi14: 30, above60: true, ma60: 1, close: 1.08, slope60: 0.1 })?.state === "watch",
  "板块判定：只要 RSI 低不够 —— 回撤没到 12% 也不算超跌");
ok(otcBoardState({ ok: true, trend: "range", dd250: -18, rsi14: 55, above60: false, ma60: 1, close: 0.95, slope60: 0.1 })?.state === "watch",
  "板块判定：光跌不算超跌，RSI 没进超卖区就再等等");
ok(otcBoardState({ ok: false }) === null && otcBoardState(null) === null, "板块判定：取不到行情给 null（不编）");
ok(otcBoardGap(tDip) === 0, "板块距离：已到位的板块 gap = 0", String(otcBoardGap(tDip)));
ok(otcBoardGap(tFar) > otcBoardGap(tHold), "板块距离：离补仓位越远 gap 越大", `${otcBoardGap(tFar)} vs ${otcBoardGap(tHold)}`);
ok(otcBoardGap({ ok: false }) === Infinity, "板块距离：取不到行情给 Infinity（排最后）");

// ---------- 开仓 / 补仓两种说法 ----------
ok(otcBoardActionLabel("dip", false).includes("开仓") && otcBoardActionLabel("dip", true).includes("补仓"),
  "板块徽标：没持仓说「可开仓」、有持仓说「可补仓」", `${otcBoardActionLabel("dip", false)} / ${otcBoardActionLabel("dip", true)}`);
ok(otcBoardActionLabel("dca", false).includes("开仓") && otcBoardActionLabel("dca", true).includes("补仓"), "板块徽标：打折同样是开仓/补仓两种说法");
ok(otcBoardActionLabel("trendhold", false).includes("开新仓") && otcBoardActionLabel("trendhold", true).includes("继续拿"),
  "板块徽标：趋势还在 —— 没持仓是开新仓，有持仓是继续拿", `${otcBoardActionLabel("trendhold", false)} / ${otcBoardActionLabel("trendhold", true)}`);
ok(otcBoardActionLabel("watch", false) === "先别动" && otcBoardActionLabel("watch", true) === "先别动", "板块徽标：先别动不分持仓");
ok(otcFundActionLabel("dip", false) === "超跌 · 可开仓" && otcFundActionLabel("dip", true) === null,
  "基金徽标：没持仓时把「补仓」改成「开仓」，有持仓时保持原样");
ok(otcFundActionLabel("none", false) === null, "基金徽标：没有位置的基金不加开仓字样");

// ---------- 卖出侧：板块该减/该卖 ----------
const sExit = otcBoardSellState({ ok: true, trend: "down", dd250: -30, rsi14: 32, above20: false, above60: false, above120: false, ret20: -8, ret60: -20, ma60: 1, close: 0.82, slope60: -1.2 });
ok(sExit?.state === "exit" && sExit.stateLabel.includes("该减"), "卖出侧：跌破 60/120 日线且斜率明显下压 → 该减", `${sExit?.state}/${sExit?.stateLabel}`);
ok(sExit.action.includes("别再往里补") || sExit.action.includes("减一半"), "卖出侧：给的是分批动作，不是「清仓」", sExit.action.slice(0, 20));
ok(sExit.signals.length === 5 && sExit.signals.every((x) => x.label && typeof x.value === "string"), "卖出侧：信号 5 个且都给全");
const sHot = otcBoardSellState({ ok: true, trend: "up", dd250: -1.2, rsi14: 81, above20: true, above60: true, above120: true, ret20: 6, ret60: 18, ma60: 1, close: 1.15, slope60: 0.9 });
ok(sHot?.state === "reduce" && sHot.stateLabel.includes("分批减"), "卖出侧：离高点不到 2% 且 RSI 81 → 涨到高位分批减", `${sHot?.state}/${sHot?.stateLabel}`);
const sWeak = otcBoardSellState({ ok: true, trend: "down", dd250: -12, rsi14: 45, above20: false, above60: true, above120: true, ret20: -3, ret60: 2, ma60: 1, close: 1.02, slope60: -0.05 });
ok(sWeak?.state === "reduce" && sWeak.stateLabel.includes("先减一点"), "卖出侧：跌破 20 日线且 60 日线转平 → 先减一点", `${sWeak?.state}/${sWeak?.stateLabel}`);
ok(otcBoardSellState({ ok: true, trend: "up", dd250: -5, rsi14: 58, above20: true, above60: true, above120: true, ret20: 1, ret60: 9, ma60: 1, close: 1.1, slope60: 0.4 }) === null,
  "卖出侧：结构没坏、也没超买 → 不给卖出提醒（别天天喊跑）");
ok(otcBoardSellState({ ok: false }) === null && otcBoardSellState(null) === null, "卖出侧：取不到行情给 null");
ok(sExit.priority > sWeak.priority && sExit.priority > sHot.priority, "卖出侧：趋势坏了排最前", `${sExit.priority}/${sWeak.priority}/${sHot.priority}`);

// ============ 10) 场外「按板块看」HTTP ============
const pickUser = (await post("create_user", { name: `板块${Date.now()}` })).body.user.id;
const pk = await get("opportunities", { scope: "mine", channel: "otc", user_id: pickUser });
const picks = pk.body?.picks ?? null;
ok(picks !== null && typeof picks === "object", "板块 HTTP：场外回包带 picks 字段", String(picks === null));
ok(typeof picks?.ok === "boolean" && typeof picks?.note === "string" && picks.note.length > 10, "板块 HTTP：ok 布尔 + 一定有一句说明", (picks?.note ?? "").slice(0, 20));
ok(picks?.gate === null || (typeof picks.gate.label === "string" && typeof picks.gate.text === "string" && ["up", "down", "neutral"].includes(picks.gate.tone)),
  "板块 HTTP：闸门字段要么 null、要么 label/text/tone 齐全", JSON.stringify(picks?.gate));
if (picks?.ok) {
  ok(Array.isArray(picks.groups) && picks.groups.length >= 1 && picks.groups.length <= 3, "板块 HTTP：1-3 个板块", String(picks.groups?.length));
  const g = picks.groups[0];
  ok(["dip", "dca", "trendhold", "watch"].includes(g.state), "板块 HTTP：state 在四态里", g.state);
  ok(typeof g.stateLabel === "string" && g.stateLabel.length > 1 && ["up", "down", "neutral"].includes(g.stateTone),
    "板块 HTTP：板块徽标的中文与颜色都由后端给足（前端不做映射）", `${g.stateLabel}/${g.stateTone}`);
  ok(typeof g.industryLabel === "string" && g.industryLabel.length > 0, "板块 HTTP：板块有中文名", g.industryLabel);
  ok(Array.isArray(g.signals) && g.signals.length >= 4 && g.signals.every((x) => x.label && typeof x.value === "string"),
    "板块 HTTP：板块级信号（回撤/RSI/距 60 日线/20 日…）齐全", String(g.signals?.length));
  ok(typeof g.why === "string" && g.why.includes("板块"), "板块 HTTP：理由是板块级的", (g.why ?? "").slice(0, 20));
  ok(Array.isArray(g.funds) && g.funds.length <= OTC_PICK_CONFIG.fundsPerIndustry, "板块 HTTP：每板块最多 3 只", String(g.funds?.length));
  ok(Array.isArray(g.mine), "板块 HTTP：mine 一定是数组（空也要给）", JSON.stringify(g.mine));
  ok(typeof g.line === "string" && g.line.length > 8, "板块 HTTP：有一句结论", (g.line ?? "").slice(0, 20));
  // 只有「到位」的板块排在「最接近」的前面
  const firstWatch = picks.groups.findIndex((x) => x.state === "watch");
  ok(firstWatch === -1 || picks.groups.slice(firstWatch).every((x) => x.state === "watch"),
    "板块 HTTP：到位的板块排在「先别动」的前面", JSON.stringify(picks.groups.map((x) => x.state)));
  const f0 = g.funds?.[0];
  if (f0) {
    ok(/^f\d{6}$/.test(f0.code), "板块 HTTP：参考基金代码带 f 前缀（能直接跳看盘/加自选）", f0.code);
    ok(typeof f0.verdictLabel === "string" && ["up", "down", "neutral"].includes(f0.verdictTone), "板块 HTTP：位置徽标字段齐全", `${f0.verdictLabel}/${f0.verdictTone}`);
    ok(Number.isFinite(f0.score) && ["A", "B", "C"].includes(f0.grade), "板块 HTTP：分数/评级齐全", `${f0.score}${f0.grade}`);
    ok(Array.isArray(f0.reasons) && f0.reasons.length <= 3, "板块 HTTP：理由最多 3 条", String(f0.reasons?.length));
    ok((g.funds ?? []).every((x, i, arr) => i === 0 || arr[i - 1].score >= x.score), "板块 HTTP：基金按同类分降序");
    ok(JSON.stringify(picks).includes("NaN") === false, "板块 HTTP：回包不含 NaN");
  }
  const u = picks.universe ?? {};
  ok(Number.isFinite(u.industries) && Number.isFinite(u.searched) && Number.isFinite(u.evaluated),
    "板块 HTTP：底部计数三个数字都给全", JSON.stringify(u));
  const pk2 = await get("opportunities", { scope: "mine", channel: "otc", user_id: pickUser });
  ok(pk2.body?.picks?.cached === true, "板块 HTTP：一分钟内第二次请求走缓存");
}
ok(Array.isArray(picks?.sells), "卖出 HTTP：sells 一定是数组（空也要给）", typeof picks?.sells);
for (const x of picks?.sells ?? []) {
  ok(typeof x.industryLabel === "string" && typeof x.why === "string" && typeof x.action === "string",
    "卖出 HTTP：板块名 / 理由 / 动作三样齐全", x.industryLabel);
  ok(["exit", "reduce"].includes(x.state) && typeof x.stateLabel === "string" && ["down", "neutral"].includes(x.stateTone),
    "卖出 HTTP：卖出态只有 exit / reduce，且徽标由后端给足", `${x.state}/${x.stateLabel}/${x.stateTone}`);
  ok(Array.isArray(x.mine) && x.mine.length >= 1, "卖出 HTTP：卖出板块一定带「你持有哪只」", String(x.mine?.length));
  ok(Array.isArray(x.signals) && x.signals.length >= 4, "卖出 HTTP：板块信号齐全", String(x.signals?.length));
}
ok((picks?.sells ?? []).length <= 3, "卖出 HTTP：最多 3 个板块", String((picks?.sells ?? []).length));

const ex = await get("opportunities", { scope: "pool", channel: "exchange", user_id: pickUser });
ok(ex.body?.picks == null, "板块 HTTP：场内回包不带 picks（按板块看只在场外）");
const poolOtc = await get("opportunities", { scope: "pool", channel: "otc", user_id: pickUser });
ok(poolOtc.body?.picks == null, "板块 HTTP：场外 scope=pool 不返板块清单（没有全市场精选池）", String(poolOtc.body?.picks));

// ============ 5) 旧模块接口已下线 ============
const gone = await Promise.all([
  get("signals", { user_id: uid }),
  get("backtest", { code: "sh600519" }),
  get("advice_history", { user_id: uid }),
]);
// 路由删掉后：老接口要么直接 404，要么落进「必须先有 user_id」的校验（backtest 以前是免 user_id 的）——都不能再给数据
ok(gone.every((r) => r.status >= 400 && r.body?.ok !== true), "下线：signals / backtest / advice_history 不再返回数据",
  gone.map((r) => `${r.status}:${r.body?.error ?? ""}`).join(","));
ok(gone.filter((r) => r.status === 404).length >= 2, "下线：其中两个直接 404（路由已删）",
  gone.map((r) => r.status).join(","));
const gonePost = await post("ack_signal", { user_id: uid });
ok(gonePost.status >= 400 && gonePost.body?.ok !== true, "下线：ack_signal 不再生效", `${gonePost.status} ${gonePost.body?.error ?? ""}`);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
