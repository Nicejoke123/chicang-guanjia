import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiGet, apiPost, ApiError } from "../api";
import { fmtNum, fmtPct } from "../shared";
import type { BacktestData, BacktestStat, SignalItem, SignalsData } from "../types";

// 颜色口径与全站一致：红涨绿跌（.up / .down 见 index.css）
const clsOf = (n: number | null | undefined) => (n == null ? "" : n > 0 ? "up" : n < 0 ? "down" : "");
const SHORT: Record<string, string> = { trend: "趋势", reversion: "反弹", volume: "量价" };
const priceFmt = (n: number | null | undefined) => fmtNum(n, (n ?? 0) < 10 ? 3 : 2);
const cnTime = (iso?: string | null) =>
  iso ? new Date(Date.parse(iso) + 8 * 3600e3).toISOString().slice(11, 19) : "--";
const todayCN = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

function StanceBadge({ item }: { item: SignalItem }) {
  const { side, level } = item.stance;
  if (level === "triggered" && side === "buy") {
    return <span className="rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] font-medium text-up">买点触发</span>;
  }
  if (level === "triggered" && side === "sell") {
    return <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-down">卖点触发</span>;
  }
  if (level === "near") {
    return <span className="rounded border border-amber-500/50 px-1.5 py-0.5 text-[10px] text-warn">信号临近</span>;
  }
  return <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">观望</span>;
}

function StrategyChips({ item }: { item: SignalItem }) {
  return (
    <span className="flex flex-wrap gap-1">
      {item.strategies.map((s) => {
        const txt = `${SHORT[s.key] ?? s.label}${s.side === "buy" ? "·买" : s.side === "sell" ? "·卖" : ""}${s.level === "triggered" ? "✓" : s.level === "near" ? "≈" : ""}`;
        const cls = s.level === "triggered"
          ? (s.side === "buy" ? "bg-red-500/15 text-up" : "bg-emerald-500/15 text-down")
          : s.level === "near" ? "bg-amber-500/10 text-warn" : "bg-secondary text-muted-foreground";
        return <span key={s.key} className={`rounded px-1.5 py-0.5 text-[10px] ${cls}`}>{txt}</span>;
      })}
    </span>
  );
}

function BacktestPanel({ code }: { code: string }) {
  const [bt, setBt] = useState<BacktestData | null>(null);
  const [err, setErr] = useState(false);
  useEffect(() => {
    let alive = true;
    apiGet("backtest", { code })
      .then((d) => { if (alive) setBt(d as unknown as BacktestData); })
      .catch(() => { if (alive) setErr(true); });
    return () => { alive = false; };
  }, [code]);

  if (err) return <p className="pt-2 text-[11px] text-destructive">回测数据暂时取不到，稍后再试。</p>;
  if (!bt) return <p className="pt-2 text-[11px] text-muted-foreground">回测计算中（拉取近 300 个交易日 K 线）…</p>;

  const row = (s: BacktestStat) => (
    <tr key={s.key} className="border-t border-border">
      <td className="py-1 pr-2">{s.label}</td>
      <td className="num py-1 pr-2 text-right">{s.error ? "--" : s.trades}</td>
      <td className="num py-1 pr-2 text-right">{s.winRate == null ? "--" : `${fmtNum(s.winRate, 1)}%`}</td>
      <td className={`num py-1 pr-2 text-right ${clsOf(s.avgRetPct)}`}>{fmtPct(s.avgRetPct)}</td>
      <td className="num py-1 text-right">{s.avgHoldDays == null ? "--" : `${fmtNum(s.avgHoldDays, 1)}天`}</td>
    </tr>
  );

  return (
    <div className="mt-2.5 rounded-lg bg-secondary/50 p-2.5">
      <p className="text-[11px] font-medium">
        策略回测 · 近 {bt.bars} 个交易日（{bt.from?.slice(2)} ~ {bt.to?.slice(2)}）
        <span className="ml-1.5 font-normal text-muted-foreground">同期买入持有 {fmtPct(bt.benchmarkPct)}</span>
        {bt.cached ? <span className="ml-1.5 font-normal text-muted-foreground">缓存</span> : null}
      </p>
      <table className="mt-1.5 w-full text-[11px]">
        <thead>
          <tr className="text-muted-foreground">
            <th className="pb-1 text-left font-normal">策略</th>
            <th className="pb-1 text-right font-normal">笔数</th>
            <th className="pb-1 text-right font-normal">胜率</th>
            <th className="pb-1 text-right font-normal">均收益</th>
            <th className="pb-1 text-right font-normal">均持有</th>
          </tr>
        </thead>
        <tbody>{(bt.strategies ?? []).map(row)}</tbody>
      </table>
      <p className="mt-1.5 text-[10px] leading-relaxed text-muted-foreground">
        同一信号条件在历史日线逐日撮合：触发日收盘买入，出现卖出信号或满 20 个交易日收盘离场，计双边 0.08% 成本；历史胜率不代表未来。
      </p>
    </div>
  );
}

function TradeModal({ item, side, userId, onClose, onDone, notify }: {
  item: SignalItem;
  side: "buy" | "sell";
  userId: string;
  onClose: () => void;
  onDone: () => void;
  notify: (m: string, k?: "ok" | "err") => void;
}) {
  const [qty, setQty] = useState("");
  const [price, setPrice] = useState(item.price != null ? String(item.price) : "");
  const [date, setDate] = useState(todayCN());
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (busy) return;
    const q = Number(qty);
    const p = Number(price);
    if (!Number.isFinite(q) || q <= 0 || !Number.isInteger(q)) return notify("数量需为正整数（股）", "err");
    if (!Number.isFinite(p) || p <= 0) return notify("价格需为正数", "err");
    setBusy(true);
    try {
      await apiPost("add_trade", {
        user_id: userId,
        position_id: item.position_id,
        side,
        quantity: String(q),
        price: String(p),
        trade_date: date,
      });
      notify(`${side === "buy" ? "买入" : "卖出"}已记录（${item.name} ${q} 股 @ ${fmtNum(p, 3)}）`);
      onDone();
    } catch (e) {
      notify(e instanceof ApiError ? e.message : "记录失败，请重试", "err");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="anim-fade fixed inset-0 z-40 flex items-center justify-center bg-black/60 backdrop-blur-[2px] p-4" onClick={onClose}>
      <div className="anim-pop w-full max-w-sm rounded-xl border border-border bg-card p-4 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-sm font-semibold">
          记一笔{side === "buy" ? "买入" : "卖出"} · {item.name}
          <span className="ml-1 font-mono text-[11px] text-muted-foreground">{item.code}</span>
        </h3>
        <div className="mt-3 space-y-3">
          <label className="block">
            <span className="mb-1 block text-xs text-muted-foreground">数量（股）</span>
            <Input inputMode="numeric" className="num" value={qty} onChange={(e) => setQty(e.target.value)} placeholder="如 100" />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-muted-foreground">成交价（元）— 现价 {priceFmt(item.price)}</span>
            <Input inputMode="decimal" className="num" value={price} onChange={(e) => setPrice(e.target.value)} />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs text-muted-foreground">交易日</span>
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <p className="text-[10px] leading-relaxed text-muted-foreground">
            佣金按持仓设置自动预估；确认前可在「持仓」里修改或删除这笔流水。
          </p>
          <div className="flex gap-2">
            <Button className="flex-1" disabled={busy} onClick={() => void submit()}>{busy ? "记录中…" : "确认记录"}</Button>
            <Button className="flex-1" variant="outline" onClick={onClose}>取消</Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function SignalCard({ item, userId, notify, onChanged, onGotoPositions }: {
  item: SignalItem;
  userId: string;
  notify: (m: string, k?: "ok" | "err") => void;
  onChanged: (opts?: { refresh?: boolean }) => void;
  onGotoPositions: () => void;
}) {
  const [btOpen, setBtOpen] = useState(false);
  const [tradeSide, setTradeSide] = useState<"buy" | "sell" | null>(null);
  const trig = item.strategies.find((s) => s.level === "triggered") ?? item.strategies.find((s) => s.level === "near");
  const reasons = (trig?.reasons ?? []).slice(0, 3);
  const m = item.metrics;
  const border = item.stance.level === "triggered"
    ? (item.stance.side === "buy" ? "border-l-red-500" : "border-l-emerald-500")
    : item.stance.level === "near" ? "border-l-amber-500" : "border-l-border";

  return (
    <div className={`card-lift rounded-lg border border-border border-l-4 ${border} bg-card p-3.5`}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-medium">{item.name}</span>
            <span className="font-mono text-[11px] text-muted-foreground">{item.code}</span>
            {item.held
              ? <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">持仓</span>
              : <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">自选</span>}
            {item.intraday
              ? <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">盘中价</span>
              : null}
          </div>
          <p className="num mt-1 text-[11px] text-muted-foreground">
            现价 <span className="text-foreground">{priceFmt(item.price)}</span>
            <span className={`ml-1.5 ${clsOf(item.pct)}`}>{fmtPct(item.pct)}</span>
            {(item.volumeRatio ?? 0) > 0 ? <span className="ml-1.5">量比 {fmtNum(item.volumeRatio, 2)}</span> : null}
            {(item.turnover ?? 0) > 0 ? <span className="ml-1.5">换手 {fmtNum(item.turnover, 2)}%</span> : null}
            {(item.vwap ?? 0) > 0 ? <span className="ml-1.5">均价 {priceFmt(item.vwap)}</span> : null}
          </p>
        </div>
        <div className="shrink-0 space-y-1 text-right">
          <StanceBadge item={item} />
          <StrategyChips item={item} />
        </div>
      </div>

      {!item.ok ? (
        <p className="mt-2 text-[11px] text-muted-foreground">
          {item.error === "kline_too_short" ? "上市时间太短，K 线不足 62 根，暂无法计算买卖点。" : "该标的暂时无法计算。"}
        </p>
      ) : (
        <>
          {reasons.length > 0 && (
            <ul className="mt-2 space-y-0.5">
              {reasons.map((r, i) => (
                <li key={i} className="text-[11px] leading-relaxed text-foreground/90">· {r}</li>
              ))}
            </ul>
          )}
          <p className="num mt-1.5 text-[10px] text-muted-foreground">
            MA5 {fmtNum(m.ma5 as number, 2)} · MA20 {fmtNum(m.ma20 as number, 2)} · MA60 {fmtNum(m.ma60 as number, 2)}
            {" · "}20日高 {fmtNum(m.hh20 as number, 2)} · RSI14 {fmtNum(m.rsi14 as number, 1)}
            {" · "}偏离MA20 {fmtPct(m.devMa20 as number)}
            {" · "}数据日 {item.lastDate ?? "--"}{item.intraday ? "（价格已按盘中现价覆盖）" : ""}
          </p>
        </>
      )}

      <div className="mt-2.5 flex flex-wrap gap-2">
        <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={() => setBtOpen((v) => !v)}>
          {btOpen ? "收起回测" : "回测胜率"}
        </Button>
        {item.held && item.position_id ? (
          <>
            <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs text-up" onClick={() => setTradeSide("buy")}>
              按信号记买入
            </Button>
            <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs text-down" onClick={() => setTradeSide("sell")}>
              记卖出
            </Button>
          </>
        ) : (
          <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={onGotoPositions}>
            去持仓添加
          </Button>
        )}
      </div>
      {btOpen && <BacktestPanel code={item.code} />}
      {tradeSide && item.position_id && (
        <TradeModal item={item} side={tradeSide} userId={userId} notify={notify}
          onClose={() => setTradeSide(null)}
          onDone={() => { setTradeSide(null); onChanged({ refresh: true }); }} />
      )}
    </div>
  );
}

const rankOf = (it: SignalItem) =>
  it.stance.level === "triggered" ? (it.stance.side === "sell" ? 0 : 1)
    : it.stance.level === "near" ? 2 : 3;

export default function Signals({ userId, notify, onChanged, onGotoPositions }: {
  userId: string;
  notify: (m: string, k?: "ok" | "err") => void;
  onChanged: (opts?: { refresh?: boolean }) => void;
  onGotoPositions: () => void;
}) {
  const [data, setData] = useState<SignalsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [lastAt, setLastAt] = useState<string>("");
  const dataRef = useRef<SignalsData | null>(null);
  dataRef.current = data;

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const d = (await apiGet("signals", { user_id: userId })) as unknown as SignalsData;
      setData(d);
      setError(false);
      setLastAt(new Date().toLocaleTimeString("zh-CN", { hour12: false }));
    } catch {
      setError(true);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [userId]);

  useEffect(() => { void load(); }, [load]);

  // 页面内实时监测：开盘时段每 15 秒拉一次（页面切到后台时暂停）；收盘/休市停止自动轮询
  useEffect(() => {
    const iv = setInterval(() => {
      if (document.hidden) return;
      if (!dataRef.current?.market?.isOpen) return;
      void load(true);
    }, 15000);
    const onVis = () => {
      if (!document.hidden && dataRef.current?.market?.isOpen) void load(true);
    };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(iv);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [load]);

  const ackAll = async () => {
    try {
      await apiPost("ack_signal", { user_id: userId });
      notify("提示已全部确认");
      void load(true);
    } catch {
      notify("确认失败，请重试", "err");
    }
  };

  if (!data) {
    return (
      <div className="space-y-4 pb-4">
        {error ? (
          <div className="rounded-lg border border-destructive/40 p-4 text-center text-sm text-destructive">
            买卖点数据暂时取不到（行情接口偶发超时）
            <button className="ml-1 underline" onClick={() => void load()}>重试</button>
          </div>
        ) : (
          <div className="space-y-4 pt-2">
            {[88, 150, 150].map((h, i) => (
              <div key={i} className="animate-pulse rounded-xl bg-card" style={{ height: h }} />
            ))}
            <p className="text-center text-xs text-muted-foreground">正在拉取持仓 K 线与实时行情（首次约 2 秒）…</p>
          </div>
        )}
      </div>
    );
  }

  const items = [...data.items].sort((a, b) => rankOf(a) - rankOf(b) || Number(b.held) - Number(a.held));
  const trigCount = items.filter((x) => x.stance.level === "triggered").length;
  const nearCount = items.filter((x) => x.stance.level === "near").length;
  const mk = data.market;
  const pollHint = mk.isOpen
    ? "每 15 秒自动刷新（页面在后台时暂停）"
    : mk.state === "after"
      ? "已收盘：信号按今日收盘价计算，明早开盘恢复自动监测"
      : mk.state === "lunch"
        ? "午间休市：13:00 恢复自动监测"
        : mk.state === "pre" || mk.state === "auction"
          ? "盘前：09:30 开盘后恢复自动监测（信号按最近收盘价计算）"
          : "休市：按最近收盘价计算";

  return (
    <div className="grid gap-4 pb-4 lg:grid-cols-2 lg:items-start">
      {/* 顶部提示条：未确认的触发记录 */}
      {data.banner.unacked_count > 0 && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/5 p-3.5 lg:col-span-2">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-warn">
              有 {data.banner.unacked_count} 条买卖点触发待确认
              {data.banner.fresh_count > 0 ? `（其中 ${data.banner.fresh_count} 条是刚触发的）` : ""}
            </p>
            <button className="text-[11px] text-muted-foreground underline" onClick={() => void ackAll()}>全部已读</button>
          </div>
          <div className="mt-2 space-y-1">
            {data.banner.list.map((h) => (
              <p key={h.id} className="text-[11px] text-foreground/90">
                <span className="num text-muted-foreground">{cnTime(h.at).slice(0, 5)}</span>
                {" "}
                <span className={h.side === "buy" ? "text-up" : "text-down"}>
                  {h.side === "buy" ? "买点" : "卖点"}
                </span>
                {" "}{SHORT[h.strategy] ?? h.strategy} · {h.name} {h.price != null ? `@ ${priceFmt(h.price)}` : ""}
              </p>
            ))}
          </div>
        </div>
      )}

      <div className="rounded-xl border border-border bg-card p-4 lg:col-span-2">
        <div className="flex items-start justify-between gap-3">
          <div>
            <p className="text-xs text-muted-foreground">
              买卖点监测 · {mk.label} · 监测 {data.count} 只（持仓 + 自选）
            </p>
            <p className="num mt-1 text-2xl font-semibold tracking-tight">
              {trigCount}
              <span className="ml-1 text-sm font-normal text-muted-foreground">个标的触发信号</span>
              <span className="ml-2 text-sm font-normal text-muted-foreground">临近 {nearCount}</span>
            </p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              {pollHint}
              {lastAt ? <span className="ml-1.5">· 更新于 {lastAt}</span> : null}
            </p>
          </div>
          <Button size="sm" variant="outline" onClick={() => void load()} disabled={loading}>
            {loading ? "刷新中…" : "立即刷新"}
          </Button>
        </div>
        {data.regime ? (
          <div className={`mt-2.5 rounded-md px-2.5 py-1.5 text-[11px] leading-relaxed ${data.regime.gated ? "bg-amber-500/10 text-amber-300" : "bg-secondary/60 text-muted-foreground"}`}>
            趋势市：<span className="font-medium">{data.regime.label}</span>
            <span className="num"> {data.regime.score}/100</span>
            {" · "}
            {data.regime.gated
              ? `补仓类建议已限流（每 ${data.regime.cooldownDays} 天最多 1 次），逆势优先控制回撤、等拐点确认`
              : data.regime.advice}
          </div>
        ) : null}
        <div className="mt-2.5 flex flex-wrap gap-1.5 text-[11px]">
          {data.strategies.map((s) => (
            <span key={s.key} className="rounded bg-secondary px-1.5 py-0.5 text-muted-foreground" title={s.desc}>
              {s.label}：{s.desc}
            </span>
          ))}
        </div>
      </div>

      <div className="space-y-2 lg:col-span-2">
        <div className="flex items-end justify-between px-1">
          <h2 className="text-sm font-semibold">信号列表</h2>
          <p className="text-[10px] text-muted-foreground">卖点 &gt; 买点 &gt; 临近 &gt; 观望</p>
        </div>
        <div className="grid gap-2 lg:grid-cols-2 2xl:grid-cols-3">
          {items.map((it) => (
            <SignalCard key={it.code} item={it} userId={userId} notify={notify}
              onChanged={onChanged} onGotoPositions={onGotoPositions} />
          ))}
        </div>
      </div>

      <div className="rounded-lg border border-dashed border-border p-3 text-[10px] leading-relaxed text-muted-foreground lg:col-span-2 lg:columns-2 lg:gap-6">
        <p>口径：三种策略（趋势突破 / 超跌反弹 / 量价异动）共用同一套参数做实时判定与历史回测；盘中用现价覆盖最后一根日线并标注「盘中价」，未收盘前信号可能反复。</p>
        <p className="mt-1">监测范围 = 持仓中的股票与场内 ETF + 「设置 → 自选股」；每只标的的触发按交易日去重，只提示一次，可在上方一键已读。</p>
        <p className="mt-1">回测含双边 0.08% 交易成本、单笔最长持有 20 个交易日；所有信号仅供参考，不构成投资建议。</p>
      </div>
    </div>
  );
}
