import { useCallback, useEffect, useMemo, useState } from "react";
import { Bar, BarChart, Cell, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { apiGet } from "../api";
import { fmtMD, fmtNum, fmtPct, weekdayCN } from "../shared";
import type { EtfFlowData, EtfFlowFamily, IndexTrend, MarketData, SectorTrend, TrendState } from "../types";

// 金额一律亿元、两位小数（与 design 6.14 的「金额精确到分」口径一致）
const fmtYi = (n: number | null | undefined, sign = true) =>
  n == null ? "--"
    : `${sign && n > 0 ? "+" : ""}${n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const clsOf = (n: number | null | undefined) => (n == null ? "" : n > 0 ? "up" : n < 0 ? "down" : "");
const UP = "#ef5350";
const DOWN = "#2ebd85";

function Stat({ label, value, cls = "" }: { label: string; value: string; cls?: string }) {
  return (
    <div className="rounded-lg bg-secondary/60 px-3 py-2">
      <p className="text-[11px] text-muted-foreground">{label}</p>
      <p className={`num mt-0.5 text-sm font-medium ${cls}`}>{value}</p>
    </div>
  );
}

const TREND_STYLE: Record<TrendState, { label: string; cls: string }> = {
  up: { label: "向上", cls: "bg-red-500/15 text-up" },
  recover: { label: "修复中", cls: "bg-amber-500/15 text-amber-300" },
  range: { label: "震荡", cls: "bg-secondary text-muted-foreground" },
  down: { label: "向下", cls: "bg-emerald-500/15 text-down" },
};
const STATE_CLS: Record<string, string> = {
  bull: "text-up", range: "text-foreground", weak: "text-amber-300", bear: "text-down",
};

function TrendChip({ trend }: { trend?: TrendState }) {
  const s = TREND_STYLE[trend ?? "range"];
  return <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${s.cls}`}>{s.label}</span>;
}

function RegimeCard({ mk, onRefresh, loading }: { mk: MarketData; onRefresh: () => void; loading: boolean }) {
  const r = mk.regime;
  const updated = mk.at ? new Date(Date.parse(mk.at) + 8 * 3600e3).toISOString().slice(11, 16) : "--";
  return (
    <div className={`rounded-xl border bg-card p-4 ${r.gated ? "border-amber-500/40" : "border-border"}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">
            趋势市判定 · {mk.as_of ?? "--"}
            {mk.cached ? "（缓存）" : ""}
          </p>
          <div className="mt-1 flex items-end gap-2">
            <span className={`num text-3xl font-semibold tracking-tight ${STATE_CLS[r.state] ?? ""}`}>{r.score}</span>
            <span className={`pb-1 text-sm font-medium ${STATE_CLS[r.state] ?? ""}`}>{r.label}</span>
            <span className="pb-1 text-[11px] text-muted-foreground">/100</span>
          </div>
        </div>
        <Button size="sm" variant="outline" onClick={onRefresh} disabled={loading}>
          {loading ? "刷新中…" : "刷新"}
        </Button>
      </div>

      <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-secondary">
        <div className={`h-full rounded-full ${r.gated ? "bg-emerald-500/70" : "bg-red-500/70"}`}
          style={{ width: `${Math.max(2, Math.min(100, r.score))}%` }} />
      </div>

      <div className="mt-3 grid grid-cols-3 gap-2">
        <Stat label="指数趋势分" value={`${fmtNum(r.indexScore, 1)}`} />
        <Stat label="板块广度" value={r.breadth == null ? "--" : `${fmtNum(r.breadth, 0)}%`}
          cls={r.breadth == null ? "" : r.breadth >= 50 ? "up" : "down"} />
        <Stat label="补仓闸门" value={r.gated ? "已开启" : "未开启"} cls={r.gated ? "down" : "up"} />
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className={`rounded px-1.5 py-0.5 ${r.gated ? "bg-emerald-500/15 text-down" : "bg-red-500/15 text-up"}`}>
          {r.gated ? `空头/偏弱：补仓类建议已限流（每 ${r.cooldownDays} 天最多 1 次）` : "未触发闸门：买卖信号按纪律执行"}
        </span>
        <span className="rounded bg-secondary px-1.5 py-0.5 text-muted-foreground">
          向上 {r.counts.up} · 修复 {r.counts.recover} · 震荡 {r.counts.range} · 向下 {r.counts.down}
        </span>
      </div>
      <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">{r.advice}</p>

      <div className="mt-2.5 space-y-1">
        {mk.indices.map((i: IndexTrend) => (
          <div key={i.key} className="flex items-center gap-2 text-xs">
            <span className="w-16 shrink-0 text-muted-foreground">{i.name}</span>
            <TrendChip trend={i.trend} />
            <span className={`num ${clsOf(i.ret20)}`}>20日 {fmtPct(i.ret20)}</span>
            <span className={`num ml-auto text-[11px] ${(i.score ?? 0) >= 50 ? "text-up" : "text-down"}`}>{fmtNum(i.score, 1)} 分</span>
          </div>
        ))}
      </div>
      <p className="mt-2 text-[10px] text-muted-foreground">更新于 {updated} · 指数趋势分 55% + 板块广度 45%</p>
    </div>
  );
}

function SectorRow({ s }: { s: SectorTrend }) {
  const digits = s.code.startsWith("sh000") || s.code.startsWith("sz399") ? 2 : 3;
  const turn = s.turn;
  return (
    <div className={`rounded-lg border px-3 py-2.5 ${turn?.recent ? "border-amber-500/40 bg-amber-500/5" : "border-border bg-card"}`}>
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium">{s.name}</span>
        <span className="rounded bg-secondary px-1 py-0.5 text-[10px] text-muted-foreground">{s.group}</span>
        <TrendChip trend={s.trend} />
        {turn && (
          <span className={`rounded px-1.5 py-0.5 text-[10px] ${turn.type === "up" ? "bg-red-500/15 text-up" : "bg-emerald-500/15 text-down"}`}>
            ⚡{turn.type === "up" ? "向上" : "向下"}拐点 {turn.daysAgo === 0 ? "今日" : `${turn.daysAgo}日前`}
          </span>
        )}
        <span className={`num ml-auto text-xs ${clsOf(s.ret20)}`}>{fmtPct(s.ret20)}</span>
      </div>
      <p className="num mt-1 text-[11px] text-muted-foreground">
        现价 {fmtNum(s.close, digits)} · 20日 {fmtPct(s.ret20)} · 60日 {fmtPct(s.ret60)} · 相对300 {fmtPct(s.rel20)} · RSI {fmtNum(s.rsi14, 1)} · 距高 {fmtPct(s.dd250)}
      </p>
      <p className="text-[10px] text-muted-foreground">
        MA20 {fmtNum(s.ma20, digits)} · MA60 {fmtNum(s.ma60, digits)} · MA60斜率 {fmtPct(s.slope60, false)}/10日
        {turn ? ` · 拐点依据：${turn.why}（${turn.date}）` : ""}
      </p>
    </div>
  );
}

function FamilyRow({ fam, open, onToggle }: { fam: EtfFlowFamily; open: boolean; onToggle: () => void }) {
  return (
    <div className="rounded-lg border border-border bg-card">
      <button type="button" onClick={onToggle}
        className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium">{fam.label}</span>
            <span className={`num text-xs ${clsOf(fam.day_pct)}`}>{fmtPct(fam.day_pct)}</span>
            <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {fam.items.length} 只
            </span>
          </div>
          <p className="num mt-0.5 text-[11px] text-muted-foreground">
            规模 {fmtYi(fam.scale, false)} 亿 · 近5日 {fmtYi(fam.flow5)} 亿
          </p>
        </div>
        <div className="shrink-0 text-right">
          <p className={`num text-sm font-semibold ${clsOf(fam.flow)}`}>
            {fmtYi(fam.flow)} <span className="text-[10px] font-normal text-muted-foreground">亿</span>
          </p>
          <p className="text-[10px] text-muted-foreground">
            流入率 {fam.inflow_rt == null ? "--" : `${fmtNum(fam.inflow_rt, 2)}%`} · {open ? "收起" : "明细"}
          </p>
        </div>
      </button>
      {open && (
        <div className="space-y-2 border-t border-border px-3.5 py-2.5">
          {fam.items.map((it) => (
            <div key={it.code} className="flex items-center justify-between gap-2 text-xs">
              <div className="min-w-0">
                <p className="truncate">
                  <span className="font-mono text-[11px] text-muted-foreground">{it.code}</span>
                  <span className="ml-1.5">{it.name}</span>
                </p>
                <p className="num text-[10px] text-muted-foreground">
                  净值 {fmtNum(it.nav, 4)} · 份额变化 {it.delta_wan == null ? "--" : `${it.delta_wan > 0 ? "+" : ""}${fmtNum(it.delta_wan, 0)} 万份`}
                  · 规模 {fmtYi(it.scale, false)} 亿
                </p>
              </div>
              <div className="shrink-0 text-right">
                <p className={`num ${clsOf(it.flow)}`}>{fmtYi(it.flow)} 亿</p>
                <p className={`num text-[10px] ${clsOf(it.day_pct)}`}>{fmtPct(it.day_pct)}</p>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function Market() {
  const [data, setData] = useState<EtfFlowData | null>(null);
  const [mk, setMk] = useState<MarketData | null>(null);
  const [loading, setLoading] = useState(true);
  const [mkLoading, setMkLoading] = useState(true);
  const [mkError, setMkError] = useState(false);
  const [error, setError] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [secFilter, setSecFilter] = useState<"all" | "up" | "recover" | "down" | "turn">("all");

  const load = useCallback(async () => {
    setLoading(true);
    setMkLoading(true);
    const [flow, market] = await Promise.allSettled([
      apiGet("etfflow", { days: "10" }) as unknown as Promise<EtfFlowData>,
      apiGet("market") as unknown as Promise<MarketData>,
    ]);
    if (flow.status === "fulfilled") { setData(flow.value); setError(false); } else setError(true);
    if (market.status === "fulfilled") { setMk(market.value); setMkError(false); } else setMkError(true);
    setLoading(false);
    setMkLoading(false);
  }, []);
  useEffect(() => { void load(); }, [load]);

  const chart = useMemo(
    () => (data?.history ?? []).map((h) => ({ ...h, md: fmtMD(h.date) })),
    [data],
  );

  if (!data && !mk) {
    return (
      <div className="space-y-4 pb-4">
        {error ? (
          <div className="rounded-lg border border-destructive/40 p-4 text-center text-sm text-destructive">
            资金流数据暂时取不到（交易所接口偶发超时）
            <button className="ml-1 underline" onClick={() => void load()}>重试</button>
          </div>
        ) : (
          <div className="space-y-4 pt-2">
            {[120, 96, 220].map((h, i) => (
              <div key={i} className="animate-pulse rounded-xl bg-card" style={{ height: h }} />
            ))}
            <p className="text-center text-xs text-muted-foreground">
              正在拉取上交所份额与净值（首次约 2 秒）…
            </p>
          </div>
        )}
      </div>
    );
  }

  const t = data?.total ?? null;
  const streakText = t && t.streak > 0 && t.streak_dir !== "flat"
    ? `连续 ${t.streak} 个交易日净${t.streak_dir === "in" ? "流入" : "流出"}`
    : "多空拉锯，无连续方向";
  const updated = data?.updated_at
    ? new Date(Date.parse(data.updated_at) + 8 * 3600e3).toISOString().slice(11, 16)
    : "--";

  const sectors = (mk?.sectors ?? []).filter((x) => x.ok);
  const order = { up: 0, recover: 1, range: 2, down: 3 } as Record<string, number>;
  const sortedSectors = [...sectors].sort(
    (a, b) => (order[a.trend ?? "range"] - order[b.trend ?? "range"]) || ((b.ret20 ?? 0) - (a.ret20 ?? 0)),
  );
  const filteredSectors = sortedSectors.filter((x) =>
    secFilter === "all" ? true
      : secFilter === "turn" ? !!x.turn
        : x.trend === secFilter,
  );
  const turnCount = sectors.filter((x) => x.turn).length;

  return (
    <div className="space-y-4 pb-4">
      {mk ? (
        <RegimeCard mk={mk} onRefresh={() => void load()} loading={mkLoading} />
      ) : mkError ? (
        <div className="rounded-lg border border-destructive/40 p-3 text-xs text-destructive">
          市场状态暂时取不到（K 线接口偶发超时）
          <button className="ml-1 underline" onClick={() => void load()}>重试</button>
        </div>
      ) : (
        <div className="animate-pulse rounded-xl bg-card" style={{ height: 260 }} />
      )}

      {sectors.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-end justify-between gap-2 px-1">
            <h2 className="text-sm font-semibold">
              板块趋势
              <span className="ml-2 text-[10px] font-normal text-muted-foreground">
                18 个行业/主题 ETF 代理 · 红涨绿跌 · ⚡ 为最近 10 个交易日内的拐点
              </span>
            </h2>
            <p className="text-[10px] text-muted-foreground">相对300 = 20 日涨幅 − 沪深300</p>
          </div>
          <div className="flex flex-wrap gap-1.5 px-1">
            {([["all", `全部 ${sectors.length}`], ["up", "向上"], ["recover", "修复中"], ["down", "向下"], ["turn", `拐点 ${turnCount}`]] as const).map(([k, label]) => (
              <button key={k} onClick={() => setSecFilter(k)}
                className={`rounded px-2 py-1 text-[11px] transition-colors ${secFilter === k ? "bg-primary/15 font-medium text-primary" : "bg-secondary/60 text-muted-foreground"}`}>
                {label}
              </button>
            ))}
          </div>
          {filteredSectors.map((x) => <SectorRow key={x.key} s={x} />)}
          {filteredSectors.length === 0 && (
            <p className="rounded-lg border border-dashed border-border px-3 py-3 text-center text-xs text-muted-foreground">
              当前筛选下没有板块
            </p>
          )}
        </div>
      )}

      {!data || !t ? (
        <div className="rounded-lg border border-destructive/40 p-3 text-xs text-destructive">
          资金流数据暂时取不到（交易所接口偶发超时）
          <button className="ml-1 underline" onClick={() => void load()}>重试</button>
        </div>
      ) : (
      <>
      <div className="rounded-xl border border-border bg-card p-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs text-muted-foreground">
              全市场宽基 ETF 净申赎 · {data.as_of} {weekdayCN(data.as_of) ?? ""}
            </p>
            <p className={`num mt-1 text-3xl font-semibold tracking-tight ${clsOf(t.flow)}`}>
              {fmtYi(t.flow)}
              <span className="ml-1 text-base font-normal text-muted-foreground">亿元</span>
            </p>
          </div>
          <Button size="sm" variant="outline" onClick={() => void load()} disabled={loading}>
            {loading ? "刷新中…" : "刷新"}
          </Button>
        </div>

        <div className="mt-3 grid grid-cols-3 gap-2">
          <Stat label="近5日累计" value={`${fmtYi(t.flow5)} 亿`} cls={clsOf(t.flow5)} />
          <Stat label="宽基总规模" value={`${fmtYi(t.scale, false)} 亿`} />
          <Stat label="当日流入率" value={t.inflow_rt == null ? "--" : `${fmtNum(t.inflow_rt, 2)}%`} cls={clsOf(t.inflow_rt)} />
        </div>

        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className={`rounded px-1.5 py-0.5 ${t.streak_dir === "in" ? "bg-red-500/15 text-up" : t.streak_dir === "out" ? "bg-emerald-500/15 text-down" : "bg-secondary text-muted-foreground"}`}>
            {streakText}
          </span>
          <span className="rounded bg-secondary px-1.5 py-0.5 text-muted-foreground">
            流入 {t.inflow_count} 只 · 流出 {t.outflow_count} 只
          </span>
        </div>

        <div className="mt-3 h-28">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={chart} margin={{ top: 4, right: 2, bottom: 0, left: 2 }}>
              <XAxis dataKey="md" tick={{ fontSize: 10, fill: "var(--muted-foreground)" }} axisLine={false} tickLine={false} />
              <YAxis hide />
              <ReferenceLine y={0} stroke="var(--border)" />
              <Tooltip
                labelStyle={{ color: "var(--foreground)" }}
                formatter={(v) => [`${fmtYi(Number(v))} 亿`, "净申赎"] as [string, string]}
                contentStyle={{ background: "var(--popover)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }}
                cursor={{ fill: "var(--secondary)", opacity: 0.4 }}
              />
              <Bar dataKey="flow" radius={[2, 2, 0, 0]} isAnimationActive={false} fill={UP}>
                {chart.map((p) => (
                  <Cell key={p.date} fill={p.flow >= 0 ? UP : DOWN} />
                ))}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
        <p className="mt-1 text-center text-[10px] text-muted-foreground">近 {data.days} 个交易日净申赎（亿元）</p>
      </div>

      <div className="space-y-2">
        <div className="flex items-end justify-between px-1">
          <h2 className="text-sm font-semibold">分指数资金流</h2>
          <p className="text-[10px] text-muted-foreground">点击展开 ETF 明细</p>
        </div>
        {data.families.map((fam) => (
          <FamilyRow key={fam.key} fam={fam} open={openKey === fam.key}
            onToggle={() => setOpenKey(openKey === fam.key ? null : fam.key)} />
        ))}
      </div>

      <div className="rounded-lg border border-dashed border-border p-3 text-[10px] leading-relaxed text-muted-foreground">
        <p>口径：净申赎 =（当日总份额 − 上一交易日总份额）× 当日净值，与集思录/东财「ETF 资金流」一致；上涨日为红、净流出为绿。</p>
        <p className="mt-1">数据：{data.meta.source}；覆盖 {data.meta.covered}。</p>
        <p className="mt-1">{data.meta.uncovered}。份额与净值均为日更，页面缓存 {data.meta.cache_ttl_min} 分钟（更新于 {updated}）。</p>
        <p className="mt-1">板块趋势口径：MA5/20/60/120 结构 + MA60 十日斜率 + 20/60 日涨幅 + 250 日回撤，代理标的为对应行业/主题 ETF（真实可交易），不构成投资建议。</p>
      </div>
      </>
      )}
    </div>
  );
}
