// M20 找机会 —— 纯函数口径 + HTTP e2e
// 用法：先起测试服务（PORT=8011 DB_DEV=memory node server.mjs），再 node scripts/m20-opps-e2e.mjs
// 纯函数部分直接 import 生产模块（不另写一套公式，避免「自证」）。
import {
  OPP_TYPES, OPP_CONFIG, oppMetrics, evalOpportunity, buildOpportunities, buildEnv,
} from "../../functions/opps.mjs";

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
ok(pb.pool?.candidates >= 20, "HTTP：精选池候选数 ≥ 20（4 只宽基 + 18 个行业 ETF）", String(pb.pool?.candidates));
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
ok(typeof pb.note === "string" && pb.note.includes("不是买入信号"), "HTTP：口径说明写明「不是买入信号」", String(pb.note).slice(0, 60));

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
