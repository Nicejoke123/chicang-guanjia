// M11 宽基资金流 e2e against local memory server (:8011)
// 口径自校验：净申赎(亿元) 必须等于「份额变化 × 净值」；不依赖某一天的具体数值，
// 因此任何交易日跑都应全绿（也允许 as_of 回落到上一交易日）。
const B = "http://127.0.0.1:8011/functions/v1/app";
let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
};
const near = (a, b, eps = 0.02) => Math.abs(Number(a) - Number(b)) <= eps;
const round2 = (n) => Math.round(n * 100) / 100;

async function flow(params = {}) {
  const qs = new URLSearchParams({ action: "etfflow", ...params });
  const t0 = Date.now();
  const r = await fetch(`${B}?${qs}`);
  const body = await r.json();
  return { status: r.status, ms: Date.now() - t0, body };
}

const { status, body: d } = await flow({ days: "6" });
ok(status === 200 && d.ok === true, "接口可用（免 user_id）", `status=${status} error=${d.error}`);
if (!d.ok) { console.log(`\nRESULT: ${pass} passed, ${fail} failed`); process.exit(1); }

// ---- 新鲜度：as_of 必须等于「上游最新已公布」的交易日 ----
// 直接问上交所报表（非交易日 / 尚未公布 → 0 行），防止「当天没公布被缓存成空、跨日后当成没数据」
// 把 as_of 永久钉在再前一天（2026-10-23 实测踩过这个坑，见 DESIGN.md §6.14「跨日陷阱」）。
const shift = (dateStr, n) => {
  const t = new Date(`${dateStr}T00:00:00Z`).getTime() + n * 86400000;
  return new Date(t).toISOString().slice(0, 10);
};
async function sseRowCount(date) {
  const u = new URL("http://query.sse.com.cn/commonQuery.do");
  for (const [k, v] of Object.entries({
    sqlId: "COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L", isPagination: "true",
    "pageHelp.pageSize": "10", "pageHelp.pageNo": "1", "pageHelp.beginPage": "1",
    "pageHelp.cacheSize": "1", "pageHelp.endPage": "1", STAT_DATE: date,
  })) u.searchParams.set(k, v);
  const r = await fetch(u, { headers: { Referer: "https://www.sse.com.cn/" } });
  const j = await r.json().catch(() => null);
  return (j?.result ?? []).length;
}
{
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  let newest = null;
  for (let i = 0; i <= 16 && !newest; i++) {
    const day = shift(today, -i);
    if (await sseRowCount(day) > 0) newest = day;
  }
  ok(newest != null && d.as_of === newest, "as_of = 上游最新已公布交易日（新鲜度）", `接口=${d.as_of} 上游=${newest}`);
}

// ---- 结构 ----
ok(/^\d{4}-\d{2}-\d{2}$/.test(d.as_of ?? ""), "as_of 是日期", d.as_of);
ok(d.prev && d.prev < d.as_of, "prev 早于 as_of（交易日序列连续）", `${d.prev} → ${d.as_of}`);
ok(d.days === 6 && d.history.length === 6, "days=6 → 历史 6 个点", `days=${d.days} len=${d.history?.length}`);
const labels = (d.families ?? []).map((f) => f.label);
ok(labels.length === 7 && ["上证50", "沪深300", "中证500", "中证1000", "科创50", "中证A500", "双创50"].every((x) => labels.includes(x)),
  "7 个宽基族齐全", labels.join("/"));
ok(d.families.every((f) => f.flow != null && f.scale > 0 && Array.isArray(f.items) && f.items.length > 0),
  "每族都有净申赎/规模/明细", JSON.stringify(d.families.map((f) => [f.label, f.flow, f.scale])));
const items = d.families.flatMap((f) => f.items);
ok(items.length === 14, "覆盖 14 只宽基 ETF", `got ${items.length}`);

// ---- 口径自校验：flow = Δ份额(万份) × 1e4 × 净值 ÷ 1e8 ----
const bad = items.filter((it) => it.delta_wan == null || it.nav == null || it.flow == null
  || !near(it.flow, (it.delta_wan * 1e4 * it.nav) / 1e8, 0.02));
ok(bad.length === 0, "每只 ETF：净申赎 = 份额变化 × 净值", JSON.stringify(bad.slice(0, 2)));
const i300 = items.find((x) => x.code === "510300");
ok(i300 && i300.nav > 0 && i300.shares_wan > 0 && i300.scale > 0, "510300 明细完整",
  JSON.stringify({ nav: i300?.nav, shares: i300?.shares_wan, flow: i300?.flow }));

// ---- 聚合一致性 ----
const famSum = round2(d.families.reduce((s, f) => s + f.flow, 0));
ok(near(famSum, d.total.flow, 0.05), "合计净申赎 = Σ 各族", `${famSum} vs ${d.total.flow}`);
const itemSum = round2(items.reduce((s, x) => s + x.flow, 0));
ok(near(itemSum, d.total.flow, 0.05), "合计净申赎 = Σ 全部明细", `${itemSum} vs ${d.total.flow}`);
ok(near(d.history[d.history.length - 1].flow, d.total.flow, 0.05), "历史最后一点 = 当日合计",
  `${d.history[d.history.length - 1].flow} vs ${d.total.flow}`);
ok(d.total.inflow_count === items.filter((x) => x.flow > 0).length
  && d.total.outflow_count === items.filter((x) => x.flow < 0).length,
  "流入/流出家数与明细一致", `${d.total.inflow_count}/${d.total.outflow_count}`);
ok(d.total.scale > 0 && d.total.inflow_rt != null
  && near(d.total.inflow_rt, (d.total.flow / d.total.scale) * 100, 0.02),
  "流入率 = 净申赎 / 规模", `${d.total.inflow_rt} vs ${round2((d.total.flow / d.total.scale) * 100)}`);

// 连续天数：从最后一天往前同向计数
{
  const h = d.history.map((x) => x.flow);
  const dir = Math.sign(h[h.length - 1]);
  let n = 0;
  for (let i = h.length - 1; i >= 0 && Math.sign(h[i]) === dir && dir !== 0; i--) n++;
  ok(d.total.streak === n, "连续同向天数与历史一致", `${d.total.streak} vs ${n}`);
  ok(d.total.streak_dir === (dir > 0 ? "in" : dir < 0 ? "out" : "flat"), "streak_dir 与方向一致", d.total.streak_dir);
}

// ---- 元信息（必须诚实说明覆盖范围）----
ok(!!d.meta?.source && !!d.meta?.covered && !!d.meta?.uncovered, "数据源/覆盖/未覆盖均有标注", d.meta?.source);
ok(d.meta.uncovered.includes("深市"), "明确标注深市未覆盖", d.meta.uncovered);

// ---- days 参数与缓存 ----
const { body: d3 } = await flow({ days: "3" });
ok(d3.days === 3 && d3.history.length === 3, "days=3 生效", `days=${d3.days}`);
const { body: d99 } = await flow({ days: "999" });
ok(d99.days === 20, "days 上限 20（clamp）", `days=${d99.days}`);
const { ms } = await flow({ days: "6" });
ok(ms < 300, "二次调用命中缓存（<300ms）", `${ms}ms`);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
