// M37 看盘「历史形态」—— 纯函数口径 + HTTP e2e
// 用法：先起测试服务（PORT=8011 DB_DEV=memory node server.mjs），再 node scripts/m-shape-e2e.mjs
// 纯函数直接 import 生产模块（不另写一套公式，避免「自证」）。
import {
  SHAPE_CONFIG, SHAPE_NOTE, pearson, similarityLabel, summarizeFwd, buildShapeMatch,
} from "../../functions/shape.mjs";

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

// ---------- 合成数据 ----------
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;
// 造一串日期（只是递增的 YYYY-MM-DD，不用真交易日历）
function dates(n) {
  const d0 = Date.UTC(2025, 0, 1);
  return Array.from({ length: n }, (_, i) => new Date(d0 + i * 86400e3).toISOString().slice(0, 10));
}
function mkBars(closes) {
  const ds = dates(closes.length);
  return closes.map((c, i) => ({ t: ds[i], open: c, close: c, high: c, low: c, volume: 1000 }));
}
const downline = (from, to, n) => Array.from({ length: n }, (_, i) => from + ((to - from) * i) / (n - 1));

// 一段有起伏的 20 日形态（用来当「当前形态」，同时复制到历史里当「相似段」）
const P = [10.0, 10.1, 10.3, 10.2, 10.5, 10.8, 10.7, 10.9, 11.2, 11.0, 11.1, 11.4, 11.3, 11.6, 11.9, 11.8, 12.0, 12.2, 12.1, 12.4];
// 历史里 P 之后走的 20 天（用来核对「之后 N 日」）
const AFTER = [12.6, 12.8, 13.0, 12.9, 13.2, 13.5, 13.3, 13.1, 13.4, 13.6, 13.8, 13.7, 14.0, 14.2, 14.1, 13.9, 14.3, 14.5, 14.4, 14.6];
// 序列：0-19 下行填充 | 20-39 = P | 40-59 = AFTER | 60-79 下行填充 | 80-99 = P（当前形态）
const closes = [...downline(13, 11.5, 20), ...P, ...AFTER, ...downline(14.6, 11.0, 20), ...P];
const BARS = mkBars(closes);
const DS = dates(100);
const CUR_START = 80; // 当前形态起点下标

// ============ 1) pearson：只比形状，不看幅度 ============
ok(Math.abs(pearson([1, 2, 3, 4, 5], [1, 2, 3, 4, 5]) - 1) < 1e-9, "pearson：同一序列 = 1");
ok(Math.abs(pearson([1, 2, 3, 4, 5], [10, 20, 30, 40, 50]) - 1) < 1e-9, "pearson：等比放大也算同形（1）");
ok(Math.abs(pearson([1, 2, 3, 4, 5], [5, 4, 3, 2, 1]) + 1) < 1e-9, "pearson：完全反过来 = -1");
ok(Math.abs(pearson([1, 2, 3], [1, 3, 2]) - 0.5) < 1e-9, "pearson：部分相似 = 0.5", String(pearson([1, 2, 3], [1, 3, 2])));
ok(pearson([1, 1, 1, 1], [1, 2, 3, 4]) === null, "pearson：常数序列没有形状 → null（不算相似）");
ok(pearson([1], [1]) === null && pearson([], []) === null, "pearson：样本不够 → null");

// ============ 2) 相似度分档 / 小统计 ============
ok(similarityLabel(0.95) === "很像" && similarityLabel(0.85) === "很像", "分档：≥0.85 很像");
ok(similarityLabel(0.84) === "较像" && similarityLabel(0.75) === "较像", "分档：0.75–0.85 较像");
ok(similarityLabel(0.74) === "有点像" && similarityLabel(0.65) === "有点像", "分档：0.65–0.75 有点像");
ok(similarityLabel(0.64) === "勉强" && similarityLabel(0.5) === "勉强", "分档：<0.65 勉强");
ok(similarityLabel(null) === "" && similarityLabel("x") === "", "分档：脏值 → 空串");
const sf = summarizeFwd([1, -1, 2, null, 0.5]);
ok(sf.n === 4 && sf.up === 3 && sf.down === 1 && sf.flat === 0, "汇总：涨/跌/平家数（null 跳过）", JSON.stringify(sf));
ok(sf.median === 0.75 && sf.best === 2 && sf.worst === -1, "汇总：中位数取偶数量平均 / 最好 / 最差", JSON.stringify(sf));
ok(summarizeFwd([0, 0.2]).flat === 1 && summarizeFwd([0, 0.2]).up === 1, "汇总：0 算「平」");
const sfEmpty = summarizeFwd([]);
ok(sfEmpty.n === 0 && sfEmpty.median === null && sfEmpty.best === null, "汇总：空数组 → n=0 / null");

// ============ 3) 主测试：合成的「当前形态」在历史里正好有一份一模一样的 ============
const r = buildShapeMatch({ bars: BARS });
ok(r.ok === true && r.bars === 100 && r.len === 20, "主测试：ok / bars / len=20", JSON.stringify({ ok: r.ok, bars: r.bars, len: r.len }));
ok(r.from === DS[CUR_START] && r.to === DS[99], "主测试：当前形态 = 最近 20 个交易日", `${r.from}→${r.to}`);
ok(r.path.length === 20 && r.path[19] === 100, "主测试：当前形态 20 个点，末点归一化 = 100", `${r.path?.length}/${r.path?.[19]}`);
ok(r.path[0] === r3((closes[CUR_START] / closes[99]) * 100), "主测试：当前形态按末点 100 归一化", `${r.path[0]}`);
ok(r.returnPct === r2((closes[99] / closes[CUR_START] - 1) * 100), "主测试：当前形态区间涨跌 %", String(r.returnPct));
ok(r.candidates === 41 && r.bars === 100, "主测试：候选窗口 = 19..59 共 41 个（当前段前 20 根之前结束）", `${r.candidates}`);
ok(r.matches.length >= 1, "主测试：至少找到 1 段相似形态", String(r.matches.length));
const m0 = r.matches[0];
ok(m0.start === DS[20] && m0.end === DS[39], "主测试：最像的一段就是历史里那份复制的 P", `${m0.start}→${m0.end}`);
ok(Math.abs(m0.corr - 1) < 1e-9 && m0.similarity === 100 && m0.label === "很像", "主测试：同形 → corr 1.00 / 相似度 100 / 很像", `${m0.corr}/${m0.similarity}/${m0.label}`);
ok(m0.rangePct === r2((closes[39] / closes[20] - 1) * 100), "主测试：那段形态自身的区间涨跌 %", String(m0.rangePct));
ok(m0.fwd.d5 === r2((closes[44] / closes[39] - 1) * 100), "主测试：之后 5 日 = 结束日收盘 → 5 根后收盘", String(m0.fwd.d5));
ok(m0.fwd.d10 === r2((closes[49] / closes[39] - 1) * 100) && m0.fwd.d20 === r2((closes[59] / closes[39] - 1) * 100),
  "主测试：之后 10 / 20 日同口径", `${m0.fwd.d10}/${m0.fwd.d20}`);
ok(m0.maxUp10 === r2((Math.max(...closes.slice(40, 50)) / closes[39] - 1) * 100)
  && m0.maxDown10 === r2((Math.min(...closes.slice(40, 50)) / closes[39] - 1) * 100),
  "主测试：后 10 日最高 / 最低（收盘口径）", `${m0.maxUp10}/${m0.maxDown10}`);
ok(m0.afterBars === 10 && m0.path.length === 30, "主测试：形态 20 点 + 之后 10 点", `${m0.afterBars}/${m0.path.length}`);
ok(m0.path[19] === 100 && m0.path[20] === r3((closes[40] / closes[39]) * 100),
  "主测试：匹配段形态末点 = 100，之后从 100 接着画", `${m0.path[19]}/${m0.path[20]}`);
ok(m0.path[0] === r3((closes[20] / closes[39]) * 100) && m0.path[29] === r3((closes[49] / closes[39]) * 100),
  "主测试：匹配段首尾归一化正确", `${m0.path[0]}/${m0.path[29]}`);
ok(r.matches.every((m) => m.end < r.from), "主测试：所有匹配段都在当前形态开始之前结束（不拿现在这段当答案）");
ok(r.matches.every((m, i, arr) => i === 0 || arr[i - 1].corr >= m.corr), "主测试：按相似度从高到低排");
ok(r.matches.every((m, i) => m.rank === i + 1), "主测试：rank 从 1 连续编号");
ok(r.summary.count === r.matches.length, "主测试：summary.count = 匹配段数");
ok(r.summary.d5.n === r.matches.filter((m) => m.fwd.d5 != null).length
  && r.summary.d10.n === r.matches.filter((m) => m.fwd.d10 != null).length
  && r.summary.d20.n === r.matches.filter((m) => m.fwd.d20 != null).length,
  "主测试：summary.n = 该 horizon 有数据的段数");
ok(r.note === SHAPE_NOTE && r.note.includes("不构成投资建议"), "主测试：带口径脚注（历史相似不等于会重演）");

// 同形段之后 20 日必须走完才算候选：把 P 再往现在放一份（结束于下标 79，超出候选范围）
const closesNear = [...downline(13, 11.5, 20), ...P, ...AFTER, ...P, ...P];
const nearBars = mkBars(closesNear);
const rNear = buildShapeMatch({ bars: nearBars });
ok(rNear.matches.every((m) => m.end !== DS[79] && m.end < DS[80]), "边界：结束于当前段前一天（下标 79）的同形段不算候选（之后 20 日还没走完）",
  JSON.stringify(rNear.matches.map((m) => m.end)));

// ============ 4) 不重叠：相邻的两份同形只算一段 ============
const closesAdj = [...downline(13, 11.5, 20), ...P, ...P, ...downline(12.0, 11.0, 20), ...P];
const rAdj = buildShapeMatch({ bars: mkBars(closesAdj) });
const perfect = rAdj.matches.filter((m) => Math.abs(m.corr - 1) < 1e-9);
ok(perfect.length === 1, "不重叠：相邻两份一模一样的形态只取一段（不重复数同一波行情）", String(perfect.length));
ok(perfect[0].end === DS[39], "不重叠：取靠前的那一份", perfect[0]?.end);

// ============ 5) 没有相似形态 / 样本不足 / 参数 ============
const rNone = buildShapeMatch({ bars: BARS, cfg: { ...SHAPE_CONFIG, minCorr: 1.0001 } });
ok(rNone.ok === true && rNone.matches.length === 0 && rNone.summary.count === 0, "没找到：ok 仍为 true、matches 为空", `${rNone.ok}/${rNone.matches?.length}`);
ok(typeof rNone.reason === "string" && rNone.reason.includes("没找到") && rNone.reason.includes("100"), "没找到：reason 说清阈值与最像的有多像", rNone.reason);
ok(rNone.bestCorr === 1, "没找到：bestCorr 仍如实给出", String(rNone.bestCorr));
const rShort = buildShapeMatch({ bars: BARS.slice(0, 59) });
ok(rShort.ok === false && String(rShort.reason).includes("60") && String(rShort.reason).includes("59"),
  "样本不足：<60 根 → ok:false 并说清只有多少根", rShort.reason);
ok(rShort.matches === undefined && rShort.from === undefined, "样本不足：不给 matches / from（前端只显示原因）");
ok(buildShapeMatch({}).ok === false && buildShapeMatch({ bars: [] }).ok === false, "空输入 → ok:false（不炸）");
const rOne = buildShapeMatch({ bars: BARS.slice(0, 60) });
ok(rOne.ok === true && rOne.candidates === 1, "刚好 60 根：只有 1 个候选窗口", `${rOne.candidates}`);
const rMax = buildShapeMatch({ bars: mkBars([...downline(13, 11.5, 20), ...P, ...AFTER, ...downline(14.6, 11.0, 20), ...P]), cfg: { ...SHAPE_CONFIG, maxMatches: 1 } });
ok(rMax.matches.length === 1 && rMax.summary.count === 1, "maxMatches 生效", String(rMax.matches.length));

// 最新价覆盖最后一根 close：当前形态跟着现价动（盘中日线还没收完）
const px = closes[99] * 1.1;
const rPx = buildShapeMatch({ bars: BARS, price: px });
ok(rPx.path[19] === 100 && rPx.returnPct === r2((px / closes[CUR_START] - 1) * 100),
  "现价覆盖：最后一根按最新价算（形态/区间涨跌都跟着动）", `${rPx.returnPct}`);
ok(rPx.from === r.from && rPx.to === r.to, "现价覆盖：日期区间不变");

// 输入容错：日期乱序会先排序；缺 close 的行丢掉
const shuffled = [...BARS].reverse();
const rShuf = buildShapeMatch({ bars: shuffled });
ok(rShuf.ok === true && rShuf.from === r.from && rShuf.to === r.to && rShuf.matches[0]?.end === DS[39],
  "容错：乱序 bars 会先按日期排序", `${rShuf.from}→${rShuf.to}`);
const withJunk = [...BARS, { t: "2025-12-31", close: null }, { t: "", close: 5 }];
ok(buildShapeMatch({ bars: withJunk }).bars === 100, "容错：缺 close / 缺日期的行丢掉");

// ============ 6) HTTP：watch 回包里的 shape ============
const w = await get("watch", { code: "sh600519", scale: "5" });
ok(w.status === 200 && w.body.ok === true, "HTTP：watch 200 ok", String(w.status));
const sh = w.body.shape;
ok(!!sh && typeof sh === "object" && sh.len === 20 && typeof sh.note === "string" && sh.note.includes("不构成投资建议"),
  "HTTP：watch 回包带 shape（len=20，带口径脚注）", JSON.stringify(sh)?.slice(0, 100));
ok(typeof sh.ok === "boolean" && Array.isArray(sh.matches) && sh.matches.length <= 6,
  "HTTP：shape.ok 布尔、matches 最多 6 段", `${sh.ok}/${sh.matches?.length}`);
if (sh.ok) {
  ok(/^\d{4}-\d{2}-\d{2}$/.test(sh.from) && /^\d{4}-\d{2}-\d{2}$/.test(sh.to) && sh.from < sh.to,
    "HTTP：当前形态 from < to", `${sh.from}→${sh.to}`);
  ok(Array.isArray(sh.path) && sh.path.length === 20 && sh.path[19] === 100, "HTTP：当前形态 20 点、末点 100", `${sh.path?.length}/${sh.path?.[19]}`);
  ok(Number.isFinite(sh.returnPct) && Math.abs(sh.returnPct) < 500, "HTTP：当前形态涨跌幅是数字", String(sh.returnPct));
  // 「当前形态」必须含今天：收盘后腾讯日线会先把今天那根撤掉，handler 用实时行情补一根 → shape.to = 行情日期
  const qd = String(w.body.quote?.quoteTime ?? "").replace(/\D/g, "");
  const qDay = qd.length >= 8 ? `${qd.slice(0, 4)}-${qd.slice(4, 6)}-${qd.slice(6, 8)}` : "";
  if (qDay) ok(sh.to === qDay, "HTTP：当前形态的「今天」= 行情日期（日线缺今天时用实时行情补上）", `${sh.to} vs ${qDay}`);
  ok(sh.summary && sh.summary.count === sh.matches.length, "HTTP：summary.count = matches.length", `${sh.summary?.count}/${sh.matches.length}`);
  ok(sh.matches.every((m) => m.start < m.end && m.end < sh.from), "HTTP：每段都在当前形态开始之前结束（且 start<end）",
    JSON.stringify(sh.matches.map((m) => `${m.start}→${m.end}`)));
  ok(sh.matches.every((m, i, arr) => i === 0 || arr[i - 1].corr >= m.corr), "HTTP：按相似度降序");
  ok(sh.matches.every((m) => m.corr >= SHAPE_CONFIG.minCorr && m.corr <= 1.0001), "HTTP：每段 corr ≥ 0.5 且 ≤ 1", JSON.stringify(sh.matches.map((m) => m.corr)));
  ok(sh.matches.every((m) => ["很像", "较像", "有点像", "勉强"].includes(m.label) && m.similarity === Math.round(m.corr * 100)),
    "HTTP：label 四档、similarity = round(corr*100)");
  ok(sh.matches.every((m) => m.path.length === 20 + m.afterBars && m.path[19] === 100 && m.afterBars === 10),
    "HTTP：每段 path = 20 形态 + 10 之后、形态末点 100", JSON.stringify(sh.matches.map((m) => `${m.path?.length}/${m.afterBars}`)));
  ok(sh.matches.every((m) => m.fwd && "d5" in m.fwd && "d10" in m.fwd && "d20" in m.fwd
    && [m.fwd.d5, m.fwd.d10, m.fwd.d20].every((v) => v === null || Number.isFinite(v))),
    "HTTP：每段都带 fwd.d5/d10/d20（数字或 null）");
  ok(sh.matches.every((m) => Number.isFinite(m.rangePct) && (m.maxUp10 === null || Number.isFinite(m.maxUp10))
    && (m.maxDown10 === null || Number.isFinite(m.maxDown10))),
    "HTTP：每段有区间涨跌 + 后 10 日最高/最低");
  ok(["d5", "d10", "d20"].every((k) => sh.summary[k] && sh.summary[k].n === sh.matches.filter((m) => m.fwd[k] != null).length),
    "HTTP：summary 三档的 n 与 matches 对齐");
  if (sh.matches.length) {
    ok(sh.matches.every((m) => m.path.every((v) => Number.isFinite(v))), "HTTP：path 里全是数字");
    ok(sh.bestCorr === sh.matches[0].corr, "HTTP：bestCorr = 第一段的 corr", `${sh.bestCorr}/${sh.matches[0].corr}`);
  }
} else {
  ok(typeof sh.reason === "string" && sh.reason.length > 0, "HTTP：shape.ok=false 时给 reason", sh.reason);
}

// 日 K 档与 5 分钟档用的是同一份日线：形态的日期区间应该一致（固定按日线，不跟分钟周期走）
const wd = await get("watch", { code: "sh600519", scale: "240" });
ok(wd.status === 200 && wd.body.shape && wd.body.shape.ok === sh.ok, "HTTP：日 K 档也带 shape（同一份）", String(wd.body.shape?.ok));
if (sh.ok && wd.body.shape?.ok) {
  ok(wd.body.shape.from === sh.from && wd.body.shape.to === sh.to, "HTTP：分钟档与日 K 档的形态区间一致（固定按日线）",
    `${wd.body.shape.from}→${wd.body.shape.to} vs ${sh.from}→${sh.to}`);
  ok(JSON.stringify(wd.body.shape.matches.map((m) => [m.start, m.end])) === JSON.stringify(sh.matches.map((m) => [m.start, m.end])),
    "HTTP：两档匹配到的历史段一致（同一份日线、同一套算法）");
}
ok(wd.body.candles.length >= 240, "HTTP：日 K 拿到的日线变多了（≥240 根，给形态匹配留历史）", String(wd.body.candles.length));

// 场外基金：没有形态（不回 shape 字段）
const wf = await get("watch", { code: "f000217", scale: "240" });
ok(wf.status === 200 && wf.body.ok === true && wf.body.lineMode === true, "HTTP：场外基金仍是净值折线", String(wf.status));
ok(wf.body.shape == null, "HTTP：场外基金没有 shape（按净值成交，不做形态匹配）", JSON.stringify(wf.body.shape));

// 历史太短的标的：ok=false 且有 reason（sh589490 上市不久；等它攒够 60 根后这条自动跳过）
const ws = await get("watch", { code: "sh589490", scale: "5" });
const shs = ws.body.shape;
ok(!!shs && typeof shs.ok === "boolean", "HTTP：次新 ETF 的 shape 字段也在", JSON.stringify(shs)?.slice(0, 80));
if (shs && shs.bars < 60) {
  ok(shs.ok === false && String(shs.reason).includes("60") && shs.matches === undefined,
    "HTTP：日线不足 60 根 → ok=false + reason 说清（不硬编）", `${shs.bars}/${shs.reason}`);
} else if (shs) {
  ok(shs.ok === true && Array.isArray(shs.matches), "HTTP：历史够了之后次新 ETF 也能算", String(shs.bars));
}

// 指数也能算（上证）
const wi = await get("watch", { code: "sh000001", scale: "5" });
ok(wi.status === 200 && wi.body.shape && wi.body.shape.ok === true && wi.body.shape.len === 20,
  "HTTP：指数（上证）也有历史形态", JSON.stringify(wi.body.shape)?.slice(0, 80));

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
