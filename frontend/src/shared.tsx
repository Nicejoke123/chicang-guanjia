import { Button } from "@/components/ui/button";
import type { Advice, DashboardData, DcaPlan, PositionView } from "./types";

export const TYPE_LABELS: Record<string, string> = {
  stock: "股票", etf: "场内ETF", fund: "场外基金", gold: "积存金",
};
export const TYPE_ORDER = ["stock", "etf", "fund", "gold"];
export const TYPE_COLORS: Record<string, string> = {
  stock: "var(--chart-2)", fund: "var(--chart-3)", etf: "var(--chart-4)", gold: "var(--chart-1)",
};
export const RULE_LABELS: Record<string, string> = {
  G1: "再平衡", G2: "集中度",
  S1: "止损", S2: "止盈", S3: "阶梯止盈", S4: "回撤卖出", S5: "均线趋势",
  F1: "阶梯补仓", F2: "基金止盈", F3: "回撤兑现", F5: "跑输基准",
  E1: "网格", E2: "ETF止盈", E3: "ETF回撤",
  GD1: "黄金配置", GD2: "超买观察", GD3: "配置区间", GD4: "单日急变", GD5: "定投节奏",
};
export const ACTION_META: Record<string, { label: string; cls: string }> = {
  sell: { label: "卖出", cls: "bg-red-500/15 text-up border-red-500/30" },
  buy: { label: "买入", cls: "bg-emerald-500/15 text-down border-emerald-500/30" },
  watch: { label: "观察", cls: "bg-sky-500/15 text-sky-300 border-sky-500/30" },
  hold: { label: "持有", cls: "bg-amber-500/15 text-primary border-amber-500/30" },
};
const SEV_META: Record<string, { label: string; cls: string; rank: number }> = {
  high: { label: "紧急", cls: "bg-red-500/15 text-red-300", rank: 0 },
  mid: { label: "建议", cls: "bg-amber-500/15 text-primary", rank: 1 },
  info: { label: "知悉", cls: "bg-sky-500/15 text-sky-300", rank: 2 },
};

// attach dca plan + intraday estimate onto each position row
export function annotatePositions(data: DashboardData): PositionView[] {
  const planByPos = new Map((data.dca_plans ?? []).map((p) => [p.position_id, p]));
  const estByCode = data.estimates ?? {};
  return data.positions.map((p) => ({ ...p, dca: planByPos.get(p.id) ?? null, est: estByCode[p.code] ?? null }));
}

export const dcaMonthly = (p: DcaPlan) => {
  const a = Number(p.amount);
  return p.freq === "daily" ? Math.round(a * 21) : p.freq === "weekly" ? Math.round(a * 4.33) : a;
};

// advice magnitude for within-group priority sorting (larger deviation first)
function adviceMagnitude(a: Advice): number {
  const d = (a.detail ?? {}) as Record<string, unknown>;
  let m = 0;
  for (const [k, v] of Object.entries(d)) {
    if (k === "refAmount" || typeof v !== "number") continue;
    m = Math.max(m, Math.abs(v));
  }
  return m;
}
export const ACTION_GROUPS: { key: string; title: string }[] = [
  { key: "sell", title: "卖出 / 赎回" },
  { key: "buy", title: "买入 / 补仓" },
  { key: "watch", title: "观察 / 提示" },
];
const adviceCmp = (x: Advice, y: Advice) =>
  (SEV_META[x.severity]?.rank ?? 3) - (SEV_META[y.severity]?.rank ?? 3)
  || adviceMagnitude(y) - adviceMagnitude(x)
  || Number((y.detail as { refAmount?: number })?.refAmount ?? 0)
    - Number((x.detail as { refAmount?: number })?.refAmount ?? 0);
export function groupAndSortAdvices(list: Advice[]) {
  const bucket = (a: Advice) => (a.action === "sell" ? "sell" : a.action === "buy" ? "buy" : "watch");
  return ACTION_GROUPS
    .map((g) => ({ ...g, items: list.filter((a) => bucket(a) === g.key).sort(adviceCmp) }))
    .filter((g) => g.items.length > 0);
}
export const ADVICE_TYPE_ORDER = ["fund", "etf", "gold", "stock"];
export function groupAdvicesByType(list: Advice[]) {
  return ADVICE_TYPE_ORDER
    .map((t) => ({ key: t, title: TYPE_LABELS[t], items: list.filter((a) => a.asset_type === t).sort(adviceCmp) }))
    .filter((g) => g.items.length > 0);
}

// 金额统一精确到分（2026-10-13 用户要求）：总资产/市值/盈亏/费用一律两位小数
export const fmtMoney = (n: number | null | undefined) =>
  n == null ? "--" : `¥${n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// M9 日期回显：一律显示具体日期（避免"第二天/第三天"与交易日混淆）
export const fmtMD = (s?: string | null) => (s ? s.slice(5).replace("-", "-") : "--");
const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
export const weekdayCN = (s?: string | null) => {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  return WEEKDAYS[new Date(`${s}T00:00:00Z`).getUTCDay()];
};
export const fmtNum = (n: number | null | undefined, d = 3) =>
  n == null ? "--" : n.toLocaleString("zh-CN", { maximumFractionDigits: d });
export const fmtPct = (n: number | null | undefined, sign = true) =>
  n == null ? "--" : `${sign && n > 0 ? "+" : ""}${n.toFixed(2)}%`;
export const pnlCls = (n: number | null | undefined) =>
  n == null ? "" : n > 0 ? "up" : n < 0 ? "down" : "";

export function AdviceCard({ advice: a }: { advice: Advice }) {
  const border = a.severity === "high" ? "border-l-red-500"
    : a.severity === "mid" ? "border-l-amber-500" : "border-l-sky-500";
  const act = ACTION_META[a.action] ?? ACTION_META.watch;
  const sev = SEV_META[a.severity] ?? SEV_META.info;
  const ref = (a.detail as { refAmount?: number } | null)?.refAmount;
  const gated = (a.detail as { gated?: { state?: string; label?: string; score?: number } } | null)?.gated;
  return (
    <div className={`rounded-lg border ${a.severity === "high" ? "border-red-500/40" : "border-border"} border-l-4 ${border} bg-card p-3.5`}>
      <div className="mb-1.5 flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{a.name}</span>
        <span className="rounded bg-secondary/70 px-1.5 py-0.5 text-[10px] text-muted-foreground">
          {TYPE_LABELS[a.asset_type] ?? a.asset_type}
        </span>
        <span className="rounded bg-secondary px-1.5 py-0.5 text-xs text-secondary-foreground">
          {RULE_LABELS[a.rule_id] ?? a.rule_id}
        </span>
        <span className={`rounded border px-1.5 py-0.5 text-xs ${act.cls}`}>{act.label}</span>
        {gated && (
          <span
            className="rounded border border-amber-500/50 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300"
            title={`趋势市闸门：当前市场为「${gated.label ?? gated.state}」${gated.score != null ? `（${gated.score}/100）` : ""}，补仓类买入建议已降级为观察并限频`}
          >
            已限流
          </span>
        )}
        <span className={`ml-auto rounded px-1.5 py-0.5 text-[10px] ${sev.cls}`}>{sev.label}</span>
      </div>
      <p className="text-sm leading-relaxed text-muted-foreground">{a.reason}</p>
      {ref != null && ref > 0 && (
        <p className="num mt-1.5 text-xs text-muted-foreground">
          参考金额 <span className="text-primary">{fmtMoney(ref)}</span>
          （按建议比例估算，供决策参考）
        </p>
      )}
    </div>
  );
}

export function PositionRow({ p, onOpen }: { p: PositionView; onOpen: (id: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(p.id)}
      className="flex w-full items-center justify-between gap-3 rounded-lg border border-border bg-card px-3.5 py-3 text-left transition-colors hover:border-primary/40"
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium">{p.name}</span>
          <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-secondary-foreground">
            {TYPE_LABELS[p.asset_type]}
          </span>
          {p.dca && (
            <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${
              p.dca.status === "active" ? "bg-amber-500/15 text-primary" : "bg-secondary text-muted-foreground line-through"
            }`}>
              定投 {fmtMoney(Number(p.dca.amount))}·{p.dca.freq_label}
            </span>
          )}
          {p.fee_warning && (
            <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-primary">
              持有&lt;7天 费率警示
            </span>
          )}
        </div>
        <div className="num mt-1 text-xs text-muted-foreground">
          成本 {fmtNum(Number(p.cost_price))} × {fmtNum(Number(p.quantity), 4)}
          {" "}{p.asset_type === "gold" ? "克" : ""}
          {p.asset_type === "fund" && p.est ? (
            <>
              {" · "}估 {fmtNum(p.est.est_nav, 4)}
              <span className={pnlCls(p.est.pct)}> {fmtPct(p.est.pct)}</span>
              <span className="rounded bg-secondary px-1 py-0.5 text-[9px]"> {p.est.label}</span>
            </>
          ) : (
            <>
              {" · "}现价 {fmtNum(p.price)}
              {p.day_pct != null && (
                <span className={pnlCls(p.day_pct)}> {fmtPct(p.day_pct)}</span>
              )}
              {p.source === "snapshot" && p.asset_type === "fund" && (
                <span className="text-muted-foreground"> （最新净值）</span>
              )}
            </>
          )}
        </div>
        {p.asset_type === "fund" && p.est?.basis === "holdings" && (
          <div className="mt-0.5 text-[10px] text-muted-foreground">
            粗估基于季报前十大重仓（覆盖 {p.est.coverage ?? "--"}%），仅供参考、非买卖依据
          </div>
        )}
      </div>
      <div className="shrink-0 text-right">
        <div className="num text-sm font-medium">{fmtMoney(p.market_value)}</div>
        <div className={`num text-xs ${pnlCls(p.pnl_pct)}`}>
          {p.pnl_pct == null ? "--" : fmtPct(p.pnl_pct)}
        </div>
        <div className={`num text-xs ${pnlCls(p.pnl_amount)}`}>
          {p.pnl_amount == null ? "--" : `${p.pnl_amount >= 0 ? "+" : "-"}${fmtMoney(Math.abs(p.pnl_amount))}`}
        </div>
      </div>
    </button>
  );
}

export function EmptyHint({ text, action, onAction }: { text: string; action?: string; onAction?: () => void }) {
  return (
    <div className="rounded-lg border border-dashed border-border p-6 text-center">
      <p className="text-sm text-muted-foreground">{text}</p>
      {action && (
        <Button size="sm" variant="outline" className="mt-3" onClick={onAction}>{action}</Button>
      )}
    </div>
  );
}
