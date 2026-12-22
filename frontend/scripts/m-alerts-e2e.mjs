// M36 总览 · 今日提醒 —— 纯函数口径 + HTTP e2e
// 用法：先起测试服务（PORT=8011 DB_DEV=memory node server.mjs），再 node scripts/m-alerts-e2e.mjs
// 纯函数直接 import 生产模块（不另写一套公式，避免「自证」）。
import {
  TODAY_ALERT_CONFIG, TODAY_ALERT_NOTE, TODAY_ALERT_SESSIONS, TODAY_ALERT_LEVEL_RANK, VOL_STATE_LABEL,
  alertFor, buildTodayAlerts, priorRange, volState, quoteIsToday, fmtAlertPrice, cnStamp,
} from "../../functions/alerts.mjs";

const B = process.env.BASE ?? "http://127.0.0.1:8011/functions/v1/app";
const TODAY = "2026-12-22";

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
async function post(action, payload = {}) {
  const r = await fetch(`${B}?action=${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
}

// ---------- 合成日线 ----------
// n 根「之前」的日线（date < today），high/low 固定；再补一根「今天」的 bar（high 11.5 / low 8.5）——
// 它必须被 priorRange 剔掉，否则「现价突破 20 日新高」永远不可能成立。
function priorBars({ n = 20, hi = 10.2, lo = 9.8, today = TODAY, withToday = true } = {}) {
  const d0 = Date.UTC(2026, 10, 1); // 2026-11-01
  const out = [];
  for (let i = 0; i < n; i++) {
    const date = new Date(d0 + i * 86400e3).toISOString().slice(0, 10);
    out.push({ date, open: 10, close: 10, high: hi, low: lo, volume: 1000 });
  }
  if (withToday) out.push({ date: today, open: 10, close: 10.05, high: 11.5, low: 8.5, volume: 2000 });
  return out;
}
const PB = priorBars(); // 前 20 日：high 10.20 / low 9.80；另有今天的 bar（11.5 / 8.5）
const Q = (o = {}) => ({ price: 10.1, pct: 1.0, high: 10.15, low: 10.0, volumeRatio: 1.0, quoteTime: "20261222141500", ...o });
const A = (quote, bars = PB, extra = {}) => alertFor({
  code: "sh600000", name: "测试股", held: true, quote, bars, today: TODAY, ...extra,
});

// ============ 1) 小工具：时间 / 价格格式 ============
ok(cnStamp(Date.UTC(2026, 11, 22, 6, 19, 38)) === "2026-12-22 14:19:38", "时间：UTC 06:19:38 → 北京 14:19:38", cnStamp(Date.UTC(2026, 11, 22, 6, 19, 38)));
ok(cnStamp(new Date(Date.UTC(2026, 11, 22, 16, 0, 5))) === "2026-12-23 00:00:05", "时间：东八区跨日正确", cnStamp(Date.UTC(2026, 11, 22, 16, 0, 5)));
ok(fmtAlertPrice(1517.19) === "1517.19" && fmtAlertPrice(10) === "10.00", "价位：10 元以上 2 位小数", `${fmtAlertPrice(1517.19)}/${fmtAlertPrice(10)}`);
ok(fmtAlertPrice(0.669) === "0.669" && fmtAlertPrice(0.62) === "0.620", "价位：10 元以下 3 位小数（ETF 口径）", `${fmtAlertPrice(0.669)}/${fmtAlertPrice(0.62)}`);
ok(fmtAlertPrice(null) === "--" && fmtAlertPrice("x") === "--", "价位：空值 → --");

// ============ 2) 量比分档（阈值与看盘「播报」一致） ============
ok(TODAY_ALERT_CONFIG.shrink === 0.7 && TODAY_ALERT_CONFIG.expand === 1.35, "阈值：量比 <0.7 不够、>1.35 放量", JSON.stringify(TODAY_ALERT_CONFIG));
ok(volState(0.49) === "heavy_shrink" && volState(0.5) === "shrink" && volState(0.69) === "shrink",
  "量比分档：<0.5 明显萎缩；0.5–0.7 萎缩", `${volState(0.49)}/${volState(0.5)}/${volState(0.69)}`);
ok(volState(0.7) === "normal" && volState(1.0) === "normal" && volState(1.35) === "normal",
  "量比分档：0.7–1.35 正常（边界含 0.7 / 1.35）", `${volState(0.7)}/${volState(1.0)}/${volState(1.35)}`);
ok(volState(1.36) === "expand" && volState(2) === "expand" && volState(2.01) === "heavy_expand",
  "量比分档：>1.35 放大；>2 暴增", `${volState(1.36)}/${volState(2)}/${volState(2.01)}`);
ok(volState(null) === null && volState(0) === null && volState("x") === null && volState(-1) === null, "量比分档：脏值 → null");
ok(Object.keys(VOL_STATE_LABEL).length === 5 && VOL_STATE_LABEL.expand === "量能放大", "量比分档：5 档都有中文标签");

// ============ 3) 「前 20 个交易日」的高低点 ============
const rng = priorRange(PB, TODAY, 20);
ok(rng && rng.high === 10.2 && rng.low === 9.8, "20 日区间：取前 20 个交易日的最高 / 最低", JSON.stringify(rng));
ok(rng.n === 20 && rng.from === "2026-11-01" && rng.to === "2026-11-20", "20 日区间：窗口就是前 20 根（到昨天为止）", `${rng.from}→${rng.to}`);
ok(rng.high < 11.5 && rng.low > 8.5, "20 日区间：**今天**那根（11.5 / 8.5）不算进去");
ok(priorRange(PB, TODAY, 10)?.n === 10 && priorRange(PB, TODAY, 10).from === "2026-11-11",
  "20 日区间：days 可调（10 日 → 最后 10 根）", String(priorRange(PB, TODAY, 10)?.from));
const old = priorBars({ n: 25, hi: 10.2, lo: 9.8, withToday: false }).map((b, i) => (i < 5 ? { ...b, high: 99, low: 1 } : b));
ok(priorRange([...old, { date: TODAY, high: 11.5, low: 8.5, close: 10 }], TODAY, 20)?.high === 10.2,
  "20 日区间：只取最近 20 根（更早的 99 / 1 不进窗口）");
ok(priorRange(priorBars({ n: 19, withToday: false }), TODAY, 20) === null, "20 日区间：之前不足 20 根 → null（不做突破提醒）");
const tBars = priorBars().map((b) => ({ t: `${b.date} 00:00:00`, open: b.open, close: b.close, high: b.high, low: b.low }));
ok(priorRange(tBars, TODAY, 20)?.high === 10.2, "20 日区间：bar 用 t 字段（看盘口径）也认");
const mixtoday = [...priorBars({ n: 20, withToday: false }), { date: TODAY, open: 10, close: 10, high: 99, low: 0.5 }];
ok(priorRange(mixtoday, TODAY, 20).high === 10.2 && priorRange(mixtoday, TODAY, 20).low === 9.8,
  "20 日区间：今天创了新高也不改变「前 20 日高点」");

// ============ 4) quoteIsToday：不拿昨天的行情当今天 ============
ok(quoteIsToday({ quoteTime: "20261222141505" }, TODAY) === true, "行情日期：腾讯 14 位时间戳 → 今天");
ok(quoteIsToday({ quoteTime: "20261221150000" }, TODAY) === false, "行情日期：昨天的 → 不是今天");
ok(quoteIsToday({ quoteTime: "2026-12-22 14:15:05" }, TODAY) === true, "行情日期：带横杠的也认");
ok(quoteIsToday({}, TODAY) === true && quoteIsToday(null, TODAY) === true, "行情日期：没有时间戳就不拦（兼容旧数据）");

// ============ 5) 单只规则：每种提醒都能出来 ============
const CASES = [
  ["放量突破 20 日新高", Q({ price: 10.5, pct: 4.0, high: 10.55, low: 10.0, volumeRatio: 1.8 }), "breakout_vol", "good"],
  ["缩量突破 20 日新高", Q({ price: 10.5, pct: 4.0, high: 10.55, low: 10.0, volumeRatio: 0.55 }), "breakout_dry", "warn"],
  ["站上 20 日新高（量能正常）", Q({ price: 10.5, pct: 4.0, high: 10.55, low: 10.0, volumeRatio: 1.0 }), "breakout", "info"],
  ["冲高回落（盘中摸过 20 日新高）", Q({ price: 10.1, pct: 1.0, high: 10.3, low: 10.0, volumeRatio: 1.0 }), "breakout_fade", "warn"],
  ["放量跌破 20 日新低", Q({ price: 9.6, pct: -3.5, high: 9.7, low: 9.55, volumeRatio: 1.9 }), "breakdown_vol", "alert"],
  ["跌破 20 日新低（量能正常）", Q({ price: 9.6, pct: -3.5, high: 9.7, low: 9.55, volumeRatio: 1.0 }), "breakdown", "alert"],
  ["探底收回（盘中破过 20 日新低）", Q({ price: 9.9, pct: -1.0, high: 9.95, low: 9.7, volumeRatio: 1.0 }), "breakdown_recover", "info"],
  ["放量下跌", Q({ price: 10.1, pct: -2.5, high: 10.15, low: 10.0, volumeRatio: 1.8 }), "divergence_down", "alert"],
  ["价涨量缩", Q({ price: 10.1, pct: 2.5, high: 10.15, low: 10.0, volumeRatio: 0.5 }), "divergence_up", "warn"],
  ["今天跌了 3.5%（量能正常）", Q({ price: 10.1, pct: -3.5, high: 10.15, low: 10.0, volumeRatio: 1.0 }), "move_down", "warn"],
  ["今天涨了 3.5%（量能正常）", Q({ price: 10.1, pct: 3.5, high: 10.15, low: 10.0, volumeRatio: 1.0 }), "move_up", "info"],
  ["量能不够（平盘缩量）", Q({ price: 10.05, pct: 0.0, high: 10.1, low: 10.0, volumeRatio: 0.5 }), "vol_shrink", "warn"],
  ["放量（平盘）", Q({ price: 10.05, pct: 0.0, high: 10.1, low: 10.0, volumeRatio: 1.8 }), "vol_expand", "info"],
];
for (const [name, q, key, level] of CASES) {
  const a = A(q);
  ok(a && a.key === key && a.level === level, `提醒规则：${name} → ${key} / ${level}`, a ? `${a.key}/${a.level}` : "null");
}
const bt = A(Q({ price: 10.5, pct: 4.0, high: 10.55, low: 10.0, volumeRatio: 1.8 }));
ok(bt.title.includes("放量突破 20 日新高 10.20"), "文案：突破标题带 20 日新高价", bt.title);
ok(bt.detail.includes("量比 1.80 倍") && bt.detail.includes("量能放大"), "文案：突破详情带量比与分档", bt.detail);
ok(bt.price === 10.5 && bt.pct === 4 && bt.volumeRatio === 1.8 && bt.held === true && bt.code === "sh600000",
  "字段：price / pct / volumeRatio / held / code 都带上", JSON.stringify(bt));
const bd = A(Q({ price: 9.6, pct: -3.5, high: 9.7, low: 9.55, volumeRatio: 1.9 }));
ok(bd.title.includes("放量跌破 20 日新低 9.80") && bd.detail.includes("量比 1.90 倍"), "文案：破位标题与量比", `${bd.title}|${bd.detail.slice(0, 40)}`);
const vs1 = A(Q({ price: 10.05, pct: 0.0, high: 10.1, low: 10.0, volumeRatio: 0.5 }));
ok(vs1.title === "量能不够：量比 0.50 倍" && vs1.detail.includes("50%"), "文案：量能不够带百分比", `${vs1.title}|${vs1.detail.slice(0, 40)}`);
const md = A(Q({ price: 10.1, pct: -3.5, high: 10.15, low: 10.0, volumeRatio: 1.0 }));
ok(md.title === "今天跌了 3.50%" && md.detail.includes("9.80"), "文案：大跌标题 + 20 日低点位置", md.detail);
const fade = A(Q({ price: 10.1, pct: 1.0, high: 10.3, low: 10.0, volumeRatio: 1.0 }));
ok(fade.title.includes("冲高回落") && fade.title.includes("10.20") && fade.detail.includes("10.30"),
  "文案：冲高回落说明「盘中最高摸到多少」", `${fade.title}|${fade.detail.slice(0, 50)}`);

// 边界：没有异动 → null；缺字段 → null / 不硬凑
ok(A(Q({ price: 10.1, pct: 0.5, high: 10.15, low: 10.0, volumeRatio: 1.0 })) === null, "提醒规则：量价都正常 → 不出提醒（不刷屏）");
ok(A(null) === null && A(Q({ price: null })) === null && A(Q({ price: 0 })) === null, "提醒规则：没现价 → null");
ok(A(Q({ price: 10.1, pct: 0.5, volumeRatio: null })) === null, "提醒规则：没有量比 → 量能类不出（不猜）");
const noHist = A(Q({ price: 10.5, pct: 4.0, high: 10.55, low: 10.0, volumeRatio: 1.0 }), PB.slice(0, 10));
ok(noHist && noHist.key === "move_up", "提醒规则：历史不足 20 根 → 不做突破，退到涨跌幅提醒", noHist?.key);
const vrMissingBreak = A(Q({ price: 10.5, pct: 4.0, high: 10.55, low: 10.0, volumeRatio: null }));
ok(vrMissingBreak?.key === "breakout" && vrMissingBreak.detail.includes("量比缺失"), "提醒规则：量比缺失时不吹「放量」", vrMissingBreak?.detail);
// 优先级：放量下跌比「大跌」更具体；跌破新低比放量下跌更具体
ok(A(Q({ price: 9.6, pct: -4.5, high: 9.7, low: 9.55, volumeRatio: 1.9 })).key === "breakdown_vol", "优先级：破位 > 放量下跌 > 大跌");
ok(A(Q({ price: 10.1, pct: -4.5, high: 10.15, low: 10.0, volumeRatio: 1.8 })).key === "divergence_down", "优先级：放量下跌 > 大跌");
ok(A(Q({ price: 10.1, pct: -4.5, high: 10.15, low: 10.0, volumeRatio: 0.5 })).key === "move_down", "优先级：缩量大跌 → 大跌（量能写进详情）");

// ============ 6) 汇总：去重 / 排序 / 截断 / stale / 统计 ============
const rowA = { code: "sh600001", name: "甲股", held: true, quote: Q({ price: 10.1, pct: -2.5, volumeRatio: 1.8 }), bars: PB }; // alert
const rowC = { code: "sh600003", name: "丙股", held: false, quote: Q({ price: 10.05, pct: 0.0, high: 10.1, low: 10.0, volumeRatio: 0.5 }), bars: PB }; // warn
const rowB = { code: "sh600002", name: "乙股", held: false, quote: Q({ price: 10.5, pct: 4.5, high: 10.55, low: 10.0, volumeRatio: 1.8 }), bars: PB }; // good
const rowD = { code: "sh600004", name: "丁股", held: false, quote: Q({ price: 10.05, pct: 0.0, high: 10.1, low: 10.0, volumeRatio: 1.8 }), bars: PB }; // info
const now = Date.UTC(2026, 11, 22, 6, 19, 38);
const sum = buildTodayAlerts({ rows: [rowD, rowB, rowA, rowC], today: TODAY, now, session: "open" });
ok(sum.ok === true && sum.alerts.length === 4 && sum.total === 4 && sum.omitted === 0, "汇总：4 条都在", JSON.stringify({ n: sum.alerts.length, total: sum.total }));
ok(sum.alerts.map((a) => a.level).join(",") === "alert,warn,good,info",
  "汇总：按严重度排序 alert → warn → good → info（同级才看涨跌幅）", sum.alerts.map((a) => `${a.level}:${a.key}`).join(","));
ok(sum.alerts[0].code === "sh600001" && sum.alerts[1].code === "sh600003" && sum.alerts[2].code === "sh600002" && sum.alerts[3].code === "sh600004",
  "汇总：排序后的代码顺序", sum.alerts.map((a) => a.code).join(","));
ok(sum.as_of === "2026-12-22 14:19:38", "汇总：as_of 是北京时间", sum.as_of);
ok(sum.session === "open" && sum.session_label === "盘中", "汇总：session → 中文 label", `${sum.session}/${sum.session_label}`);
ok(sum.covered.codes === 4 && sum.covered.held === 1 && sum.covered.watchOnly === 3, "汇总：覆盖只数（持仓 / 自选）", JSON.stringify(sum.covered));
ok(sum.quiet === 0 && sum.stale === 0, "汇总：quiet / stale 计数", `${sum.quiet}/${sum.stale}`);
ok(sum.note === TODAY_ALERT_NOTE && sum.note.includes("不是买卖信号"), "汇总：带口径脚注（不是买卖信号）");
ok(TODAY_ALERT_SESSIONS.holiday === "休市" && TODAY_ALERT_SESSIONS.lunch === "午间休市", "汇总：五种 session 都有中文");
ok(TODAY_ALERT_LEVEL_RANK.alert === 0 && TODAY_ALERT_LEVEL_RANK.info === 3, "汇总：严重度 rank 表");

// 去重：同一只票既是持仓又是自选 → 只留一条，held 取并集；代码大小写归一
const dup = buildTodayAlerts({
  rows: [
    { code: "SH600001", name: "甲股", held: false, quote: rowA.quote, bars: PB },
    { code: "sh600001", name: "", held: true, quote: rowA.quote, bars: PB },
  ], today: TODAY, now,
});
ok(dup.alerts.length === 1 && dup.alerts[0].held === true && dup.covered.codes === 1 && dup.covered.held === 1,
  "汇总：持仓 ∩ 自选 去重成一条，held=true", JSON.stringify({ n: dup.alerts.length, held: dup.alerts[0]?.held, c: dup.covered }));

// stale：行情不是今天的 → 不进提醒也不进 quiet
const staleSum = buildTodayAlerts({
  rows: [{ code: "sh600001", name: "甲股", held: true, quote: Q({ quoteTime: "20261221150000" }), bars: PB }], today: TODAY, now,
});
ok(staleSum.alerts.length === 0 && staleSum.stale === 1 && staleSum.quiet === 0 && staleSum.covered.codes === 1,
  "汇总：昨天的行情不算今天（stale=1，不出提醒）", JSON.stringify({ a: staleSum.alerts.length, s: staleSum.stale, q: staleSum.quiet }));

// quiet：今天的行情但没异动
const quietSum = buildTodayAlerts({
  rows: [{ code: "sh600009", name: "无事股", held: false, quote: Q({ price: 10.1, pct: 0.5, volumeRatio: 1.0 }), bars: PB }], today: TODAY, now,
});
ok(quietSum.alerts.length === 0 && quietSum.quiet === 1 && quietSum.stale === 0, "汇总：无异常 → quiet=1", JSON.stringify({ q: quietSum.quiet, s: quietSum.stale }));

// 截断
const cut = buildTodayAlerts({ rows: [rowA, rowB, rowC, rowD], today: TODAY, now, maxAlerts: 2 });
ok(cut.alerts.length === 2 && cut.total === 4 && cut.omitted === 2, "汇总：maxAlerts 截断，total/omitted 说清还有几条", JSON.stringify({ n: cut.alerts.length, total: cut.total, o: cut.omitted }));
ok(cut.alerts[0].level === "alert" && cut.alerts[1].level === "warn", "汇总：截断的是排序靠后的");

// 空 rows / session 透传
const none = buildTodayAlerts({ rows: [], today: TODAY, now, session: "holiday", sessionLabel: "休市" });
ok(none.ok === true && none.alerts.length === 0 && none.covered.codes === 0 && none.session === "holiday" && none.session_label === "休市",
  "汇总：空 rows 也返回合法结构", JSON.stringify({ ok: none.ok, c: none.covered }));

// ============ 7) HTTP：dashboard 里的 today_alerts ============
const uname = `提醒${Date.now() % 1000000}`;
const cr = await post("create_user", { name: uname });
ok(cr.body?.ok === true && !!cr.body.user?.id, "HTTP：建测试用户", JSON.stringify(cr.body).slice(0, 100));
const uid = cr.body.user.id;

// 空用户：没有覆盖 → ok=true / codes=0 / 空提醒
const emptyDash = await get("dashboard", { user_id: uid });
const te0 = emptyDash.body.today_alerts;
ok(emptyDash.status === 200 && te0 && te0.ok === true, "HTTP：空用户的 dashboard 也带 today_alerts（ok=true）", JSON.stringify(te0).slice(0, 120));
ok(te0.covered.codes === 0 && te0.alerts.length === 0 && te0.total === 0, "HTTP：空用户覆盖 0 只、0 条提醒", JSON.stringify(te0.covered));
ok(typeof te0.note === "string" && te0.note.includes("不是买卖信号"), "HTTP：note 口径在");
ok(typeof te0.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(te0.date), "HTTP：date 是 YYYY-MM-DD", te0.date);
ok(typeof te0.as_of === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(te0.as_of), "HTTP：as_of 是北京时间字符串", te0.as_of);
ok(["open", "lunch", "closed", "pre", "holiday"].includes(te0.session), "HTTP：session 是五种之一", te0.session);

// 加持仓：2 只 ETF + 1 只场外基金 + 积存金；自选：1 只与持仓重复 + 1 只纯自选
for (const p of [
  { asset_type: "etf", code: "sh588940", name: "科创50ETF富国", quantity: "1000", cost_price: "0.7", opened_date: "2026-11-20" },
  { asset_type: "etf", code: "sz159992", name: "创新药ETF银华", quantity: "1000", cost_price: "0.8", opened_date: "2026-11-20" },
  { asset_type: "fund", code: "f000217", name: "华安黄金ETF联接C", quantity: "1000", cost_price: "2.5", opened_date: "2026-11-20" },
  { asset_type: "gold", code: "gold", name: "积存金", quantity: "1", cost_price: "600", opened_date: "2026-11-20" },
]) {
  const r = await post("add_position", { user_id: uid, ...p });
  ok(r.body?.ok === true, `HTTP：加持仓 ${p.code}`, JSON.stringify(r.body).slice(0, 80));
}
await post("set_settings", { user_id: uid, data: { watchlist: [{ code: "sh588940", name: "科创50ETF富国" }, { code: "sz159971", name: "创业板ETF富国" }] } });

const d1 = await get("dashboard", { user_id: uid });
const ta = d1.body.today_alerts;
ok(d1.status === 200 && d1.body.ok === true && ta && ta.ok === true, "HTTP：有持仓后 dashboard 正常、today_alerts 存在", String(d1.status));
ok(ta.covered.codes === 3 && ta.covered.held === 2 && ta.covered.watchOnly === 1,
  "HTTP：覆盖 3 只 = 持仓 2（sh588940、sz159992）+ 纯自选 1（sz159971）；重复的不重复计", JSON.stringify(ta.covered));
ok(ta.skipped?.funds === 1 && ta.skipped?.gold === 1 && (ta.skipped?.watch_funds ?? 0) === 0,
  "HTTP：场外基金 1 只、积存金 1 只被跳过（没有盘中量能）", JSON.stringify(ta.skipped));
ok(String(ta.scope_note ?? "").includes("覆盖 3 只") && String(ta.scope_note).includes("场外基金 1 只")
  && String(ta.scope_note).includes("积存金 1 只"), "HTTP：scope_note 说明覆盖与不覆盖", ta.scope_note);
ok(!ta.alerts.some((a) => a.code === "f000217" || a.code === "gold" || a.code === "SGE_AU9999"),
  "HTTP：场外基金 / 积存金不会出现在提醒里");
const inSession = ta.session === "open" || ta.session === "lunch" || ta.session === "closed";
if (inSession) {
  ok(ta.alerts.length + ta.quiet + ta.stale === ta.covered.codes,
    "HTTP：alerts + quiet + stale = 覆盖只数", `${ta.alerts.length}+${ta.quiet}+${ta.stale} vs ${ta.covered.codes}`);
  ok(ta.total === ta.alerts.length && ta.omitted === 0, "HTTP：无截断时 total = alerts.length", `${ta.total}/${ta.alerts.length}`);
  ok(ta.stale === 0, "HTTP：盘中/收盘后 3 只 ETF 的行情都是今天的（stale=0）", String(ta.stale));
  ok(ta.alerts.every((a) => /^(sh|sz|bj)\d{6}$/.test(a.code)), "HTTP：提醒的 code 都是场内代码",
    JSON.stringify(ta.alerts.map((a) => a.code)));
  ok(ta.alerts.every((a) => typeof a.name === "string" && a.name.length > 0 && typeof a.held === "boolean"
    && ["alert", "warn", "good", "info"].includes(a.level) && typeof a.key === "string" && a.key.length > 0
    && typeof a.title === "string" && a.title.length > 0 && typeof a.detail === "string" && a.detail.length > 10
    && Number.isFinite(a.price) && a.price > 0),
    "HTTP：每条提醒字段齐全（code/name/held/level/key/title/detail/price）");
  ok(ta.alerts.every((a) => a.pct == null || Number.isFinite(a.pct)), "HTTP：pct 是数字或 null");
  ok(ta.alerts.every((a, i, arr) => i === 0 || TODAY_ALERT_LEVEL_RANK[arr[i - 1].level] <= TODAY_ALERT_LEVEL_RANK[a.level]),
    "HTTP：提醒已按严重度排好序");
  ok(ta.alerts.every((a) => a.name !== a.code), "HTTP：名字不是拿代码顶替的", JSON.stringify(ta.alerts.map((a) => `${a.code}=${a.name}`)));
} else {
  ok(ta.alerts.length === 0 && ta.total === 0, "HTTP：休市/未开盘 → 没有提醒（不拿昨天数据凑）", `${ta.session}/${ta.alerts.length}`);
}

// 加自选里的场外基金 + 再加一只场内 → 覆盖/跳过计数跟着变
await post("set_settings", { user_id: uid, data: { watchlist: [
  { code: "sh588940", name: "科创50ETF富国" }, { code: "sz159971", name: "创业板ETF富国" },
  { code: "sh512690", name: "酒ETF鹏华" }, { code: "f012414", name: "白酒联接" },
] } });
const d2 = await get("dashboard", { user_id: uid });
const ta2 = d2.body.today_alerts;
ok(ta2.covered.codes === 4 && ta2.covered.held === 2 && ta2.covered.watchOnly === 2, "HTTP：自选加 1 只场内 → 覆盖 4 只（持仓 2 · 自选 2）", JSON.stringify(ta2.covered));
ok(ta2.skipped?.watch_funds === 1, "HTTP：自选里的场外基金被跳过并计数（watch_funds=1）", JSON.stringify(ta2.skipped));
ok(String(ta2.scope_note).includes("自选里的场外基金 1 只") && String(ta2.scope_note).includes("覆盖 4 只"), "HTTP：scope_note 跟着变", ta2.scope_note);
if (inSession) {
  ok(ta2.alerts.length + ta2.quiet + ta2.stale === 4, "HTTP：覆盖 4 只后 alerts+quiet+stale=4", `${ta2.alerts.length}+${ta2.quiet}+${ta2.stale}`);
  ok(ta2.alerts.every((a) => ["sh588940", "sz159992", "sz159971", "sh512690"].includes(a.code)),
    "HTTP：四条 ETF 都在覆盖范围里（只是不一定有提醒）", JSON.stringify(ta2.alerts.map((a) => a.code)));
  ok(ta2.alerts.some((a) => a.held === false) || ta2.quiet + ta2.stale > 0, "HTTP：自选只也能有提醒或安静");
}

// 缓存：盘中 60 秒内重复请求应拿到同一份快照（as_of 相同）——盘前/休市不走缓存
if (inSession) {
  const d3 = await get("dashboard", { user_id: uid });
  ok(d3.body.today_alerts?.as_of === ta2.as_of, "HTTP：60 秒内重复请求命中缓存（as_of 相同）", `${d3.body.today_alerts?.as_of} vs ${ta2.as_of}`);
  ok(JSON.stringify(d3.body.today_alerts?.alerts) === JSON.stringify(ta2.alerts), "HTTP：缓存回包与首次一致");
}

// 清空自选 → 覆盖回落
await post("set_settings", { user_id: uid, data: { watchlist: [] } });
const d4 = await get("dashboard", { user_id: uid });
ok(d4.body.today_alerts?.covered.codes === 2 && d4.body.today_alerts?.covered.watchOnly === 0,
  "HTTP：清空自选 → 只覆盖持仓的 2 只 ETF（自选 0）", JSON.stringify(d4.body.today_alerts?.covered));

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
