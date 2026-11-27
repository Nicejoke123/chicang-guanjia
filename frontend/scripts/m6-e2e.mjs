// M6 今日收益 e2e against local memory server (:8011)
// Day-independent assertions; weekend/live-session behaviour logged as INFO.
const B = "http://127.0.0.1:8011/functions/v1/app";
let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
};
const near = (a, b, eps = 1) => Math.abs(Number(a) - Number(b)) <= eps;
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

const u = await post("create_user", { name: `M6今日${Date.now()}` });
const uid = u.body.user.id;
let { body: a1 } = await post("add_position", { user_id: uid, code: "000001", asset_type: "fund",
  quantity: "1000", cost_price: "1", opened_date: "2026-06-01" });
ok(a1.ok, "add fund 000001", JSON.stringify(a1));
({ body: a1 } = await post("add_position", { user_id: uid, code: "110020", asset_type: "fund",
  quantity: "2000", cost_price: "1.5", opened_date: "2026-06-01" }));
ok(a1.ok, "add fund 110020", JSON.stringify(a1));
({ body: a1 } = await post("add_position", { user_id: uid, code: "sz159915", asset_type: "etf",
  quantity: "3000", cost_price: "2", opened_date: "2026-06-01" }));
ok(a1.ok, "add etf sz159915", JSON.stringify(a1));
({ body: a1 } = await post("add_position", { user_id: uid, code: "gold", asset_type: "gold",
  quantity: "10", cost_price: "600", opened_date: "2026-06-01" }));
ok(a1.ok, "add gold", JSON.stringify(a1));

const { status: st400, body: bad } = await get("today", { user_id: "not-a-uuid" });
ok(st400 === 400 && bad.error === "invalid_user_id", "today rejects bad user_id");

const { status, body: d } = await get("today", { user_id: uid });
ok(status === 200 && d.ok, "today returns 200 ok", JSON.stringify(d).slice(0, 200));

const VALID = new Set(["realtime", "closed", "confirmed", "estimate", "pending", "none"]);
const COUNTED = new Set(["realtime", "closed", "confirmed", "estimate"]);
const wd = new Date(`${d.anchor_date}T00:00:00Z`).getUTCDay();
ok(wd >= 1 && wd <= 5, "anchor_date is a weekday", d.anchor_date);
const cnNow = new Date(Date.now() + 8 * 3600e3);
const isTodayStr = cnNow.toISOString().slice(0, 10) === d.anchor_date;
const cnWd = cnNow.getUTCDay();
ok(d.anchor_is_today === (isTodayStr && cnWd >= 1 && cnWd <= 5), "anchor_is_today consistent",
  `anchor=${d.anchor_date} flag=${d.anchor_is_today}`);

const gt = Object.fromEntries(d.groups.map((g) => [g.type, g]));
ok(["fund", "etf", "gold"].every((t) => gt[t]), "fund/etf/gold groups present", d.groups.map((g) => g.type).join(","));
ok(!gt.stock, "empty stock group omitted");
ok(d.groups[0]?.type === "fund" && d.groups.indexOf(gt.etf) === 1 && d.groups.indexOf(gt.gold) === 2,
  "group order fund→etf→gold", d.groups.map((g) => g.type).join(","));

for (const g of d.groups) {
  ok(g.rows.length > 0, `group ${g.type} has rows`);
  for (const r of g.rows) {
    ok(VALID.has(r.status), `row ${r.code} status valid`, r.status);
    if (r.status === "confirmed" || r.status === "estimate") ok(r.ref_date === d.anchor_date,
      `${r.code} ${r.status} anchored to ${d.anchor_date}`, String(r.ref_date));
    if (r.status === "pending") ok(!r.ref_date || r.ref_date < d.anchor_date,
      `${r.code} pending ref_date before anchor`, String(r.ref_date));
    if (COUNTED.has(r.status)) ok(r.day_amount != null && r.market_value != null,
      `${r.code} counted row has numbers`, JSON.stringify(r));
  }
  const countedSum = g.rows.filter((r) => COUNTED.has(r.status)).reduce((s, r) => s + (r.day_amount ?? 0), 0);
  ok(near(g.subtotal.amount, countedSum), `group ${g.type} subtotal = counted sum`,
    `${g.subtotal.amount} vs ${countedSum}`);
  const bucketSum = g.subtotal.live_amt + g.subtotal.confirmed_amt + g.subtotal.estimate_amt;
  ok(near(g.subtotal.amount, bucketSum), `group ${g.type} buckets sum to subtotal`,
    `${g.subtotal.amount} vs ${bucketSum}`);
  ok(g.pending_count === g.rows.filter((r) => r.status === "pending").length,
    `group ${g.type} pending_count matches`);
}

// etf/gold on exchange feed must not be fund-style states unless upstream down
for (const r of [...gt.etf.rows, ...gt.gold.rows]) {
  ok(["realtime", "closed", "none"].includes(r.status), `non-fund ${r.code} realtime/closed/none`, r.status);
  // price surfaced only when a real quote/snapshot exists
  const priced = r.status === "realtime" || r.status === "closed";
  ok(priced ? r.price != null : r.price == null, `non-fund ${r.code} price matches status`, `${r.status}:${r.price}`);
}
// funds are NAV-date driven: closed/realtime are fund-illegal states
for (const r of gt.fund.rows) {
  ok(["confirmed", "estimate", "pending", "none"].includes(r.status), `fund ${r.code} nav-state`, r.status);
}

const totalSum = d.groups.reduce((s, g) => s + g.subtotal.amount, 0);
ok(near(d.total.amount, totalSum), "total = Σ group subtotals", `${d.total.amount} vs ${totalSum}`);

console.log(`INFO anchor=${d.anchor_date} in_session=${d.in_session}`);
for (const g of d.groups) console.log(`INFO ${g.type}: ${g.rows.map((r) => `${r.code}:${r.status}:${r.day_pct ?? "-"}`).join(" ")} 小计 ${g.subtotal.amount}`);

// consistency vs dashboard (same-day funds confirmed should roughly match dashboard day view; only structural check here)
const { body: dash } = await get("dashboard", { user_id: uid });
ok(dash.ok && Array.isArray(dash.positions), "dashboard still healthy after M6 changes");

// ---- M7: 积存金渠道 / holdings 大头 / QDII 标记 ----
{
  const goldPos = dash.positions.find((p) => p.asset_type === "gold");
  const bad = await post("update_position", { user_id: uid, id: goldPos.id, gold_bank: "NOPE" });
  ok(bad.status === 400 && bad.body.error === "invalid_gold_bank", "reject unknown gold_bank");
  const set1 = await post("update_position", { user_id: uid, id: goldPos.id, gold_bank: "CZB" });
  ok(set1.body.ok === true, "set gold_bank=CZB", JSON.stringify(set1.body));
  const { body: d7 } = await get("today", { user_id: uid });
  const gr = d7.groups.find((g) => g.type === "gold").rows[0];
  ok(["浙商积存金", null].includes(gr.bank), "gold row bank label or SGE fallback", String(gr.bank));
  ok(gr.price != null && gr.price > 300, "gold price present with channel set", String(gr.price));
  const { body: dash7 } = await get("dashboard", { user_id: uid });
  const gp = dash7.positions.find((p) => p.asset_type === "gold");
  ok(gp.price != null && Math.abs(gp.price - gr.price) < 1.5,
    "dashboard gold price = channel price", `${gp.price} vs ${gr.price}`);
  ok(gp.overrides?.gold_bank === "CZB", "channel persisted in overrides");
  const clear = await post("update_position", { user_id: uid, id: goldPos.id, gold_bank: "" });
  ok(clear.body.ok === true, "clear gold_bank");
  const { body: d8 } = await get("today", { user_id: uid });
  const gr2 = d8.groups.find((g) => g.type === "gold").rows[0];
  ok(gr2.bank === null, "bank null after clearing channel", String(gr2.bank));
}
{
  const h = await get("holdings", { code: "f017437" });
  ok(h.body.ok && (h.body.rows ?? []).length >= 5, "holdings f017437 rows", JSON.stringify(h.body).slice(0, 120));
  const rows = h.body.rows;
  ok(rows.some((r) => r.market === "美" && ["NVDA", "AAPL", "MSFT"].includes(r.code)),
    "QDII holdings include US stocks");
  ok(rows.every((r, i, a) => i === 0 || a[i - 1].weight_pct >= r.weight_pct), "holdings sorted by weight desc");
  ok(/^\d{4}-\d{2}-\d{2}$/.test(String(h.body.disclosure_date)), "disclosure_date format", String(h.body.disclosure_date));
  const hA = await get("holdings", { code: "f004815" });
  ok((hA.body.rows ?? []).some((r) => r.market === "港"), "holdings f004815 include HK stocks");
  const hBad = await get("holdings", { code: "sh600519" });
  ok(hBad.status === 400 && hBad.body.error === "invalid_code", "holdings rejects non-fund code");
}
{
  const { body: aq } = await post("add_position", { user_id: uid, code: "017437", asset_type: "fund",
    quantity: "500", cost_price: "1.2", opened_date: "2026-06-01" });
  ok(aq.ok, "add QDII fund 017437", JSON.stringify(aq));
  const { body: d9 } = await get("today", { user_id: uid });
  const fr = d9.groups.find((g) => g.type === "fund").rows;
  const qdii = fr.find((r) => r.code === "f017437");
  const dom = fr.find((r) => r.code === "f000001" || r.code === "f110020" || r.code.startsWith("f"));
  ok(qdii && qdii.is_qdii === true, "QDII row flagged is_qdii", JSON.stringify(qdii));
  ok(dom && dom.is_qdii === false, "domestic row is_qdii=false", JSON.stringify(dom?.code));
  if (qdii && qdii.status === "estimate") {
    ok(qdii.basis === "overseas", "QDII estimate basis overseas", String(qdii.basis));
  } else {
    console.log(`INFO QDII 017437 status=${qdii?.status} (estimate needs usNDX binding; pending ok)`);
  }
}

// ---------------- M8: 今日行详情（持仓维度 + fundinfo 档案） ----------------
{
  const { body: d10 } = await get("today", { user_id: uid });
  const fundRows = d10.groups.find((g) => g.type === "fund").rows;
  const q = fundRows.find((r) => r.code === "f017437");
  ok(q && q.cost_price > 1.2 && q.cost_price < 1.25, "row carries cost_price (含申购费摊入)", JSON.stringify(q?.cost_price));
  ok(q && q.quantity === 500, "row carries quantity", JSON.stringify(q?.quantity));
  ok(q && Number.isInteger(q.days_held) && q.days_held >= 0, "row carries days_held", String(q?.days_held));
  if (q && q.market_value != null) {
    const costTotal = q.cost_price * q.quantity;
    ok(near(q.pnl_amount, q.market_value - costTotal, 0.05), "pnl_amount = mv - cost*qty",
      `${q.pnl_amount} vs ${q.market_value - costTotal}`);
    ok(near(q.pnl_pct, (q.market_value / costTotal - 1) * 100, 0.05), "pnl_pct consistent", String(q.pnl_pct));
  } else {
    console.log("INFO f017437 has no market_value (feed down) — pnl fields unchecked");
  }
  ok(q && (q.advice === null || typeof q.advice?.advice_date === "string"), "advice field shape", JSON.stringify(q?.advice));
  const etfRow = d10.groups.find((g) => g.type === "etf")?.rows?.[0];
  ok(etfRow && etfRow.cost_price === 2, "etf row carries cost_price too", String(etfRow?.cost_price));
}
{
  const fi = await get("fundinfo", { code: "f017437" });
  ok(fi.status === 200 && fi.body.ok, "fundinfo f017437 ok (public, no user_id)", JSON.stringify(fi.body).slice(0, 120));
  const pf = fi.body.profile ?? {};
  ok(/纳斯达克/.test(String(pf.name)), "profile name", String(pf.name));
  ok(pf.qdii === true, "profile qdii flag", String(pf.qdii));
  ok(/^\d{4}-\d{2}-\d{2}$/.test(String(pf.estab_date)), "profile estab_date", String(pf.estab_date));
  ok(Number(pf.scale_yuan) > 1e8, "profile scale populated", String(pf.scale_yuan));
  ok(pf.nav > 0 && /^\d{4}-\d{2}-\d{2}$/.test(String(pf.nav_date)), "profile nav + nav_date", `${pf.nav}/${pf.nav_date}`);
  ok([1, 2, 3, 4, 5].includes(Number(pf.risk_level)), "profile risk_level", String(pf.risk_level));
  ok((fi.body.periods ?? []).length >= 8, "periods >= 8 rows", String(fi.body.periods?.length));
  ok((fi.body.periods ?? []).every((p) => p.mine != null), "no blank period coerced to 0",
    JSON.stringify((fi.body.periods ?? []).filter((p) => p.mine == null)));
  const ln = (fi.body.periods ?? []).find((p) => p.key === "LN");
  ok(!ln || (ln.avg == null && ln.hs300 == null && ln.rank == null), "成立来 blank cells stay null", JSON.stringify(ln));
  const p1n = (fi.body.periods ?? []).find((p) => p.key === "1N");
  // 名次落在 1..total 就是合法结果（垫底时 rank === total，不能写成 rank < total，
  // 那等于要求用户永远不垫底 —— 用户真实收益是活的，这种断言会随行情随机变红）。
  ok(p1n && typeof p1n.mine === "number" && typeof p1n.avg === "number"
    && Number.isInteger(p1n.rank) && p1n.rank >= 1 && p1n.rank <= p1n.total,
    "period 1N 名次落在 1..total", JSON.stringify(p1n));
  ok((fi.body.rows ?? []).some((r) => r.market === "美"), "fundinfo bundles top holdings (US)");
  ok(/^\d{4}-\d{2}-\d{2}$/.test(String(fi.body.disclosure_date)), "fundinfo disclosure_date");
  const bad = await get("fundinfo", { code: "sh600519" });
  ok(bad.status === 400 && bad.body.error === "invalid_code", "fundinfo rejects non-fund code");
  const dom = await get("fundinfo", { code: "f000001" });
  ok(dom.body.ok && (dom.body.periods ?? []).length >= 5, "fundinfo works for domestic fund",
    JSON.stringify(dom.body).slice(0, 100));
  await post("refresh", { user_id: uid }); // snapshots for the late-added 017437
  const h2 = await get("history", { code: "f017437", days: "60" });
  ok(h2.body.ok && (h2.body.points ?? []).length >= 2, "history readable without user_id",
    String(h2.body.points?.length));
  ok(h2.body.points?.[0]?.date && h2.body.points?.[0]?.price != null, "history points use date/price keys",
    JSON.stringify(h2.body.points?.[0]));
  const hBad = await get("history", { code: "" });
  ok(hBad.status === 400, "history rejects empty code");
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
