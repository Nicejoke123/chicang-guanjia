// M5 fee-model e2e against local memory server (:8011)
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
  return r.json();
}
async function post(action, body) {
  const r = await fetch(`${B}?action=${action}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}
const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

const u = await post("create_user", { name: `M5费用${Date.now()}` });
const uid = u.body.user.id;

// 1. add_position fund: fee-inclusive cost
let { body: ap } = await post("add_position", {
  user_id: uid, code: "000001", asset_type: "fund",
  quantity: "1000", cost_price: "1", opened_date: "2026-06-01",
});
const p1 = ap.position;
ok(p1.cost_price === "1.0015", "init cost 1.0015", `got ${p1.cost_price}`);
let tr = await get("trades", { user_id: uid });
let initTrade = tr.trades.find((t) => t.position_id === p1.id);
ok(near(initTrade.fee, 1.5) && near(initTrade.net_amount, 1000), "init trade fee 1.5 / net 1000",
  JSON.stringify(initTrade));

// 2. add_trade buy: fee = net*0.15%
let res = await post("add_trade", {
  user_id: uid, position_id: p1.id, side: "buy", quantity: "1000", price: "1.2", trade_date: "2026-06-05",
});
ok(near(res.body.fee, 1.8) && near(res.body.net_amount, 1200), "buy2 fee 1.8", JSON.stringify(res.body));
ok(near(res.body.cost_price, 1.10165, 0.0002), "weighted cost ~1.1017", res.body.cost_price);

// 3. add_trade sell: FIFO 0.5% tier (132 days)
res = await post("add_trade", {
  user_id: uid, position_id: p1.id, side: "sell", quantity: "500", price: "1.3", trade_date: today,
});
ok(near(res.body.fee, 3.25, 0.01), "sell1 fee 3.25", JSON.stringify(res.body));
ok(near(res.body.net_amount, 646.75, 0.01), "sell1 net 646.75", res.body.net_amount);

// 4. position FEE override: subscribePct 0.5%
res = await post("update_position", {
  user_id: uid, id: p1.id,
  overrides: { FEE: { subscribePct: 0.5, redeemPct: 0.5 } },
});
ok(res.body.ok === true, "override saved");
tr = await get("trades", { user_id: uid });
const buy2 = tr.trades.find((t) => t.position_id === p1.id && near(t.net_amount, 1200));
res = await post("add_trade", {
  user_id: uid, position_id: p1.id, side: "buy", quantity: "500", price: "1.4", trade_date: "2026-06-20",
});
ok(near(res.body.fee, 500 * 1.4 * 0.005, 0.01), "buy3 fee 3.5 (override 0.5%)", JSON.stringify(res.body));

// 5. sell spanning lots: 300 from buy1(0.5%) + 700 from buy2(0.5%)? lots now:
// buy1 1000@06-01, buy2 1000@06-05, buy3 500@06-20; sold 500 (FIFO from buy1) => lots 500/1000/500
// new sell 800: 500@buy1 + 300@buy2, all 0.5% tier => fee = 800*1.5*0.005 = 6
res = await post("add_trade", {
  user_id: uid, position_id: p1.id, side: "sell", quantity: "800", price: "1.5", trade_date: today,
});
ok(near(res.body.fee, 6, 0.02), "sell2 fee 6 across lots", JSON.stringify(res.body));
ok(near(res.body.net_amount, 1194, 0.02), "sell2 net 1194", res.body.net_amount);

// 6. punitive <7d tier: fresh position, buy then sell 3 days later
({ body: ap } = await post("add_position", {
  user_id: uid, code: "110020", asset_type: "fund",
  quantity: "1000", cost_price: "1", opened_date: "2026-06-01",
}));
const p2 = ap.position;
const d3 = new Date(Date.parse("2026-06-01") + 3 * 86400000).toISOString().slice(0, 10); // <7d sell
res = await post("add_trade", {
  user_id: uid, position_id: p2.id, side: "sell", quantity: "500", price: "1.05", trade_date: d3,
});
ok(near(res.body.fee, 500 * 1.05 * 0.015, 0.01), "punitive 1.5% fee", JSON.stringify(res.body));

// 7. delete_trade rebuild uses stored fees
tr = await get("trades", { user_id: uid });
const p2buy = tr.trades.find((t) => t.position_id === p2.id && t.side === "buy");
res = await post("add_trade", {
  user_id: uid, position_id: p2.id, side: "buy", quantity: "1000", price: "1.1", trade_date: "2026-06-10",
});
const costWith = res.body.cost_price;
tr = await get("trades", { user_id: uid });
res = await post("delete_trade", { user_id: uid, id: tr.trades.find(
  (t) => t.position_id === p2.id && t.side === "buy" && near(t.net_amount, 1100)).id });
ok(res.body.ok === true, "delete_trade ok");
tr = await get("trades", { user_id: uid });
// p2 now: buy1(1000@1, fee1.5) + sell(500@1.05) => qty 500, cost 1.0015
const dash1 = await get("dashboard", { user_id: uid });
const p2v = dash1.positions.find((p) => p.id === p2.id);
ok(near(p2v.quantity, "500", 0.001) && near(p2v.cost_price, 1.0015, 0.0002),
  "rebuild fee-aware (qty500 cost~1.0015)", JSON.stringify(p2v));

// 8. asset_type: stock->etf ok, fund->etf locked, fee stays null for non-fund
({ body: ap } = await post("add_position", {
  user_id: uid, code: "sh600519", asset_type: "stock",
  quantity: "100", cost_price: "1600", opened_date: "2026-06-01",
}));
const p3 = ap.position;
tr = await get("trades", { user_id: uid });
ok(tr.trades.find((t) => t.position_id === p3.id).fee == null, "stock init trade no fee");
res = await post("update_position", { user_id: uid, id: p3.id, asset_type: "etf" });
ok(res.body.ok === true, "stock->etf allowed");
res = await post("update_position", { user_id: uid, id: p1.id, asset_type: "etf" });
ok(res.status === 400 && res.body.error === "asset_type_locked", "fund->etf locked", JSON.stringify(res.body));

// 9. DCA auto-billing charges subscribe fee (override 0.5% on p1)
// populate ~60d NAV snapshots first (refresh does ensureHistory per code)
await post("refresh", { user_id: uid });
res = await post("add_dca", {
  user_id: uid, position_id: p1.id, amount: "1000", freq: "weekly", wday: "4", start_date: "2026-09-03",
});
const billed = res.body.billed;
ok(res.body.ok === true && billed >= 4, `dca billed>=4 got ${billed}`, JSON.stringify(res.body));
tr = await get("trades", { user_id: uid });
const dcaT = tr.trades.filter((t) => t.source === "dca");
// 收盘后（15:00 后）当日扣款按 T+1 待确认，落在 navwait 队列（price=0、dca:true），
// 故计费条数 = dca 行 + 定投待补单行
const pendingDca = () => tr.trades.filter((t) => t.source === "navwait" && t.dca === true).length;
const expectFee = round2(1000 - 1000 / 1.005);
ok(dcaT.length + pendingDca() === billed && dcaT.every((t) => near(t.fee, expectFee, 0.02)),
  "each dca trade fee ~4.98", `${JSON.stringify(dcaT.map((t) => t.fee))} dca=${dcaT.length} 待确认=${pendingDca()} billed=${billed}`);
// idempotent: dashboard GET bills nothing new
const dash2 = await get("dashboard", { user_id: uid });
tr = await get("trades", { user_id: uid });
ok(tr.trades.filter((t) => t.source === "dca").length + pendingDca() === billed, "dca idempotent on GET");
ok(dash2.fee_cfg_by_pos && near(dash2.fee_cfg_by_pos[p1.id].subscribePct, 0.5),
  "dashboard fee_cfg exposed", JSON.stringify(dash2.fee_defaults));

// 10. advice hint: fund sell advices carry net-proceeds note
await post("refresh", { user_id: uid });
const dash3 = await get("dashboard", { user_id: uid });
const fundSells = dash3.advices.filter((a) => a.asset_type === "fund" && a.action === "sell");
ok(fundSells.length === 0 || fundSells.every((a) =>
  a.reason.includes("到手约") && (a.detail?.redeemFee !== undefined)),
  "fund sell advices show redeem fee", JSON.stringify(fundSells.slice(0, 2)));
const withFee = fundSells.find((a) => Number(a.detail?.redeemFee) > 0);
ok(!withFee || withFee.reason.includes("赎回费"), "fee>0 wording", withFee?.reason);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);

function round2(n) { return Math.round(n * 100) / 100; }
