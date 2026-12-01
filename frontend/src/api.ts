export class ApiError extends Error {
  constructor(message: string, readonly code: string, readonly status: number = 0) {
    super(message);
    this.name = "ApiError";
  }
}

const MESSAGES: Readonly<Record<string, string>> = {
  network_error: "网络请求未完成，请检查网络后重试",
  invalid_response: "服务返回异常，请稍后重试",
  invalid_user_id: "用户信息无效，请返回首页重新选择",
  invalid_code: "代码格式不正确（如 sh600519 / 000001 / gold）",
  invalid_amount: "数量或价格需为正数",
  invalid_date: "日期格式不正确",
  invalid_asset_type: "资产类型不正确",
  name_unresolved: "未能识别该代码的名称，请检查代码",
  duplicate_code: "该代码已在持仓中",
  invalid_trade: "交易信息不完整",
  invalid_fee: "佣金需为 0 以上的数字（元）",
  invalid_id: "请求的编号无效，请刷新后重试",
  method_not_allowed: "该操作需要用提交方式发起，请重试",
  not_gold_position: "只有积存金持仓可以设置银行金价渠道",
  invalid_gold_bank: "该银行金价渠道不可用，请换一个或改回上金所基准价",
  fundinfo_unavailable: "基金档案服务暂时不可用，请稍后重试",
  holdings_unavailable: "持仓明细服务暂时不可用，请稍后重试",
  etfflow_unavailable: "宽基资金流数据暂时取不到（交易所接口偶发超时），请稍后重试",
  watch_unavailable: "实时看盘的 K 线暂时取不到（行情接口偶发超时），请稍后重试",
  invalid_scale: "K 线周期不正确",
  opportunities_unavailable: "找机会的行情没取全（行情接口偶发超时），请稍后重试",
  invalid_scope: "扫描范围不正确",
  invalid_channel: "场内 / 场外渠道不正确",
  market_unavailable: "市场状态/板块趋势暂时取不到（K 线接口偶发超时），请稍后重试",
  sell_exceeds_position: "卖出数量超过当前持仓",
  asset_type_locked: "仅支持股票↔ETF 互相改判（场外基金/黄金数据源不同，不能直接互转，请删除后重建）",
  invalid_name: "姓名需为 1-20 个字符",
  not_found: "请求的接口不存在",
  empty_patch: "没有需要保存的修改",
  fund_only: "定投计划仅支持场外基金持仓",
  duplicate_plan: "该基金已有定投计划，请直接修改现有计划",
  invalid_freq: "定投频率不正确（每日 / 每周 / 每月）",
  invalid_wday: "请选择每周的星期几",
  invalid_mday: "每月扣款日限 1-28 号",
  invalid_start_date: "开始日期不正确",
  invalid_status: "计划状态不正确",
  db_dca_plans: "定投数据服务暂时不可用，请稍后重试",
  db_dca_plans_insert: "定投计划保存失败，请稍后重试",
  db_dca_plans_update: "定投计划保存失败，请稍后重试",
  db_dca_plans_delete: "定投计划删除失败，请稍后重试",
  db_trades_delete: "流水删除失败，请稍后重试",
  db_users: "数据服务暂时不可用，请稍后重试",
  db_positions: "数据服务暂时不可用，请稍后重试",
  db_trades: "数据服务暂时不可用，请稍后重试",
  db_advices: "数据服务暂时不可用，请稍后重试",
  db_snapshots: "数据服务暂时不可用，请稍后重试",
  db_settings: "数据服务暂时不可用，请稍后重试",
  db_run_state: "数据服务暂时不可用，请稍后重试",
  db_positions_update: "保存失败，数据服务暂时不可用",
  db_positions_delete: "删除失败，数据服务暂时不可用",
  db_settings_update: "保存失败，数据服务暂时不可用",
  yjb_not_linked: "还没连接养基宝，先扫码连接一下",
  yjb_unauthorized: "养基宝登录态过期了，重新扫一次码",
  yjb_no_account: "养基宝里没找到可读的账户",
  yjb_holdings_failed: "养基宝持仓读取失败（对方接口偶发不稳定），稍后重试",
  internal_error: "服务开小差了，请稍后重试",
};

export async function requestJson<T = Record<string, unknown>>(
  url: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("Accept", "application/json");
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers, credentials: "same-origin" });
  } catch (error) {
    if ((init.signal as AbortSignal | undefined)?.aborted) throw error;
    throw new ApiError("网络请求未完成。若为提交操作，请先刷新确认结果，勿直接重试。", "network_error");
  }
  if (response.status === 401 || response.status === 403) {
    throw new ApiError("站点访问受限，请确认你有访问权限。", "access_denied", response.status);
  }
  if (response.redirected || !response.headers.get("content-type")?.includes("application/json")) {
    throw new ApiError("服务返回了异常响应。", "invalid_response", response.status);
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new ApiError("服务返回了无效数据。", "invalid_response", response.status);
  }
  const body = data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  const code = typeof body?.error === "string" ? body.error
    : (!response.ok || body?.ok === false) ? "request_failed" : null;
  if (!response.ok || body?.ok === false || code) {
    const resolved = code ?? "request_failed";
    throw new ApiError(MESSAGES[resolved] ?? MESSAGES[String(body?.error)] ?? "操作失败，请稍后重试", resolved, response.status);
  }
  return data as T;
}

export function apiGet(action: string, params: Record<string, string> = {}) {
  const qs = new URLSearchParams({ action, ...params });
  return requestJson(`/functions/v1/app?${qs.toString()}`);
}

export function apiPost(action: string, body: unknown) {
  return requestJson(`/functions/v1/app?action=${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
