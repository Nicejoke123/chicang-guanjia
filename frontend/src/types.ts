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

export interface DashboardData {
  positions: PositionView[];
  total_value: number;
  day_pnl: number;
  advices: Advice[];
  advice_date: string | null;
  snapshot_dates: Record<string, { date: string; price: number }>;
  estimates?: Record<string, FundEstimate>;
  dca_plans?: DcaPlan[];
  fee_defaults?: Partial<FeeCfg>;
  fee_cfg_by_pos?: Record<string, FeeCfg>;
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
}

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
