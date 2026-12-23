export interface UserInfo { id: string; name: string }

export interface DcaPlan {
  id: string;
  position_id: string;
  amount: string;
  freq: "daily" | "weekly" | "monthly";
  wday: string | null;
  mday: string | null;
  status: "active" | "paused";
  start_date: string;
  last_billed_date: string | null;
  freq_label: string;
}

export interface FundEstimate {
  pct: number;
  est_nav: number;
  basis: "index" | "holdings";
  coverage?: number;
  label: string;
}

export interface PositionView {
  id: string;
  code: string;
  name: string;
  asset_type: "stock" | "etf" | "fund" | "gold";
  quantity: string;
  cost_price: string;
  opened_date: string;
  overrides: Record<string, Record<string, unknown>> | null;
  price: number | null;
  prev_close: number | null;
  day_pct: number | null;
  market_value: number;
  pnl_pct: number | null;
  pnl_amount: number | null;
  days_held: number | null;
  fee_warning: boolean;
  source: string;
  dca?: DcaPlan | null;
  est?: FundEstimate | null;
}

export interface Advice {
  id?: string;
  code: string;
  name: string;
  asset_type: string;
  action: string;
  rule_id: string;
  severity: string;
  reason: string;
  detail?: Record<string, unknown> | null;
  advice_date: string;
}

/** 总览「今日提醒」的一条量价提醒（M36） */
export type TodayAlert = {
  code: string;
  name: string;
  held: boolean;
  key: string;
  level: "alert" | "warn" | "good" | "info";
  title: string;
  detail: string;
  price: number | null;
  pct: number | null;
  volumeRatio: number | null;
};

/** 总览「今日提醒」整块数据（M36）：按量比 + 现价 vs 前 20 个交易日高低点每日生成 */
export type TodayAlerts = {
  ok: boolean;
  date: string;
  as_of: string;
  session: "open" | "lunch" | "closed" | "pre" | "holiday";
  session_label: string;
  alerts: TodayAlert[];
  total: number;
  omitted: number;
  covered: { codes: number; held: number; watchOnly: number };
  quiet: number;
  stale: number;
  skipped?: { funds?: number; gold?: number; watch_funds?: number };
  scope_note?: string;
  note: string;
};

export interface DashboardData {
  positions: PositionView[];
  total_value: number;
  day_pnl: number;
  advices: Advice[];
  advice_date: string | null;
  snapshot_dates: Record<string, { date: string; price: number }>;
  estimates?: Record<string, FundEstimate>;
  dca_plans?: DcaPlan[];
  market?: { regime: MarketRegime; as_of: string | null; at: string } | null;
  fee_defaults?: Partial<FeeCfg>;
  fee_cfg_by_pos?: Record<string, FeeCfg>;
  today_alerts?: TodayAlerts | null;
}

export interface TradeRow {
  id: string;
  position_id: string;
  position_name: string;
  side: "buy" | "sell";
  price: string;
  quantity: string;
  trade_date: string;
  source?: string;
  fee?: string | null;
  net_amount?: string | null;
  // M9：仅 source="navwait" 的行返回——确认净值日 / 预计自动入账（收益可见）日
  nav_date?: string | null;
  publish_date?: string | null;
  // M10：待确认行是否来自定投自动补记（design 6.13）
  dca?: boolean;
}

// M6 今日收益（design 11.3）
export type TodayStatus = "realtime" | "closed" | "confirmed" | "estimate" | "pending" | "none";
export interface TodayAdvice {
  action: string; rule_id: string; severity: string; reason: string; advice_date: string;
}
export interface TodayRow {
  code: string;
  name: string;
  status: TodayStatus;
  price?: number | null;
  prev_close?: number | null;
  day_pct: number | null;
  day_amount: number | null;
  market_value: number | null;
  ref_date: string | null;
  basis: "index" | "holdings" | "overseas" | null;
  bank?: string | null;
  is_qdii?: boolean;
  cost_price?: number | null;
  quantity?: number | null;
  pnl_pct?: number | null;
  pnl_amount?: number | null;
  days_held?: number | null;
  advice?: TodayAdvice | null;
  visible_date?: string | null; // M9：pending 行的预计收益可见日（下一个待公布净值日的次日）
}
export interface TodayGroup {
  type: "fund" | "etf" | "gold" | "stock";
  label: string;
  subtotal: {
    amount: number; pct: number | null;
    live_amt: number; confirmed_amt: number; estimate_amt: number;
  };
  pending_count: number;
  none_count: number;
  rows: TodayRow[];
}
export interface TodayData {
  anchor_date: string;
  anchor_is_today: boolean;
  in_session: boolean;
  total: { amount: number; pct: number | null };
  groups: TodayGroup[];
}

export interface FeeTier { maxDays: number | null; pct: number }
export interface FeeCfg { subscribePct: number; tiers: FeeTier[] }

// M7 基金持仓大头（design 12.3，只读展示）
export interface HoldingRowView {
  code: string; name: string | null; market: string; weight_pct: number; change: string | null;
}
export interface HoldingsResp { ok: boolean; rows: HoldingRowView[]; disclosure_date: string | null }

export interface FundProfile {
  name: string | null; ftype: string | null; company: string | null;
  estab_date: string | null; scale_yuan: number | null; risk_level: number | null;
  nav: number | null; nav_date: string | null; day_pct: number | null; cum_nav: number | null;
  buy_status: string | null; redeem_status: string | null; min_buy: number | null;
  rate_pct: number | null; source_rate_pct: number | null;
  index_name: string | null; bench: string | null; qdii: boolean;
  sharpe_1y: number | null; max_retra_1y: number | null; stddev_1y: number | null;
}
export interface FundPeriod {
  key: string; label: string; mine: number | null; avg: number | null;
  hs300: number | null; rank: number | null; total: number | null;
}
export interface FundInfoResp {
  ok: boolean; profile: FundProfile | null; periods: FundPeriod[];
  rows: HoldingRowView[]; disclosure_date: string | null;
}

export interface LookupHit { code: string; pureCode: string; name: string; kind: string }

// 全市场宽基 ETF 资金流（M11，design 6.14）：金额单位一律亿元
export interface EtfFlowItem {
  code: string;
  name: string;
  flow: number | null;
  flow5: number;
  scale: number | null;
  day_pct: number | null;
  nav: number | null;
  delta_wan: number | null;
  shares_wan: number | null;
}
export interface EtfFlowFamily {
  key: string;
  label: string;
  flow: number | null;
  flow5: number;
  scale: number;
  day_pct: number | null;
  inflow_rt: number | null;
  items: EtfFlowItem[];
}
export interface EtfFlowTotal {
  flow: number;
  flow5: number;
  scale: number;
  inflow_rt: number | null;
  streak: number;
  streak_dir: "in" | "out" | "flat";
  inflow_count: number;
  outflow_count: number;
  count: number;
}
export interface EtfFlowData {
  ok: boolean;
  as_of: string;
  prev: string | null;
  days: number;
  total: EtfFlowTotal;
  families: EtfFlowFamily[];
  history: { date: string; flow: number }[];
  meta: { source: string; unit: string; covered: string; uncovered: string; cache_ttl_min: number };
  updated_at: string;
}

export interface SettingsData {
  targetAllocation?: Record<string, number>;
  targetGoldPct?: number;
  global?: Record<string, Record<string, number>>;
  fee?: Partial<FeeCfg>;
  watchlist?: WatchlistEntry[];
  /** 养基宝是否已扫码连接（token 不会出现在任何响应里） */
  yjbLinked?: boolean;
  yjbAccounts?: YjbAccount[];
}

// ---- 养基宝同步（第三方基金记账 App）：扫码登录 → 预览（不写库）→ 用户勾选后导入 ----
export type YjbAccount = { id: string; name: string };

export type YjbStatus = {
  ok: true;
  linked: boolean;
  /** 上次连接时间，如 "2026-12-01 17:20" */
  at: string | null;
  accounts: YjbAccount[];
};

/** 生成登录二维码：url 是 weixin.qq.com 的登录串，前端用 qrcode 渲染成图片给养基宝 App 扫 */
export type YjbQrStart = { ok: true; id: string; url: string; hint: string };

/** 轮询扫码状态：done 时后端已把 token 存好，并顺带给回账户列表 */
export type YjbQrState = {
  ok: true;
  state: "pending" | "done" | "expired";
  message?: string | null;
  accounts?: YjbAccount[];
};

export type YjbPreviewRow = {
  /** "f501060"（已带 f 前缀，和本项目的持仓 code 一致） */
  code: string;
  code6: string;
  name: string;
  share: number;
  cost: number;
  amount: number | null;
  openedDate: string | null;
  /** add = 本地没有；update = 本地已有（会覆盖份额/成本）；skip = 无法导入 */
  status: "add" | "update" | "skip";
  existing: { quantity: string | number; cost_price: string | number } | null;
};

export type YjbPreview = {
  ok: true;
  account: YjbAccount;
  accounts: YjbAccount[];
  rows: YjbPreviewRow[];
  counts: { add: number; update: number; skip: number };
  /** 养基宝里识别不出的条数（字段对不上时 > 0） */
  unmapped: number;
  rawSample?: unknown[] | null;
};

export type YjbApplyItem = {
  code: string;
  code6: string;
  name: string;
  share: number;
  cost: number;
  openedDate: string | null;
  status: "add" | "update" | "skip";
};

export type YjbApplyResult = {
  ok: true;
  added: { code: string; name: string; quantity: string; cost_price: string }[];
  updated: { code: string; name: string; quantity: string; cost_price: string }[];
  skipped: { code: string; reason: string }[];
  total: number;
};

// editable threshold fields per asset type
export interface FieldDef { rule: string; key: string; label: string; unit?: string; integer?: boolean }
export const THRESHOLD_FIELDS: Record<string, FieldDef[]> = {
  stock: [
    { rule: "S1", key: "stopLossPct", label: "止损线", unit: "%" },
    { rule: "S2", key: "takeProfitPct", label: "止盈线", unit: "%" },
    { rule: "S4", key: "drawdownPct", label: "高点回撤卖出线", unit: "%" },
  ],
  etf: [
    { rule: "E2", key: "takeProfitPct", label: "止盈线", unit: "%" },
    { rule: "E3", key: "drawdownPct", label: "回撤卖出线", unit: "%" },
    { rule: "E1", key: "bands", label: "网格档数", integer: true },
  ],
  fund: [
    { rule: "F2", key: "takeProfitPct", label: "止盈线", unit: "%" },
    { rule: "F3", key: "drawdownPct", label: "回撤兑现线", unit: "%" },
    { rule: "F1", key: "trancheAmount", label: "补仓单笔金额", unit: "元" },
    { rule: "F5", key: "underperfPP", label: "跑输基准阈值", unit: "pp" },
  ],
  gold: [
    { rule: "GD1", key: "targetPct", label: "黄金目标占比", unit: "%" },
    { rule: "GD2", key: "aboveMaPct", label: "超买阈值", unit: "%" },
    { rule: "GD3", key: "belowMaPct", label: "配置区间阈值", unit: "%" },
    { rule: "GD4", key: "dayMovePct", label: "单日急变阈值", unit: "%" },
  ],
};
export const DEFAULT_THRESHOLDS: Record<string, Record<string, number>> = {
  S1: { stopLossPct: -10 }, S2: { takeProfitPct: 20 }, S4: { drawdownPct: 8 },
  E2: { takeProfitPct: 20 }, E3: { drawdownPct: 10 }, E1: { bands: 5 },
  F2: { takeProfitPct: 15 }, F3: { drawdownPct: 8 }, F1: { trancheAmount: 1000 }, F5: { underperfPP: 5 },
  GD1: { targetPct: 12 }, GD2: { aboveMaPct: 5 }, GD3: { belowMaPct: -5 }, GD4: { dayMovePct: 3 },
};

// ---------- M12 交易系统·买卖点 ----------
export interface StrategyMeta { key: string; label: string; desc: string }

export interface StrategyState {
  key: string;
  label: string;
  side: "buy" | "sell" | null;
  level: "triggered" | "near" | "idle";
  reasons: string[];
  metrics: Record<string, number | boolean | null>;
}

export interface SignalTrigger {
  id: string;
  code: string;
  name: string;
  strategy: string;
  side: "buy" | "sell";
  price: number | null;
  at: string;
  trade_date: string;
  acked: boolean;
  reasons: string[];
}

export interface SignalItem {
  code: string;
  name: string;
  asset_type: "stock" | "etf" | "watch";
  held: boolean;
  position_id: string | null;
  price: number | null;
  prevClose: number | null;
  pct: number | null;
  quoteTime: string | null;
  volumeRatio: number | null;
  turnover: number | null;
  vwap: number | null;
  limitUp: number | null;
  limitDown: number | null;
  intraday: boolean;
  lastDate: string | null;
  ok: boolean;
  stance: { side: "buy" | "sell" | null; level: "triggered" | "near" | "idle"; strategies: string[] };
  strategies: StrategyState[];
  metrics: Record<string, number | boolean | null>;
  error: string | null;
}

export interface SignalsData {
  ok?: boolean;
  as_of: string;
  market: { state: string; label: string; isOpen: boolean; date: string };
  regime?: MarketRegime | null;
  count: number;
  items: SignalItem[];
  banner: { fresh_count: number; unacked_count: number; list: SignalTrigger[] };
  strategies: StrategyMeta[];
}

export interface BacktestStat {
  key: string;
  label: string;
  error?: string;
  bars?: number;
  from?: string;
  to?: string;
  trades: number;
  wins?: number;
  losses?: number;
  winRate: number | null;
  avgRetPct: number | null;
  avgWinPct?: number | null;
  avgLossPct?: number | null;
  bestPct?: number | null;
  worstPct?: number | null;
  avgHoldDays: number | null;
  maxDrawdownPct: number | null;
  benchmarkPct?: number | null;
  open?: { entryDate: string; entry: number; lastDate: string; lastClose: number; retPct: number; holdDays: number } | null;
  lastTrades?: { entryDate: string; exitDate: string; retPct: number; holdDays: number; reason: string }[];
  config?: { warmup: number; holdMax: number; feePct: number };
}

export interface BacktestData {
  ok?: boolean;
  code: string;
  at: string;
  bars: number;
  from: string | null;
  to: string | null;
  benchmarkPct: number | null;
  strategies: BacktestStat[];
  cached?: boolean;
}

export interface WatchlistEntry { code: string; name: string }

// ---- M13 市场状态 / 板块趋势 ----
export type TrendState = "up" | "recover" | "range" | "down";

export interface TurnPoint {
  type: "up" | "down";
  kind: string;
  daysAgo: number;
  date: string;
  why: string;
  recent?: boolean;
}

export interface TrendMetric {
  ok: boolean;
  error?: string;
  trend?: TrendState;
  close?: number | null;
  date?: string;
  ma5?: number | null;
  ma20?: number | null;
  ma60?: number | null;
  ma120?: number | null;
  slope60?: number | null;
  rsi14?: number | null;
  ret5?: number | null;
  ret20?: number | null;
  ret60?: number | null;
  dd250?: number | null;
  score?: number | null;
}

export interface IndexTrend extends TrendMetric {
  key: string;
  name: string;
  code: string;
  weight?: number;
}

export interface SectorTrend extends TrendMetric {
  key: string;
  name: string;
  group: string;
  code: string;
  turn?: TurnPoint | null;
  rel20?: number | null;
  // M14：该 ETF 板块对应的个股宽度小标（internet/dividend/gold 无 A 股行业口径，恒为 null）
  bw?: SectorBreadth | null;
}

export interface MarketRegime {
  state: string;
  label: string;
  score: number;
  gateBelow: number;
  cooldownDays: number;
  gated: boolean;
  indexScore: number;
  breadth: number | null;
  counts: { up: number; recover: number; range: number; down: number; total: number };
  as_of: string | null;
  advice: string;
}

export interface MarketData {
  ok?: boolean;
  at?: string;
  as_of?: string | null;
  regime: MarketRegime;
  indices: IndexTrend[];
  sectors: SectorTrend[];
  benchmark?: { code: string; name: string; ret20: number | null };
  universe?: { indices: number; sectors: number; gate_below: number; cooldown_days: number };
  cached?: boolean;
  // M14 行业宽度（申万一级 31 行业）；取数失败时后端返回 { ok: false, error } 或整段缺失
  breadth?: BreadthData | null;
}

// ---- M14 市场宽度（申万一级行业宽度）----
// 宽度分与 M13 的趋势分是两套口径，不要混：趋势分看价格在均线结构里的位置（中期方向），
// 宽度分看当日有多少成分股在涨（短期参与面）。「趋势向上 + 宽度极窄」= 少数权重股拉动的虚高。
// 档位：宽 ≥70 / 偏宽 55-70 / 中性 45-55 / 偏窄 30-45 / 极窄 <30；unknown = 该行业当日无有效成分股行情。
export type BreadthZone = "wide" | "lean_wide" | "neutral" | "lean_narrow" | "narrow" | "unknown";

// 单行业宽度。ok=false（该行业成分股抓取失败）时后端只返回 code/name/node/ok/error/score/zone/label，
// 其余统计字段整段缺失，所以可选、可空。
export interface IndustryBreadth {
  code: string;
  name: string;
  node?: string;
  ok: boolean;
  error?: string | null;
  count?: number | null;
  adv?: number | null;
  dec?: number | null;
  flat?: number | null;
  advRatio?: number | null;
  medChg?: number | null;
  avgChg?: number | null;
  strong?: number | null;
  weak?: number | null;
  strongPct?: number | null;
  weakPct?: number | null;
  limitUp?: number | null;
  limitDown?: number | null;
  amount?: number | null;
  // 无行情剔除家数：停牌 + 北交所个股在新浪节点无报价，不计入上面任何分母
  noquote?: number | null;
  score: number | null;
  zone: BreadthZone;
  label: string;
  avg5?: number | null;
  chg5?: number | null;
  hist_days?: number;
  /** 情绪度（当日截面，不用历史） */
  sentiment?: SentimentBreadth | null;
  /** 拥挤度（成交额占全市场比重的位置） */
  crowding?: CrowdingBreadth | null;
  /** 该行业成交额占全市场比重（%），拥挤度的原料 */
  sharePct?: number | null;
}

// 情绪度（M16）：当日极值与龙头带动，0-100。亢奋 ≥70 / 偏暖 58-70 / 中性 45-58 / 偏冷 30-45 / 冰冷 <30
export type SentimentZone = "hot" | "warm" | "neutral" | "cool" | "cold" | "unknown";
export interface SentimentBreadth {
  score: number;
  zone: SentimentZone;
  label: string;
  limitUp?: number;
  limitDown?: number;
  strongPct?: number | null;
  weakPct?: number | null;
  /** 均值涨幅 − 中位涨幅：>0 龙头领涨，<0 被少数股票拖累 */
  leadPct?: number | null;
}

// 拥挤度（M16）：行业成交额占全市场比重的位置，0-100。极度拥挤 ≥80 / 拥挤 65-80 / 正常 45-65 / 冷清 30-45 / 极度冷清 <30
// basis="hist" 表示相对该行业自身近 N 日占比的 z 分位；basis="rank" 表示历史不足，退化成行业间横向分位。
export type CrowdingZone = "extreme" | "crowded" | "normal" | "light" | "empty" | "unknown";
export interface CrowdingBreadth {
  score: number | null;
  zone: CrowdingZone;
  label: string;
  basis: "hist" | "rank" | "none";
  sharePct: number | null;
  z?: number | null;
  mean?: number | null;
  days?: number;
}

// 全市场宽度（全部有效成分股直接统计，中位数精确）
// 口径：宽度是当日截面（当日涨跌家数结构），不是「站上 MA20 的个股占比」；
// count = 沪深 A 股有效成分股家数（不含无行情的北交所个股）；
// avg5/chg5 需要每日快照累积，首次上线当天恒为 null（前端显示「样本累积中」）。
export interface MarketBreadthSummary {
  count: number;
  adv: number;
  dec: number;
  flat: number;
  advRatio: number | null;
  medChg: number | null;
  avgChg: number | null;
  strong: number;
  weak: number;
  strongPct: number | null;
  weakPct: number | null;
  limitUp: number;
  limitDown: number;
  amount: number | null;
  noquote: number;
  score: number | null;
  zone: BreadthZone;
  label: string;
  distribution: Record<Exclude<BreadthZone, "unknown">, number>;
  industries_ok: number;
  industries_total: number;
  avg5?: number | null;
  chg5?: number | null;
  hist_days?: number;
  sentiment?: SentimentBreadth | null;
}

// ETF 板块挂的个股宽度小标（多行业合并：家数相加，中位/强弱按家数加权）
// 注意：板块与申万一级行业是多对多映射（半导体⊂科技、白酒⊂消费、医药=医疗），天然重叠，
// 所以板块宽度不能跨板块求和/平均来代表全市场，全市场口径只看 MarketBreadthSummary。
export interface SectorBreadth {
  score: number | null;
  label: string;
  zone: BreadthZone;
  advRatio: number | null;
  medChg: number | null;
  count: number;
  adv: number;
  dec: number;
  sentiment?: SentimentBreadth | null;
}

export interface BreadthData {
  ok: boolean;
  error?: string | null;
  at?: string;
  as_of?: string;
  source?: string;
  partial?: boolean;
  cached?: boolean;
  industries?: IndustryBreadth[];
  market?: MarketBreadthSummary | null;
  sector_bw?: Record<string, SectorBreadth | null>;
  universe?: {
    industries: number;
    industries_ok: number;
    stocks: number;
    taxonomy: string;
    strong_above: number;
    weak_below: number;
    cache_ttl_min: number;
    sentiment_weights?: { limit: number; strong: number; lead: number };
    crowding_min_hist?: number;
    crowding_basis?: "hist" | "rank" | "none";
    crowding_hist_days?: number;
  };
  hist?: { d: string; m: number | null; ind: Record<string, number>; shr?: Record<string, number> }[];
}

// ---------- M15 实时看盘 ----------
export type WatchBar = {
  t: string;
  open: number;
  close: number;
  high: number;
  low: number;
  volume: number | null;
  amount?: number | null;
};

export type WatchLevel = {
  price: number;
  distPct?: number | null;
  hits?: number;
  /** 这条线的名字，如「前收 / 当日低 / 均价 / 5分结构低」；第一个画在价签上 */
  tags?: string[];
};

/** 分时（1 分钟档）的参考位：昨收基准线 + 当日均价 + 现价上下方的压力支撑 */
export type WatchIntraday = {
  /** 昨收：画成贯穿全图的虚线基准 */
  prevClose: number | null;
  /** 当日成交均价（VWAP） */
  vwap: number | null;
  /** 现价下方，按离现价由近到远，最多 3 个 */
  supports: WatchLevel[];
  /** 现价上方，最多 3 个 */
  resistances: WatchLevel[];
  /** 口径说明：压力/支撑看的是当日高低、昨收、均价和 5 分钟结构高低点 */
  note: string;
  /** 固定 240 个时间槽（09:31…11:30 + 13:01…15:00）：分时按它铺满一整天，后面的槽留空 */
  slots?: string[];
  /** 时间轴要打的 10 个刻度（09:31 10:00 … 15:00；13:00 落在午休那道缝上） */
  ticks?: string[];
  /**
   * 分时折线用的连续收盘价（长度 = slots，还没走到的分钟是 null）。
   * 冷门标的有些分钟没成交、接口不给那根 bar，直接按 bar 画会断成一截一截的；
   * 后端把空槽用前一笔收盘价补齐了，`filled` 就是补了几根。只补价格，不改成交量和 K 线。
   */
  closes?: (number | null)[] | null;
  /** 补了几根（没成交的分钟数），页面脚注用它说明「为什么这条线是连着的」 */
  filled?: number;
  /** 当天真正有成交的分钟 bar 数 */
  realBars?: number;
};

export type WatchVote = {
  key: string;
  label: string;
  score: number;
  weight: number;
  detail: string;
};

export type WatchHorizon = {
  key: string;
  label: string;
  ok: boolean;
  reason?: string;
  dir: "up" | "down" | "flat";
  dirLabel: string;
  score: number;
  probUp: number;
  bars?: number;
  price?: number | null;
  atr?: number | null;
  volRatio?: number | null;
  rsi?: number | null;
  support?: WatchLevel | null;
  resistance?: WatchLevel | null;
  votes: WatchVote[];
};

// 日内 T 点：把支撑/压力 + ATR 换算成「低吸 / 高抛」两个价位区间
export type WatchTPoint = {
  price: number;
  zone: [number, number];
  distPct: number;
  distAbsPct: number;
  hits: number;
  tags: string[];
  // 这一档是怎么来的：level=结构位 / atr=波动幅度 / pin=今天锚定的档位（不随现价漂移）…
  // 页面不读它，只用 basis 文案；放宽成后端实际会给的值，免得类型和回包对不上
  from: "level" | "atr" | "pin" | "levels" | "gap";
  basis: string;
  state: "touched" | "near" | "wait";
};

/**
 * T 点档位的「锚定 / 锁定」信息。
 * 口径：开盘后第一次把低吸档算出来就锁定，**价位不随现价漂移**（以前每 15 秒跟着现价重算，
 * 价格越跌低吸档越低、永远买不到）；只有价格真走穿档位才重算一次，每次重算都留痕。
 */
/**
 * 一「档」T 点：从锁定 / 重算的那一刻起算的一段生效期。
 * 口径：触及只看这一档生效之后（`at` 之后）的走势 —— 11:03 才锁出来的低吸档，
 * 不能用 09:35 的低点说它「已触及」。
 */
export type WatchTPointsPinSeg = {
  /** 这一档起算时间（北京时间，如 "2026-12-10 11:10"） */
  at: string;
  /** 这一档的低吸价 */
  low: number;
  /** 这一档的高抛价 */
  high: number;
  /** 起算之后第一次触及低吸的时间，没到就是 null */
  hitLowAt: string | null;
  hitHighAt: string | null;
  /** 起算之后出现过的最低价 / 最高价 */
  lowSeen: number | null;
  highSeen: number | null;
  /** 用了几根 5 分钟 K 线（0 = 刚锁定还没 K 线，用现价判） */
  bars: number;
  /** 口径说明，如「这一档的价格触及只看它生效之后（锁定/重算时刻起）的走势」 */
  note: string;
};

/** 被重算替换掉的上一档（保留下来回看，最多一档） */
export type WatchTPointsPinPrev = WatchTPointsPinSeg & {
  /** 为什么重算，如「价格跌破低吸档 1517.05（现价 1512.30）…」 */
  reason: string;
  /** 重算发生的时刻，可能为 null */
  revisedAt: string | null;
};

export type WatchTPointsPin = {
  /** new = 今天刚锁定；locked = 沿用锁定档位；revised = 这一次刚重算 */
  status: "new" | "locked" | "revised";
  /** 今天第一次锁定的时间（ISO），可能为 null */
  lockedAt: string | null;
  /** 锁定所属的交易日 "2026-12-04" */
  date: string;
  /** 今天低吸/高抛档被走穿的次数 */
  breaks: number;
  /** 这一次重算的来龙去脉（status = revised 时才给） */
  revision: {
    reason: string;
    from: { low: number; high: number } | null;
    to: { low: number; high: number };
  } | null;
  /** breaks >= 3：单边下跌，做 T 的环境不成立 */
  giveUp: boolean;
  /** 当前这一档（从锁定/重算起算）：触及只看它生效之后的走势 */
  seg?: WatchTPointsPinSeg | null;
  /** 上一档（今天重算过之后才有，最多一档）：价位和「最后有没有被摸到」都留着 */
  prev?: WatchTPointsPinPrev | null;
  /** 最近 3 次重算留痕（日期时间倒序或正序都容错，页面会自己排一次） */
  history: Array<{
    at: string;
    reason: string;
    from?: { low: number; high: number } | null;
    to: { low: number; high: number };
  }>;
};

export type WatchTPoints = {
  ok: boolean;
  reason?: string;
  /** 这一档 T 点是按哪个周期算的（跟着看盘上选中的 K 线走） */
  period?: { scale: number; label: string; intradayLabel: string };
  kind: "index" | "etf" | "stock" | "fund";
  tradeable: boolean;
  costPct: number;
  costBasis?: string | null;
  low: WatchTPoint;
  high: WatchTPoint;
  /** 档位锚定信息：被锁定的那一侧 `from` 会是 "pin"，价位不随现价漂移（老数据/场外没有这个字段） */
  pin?: WatchTPointsPin | null;
  spreadPct: number;
  costRatio: number;
  grade: "good" | "ok" | "thin";
  state: string;
  intraday: { high: number | null; low: number | null; rangePct: number; posPct: number } | null;
  vwap: number | null;
  advice: string;
  note: string;
};

export type WatchQuote = {
  price: number | null;
  prevClose: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  pct: number | null;
  avgPrice: number | null;
  volumeRatio: number | null;
  amount: number | null;
  turnover: number | null;
  quoteTime: string | null;
};

// ---------- 复盘（M21）：把今天的行情读成一段人话，不是预测 ----------
export type WatchReviewTone = "up" | "down" | "flat";

/** 复盘引用的当日行情快照；场外基金没有盘中高低 / 量比，这些字段是 null */
export type WatchReviewStats = {
  close: number | null;
  chgPct: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  prevClose: number | null;
  gapPct: number | null;
  amplitudePct: number | null;
  /** 收盘在当日区间的位置 0-100（0=最低，100=最高） */
  closePos: number | null;
  volRatio: number | null;
  /** 成交额（亿元） */
  amountYi: number | null;
  /** 主力净额（亿元） */
  mainNetYi: number | null;
  ma20GapPct: number | null;
  ma60GapPct: number | null;
  aboveMa20: boolean | null;
  aboveMa60: boolean | null;
  /** 距 60 日高点 % */
  high60GapPct: number | null;
  upDays: number | null;
  downDays: number | null;
};

/** 复盘：verdict/headline/points/flags 都是后端写好的中文解读，前端只做展示 */
export type WatchReview = {
  ok: boolean;
  /** ok=false 时的原因（样本不足等），此时整块不显示 */
  reason?: string | null;
  tone: WatchReviewTone;
  /** 2-4 字，如「偏强」「偏弱」「震荡」「冲高回落」 */
  verdict: string;
  /** 一句话总结，如「低开高走、尾盘拉回，收在当日 78% 位置」 */
  headline: string;
  /** 3-6 条解读（中文完整句子，可能带数字） */
  points: string[];
  /** 2-5 个标签，如 放量 / 缩量 / 收复 MA20 / 跌破支撑 / 资金流入 */
  flags: { label: string; tone: WatchReviewTone }[];
  stats: WatchReviewStats;
  /** 分时段涨跌；分钟数据不足时为 null */
  intraday: {
    amPct: number | null;
    pmPct: number | null;
    tailPct: number | null;
    tailLabel: string | null;
  } | null;
  note: string;
};

// ---------- 历史形态（M37）：按日线，最近 20 个交易日收盘走势 vs 历史相似段 ----------
/** 某个持有期（之后 5 / 10 / 20 个交易日）的统计；没有样本时 n=0，其余为 null */
export type WatchShapeHorizon = {
  n: number;
  up: number;
  down: number;
  flat: number;
  median: number | null;
  best: number | null;
  worst: number | null;
};

/** 一段历史相似形态：path = 20 个形态点 + 之后最多 10 个点，形态末点（下标 len-1）= 100 */
export type WatchShapeMatch = {
  rank: number;
  start: string;
  end: string;
  corr: number;
  similarity: number;
  label: string;
  rangePct: number;
  fwd: { d5: number | null; d10: number | null; d20: number | null };
  maxUp10: number | null;
  maxDown10: number | null;
  afterBars: number;
  path: number[];
};

/** 历史形态：固定按日线算；ok=false 时没有 from/to/path/matches/summary，只有 reason / note */
export type WatchShape = {
  ok: boolean;
  reason?: string;
  len: number;
  note: string;
  bars?: number;
  from?: string;
  to?: string;
  returnPct?: number;
  path?: number[];
  candidates?: number;
  bestCorr?: number | null;
  matches?: WatchShapeMatch[];
  summary?: {
    count: number;
    d5: WatchShapeHorizon;
    d10: WatchShapeHorizon;
    d20: WatchShapeHorizon;
  };
};

// ---------- 今日操作（M38）：按个股两年日线回测几种打法 → 胜率 + 今日触发 + 一句结论 ----------
/** 一种打法：winRate / avgNet 都是「扣掉双边成本」之后的口径（%）；todayTrigger = 今天的行情是否满足它的条件 */
export type WatchPlanPlay = {
  key: "overnight" | "dip_buy" | "sell_spike" | "ma20_add" | "breakout_add";
  name: string;
  rule: string;
  group: "t" | "add";
  n: number;
  winRate: number | null;
  avgNet: number | null;
  best: number | null;
  worst: number | null;
  /** 样本是否 ≥ 20 次（不够就不参与「胜率最高」和「今天可做」的评选） */
  enough: boolean;
  todayTrigger: boolean;
  todayNote: string;
};

/** 今日操作：plays 按胜率从高到低；baseline 是「随便买持 10 日」的参照；verdict 是今天的结论 */
export type WatchPlan = {
  ok: boolean;
  reason?: string;
  kind?: string;
  /** 双边成本（%） */
  costPct?: number;
  from?: string;
  to?: string;
  asOf?: string;
  days?: number;
  ma20?: number | null;
  hi20?: number | null;
  plays?: WatchPlanPlay[];
  baseline?: {
    key: string; name: string; rule: string;
    n: number; winRate: number | null; avgNet: number | null; best: number | null; worst: number | null;
  };
  best?: { key: string; name: string; rule: string; winRate: number; avgNet: number; n: number; positive: boolean } | null;
  verdict?: {
    key: "add" | "t_overnight" | "t_sell" | "none";
    label: string;
    tone: "up" | "muted";
    playKey: string | null;
    why: string;
  };
  note?: string;
};

export type WatchData = {
  ok: boolean;
  code: string;
  name: string | null;
  scale: number;
  /** 品种：指数 / ETF / 个股 / 场外基金（基金只有每日净值，走折线模式） */
  kind?: "index" | "etf" | "stock" | "fund";
  lineMode?: boolean;
  market: { open: boolean; label: string; as_of: string };
  quote: WatchQuote | null;
  candles: WatchBar[];
  ma: Record<string, (number | null)[]>;
  /** 分时的参考位（昨收 / 当日均价 / 现价上下方的压力支撑）；日 K 时为 null */
  intraday?: WatchIntraday | null;
  /** 日内 T 点：低吸 / 高抛价位与等级 */
  tpoints?: WatchTPoints | null;
  forecast: {
    ok: boolean;
    price: number | null;
    horizons: WatchHorizon[];
    levels: { supports: WatchLevel[]; resistances: WatchLevel[]; vwap: number | null };
    overall: { score: number; dir: "up" | "down" | "flat"; dirLabel: string };
    indicators: {
      rsi: number | null;
      macdHist: number | null;
      dif: number | null;
      dea: number | null;
      volRatio: number | null;
      atr: number | null;
      ema: { e5: number | null; e10: number | null; e20: number | null };
      boll: { up: number | null; mid: number | null; low: number | null };
      daily: { ma20: number | null; ma60: number | null } | null;
    } | null;
    vwap: number | null;
    disclaimer: string;
  };
  /** 实时播报（量能 / 资金 / 关键位）；场外基金没有 */
  signals?: WatchSignals | null;
  /** 复盘：按今日行情推算的解读（不是预测）；场外基金也会有，字段少一些 */
  review?: WatchReview | null;
  /** 历史形态：按日线，最近 20 个交易日收盘走势 vs 历史相似段；场外基金没有 */
  shape?: WatchShape | null;
  /** 今日操作：按个股两年日线回测几种打法 → 胜率最高的是哪种 + 今天触发没有；场外基金没有 */
  plan?: WatchPlan | null;
  /** 做 T 闸门：今天能不能低吸 */
  tguard?: TGuard | null;
  sources: { candle: string | null; m1: string | null; m5: string | null; flow?: string | null };
};

/** 实时播报的一条提示（量能/资金/关键位） */
export type WatchSignalAlert = {
  key: string;
  level: "alert" | "warn" | "good" | "info";
  title: string;
  detail: string;
};

/** 实时播报：量能 + 资金 + 关键位 → 一句建议（M17） */
export type WatchSignals = {
  ok: boolean;
  mode: "intraday" | "daily";
  asOf: string;
  price: number | null;
  dayPct: number | null;
  volume: {
    ok: boolean;
    reason?: string;
    ratio?: number;
    ratioBasis?: "volumeRatio" | "bars";
    state?: "heavy_shrink" | "shrink" | "normal" | "expand" | "heavy_expand";
    label?: string;
    recentAvg?: number;
    baseAvg?: number;
    confirmedBars?: number;
    windowBars?: number;
    buyShare?: number | null;
    buyLabel?: string | null;
  };
  flow: {
    available: boolean;
    reason?: string;
    source?: string;
    netMain?: number;
    netMainYi?: number;
    mainPct?: number | null;
    netXBigYi?: number | null;
    state?: "heavy_out" | "out" | "flat" | "in" | "heavy_in";
    label?: string;
  };
  alerts: WatchSignalAlert[];
  stance: {
    score: number;
    dir: "bull" | "bear" | "neutral";
    label: string;
    headline: string;
    advice: string;
  };
  disclaimer: string;
};

/** 做 T 闸门：行情烂 / 量少 / 抛压重 → 暂停低吸（M17b） */
export type TGuardReason = { key: string; level: "pause" | "caution"; text: string };

export type TGuard = {
  ok: boolean;
  level: "ok" | "caution" | "pause";
  /** 低吸（买入）这一侧还允不允许 */
  buyAllowed: boolean;
  /** 高抛（先卖后买）——烂行情里始终允许，只是别指望反弹高度 */
  sellAllowed: boolean;
  marketPct: number | null;
  reasons: TGuardReason[];
  headline: string;
  advice: string;
};

export type WatchSearchResult = {
  code: string;
  name: string;
  kind: string;
  note?: string;
};

// ---- 找机会（M18）：机会是候选清单，不是买入信号 ----
// 字段口径冻结（后端 GET ?action=opportunities 契约），前端只读不改名：
// - score 0-100 是「此刻值不值得看」的启发式打分，不是上涨概率；
// - entry/support/resistance/stop 全是价格，stop 是失效价，跌破就认错；
// - winRate 是同类策略在该标的历史胜率（0-100 的百分数），samples 是样本数；
// - tab 恒为 "watch"：点「看盘」跳到看盘页看这张图。
export type OpportunityScope = "pool" | "mine";
/** 渠道：exchange=场内（ETF/股票，盘中随时买卖）；otc=场外基金（按当日净值成交） */
export type OpportunityChannel = "exchange" | "otc";
// 类型 key 由后端 types[] 给：场内是 5 个量价类型，场外是 3 个基金类型（dca/dip/trendhold）。
// 前端只按 payload.types 渲染 label/tone，不在这里写死中文名。
export type OpportunityTypeKey =
  | "breakout" | "trend" | "rebound" | "flow" | "twindow"
  | "dca" | "dip" | "trendhold";
export type OpportunityKind = "etf" | "stock" | "index" | "fund";
export type OpportunityGrade = "A" | "B" | "C";
export type OpportunityTone = "up" | "down" | "neutral";
export type OpportunityGate = "ok" | "caution" | "pause";

/** 大盘环境：趋势市标签 + 闸门（ok=可以做 / caution=轻仓 / pause=别动手） */
export type OpportunityRegime = {
  ok: boolean;
  label: string;
  score: number | null;
  gate: OpportunityGate;
  gateLabel: string;
};

/** 市场宽度：涨跌家数；取不到时为 null（整块不显示） */
export type OpportunityBreadth = {
  ok: boolean;
  /** 后端在宽度快照缺 adv/dec 时会返回 null，页面按 -- 处理 */
  up: number | null;
  down: number | null;
  score: number | null;
  label: string;
};

/** 拥挤度最高的 2-3 个行业（crowd 0-100，越高越挤） */
export type OpportunityHot = {
  name: string;
  chg: number | null;
  crowd: number | null;
  /** 拥挤度档位（极挤/拥挤/正常），后端给不出时为 null */
  crowdLabel?: string | null;
};

export type OpportunityEnv = {
  regime: OpportunityRegime;
  breadth: OpportunityBreadth | null;
  /** 一句人话：今天该怎么做 */
  note: string;
  hot: OpportunityHot[];
};

/** 五类机会的口径说明（desc=是什么，action=怎么用），counts.byType 里的键就是这里的 key */
export type OpportunityType = {
  key: OpportunityTypeKey;
  label: string;
  tone: OpportunityTone;
  desc: string;
  action: string;
};

/** 展开明细用的指标快照（场内：量价 + 资金），全部可能为 null（样本不足/不适用） */
export type OpportunityMetrics = {
  ma20GapPct: number | null;
  volRatio: number | null;
  rsi: number | null;
  flowPct: number | null;
  rangePct: number | null;
  tCostMult: number | null;
};

/**
 * 场外的指标快照：净值口径下没有量比 / 资金流 / T 成本，
 * 换成均线偏离 + 区间涨跌 + 回撤 + 连涨天数（目标用 drawdownPct 表示「距一年高点」）
 */
export type OpportunityOtcMetrics = {
  devMa60Pct: number | null;
  ma20GapPct: number | null;
  rsi: number | null;
  ret20: number | null;
  ret60: number | null;
  drawdownPct: number | null;
  upDays: number | null;
};

// ---- 热点：全局突发快讯 + 它关联的个股/概念「今天涨了多少」----
// 口径：这里只把消息和涨跌并排放，让用户自己看；后端不判断「是不是利好」。
export type HotStock = { code: string; name: string; price: number | null; pct: number | null };

export type HotItem = {
  id: string;
  /** 快讯标题 */
  title: string;
  /** 摘要，可能为空串 */
  digest: string;
  /** 原文链接（同花顺） */
  url: string;
  /** "2026-12-04 10:23" */
  ts: string;
  /** "同花顺快讯" */
  source: string;
  /** 关联个股（已带今日涨跌），最多 6 条 */
  stocks: HotStock[];
  /** 关联概念/板块名，最多 4 条 */
  fields: { name: string }[];
  /** 关联个股今日平均涨幅（没有关联个股就是 null） */
  avgPct: number | null;
  upCount: number;
  downCount: number;
  /** avgPct >= 3：只是「跟涨明显」的标记，不是「利好」 */
  hot: boolean;
};

export type HotTheme = {
  name: string;
  /** 今天被几条消息提到 */
  count: number;
  /** 关联个股平均涨幅 */
  avgPct: number | null;
  /** 里面涨最猛的那只 */
  topName: string | null;
  topCode: string | null;
  topPct: number | null;
};

export type HotPayload = {
  ok: boolean;
  /** "2026-12-04 10:25:03" */
  as_of: string;
  cached: boolean;
  /** 按时间倒序，最多 40 条 */
  items: HotItem[];
  /** 关联个股平均涨幅最高的 6 条（「今天真涨了的消息」） */
  movers: HotItem[];
  /** 被消息反复提到的概念，按 count 倒序，最多 12 个 */
  themes: HotTheme[];
  /** 口径，必须原样显示 */
  note: string;
};

// ---- 消息面：近 30 天公告标题的关键词命中（利好词 / 风险词）----
// 口径：只数关键词，不是程序读懂了公告，也不是「利好就会涨」。
export type OpportunityNewsTone = "good" | "bad" | "neutral" | "none";

export type OpportunityNewsItem = {
  /** 公告标题（已去掉「公司名:」前缀） */
  title: string;
  /** "2026-11-28" */
  date: string;
  tone: "good" | "bad" | "neutral";
  /** 命中的关键词，如 "回购" / "减持"；没命中为 null */
  hit: string | null;
};

export type OpportunityNews = {
  ok: boolean;
  source: "eastmoney";
  /** 回看天数（30） */
  days: number;
  /** 近 N 天公告条数 */
  total: number;
  goodCount: number;
  badCount: number;
  tone: OpportunityNewsTone;
  /** "偏利好" / "有风险" / "中性" / "无公告" */
  toneLabel: string;
  /** 一句人话，如「近 30 天 5 条公告：命中利好 2 条（回购、业绩预增），风险关键词 1 条（减持）」 */
  summary: string;
  /** 因风险关键词把 A 降到 B 时的一句说明 */
  gradeNote?: string | null;
  /** 最多 8 条，日期倒序 */
  items: OpportunityNewsItem[];
  /** 口径说明，如「公告标题关键词命中，不是程序读懂了公告」 */
  note: string;
};

export type OpportunityItem = {
  code: string;
  name: string;
  kind: OpportunityKind;
  decimals: number;
  price: number | null;
  /** 当日涨跌 %（红涨绿跌） */
  chg: number | null;
  type: OpportunityTypeKey;
  typeLabel: string;
  score: number;
  grade: OpportunityGrade;
  entry: number | null;
  support: number | null;
  resistance: number | null;
  /** 失效价：跌破（或站不回）就认错 */
  stop: number | null;
  /** 盈亏比，显示成 1 : rr */
  rr: number | null;
  /** 2-4 条人话：为什么是现在 */
  reasons: string[];
  /** 什么情况算看错了 */
  invalidate: string;
  winRate: number | null;
  samples: number | null;
  /** 按 channel 区分：场内=6 个量价/资金字段，场外=7 个净值/回撤字段 */
  metrics: OpportunityMetrics | OpportunityOtcMetrics;
  /** 场外才有：这条净值是哪天的（"2026-11-28"），可能为 null */
  navDate?: string | null;
  /** 场外才有：盈亏比是粗口径（只能按净值申赎、没有盘中止损），后端给的解释文案 */
  rrNote?: string | null;
  /** 消息面：近 30 天公告标题的关键词命中，不是利好判断（后端可能不给 / 给 null） */
  news?: OpportunityNews | null;
  tab: "watch";
};

export type OpportunityPayload = {
  ok: true;
  /** "2026-12-01 14:40"（东八区） */
  as_of: string;
  scope: OpportunityScope;
  /** 这次扫描用的渠道：场外时 scope 恒为 mine、items 的 kind 恒为 fund */
  channel: OpportunityChannel;
  cached: boolean;
  env: OpportunityEnv;
  counts: { total: number; byType: Record<string, number> };
  types: OpportunityType[];
  /** 后端已按 score 降序排好，前端不重排 */
  items: OpportunityItem[];
  pool: {
    candidates: number;
    evaluated: number;
    failed: number;
    /** 池子构成（M28）：精选池 = ETF + 个股龙头 */
    byKind?: { etf: number; stock: number };
  };
  /** 免责/口径说明 */
  note: string;
  /** 场外才有：同行业参考（从同行业里挑几只更优质的场外基金给用户比一比）；场内没有这个字段 */
  picks?: OpportunityPicks | null;
};

// ---- 按板块看场外（M22）：板块到了补仓节点，再从同板块里挑几只数据更好的基金做参考 ----
/** 当前净值位置：打折定投 / 超跌补仓 / 趋势持有 / 暂无位置（和 items 的类型是同一套口径） */
export type OtcPickVerdict = "dca" | "dip" | "trendhold" | "none";

export type OtcPickFund = {
  /** "f161725"（带 f，可直接喂 onGotoWatch） */
  code: string;
  /** "161725" */
  code6: string;
  /** 基金全名，如「招商中证白酒指数(LOF)A」 */
  name: string;
  /** 份额类别 "A" | "C" | "E" | "I" | "Y" | "F" | "T"，名字末尾括号里取不到时给 "" */
  shareClass: string;
  /** 单位净值 */
  nav: number;
  /** "2026-11-30" */
  navDate: string;
  /** 近一年收益 %（净值口径） */
  ret1yPct: number | null;
  /** 近一年最大回撤 %（负数，如 -22.1） */
  maxDrawdownPct: number | null;
  /** 东财口径近一年夏普 */
  sharpe1y: number | null;
  /** 规模（亿元），null = 取不到 */
  scaleYi: number | null;
  /** 申购费率 %，null = 取不到 / 为 0 */
  ratePct: number | null;
  /** 当前净值位置 */
  verdict: OtcPickVerdict;
  /** 「打折定投」「超跌补仓」「趋势持有」「暂无位置」 */
  verdictLabel: string;
  verdictTone: OpportunityTone;
  /** 0-100，同类里综合分（收益 + 回撤 + 规模） */
  score: number;
  grade: OpportunityGrade;
  /** 1-2 条中文短句 */
  reasons: string[];
};

/** 板块层面的节点判定：可以补仓（超跌 / 打折）、趋势还在、先别动 */
export type BoardState = "dip" | "dca" | "trendhold" | "watch";

/** 板块的一个观察指标（近一年回撤 / RSI / 距 60 日均线 / 20 日强弱 / 拥挤度） */
export type PickSignal = { label: string; value: string; tone: OpportunityTone };

export type OtcPickGroup = {
  /** 行业 key，如 "semi" */
  industry: string;
  /** 板块名，如「半导体」 */
  industryLabel: string;
  /** 大类：科技 / 医药消费 / 金融地产 / 制造能源 / 防御 / 宽基 */
  group?: string;
  /** 板块层面的节点判定 */
  state: BoardState;
  /** 你手上有没有这个板块（后端据此把 stateLabel 说成「可开仓」/「可补仓」） */
  holds?: boolean;
  /** 「可以补仓·超跌了」/「可以补仓·打折定投」/「趋势还在」/「先别动」 */
  stateLabel: string;
  stateTone: OpportunityTone;
  /** 板块层面的理由（一句） */
  why: string;
  /** 3-5 个板块指标，chips 展示 */
  signals: PickSignal[];
  /** 你持有的同板块基金（可能为空数组） */
  mine: {
    code: string;
    name: string;
    ret1yPct: number | null;
    maxDrawdownPct: number | null;
    scaleYi: number | null;
    /** 这只基金在同类里排第几 / 共几只（后端给，可能没有） */
    rankInIndustry?: number | null;
    totalInIndustry?: number | null;
  }[];
  /** 1-3 只同板块强势优质基金（后端已按同类分降序，不含自己持有的） */
  funds: OtcPickFund[];
  /** 一句对比结论 */
  line: string;
};

/** 卖出侧：该减 / 该卖的板块（只提醒你自己持有的板块） */
export type BoardSellState = "exit" | "reduce";

export type OtcSellBoard = {
  /** 行业 key，如 "baijiu" */
  industry: string;
  /** 板块名，如「白酒」 */
  industryLabel: string;
  /** 大类，如「医药消费」 */
  group?: string;
  state: BoardSellState;
  /** 「趋势坏了 · 该减」/「走弱了 · 先减一点」/「涨到高位 · 分批减」 */
  stateLabel: string;
  /** 实际只会给 down / neutral */
  stateTone: OpportunityTone;
  /** 板块级理由，如「板块跌破 60/120 日均线、中期斜率转负」 */
  why: string;
  /** 复用买侧的板块指标 chips */
  signals: PickSignal[];
  /** 一句动作建议，如「跌破 60 日线就别再补了，先减一半，剩下的看 120 日线」 */
  action: string;
  /** 你持有的同板块基金（可能为空数组） */
  mine: { code: string; name: string; ret1yPct: number | null; maxDrawdownPct: number | null; scaleYi: number | null }[];
};

export type OpportunityPicks = {
  /** false = 板块清单没取到（groups 为空、note 说明原因）—— 页面照样留这块，显示 note 一句话 */
  ok: boolean;
  /** 买侧：已按「到位程度」排序，最多 3 个，state 只会是 dip / dca / trendhold */
  groups: OtcPickGroup[];
  /** 卖出侧：该减 / 该卖的板块（只含你自己持有的板块）；可能为空数组，空则整块不渲染 */
  sells: OtcSellBoard[];
  /** 大盘闸门提醒（可能 null）：「闸门不让开新仓，先加自选别急着买」 */
  gate: { label: string; text: string; tone: OpportunityTone } | null;
  universe: { industries: number; searched: number; evaluated: number };
  /** 底部口径说明，后端拼好 */
  note: string;
  cached?: boolean;
};
