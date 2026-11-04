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
  market?: { regime: MarketRegime; as_of: string | null; at: string } | null;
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
  watchlist?: WatchlistEntry[];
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
}
