// M10 定投扣款即时进流水 + 待确认自动折算 e2e（design 6.13）
// 跑本地 :8011 memory 库（须用 DB_DEV_FILE 起服务，见 DB_FILE），绝不写线上。
//
// 断言与钟点无关的三条确定化路径：
//   ① QDII（f017437）今天扣款 → 确认日=今天，其净值 T+2 才公布 → 必然「到期但净值未到」→ 待确认行；
//   ② 国内基金（f110020）在上一个交易日扣款 → 该日净值早已公布 → 立即入账；
//   ③ 「净值后来公布了」= 时间推进 → 直接把 run_state 队列项的 navDate 前移到有净值的日期
//      （补齐器的唯一输入就是 code+navDate，等价于等到净值出来再刷新，但不依赖真实钟点）。
// 同一份脚本要能在 workspace/scripts（../functions）和部署仓库 frontend/scripts（../../functions）两处跑，
// 所以相对深度做成候选；两处副本保持逐字节相同。
const req = async (rel) => {
  for (const c of [`../${rel}`, `../../${rel}`]) {
    try { return await import(c); } catch { /* 试下一个深度 */ }
  }
  throw new Error(`cannot_resolve:${rel}`);
};
const { isTradingDayOf, nextTradingDay } = await req("functions/handler.mjs");
const { fetchFundNavHistory } = await req("functions/quotes.mjs");
import { DatabaseSync } from "node:sqlite";

const B = process.env.M10_BASE ?? "http://127.0.0.1:8011/functions/v1/app";
const DB_FILE = process.env.M10_DB_FILE ?? "/tmp/guanjia-m10.sqlite";

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
};
const near = (a, b, eps = 0.01) => Math.abs(Number(a) - Number(b)) <= eps;
const round2 = (n) => Math.round(Number(n) * 100) / 100;
async function get(action, params = {}) {
  const qs = new URLSearchParams({ action, ...params });
  const r = await fetch(`${B}?${qs}`);
  return { status: r.status, body: await r.json() };
}
async function post(action, body) {
  const r = await fetch(`${B}?action=${action}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}
const addDays = (s, n) => {
  const d = new Date(`${s}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const weekday = (s) => new Date(`${s}T00:00:00Z`).getUTCDay();
const prevTd = (s) => { let d = s; do { d = addDays(d, -1); } while (!isTradingDayOf(d)); return d; };
const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const lastTd = prevTd(today);                                     // 净值必然已公布
const lastSat = (() => { let d = today; while (weekday(d) !== 6) d = addDays(d, -1); return d; })();
const orderSat = (() => { let d = addDays(today, 1); while (weekday(d) !== 6) d = addDays(d, 1); return d; })();
// 上游净值独立取一遍，用来验证「行价格 == 该行日期的净值」这条日期口径（不复用后端缓存）
const navOf = async (pureCode, date) => {
  const list = await fetchFundNavHistory(pureCode, 15).catch(() => []);
  const hit = list.find((d) => d.date === date);
  return hit && Number(hit.nav) > 0 ? Number(hit.nav) : null;
};

// run_state 队列直改：服务端空闲时开、读完即关（sqlite 单语句短事务，不会撞锁）
function patchNavwait(userId, fn) {
  const db = new DatabaseSync(DB_FILE);
  try {
    const key = `navwait:${userId}`;
    const row = db.prepare("SELECT value FROM run_state WHERE key = ?").get(key);
    if (!row) throw new Error(`no_navwait_queue_for:${userId}`);
    const next = fn(JSON.parse(String(row.value)));
    db.prepare("UPDATE run_state SET value = ? WHERE key = ?").run(JSON.stringify(next), key);
    return next;
  } finally { db.close(); }
}

const u = await post("create_user", { name: `定投流水${Date.now()}` });
const uid = u.body.user.id;
const dash = async () => (await get("dashboard", { user_id: uid })).body;
const tr = async () => (await get("trades", { user_id: uid })).body.trades;
const planOf = async (pid) =>
  (await get("dcas", { user_id: uid })).body.plans.find((p) => p.position_id === pid) ?? null;
const posOf = (body, code) => body.positions.find((p) => p.code === code);

// ---------------- fixtures ----------------
const p1 = await post("add_position", { user_id: uid, code: "f017437", asset_type: "fund",
  quantity: "100", cost_price: "1.5", opened_date: "2026-06-01" });
const p2 = await post("add_position", { user_id: uid, code: "f110020", asset_type: "fund",
  quantity: "1000", cost_price: "1.5", opened_date: "2026-06-01" });
const p3 = await post("add_position", { user_id: uid, code: "f000001", asset_type: "fund",
  quantity: "500", cost_price: "1.2", opened_date: "2026-06-01" });
ok(p1.body.ok && p2.body.ok && p3.body.ok, "三只场外基金建仓",
  JSON.stringify([p1.status, p2.status, p3.status]));
const d0 = await dash();
const qiId = posOf(d0, "f017437").id, dId = posOf(d0, "f110020").id, wId = posOf(d0, "f000001").id;
const base = { qQty: Number(posOf(d0, "f017437").quantity), qCost: Number(posOf(d0, "f017437").cost_price),
  dQty: Number(posOf(d0, "f110020").quantity), dCost: Number(posOf(d0, "f110020").cost_price) };

// ---------------- ② 立即入账 + 日期口径（净值已到 → 当场写 source=dca） ----------------
const addDom = await post("add_dca", { user_id: uid, position_id: dId, amount: "100",
  freq: "daily", start_date: lastTd });
ok(addDom.body.ok && Number(addDom.body.billed) >= 1, "国内基金每日定投 ¥100 自上一交易日起创建即补记",
  JSON.stringify(addDom.body).slice(0, 160));
await dash();                                          // 再触发一次，验证幂等
const rowsDom = (await tr()).filter((t) => t.position_id === dId);
const atLastTd = rowsDom.filter((t) => t.trade_date === lastTd);
ok(atLastTd.length === 1, "上一交易日那笔扣款只产生 1 条流水", JSON.stringify(rowsDom.map((r) => [r.trade_date, r.source])));
ok(atLastTd[0]?.source === "dca", "净值已到 → 直接写 source=dca", atLastTd[0]?.source);
const navLastTd = await navOf("110020", lastTd);
ok(navLastTd != null && Number(atLastTd[0]?.price) === navLastTd, "入账净值 = 该行日期的净值（旧口径会 +1 天错配）",
  `${atLastTd[0]?.price} vs ${navLastTd}`);
// 逐行校验：每条已折算定投行的 price 都必须等于「它自己 trade_date 那天的净值」——
// 旧口径把日期记成 T+1 却用 T 日净值，这条会直接红。
const perRowNav = await Promise.all(rowsDom.filter((t) => t.source === "dca").map(async (t) => ({
  date: t.trade_date, price: Number(t.price), nav: await navOf("110020", t.trade_date),
})));
ok(perRowNav.length >= 1 && perRowNav.every((r) => r.nav != null && r.price === r.nav),
  "逐行校验：定投行价格 = 该行日期的净值", JSON.stringify(perRowNav));
const net100 = 100 / 1.0015;                              // 申购费默认 0.15%，扣款额视为毛额
ok(near(Number(atLastTd[0]?.quantity), Math.round((net100 / navLastTd) * 100) / 100, 1e-9),
  "份额 = 净申购 / 确认日净值", `${atLastTd[0]?.quantity} vs ${net100 / navLastTd}`);
ok(near(Number(atLastTd[0]?.fee), round2(100 - net100), 0.005), "申购费 = 毛额 - 净额", atLastTd[0]?.fee);
ok(near(Number(atLastTd[0]?.net_amount), round2(Number(atLastTd[0]?.quantity) * navLastTd), 0.01),
  "净额 = 份额 × 净值", atLastTd[0]?.net_amount);
ok((await planOf(dId))?.last_billed_date >= lastTd, "last_billed_date 已推进", (await planOf(dId))?.last_billed_date);

// 与「同一天手工金额式申购」完全一致（用户选定的统一口径）
const manDom = await post("add_trade", { user_id: uid, position_id: dId, side: "buy",
  price: "", quantity: "", amount: 100, trade_date: lastTd });
ok(manDom.body.ok, "同基金同日手工金额式申购 ¥100", JSON.stringify(manDom.body).slice(0, 160));
const manRow = (await tr()).find((t) => t.position_id === dId && t.trade_date === lastTd && t.source === "manual");
ok(manRow && Number(manRow.price) === Number(atLastTd[0].price), "手工单与定投档到同一个确认日净值",
  `${manRow?.price} vs ${atLastTd[0]?.price}`);
ok(manRow && manRow.quantity === atLastTd[0].quantity, "手工单与定投行份额完全相同",
  `${manRow?.quantity} vs ${atLastTd[0]?.quantity}`);
ok(manRow && Number(manRow.fee) === Number(atLastTd[0].fee), "手工单与定投行申购费相同",
  `${manRow?.fee} vs ${atLastTd[0]?.fee}`);

// 持仓 = 建仓 + Σ(定投行份额)，成本按投入毛额摊入（手工行也在内，故单独用定投行算下界）
const dDom = await dash();
const dcaDomRows = (await tr()).filter((t) => t.position_id === dId && t.source === "dca");
const sumQty = dcaDomRows.reduce((s, t) => s + Number(t.quantity), 0);
const domNow = posOf(dDom, "f110020");
ok(Number(domNow.quantity) > base.dQty + sumQty - 1e-6, "定投份额已计入持仓",
  `${domNow.quantity} vs ${base.dQty}+${sumQty}`);
const expectCost = (base.dQty * base.dCost + 100 * dcaDomRows.length + 100) / Number(domNow.quantity);
ok(near(Number(domNow.cost_price), expectCost, 0.02), "成本按买入投入总额摊入",
  `${domNow.cost_price} vs ${expectCost}`);

// ---------------- ①⑥ 到期但净值未到 → 立刻出现待确认定投行 ----------------
const addQ = await post("add_dca", { user_id: uid, position_id: qiId, amount: "50",
  freq: "daily", start_date: today });
ok(addQ.body.ok, "QDII 基金每日定投 ¥50 自今天开始", JSON.stringify(addQ.body).slice(0, 160));
await dash();
const rowsQ1 = (await tr()).filter((t) => t.position_id === qiId);
const pend = rowsQ1.filter((t) => t.source === "navwait");
ok(pend.length === 1, "①到期且净值未到 → 当场 1 条待确认定投行（不再静默等净值）",
  JSON.stringify(rowsQ1.map((r) => [r.trade_date, r.source])));
ok(pend[0]?.dca === true, "trades 对定投待确认行露出 dca:true", JSON.stringify(pend[0]));
ok(pend[0]?.trade_date === today && pend[0]?.nav_date === today, "待确认行日期=扣款日=确认日",
  `${pend[0]?.trade_date}/${pend[0]?.nav_date}`);
ok(pend[0]?.publish_date === addDays(today, 2), "⑥ QDII 预计自动入账日=确认日+2", pend[0]?.publish_date);
ok(Number(pend[0]?.quantity) === 0 && Number(pend[0]?.net_amount) === 50 && Number(pend[0]?.price) === 0,
  "占位行份额 0、金额=扣款额", JSON.stringify([pend[0]?.price, pend[0]?.quantity, pend[0]?.net_amount]));
const qAfterPend = posOf(await dash(), "f017437");
ok(Number(qAfterPend.quantity) === base.qQty && Number(qAfterPend.cost_price) === base.qCost,
  "待确认期间份额/成本不变（不污染持仓）", `${qAfterPend.quantity}/${qAfterPend.cost_price}`);
ok((await planOf(qiId))?.last_billed_date === today, "待确认同样推进 last_billed_date（钱已扣）",
  (await planOf(qiId))?.last_billed_date);

// ---------------- ② 幂等：重复 dashboard/refresh 不产生第二条 ----------------
const cntBefore = (await tr()).length;
const billBefore = (await planOf(qiId))?.last_billed_date;
await dash();
await post("refresh", { user_id: uid });
await dash();
const after2 = await tr();
ok(after2.length === cntBefore, "重复触发不新增任何流水行", `${after2.length} vs ${cntBefore}`);
ok(after2.filter((t) => t.position_id === qiId && t.source === "navwait").length === 1,
  "待确认定投行仍只有 1 条（队列 (planId,occ) 去重）");
ok((await planOf(qiId))?.last_billed_date === billBefore, "游标不重复前进", (await planOf(qiId))?.last_billed_date);

// 手工待确认行不沾 dca 标记（回归保护：M6.4 手工路径）
const manSat = await post("add_trade", { user_id: uid, position_id: wId, side: "buy",
  price: "", quantity: "", amount: 200, trade_date: orderSat });
ok(manSat.body.ok, "周末手工金额式申购（确认日在未来，净值必然未到）", JSON.stringify(manSat.body).slice(0, 160));
const allNow = await tr();
const manPend = allNow.find((t) => t.position_id === wId && t.source === "navwait" && t.trade_date === orderSat);
ok(manPend?.dca === false, "手工待确认行 dca:false（只有定投自动补记为 true）", JSON.stringify(manPend));
ok(allNow.every((t) => t.source === "navwait" || t.dca === undefined), "普通流水行不掺 dca 字段");

// ---------------- ⑤ 周六扣款：确认日=下一交易日（不多顺延一天） ----------------
const wkSatTd = nextTradingDay(lastSat);
const snapQtyW = Number(posOf(await dash(), "f000001").quantity);
const addW = await post("add_dca", { user_id: uid, position_id: wId, amount: "30",
  freq: "weekly", wday: 6, start_date: lastSat });
ok(addW.body.ok, "每周六定投 ¥30 自上个周六起", JSON.stringify(addW.body).slice(0, 160));
await dash();
const rowsW = (await tr()).filter((t) => t.position_id === wId && t.trade_date !== orderSat);
const wPend = rowsW.find((t) => t.source === "navwait");
const wDca = rowsW.find((t) => t.source === "dca");
ok(!!wPend || !!wDca, "⑤ 周六那笔扣款当场就有行（立即入账或待确认，不再静默）",
  JSON.stringify(rowsW.map((r) => [r.trade_date, r.source])));
const wNavDate = wDca ? wDca.trade_date : wPend?.nav_date;
ok(wNavDate === wkSatTd, "⑤ 周六扣款 → 确认日=下一交易日", `${wNavDate} vs ${wkSatTd}`);
ok(!rowsW.some((t) => (t.source === "dca" ? t.trade_date : t.nav_date) === addDays(wkSatTd, 1)),
  "⑤ 不再出现旧口径的「确认日再 +1」");
if (wDca) {
  const n = await navOf("000001", wkSatTd);
  ok(n != null && Number(wDca.price) === n, "⑤ 周六扣款按下一交易日净值入账", `${wDca.price} vs ${n}`);
} else {
  ok(wPend?.trade_date === lastSat, "⑤ 待确认行落在扣款日（周六）", wPend?.trade_date);
}
ok((await planOf(wId))?.last_billed_date === lastSat, "⑤ 周六那次扣款游标落在扣款日",
  (await planOf(wId))?.last_billed_date);
const wNowQty = Number(posOf(await dash(), "f000001").quantity);
ok(near(wNowQty, snapQtyW + (wDca ? Number(wDca.quantity) : 0), 1e-6),
  "⑤ 待确认不加份额、立即入账才加份额", `${wNowQty} vs ${snapQtyW}+${wDca ? wDca.quantity : 0}`);

// ---------------- ③ 净值公布 → 自动折算、来源回写 dca ----------------
// patch 目标不能写死上一交易日：QDII 净值 T+2，「昨天」的净值常常尚未公布（例：10-13 跑本脚本时
// f017437 最新只公布到 10-09）。改用该基金实际已公布的最新净值日——折算链路与具体日期无关，依旧
// 满足「与钟点无关」的脚本约定；上游窗口不可用时跳过 ③/④ 而不是误报。
const qdiiHist = await fetchFundNavHistory("017437", 15).catch(() => []);
const qdiiFillDate = qdiiHist.filter((d) => Number(d.nav) > 0).map((d) => String(d.date))
  .sort().find((d) => d < today) ?? null; // 必须严格早于今天，否则补齐器仍视为「未公布」
if (!qdiiFillDate) {
  console.log("SKIP ③/④：上游 QDII 净值窗口不可用（fetchFundNavHistory 为空），折算链路由其余套件覆盖");
} else {
const pendId = pend[0].id;
patchNavwait(uid, (list) => list.map((x) => (x.tradeId === pendId ? { ...x, navDate: qdiiFillDate } : x)));
const rf = await post("refresh", { user_id: uid });
ok(rf.body.ok, "净值到位后 refresh 触发折算", JSON.stringify(rf.body).slice(0, 120));
const filled = (await tr()).find((t) => t.id === pendId);
const qNav = await navOf("017437", qdiiFillDate);
ok(filled?.source === "dca", "③ 折算完成后来源回写 dca（不是 manual）", filled?.source);
ok(filled?.trade_date === qdiiFillDate, "③ 流水日期改为确认净值日", `${filled?.trade_date} vs ${qdiiFillDate}`);
ok(qNav != null && Number(filled?.price) === qNav, "③ 回填的净值就是确认日净值", `${filled?.price} vs ${qNav}`);
ok(Number(filled?.quantity) > 0, "③ 份额已折算", filled?.quantity);
ok(near(Number(filled?.quantity), Math.round((50 / 1.0015 / qNav) * 100) / 100, 1e-9),
  "③ 折算份额与「同日同额定投/手工」算法一致", filled?.quantity);
ok(near(Number(filled?.fee), round2(50 - 50 / 1.0015), 0.005), "③ 折算补上申购费", filled?.fee);
ok(filled?.nav_date === undefined && filled?.dca === undefined, "③ 折算后不再是待确认行（nav_date/dca 不掺）",
  JSON.stringify([filled?.nav_date, filled?.dca]));
const qFilledQty = Number(filled?.quantity) || 0;
ok(near(Number(posOf(await dash(), "f017437").quantity), base.qQty + qFilledQty, 1e-6),
  "③ 折算份额一次性计入持仓", posOf(await dash(), "f017437").quantity);
const rowsQ3 = (await tr()).filter((t) => t.position_id === qiId);
ok(rowsQ3.filter((t) => t.source === "dca").length === 1 && !rowsQ3.some((t) => t.source === "navwait"),
  "③ 折算不重复建行（建仓手工行 + 1 条 dca 行）",
  JSON.stringify(rowsQ3.map((r) => [r.trade_date, r.source])));
await post("refresh", { user_id: uid });
await dash();
const rowsQ3b = (await tr()).filter((t) => t.position_id === qiId);
ok(rowsQ3b.filter((t) => t.source === "dca").length === 1 && !rowsQ3b.some((t) => t.source === "navwait"),
  "③ 折算写了 dca:{planId}:{occ} 幂等键：再刷新不产生新行",
  JSON.stringify(rowsQ3b.map((r) => [r.trade_date, r.source])));

// ---------------- ④ 删除待确认定投行 = 手工更正，该期不再自动重记 ----------------
const todayRowsBefore = (await tr()).filter((t) => t.position_id === qiId).length;
await post("delete_dca", { user_id: uid, id: (await planOf(qiId)).id });
const addQ2 = await post("add_dca", { user_id: uid, position_id: qiId, amount: "50",
  freq: "daily", start_date: today });
ok(addQ2.body.ok, "重建 QDII 定投计划（新 planId → 新幂等键）", JSON.stringify(addQ2.body).slice(0, 120));
await dash();
const pend2 = (await tr()).find((t) => t.position_id === qiId && t.source === "navwait");
ok(!!pend2 && pend2.dca === true, "重建后又生成 1 条待确认定投行", JSON.stringify(pend2));
const del = await post("delete_trade", { user_id: uid, id: pend2.id });
ok(del.body.ok, "删除该待确认行", JSON.stringify(del.body).slice(0, 120));
await dash();
await post("refresh", { user_id: uid });
await dash();
const after4 = (await tr()).filter((t) => t.position_id === qiId);
ok(!after4.some((t) => t.source === "navwait"), "④ 删除后不再自动重记（无待确认行）",
  JSON.stringify(after4.map((r) => [r.trade_date, r.source])));
ok(after4.length === todayRowsBefore, "④ 只删掉那一行，历史已折算行保留", after4.length);
ok((await planOf(qiId))?.last_billed_date === today, "④ 删除不回退游标（该期视为手工更正）",
  (await planOf(qiId))?.last_billed_date);
ok(near(Number(posOf(await dash(), "f017437").quantity), base.qQty + qFilledQty, 1e-6),
  "④ 删除待确认行不影响已折算持仓", posOf(await dash(), "f017437").quantity);
const q4nav = (await tr()).filter((t) => t.position_id === qiId).length;
ok(q4nav === todayRowsBefore, "④ 该持仓流水行数回到删除前", `${q4nav} vs ${todayRowsBefore}`);
} // end if (qdiiFillDate) — ③/④ 折算与删除链路

// ---------------- 今日页：只渲染持仓态，定投待确认行不额外产生行 ----------------
const tRes = await get("today", { user_id: uid });
ok(tRes.body.ok, "today 接口可用", JSON.stringify(tRes.body).slice(0, 120));
const todayCodes = (tRes.body.groups ?? []).flatMap((g) => g.rows.map((r) => r.code));
ok(new Set(todayCodes).size === 3 && !todayCodes.includes(undefined),
  "今日页行数=持仓数（待确认定投行不额外加行、也不影响既有行）", JSON.stringify(todayCodes));

console.log(`\nRESULT ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
