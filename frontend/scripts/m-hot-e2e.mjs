// M31 热点（突发消息 → 关联个股/概念 → 今天涨跌）—— 纯函数口径 + HTTP e2e
// 用法：先起测试服务（PORT=8011 DB_DEV=memory node server.mjs），再 node scripts/m-hot-e2e.mjs
import { hhmmOf, codeOfShi, buildHotPayload, HOT_PCT, HOT_NOTE } from "../../functions/hot.mjs";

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

// ============ 1) 时间与代码归一 ============
ok(hhmmOf(1796350995) === "2026-12-04 10:23", "时间：epoch 秒按北京时间格式化", hhmmOf(1796350995));
ok(hhmmOf(0) === "" && hhmmOf(null) === "" && hhmmOf("x") === "", "时间：脏值返回空串");
ok(hhmmOf(1796350995).length === 16, "时间：长度 16（YYYY-MM-DD HH:mm）");

ok(codeOfShi({ stockCode: "600371", stockMarket: "17" }) === "sh600371", "代码：沪市 → sh");
ok(codeOfShi({ stockCode: "300189", stockMarket: "33" }) === "sz300189", "代码：深市 → sz");
ok(codeOfShi({ stockCode: "920087", stockMarket: "151" }) === "bj920087", "代码：北交所 → bj");
ok(codeOfShi({ stockCode: "600371", stockMarket: "99" }) === null, "代码：未知市场 → null");
ok(codeOfShi({ stockCode: "60037", stockMarket: "17" }) === null, "代码：非 6 位 → null");
ok(codeOfShi(null) === null, "代码：空值 → null");

// ============ 2) 拼装：涨跌、跟涨标记、movers、themes、时间窗 ============
const NEWS = [
  { id: "1", title: "存储芯片板块走高，上海贝岭涨停", digest: "", url: "https://x/1", ts: "2026-12-04 09:39", source: "同花顺快讯",
    stocks: [{ code: "sh600171", name: "上海贝岭" }, { code: "sz300223", name: "北京君正" }], fields: ["存储芯片"] },
  { id: "2", title: "某公司分红公告", digest: "", url: "https://x/2", ts: "2026-12-03 21:45", source: "同花顺快讯",
    stocks: [{ code: "sz300475", name: "香农芯创" }], fields: ["存储芯片", "芯片概念"] },
  { id: "3", title: "没有关联标的的消息", digest: "", url: "https://x/3", ts: "2026-12-03 19:07", source: "同花顺快讯",
    stocks: [], fields: [] },
  { id: "4", title: "轻微上涨的消息", digest: "", url: "https://x/4", ts: "2026-12-04 10:10", source: "同花顺快讯",
    stocks: [{ code: "sh600000", name: "浦发银行" }], fields: ["银行"] },
  { id: "5", title: "行情取不到的消息", digest: "", url: "https://x/5", ts: "2026-12-04 10:20", source: "同花顺快讯",
    stocks: [{ code: "sh600999", name: "招商证券" }], fields: ["券商"] },
];
const QUOTES = {
  sh600171: { price: 10, pct: 10 },
  sz300223: { price: 20, pct: 5 },
  sz300475: { price: 30, pct: -2 },
  sh600000: { price: 8, pct: 0.5 },
};
const p = buildHotPayload({ news: NEWS, quoteOf: (c) => QUOTES[c] ?? null });

ok(p.items.length === NEWS.length, "拼装：条目数", String(p.items.length));
const it1 = p.items.find((x) => x.id === "1");
const it2 = p.items.find((x) => x.id === "2");
const it5 = p.items.find((x) => x.id === "5");
ok(it1.avgPct === 7.5, "拼装：平均涨幅 = (10+5)/2", String(it1.avgPct));
ok(it1.upCount === 2 && it1.downCount === 0, "拼装：上涨只数");
ok(it2.avgPct === -2 && it2.downCount === 1 && it2.upCount === 0, "拼装：下跌也算", String(it2.avgPct));
ok(it1.hot === true && it2.hot === false, "拼装：跟涨标记按阈值", `${it1.hot}/${it2.hot}`);
ok(HOT_PCT === 3, "拼装：跟涨阈值写死 3%", String(HOT_PCT));
ok(it5.stocks[0].pct === null && it5.avgPct === null && it5.hot === false, "拼装：取不到行情给 null 而不是 0");
ok(it1.stocks.length === 2 && it1.stocks[0].name === "上海贝岭", "拼装：个股带名称");
ok(p.items.find((x) => x.id === "3").avgPct === null, "拼装：没有关联个股时 avgPct=null");
ok(p.items.find((x) => x.id === "3").fields.length === 0, "拼装：没有关联概念时给空数组");

ok(p.movers.length === 3, "movers：只收拿到行情的消息（没有行情的排不上）", String(p.movers.length));
ok(p.movers.map((m) => m.id).join(",") === "1,4,2", "movers：按平均涨幅倒序（7.5 / 0.5 / -2）",
  p.movers.map((m) => `${m.id}:${m.avgPct}`).join(","));
ok(p.movers.every((m) => m.avgPct != null), "movers：每条都有平均涨幅");

const st = p.themes.find((t) => t.name === "存储芯片");
ok(st && st.count === 2, "themes：同一概念被两条消息提到", JSON.stringify(st));
ok(st.avgPct === 4.33, "themes：概念平均涨幅 = 相关消息里个股汇总（(10+5-2)/3）", String(st?.avgPct));
ok(st.topName === "上海贝岭" && st.topPct === 10, "themes：概念里涨最猛的那只", `${st?.topName} ${st?.topPct}`);
ok(p.themes[0].count >= p.themes[1].count, "themes：按提及条数倒序");
ok(p.themes.length <= 12, "themes：最多 12 个概念", String(p.themes.length));

ok(p.window?.from === "2026-12-03 19:07" && p.window?.to === "2026-12-04 10:20",
  "时间窗：最早/最新一条", JSON.stringify(p.window));

// 截断只看列表，movers/themes 用全集（否则「昨晚的消息今天涨疯了」正好被截掉）
const many = Array.from({ length: 50 }, (_, i) => ({
  id: `m${i}`, title: `消息 ${i}`, digest: "", url: "", ts: `2026-12-04 09:${String(i % 60).padStart(2, "0")}`,
  source: "同花顺快讯", stocks: [{ code: "sh600171", name: "上海贝岭" }], fields: ["测试概念"],
}));
const m = buildHotPayload({ news: many, quoteOf: () => ({ price: 10, pct: 6 }), maxItems: 40 });
ok(m.items.length === 40, "截断：列表最多 40 条", String(m.items.length));
ok(m.themes[0].count === 50, "截断：概念热度按全集统计（50 条）", String(m.themes[0].count));

ok(buildHotPayload({ news: [] }).items.length === 0, "空输入：不炸");
ok(buildHotPayload({ news: [] }).window === null, "空输入：时间窗 null");
ok(HOT_NOTE.includes("不判断利好") && HOT_NOTE.includes("不构成投资建议"), "口径：写明不判断利好、不构成投资建议");

// ============ 3) HTTP：线上结构 ============
const hot = await get("hot");
const h = hot.body ?? {};
ok(hot.status === 200 && h.ok === true, "HTTP：hot 200 ok", `${hot.status} ${JSON.stringify(h).slice(0, 140)}`);
ok(typeof h.as_of === "string" && /\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(h.as_of), "HTTP：带 as_of 时间戳", String(h.as_of));
ok(["同花顺快讯", "新浪 7x24"].includes(h.source), "HTTP：标明消息来源（可回退新浪）", String(h.source));
ok(Array.isArray(h.items) && h.items.length > 0 && h.items.length <= 40, "HTTP：快讯 1..40 条", String(h.items?.length));
ok(h.items.every((x) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(x.ts)), "HTTP：每条都有时间",
  JSON.stringify(h.items?.slice(0, 2).map((x) => x.ts)));
ok(h.items.every((x) => typeof x.title === "string" && x.title.length > 0), "HTTP：每条都有标题");
ok(h.items.every((x) => Array.isArray(x.stocks) && Array.isArray(x.fields)), "HTTP：每条都有个股/概念数组");
ok(h.items.every((x) => x.stocks.every((s) => /^(sh|sz|bj)\d{6}$/.test(s.code))), "HTTP：关联个股代码格式正确",
  JSON.stringify((h.items ?? []).flatMap((x) => x.stocks.map((s) => s.code)).slice(0, 5)));
ok(Array.isArray(h.movers) && h.movers.length <= 6, "HTTP：movers ≤ 6 条", String(h.movers?.length));
ok(h.movers.every((x, i, a) => i === 0 || a[i - 1].avgPct >= x.avgPct), "HTTP：movers 按平均涨幅倒序",
  JSON.stringify(h.movers?.map((x) => x.avgPct)));
ok(h.movers.every((x) => x.avgPct != null), "HTTP：movers 每条都有平均涨幅（没有行情的排不上）",
  JSON.stringify(h.movers?.map((x) => x.avgPct)));
ok(Array.isArray(h.themes) && h.themes.length <= 12, "HTTP：themes ≤ 12", String(h.themes?.length));
ok(h.themes.every((t) => typeof t.name === "string" && t.count >= 1), "HTTP：概念带名称与提及次数");
ok(h.themes.every((t, i, a) => i === 0 || a[i - 1].count >= t.count), "HTTP：概念按提及次数倒序");
ok(!h.window || h.window.from <= h.window.to, "HTTP：时间窗 from ≤ to", JSON.stringify(h.window));
ok(typeof h.note === "string" && h.note.includes("不构成投资建议"), "HTTP：口径写明不构成投资建议", String(h.note).slice(0, 60));
ok(h.items.every((x) => !("pct" in x) ), "HTTP：条目本身不带 pct（涨跌在 stocks 里）");
ok(h.items.every((x) => x.hot === (x.avgPct != null && x.avgPct >= HOT_PCT)), "HTTP：hot 标记与 avgPct 一致");

// 缓存：3 分钟内第二次应命中
const again = await get("hot");
ok(again.body?.cached === true, "HTTP：3 分钟内命中缓存", String(again.body?.cached));

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
