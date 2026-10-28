// M12 交易系统 e2e against local memory server (:8011)
// 覆盖：自选股设置、监测范围（持仓 stock/etf + 自选，排除场外基金）、三策略结构、
// 触发去重与已读、回测接口与缓存、按信号记交易（add_trade/delete_trade 联动）。
// 断言不依赖具体涨跌数值，任何时段跑都应全绿。
const B = "http://127.0.0.1:8011/functions/v1/app";
let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
};
const todayCN = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

async function get(action, params = {}) {
  const qs = new URLSearchParams({ action, ...params });
  const t0 = Date.now();
  const r = await fetch(`${B}?${qs}`);
  const body = await r.json().catch(() => null);
  return { status: r.status, ms: Date.now() - t0, body };
}
async function post(action, body) {
  const r = await fetch(`${B}?action=${action}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => null);
  return { status: r.status, body: data };
}

// ---------- 准备用户与持仓 ----------
const suffix = Math.random().toString(36).slice(2, 8);
const cr = await post("create_user", { name: `m12信号${suffix}` });
ok(cr.status === 200 && cr.body?.user?.id, "创建测试用户", JSON.stringify(cr.body));
const uid = cr.body.user.id;

const p1 = await post("add_position", { user_id: uid, asset_type: "stock", code: "sh600519", name: "贵州茅台", quantity: "100", cost_price: "1300", opened_date: todayCN() });
const p2 = await post("add_position", { user_id: uid, asset_type: "etf", code: "sh510300", name: "沪深300ETF", quantity: "1000", cost_price: "4.5", opened_date: todayCN() });
const p3 = await post("add_position", { user_id: uid, asset_type: "fund", code: "110022", name: "测试基金", quantity: "100", cost_price: "1.5", opened_date: todayCN() });
ok(p1.status === 200 && p1.body?.ok && p2.body?.ok && p3.body?.ok, "添加股票/ETF/基金持仓", JSON.stringify([p1.body, p2.body, p3.body].map((b) => b?.error ?? "ok")));

const st = await post("set_settings", { user_id: uid, data: { watchlist: [{ code: "sz000001", name: "平安银行" }] } });
ok(st.status === 200 && st.body?.ok, "保存自选股设置", JSON.stringify(st.body));
const stBack = await get("settings", { user_id: uid });
ok(Array.isArray(stBack.body?.settings?.watchlist) && stBack.body.settings.watchlist[0]?.code === "sz000001",
  "自选股设置可回读", JSON.stringify(stBack.body?.settings?.watchlist));

// ---------- 信号面板 ----------
const bad = await get("signals");
ok(bad.status === 400 && bad.body?.error === "invalid_user_id", "signals 必须带 user_id", JSON.stringify(bad.body));

const d = await get("signals", { user_id: uid });
ok(d.status === 200 && d.body?.ok === true, "signals 接口可用", `status=${d.status} error=${d.body?.error}`);
if (!d.body?.ok) { console.log(`\nRESULT: ${pass} passed, ${fail} failed`); process.exit(1); }
const sig = d.body;

ok(sig.market && typeof sig.market.isOpen === "boolean" && typeof sig.market.label === "string",
  "market 状态（开盘中/已收盘/休市）", JSON.stringify(sig.market));
ok(sig.strategies?.length === 3 && ["trend", "reversion", "volume"].every((k) => sig.strategies.some((s) => s.key === k && s.label && s.desc)),
  "三策略元信息齐全", JSON.stringify(sig.strategies?.map((s) => s.key)));
ok(sig.count === 3, "监测 3 只（股票+ETF+自选；场外基金被排除）", `count=${sig.count} items=${JSON.stringify(sig.items?.map((i) => i.code))}`);

const byCode = Object.fromEntries((sig.items ?? []).map((i) => [i.code, i]));
const mt = byCode.sh600519, etf = byCode.sh510300, watch = byCode.sz000001;
ok(mt && mt.asset_type === "stock" && mt.held === true && !!mt.position_id, "股票：持仓标记 + position_id", JSON.stringify(mt && [mt.asset_type, mt.held, mt.position_id]));
ok(etf && etf.asset_type === "etf" && etf.held === true, "ETF：纳入监测", JSON.stringify(etf && [etf.asset_type, etf.held]));
ok(watch && watch.asset_type === "watch" && watch.held === false && watch.position_id === null, "自选股：不误标为持仓", JSON.stringify(watch && [watch.asset_type, watch.held]));
ok(mt && mt.price > 0 && mt.pct != null && mt.ok === true, "行情字段（现价/涨跌幅）", JSON.stringify(mt && [mt.price, mt.pct, mt.ok]));
ok(mt && mt.strategies?.length === 3, "每只标的返回三策略状态", JSON.stringify(mt && mt.strategies?.map((s) => `${s.key}:${s.level}`)));
ok(mt && mt.strategies.every((s) => Array.isArray(s.reasons) && s.reasons.length >= 1 && s.reasons.every((x) => typeof x === "string" && x.length > 4)),
  "每个策略都有可读触发理由", JSON.stringify(mt && mt.strategies.map((s) => s.reasons.length)));
ok(mt && ["ma20", "ma60", "rsi14", "devMa20", "hh20"].every((k) => k in mt.metrics), "关键指标齐备", JSON.stringify(mt && Object.keys(mt.metrics)));
ok(mt && mt.stance && ["buy", "sell", null].includes(mt.stance.side) && ["triggered", "near", "idle"].includes(mt.stance.level)
  && Array.isArray(mt.stance.strategies), "stance 结构正确", JSON.stringify(mt?.stance));
ok(mt && typeof mt.intraday === "boolean" && (mt.lastDate ?? "").match(/^\d{4}-\d{2}-\d{2}$/),
  "盘中标记 + 数据日期", JSON.stringify(mt && [mt.intraday, mt.lastDate]));
ok(sig.banner && typeof sig.banner.fresh_count === "number" && typeof sig.banner.unacked_count === "number" && Array.isArray(sig.banner.list),
  "banner（未读触发）结构", JSON.stringify(sig.banner && [sig.banner.fresh_count, sig.banner.unacked_count]));

// 去重：同一交易日重复拉取不产生新的触发记录
const d2 = await get("signals", { user_id: uid });
ok(d2.body?.ok === true && d2.body.banner.fresh_count === 0, "触发记录按交易日去重（第二次拉取无新增）",
  `fresh=${d2.body?.banner?.fresh_count}`);
ok(d2.body.banner.unacked_count === sig.banner.unacked_count, "未读数在两次拉取间一致",
  `${sig.banner.unacked_count} vs ${d2.body?.banner?.unacked_count}`);

// 已读
const ack = await post("ack_signal", { user_id: uid });
ok(ack.status === 200 && ack.body?.ok === true && ack.body.acked === sig.banner.unacked_count, "一键已读：确认数与未读数一致",
  JSON.stringify(ack.body));
const d3 = await get("signals", { user_id: uid });
ok(d3.body?.banner?.unacked_count === 0, "已读后未读清零", JSON.stringify(d3.body?.banner));

// ---------- 回测 ----------
const badBt = await get("backtest", { code: "600519" });
ok(badBt.status === 400 && badBt.body?.error === "invalid_code", "回测拒绝无前缀代码", JSON.stringify(badBt.body));

const bt1 = await get("backtest", { code: "sh600519" });
ok(bt1.status === 200 && bt1.body?.ok === true, "回测接口可用", `status=${bt1.status} error=${bt1.body?.error}`);
const bts = bt1.body?.strategies ?? [];
ok(bt1.body?.bars >= 150 && bts.length === 3, "回测取到足够 K 线且覆盖三策略", `bars=${bt1.body?.bars} n=${bts.length}`);
ok(bts.every((s) => s.trades >= 0 && (s.winRate == null || (s.winRate >= 0 && s.winRate <= 100)) && (s.avgRetPct == null || typeof s.avgRetPct === "number")),
  "回测统计字段在合理区间", JSON.stringify(bts.map((s) => [s.key, s.trades, s.winRate, s.avgRetPct])));
ok(typeof bt1.body?.benchmarkPct === "number", "回测带同期买入持有基准", String(bt1.body?.benchmarkPct));
ok(bts.every((s) => s.maxDrawdownPct == null || s.maxDrawdownPct <= 0), "最大回撤为负或空", JSON.stringify(bts.map((s) => s.maxDrawdownPct)));
const bt2 = await get("backtest", { code: "sh600519" });
ok(bt2.body?.cached === true && bt2.ms < 300, "回测二次调用命中缓存（<300ms）", `cached=${bt2.body?.cached} ms=${bt2.ms}`);

// ---------- 按信号记交易 ----------
const px = (mt?.price ?? 1300).toFixed(2);
const tr = await post("add_trade", {
  user_id: uid, position_id: mt.position_id, side: "buy",
  quantity: "100", price: px, trade_date: todayCN(),
});
ok(tr.status === 200 && tr.body?.ok === true, "按信号记买入成功", JSON.stringify(tr.body));
const trList = await get("trades", { user_id: uid });
// 注意：add_position 本身会生成一笔开仓流水（@ cost_price），只认「按信号记」的这笔（价格=现价）
const mine = (trList.body?.trades ?? []).filter((t) => t.position_id === mt.position_id && Number(t.price) === Number(px));
ok(mine.length === 1 && mine[0].side === "buy" && Number(mine[0].quantity) === 100, "按信号记录的交易已落库", JSON.stringify(mine));
const del = await post("delete_trade", { user_id: uid, id: mine[0].id });
ok(del.status === 200 && del.body?.ok === true, "清理测试流水", JSON.stringify(del.body?.error ?? "ok"));
const trList2 = await get("trades", { user_id: uid });
ok((trList2.body?.trades ?? []).every((t) => Number(t.price) !== Number(px) || t.position_id !== mt.position_id),
  "清理后流水中不再有该笔信号交易", JSON.stringify((trList2.body?.trades ?? []).map((t) => t.price)));

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
