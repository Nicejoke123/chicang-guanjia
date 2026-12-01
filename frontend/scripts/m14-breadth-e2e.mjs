// M14 行业宽度（申万一级 31 行业）—— HTTP e2e
// 用法：先起测试服务（PORT=8011 DB_DEV=memory node server.mjs），再 node scripts/m14-breadth-e2e.mjs
// 口径交叉校验直接复用 functions/breadth.mjs 的纯函数，避免测试自己写一套公式变成「自证」。
import {
  INDUSTRY_UNIVERSE, SECTOR_INDUSTRY_MAP, scoreOf, zoneOf, mergeIndustries, BREADTH_CONFIG,
} from "../../functions/breadth.mjs";

const B = process.env.BASE ?? "http://127.0.0.1:8011/functions/v1/app";

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
};
const near = (a, b, tol = 0.15) => typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= tol;
const sum = (arr, f) => arr.reduce((a, x) => a + (Number(f(x)) || 0), 0);

async function get(action, params = {}) {
  const qs = new URLSearchParams({ action, ...params });
  const t0 = Date.now();
  const r = await fetch(`${B}?${qs}`);
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body, ms: Date.now() - t0 };
}
async function post(action, body) {
  const r = await fetch(`${B}?action=${action}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, body: d };
}

// ---------- 1) action=market 附带行业宽度 ----------
const t0 = Date.now();
const mk = await get("market");
const coldMs = Date.now() - t0;
ok(mk.status === 200 && mk.body.ok === true, "GET market 200", `${mk.status} ${JSON.stringify(mk.body).slice(0, 200)}`);
const m = mk.body;
const bw = m.breadth;
ok(!!bw && bw.ok === true, "响应附带 breadth 且 ok=true", JSON.stringify(bw?.ok));
ok(bw?.source === "sina_sw1", "宽度数据源标记（sina_sw1）", String(bw?.source));
ok(/^\d{4}-\d{2}-\d{2}$/.test(String(bw?.as_of)), "as_of 为交易日（yyyy-mm-dd）", String(bw?.as_of));
// 宽度是「当日盘中实时截面」，趋势市快照用**已完成**日线（盘中不会拿半根 K 线算趋势），
// 所以盘中两者日期允许差 1 个交易日：宽度既不早于趋势快照，也不超过它 +1 个自然交易日（周末/长假放宽到 5 天）。
{
  const bwD = Date.parse(`${bw?.as_of}T00:00:00Z`);
  const mkD = m.as_of ? Date.parse(`${m.as_of}T00:00:00Z`) : null;
  const diffDays = mkD == null ? null : Math.round((bwD - mkD) / 86400000);
  ok(
    mkD == null || (diffDays >= 0 && diffDays <= 5),
    "宽度交易日不早于趋势快照（盘中允许差 1 个交易日）",
    `${bw?.as_of} vs ${m.as_of}（差 ${diffDays} 天）`,
  );
}
ok(typeof bw?.at === "string" && Date.parse(bw.at) > 0, "at 为可解析时间戳", String(bw?.at));
ok(typeof bw?.cached === "boolean", "cached 标记存在", String(bw?.cached));
const wasCold = bw?.cached === false;
console.log(`  首取${wasCold ? "冷启动" : "命中缓存"}，耗时 ${coldMs}ms（趋势 + 宽度并行）`);

// ---------- 2) 行业清单与分类口径 ----------
const inds = bw?.industries ?? [];
ok(inds.length === 31, "申万一级 31 个行业全部下发", String(inds.length));
ok(JSON.stringify(inds.map((x) => x.code)) === JSON.stringify(INDUSTRY_UNIVERSE.map((x) => x.code)),
  "行业顺序与 INDUSTRY_UNIVERSE 一致（前端可稳定索引）", JSON.stringify(inds.map((x) => x.code).slice(0, 4)));
ok(JSON.stringify(inds.map((x) => x.name)) === JSON.stringify(INDUSTRY_UNIVERSE.map((x) => x.name)),
  "行业名称与分类表一致", JSON.stringify(inds.map((x) => x.name).slice(0, 4)));
const okInds = inds.filter((x) => x.ok);
ok(okInds.length >= 24, "有效行业 ≥24（允许个别上游抖动）", String(okInds.length));
ok(bw?.partial === (okInds.length < 31), "partial = 有效行业不足 31", JSON.stringify({ partial: bw?.partial, ok: okInds.length }));
ok(inds.every((x) => typeof x.count === "number"), "每个行业都有 count 字段（失败行业也带结构）", "");
ok(okInds.every((x) => x.count > 0), "有效行业成分家数 > 0", JSON.stringify(okInds.filter((x) => !(x.count > 0)).map((x) => x.name)));
ok(okInds.every((x) => x.adv + x.dec + x.flat === x.count), "行业家数守恒 adv+dec+flat=count",
  JSON.stringify(okInds.filter((x) => x.adv + x.dec + x.flat !== x.count).map((x) => [x.name, x.count, x.adv, x.dec, x.flat])));
ok(okInds.every((x) => near(x.advRatio, (100 * x.adv) / x.count, 0.15)), "行业上涨占比 = 上涨家数/家数",
  JSON.stringify(okInds.filter((x) => !near(x.advRatio, (100 * x.adv) / x.count, 0.15)).map((x) => [x.name, x.advRatio])));
ok(okInds.every((x) => typeof x.score === "number" || x.score === null), "行业宽度分字段类型合法", "");
ok(okInds.every((x) => near(x.strongPct, (100 * x.strong) / x.count, 0.2)), "强势占比与强势家数一致", "");
ok(okInds.every((x) => near(x.weakPct, (100 * x.weak) / x.count, 0.2)), "弱势占比与弱势家数一致", "");
ok(okInds.every((x) => x.score == null || (x.score >= 0 && x.score <= 100)), "宽度分落在 0-100",
  JSON.stringify(okInds.filter((x) => x.score != null && (x.score < 0 || x.score > 100)).map((x) => [x.name, x.score])));
ok(okInds.every((x) => x.score === scoreOf(x)), "行业宽度分 = scoreOf(行业统计)（服务端口径与纯函数一致）",
  JSON.stringify(okInds.filter((x) => x.score !== scoreOf(x)).map((x) => [x.name, x.score, scoreOf(x)])));
ok(okInds.every((x) => x.zone === zoneOf(x.score).zone && x.label === zoneOf(x.score).label),
  "行业档位/标签与宽度分一致", JSON.stringify(okInds.filter((x) => x.zone !== zoneOf(x.score).zone).map((x) => [x.name, x.score, x.zone])));
ok(okInds.every((x) => x.medChg == null || Math.abs(x.medChg) <= 21), "中位涨幅在涨跌停范围内",
  JSON.stringify(okInds.filter((x) => x.medChg != null && Math.abs(x.medChg) > 21).map((x) => [x.name, x.medChg])));
ok(okInds.every((x) => typeof x.amount === "number" && x.amount >= 0), "成交额为非负数字（亿元）", "");
ok(okInds.every((x) => typeof x.noquote === "number" && x.noquote >= 0), "无行情剔除家数已下发", "");
ok(okInds.every((x) => x.limitUp >= 0 && x.limitDown >= 0), "涨跌停家数为非负整数", "");
ok(okInds.find((x) => x.code === "270000")?.count >= 300, "电子成分股数量合理（>=300）",
  String(okInds.find((x) => x.code === "270000")?.count));

// 极少行业会出现「一个行业一整天全平」，若出现则说明数据有问题
ok(okInds.every((x) => x.flat < x.count), "没有整行业全平（数据未串行错位）",
  JSON.stringify(okInds.filter((x) => x.flat >= x.count).map((x) => x.name)));

// ---------- 3) 全市场聚合口径 ----------
const mkts = bw?.market ?? {};
ok(mkts.count === sum(okInds, (x) => x.count), "全市场家数 = 各行业家数之和", `${mkts.count} vs ${sum(okInds, (x) => x.count)}`);
ok(mkts.adv === sum(okInds, (x) => x.adv), "全市场上涨家数 = 各行业之和", `${mkts.adv} vs ${sum(okInds, (x) => x.adv)}`);
ok(mkts.dec === sum(okInds, (x) => x.dec), "全市场下跌家数 = 各行业之和", `${mkts.dec} vs ${sum(okInds, (x) => x.dec)}`);
ok(mkts.noquote === sum(okInds, (x) => x.noquote), "全市场无行情家数 = 各行业之和", `${mkts.noquote} vs ${sum(okInds, (x) => x.noquote)}`);
ok(near(mkts.advRatio, (100 * mkts.adv) / mkts.count, 0.15), "全市场上涨占比口径一致", String(mkts.advRatio));
ok(mkts.score === scoreOf(mkts), "全市场宽度分 = scoreOf(全市场统计)", `${mkts.score} vs ${scoreOf(mkts)}`);
ok(mkts.zone === zoneOf(mkts.score).zone && mkts.label === zoneOf(mkts.score).label, "全市场档位/标签一致",
  JSON.stringify([mkts.score, mkts.zone, mkts.label]));
ok(mkts.industries_ok === okInds.length && mkts.industries_total === 31, "industries_ok/total 正确",
  JSON.stringify([mkts.industries_ok, mkts.industries_total]));
const dist = mkts.distribution ?? {};
ok(Object.keys(dist).length === 5, "档位分布含 5 档", Object.keys(dist).join(","));
ok(sum(Object.values(dist).map((v) => v), (v) => v) === okInds.length, "档位分布合计 = 有效行业数",
  `${sum(Object.values(dist).map((v) => v), (v) => v)} vs ${okInds.length}`);
ok(Object.entries(dist).every(([z, n]) => n === okInds.filter((x) => x.zone === z).length), "各档位计数与行业 zone 一致",
  JSON.stringify(Object.entries(dist).map(([z, n]) => [z, n, okInds.filter((x) => x.zone === z).length])));
ok(near(mkts.amount, sum(okInds, (x) => x.amount), 1.5), "全市场成交额 ≈ 各行业之和（亿元，允许四舍五入）",
  `${mkts.amount} vs ${sum(okInds, (x) => x.amount)}`);
ok(mkts.count > 3000 && mkts.count < 6000, "全市场有效个股数量级合理（3000-6000）", String(mkts.count));
ok(mkts.medChg != null && Math.abs(mkts.medChg) <= 21, "全市场中位涨幅在合理范围", String(mkts.medChg));
// 宽度分与趋势市分数是两套口径：都在 0-100 但不该被混为一谈
ok(typeof m.regime?.score === "number" && typeof mkts.score === "number" && typeof m.regime?.breadth === "number",
  "三套口径同时存在（趋势分/板块广度/个股宽度），互不覆盖",
  JSON.stringify({ regime: m.regime?.score, etfBreadth: m.regime?.breadth, stockBreadth: mkts.score }));

// ---------- 4) 18 个 ETF 板块的宽度小标 ----------
const secs = m.sectors ?? [];
ok(secs.length === 18, "板块数量仍为 18（宽度是附加字段，不改结构）", String(secs.length));
ok(secs.every((s) => "bw" in s), "每个板块都带 bw 字段（无口径时为 null）", JSON.stringify(secs.filter((s) => !("bw" in s)).map((s) => s.name)));
const nullKeys = Object.entries(SECTOR_INDUSTRY_MAP).filter(([, v]) => !v).map(([k]) => k);
ok(nullKeys.every((k) => secs.find((s) => s.key === k)?.bw === null), "无 A 股行业口径的板块 bw=null（中概/红利/黄金）",
  JSON.stringify(nullKeys.map((k) => [k, secs.find((s) => s.key === k)?.bw])));
const mapped = secs.filter((s) => s.bw);
ok(mapped.length === 18 - nullKeys.length, "其余板块都有宽度小标", String(mapped.length));
const semi = secs.find((s) => s.key === "semi");
const elec = okInds.find((x) => x.code === "270000");
ok(semi?.bw?.count === elec?.count, "半导体宽度取电子行业全样本（count 一致）", `${semi?.bw?.count} vs ${elec?.count}`);
const medSec = secs.find((s) => s.key === "medicine");
const medInd = okInds.find((x) => x.code === "370000");
ok(medSec?.bw?.advRatio === medInd?.advRatio, "医药宽度 = 医药生物一级行业", `${medSec?.bw?.advRatio} vs ${medInd?.advRatio}`);
const tech = secs.find((s) => s.key === "tech")?.bw;
const techCount = ["270000", "710000", "730000"].reduce((a, c) => a + (okInds.find((x) => x.code === c)?.count ?? 0), 0);
ok(tech?.count === techCount, "科技=电子+计算机+通信 家数相加", `${tech?.count} vs ${techCount}`);
ok(["semi", "medicine", "bank", "liquor", "newcar", "solar"].every((k) => {
  const b = secs.find((s) => s.key === k)?.bw;
  return b && b.zone === zoneOf(b.score).zone && b.label === zoneOf(b.score).label;
}), "板块宽度小标档位自洽（score/zone/label）", "");
const semiMerged = mergeIndustries(okInds.filter((x) => SECTOR_INDUSTRY_MAP.semi.includes(x.code)));
ok(semi?.bw?.score === semiMerged?.score && semi?.bw?.advRatio === semiMerged?.advRatio && semi?.bw?.count === semiMerged?.count,
  "半导体宽度小标 = 电子行业合并结果（服务端与纯函数一致）",
  JSON.stringify([semi?.bw, semiMerged].map((x) => x && [x.score, x.advRatio, x.count])));

// ---------- 5) 历史快照（5 日均宽的原料） ----------
const hist = bw?.hist ?? [];
ok(Array.isArray(hist) && hist.length === 1, "首次上线只有当天 1 条宽度快照", String(hist?.length));
ok(hist[0]?.d === bw?.as_of, "快照日期 = as_of", `${hist[0]?.d} vs ${bw?.as_of}`);
ok(hist[0] && Object.keys(hist[0].ind ?? {}).length === okInds.length, "快照按行业记录上涨占比",
  String(Object.keys(hist[0]?.ind ?? {}).length));
ok(Object.values(hist[0]?.ind ?? {}).every((v) => v >= 0 && v <= 100), "快照上涨占比在 0-100", "");
ok(hist[0]?.m === mkts.advRatio, "快照记录全市场上涨占比", `${hist[0]?.m} vs ${mkts.advRatio}`);
ok(mkts.hist_days === hist.length && mkts.avg5 === null && mkts.chg5 === null,
  "样本不足时不编造 5 日均宽（avg5/chg5 为 null）", JSON.stringify([mkts.hist_days, mkts.avg5, mkts.chg5]));
ok(okInds.every((x) => x.avg5 === null && x.chg5 === null), "行业级 5 日均宽同样为 null（不伪造成 0）", "");

// ---------- 6) 缓存行为 ----------
const mk2 = await get("market");
const b2 = mk2.body.breadth;
ok(b2?.cached === true, "二次请求命中宽度快照缓存", String(b2?.cached));
ok(b2?.market?.count === mkts.count && b2?.market?.advRatio === mkts.advRatio, "缓存快照数值稳定", `${b2?.market?.advRatio}`);
ok(b2?.market?.hist_days === 1 && (b2?.hist ?? []).length === 1, "同一天多次刷新不会刷爆历史（按日期去重）",
  JSON.stringify([b2?.market?.hist_days, (b2?.hist ?? []).length]));
if (wasCold) {
  ok(mk2.ms < 1500, "缓存命中返回够快（<1.5s）", `${mk2.ms}ms`);
  ok(mk2.ms < coldMs, "缓存命中快于冷启动", `${mk2.ms}ms < ${coldMs}ms`);
}

// ---------- 7) 与 dashboard / signals 的兼容 ----------
const uid = (await post("create_user", { name: "m14宽度" })).body?.user?.id;
ok(!!uid, "create_user", String(uid));
const dash = await get("dashboard", { user_id: uid });
ok(dash.body.ok === true, "dashboard 正常返回（宽度不破坏既有接口）", String(dash.body.ok));
ok(dash.body.market?.regime?.state === m.regime.state, "dashboard 仍带趋势市（缓存一致）", String(dash.body.market?.regime?.state));
ok(dash.body.market?.breadth?.market?.advRatio === mkts.advRatio, "dashboard 附带宽度摘要（读缓存，无额外拉取）",
  JSON.stringify(dash.body.market?.breadth?.market?.advRatio));
// 找机会（M20 取代 signals）的 env 直接读这两份缓存：趋势市 + 宽度
const opp = await get("opportunities", { scope: "pool", user_id: uid });
ok(opp.body.ok === true && opp.body.env?.regime?.label === m.regime.label, "找机会带同一份趋势市（闸门不受宽度影响）",
  JSON.stringify(opp.body.env?.regime?.label));
ok(opp.body.env?.breadth?.up === mkts.adv && opp.body.env?.breadth?.down === mkts.dec,
  "找机会的宽度用上涨/下跌家数（与 market 一致）",
  `${JSON.stringify(opp.body.env?.breadth)} vs ${mkts.adv}/${mkts.dec}`);
ok(Array.isArray(opp.body.env?.hot) && opp.body.env.hot.length <= 3, "找机会带最挤行业（≤3 个）",
  String(opp.body.env?.hot?.length));
ok(BREADTH_CONFIG.cacheTtlMs === 15 * 60 * 1000 && bw?.universe?.cache_ttl_min === 15, "宽度快照 TTL=15 分钟",
  JSON.stringify([BREADTH_CONFIG.cacheTtlMs, bw?.universe?.cache_ttl_min]));
ok(bw?.universe?.taxonomy?.includes("申万一级"), "响应自带分类口径说明（供 UI 展示）", String(bw?.universe?.taxonomy));

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
