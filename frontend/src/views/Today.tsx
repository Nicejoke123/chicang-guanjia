import { useCallback, useEffect, useMemo, useState } from "react";
import { apiGet } from "../api";
import { fmtMoney, fmtNum, fmtPct, pnlCls } from "../shared";
import DetailSheet, { statusMetaOf } from "./DetailSheet";
import type { TodayData, TodayGroup, TodayRow } from "../types";

const COUNTED = ["realtime", "closed", "confirmed", "estimate"];
const isCounted = (r: TodayRow) => COUNTED.includes(r.status);
// avoid "-0" artifacts from rounding tiny negatives
const r0 = (n: number) => Math.round(n) || 0;
// 当日收益精确到分（2026-10-13 用户要求）：两位小数显示，正负号按原始值
const fmtY2 = (n: number) => `${n > 0 ? "+" : ""}${n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function sortRows(rows: TodayRow[]) {
  // 已计入（实时/估算/已更新）行在前，其余按当日（预估）涨跌幅从高到低
  return [...rows].sort((a, b) => {
    const ca = isCounted(a) ? 0 : 1, cb = isCounted(b) ? 0 : 1;
    if (ca !== cb) return ca - cb;
    return (b.day_pct ?? -Infinity) - (a.day_pct ?? -Infinity);
  });
}

function RowItem({ row, onOpen }: { row: TodayRow; onOpen: (r: TodayRow) => void }) {
  const meta = statusMetaOf(row);
  const grey = !isCounted(row);
  return (
    <button type="button" onClick={() => onOpen(row)}
      className={`flex w-full items-center justify-between gap-3 rounded-lg bg-card px-3 py-2.5 text-left transition-colors hover:bg-secondary/60 ${grey ? "opacity-55" : ""}`}>
      <div className="min-w-0">
        <p className="truncate text-sm">{row.name}</p>
        <p className="text-[10px] text-muted-foreground">
          {row.code}
          {row.bank ? ` · ${row.bank}` : ""}
          {row.status === "pending" && row.ref_date ? ` · 收益截至 ${row.ref_date.slice(5)}` : ""}
          {row.status === "pending" && row.is_qdii ? " · QDII 净值约 T+2 公布" : ""}
          {row.status === "pending" && row.visible_date ? ` · 预计 ${row.visible_date.slice(5)} 可见` : ""}
          {row.price != null ? ` · 现价 ${fmtNum(row.price, 3)}` : ""}
          {row.market_value != null ? ` · 市值 ${fmtMoney(row.market_value)}` : ""}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <span className={`rounded px-1.5 py-0.5 text-[10px] ${meta.cls} ${row.status === "estimate" ? "border border-dashed border-amber-500/40" : ""}`}>
          {meta.label}
        </span>
        <div className="w-24 text-right">
          <div className={`num text-sm ${pnlCls(isCounted(row) ? row.day_pct : null)}`}>
            {row.day_pct == null ? "--" : fmtPct(row.day_pct)}
          </div>
          <div className={`num text-[10px] ${pnlCls(isCounted(row) ? r0(row.day_amount ?? 0) : null)}`}>
            {row.day_amount == null ? "--" : fmtY2(row.day_amount)}
          </div>
        </div>
        <span aria-hidden className="text-[10px] text-muted-foreground">›</span>
      </div>
    </button>
  );
}

function GroupPanel({ g, onOpen }: { g: TodayGroup; onOpen: (r: TodayRow) => void }) {
  const s = g.subtotal;
  return (
    <div className="space-y-2 lg:col-span-2">
      <div className="rounded-lg border border-border bg-card/60 px-3 py-2.5">
        <div className="flex items-baseline justify-between">
          <span className="text-xs text-muted-foreground">{g.label} 今日收益</span>
          <span className={`num text-lg font-semibold ${pnlCls(r0(s.amount))}`}>
            {fmtY2(s.amount)}
            {s.pct != null && <span className="ml-1.5 text-xs">{fmtPct(s.pct)}</span>}
          </span>
        </div>
        <div className="mt-1 flex flex-wrap gap-x-3 text-[10px] text-muted-foreground">
          {Math.abs(s.confirmed_amt) >= 0.5 && <span>已确认 ¥{r0(s.confirmed_amt).toLocaleString("zh-CN")}</span>}
          {Math.abs(s.live_amt) >= 0.5 && <span>实时 ¥{r0(s.live_amt).toLocaleString("zh-CN")}</span>}
          {Math.abs(s.estimate_amt) >= 0.5 && <span>估算 ¥{r0(s.estimate_amt).toLocaleString("zh-CN")}</span>}
          {g.pending_count > 0 && <span>{g.pending_count} 只待更新（不计入）</span>}
          {g.none_count > 0 && <span>{g.none_count} 只行情不可用</span>}
        </div>
      </div>
      <div className="grid gap-2 lg:grid-cols-2 2xl:grid-cols-3">
        {sortRows(g.rows).map((r) => <RowItem key={r.code} row={r} onOpen={onOpen} />)}
      </div>
    </div>
  );
}

export default function Today({ userId }: { userId: string }) {
  const [data, setData] = useState<TodayData | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [activeType, setActiveType] = useState<string>("");
  const [openRow, setOpenRow] = useState<TodayRow | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = (await apiGet("today", { user_id: userId })) as unknown as TodayData & { ok: boolean };
      setData(d);
      setError("");
      setOpenRow(null);
      if (!d.groups.some((g) => g.type === activeType)) setActiveType(d.groups[0]?.type ?? "");
    } catch {
      setError("今日收益加载失败，请稍后重试");
    } finally {
      setLoading(false);
    }
  }, [userId, activeType]);

  useEffect(() => { void load(); }, [userId]); // eslint-disable-line react-hooks/exhaustive-deps

  const active = useMemo(
    () => data?.groups.find((g) => g.type === activeType) ?? data?.groups[0] ?? null,
    [data, activeType],
  );

  if (error && !data) return <p className="py-10 text-center text-sm text-destructive">{error}</p>;
  if (!data) {
    return (
      <div className="space-y-4 pt-4">
        {[72, 200].map((h, i) => (
          <div key={i} className="animate-pulse rounded-xl bg-card" style={{ height: h }} />
        ))}
        <p className="text-center text-xs text-muted-foreground">正在拉取行情与净值…</p>
      </div>
    );
  }

  const m = Number(data.anchor_date.slice(5, 7));
  const dd = Number(data.anchor_date.slice(8, 10));
  const title = data.anchor_is_today
    ? `${data.in_session ? "今日收益（盘中）" : "今日收益"}`
    : `${m}月${dd}日收益回顾`;

  return (
    <div className="grid gap-3 pb-4 lg:grid-cols-2 lg:items-start">
      <div className="rounded-xl border border-border bg-card p-4 lg:col-span-2">
        <div className="flex items-start justify-between">
          <div>
            <p className="text-xs text-muted-foreground">{title} · {data.anchor_date}</p>
            <p className={`num mt-1 text-2xl font-semibold ${pnlCls(r0(data.total.amount))}`}>
              {fmtY2(data.total.amount)}
              {data.total.pct != null && <span className="ml-2 text-sm">{fmtPct(data.total.pct)}</span>}
            </p>
          </div>
          <button
            className="rounded-md border border-border px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-secondary/60 disabled:opacity-50"
            onClick={() => void load()} disabled={loading}>
            {loading ? "刷新中…" : "刷新"}
          </button>
        </div>
        {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
      </div>

      <div className="flex flex-wrap gap-1.5 lg:col-span-2">
        {data.groups.map((g) => (
          <button key={g.type}
            className={`rounded-full px-3 py-1.5 text-xs transition-colors ${
              (active?.type ?? data.groups[0]?.type) === g.type
                ? "bg-primary/15 font-medium text-primary"
                : "bg-secondary/60 text-muted-foreground hover:bg-secondary"
            }`}
            onClick={() => setActiveType(g.type)}>
            {g.label}
            <span className={`num ml-1.5 ${pnlCls(r0(g.subtotal.amount))}`}>
              {fmtY2(g.subtotal.amount)}
            </span>
          </button>
        ))}
      </div>

      {active ? <GroupPanel g={active} onOpen={setOpenRow} /> : (
        <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
          暂无持仓，先去「持仓」页添加。
        </p>
      )}

      <p className="pt-1 text-[10px] leading-relaxed text-muted-foreground lg:col-span-2">
        场外基金当日净值一般于 20:30 后陆续发布（QDII 多为次日），发布前为估算、发布后自动换算为实际净值收益；
        收益为毛额（未计赎回费），估算仅供参考，不构成投资建议
      </p>

      <DetailSheet row={openRow} groupType={openRow ? (active?.type ?? "") : ""}
        onClose={() => setOpenRow(null)} />
    </div>
  );
}
