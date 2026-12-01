// M24 养基宝同步 e2e against local memory server (:8011)
// 分两段：① 纯函数（签名 / 字段映射 / 去重 / 与已有持仓的 diff，不联网）
//        ② HTTP（状态、未连时的预览、二维码创建与轮询 pending、settings 不泄漏 token）
// 说明：扫码成功后的「真·登录」需要人拿养基宝 App 扫，自动化测不了；这里只保证
// 「未登录/过期/二维码」这些分支的行为正确，以及映射口径不猜数。
import {
  yjbSign, mapYjbHolding, mapYjbHoldings, diffYjbHolding,
} from "../../functions/yjb.mjs";

const B = "http://127.0.0.1:8011/functions/v1/app";
let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
};

async function get(action, params = {}) {
  const qs = new URLSearchParams({ action, ...params });
  const r = await fetch(`${B}?${qs}`);
  return { status: r.status, body: await r.json() };
}
async function post(action, body = {}) {
  const r = await fetch(`${B}?action=${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}

// ---------- ① 纯函数 ----------
const sign1 = yjbSign("/qr_code", "", 1796118559);
ok(/^[0-9a-f]{32}$/.test(sign1), "签名是 32 位 md5", sign1);
ok(yjbSign("/qr_code", "", 1796118559) === sign1, "同输入签名稳定");
ok(yjbSign("/qr_code?x=1", "", 1796118559) === sign1, "查询串不参与签名（老接口口径）");
ok(yjbSign("/qr_code", "tok", 1796118559) !== sign1, "token 变了签名就变");

const m1 = mapYjbHolding({ fund_code: "501060", fund_name: "某某指数A", hold_share: 100, hold_cost: 1.05 });
ok(m1?.code === "f501060" && m1.code6 === "501060", "映射：基金代码补 f 前缀", JSON.stringify(m1?.code));
ok(m1?.share === 100 && m1?.cost === 1.05, "映射：份额与成本按数字给", `${m1?.share}/${m1?.cost}`);
ok(m1?.name === "某某指数A", "映射：带出基金名");
ok(mapYjbHolding({ fund_code: "50106", hold_share: 100, hold_cost: 1 }) === null, "映射：代码不足 6 位 → 丢弃（不猜）");
ok(mapYjbHolding({ fund_code: "501060", hold_share: 0, hold_cost: 1 }) === null, "映射：份额为 0 → 丢弃");
ok(mapYjbHolding({ fund_code: "501060", hold_share: 100, hold_cost: 0 }) === null, "映射：成本为 0 → 丢弃");
ok(mapYjbHolding({ fund_code: "501060", hold_share: 100, hold_cost: 1, first_buy_date: "20260302" })?.openedDate === "2026-03-02",
  "映射：持仓日期支持 20260302 → 2026-03-02");
ok(mapYjbHolding({ fund_code: "501060", hold_share: 100, hold_cost: 1 })?.openedDate === null, "映射：没有日期就给 null（不编今天）");
ok(mapYjbHolding({ fund_code: "501060", hold_share: 100, hold_cost: 1, hold_amount: 105.5 })?.amount === 105.5, "映射：金额有就带出");

const multi = mapYjbHoldings([
  { fund_code: "501060", hold_share: 100, hold_cost: 1.0 },
  { fund_code: "501060", hold_share: 100, hold_cost: 1.2 },
  { fund_code: "110011", hold_share: 50, hold_cost: 2.0 },
  { fund_code: "bad" },
]);
ok(multi.length === 2, "去重：同代码合并、坏行丢弃", String(multi.length));
const merged = multi.find((x) => x.code === "f501060");
ok(merged.share === 200 && merged.cost === 1.1, "去重：份额相加、成本按份额加权", `${merged?.share}/${merged?.cost}`);

ok(diffYjbHolding({ share: 200, cost: 1.1 }, null) === "add", "diff：本地没有 → 新增");
ok(diffYjbHolding({ share: 200, cost: 1.1 }, { quantity: "200", cost_price: "1.1" }) === "skip", "diff：份额成本一致 → 跳过");
ok(diffYjbHolding({ share: 210, cost: 1.1 }, { quantity: "200", cost_price: "1.1" }) === "update", "diff：份额差 5% → 更新");
ok(diffYjbHolding({ share: 200, cost: 1.2 }, { quantity: "200", cost_price: "1.1" }) === "update", "diff：成本差超 0.5% → 更新");
ok(diffYjbHolding({ share: 200.5, cost: 1.1005 }, { quantity: "200", cost_price: "1.1" }) === "skip", "diff：0.5% 以内的抖动不算改动");

// ---------- ② HTTP ----------
const u = (await post("create_user", { name: `养基宝${Date.now()}` })).body.user.id;

const st0 = await get("yjb_status", { user_id: u });
ok(st0.status === 200 && st0.body.ok === true && st0.body.linked === false, "状态：新用户未连接", JSON.stringify(st0.body));
ok(Array.isArray(st0.body.accounts) && st0.body.accounts.length === 0, "状态：未连接时账户列表为空数组");

const pre0 = await post("yjb_preview", { user_id: u });
ok(pre0.body.ok === false && pre0.body.error === "yjb_not_linked", "未连接时预览被挡（不报 500）", `${pre0.status}/${pre0.body.error}`);

const set0 = await get("settings", { user_id: u });
ok(set0.body.yjbLinked === false, "settings：给出 yjbLinked=false");
ok(!("yjb" in (set0.body.settings ?? {})), "settings：响应里不出现 yjb 字段（token 不下发）");

// 二维码：真实打养基宝老接口。上游挂了/被拦时只提示，不算失败（不把外部依赖当成本项目的回归红线）
const qr = await post("yjb_qr", { user_id: u });
if (qr.body.ok && qr.body.id && qr.body.url) {
  ok(true, "二维码：拿到 id 与扫码 url", qr.body.id);
  ok(/^https?:\/\/weixin\.qq\.com\//.test(qr.body.url), "二维码：url 是可扫的链接", qr.body.url);
  const poll = await get("yjb_qr_state", { user_id: u, id: qr.body.id });
  ok(poll.status === 200 && ["pending", "expired"].includes(poll.body.state), "轮询：未扫码时只回 pending/expired（不会假装成功）", JSON.stringify(poll.body.state));
  const bad = await get("yjb_qr_state", { user_id: u, id: "loginQrId-not-exist" });
  ok(bad.body.state !== "done", "轮询：假 id 不会被当成扫码成功", JSON.stringify(bad.body.state));
} else {
  console.log(`SKIP 二维码：养基宝接口这次不可用（${qr.body.error ?? qr.status} ${qr.body.message ?? ""}）`);
}

const un = await post("yjb_unlink", { user_id: u });
ok(un.body.ok === true, "断开连接：未连接时也能安全调用");

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
