// M38 看盘「今日操作」—— 纯函数口径（回测 / 胜率 / 今日触发 / 结论）+ HTTP e2e
// 用法：先起测试服务（PORT=8011 DB_DEV=memory node server.mjs），再 node scripts/m-plan-e2e.mjs
// 纯函数直接 import 生产模块（不另写一套公式，避免「自证」）。
import {
  PLAN_CONFIG, PLAN_NOTE, PLAN_PLAY_LABELS, statOf, backtestPlays, buildStrategyPlan,
} from "../../functions/strategy.mjs";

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
const near = (a, b, tol = 1e-9) => Math.abs(a - b) < tol;

// ---------- 合成日线小工具 ----------
function dates(n, start = "2025-01-01") {
  const d0 = Date.UTC(...start.split("-").map((v, i) => (i === 1 ? Number(v) - 1 : Number(v))));
  return Array.from({ length: n }, (_, i) => new Date(d0 + i * 86400e3).toISOString().slice(0, 10));
}
function mkBars(rows) {
  const ds = dates(rows.length);
  return rows.map((r, i) => ({
    t: ds[i], open: r.o ?? r.c, high: r.h ?? Math.max(r.o ?? r.c, r.c) * 1.002,
    low: r.l ?? Math.min(r.o ?? r.c, r.c) * 0.998, close: r.c,
  }));
}
const Q = (o = {}) => ({ price: 10, prevClose: 10, pct: 0, high: 10, low: 10, open: 10, quoteTime: "20261223100000", ...o });
// 合成 bars 的日期是 2025 年的：行情日期取「最后一根 bar 的次日」，这样 hist 才是全部 bars、今天那根才会被剔掉
function qtimeFor(bars) {
  const last = bars[bars.length - 1].t;
  return new Date(Date.parse(`${last}T00:00:00Z`) + 86400e3).toISOString().slice(0, 10).replace(/-/g, "") + "100000";
}

// ============ 1) statOf：扣费后的胜率 / 平均 / 最好 / 最差 ============
const s1 = statOf([0.01, -0.01, 0.03], 0.001);
ok(s1.n === 3, "statOf：样本数", String(s1.n));
ok(near(s1.winRate, 66.7), "statOf：胜率 = 扣费后赚钱的比例（2/3 → 66.7）", String(s1.winRate));
ok(near(s1.avgNet, 0.9), "statOf：平均 = 扣费后平均（(0.9−1.1+2.9)/3 = 0.9%）", String(s1.avgNet));
ok(near(s1.best, 2.9) && near(s1.worst, -1.1), "statOf：最好 / 最差（扣费后）", `${s1.best}/${s1.worst}`);
const s0 = statOf([], 0.001);
ok(s0.n === 0 && s0.winRate === null && s0.avgNet === null, "statOf：没有样本 → n=0 其余 null");
ok(statOf([0.001], 0.001).winRate === 0, "statOf：刚好等于成本不算赢（要严格大于）", String(statOf([0.001], 0.001).winRate));
ok(statOf([0.001, 0.0011], 0.001).winRate === 50, "statOf：成本线边界（> 成本才算赢）", String(statOf([0.001, 0.0011], 0.001).winRate));

// ============ 2) backtestPlays：6 根小手算 ============
const tiny = [
  { o: 10.00, h: 10.05, l: 9.90, c: 10.00 }, // t0
  { o: 10.00, h: 10.20, l: 9.80, c: 9.80 },  // t1：比 t0 跌 2% → 逢跌买
  { o: 9.80, h: 10.30, l: 9.75, c: 10.00 },  // t2
  { o: 10.00, h: 10.10, l: 9.90, c: 9.90 },  // t3：昨收 10 → 高 10.10 = +1% → 先卖后买
  { o: 9.90, h: 9.95, l: 9.80, c: 9.85 },    // t4
  { o: 9.85, h: 9.90, l: 9.70, c: 9.80 },    // t5
];
const tinyBars = mkBars(tiny);
const rt = backtestPlays({ bars: tinyBars });
ok(rt.overnight.length === 5, "回测：隔日 T 每根一根（n−1）", String(rt.overnight.length));
ok(near(rt.overnight[0], 9.8 / 10 - 1) && near(rt.overnight[1], 10 / 9.8 - 1), "回测：隔日 T = 次日收盘 / 当日收盘 − 1",
  rt.overnight.slice(0, 2).map((x) => x.toFixed(5)).join(","));
ok(rt.dip_buy.length === 1 && near(rt.dip_buy[0], 10 / 9.8 - 1), "回测：逢跌买只在「当天跌 ≥2%」的 t1 触发（次日收盘卖）", JSON.stringify(rt.dip_buy));
const spikeTarget1 = 10 * 1.01;
ok(rt.sell_spike.length === 3, "回测：先卖后买 = 盘中最高 ≥ 昨收×1.01 的天数（t1/t2/t3）", String(rt.sell_spike.length));
ok(near(rt.sell_spike[0], (spikeTarget1 - 9.8) / spikeTarget1), "回测：先卖后买卖价用「昨收×1.01」触价（不是最高价），收盘买回", String(rt.sell_spike[0]));
ok(near(rt.sell_spike[2], (10 * 1.01 - 9.9) / (10 * 1.01)), "回测：先卖后买 t3 = (10.10 − 9.90) / 10.10", String(rt.sell_spike[2]));
ok(rt.ma20_add.length === 0 && rt.breakout_add.length === 0 && rt.baseline.length === 0, "回测：样本不够的窗口不出结果（不硬凑）");

// ============ 3) backtestPlays：20 日线 / 突破加仓（45 根手工序列）============
const arr45 = [];
for (let i = 0; i < 25; i++) arr45.push({ o: 10, h: 10.1, l: 9.9, c: 10 });    // 0–24 横盘
arr45.push({ o: 9.9, h: 9.95, l: 9.4, c: 9.5 });                              // 25 跌破 MA20
arr45.push({ o: 9.6, h: 10.2, l: 9.55, c: 10.0 });                            // 26
arr45.push({ o: 10.0, h: 10.7, l: 9.95, c: 10.5 });                           // 27 收盘创 20 日新高
for (let i = 28; i < 45; i++) arr45.push({ o: 9.9, h: 10.0, l: 9.7, c: 9.8 }); // 28–44 回落
const bars45 = mkBars(arr45);
const r45 = backtestPlays({ bars: bars45 });
ok(r45.overnight.length === 44, "回测：45 根 → 隔日 T 44 次", String(r45.overnight.length));
ok(r45.ma20_add.length === 13, "回测：回踩加仓 13 次（t=25 起那段跌破 MA20 的日子）", String(r45.ma20_add.length));
ok(near(r45.ma20_add[0], 9.8 / 9.5 - 1), "回测：回踩加仓第一次 = 5 日后收盘 / 当日收盘 − 1（9.8/9.5−1）", String(r45.ma20_add[0]));
ok(r45.breakout_add.length === 1 && near(r45.breakout_add[0], 9.8 / 10.5 - 1), "回测：突破加仓只在 t27 触发（持 10 日 → 9.8/10.5−1）", JSON.stringify(r45.breakout_add));
ok(r45.baseline.length === 35, "回测：基准持 10 日 = n−10 次", String(r45.baseline.length));
ok(r45.dip_buy.length === 2, "回测：逢跌买 2 次（t25 跌 5%、t28 跌 6.7%）", String(r45.dip_buy.length));

// ============ 4) buildStrategyPlan：入参与结构 ============
ok(buildStrategyPlan({}).ok === false, "plan：没有行情 → ok:false");
ok(String(buildStrategyPlan({}).reason).includes("行情"), "plan：没有行情给 reason", buildStrategyPlan({}).reason);
const flatBars = mkBars(Array.from({ length: 130 }, () => ({ c: 10 })));
const QT_FLAT = qtimeFor(flatBars);
const shortPlan = buildStrategyPlan({ bars: flatBars.slice(0, 119), quote: Q({ quoteTime: qtimeFor(flatBars.slice(0, 119)) }), kind: "etf" });
ok(shortPlan.ok === false && String(shortPlan.reason).includes("120") && String(shortPlan.reason).includes("119"),
  "plan：日线不足 120 根 → ok:false 并说清多少根", shortPlan.reason);
ok(shortPlan.plays === undefined && shortPlan.note === PLAN_NOTE, "plan：样本不足只给 reason + 口径脚注");

const flatPlan = buildStrategyPlan({ bars: flatBars, quote: Q({ quoteTime: QT_FLAT }), kind: "etf" });
ok(flatPlan.ok === true && flatPlan.days === 130, "plan：回测样本 = 今天之前的日线（130 根）", `${flatPlan.ok}/${flatPlan.days}`);
ok(flatPlan.from === flatBars[0].t && flatPlan.to === flatBars[129].t, "plan：回测区间 = 今天之前", `${flatPlan.from}→${flatPlan.to}`);
ok(flatPlan.plays.length === 5 && flatPlan.plays.map((p) => p.key).join(",") === "overnight,dip_buy,sell_spike,ma20_add,breakout_add",
  "plan：五种打法都在", flatPlan.plays.map((p) => p.key).join(","));
ok(flatPlan.plays.every((p) => typeof p.name === "string" && typeof p.rule === "string" && ["t", "add"].includes(p.group)
  && typeof p.n === "number" && typeof p.enough === "boolean" && typeof p.todayTrigger === "boolean" && typeof p.todayNote === "string"),
  "plan：每种打法字段齐全（name/rule/group/n/enough/todayTrigger/todayNote）");
ok(flatPlan.baseline && flatPlan.baseline.key === "baseline" && flatPlan.baseline.n === 120, "plan：带「随便买持 10 日」基准", JSON.stringify(flatPlan.baseline));
ok(flatPlan.costPct === 0.06, "plan：ETF 双边成本 = 0.06%", String(flatPlan.costPct));
ok(buildStrategyPlan({ bars: flatBars, quote: Q({ quoteTime: QT_FLAT }), kind: "stock" }).costPct === 0.16, "plan：股票双边成本 = 0.16%");
ok(buildStrategyPlan({ bars: flatBars, quote: Q({ quoteTime: QT_FLAT }), kind: "index" }).costPct === 0.02, "plan：指数按 0.02% 估算（仅参照）");
ok(PLAN_NOTE.includes("不构成投资建议") && PLAN_NOTE.includes("历史胜率不是未来概率"), "plan：口径脚注带「不是未来概率 / 不构成投资建议」");
ok(Object.keys(PLAN_PLAY_LABELS).length === 6 && PLAN_PLAY_LABELS.sell_spike.name === "先卖后买", "plan：五种打法 + 基准的中文名");

// 今天那根混在 bars 里也会被剔掉（真实看盘就是含今天的日线）
const todayStr = `${QT_FLAT.slice(0, 4)}-${QT_FLAT.slice(4, 6)}-${QT_FLAT.slice(6, 8)}`;
const withToday = [...flatBars, { t: todayStr, open: 10.5, high: 10.6, low: 10.4, close: 10.5 }];
const planWithToday = buildStrategyPlan({ bars: withToday, quote: Q({ quoteTime: QT_FLAT }), kind: "etf" });
ok(planWithToday.ok === true && planWithToday.days === 130 && planWithToday.to === flatBars[129].t,
  "plan：bars 里带了今天那根也会按行情日期剔掉（不偷看今天）", `${planWithToday.days}/${planWithToday.to}`);

// ============ 5) 今日触发（与回测同一套规则） ============
const trig = (q) => buildStrategyPlan({ bars: flatBars, quote: Q({ quoteTime: QT_FLAT, ...q }), kind: "etf" });
const tFlat = trig({ price: 10, prevClose: 10, pct: 0, high: 10, low: 10 });
ok(tFlat.plays.find((p) => p.key === "overnight").todayTrigger === true, "触发：隔日 T 永远可做（今天尾盘买、明天尾盘卖）");
ok(tFlat.plays.find((p) => p.key === "dip_buy").todayTrigger === false, "触发：平盘不触发逢跌买");
ok(tFlat.plays.find((p) => p.key === "sell_spike").todayTrigger === false, "触发：平盘不触发先卖后买");
ok(tFlat.plays.find((p) => p.key === "ma20_add").todayTrigger === false, "触发：平盘不触发回踩加仓（价 = MA20 不算跌破）");
ok(tFlat.plays.find((p) => p.key === "breakout_add").todayTrigger === false, "触发：平盘不触发突破加仓");

const tDip = trig({ price: 9.7, prevClose: 10, pct: -3, high: 9.75, low: 9.65 });
ok(tDip.plays.find((p) => p.key === "dip_buy").todayTrigger === true && tDip.plays.find((p) => p.key === "dip_buy").todayNote.includes("跌 3.00%"),
  "触发：跌 3% → 逢跌买今天触发", tDip.plays.find((p) => p.key === "dip_buy").todayNote);
ok(tDip.plays.find((p) => p.key === "ma20_add").todayTrigger === true, "触发：跌到 MA20 下方 → 回踩加仓也触发");
ok(tDip.plays.find((p) => p.key === "breakout_add").todayTrigger === false, "触发：跌的时候不会触发突破");

const tSpike = trig({ price: 10.25, prevClose: 10, pct: 2.5, high: 10.3, low: 10.0 });
ok(tSpike.plays.find((p) => p.key === "sell_spike").todayTrigger === true && tSpike.plays.find((p) => p.key === "sell_spike").todayNote.includes("冲高"),
  "触发：盘中高 10.30 ≥ 昨收×1.01 → 先卖后买触发", tSpike.plays.find((p) => p.key === "sell_spike").todayNote);
ok(tSpike.plays.find((p) => p.key === "breakout_add").todayTrigger === true, "触发：现价 10.25 > 20 日高 10.02 → 突破加仓触发");
ok(tSpike.plays.find((p) => p.key === "sell_spike").todayNote.includes("2.50") || tSpike.plays.find((p) => p.key === "sell_spike").todayNote.includes("3.00"),
  "触发：先卖后买备注带冲高百分比", tSpike.plays.find((p) => p.key === "sell_spike").todayNote);
ok(tSpike.plays.find((p) => p.key === "dip_buy").todayTrigger === false, "触发：上涨时不会触发逢跌买");

const tSpikeNo = trig({ price: 10.05, prevClose: 10, pct: 0.5, high: 10.09, low: 10.0 });
ok(tSpikeNo.plays.find((p) => p.key === "sell_spike").todayTrigger === false, "触发：高 10.09 < 10.10 不触发先卖后买");

// ============ 6) 结论 verdict 的几种状态 ============
// (a) 无任何条件触发 → 「今天没有划算的打法」，并说清胜率最高的是啥
const vNone = tFlat.verdict;
ok(vNone.key === "none" && vNone.label === "今天没有划算的打法" && vNone.playKey === null, "结论：没触发 → none", JSON.stringify(vNone));
ok(typeof vNone.why === "string" && vNone.why.includes("今天没到触发点"), "结论：没触发时说明「胜率最高的今天没到触发点」", vNone.why);
ok(vNone.tone === "muted", "结论：没触发是 muted 色调");

// (b) 触发了但胜率不到 52%（先卖后买：50% 赚钱、平均 +0.91% → 正期望但优势不够 → 不推荐）
const sawB = [];
for (let k = 0; k < 26; k++) {
  for (let i = 0; i < 8; i++) sawB.push({ c: 10 });
  sawB.push({ c: 9.82, h: 10.15 });
  sawB.push({ c: 10 });
}
const bBars = mkBars(sawB);
const weakPlan = buildStrategyPlan({
  bars: bBars, kind: "etf",
  quote: Q({ price: 10.12, prevClose: 10, pct: 1.2, high: 10.15, low: 10.0, open: 10.0, quoteTime: qtimeFor(bBars) }),
});
const sp = weakPlan.plays.find((p) => p.key === "sell_spike");
ok(sp && sp.enough && sp.avgNet > 0 && sp.winRate < 52, "结论：先卖后买样本够、扣费后正期望、但胜率 50% < 52%", JSON.stringify(sp));
ok(weakPlan.verdict.key === "none" && weakPlan.verdict.playKey === "sell_spike", "结论：触发了但胜率不到 52% → 仍然 none（不推荐）", JSON.stringify(weakPlan.verdict));
ok(weakPlan.verdict.why.includes("先卖后买") && weakPlan.verdict.why.includes("胜率不到 52%"), "结论：说清触发了哪条、为什么不做", weakPlan.verdict.why);
ok(weakPlan.verdict.label === "今天没有划算的打法", "结论：文案不夸大", weakPlan.verdict.label);

// (c) 触发 + 历史上扣费后正期望 + 胜率 ≥52 → 可考虑加仓
// 260 根：每 10 天一个循环（8 天 10 元 → 1 天 9.85 → 1 天 10）→ 跌破 MA20 后 5 日 +1.5%
const saw = [];
for (let k = 0; k < 26; k++) {
  for (let i = 0; i < 8; i++) saw.push({ c: 10 });
  saw.push({ c: 9.85 });
  saw.push({ c: 10 });
}
const sawBars = mkBars(saw);
const addPlan = buildStrategyPlan({
  bars: sawBars, kind: "etf",
  quote: Q({ price: 9.85, prevClose: 10, pct: -1.5, high: 9.86, low: 9.84, open: 10, quoteTime: qtimeFor(sawBars) }),
});
const ma = addPlan.plays.find((p) => p.key === "ma20_add");
ok(ma && ma.enough === true && ma.winRate === 100 && ma.avgNet > 0, "结论：回踩加仓样本够 + 胜率 100% + 扣费后正期望", JSON.stringify(ma));
ok(addPlan.verdict.key === "add" && addPlan.verdict.label === "可考虑加仓" && addPlan.verdict.playKey === "ma20_add",
  "结论：触发 + 正期望 + 胜率≥52 → 可考虑加仓", JSON.stringify(addPlan.verdict));
ok(addPlan.verdict.tone === "up" && addPlan.verdict.why.includes("MA20") && addPlan.verdict.why.includes("100%"),
  "结论：why 带触发事实 + 历史胜率", addPlan.verdict.why);
ok(addPlan.best && addPlan.best.key === "ma20_add" && addPlan.best.positive === true, "结论：best = 胜率最高的回踩加仓（正期望）", JSON.stringify(addPlan.best));

// (d) 隔日 T 自己就是最强项时 → 可做隔日 T
const sawUp = [];
{
  let c = 10;
  for (let k = 0; k < 26; k++) {
    sawUp.push({ c }); c *= 0.97; sawUp.push({ c });
    for (let j = 0; j < 3; j++) { c *= 1.015; sawUp.push({ c }); }
  }
}
const upBars = mkBars(sawUp);
const upPlan = buildStrategyPlan({
  bars: upBars, kind: "etf",
  quote: Q({ price: sawUp[sawUp.length - 1].c * 0.97, prevClose: sawUp[sawUp.length - 1].c, pct: -3, high: sawUp[sawUp.length - 1].c * 0.975, low: sawUp[sawUp.length - 1].c * 0.965, quoteTime: qtimeFor(upBars) }),
});
ok(upPlan.ok === true, "结论：锯齿上行数据回测 ok", String(upPlan.ok));
ok(upPlan.plays.find((p) => p.key === "dip_buy").winRate === 100, "结论：锯齿数据里「逢跌买」胜率 100%", String(upPlan.plays.find((p) => p.key === "dip_buy").winRate));
ok(upPlan.verdict.key === "t_overnight" && upPlan.verdict.label === "可做隔日 T" && upPlan.verdict.playKey === "dip_buy",
  "结论：逢跌买（隔日 T）最强 → 可做隔日 T", JSON.stringify(upPlan.verdict));
ok(upPlan.verdict.why.includes("今天跌 3.00%"), "结论：why 说清今天跌了多少", upPlan.verdict.why);

// (e) 没有一条扣费后为正 → best.positive=false（不假装有「赚钱策略」）
const downBars = mkBars(Array.from({ length: 200 }, (_, i) => ({ c: 10 * Math.pow(0.9985, i) })));
const downPlan = buildStrategyPlan({ bars: downBars, quote: Q({ price: downBars[199].close, prevClose: downBars[198].close, pct: -0.15, high: downBars[199].close, low: downBars[199].close, quoteTime: qtimeFor(downBars) }), kind: "etf" });
ok(downPlan.ok === true, "结论：单边下跌数据回测 ok", String(downPlan.ok));
const anyPositive = downPlan.plays.some((p) => p.enough && (p.avgNet ?? 0) > 0);
ok(anyPositive === false, "结论：单边下跌里没有一条打法扣费后为正", JSON.stringify(downPlan.plays.map((p) => [p.key, p.avgNet])));
ok(downPlan.best && downPlan.best.positive === false, "结论：全亏时 best.positive=false（不吹成赚钱策略）", JSON.stringify(downPlan.best));
ok(downPlan.verdict.key === "none", "结论：全亏 → none", JSON.stringify(downPlan.verdict));

// ============ 7) HTTP：watch 回包里的 plan ============
const w = await get("watch", { code: "sh600519", scale: "5" });
ok(w.status === 200 && w.body.ok === true, "HTTP：watch 200 ok", String(w.status));
const pl = w.body.plan;
ok(!!pl && pl.ok === true && pl.days >= 120, "HTTP：watch 回包带 plan（ok / days）", JSON.stringify(pl)?.slice(0, 100));
ok(pl.costPct === 0.16, "HTTP：贵州茅台按股票成本 0.16%", String(pl.costPct));
ok(Array.isArray(pl.plays) && pl.plays.length === 5, "HTTP：五种打法都在", String(pl.plays?.length));
ok(pl.plays.every((p) => typeof p.name === "string" && p.name.length > 0 && typeof p.rule === "string" && p.rule.length > 0
  && ["overnight", "dip_buy", "sell_spike", "ma20_add", "breakout_add"].includes(p.key)
  && typeof p.n === "number" && p.n >= 0
  && (p.winRate === null || (p.winRate >= 0 && p.winRate <= 100))
  && (p.avgNet === null || Number.isFinite(p.avgNet))
  && typeof p.enough === "boolean" && p.enough === (p.n >= PLAN_CONFIG.minSamples)
  && typeof p.todayTrigger === "boolean" && typeof p.todayNote === "string"),
  "HTTP：每种打法字段齐全、enough = (n≥20)", JSON.stringify(pl.plays?.map((p) => [p.key, p.n, p.enough])));
ok(pl.verdict && ["add", "t_overnight", "t_sell", "none"].includes(pl.verdict.key) && typeof pl.verdict.why === "string" && pl.verdict.why.length > 10
  && typeof pl.verdict.label === "string" && pl.verdict.label.length > 0 && ["up", "muted"].includes(pl.verdict.tone),
  "HTTP：verdict 结构 + 文案齐全", JSON.stringify(pl.verdict)?.slice(0, 160));
ok(pl.verdict.key !== "up" && !pl.verdict.label.includes("必"), "HTTP：结论不是「必涨」这种话");
ok(pl.baseline && pl.baseline.n > 0 && typeof pl.baseline.winRate === "number", "HTTP：带基准（随便买持 10 日）", JSON.stringify(pl.baseline)?.slice(0, 100));
ok(typeof pl.note === "string" && pl.note.includes("不构成投资建议") && pl.note.includes("不是未来概率"), "HTTP：带口径脚注");
ok(pl.from < pl.to && pl.to < pl.asOf, "HTTP：回测区间都在行情日期之前（今天不算样本）", `${pl.from}→${pl.to} vs ${pl.asOf}`);
ok(pl.best === null || (typeof pl.best.name === "string" && typeof pl.best.winRate === "number" && typeof pl.best.positive === "boolean"),
  "HTTP：best 结构（胜率最高那条）", JSON.stringify(pl.best));

// 今日触发与行情自洽（今天最新价 vs MA20 / 20 日新高 / 涨跌 / 最高）
const q = w.body.quote;
if (q && Number.isFinite(q.price)) {
  const P = (k) => pl.plays.find((p) => p.key === k);
  ok(P("sell_spike").todayTrigger === (q.prevClose > 0 && q.high >= q.prevClose * (1 + PLAN_CONFIG.spikePct)), "HTTP：先卖后买触发与「最高 ≥ 昨收×1.01」一致",
    `${q.high}/${q.prevClose}`);
  ok(P("dip_buy").todayTrigger === (q.pct != null && q.pct <= -PLAN_CONFIG.dipPct * 100), "HTTP：逢跌买触发与「涨跌幅 ≤ −2%」一致", String(q.pct));
  if (Math.abs(q.price - pl.ma20) > 0.01) {
    ok(P("ma20_add").todayTrigger === (q.price < pl.ma20), "HTTP：回踩加仓触发与「现价 < MA20」一致", `${q.price} vs ${pl.ma20}`);
  }
  if (Math.abs(q.price - pl.hi20) > 0.01) {
    ok(P("breakout_add").todayTrigger === (q.price > pl.hi20), "HTTP：突破加仓触发与「现价 > 20 日新高」一致", `${q.price} vs ${pl.hi20}`);
  }
}

// ETF 的成本是 0.06%；场外基金没有 plan；指数也有（成本按 0.02% 参照）
const wEtf = await get("watch", { code: "sh588940", scale: "5" });
ok(wEtf.body.plan?.ok === true && wEtf.body.plan.costPct === 0.06, "HTTP：ETF 的 plan 用 0.06% 成本", String(wEtf.body.plan?.costPct));
const wFund = await get("watch", { code: "f000217", scale: "240" });
ok(wFund.status === 200 && wFund.body.ok === true && wFund.body.plan == null, "HTTP：场外基金没有 plan（按净值成交，不做日内/隔日回测）", JSON.stringify(wFund.body.plan));
const wIdx = await get("watch", { code: "sh000001", scale: "5" });
ok(wIdx.body.plan?.ok === true && wIdx.body.plan.costPct === 0.02, "HTTP：指数也能算 plan（成本 0.02% 参照）", String(wIdx.body.plan?.costPct));

// 换周期不影响 plan（固定按日线）
const wDaily = await get("watch", { code: "sh600519", scale: "240" });
if (wDaily.body.plan?.ok && pl.ok) {
  ok(wDaily.body.plan.days === pl.days && wDaily.body.plan.from === pl.from && wDaily.body.plan.to === pl.to,
    "HTTP：5 分钟档与日 K 档的 plan 同一份（固定按日线）", `${wDaily.body.plan.days} vs ${pl.days}`);
  ok(wDaily.body.plan.plays.every((p, i) => p.n === pl.plays[i].n && p.winRate === pl.plays[i].winRate),
    "HTTP：两档的各打法样本/胜率一致");
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
