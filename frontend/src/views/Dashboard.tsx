import { useEffect, useMemo, useState } from "react";
import { Area, AreaChart, Cell, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import {
  Sheet, SheetContent, SheetHeader, SheetTitle,
} from "@/components/ui/sheet";
import { apiGet } from "../api";
import { useCountUp } from "../motion";
import {
  AdviceCard, EmptyHint, PositionRow, TYPE_COLORS, TYPE_LABELS,
  annotatePositions, dcaMonthly, fmtMoney, fmtNum, fmtPct, groupAdvicesByType, groupAndSortAdvices, pnlCls,
} from "../shared";
import type { DashboardData, HoldingsResp, PositionView, TodayAlert } from "../types";

const ADVICE_PREVIEW = 3;
const POS_PREVIEW = 8;
const ALERT_PREVIEW = 4;

// 与看盘页 LEVEL_STYLE 一致：提醒按严重度上色（红=风险、琥珀=注意、绿=偏正面、灰=中性），
// 与涨跌色（红涨绿跌，pnlCls）分开，避免「放量下跌」的提示被读成上涨。
const ALERT_LEVEL_STYLE: Record<TodayAlert["level"], { dot: string; text: string }> = {
  alert: { dot: "bg-red-500", text: "text-red-500" },
  warn: { dot: "bg-amber-500", text: "text-amber-600" },
  good: { dot: "bg-emerald-500", text: "text-emerald-600" },
  info: { dot: "bg-muted-foreground/50", text: "text-muted-foreground" },
};

export default function Dashboard({
  data, onAddPosition, onManualRefresh, refreshing, onGotoWatch,
}: {
  data: DashboardData;
  onAddPosition: () => void;
  onManualRefresh: () => void;
  refreshing: boolean;
  onGotoWatch?: (code: string) => void;
}) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [adviceMode, setAdviceMode] = useState<"type" | "action">("type");
  const [adviceTab, setAdviceTab] = useState<string | null>(null);
  const [adviceExpanded, setAdviceExpanded] = useState(false);
  const [posExpanded, setPosExpanded] = useState(false);
  const [alertExpanded, setAlertExpanded] = useState(false);
  const annotated = useMemo(() => annotatePositions(data), [data]);
  const position = openId ? annotated.find((p) => p.id === openId) ?? null : null;
  const positionsSorted = useMemo(
    () => [...annotated].sort((a, b) => b.market_value - a.market_value), [annotated],
  );
  const adviceGroups = useMemo(
    () => (adviceMode === "type" ? groupAdvicesByType(data.advices) : groupAndSortAdvices(data.advices)),
    [adviceMode, data.advices],
  );
  const activeAdvice = adviceGroups.find((g) => g.key === adviceTab) ?? adviceGroups[0] ?? null;
  const visibleAdvice = activeAdvice
    ? (adviceExpanded ? activeAdvice.items : activeAdvice.items.slice(0, ADVICE_PREVIEW))
    : [];

  const cumPnl = annotated.reduce(
    (s, p) => s + (p.pnl_amount ?? 0), 0,
  );
  const allocation = useMemo(() => {
    const by: Record<string, number> = {};
    for (const p of annotated) by[p.asset_type] = (by[p.asset_type] ?? 0) + p.market_value;
    return Object.entries(by).map(([type, value]) => ({
      type, name: TYPE_LABELS[type] ?? type, value: Math.round(value),
    }));
  }, [annotated]);
  const activeDca = (data.dca_plans ?? []).filter((p) => p.status === "active");
  const dcaMonthTotal = activeDca.reduce((s, p) => s + dcaMonthly(p), 0);
  const todayAlerts = data.today_alerts;
  const alertItems = todayAlerts?.alerts ?? [];
  const visibleAlerts = alertExpanded ? alertItems : alertItems.slice(0, ALERT_PREVIEW);
  const alertLive = todayAlerts?.session === "open" || todayAlerts?.session === "lunch";
  const alertTime = todayAlerts?.as_of?.slice(11, 16) ?? "";
  const alertBadge = todayAlerts
    ? `${todayAlerts.session_label}${alertLive && alertTime ? ` ${alertTime}` : ""}`
    : "";

  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  const adviceFresh = data.advice_date === today;
  const shownTotal = useCountUp(data.total_value);

  return (
    <div className="grid gap-4 pb-4 lg:grid-cols-2 lg:items-start">
      <div className="hero-card card-lift anim-rise rounded-xl border border-border bg-card p-4">
        <div className="flex items-end justify-between gap-3">
          <div>
            <p className="text-xs text-muted-foreground">总资产（最新价估算）</p>
            <p className="num mt-1 text-3xl font-semibold tracking-tight">{fmtMoney(shownTotal)}</p>
          </div>
          <Button size="sm" variant="outline" onClick={onManualRefresh} disabled={refreshing}>
            {refreshing ? "刷新中…" : "刷新重算"}
          </Button>
        </div>
        <div className="mt-3 grid grid-cols-2 gap-3 text-sm">
          <div className="rounded-lg bg-secondary/60 px-3 py-2">
            <p className="text-xs text-muted-foreground">今日盈亏</p>
            <p className={`num mt-0.5 font-medium ${pnlCls(data.day_pnl)}`}>
              {data.day_pnl >= 0 ? "+" : "-"}{fmtMoney(Math.abs(data.day_pnl))}
            </p>
          </div>
          <div className="rounded-lg bg-secondary/60 px-3 py-2">
            <p className="text-xs text-muted-foreground">累计浮动盈亏</p>
            <p className={`num mt-0.5 font-medium ${pnlCls(cumPnl)}`}>
              {cumPnl >= 0 ? "+" : "-"}{fmtMoney(Math.abs(cumPnl))}
            </p>
          </div>
        </div>
      </div>

      {allocation.length > 0 && (
        <div className="card-lift anim-rise d2 rounded-xl border border-border bg-card p-4">
          <p className="mb-1 text-sm font-medium">资产大类分布</p>
          <div className="flex items-center gap-4">
            <div className="h-36 w-36 shrink-0">
              <ResponsiveContainer>
                <PieChart>
                  <Pie data={allocation} dataKey="value" nameKey="name" innerRadius={38} outerRadius={64}
                    paddingAngle={2} stroke="none">
                    {allocation.map((a) => (
                      <Cell key={a.type} fill={TYPE_COLORS[a.type] ?? "var(--chart-5)"} />
                    ))}
                  </Pie>
                  <Tooltip formatter={(v) => fmtMoney(Number(v))} />
                </PieChart>
              </ResponsiveContainer>
            </div>
            <div className="flex-1 space-y-1.5">
              {allocation.map((a) => (
                <div key={a.type} className="flex items-center justify-between text-sm">
                  <span className="flex items-center gap-2 text-muted-foreground">
                    <span className="h-2.5 w-2.5 rounded-sm" style={{ background: TYPE_COLORS[a.type] }} />
                    {a.name}
                  </span>
                  <span className="num text-muted-foreground">
                    {data.total_value ? `${((a.value / data.total_value) * 100).toFixed(1)}%` : "--"}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {activeDca.length > 0 && (
        <div className="card-lift rounded-lg border border-border bg-card px-4 py-2.5 text-xs text-muted-foreground lg:col-span-2">
          启用定投 <span className="num text-foreground">{activeDca.length}</span> 笔 ·
          月投入约 <span className="num text-primary">{fmtMoney(dcaMonthTotal)}</span>
          （支付宝实际扣款后由系统自动记入流水）
        </div>
      )}

      {todayAlerts && (
        <section className="lg:col-span-2">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex flex-wrap items-center gap-2 text-sm font-medium">
              今日提醒
              <span className={`rounded px-1.5 py-0.5 text-[10px] ${
                alertLive ? "bg-primary/10 text-primary" : "bg-secondary text-muted-foreground"
              }`}>
                {alertBadge}
              </span>
            </h2>
            {todayAlerts.scope_note && (
              <span className="text-[11px] text-muted-foreground">{todayAlerts.scope_note}</span>
            )}
          </div>
          {todayAlerts.session === "holiday" ? (
            <div className="rounded-lg border border-dashed border-border px-4 py-3 text-xs text-muted-foreground">
              今天休市，没有盘中提醒。
            </div>
          ) : todayAlerts.session === "pre" ? (
            <div className="rounded-lg border border-dashed border-border px-4 py-3 text-xs text-muted-foreground">
              今天还没开盘，9:15 之后这里会有量价提醒。
            </div>
          ) : alertItems.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border px-4 py-3 text-xs text-muted-foreground">
              今天覆盖的 <span className="num">{todayAlerts.covered.codes}</span> 只里暂时没有量能 / 突破 / 涨跌异动。
            </div>
          ) : (
            <div className="space-y-2">
              {visibleAlerts.map((a) => {
                const s = ALERT_LEVEL_STYLE[a.level] ?? ALERT_LEVEL_STYLE.info;
                return (
                  <button
                    key={`${a.code}-${a.key}`}
                    type="button"
                    onClick={() => onGotoWatch?.(a.code)}
                    className="group flex w-full items-start gap-2 rounded-lg border border-border bg-card p-2.5 text-left transition-colors hover:border-primary/40 hover:bg-secondary/40"
                  >
                    <i className={`mt-1.5 size-1.5 shrink-0 rounded-full ${s.dot}`} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                        <span className="text-[11px] font-medium">{a.name}</span>
                        <span className="text-[10px] text-muted-foreground">{a.code}</span>
                        <span className={`rounded px-1 py-0.5 text-[9px] ${
                          a.held ? "bg-primary/10 text-primary" : "bg-secondary text-muted-foreground"
                        }`}>
                          {a.held ? "持仓" : "自选"}
                        </span>
                      </div>
                      <p className={`mt-0.5 text-xs font-medium ${s.text}`}>{a.title}</p>
                      <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">{a.detail}</p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="num text-[11px] font-medium">
                        {fmtNum(a.price, a.price != null && a.price < 10 ? 3 : 2)}
                      </p>
                      <p className={`num text-[11px] ${pnlCls(a.pct)}`}>{fmtPct(a.pct)}</p>
                    </div>
                    <span className="self-center text-muted-foreground/50 group-hover:text-primary" aria-hidden="true">→</span>
                  </button>
                );
              })}
              {alertItems.length > ALERT_PREVIEW && (
                <Button size="sm" variant="ghost" className="w-full text-muted-foreground"
                  onClick={() => setAlertExpanded((v) => !v)}>
                  {alertExpanded ? "收起" : `展开另外 ${alertItems.length - ALERT_PREVIEW} 条`}
                </Button>
              )}
            </div>
          )}
          <p className="mt-2 text-[10px] leading-relaxed text-muted-foreground">{todayAlerts.note}</p>
        </section>
      )}

      <section className="lg:col-span-2">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-sm font-medium">
            今日建议
            <span className={`ml-2 rounded px-1.5 py-0.5 text-[10px] ${adviceFresh ? "bg-primary/10 text-primary" : "bg-secondary text-muted-foreground"}`}>
              {data.advice_date ?? "尚未生成"}
            </span>
          </h2>
          <div className="flex items-center gap-2">
            {!adviceFresh && (
              <span className="text-xs text-muted-foreground">收盘后（约 19:30 起）自动生成</span>
            )}
            {data.advices.length > 0 && (
              <div className="flex rounded-md bg-secondary/60 p-0.5 text-[10px]">
                {([["type", "按类型"], ["action", "按操作"]] as const).map(([m, label]) => (
                  <button key={m}
                    className={`rounded px-2 py-1 transition-colors ${
                      adviceMode === m ? "bg-background font-medium text-foreground" : "text-muted-foreground"
                    }`}
                    onClick={() => { setAdviceMode(m); setAdviceTab(null); setAdviceExpanded(false); }}>
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
        {data.market?.regime ? (
          <div className={`mb-2 rounded-lg border px-3 py-2 text-[11px] leading-relaxed ${
            data.market.regime.gated ? "border-amber-500/40 bg-amber-500/5 text-warn" : "border-border bg-card text-muted-foreground"
          }`}>
            趋势市：<span className="font-medium">{data.market.regime.label}</span>
            <span className="num"> {data.market.regime.score}/100</span>
            {" · "}
            {data.market.regime.gated
              ? `补仓类建议已降级为观察并限流（每 ${data.market.regime.cooldownDays} 天最多 1 次），逆势优先控制回撤`
              : "买卖信号按纪律执行，突破确认后再加仓"}
          </div>
        ) : null}
        {data.advices.length === 0 ? (
          <EmptyHint text={annotated.length === 0
            ? "添加持仓后，系统会在每个交易日收盘后计算买卖建议"
            : "今日所有持仓均在规则区间内，无需操作"} />
        ) : (
          <div className="space-y-2.5 lg:grid lg:grid-cols-2 lg:gap-2.5 lg:space-y-0 2xl:grid-cols-3">
            <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1 lg:col-span-2 2xl:col-span-3">
              {adviceGroups.map((g) => {
                const on = activeAdvice?.key === g.key;
                return (
                  <button key={g.key} type="button"
                    className={`shrink-0 rounded-full border px-3 py-1.5 text-xs transition-colors ${
                      on
                        ? "border-primary bg-primary/10 font-medium text-primary"
                        : "border-border bg-secondary/40 text-muted-foreground"
                    }`}
                    onClick={() => { setAdviceTab(g.key); setAdviceExpanded(false); }}>
                    {g.title} {g.items.length}
                  </button>
                );
              })}
            </div>
            {visibleAdvice.map((a, i) => <AdviceCard key={`${a.rule_id}-${a.code}-${i}`} advice={a} />)}
            {activeAdvice && activeAdvice.items.length > ADVICE_PREVIEW && (
              <Button size="sm" variant="ghost" className="w-full text-muted-foreground lg:col-span-2 2xl:col-span-3"
                onClick={() => setAdviceExpanded((v) => !v)}>
                {adviceExpanded
                  ? `收起（仅看前 ${ADVICE_PREVIEW} 条）`
                  : `查看更多 ${activeAdvice.items.length - ADVICE_PREVIEW} 条`}
              </Button>
            )}
          </div>
        )}
      </section>

      <section className="lg:col-span-2">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-sm font-medium">持仓明细</h2>
          <Button size="sm" variant="outline" onClick={onAddPosition}>+ 添加持仓</Button>
        </div>
        {annotated.length === 0 ? (
          <EmptyHint text="还没有持仓，先录入你的基金 / 黄金 / 股票" action="添加第一笔持仓" onAction={onAddPosition} />
        ) : (
          <div className="space-y-2 lg:grid lg:grid-cols-2 lg:gap-2 lg:space-y-0 2xl:grid-cols-3">
            {(posExpanded ? positionsSorted : positionsSorted.slice(0, POS_PREVIEW)).map((p) => (
              <PositionRow key={p.id} p={p} onOpen={setOpenId} />
            ))}
            {positionsSorted.length > POS_PREVIEW && (
              <Button size="sm" variant="ghost" className="w-full text-muted-foreground lg:col-span-2 2xl:col-span-3"
                onClick={() => setPosExpanded((v) => !v)}>
                {posExpanded ? "收起" : `更多 ${positionsSorted.length - POS_PREVIEW} 只持仓`}
              </Button>
            )}
          </div>
        )}
      </section>

      <PositionDetail position={position} onClose={() => setOpenId(null)} />
    </div>
  );
}

function PositionDetail({ position, onClose }: {
  position: PositionView | null;
  onClose: () => void;
}) {
  const [points, setPoints] = useState<{ date: string; price: string }[] | null>(null);
  const [holdings, setHoldings] = useState<HoldingsResp | null>(null);
  const key = position?.code;
  const isFund = position?.asset_type === "fund";
  useEffect(() => {
    setPoints(null);
    if (key) {
      apiGet("history", { code: key, days: "60" })
        .then((r) => setPoints((r as { points: { date: string; price: string }[] }).points))
        .catch(() => setPoints([]));
    }
  }, [key]);
  useEffect(() => {
    setHoldings(null);
    if (key && isFund) {
      apiGet("holdings", { code: key })
        .then((r) => setHoldings(r as unknown as HoldingsResp))
        .catch(() => setHoldings(null));
    }
  }, [key, isFund]);
  return (
    <Sheet open={!!position} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="bottom" className="max-h-[80dvh] overflow-y-auto">
        <SheetHeader>
          <SheetTitle>{position?.name}
            <span className="ml-2 text-xs font-normal text-muted-foreground">{position?.code}</span>
          </SheetTitle>
        </SheetHeader>
        {position && (
          <div className="mt-2 space-y-4 px-4 pb-6">
            <div className="grid grid-cols-3 gap-2 text-center">
              {[
                { label: "现价/净值", value: fmtNum(position.price) },
                { label: "持仓市值", value: fmtMoney(position.market_value) },
                { label: "浮动盈亏",
                  value: `${fmtPct(position.pnl_pct)}${position.pnl_amount == null ? "" : ` ${position.pnl_amount >= 0 ? "+" : "-"}${fmtMoney(Math.abs(position.pnl_amount))}`}`,
                  cls: pnlCls(position.pnl_pct) },
              ].map((c) => (
                <div key={c.label} className="rounded-lg bg-secondary/60 px-2 py-2.5">
                  <p className="text-[10px] text-muted-foreground">{c.label}</p>
                  <p className={`num mt-0.5 text-sm font-medium ${c.cls ?? ""}`}>{c.value}</p>
                </div>
              ))}
            </div>
            <div className="text-xs text-muted-foreground">
              持有 {position.days_held ?? "--"} 天 · 成本 {fmtNum(Number(position.cost_price))} ×{" "}
              {fmtNum(Number(position.quantity), 4)} {position.asset_type === "gold" ? "克" : ""}
              {position.asset_type === "gold" && (((position.overrides as Record<string, unknown> | null)?.gold_bank) ? " · 现价按所选银行积存金渠道实时报价，信号基于上金所Au99.99基准" : " · 信号基于上金所Au99.99基准价，银行买卖实际成交价以银行App为准")}
              {position.asset_type === "fund" && " · 场外基金净值为T+1确认价，无实时行情"}
            </div>
            <div>
              <p className="mb-2 text-xs text-muted-foreground">近 60 日走势（收盘快照）</p>
              <div className="h-40">
                {points == null ? (
                  <p className="pt-16 text-center text-xs text-muted-foreground">加载中…</p>
                ) : points.length < 2 ? (
                  <p className="pt-16 text-center text-xs text-muted-foreground">快照积累中，暂不足以绘图</p>
                ) : (
                  <ResponsiveContainer>
                    <AreaChart data={points.map((p) => ({ ...p, v: Number(p.price) }))}>
                      <defs>
                        <linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.35} />
                          <stop offset="100%" stopColor="var(--primary)" stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <XAxis dataKey="date" hide />
                      <YAxis domain={["auto", "auto"]} hide />
                      <Tooltip
                        labelStyle={{ color: "var(--foreground)" }}
                        formatter={(v) => [fmtNum(Number(v)), "价格"] as [string, string]}
                        contentStyle={{ background: "var(--popover)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }}
                      />
                      <Area type="monotone" dataKey="v" stroke="var(--primary)" fill="url(#g)" strokeWidth={1.5} />
                    </AreaChart>
                  </ResponsiveContainer>
                )}
              </div>
            </div>
            {holdings && holdings.rows.length > 0 && (
              <div>
                <p className="mb-2 text-xs text-muted-foreground">
                  持仓大头 · 前十大重仓{holdings.disclosure_date ? `（${holdings.disclosure_date} 季报披露）` : ""}
                </p>
                {holdings.rows.map((h) => (
                  <div key={h.code} className="mb-2">
                    <div className="flex items-baseline justify-between gap-2 text-xs">
                      <span className="min-w-0 truncate">
                        {h.name ?? h.code}
                        <span className="ml-1.5 text-[10px] text-muted-foreground">{h.market}·{h.code}</span>
                        {h.change && (
                          <span className={`ml-1.5 rounded px-1 py-0.5 text-[9px] ${
                            h.change === "增持" || h.change === "新进"
                              ? "bg-red-500/10 text-up" : "bg-emerald-500/10 text-down"}`}>
                            {h.change}
                          </span>
                        )}
                      </span>
                      <span className="num shrink-0">{h.weight_pct.toFixed(2)}%</span>
                    </div>
                    <div className="mt-1 h-1 overflow-hidden rounded bg-secondary">
                      <div className="h-full rounded bg-primary/70"
                        style={{ width: `${Math.min(100, h.weight_pct / (holdings.rows[0]?.weight_pct || 1) * 100)}%` }} />
                    </div>
                  </div>
                ))}
                <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
                  以上为最近季度定期报告披露数据，非实时仓位；境外持仓无盘中估值。仅供参考，不构成投资建议
                </p>
              </div>
            )}
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
