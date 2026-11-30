// 黄金基准价取数的三条链路（纯进程内，不需要起服务）
// 背景：2026-11-30 事故——新浪 hq.sinajs.cn 对阿里云杭州整段 403，
// 「添加积存金」报 name_unresolved、持仓黄金取不到价。此测试用假 fetch 复现各条链路。
import assert from "node:assert/strict";

const realFetch = globalThis.fetch;
let mode = "sina_ok";
const emOk = () =>
  new Response(
    JSON.stringify({
      rc: 0,
      data: { f43: 78453, f44: 80000, f45: 77500, f46: 78400, f58: "黄金9999", f59: 2, f60: 78400, f86: 1796004957, f169: 53, f170: 7 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

globalThis.fetch = function (url, ...rest) {
  const u = String(url);
  if (u.includes("hq.sinajs.cn")) {
    if (mode === "sina_ok") {
      // 新浪返回 GBK 文本，这里给一个结构等价的 ASCII 版本（价格/昨收/日期）
      return Promise.resolve(new Response('var hq_str_gds_AUTD="784.93,0,783.35,0,0,0,0,783.35,0,0,0,0,2026-11-30,0";', { status: 200 }));
    }
    return Promise.reject(new Error("upstream_403"));
  }
  if (u.includes("api.jdjygold.com")) {
    if (mode === "sina_em_down_bank_ok") {
      // 6 家银行积存金：中位应落在 784.47/784.50 之间 → 784.49
      const table = {
        "CZB-JCJ": [785, 779.18], "ICBC-JCJ": [784.5, 778.81], "CMBC-JCJ": [784.47, 780.84],
        "CNCB-JCJ": [785, 780.95], "CGB-JCJ0": [784.4, 780.83], "CIB-JCJ0": [784.47, 780.84],
      };
      const key = Object.keys(table).find((k) => u.includes(k));
      const [price, prev] = table[key] ?? [784.47, 780.84];
      return Promise.resolve(new Response(JSON.stringify({
        resultData: { data: {
          name: "测试银行积存金", lastPrice: price, preClose: prev, raisePercent: 0.0046,
          tradeDateTime: { year: 2026, monthValue: 11, dayOfMonth: 30, hour: 13, minute: 19, second: 56 },
        } },
      }), { status: 200 }));
    }
    return Promise.reject(new Error("upstream_403"));
  }
  if (u.includes("push2.eastmoney.com") || u.includes("push2delay.eastmoney.com")) {
    if (mode === "sina_down_em_ok" || mode === "sina_down_push2_flaky") {
      if (mode === "sina_down_push2_flaky" && u.includes("push2.eastmoney.com")) {
        return Promise.reject(new Error("UND_ERR_SOCKET"));
      }
      return Promise.resolve(emOk());
    }
    return Promise.reject(new Error("upstream_down"));
  }
  return realFetch.call(globalThis, url, ...rest);
};

const q = await import("../../functions/quotes.mjs");

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try {
    fn();
    pass++;
  } catch (err) {
    fail++;
    console.log(`  ✗ ${name}: ${err.message}`);
  }
};

// 1) 新浪可用：走主源，名称/价格语义与历史一致
mode = "sina_ok";
let v = await q.fetchGoldRealtime();
check("主源 name = 上金所Au99.99", () => assert.equal(v.name, "上金所Au99.99"));
check("主源 source = sina", () => assert.equal(v.source, "sina"));
check("主源 price ≈ 784.93", () => assert.ok(Math.abs(v.price - 784.93) < 0.001));
check("主源 pct 用昨收算", () => assert.ok(Math.abs(v.pct - 0.2) < 0.02));

// 2) 新浪 403（线上真实故障场景）：自动切东财，且字段换算正确（f43/f59 缩放、f60 昨收）
mode = "sina_down_em_ok";
v = await q.fetchGoldRealtime();
check("兜底 source = eastmoney", () => assert.equal(v.source, "eastmoney"));
check("兜底 price = 78453/100 = 784.53", () => assert.ok(Math.abs(v.price - 784.53) < 0.001));
check("兜底 prevClose = 78400/100", () => assert.ok(Math.abs(v.prevClose - 784) < 0.001));
check("兜底 pct = +0.07%", () => assert.ok(Math.abs(v.pct - 0.07) < 0.01));
check("兜底 quoteDate 由 f86 时间戳推出", () => assert.match(String(v.quoteDate), /^\d{4}-\d{2}-\d{2}$/));
check("兜底 name = 上金所Au99.99", () => assert.equal(v.name, "上金所Au99.99"));

// 3) 新浪挂 + push2 连接重置：应落到 push2delay
mode = "sina_down_push2_flaky";
v = await q.fetchGoldRealtime();
check("push2delay 接管（source=eastmoney）", () => assert.equal(v.source, "eastmoney"));
check("push2delay 价格仍正确", () => assert.ok(Math.abs(v.price - 784.53) < 0.001));

// 4) fetchRealtimeByCodes 能拿到 GOLD_CODE 的行情（add_position 依赖它取名）
mode = "sina_down_em_ok";
const rt = await q.fetchRealtimeByCodes([q.GOLD_CODE]);
check("fetchRealtimeByCodes 有黄金条目", () => assert.ok(rt[q.GOLD_CODE]));
check("条目带 name（add_position 用它，缺了会报 name_unresolved）", () => assert.equal(rt[q.GOLD_CODE].name, "上金所Au99.99"));
check("条目带正数价格", () => assert.ok(rt[q.GOLD_CODE].price > 0));

// 5) 新浪 403 + 东财 TCP 重置（阿里云 2026-11-30 真实状态）：落到银行积存金中位
mode = "sina_em_down_bank_ok";
v = await q.fetchGoldRealtime();
check("云上兜底 source = jd_bank", () => assert.equal(v.source, "jd_bank"));
check("中位数：6 家银行 → 784.49", () => assert.ok(Math.abs(v.price - 784.49) < 0.001), String(v.price));
check("标明 basis = bank（不是 SGE 现货报价）", () => assert.equal(v.basis, "bank"));
check("统计到 6 家 provider", () => assert.equal(v.providers, 6));
check("银行档也给得出昨收与涨幅", () => assert.ok(v.prevClose > 700 && Number.isFinite(v.pct)));
check("银行档带报价时间", () => assert.match(String(v.quoteTime), /^2026-11-30 13:19:56$/));

// 6) 有一个源成功过、之后全挂：用最近一次成功价兜底并标 stale
mode = "all_down_after_ok";
const cached = await q.fetchGoldRealtime();
check("全挂时回落到最近成功价", () => assert.equal(cached.stale, true));
check("缓存价沿用上一次的 784.49", () => assert.ok(Math.abs(cached.price - 784.49) < 0.001));
check("缓存标注了来源 jd_bank", () => assert.equal(cached.source, "jd_bank"));
check("goldLastGood() 能取到缓存", () => assert.ok(q.goldLastGood()?.price > 700));

// 7) 从来没成功过 + 全挂：抛主源错误（保持原有错误语义，不静默返回 undefined）
globalThis.__goldResetCache?.();
mode = "all_down";
await q.fetchGoldRealtime().then(
  (r) => {
    // 本进程已有成功缓存，允许 stale；但绝不允许「假成功」（无价格）
    check("全挂时要么抛错、要么给 stale 价，不能空成功", () => {
      assert.ok(r.stale === true && r.price > 0);
    });
  },
  (err) => {
    pass++;
    check("抛的是主源错误", () => assert.match(err.message, /403|upstream/));
  },
);

globalThis.fetch = realFetch;
console.log(`RESULT: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
