// M13 市场状态（趋势市闸门）+ 板块趋势/拐点 —— HTTP e2e
// 用法：先起测试服务（PORT=8011 DB_DEV=memory node server.mjs），再 node scripts/m13-market-e2e.mjs
const B = process.env.BASE ?? "http://127.0.0.1:8011/functions/v1/app";

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

const uid = (await post("create_user", { name: "m13趋势市" })).body?.user?.id;
ok(!!uid, "create_user", JSON.stringify(uid));
const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

// ---------- 1) action=market ----------
const mk = await get("market");
ok(mk.status === 200 && mk.body.ok === true, "GET market 200", `${mk.status} ${JSON.stringify(mk.body).slice(0, 200)}`);
const m = mk.body;
ok(m.regime && typeof m.regime.score === "number" && m.regime.score >= 0 && m.regime.score <= 100, "regime.score 0-100", String(m.regime?.score));
ok(["bull", "range", "weak", "bear"].includes(m.regime?.state), "regime.state 取值合法", String(m.regime?.state));
ok(typeof m.regime?.label === "string" && m.regime.label.length > 0, "regime.label 中文标签", m.regime?.label);
ok(m.regime?.gated === (m.regime.score < m.regime.gateBelow), "gated = score < gateBelow（闸门口径一致）",
  JSON.stringify({ score: m.regime.score, gate: m.regime.gateBelow, gated: m.regime.gated }));
const expectState = m.regime.score >= 65 ? "bull" : m.regime.score >= 40 ? "range" : m.regime.score >= 25 ? "weak" : "bear";
ok(m.regime.state === expectState, "score → state 映射一致", `${m.regime.score} → ${m.regime.state} (期望 ${expectState})`);
ok(m.regime.cooldownDays >= 1 && m.regime.gateBelow > 0, "闸门参数随响应下发（供 UI 展示）", JSON.stringify({ cd: m.regime.cooldownDays, below: m.regime.gateBelow }));
ok(typeof m.regime.advice === "string" && m.regime.advice.length > 4, "regime.advice 口径说明", m.regime.advice?.slice(0, 24));

// 指数
ok(Array.isArray(m.indices) && m.indices.length === 3, "3 个宽基指数", String(m.indices?.length));
ok(m.indices.every((i) => i.ok && ["up", "recover", "range", "down"].includes(i.trend) && typeof i.score === "number"),
  "指数趋势字段完整（trend/score）", JSON.stringify(m.indices?.map((i) => [i.name, i.trend, i.score])));
ok(m.indices.every((i) => i.ma20 != null && i.ma60 != null && i.ret20 != null && i.dd250 != null),
  "指数指标齐全（MA20/MA60/20日/回撤）", JSON.stringify(m.indices?.map((i) => [i.name, i.ma20, i.ma60, i.ret20, i.dd250])));

// 板块
ok(Array.isArray(m.sectors) && m.sectors.length === 18, "18 个板块代理（行业/主题 ETF）", String(m.sectors?.length));
const secOk = m.sectors.filter((s) => s.ok);
ok(secOk.length === 18, "板块 K 线全部取到（18/18）", String(secOk.length));
ok(secOk.every((s) => s.name && s.group && /^(sh|sz)\d{6}$/.test(s.code)), "板块标识完整（name/group/code）",
  JSON.stringify(secOk.slice(0, 2).map((s) => [s.name, s.group, s.code])));
ok(secOk.every((s) => ["up", "recover", "range", "down"].includes(s.trend)), "板块趋势取值合法", JSON.stringify([...new Set(secOk.map((s) => s.trend))]));
ok(secOk.every((s) => s.ma20 != null && s.ma60 != null && s.ma120 != null && s.ret5 != null && s.ret60 != null && s.dd250 != null),
  "板块指标齐全（MA20/60/120、5/60日、回撤）", JSON.stringify(Object.keys(secOk[0] ?? {})));
ok(secOk.every((s) => typeof s.score === "number" && s.score >= 0 && s.score <= 100), "板块 score 0-100", JSON.stringify(secOk.map((s) => s.score).slice(0, 5)));
ok(secOk.every((s) => s.rel20 == null || typeof s.rel20 === "number"), "板块相对沪深300 强弱字段", JSON.stringify(secOk.slice(0, 3).map((s) => s.rel20)));
// 趋势档位与 score 收敛规则一致
const bandOk = secOk.every((s) => (s.trend === "up" ? s.score >= 65 : s.trend === "down" ? s.score <= 40 : s.trend === "recover" ? s.score >= 45 && s.score <= 80 : s.score >= 30 && s.score <= 70));
ok(bandOk, "score 与趋势档位自洽（向上≥65 / 向下≤40 / 修复45-80 / 震荡30-70）",
  JSON.stringify(secOk.filter((s) => !(s.trend === "up" ? s.score >= 65 : s.trend === "down" ? s.score <= 40 : s.trend === "recover" ? s.score >= 45 && s.score <= 80 : s.score >= 30 && s.score <= 70)).map((s) => [s.name, s.trend, s.score])));

// 拐点
const turns = secOk.filter((s) => s.turn);
ok(turns.every((s) => ["up", "down"].includes(s.turn.type) && s.turn.daysAgo >= 0 && s.turn.daysAgo <= 10
  && typeof s.turn.why === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s.turn.date)),
  "拐点字段完整且都在最近 10 个交易日内", JSON.stringify(turns.map((s) => [s.name, s.turn.type, s.turn.kind, s.turn.daysAgo])));
ok(turns.every((s) => ["reclaim60", "break60", "golden", "death", "slope60"].includes(s.turn.kind)), "拐点类型合法",
  JSON.stringify([...new Set(turns.map((s) => s.turn.kind))]));
ok(turns.length === 0 || turns.length <= 18, "拐点数量合理（不强制造拐点）", String(turns.length));
console.log(`  · 今日拐点：${turns.map((s) => `${s.name}${s.turn.type === "up" ? "↑" : "↓"}${s.turn.daysAgo === 0 ? "今日" : `${s.turn.daysAgo}日前`}`).join("、") || "无"}`);

// 广度与计数一致
const cnt = m.regime.counts;
ok(cnt.total === secOk.length && cnt.up + cnt.recover + cnt.range + cnt.down === cnt.total,
  "广度计数自洽（四类相加=总数）", JSON.stringify(cnt));
const breadthExpect = secOk.length ? Math.round(((cnt.up + cnt.recover) / secOk.length) * 10000) / 100 : null;
ok(m.regime.breadth == null || Math.abs(m.regime.breadth - breadthExpect) < 0.02, "breadth = (向上+修复)/总数", `${m.regime.breadth} vs ${breadthExpect}`);
const sumIdx = m.indices.reduce((s, i) => s + (i.score ?? 0) * i.weight, 0);
ok(Math.abs(m.regime.indexScore - sumIdx) < 0.05, "indexScore = 指数加权分", `${m.regime.indexScore} vs ${sumIdx}`);
const expectScore = Math.round((m.regime.indexScore * 0.55 + m.regime.breadth * 0.45) * 100) / 100;
ok(Math.abs(m.regime.score - expectScore) < 0.02, "总分 = 指数 55% + 板块广度 45%", `${m.regime.score} vs ${expectScore}`);
console.log(`  · 市场状态：${m.regime.label} ${m.regime.score}/100（指数 ${m.regime.indexScore} · 广度 ${m.regime.breadth}% · 闸门${m.regime.gated ? "开启" : "关闭"}）`);

// 缓存
const mk2 = await get("market");
ok(mk2.body.cached === true, "第二次命中 run_state 快照缓存", String(mk2.body.cached));
ok(mk2.ms < 800, "缓存命中响应快（<800ms）", `${mk2.ms}ms`);
ok(mk2.body.regime.score === m.regime.score, "缓存内容与首次一致", `${mk2.body.regime.score}`);
const mkNoUid = await get("market");
ok(mkNoUid.status === 200, "market 免 user_id（公开行情）", String(mkNoUid.status));

// ---------- 2) dashboard / signals 里的趋势市 ----------
await post("add_position", {
  user_id: uid, asset_type: "etf", code: "sh510300", name: "沪深300ETF",
  quantity: "1000", cost_price: "6.0", opened_date: "2026-09-01",
});
const refresh1 = await post("refresh", { user_id: uid });
ok(refresh1.body.ok === true, "refresh 生成建议", JSON.stringify(refresh1.body).slice(0, 120));
await sleep(200);
const dash = await get("dashboard", { user_id: uid });
ok(dash.body.market?.regime?.state === m.regime.state, "dashboard 附带趋势市（与 market 一致）",
  `${dash.body.market?.regime?.state} vs ${m.regime.state}`);
const advices = dash.body.advices ?? [];
ok(Array.isArray(advices), "dashboard.advices 数组", String(advices?.length));
const gatedOn = m.regime.gated;
const buyRules = new Set(["F1", "E1", "G1"]);
const buyAdvs = advices.filter((a) => buyRules.has(a.rule_id) && (a.action === "buy" || a.action === "watch"));
if (gatedOn) {
  // 当天是否有补仓类信号取决于行情：没有补仓建议时「有没有被降级」无从谈起，
  // 所以断言写成「凡是补仓建议都必须被降级」，而不是要求当天一定有补仓建议（那是数据依赖，会随机红）。
  const gated = advices.filter((a) => a.detail?.gated);
  ok(buyAdvs.every((a) => a.detail?.gated && a.action === "watch"),
    "闸门开启：补仓类建议全部被降级为 watch（无补仓信号时本条自然成立）",
    JSON.stringify(advices.map((a) => [a.rule_id, a.action, !!a.detail?.gated])));
  ok(advices.filter((a) => a.action === "buy").length === 0, "闸门开启：没有任何 buy 漏出闸门",
    JSON.stringify(advices.filter((a) => a.action === "buy").map((a) => a.rule_id)));
  ok(gated.every((a) => a.action === "watch" && a.severity === "info"), "降级后 action=watch / severity=info",
    JSON.stringify(gated.map((a) => [a.rule_id, a.action, a.severity])));
  ok(gated.every((a) => a.reason.includes("已限流")), "降级文案写明限流", gated.map((a) => a.reason.slice(-40)).join(" | "));
  ok(gated.every((a) => a.detail.gated.state && a.detail.gated.label && typeof a.detail.gated.score === "number"),
    "detail.gated 带 state/label/score", JSON.stringify(gated[0]?.detail?.gated));
} else {
  ok(buyAdvs.every((a) => !a.detail?.gated), "闸门关闭：补仓建议保持 buy、不降级", JSON.stringify(buyAdvs.map((a) => [a.rule_id, a.action])));
}
const sells = advices.filter((a) => a.action === "sell");
ok(sells.every((a) => !a.detail?.gated), "卖出建议永不被闸门降级", JSON.stringify(sells.map((a) => a.rule_id)));

// 同日重复 refresh 必须幂等（否则点两次刷新，限流建议会凭空消失）
const refresh2 = await post("refresh", { user_id: uid });
const dash2 = await get("dashboard", { user_id: uid });
const sig1 = advices.map((a) => `${a.rule_id}|${a.action}|${a.code}`).sort().join(",");
const sig2 = (dash2.body.advices ?? []).map((a) => `${a.rule_id}|${a.action}|${a.code}`).sort().join(",");
ok(refresh2.body.ok === true && sig1 === sig2, "同日重算幂等（建议集合不变）", `${sig1} → ${sig2}`);
ok((dash2.body.advices ?? []).length === advices.length, "同日重算建议条数不变", `${(dash2.body.advices ?? []).length} vs ${advices.length}`);

// 找机会（M20 取代 signals）也带同一份趋势市，且闸门口径由它派生
const opp = await get("opportunities", { scope: "pool", user_id: uid });
ok(opp.body.ok === true, "opportunities 正常返回", JSON.stringify(opp.body).slice(0, 120));
ok(opp.body.env?.regime?.label === m.regime.label, "找机会附带同一份趋势市标签",
  `${opp.body.env?.regime?.label} vs ${m.regime.label}`);
ok(Math.abs((opp.body.env?.regime?.score ?? -1) - m.regime.score) < 0.01, "趋势分与 market 一致",
  `${opp.body.env?.regime?.score} vs ${m.regime.score}`);
ok(["ok", "caution", "pause"].includes(opp.body.env?.regime?.gate), "闸门是三态之一", String(opp.body.env?.regime?.gate));

// ---------- 3) 建议页/前端契约 ----------
ok(dash.body.advice_date === today || typeof dash.body.advice_date === "string", "advice_date 形状", String(dash.body.advice_date));
ok(typeof m.universe?.gate_below === "number" && m.universe?.sectors === 18, "universe 元信息（赛道数/闸门阈值）", JSON.stringify(m.universe));
ok(m.benchmark?.code === "sh000300" && typeof m.benchmark?.ret20 === "number", "基准（沪深300 20 日涨幅）", JSON.stringify(m.benchmark));

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
