// M6.1/M6.2/M6.4 交易录入 e2e against local memory server (:8011)
//   M6.4 金额式申购（quantity:"" + amount，或 "1000元" 直传）
//   M6.2 自动净值（price 留空 → 确认日净值；未公布则 source=navwait 待补）
//   M6.1 场内佣金（add_position/add_trade 的 body.fee，买入入成本、卖出扣到手）
// 时间无关断言：待补路径用「下一个周六」下单 → 确认日=未来交易日，净值必然尚未公布。
// 同一份脚本要能在 workspace/scripts（../functions）和部署仓库 frontend/scripts（../../functions）两处跑，
// 相对深度做成候选，两处副本保持逐字节相同。
const req = async (rel) => {
  for (const c of [`../${rel}`, `../../${rel}`]) {
    try { return await import(c); } catch { /* 试下一个深度 */ }
  }
  throw new Error(`cannot_resolve:${rel}`);
};
const { isTradingDayOf, nextTradingDay } = await req("functions/handler.mjs");

const B = "http://127.0.0.1:8011/functions/v1/app";
let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
};
const near = (a, b, eps = 0.01) => Math.abs(Number(a) - Number(b)) <= eps;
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
// 交易日历直接复用后端导出，避免两份实现漂移
const prevTd = (s) => { let d = s; do { d = addDays(d, -1); } while (!isTradingDayOf(d)); return d; };

const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const lastTd = prevTd(today);                    // 净值已公布的确认日
const orderSat = (() => { let d = addDays(today, 1); while (new Date(`${d}T00:00:00Z`).getUTCDay() !== 6) d = addDays(d, 1); return d; })();
const satNavDate = nextTradingDay(orderSat);      // 周末单确认日 = 下个交易日（未来）

const u = await post("create_user", { name: `净值录入${Date.now()}` });
const uid = u.body.user.id;

// ---------------- fixtures ----------------
const fundA = await post("add_position", { user_id: uid, code: "110020", asset_type: "fund",
  quantity: "1000", cost_price: "1.5", opened_date: "2026-06-01" });
ok(fundA.body.ok, "add fund 110020 (1000 @1.5)", JSON.stringify(fundA.body));
const fundB = await post("add_position", { user_id: uid, code: "000001", asset_type: "fund",
  quantity: "200", cost_price: "1", opened_date: "2026-06-01" });
ok(fundB.body.ok, "add fund 000001 (200 @1)", JSON.stringify(fundB.body));
const etfPos = await post("add_position", { user_id: uid, code: "sz159915", asset_type: "etf",
  quantity: "1000", cost_price: "2", fee: "5", opened_date: "2026-06-01" });
ok(etfPos.body.ok, "add etf sz159915 with 建仓佣金 ¥5", JSON.stringify(etfPos.body));
// 建仓佣金并入成本：(1000*2 + 5)/1000 = 2.005
ok(near(etfPos.body.position.cost_price, 2.005, 1e-6), "add_position fee 计入成本价",
  etfPos.body.position.cost_price);
const badFee = await post("add_position", { user_id: uid, code: "sh510300", asset_type: "etf",
  quantity: "100", cost_price: "3", fee: "-3", opened_date: "2026-06-01" });
ok(badFee.status === 400 && badFee.body.error === "invalid_fee", "add_position rejects invalid fee",
  JSON.stringify(badFee.body));
const afterBad = await get("dashboard", { user_id: uid });
ok(afterBad.body.positions.length === 3, "invalid fee 不落地持仓",
  String(afterBad.body.positions.length));

const posOf = (dash, key) => dash.positions.find((p) => String(p.code).includes(key));
const etfId = posOf(afterBad.body, "159915").id;
const fundAId = posOf(afterBad.body, "110020").id;
const fundBId = posOf(afterBad.body, "000001").id;

// ---------------- M6.1 场内佣金 ----------------
{
  const buy = await post("add_trade", { user_id: uid, position_id: etfId, side: "buy",
    price: "2.2", quantity: "100", fee: "3", trade_date: lastTd });
  ok(buy.body.ok === true, "场内买入带佣金入账", JSON.stringify(buy.body));
  ok(Number(buy.body.fee) === 3 && Number(buy.body.net_amount) === 220,
    "买入流水记录佣金与成交额", `${buy.body.fee}/${buy.body.net_amount}`);
  // 含费成本 = (1000*2.005 + 100*2.2 + 3) / 1100
  const expCost = (1000 * 2.005 + 100 * 2.2 + 3) / 1100;
  ok(near(buy.body.cost_price, expCost, 1e-5), "买入佣金摊入加权成本",
    `${buy.body.cost_price} vs ${expCost.toFixed(6)}`);
  ok(Number(buy.body.quantity) === 1100, "买入后份额 1100", buy.body.quantity);

  const sell = await post("add_trade", { user_id: uid, position_id: etfId, side: "sell",
    price: "2.5", quantity: "100", fee: "4", trade_date: lastTd });
  ok(sell.body.ok === true, "场内卖出带佣金入账", JSON.stringify(sell.body));
  ok(Number(sell.body.net_amount) === 246, "卖出到手 = 成交额 − 佣金", sell.body.net_amount);
  ok(near(sell.body.cost_price, expCost, 1e-5), "卖出佣金不改成本价", sell.body.cost_price);
  ok(Number(sell.body.quantity) === 1000, "卖出后份额 1000", sell.body.quantity);

  const noPrice = await post("add_trade", { user_id: uid, position_id: etfId, side: "buy",
    price: "", quantity: "100", trade_date: lastTd });
  ok(noPrice.status === 400 && noPrice.body.error === "invalid_trade",
    "场内空价后端拒绝（前端负责代填现价）", JSON.stringify(noPrice.body));
  const badFee2 = await post("add_trade", { user_id: uid, position_id: etfId, side: "buy",
    price: "2.2", quantity: "100", fee: "abc", trade_date: lastTd });
  ok(badFee2.status === 400 && badFee2.body.error === "invalid_fee", "add_trade rejects invalid fee",
    JSON.stringify(badFee2.body));
}

// ---------------- M6.2 自动净值（份额式，确认日净值已公布） ----------------
let autoNavPrice = null;
{
  const tr = await post("add_trade", { user_id: uid, position_id: fundAId, side: "buy",
    price: "", quantity: "500", trade_date: lastTd });
  ok(tr.body.ok === true && tr.body.pending === false,
    "价格留空→按确认日净值立即入账", JSON.stringify(tr.body).slice(0, 160));
  ok(tr.body.nav_date === lastTd, "nav_date = 确认日", `${tr.body.nav_date} vs ${lastTd}`);
  const nav = Number(tr.body.net_amount) / 500;
  autoNavPrice = nav;
  ok(nav > 0.5 && nav < 10, "净额/份额 = 确认日净值", String(nav));
  const pct = (Number(tr.body.fee) / Number(tr.body.net_amount)) * 100;
  ok(near(pct, 0.15, 0.02), "申购费率按默认 0.15% 计费", `${pct.toFixed(3)}%`);
  const rows = (await get("trades", { user_id: uid })).body.trades;
  const row = rows.find((x) => x.position_id === fundAId && Number(x.quantity) === 500);
  ok(row && near(row.price, nav, 0.001) && row.source === "manual",
    "待补消除后流水以真实净值/来源入账", JSON.stringify(row));
  const d2 = await get("dashboard", { user_id: uid });
  ok(Number(posOf(d2.body, "110020").quantity) === 1500, "自动净值买入后份额 1500",
    posOf(d2.body, "110020").quantity);
}

// ---------------- M6.4 金额式申购（已公布 → 立即折算份额） ----------------
{
  const tr = await post("add_trade", { user_id: uid, position_id: fundAId, side: "buy",
    price: "", quantity: "", amount: 1000, trade_date: lastTd });
  ok(tr.body.ok === true && tr.body.pending === false, "金额式申购立即折算", JSON.stringify(tr.body).slice(0, 160));
  ok(Number(tr.body.shares_added) > 0, "返回 shares_added", String(tr.body.shares_added));
  // 净申购 = 金额/(1+费率)，费用 = 金额 − 净申购
  const net = Number(tr.body.net_amount), fee = Number(tr.body.fee);
  ok(net > 0 && fee > 0, "金额式流水含费用", `${net}/${fee}`);
  const impliedNav = net / Number(tr.body.shares_added);
  ok(near(impliedNav, autoNavPrice, 0.001),
    "金额式与份额式取到同一确认日净值", `${impliedNav.toFixed(4)} vs ${autoNavPrice?.toFixed(4)}`);
  const d3 = await get("dashboard", { user_id: uid });
  const q3 = Number(posOf(d3.body, "110020").quantity);
  ok(near(q3, 1500 + Number(tr.body.shares_added), 0.01), "份额按折算值增加",
    `${q3} vs ${1500 + Number(tr.body.shares_added)}`);
  const prevCost = Number(tr.body.cost_price);
  ok(prevCost > 0, "成本加权后更新", String(prevCost));
  console.log(`INFO 金额式：¥1000 → ${tr.body.shares_added} 份 @ ${impliedNav.toFixed(4)}（费 ¥${fee}）`);

  // 「1000元」直传（后端录入约定，design 10.4）
  const asText = await post("add_trade", { user_id: uid, position_id: fundAId, side: "buy",
    price: "", quantity: "1000元", trade_date: lastTd });
  ok(asText.body.pending === false && Number(asText.body.shares_added) === Number(tr.body.shares_added),
    'quantity "1000元" 与 amount 同口径', JSON.stringify(asText.body).slice(0, 140));
  const asYen = await post("add_trade", { user_id: uid, position_id: fundAId, side: "buy",
    price: "", quantity: "¥1000", trade_date: lastTd });
  ok(asYen.body.pending === false && Number(asYen.body.shares_added) === Number(tr.body.shares_added),
    'quantity "¥1000" 与 amount 同口径', JSON.stringify(asYen.body).slice(0, 140));
}

// ---------------- M6.2/M6.4 待补净值单（source=navwait） ----------------
{
  const dBefore = await get("dashboard", { user_id: uid });
  const qtyBefore = Number(posOf(dBefore.body, "000001").quantity);
  const costBefore = Number(posOf(dBefore.body, "000001").cost_price);

  const shareOrder = await post("add_trade", { user_id: uid, position_id: fundBId, side: "buy",
    price: "", quantity: "300", trade_date: orderSat });
  ok(shareOrder.body.pending === true, "周末下单（确认日未到）→ 待补", JSON.stringify(shareOrder.body));
  ok(shareOrder.body.nav_date === satNavDate && shareOrder.body.nav_date > today,
    "待补单确认日 = 下一交易日", String(shareOrder.body.nav_date));

  const amountOrder = await post("add_trade", { user_id: uid, position_id: fundBId, side: "buy",
    price: "", quantity: "", amount: 500, trade_date: orderSat });
  ok(amountOrder.body.pending === true, "金额式周末下单 → 待补", JSON.stringify(amountOrder.body));
  ok(Number(amountOrder.body.quantity) === qtyBefore,
    "待补期间持仓份额不变（返回原份额）", String(amountOrder.body.quantity));

  const tr = await get("trades", { user_id: uid });
  const pend = tr.body.trades.filter((x) => x.position_id === fundBId && x.source === "navwait");
  ok(pend.length === 2, "两条待补流水落库", String(pend.length));
  const pShare = pend.find((x) => Number(x.quantity) === 300);
  ok(pShare && Number(pShare.price) === 0 && pShare.net_amount == null,
    "份额式待补行：price=0 / quantity 已知", JSON.stringify(pShare));
  const pAmt = pend.find((x) => Number(x.quantity) === 0);
  ok(pAmt && Number(pAmt.net_amount) === 500 && pAmt.fee == null,
    "金额式待补行：quantity=0 / net_amount=投入金额", JSON.stringify(pAmt));

  const dMid = await get("dashboard", { user_id: uid }); // 触发补齐器
  ok(Number(posOf(dMid.body, "000001").quantity) === qtyBefore,
    "净值未到→补齐器保持持仓不动", posOf(dMid.body, "000001").quantity);
  ok(Number(posOf(dMid.body, "000001").cost_price) === costBefore, "待补不污染成本",
    posOf(dMid.body, "000001").cost_price);
  await post("refresh", { user_id: uid });
  const dAgain = await get("dashboard", { user_id: uid });
  ok(Number(posOf(dAgain.body, "000001").quantity) === qtyBefore,
    "补齐器幂等（多次刷新仍不入账）", posOf(dAgain.body, "000001").quantity);

  // 删除待补行 = 同步出队，重放后持仓回到原值
  for (const x of pend) {
    const del = await post("delete_trade", { user_id: uid, id: x.id });
    ok(del.body.ok === true, `删除待补流水 ${x.id.slice(0, 8)}`, JSON.stringify(del.body).slice(0, 120));
  }
  const dAfterDel = await get("dashboard", { user_id: uid });
  ok(Number(posOf(dAfterDel.body, "000001").quantity) === qtyBefore,
    "删除待补行后持仓不变", posOf(dAfterDel.body, "000001").quantity);
  const tr2 = await get("trades", { user_id: uid });
  ok(!tr2.body.trades.some((x) => x.source === "navwait" && x.position_id === fundBId),
    "待补行已清空（不会再次自动补记）");
}

// ---------------- 卖出可用自动净值 ----------------
{
  const d = await get("dashboard", { user_id: uid });
  const f = posOf(d.body, "110020");
  const sell = await post("add_trade", { user_id: uid, position_id: f.id, side: "sell",
    price: "", quantity: "100", trade_date: lastTd });
  ok(sell.body.ok === true && sell.body.pending === false, "赎回可留空按确认日净值",
    JSON.stringify(sell.body).slice(0, 160));
  ok(Number(sell.body.net_amount) > 0 && Number(sell.body.fee) >= 0,
    "赎回费与到手净额已计算", `${sell.body.fee}/${sell.body.net_amount}`);
  const nav = Number(sell.body.net_amount) / 100 + Number(sell.body.fee) / 100;
  ok(nav > 0.5 && nav < 10, "赎回净额+费用 = 份额×净值", String(nav.toFixed(4)));
}

// ================= M9：3 点前 / 3 点后分档 + 「哪天能看到收益」 =================
const navDates = (params = {}) => get("navdates", params);
{
  const early = await navDates({ date: lastTd, after_close: "false" });
  ok(early.body.ok === true && early.body.is_trading_day === true
    && early.body.nav_date === lastTd && early.body.deferred === false,
    "navdates 3点前：确认净值日=下单当日", JSON.stringify(early.body));
  ok(early.body.publish_date === addDays(lastTd, 1),
    "3点前 → 当晚公布，次一个自然日起可见收益", String(early.body.publish_date));

  const late = await navDates({ date: lastTd, after_close: "true" });
  ok(late.body.nav_date === nextTradingDay(lastTd) && late.body.deferred === true
    && late.body.is_trading_day === true,
    "navdates 3点后：确认日顺延下一交易日", JSON.stringify(late.body));
  ok(late.body.publish_date === addDays(nextTradingDay(lastTd), 1),
    "3点后 → 可见日再晚一个自然日", String(late.body.publish_date));

  const sat = await navDates({ date: orderSat });
  ok(sat.body.is_trading_day === false && sat.body.nav_date === satNavDate
    && sat.body.deferred === true,
    "navdates 周六单：确认日=下一交易日", JSON.stringify(sat.body));
  ok(sat.body.publish_date === addDays(satNavDate, 1), "周六单可见日=确认日+1",
    String(sat.body.publish_date));

  const qdii = await navDates({ date: lastTd, after_close: "false", qdii: "true" });
  ok(qdii.body.qdii === true && qdii.body.publish_date === addDays(lastTd, 2),
    "QDII 净值 T+2 公布 → 可见日再多一天", JSON.stringify(qdii.body));

  const legacy = await navDates({ date: lastTd });
  ok(legacy.body.nav_date === lastTd,
    "缺省分档：历史日期不被当下钟点改写（旧客户端口径不变）", JSON.stringify(legacy.body));

  const bad = await navDates({ date: "2026-13-99" });
  ok(bad.status === 400 && bad.body.error === "invalid_date", "navdates 拒绝伪日期",
    JSON.stringify(bad.body));
  const far = await navDates({ date: "2020-01-01" });
  ok(far.status === 400 && far.body.error === "invalid_date", "navdates 拒绝超窗口日期",
    String(far.status));

  const omit = await navDates();
  ok(omit.body.ok === true && omit.body.trade_date === today,
    "navdates 缺省按今日", JSON.stringify(omit.body).slice(0, 160));

  const viaCode = await navDates({ date: lastTd, after_close: "false", code: "f017437" });
  // 与既有净值断言同源：都依赖真实基金档案接口，qdii 由后端 fundMeta 判定
  ok(viaCode.body.ok === true && viaCode.body.qdii === true
    && viaCode.body.publish_date === addDays(lastTd, 2),
    "navdates 带 code：后端按基金档案判 QDII（前端不复算日历）", JSON.stringify(viaCode.body));
  const bareCode = await navDates({ date: lastTd, after_close: "false", code: "017437" });
  ok(bareCode.body.qdii === false && bareCode.body.publish_date === addDays(lastTd, 1),
    "非 f 前缀 code 不做档案查询，按国内口径（前端须透传持仓 code）",
    JSON.stringify(bareCode.body));
}

// ---------------- add_trade 显式分档：两档确认日不同 ----------------
{
  const before = await get("trades", { user_id: uid });
  const seen = new Set(before.body.trades.map((x) => x.id));
  const qBefore = Number((await get("dashboard", { user_id: uid })).body.positions
    .find((p) => String(p.code).includes("110020")).quantity);

  const tEarly = await post("add_trade", { user_id: uid, position_id: fundAId, side: "buy",
    price: "", quantity: "50", trade_date: lastTd, after_close: false });
  const tLate = await post("add_trade", { user_id: uid, position_id: fundAId, side: "buy",
    price: "", quantity: "50", trade_date: lastTd, after_close: true });
  ok(tEarly.body.ok === true && tLate.body.ok === true, "同一日期两档均可录入",
    JSON.stringify(tLate.body).slice(0, 140));
  ok(tEarly.body.nav_date === lastTd && tLate.body.nav_date === nextTradingDay(lastTd),
    "after_close 显式改写确认净值日", `${tEarly.body.nav_date} / ${tLate.body.nav_date}`);
  ok(tEarly.body.pending === false, "3点前单：确认日净值已公布→立即入账",
    String(tEarly.body.pending));
  if (tLate.body.pending === true) {
    ok(tLate.body.publish_date === addDays(tLate.body.nav_date, 1)
      || (tLate.body.qdii && tLate.body.publish_date === addDays(tLate.body.nav_date, 2)),
      "3点后单：待确认响应带出自动入账日", JSON.stringify(tLate.body));
  } else {
    ok(tLate.body.nav_date > tEarly.body.nav_date, "3点后单顺延（当日净值已公布则立即入账）",
      JSON.stringify(tLate.body).slice(0, 140));
  }

  const after = await get("trades", { user_id: uid });
  const newIds = after.body.trades.filter((x) => !seen.has(x.id)).map((x) => x.id);
  ok(newIds.length === 2, "两档各生成一条流水", String(newIds.length));
  for (const id of newIds) await post("delete_trade", { user_id: uid, id });
  const cleaned = await get("dashboard", { user_id: uid });
  ok(Number(cleaned.body.positions.find((p) => String(p.code).includes("110020")).quantity)
    === qBefore, "清理分档测试单后持仓回到原值");
}

// ---------------- 待确认单 / 流水行 / 今日页的可见日 ----------------
{
  const amtOrder = await post("add_trade", { user_id: uid, position_id: fundBId, side: "buy",
    price: "", quantity: "", amount: 300, trade_date: orderSat });
  ok(amtOrder.body.pending === true && amtOrder.body.nav_date === satNavDate,
    "金额式周末单：确认日 = 下个交易日", JSON.stringify(amtOrder.body).slice(0, 160));
  ok(amtOrder.body.publish_date === addDays(satNavDate, amtOrder.body.qdii ? 2 : 1),
    "金额式待确认单带出「哪天自动入账」", String(amtOrder.body.publish_date));

  const tr = await get("trades", { user_id: uid });
  const row = tr.body.trades.find((x) => x.source === "navwait" && x.position_id === fundBId);
  ok(row && row.nav_date === satNavDate
    && row.publish_date === addDays(satNavDate, amtOrder.body.qdii ? 2 : 1),
    "流水接口给 navwait 行补出 nav_date/publish_date（不加表列）", JSON.stringify(row));
  const plain = tr.body.trades.find((x) => x.source !== "navwait");
  ok(plain && plain.publish_date === undefined, "普通流水不掺可见日", JSON.stringify(plain));
  if (row) await post("delete_trade", { user_id: uid, id: row.id });

  // 今日页 pending 行：单独用一只净值滞后的 QDII 基金验证（不污染主用户持仓计数）
  const u2 = await post("create_user", { name: `可见日${Date.now()}` });
  const uid2 = u2.body.user.id;
  await post("add_position", { user_id: uid2, code: "017437", asset_type: "fund",
    quantity: "100", cost_price: "1.5", opened_date: "2026-06-01" });
  const t2 = await get("today", { user_id: uid2 });
  const q = (t2.body.groups ?? []).flatMap((g) => g.rows).find((r) => String(r.code).includes("017437"));
  ok(q && q.status === "pending" && /^\d{4}-\d{2}-\d{2}$/.test(q.visible_date ?? "")
    && q.visible_date > (q.ref_date ?? ""),
    "今日页 pending 基金行给出预计可见日",
    JSON.stringify(q && [q.status, q.ref_date, q.visible_date]));
  if (q?.visible_date) {
    const expVisible = addDays(nextTradingDay(q.ref_date ?? t2.body.anchor_date), q.is_qdii ? 2 : 1);
    ok(q.visible_date === expVisible, "今日页可见日与 navdates 同口径（QDII 再晚一天）",
      `${q.visible_date} vs ${expVisible}（is_qdii=${q.is_qdii}）`);
  }

  const t = await get("today", { user_id: uid });
  const fundRows = (t.body.groups ?? []).filter((g) => g.type === "fund").flatMap((g) => g.rows);
  const pend = fundRows.filter((r) => r.status === "pending");
  if (!pend.length) console.log("INFO 今日页暂无 pending 基金行（可见日断言为空集通过）");
  ok(pend.every((r) => typeof r.visible_date === "string"
    && /^\d{4}-\d{2}-\d{2}$/.test(r.visible_date) && r.visible_date > (r.ref_date ?? "")),
    "今日页 pending 基金行标出预计可见日", JSON.stringify(pend.map((r) => [r.code, r.ref_date, r.visible_date])));
  ok(fundRows.filter((r) => r.status !== "pending").every((r) => r.visible_date == null),
    "非 pending 行不带可见日（避免误导）",
    JSON.stringify(fundRows.filter((r) => r.visible_date != null).map((r) => [r.code, r.status])));
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
