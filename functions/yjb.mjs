// 养基宝同步（读侧）：二维码登录 + 账户/持仓读取 + 映射到本项目持仓模型
//
// 来由（2026-12-01）：用户问「基金加仓可以图片识别吗」→ 又说「或者可以同步养基宝的数据」→ 让我去 GitHub 找养基宝 API。
// 找到的公开逆向资料：https://github.com/Ye-Yu-Mo/yjb-api（README + API.md + yjb_tool.py，仅供学习/个人使用），
// 里面有浏览器插件老接口 `http://browser-plug-api.yangjibao.com` 的完整用法：
//   GET  /qr_code                  → {url, id}    （用养基宝 App 扫码，平台侧确认；**我们不经手账号密码**）
//   GET  /qr_code_state/{id}       → {state}      （"1" = 等扫码；2/"2" = 扫码成功，data.token 是登录态）
//   GET  /user_account             → 账户列表
//   GET  /fund_hold?account_id=N   → 该账户的基金持仓（fund_code / hold_share / hold_cost …）
//   GET  /notice                   → 公告（用来探活）
// 签名：Request-Time = unix 秒；Request-Sign = md5(path + token + timestamp + SECRET)；Authorization = token。
//
// 三条硬约束（写在这里免得后人忘了）：
// 1. **只读**。除了登录，我们只读账户/持仓；绝不调用它的写入接口，也不做「代登录抓取」（那要账号密码）。
// 2. **token 只存在服务端**，随用户 settings 落库但在 `action=settings` 的响应里被剥掉，前端永远拿不到。
// 3. 这是**第三方逆向的私有接口**，不是官方开放平台：随时可能改、可能限流，所以每一步失败都要能优雅降级到「手工录入」，
//    并且文案里要说清「同步失败不影响手工记一笔」。

import crypto from "node:crypto";

const YJB_BASE = "http://browser-plug-api.yangjibao.com";
const YJB_SECRET = "YxmKSrQR4uoJ5lOoWIhcbd7SlUEh9OOc";
const YJB_TIMEOUT_MS = 12000;

/** 老接口签名：md5(路径 + token + 秒级时间戳 + SECRET)，查询串不参与签名 */
export function yjbSign(path, token, ts, secret = YJB_SECRET) {
  const clean = String(path).split("?")[0];
  return md5Hex(clean + (token ?? "") + String(ts) + secret);
}

function md5Hex(s) {
  return crypto.createHash("md5").update(s, "utf8").digest("hex");
}

/**
 * 调一次老接口。返回 {ok, code, message, data}；
 * 网络/超时/非 JSON 都收敛成 {ok:false, code:0}，绝不抛（调用方按 ok 分支）。
 */
export async function yjbCall(path, { token = "", method = "GET", body = null } = {}) {
  const ts = Math.floor(Date.now() / 1000);
  const headers = {
    "Request-Time": String(ts),
    "Request-Sign": yjbSign(path, token, ts),
    Authorization: token ?? "",
    "Content-Type": "application/json",
  };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), YJB_TIMEOUT_MS);
  try {
    const res = await fetch(YJB_BASE + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: ac.signal,
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, code: 0, message: "养基宝返回的不是 JSON（可能被网关拦了）", data: null };
    }
    const code = Number(parsed?.code ?? 0);
    return { ok: code === 200, code, message: String(parsed?.message ?? ""), data: parsed?.data ?? null };
  } catch (err) {
    const aborted = err?.name === "AbortError";
    return { ok: false, code: 0, message: aborted ? "养基宝接口超时" : `连不上养基宝：${err?.message ?? err}`, data: null };
  } finally {
    clearTimeout(timer);
  }
}

/** 拿登录二维码：{ok, id, url}。url 是养基宝 App 扫码用的地址，前端渲染成二维码给用户扫。 */
export async function yjbQrCreate() {
  const r = await yjbCall("/qr_code");
  if (!r.ok || !r.data?.id || !r.data?.url) {
    return { ok: false, error: "yjb_qr_failed", message: r.message || "没拿到二维码，稍后再试" };
  }
  return { ok: true, id: String(r.data.id), url: String(r.data.url) };
}

/**
 * 轮询扫码状态：{ok, state: "pending"|"done"|"expired", token?}
 * 老接口给的是字符串 "1" / 数字 2，这里统一成状态词。
 */
export async function yjbQrState(id) {
  if (!id) return { ok: false, state: "expired", message: "缺少二维码 id" };
  const r = await yjbCall(`/qr_code_state/${encodeURIComponent(String(id))}`);
  if (!r.ok) return { ok: false, state: "pending", message: r.message || "查询扫码状态失败" };
  const raw = r.data?.state;
  const token = r.data?.token ?? r.data?.access_token ?? null;
  if (raw === 2 || raw === "2" || raw === "3" || raw === "success") {
    if (!token) return { ok: false, state: "pending", message: "扫码成功但没拿到 token，重新生成二维码" };
    return { ok: true, state: "done", token: String(token) };
  }
  if (raw === "expired" || raw === "-1" || raw === -1) return { ok: true, state: "expired" };
  return { ok: true, state: "pending", raw: String(raw ?? "") };
}

/** 账户列表：{ok, accounts:[{id, name, ...}]} */
export async function yjbAccounts(token) {
  const r = await yjbCall("/user_account", { token });
  if (!r.ok) return { ok: false, error: r.code === 401 ? "yjb_unauthorized" : "yjb_accounts_failed", message: r.message };
  const list = Array.isArray(r.data) ? r.data : Array.isArray(r.data?.list) ? r.data.list : [];
  const accounts = list
    .map((x) => ({
      id: String(x?.id ?? x?.account_id ?? ""),
      name: String(x?.name ?? x?.account_name ?? x?.title ?? "我的基金"),
    }))
    .filter((x) => x.id);
  return { ok: true, accounts, raw: accounts.length ? null : list.slice(0, 3) };
}

/** 单个账户的基金持仓：{ok, rows:[...原样...]} */
export async function yjbHoldings(token, accountId) {
  const r = await yjbCall(`/fund_hold?account_id=${encodeURIComponent(String(accountId))}`, { token });
  if (!r.ok) return { ok: false, error: r.code === 401 ? "yjb_unauthorized" : "yjb_holdings_failed", message: r.message };
  const rows = Array.isArray(r.data) ? r.data : Array.isArray(r.data?.list) ? r.data.list : [];
  return { ok: true, rows };
}

/**
 * 把一条养基宝持仓映射成本项目的持仓候选（只取能确定的字段，取不到就 null，绝不猜）。
 * 养基宝字段名在不同版本里变过，所以按候选 key 依次找。
 */
export function mapYjbHolding(h) {
  if (!h || typeof h !== "object") return null;
  const pick = (...keys) => {
    for (const k of keys) {
      const v = h[k];
      if (v !== undefined && v !== null && v !== "") return v;
    }
    return null;
  };
  const codeRaw = pick("fund_code", "fundCode", "code", "fc");
  const code6 = String(codeRaw ?? "").replace(/[^0-9]/g, "").slice(0, 6);
  if (!/^\d{6}$/.test(code6)) return null;
  const name = String(pick("fund_name", "fundName", "name", "short_name") ?? "").trim().slice(0, 40);
  const share = Number(pick("hold_share", "holdShare", "share", "shares"));
  const cost = Number(pick("hold_cost", "holdCost", "cost", "avg_cost", "cost_price"));
  if (!Number.isFinite(share) || share <= 0) return null;
  if (!Number.isFinite(cost) || cost <= 0) return null;
  const openedRaw = pick("first_buy_date", "build_date", "hold_date", "create_date", "buy_date");
  const opened = /^\d{4}-\d{2}-\d{2}$/.test(String(openedRaw ?? ""))
    ? String(openedRaw)
    : /^\d{8}$/.test(String(openedRaw ?? ""))
      ? `${String(openedRaw).slice(0, 4)}-${String(openedRaw).slice(4, 6)}-${String(openedRaw).slice(6, 8)}`
      : null;
  const amountRaw = pick("hold_amount", "amount", "market_value", "hold_money");
  const amountNum = Number(amountRaw);
  return {
    code: `f${code6}`,
    code6,
    name: name || `场外基金 ${code6}`,
    share: Number(share.toFixed(4)),
    cost: Number(cost.toFixed(6)),
    openedDate: opened,
    amount: amountRaw != null && Number.isFinite(amountNum) ? Number(amountNum.toFixed(2)) : null,
  };
}

/** 批量映射 + 去重（同一基金代码只留第一条，份额相加） */
export function mapYjbHoldings(rows) {
  const byCode = new Map();
  for (const row of rows ?? []) {
    const m = mapYjbHolding(row);
    if (!m) continue;
    const prev = byCode.get(m.code);
    if (prev) {
      const share = Number((prev.share + m.share).toFixed(4));
      const cost = Number(((prev.cost * prev.share + m.cost * m.share) / (prev.share + m.share)).toFixed(6));
      byCode.set(m.code, { ...prev, share, cost, openedDate: prev.openedDate ?? m.openedDate });
    } else {
      byCode.set(m.code, m);
    }
  }
  return [...byCode.values()];
}

/**
 * 和本项目已有持仓对比，给出「新增 / 更新 / 跳过」三堆，供用户在导入前核对。
 * 现有持仓里同代码的：份额或成本差 0.5% 以上算更新；一模一样算跳过（避免重复提交）。
 */
export function diffYjbHolding(candidate, existing /* {quantity, cost_price} | null */) {
  if (!existing) return "add";
  const q = Number(existing.quantity);
  const c = Number(existing.cost_price);
  if (!Number.isFinite(q) || !Number.isFinite(c)) return "update";
  const shareDiff = Math.abs(candidate.share - q) / Math.max(q, 1e-9);
  const costDiff = Math.abs(candidate.cost - c) / Math.max(c, 1e-9);
  return shareDiff > 0.005 || costDiff > 0.005 ? "update" : "skip";
}
