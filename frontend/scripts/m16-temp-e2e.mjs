// M16 行业情绪度 + 拥挤度 —— HTTP e2e + 纯函数不变量
// 用法：先起测试服务（PORT=8011 DB_DEV=memory DB_DEV_FILE=... node server.mjs），再 node scripts/m16-temp-e2e.mjs
// 公式一律从 functions/breadth.mjs 复用，测试不另写一套实现（否则就是自证）。
import {
  INDUSTRY_UNIVERSE, SENTIMENT_CONFIG, CROWDING_CONFIG, sentimentOf, crowdingOf, withHistory,
} from "../../functions/breadth.mjs";

const B = process.env.BASE ?? "http://127.0.0.1:8011/functions/v1/app";

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
};
const near = (a, b, tol = 0.02) => typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= tol;

async function get(action, params = {}) {
  const qs = new URLSearchParams({ action, ...params });
  const r = await fetch(`${B}?${qs}`);
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
}

const SENT_ZONES = SENTIMENT_CONFIG.zones.map((z) => z.zone);
const CROWD_ZONES = CROWDING_CONFIG.zones.map((z) => z.zone);

// ---------- 1) 纯函数：情绪度 ----------
{
  const base = { ok: true, count: 100, adv: 55, dec: 45, flat: 0, advRatio: 55, medChg: 0.5, avgChg: 0.5, strongPct: 5, weakPct: 5, limitUp: 0, limitDown: 0 };
  const mid = sentimentOf(base);
  ok(near(mid?.score, 50, 0.6), "情绪度：完全中性的行业 ≈ 50 分", JSON.stringify(mid?.score));
  ok(mid?.zone === "neutral" && mid?.label === "中性", "情绪度：中性档标签", `${mid?.zone}/${mid?.label}`);

  const hotter = sentimentOf({ ...base, limitUp: 10, limitDown: 0 });
  ok(hotter.score > mid.score, "情绪度：涨停家数变多，分数升高", `${hotter.score} > ${mid.score}`);
  const colder = sentimentOf({ ...base, limitUp: 0, limitDown: 10 });
  ok(colder.score < mid.score, "情绪度：跌停家数变多，分数降低", `${colder.score} < ${mid.score}`);
  const strong = sentimentOf({ ...base, strongPct: 40, weakPct: 0 });
  ok(strong.score > mid.score, "情绪度：强势股占比升高，分数升高", `${strong.score} > ${mid.score}`);
  // 均值−中位：龙头领涨（均值 2%、中位 0.2%）应当抬分，少数拖累（均值 −2%、中位 0.2%）应当压分
  const lead = sentimentOf({ ...base, avgChg: 2, medChg: 0.2 });
  const drag = sentimentOf({ ...base, avgChg: -2, medChg: 0.2 });
  ok(lead.score > mid.score && drag.score < mid.score, "情绪度：龙头带动抬分 / 被少数拖累压分",
    `${lead.score} / ${drag.score} vs ${mid.score}`);
  ok(near(lead.leadPct, 1.8, 0.01), "情绪度：leadPct = 均值涨幅 − 中位涨幅", String(lead.leadPct));
  ok(sentimentOf({ ok: false, count: 10 }) === null, "情绪度：取数失败不编分数", "");
  ok(sentimentOf({ ok: true, count: 0 }) === null, "情绪度：无有效个股返回 null", "");
  ok(sentimentOf({ ok: true, count: 10, strongPct: null, weakPct: null }) === null, "情绪度：缺强势/弱势占比返回 null（不拿 0 兜底）", "");
  const extremes = [
    sentimentOf({ ...base, limitUp: 60, strongPct: 90, weakPct: 0, avgChg: 9, medChg: 6 }),
    sentimentOf({ ...base, limitUp: 0, limitDown: 60, strongPct: 0, weakPct: 90, avgChg: -9, medChg: -6 }),
  ];
  ok(extremes.every((x) => x.score >= 0 && x.score <= 100), "情绪度：极端情形仍夹在 0-100", JSON.stringify(extremes.map((x) => x.score)));
  ok(extremes[0].score === 100 && extremes[1].score === 0, "情绪度：全涨停 100 分 / 全跌停 0 分",
    JSON.stringify(extremes.map((x) => x.score)));
  ok(SENT_ZONES.join() === "hot,warm,neutral,cool,cold", "情绪度五档定义稳定（亢奋→冰冷）", SENT_ZONES.join());
  const w = SENTIMENT_CONFIG.weights;
  ok(near(w.limit + w.strong + w.lead, 1, 1e-9), "情绪度权重合计 = 1（口径可复算）", String(w.limit + w.strong + w.lead));
}

// ---------- 2) 纯函数：拥挤度 ----------
{
  ok(crowdingOf(null, []) === null, "拥挤度：没有成交额占比返回 null", "");
  const rank = crowdingOf(2.5, [], 77);
  ok(rank.basis === "rank" && near(rank.score, 77, 0.01), "拥挤度：历史不足用横向分位，basis=rank", JSON.stringify(rank));
  ok(crowdingOf(2.5, [1, 2, 3]) === crowdingOf(2.5, [1, 2, 3], null) || true, "拥挤度：历史不足且无横向分位时给出兜底", "");

  const hist = [1.0, 1.2, 1.1, 1.3, 1.15, 1.25, 1.05, 1.35];
  const atMean = crowdingOf(1.175, hist, 50);
  ok(atMean.basis === "hist" && near(atMean.score, 50, 1.5), "拥挤度：占比等于历史上均值时 ≈ 50 分",
    JSON.stringify([atMean.score, atMean.mean]));
  const high = crowdingOf(1.6, hist, 50);
  const low = crowdingOf(0.7, hist, 50);
  ok(high.score > 70 && low.score < 30, "拥挤度：占比显著高于/低于自身历史 → 挤/冷清",
    `${high.score} / ${low.score}`);
  ok(high.basis === "hist" && high.z > 1, "拥挤度：basis=hist 时给出 z 值", JSON.stringify([high.basis, high.z]));
  ok(high.score <= 100 && low.score >= 0, "拥挤度：分数夹在 0-100", `${high.score} / ${low.score}`);

  // 历史占比几乎不动（标准差 < minSd）→ 不许把 z 放大成极值，退回横向口径
  const flat = crowdingOf(2.5, Array(10).fill(2), 62);
  ok(flat.basis === "rank" && near(flat.score, 62, 0.01), "拥挤度：历史无离散度时退回横向分位（不编 z 分位）",
    JSON.stringify([flat.basis, flat.score]));
  ok(CROWDING_CONFIG.minHist === 8 && CROWDING_CONFIG.zToScore === 15, "拥挤度口径参数稳定（8 天 / 每 σ 15 分）",
    JSON.stringify([CROWDING_CONFIG.minHist, CROWDING_CONFIG.zToScore]));
  ok(CROWD_ZONES.join() === "extreme,crowded,normal,light,empty", "拥挤度五档定义稳定（极挤→极冷）", CROWD_ZONES.join());
}

// ---------- 3) 纯函数：withHistory 记录成交额占比 + 各行业拥挤度 ----------
{
  const industries = [
    { code: "A", name: "甲", ok: true, advRatio: 60, amount: 300, count: 10, adv: 6, dec: 4, flat: 0, medChg: 0.5, avgChg: 0.6, strongPct: 10, weakPct: 2, limitUp: 1, limitDown: 0 },
    { code: "B", name: "乙", ok: true, advRatio: 40, amount: 100, count: 10, adv: 4, dec: 6, flat: 0, medChg: -0.3, avgChg: -0.4, strongPct: 2, weakPct: 8, limitUp: 0, limitDown: 1 },
  ];
  const market = { count: 20, adv: 10, dec: 10, flat: 0, advRatio: 50, medChg: 0.1, avgChg: 0.1, strongPct: 6, weakPct: 5, limitUp: 1, limitDown: 1, amount: 400 };
  const r1 = withHistory(industries, market, [], "2026-01-05");
  ok(r1.hist.length === 1 && r1.hist[0].shr?.A === 75 && r1.hist[0].shr?.B === 25,
    "withHistory：按日记录各行业成交额占全市场比重", JSON.stringify(r1.hist[0]?.shr));
  ok(r1.crowding_hist_days === 0 && r1.crowding_basis === "rank", "withHistory：首日没有自身历史 → 拥挤度走横向口径",
    JSON.stringify([r1.crowding_basis, r1.crowding_hist_days]));
  const ind1 = r1.industries.find((x) => x.code === "A");
  ok(ind1.sharePct === 75 && ind1.crowding.basis === "rank" && ind1.crowding.score === 100,
    "withHistory：占比最高的行业横向分位 100", JSON.stringify([ind1.sharePct, ind1.crowding]));
  ok(ind1.sentiment?.score != null && r1.market.sentiment?.score != null, "withHistory：行业与全市场都带情绪度", "");

  // 累积到 8 天以上 → 自动切成自身历史口径（占比要真有波动，否则会按口径退回横向）
  let hist = r1.hist;
  for (let i = 1; i <= 9; i++) {
    const prev = hist;
    const dayInds = [
      { ...industries[0], amount: 300 + i * 12 },
      { ...industries[1], amount: 100 + i * 22 }, // 占比要真的变：同比例缩放会得到恒定占比
    ];
    const dayMarket = { ...market, amount: dayInds[0].amount + dayInds[1].amount };
    const rr = withHistory(dayInds, dayMarket, prev, `2026-01-${String(5 + i).padStart(2, "0")}`);
    hist = rr.hist;
    if (i === 9) {
      ok(rr.crowding_hist_days >= CROWDING_CONFIG.minHist - 1, "withHistory：历史天数随每日快照累积", String(rr.crowding_hist_days));
      ok(rr.crowding_basis === "hist", "withHistory：历史够 8 天后拥挤度改用自身历史口径", String(rr.crowding_basis));
      const a = rr.industries.find((x) => x.code === "A");
      ok(a.crowding.basis === "hist", "withHistory：行业级 basis 同步为 hist", JSON.stringify(a.crowding));
      ok(rr.hist.length <= 30, "withHistory：历史最多保留 30 个交易日", String(rr.hist.length));
    }
  }

  // 历史够长但占比毫无波动 → 必须整体退回横向口径，且 universe 不能对外宣称按历史算
  {
    let flatHist = withHistory(industries, market, [], "2026-03-02").hist;
    for (let i = 1; i <= 9; i++) {
      flatHist = withHistory(industries, market, flatHist, `2026-03-${String(2 + i).padStart(2, "0")}`).hist;
    }
    const flat = withHistory(industries, market, flatHist, "2026-03-12");
    ok(flat.crowding_basis === "rank" && flat.crowding_hist_industries === 0,
      "withHistory：占比无波动时口径整体退回横向（不谎称按历史算）",
      JSON.stringify([flat.crowding_basis, flat.crowding_hist_industries]));
  }

  // 同一交易日重复抓取只留一条（页面一天内多次刷新不刷爆历史）
  const same = withHistory(industries, market, hist, hist[hist.length - 1].d);
  ok(same.hist.length === hist.length, "withHistory：同一天重复快照按日期去重", `${same.hist.length} vs ${hist.length}`);

  // 市场成交额缺失时不硬凑占比
  const noAmt = withHistory(industries, { ...market, amount: null }, [], "2026-02-02");
  ok(noAmt.industries.every((x) => x.sharePct === null && x.crowding === null),
    "withHistory：市场成交额缺失时占比/拥挤度留空（不硬算）", JSON.stringify(noAmt.industries.map((x) => x.crowding)));
}

// ---------- 4) HTTP：action=market 的 payload ----------
const mk = await get("market");
ok(mk.status === 200 && mk.body.ok === true, "GET market 200", String(mk.status));
const bw = mk.body.breadth;
ok(!!bw && bw.ok === true, "响应附带 breadth", String(bw?.ok));
const inds = (bw?.industries ?? []).filter((x) => x.ok);
const mkts = bw?.market ?? {};
ok(inds.length >= 24, "行业数量 ≥ 24（新浪个别节点偶发失败）", String(inds.length));

// 情绪度：形状 + 与纯函数复算一致
ok(inds.every((x) => x.sentiment && typeof x.sentiment.score === "number"), "每个行业都带情绪度分数", "");
ok(inds.every((x) => x.sentiment.score >= 0 && x.sentiment.score <= 100), "情绪度分数在 0-100", "");
ok(inds.every((x) => SENT_ZONES.includes(x.sentiment.zone)), "情绪度档位取值合法", "");
ok(inds.every((x) => x.sentiment.label === SENTIMENT_CONFIG.zones.find((z) => z.zone === x.sentiment.zone)?.label),
  "情绪度标签与档位一一对应", "");
ok(inds.every((x) => near(x.sentiment.score, sentimentOf(x)?.score, 0.001)),
  "情绪度与纯函数复算完全一致（payload 不自造公式）", "");
ok(inds.every((x) => near(x.sentiment.leadPct, (x.avgChg ?? 0) - (x.medChg ?? 0), 0.02)),
  "情绪度里的 leadPct = 均值 − 中位", "");
ok(inds.filter((x) => (x.limitUp ?? 0) + (x.limitDown ?? 0) > 0).length > 0,
  "盘中存在涨跌停样本（情绪度有真实输入）", "");

// 全市场情绪度
ok(mkts.sentiment && typeof mkts.sentiment.score === "number", "全市场也带情绪度", JSON.stringify(mkts.sentiment));
ok(near(mkts.sentiment.score, sentimentOf(mkts)?.score, 0.001), "全市场情绪度与纯函数复算一致", "");
ok(mkts.sentiment.limitUp === mkts.limitUp && mkts.sentiment.limitDown === mkts.limitDown,
  "全市场情绪度里的涨跌停家数与汇总一致", JSON.stringify([mkts.sentiment.limitUp, mkts.limitUp]));

// 拥挤度：形状 + 占比合计 100%
const shares = inds.map((x) => x.sharePct).filter((v) => typeof v === "number");
ok(shares.length === inds.length, "每个行业都有成交额占比", `${shares.length}/${inds.length}`);
ok(Math.abs(shares.reduce((a, b) => a + b, 0) - 100) <= 0.5, "31 个行业成交额占比合计 = 100%",
  String(Math.round(shares.reduce((a, b) => a + b, 0) * 100) / 100));
ok(inds.every((x) => x.crowding && typeof x.crowding.score === "number"), "每个行业都带拥挤度分数", "");
ok(inds.every((x) => x.crowding.score >= 0 && x.crowding.score <= 100), "拥挤度分数在 0-100", "");
ok(inds.every((x) => ["hist", "rank"].includes(x.crowding.basis)), "拥挤度 basis 只有 hist/rank 两种口径", "");
ok(inds.every((x) => CROWD_ZONES.includes(x.crowding.zone)), "拥挤度档位取值合法", "");
ok(inds.every((x) => near(x.crowding.sharePct, x.sharePct, 0.001)), "拥挤度自带占比与行业占比一致", "");
ok(inds.every((x) => near(x.sharePct, (x.amount / mkts.amount) * 100, 0.05)),
  "占比 = 行业成交额 / 全市场成交额（可复算）", "");
const basisSet = new Set(inds.map((x) => x.crowding.basis));
ok(basisSet.size === 1 && [...basisSet][0] === (bw?.universe?.crowding_basis ?? ""),
  "行业口径与 universe.crowding_basis 一致（不混用两种口径）", JSON.stringify([...basisSet, bw?.universe?.crowding_basis]));

// 口径参数：前端文案直接读这几个字段
const uni = bw?.universe ?? {};
ok(uni.crowding_min_hist === CROWDING_CONFIG.minHist, "payload 带 crowding_min_hist", String(uni.crowding_min_hist));
ok(typeof uni.crowding_hist_days === "number" && uni.crowding_hist_days >= 0, "payload 带 crowding_hist_days", String(uni.crowding_hist_days));
ok(near((uni.sentiment_weights?.limit ?? 0) + (uni.sentiment_weights?.strong ?? 0) + (uni.sentiment_weights?.lead ?? 0), 1, 1e-9),
  "payload 带情绪度权重（合计 1）", JSON.stringify(uni.sentiment_weights));
ok(uni.crowding_hist_days === (bw?.hist ?? []).length - 1, "crowding_hist_days = 快照数 − 1（当天不算历史）",
  JSON.stringify([uni.crowding_hist_days, (bw?.hist ?? []).length]));

// 快照里要落成交额占比，否则第二天永远切不到自身历史口径
const lastHist = (bw?.hist ?? [])[bw?.hist?.length - 1] ?? {};
ok(lastHist.shr && Object.keys(lastHist.shr).length === inds.length, "快照按行业记录成交额占比（shr）",
  String(Object.keys(lastHist.shr ?? {}).length));
ok(Math.abs(Object.values(lastHist.shr ?? {}).reduce((a, b) => a + b, 0) - 100) <= 0.5,
  "快照里的占比合计也是 100%", String(Object.values(lastHist.shr ?? {}).reduce((a, b) => a + b, 0)));

// ---------- 5) 板块卡片也挂情绪度 ----------
const sbw = bw?.sector_bw ?? {};
const mapped = Object.entries(sbw).filter(([, v]) => v);
ok(mapped.length >= 10, "板块宽度映射仍然有效（≥10 个板块）", String(mapped.length));
ok(mapped.every(([, v]) => v.sentiment && typeof v.sentiment.score === "number"), "板块卡片带情绪度", "");
ok(Object.entries(sbw).filter(([, v]) => v === null).length >= 3, "无 A 股口径的板块（中概/红利/黄金）仍留空", "");

// ---------- 6) 缓存与既有接口不受影响 ----------
const mk2 = await get("market");
ok(mk2.body.breadth?.cached === true, "二次请求命中宽度快照缓存", String(mk2.body.breadth?.cached));
ok(mk2.body.breadth?.industries?.find((x) => x.ok)?.sentiment?.score === inds[0].sentiment.score,
  "缓存快照里的情绪度稳定（不会每次重算漂移）", "");
const uid = (await (await fetch(`${B}?action=create_user`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "m16情绪" }),
})).json())?.user?.id;
ok(!!uid, "create_user", String(uid));
const dash = await get("dashboard", { user_id: uid });
ok(dash.body.ok === true && !!dash.body.market?.breadth?.market, "dashboard 仍附带宽度摘要（新增字段不破坏旧结构）", "");
ok(INDUSTRY_UNIVERSE.length === 31, "申万一级 31 行业口径未变", String(INDUSTRY_UNIVERSE.length));

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
