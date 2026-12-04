// 热点：全局突发快讯 + 它关联的个股/概念「今天涨了多少」。
// 这里刻意不做任何判断：只把「消息」和「相关标的今日涨跌」并排放，用户自己看。
// 所以页面上不出现「利好」「必涨」「推荐」这类字眼，hot 标记只表示「关联标的平均涨幅 ≥ 3%」。
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { fmtPct } from "../shared";
import { apiGet } from "../api";
import type { HotItem, HotPayload, HotStock, HotTheme } from "../types";

const chgCls = (n: number | null | undefined) =>
  n == null ? "text-muted-foreground" : n > 0 ? "text-up" : n < 0 ? "text-down" : "text-muted-foreground";

// "2026-12-04 10:23" / "2026-12-04 10:25:03" → "10:23"
const hhmm = (ts: string) => String(ts ?? "").slice(11, 16);

/** 关联个股 chip：名称 + 今日涨跌（涨红跌绿）；给了 onGotoWatch 就能点进看盘 */
function StockChip({ s, onGotoWatch }: { s: HotStock; onGotoWatch?: (code: string) => void }) {
  const inner = (
    <>
      <span className="max-w-[7.5rem] truncate">{s.name || s.code}</span>
      <span className={`num shrink-0 ${chgCls(s.pct)}`}>{s.pct == null ? "--" : fmtPct(s.pct)}</span>
    </>
  );
  const base = "inline-flex max-w-full items-center gap-1 rounded border px-1.5 py-0.5 text-[10px]";
  if (!onGotoWatch) {
    return <span className={`${base} border-border bg-secondary/40`}>{inner}</span>;
  }
  return (
    <button type="button" onClick={() => onGotoWatch(s.code)}
      title={`看盘：${s.name || s.code}（${s.code}）`}
      className={`${base} border-border bg-secondary/40 text-foreground transition-colors hover:border-primary/40 hover:bg-primary/10`}>
      {inner}
    </button>
  );
}

/** 关联概念 chip：只展示，不跳转（概念没有详情页） */
const FieldChip = ({ name }: { name: string }) => (
  <span className="max-w-[9rem] truncate rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">{name}</span>
);

/** ① 今天真涨了的消息：一张小卡 = 时间 + 标题 + 关联标的 + 平均涨幅 */
function MoverCard({ m, onGotoWatch }: { m: HotItem; onGotoWatch: (code: string) => void }) {
  return (
    <article className="card-lift anim-rise rounded-xl border border-border bg-card p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <span className="num text-[10px] text-muted-foreground">{hhmm(m.ts)}</span>
          <p className="mt-0.5 text-[13px] font-medium leading-snug line-clamp-2">{m.title}</p>
        </div>
        <span className="shrink-0 text-right">
          <span className={`num block text-lg font-semibold leading-none ${chgCls(m.avgPct)}`}>
            {m.avgPct == null ? "--" : fmtPct(m.avgPct)}
          </span>
          <span className="mt-0.5 block text-[9px] text-muted-foreground">关联平均</span>
        </span>
      </div>
      {(m.stocks.length > 0 || m.fields.length > 0) && (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          {m.stocks.slice(0, 6).map((s) => <StockChip key={s.code} s={s} onGotoWatch={onGotoWatch} />)}
          {m.fields.slice(0, 4).map((f) => <FieldChip key={f.name} name={f.name} />)}
        </div>
      )}
    </article>
  );
}

/** ② 概念热度：一行横排 chips（概念 · N 条 · 平均涨幅） */
function ThemeChips({ themes }: { themes: HotTheme[] }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {themes.map((t) => {
        const tip = [
          `今天被 ${t.count} 条消息提到`,
          t.topName ? `里面涨最猛的是 ${t.topName}${t.topPct == null ? "" : ` ${fmtPct(t.topPct)}`}` : "",
        ].filter(Boolean).join(" · ");
        return (
          <span key={t.name} title={tip}
            className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-secondary/40 px-2 py-0.5 text-[11px]">
            <span className="max-w-[9rem] truncate font-medium">{t.name}</span>
            <span className="num shrink-0 text-[10px] text-muted-foreground">· {t.count} 条</span>
            {t.avgPct != null && (
              <span className={`num shrink-0 text-[10px] ${chgCls(t.avgPct)}`}>平均 {fmtPct(t.avgPct)}</span>
            )}
          </span>
        );
      })}
    </div>
  );
}

/** ③ 消息流一行：时间 + 标题 + 摘要 + 关联标的/概念 + 原文 */
function NewsRow({ it, onGotoWatch }: { it: HotItem; onGotoWatch: (code: string) => void }) {
  return (
    <li className="flex items-start gap-2 border-b border-border/60 py-2 last:border-0">
      <span className="num w-9 shrink-0 pt-0.5 text-[10px] leading-none text-muted-foreground">{hhmm(it.ts)}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-1.5">
          {it.hot && (
            <span className="mt-0.5 shrink-0 rounded bg-red-500/15 px-1 py-0.5 text-[9px] leading-none text-up">热点</span>
          )}
          <p className="min-w-0 flex-1 text-sm leading-snug line-clamp-2">{it.title}</p>
          {it.url && (
            <a href={it.url} target="_blank" rel="noreferrer"
              title={`打开原文：${it.source || "同花顺快讯"}`}
              className="shrink-0 whitespace-nowrap text-[10px] text-muted-foreground hover:text-foreground hover:underline">
              原文 ↗
            </a>
          )}
        </div>
        {it.digest && (
          <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground line-clamp-2">{it.digest}</p>
        )}
        {(it.stocks.length > 0 || it.fields.length > 0) && (
          <div className="mt-1 flex flex-wrap items-center gap-1">
            {it.stocks.slice(0, 6).map((s) => <StockChip key={s.code} s={s} onGotoWatch={onGotoWatch} />)}
            {it.fields.slice(0, 4).map((f) => <FieldChip key={f.name} name={f.name} />)}
          </div>
        )}
      </div>
    </li>
  );
}

export default function Hot({ onGotoWatch }: {
  /** 点关联个股 → App 切到看盘页并带上这个代码 */
  onGotoWatch: (code: string) => void;
}) {
  const [data, setData] = useState<HotPayload | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  const reqId = useRef(0);

  // 进页面拉一次；刷新失败的话保留上一次的结果，只在上面挂一行提示（不整块清空）
  const load = useCallback(async (keepOld = false) => {
    const my = ++reqId.current;
    setBusy(true);
    if (!keepOld) setError(false);
    try {
      const d = (await apiGet("hot")) as HotPayload | null;
      if (my !== reqId.current) return;
      if (!d || !Array.isArray(d.items)) throw new Error("hot: 空响应");
      setData(d);
      setError(false);
    } catch {
      if (my !== reqId.current) return;
      setError(true);
      if (!keepOld) setData(null);
    } finally {
      if (my === reqId.current) setBusy(false);
    }
  }, []);

  useEffect(() => { void load(false); }, [load]);

  const movers = data?.movers ?? [];
  const themes = data?.themes ?? [];
  const items = data?.items ?? [];
  const stale = error && !!data; // 刷新失败但手上还有上一次的

  return (
    <div className="space-y-3">
      {/* 标题区：热点 + 更新时间 + 刷新 */}
      <div className="card-lift anim-rise rounded-xl border border-border bg-card p-3 lg:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">热点 · 突发消息</h2>
          <div className="flex items-center gap-2">
            <span className="num text-[10px] text-muted-foreground">
              {data?.as_of ? `更新 ${hhmm(data.as_of)}` : "还没拉到快讯"}
              {data?.cached ? "（缓存）" : ""}
            </span>
            <Button size="sm" variant="outline" onClick={() => void load(true)} disabled={busy} aria-busy={busy}>
              {busy ? "刷新中…" : "刷新"}
            </Button>
          </div>
        </div>
        {/* 口径：后端给什么就原样显示什么，我不替它改写 */}
        {data?.note && (
          <p className="mt-2 border-t border-border pt-2 text-[11px] leading-relaxed text-muted-foreground">{data.note}</p>
        )}
        {stale && (
          <p className="mt-1 text-[10px] text-warn">刚才刷新失败，下面是上一次拉到的结果。</p>
        )}
      </div>

      {busy && !data ? (
        // 首屏骨架：与找机会/总览同一写法
        <div className="space-y-3">
          {[72, 120, 180].map((h, i) => (
            <div key={i} className={`skeleton d${i + 1} rounded-xl`} style={{ height: h }} />
          ))}
          <p className="text-center text-xs text-muted-foreground">正在拉快讯，并对一遍关联标的的今日涨跌…</p>
        </div>
      ) : error && !data ? (
        <div className="rounded-xl border border-destructive/40 bg-card p-6 text-center">
          <p className="text-sm font-medium text-destructive">热点暂时不可用</p>
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
            快讯接口没给结果（推送源偶发超时，或后端还没上线）。其它页不受影响。
          </p>
          <div className="mt-3">
            <Button size="sm" variant="outline" onClick={() => void load(false)} disabled={busy}>重试</Button>
          </div>
        </div>
      ) : data ? (
        <>
          {/* ① 今天真涨了的消息：只挑关联标的平均涨幅最高的几条 */}
          {movers.length > 0 && (
            <section className="space-y-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-xs font-semibold">今天真涨了的消息</h3>
                <span className="num text-[10px] text-muted-foreground">关联标的平均涨幅最高的 {movers.length} 条</span>
              </div>
              <div className="grid items-start gap-2 sm:grid-cols-2">
                {movers.map((m) => <MoverCard key={m.id} m={m} onGotoWatch={onGotoWatch} />)}
              </div>
            </section>
          )}

          {/* ② 概念热度：消息里反复提到的概念 */}
          {themes.length > 0 && (
            <section className="card-lift anim-rise d2 rounded-xl border border-border bg-card p-3 lg:p-4">
              <h3 className="text-xs font-semibold">消息里反复提到的概念</h3>
              <div className="mt-2"><ThemeChips themes={themes} /></div>
            </section>
          )}

          {/* ③ 全部快讯 */}
          <section className="card-lift anim-rise d3 rounded-xl border border-border bg-card p-3 lg:p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-xs font-semibold">全部快讯（近 {items.length} 条）</h3>
              <span className="text-[10px] text-muted-foreground">点个股进看盘 · 「原文 ↗」看同花顺原文</span>
            </div>
            {items.length > 0 ? (
              <ul className="mt-1">{items.map((it) => <NewsRow key={it.id} it={it} onGotoWatch={onGotoWatch} />)}</ul>
            ) : (
              <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
                这会儿没拉到快讯（非交易时段或推送源没更新）。过一会儿点右上角「刷新」再看。
              </p>
            )}
          </section>
        </>
      ) : null}
    </div>
  );
}
