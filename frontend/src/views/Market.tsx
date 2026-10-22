import { useCallback, useEffect, useMemo, useState } from "react";
import { Bar, BarChart, Cell, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { apiGet } from "../api";
import { fmtMD, fmtNum, fmtPct, weekdayCN } from "../shared";
import type { EtfFlowData, EtfFlowFamily } from "../types";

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
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = (await apiGet("etfflow", { days: "10" })) as unknown as EtfFlowData;
      setData(d);
      setError(false);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const chart = useMemo(
    () => (data?.history ?? []).map((h) => ({ ...h, md: fmtMD(h.date) })),
    [data],
  );

  if (!data) {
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

  const t = data.total;
  const streakText = t.streak > 0 && t.streak_dir !== "flat"
    ? `连续 ${t.streak} 个交易日净${t.streak_dir === "in" ? "流入" : "流出"}`
    : "多空拉锯，无连续方向";
  const updated = data.updated_at
    ? new Date(Date.parse(data.updated_at) + 8 * 3600e3).toISOString().slice(11, 16)
    : "--";

  return (
    <div className="space-y-4 pb-4">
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
      </div>
    </div>
  );
}
