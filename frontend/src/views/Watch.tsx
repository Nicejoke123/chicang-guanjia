// M15 实时看盘：搜索标的 / 四大指数一键切换 / 板块快捷入口 / 分钟 K 线 + 成交量 / 1·5·10 分钟方向评分
//
// 界面口径（必须与后端一致，别把评分说成预测）：
// - 方向评分是公开量价的启发式打分，概率是「信心刻度」而非回测胜率；
// - 支撑/压力来自分钟分形、布林带、日内均价、前高前低；
// - 盘中每 15 秒自动刷新（后端也有 15 秒缓存），收盘后 5 分钟缓存；
// - 只是建议，不自动下单，不构成投资建议。
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { apiGet } from "../api";
import { CandleChart } from "@/components/CandleChart";
import { Button } from "@/components/ui/button";
import { fmtNum, fmtPct } from "../shared";
import { useCountUp } from "../motion";
import type { WatchData, WatchHorizon, WatchSearchResult, WatchTPoint, WatchTPoints } from "../types";

const SCALES = [
  { value: 1, label: "1 分" },
  { value: 5, label: "5 分" },
  { value: 15, label: "15 分" },
  { value: 30, label: "30 分" },
  { value: 60, label: "60 分" },
  { value: 240, label: "日 K" },
];

const QUICK_INDICES = [
  { code: "sh000001", label: "上证" },
  { code: "sz399001", label: "深成" },
  { code: "sz399006", label: "创业板" },
  { code: "sh000688", label: "科创50" },
];

// 板块快捷入口（与市场页同一批 ETF 代理）
const QUICK_SECTORS = [
  { code: "sh512480", label: "半导体" },
  { code: "sh512690", label: "白酒" },
  { code: "sh512010", label: "医药" },
  { code: "sh512800", label: "银行" },
  { code: "sh512000", label: "券商" },
  { code: "sh515030", label: "新能源车" },
  { code: "sh515790", label: "光伏" },
  { code: "sh512400", label: "有色" },
  { code: "sh518880", label: "黄金" },
];

// 各周期只画最近这么多根：240 根压在 800px 里会糊成一片
const DISPLAY_COUNT: Record<number, number> = { 1: 180, 5: 120, 15: 96, 30: 96, 60: 80, 240: 120 };

const CODE_KEY = "watch:code";
const SCALE_KEY = "watch:scale";

const dirCls = (dir: string) =>
  dir === "up" ? "text-up" : dir === "down" ? "text-down" : "text-muted-foreground";
const dirBg = (dir: string) =>
  dir === "up" ? "border-red-500/40 bg-red-500/10 text-up"
    : dir === "down" ? "border-emerald-500/40 bg-emerald-500/10 text-down"
      : "border-border bg-secondary/60 text-muted-foreground";

const decimalsFor = (price: number | null | undefined) => {
  if (price == null) return 2;
  if (price >= 1000) return 2;
  if (price >= 100) return 2;
  if (price >= 10) return 2;
  return 3;
};

function ScoreBar({ score }: { score: number }) {
  const w = Math.min(100, Math.abs(score));
  return (
    <div className="mt-1.5 flex h-1.5 overflow-hidden rounded-full bg-secondary">
      <div className="flex w-1/2 justify-end">
        {score < 0 && <div className="anim-grow h-full rounded-l-full bg-down" style={{ "--w": `${w}%` } as CSSProperties} />}
      </div>
      <div className="w-1/2">
        {score > 0 && <div className="anim-grow h-full rounded-r-full bg-up" style={{ "--w": `${w}%` } as CSSProperties} />}
      </div>
    </div>
  );
}

const nf = (v: number | null | undefined, d: number) =>
  v == null ? "--" : v.toLocaleString("zh-CN", { minimumFractionDigits: d, maximumFractionDigits: d });
// 区间端点可能比报价多一位（0.4277），小数位按数值本身的最大精度取
const decimalsOf = (v: number, base: number) => {
  const s = String(v);
  const d = s.includes(".") ? s.split(".")[1].length : 0;
  return Math.min(4, Math.max(base, d));
};

const T_STATE_TEXT: Record<string, string> = {
  touched: "今日已触及",
  near: "临近",
  wait: "等价格过来",
};

function TPointBox({ p, side, decimals }: { p: WatchTPoint; side: "low" | "high"; decimals: number }) {
  const isLow = side === "low";
  const tone = isLow ? "text-down" : "text-up";
  const ring = p.state === "touched"
    ? (isLow ? "border-emerald-500/50 bg-emerald-500/10" : "border-red-500/50 bg-red-500/10")
    : p.state === "near"
      ? (isLow ? "border-emerald-500/30 bg-emerald-500/5" : "border-red-500/30 bg-red-500/5")
      : "border-border bg-secondary/30";
  return (
    <div className={`rounded-lg border p-2.5 ${ring}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-muted-foreground">
          {isLow ? "低吸（接回来）" : "高抛（先还一手）"}
        </span>
        <span className={`rounded px-1.5 py-0.5 text-[10px] ${p.state === "wait" ? "bg-secondary text-muted-foreground" : `${tone}`}`}>
          {T_STATE_TEXT[p.state] ?? p.state}
        </span>
      </div>
      <div className="mt-0.5 flex items-baseline gap-1.5">
        <span className={`num text-xl font-semibold ${tone}`}>{nf(p.price, decimals)}</span>
        <span className="num text-[10px] text-muted-foreground">
          区间 {nf(p.zone[0], decimalsOf(p.zone[0], decimals))}–{nf(p.zone[1], decimalsOf(p.zone[1], decimals))}
        </span>
      </div>
      <div className="num mt-0.5 text-[10px] text-muted-foreground">
        距现价 {p.distPct > 0 ? "+" : ""}{p.distPct.toFixed(2)}%{p.hits > 1 ? ` · ${p.hits} 次触及` : ""}
      </div>
      {p.basis && <div className="mt-1 text-[10px] leading-snug text-muted-foreground">{p.basis}</div>}
    </div>
  );
}

function TPointsCard({ tp, price, decimals }: { tp: WatchTPoints | null; price: number | null; decimals: number }) {
  if (!tp) return null;
  if (!tp.ok) {
    return (
      <div className="anim-rise d2 rounded-xl border border-border bg-card p-3 lg:p-4">
        <h3 className="text-sm font-medium">日内 T 点（低吸 / 高抛）</h3>
        <p className="mt-1 text-[11px] text-muted-foreground">{tp.reason ?? "样本不足，算不出 T 点"}</p>
      </div>
    );
  }
  const px = price ?? (tp.vwap ?? tp.low.price + tp.high.price) / 2;
  const span = Math.max(1e-9, tp.high.price - tp.low.price);
  // 价差条上的圆点：两端各留 1.5%，免得半个点被卡片裁掉
  const posOf = (v: number) => Math.min(98.5, Math.max(1.5, ((v - tp.low.price) / span) * 100));
  const pxPos = posOf(px);
  const gradeTone = tp.grade === "good" ? "text-success border-emerald-500/40 bg-emerald-500/10"
    : tp.grade === "ok" ? "text-warn border-amber-500/40 bg-amber-500/10"
      : "text-muted-foreground border-border bg-secondary/40";
  const gradeText = tp.grade === "good" ? "值得做" : tp.grade === "ok" ? "勉强够成本" : "太窄，别折腾";
  return (
    <div className="anim-rise d2 rounded-xl border border-primary/25 bg-primary/[0.04] p-3 lg:p-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">日内 T 点（低吸 / 高抛）</h3>
        <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
          <span className="rounded-full border border-border bg-secondary/40 px-2 py-0.5 text-muted-foreground">
            理论价差 <span className="num text-foreground">{tp.spreadPct.toFixed(2)}%</span>
            <span className="num"> · 约 {tp.costRatio.toFixed(1)} 倍双边成本{tp.costBasis ? "（ETF 代理）" : ""}</span>
          </span>
          <span className={`rounded-full border px-2 py-0.5 ${gradeTone}`}>{gradeText}</span>
          {!tp.tradeable && <span className="rounded-full border border-border px-2 py-0.5 text-muted-foreground">指数仅作参考</span>}
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <TPointBox p={tp.low} side="low" decimals={decimals} />
        <TPointBox p={tp.high} side="high" decimals={decimals} />
      </div>

      {/* 价差条：低吸 —— 现价 —— 高抛 */}
      <div className="mt-2.5">
        <div className="relative h-1.5 rounded-full bg-gradient-to-r from-emerald-500/35 via-secondary to-red-500/35">
          <span className="absolute -top-[3px] size-3 rounded-full border-2 border-card bg-down" style={{ left: "1.5%", transform: "translateX(-50%)" }} title="低吸" />
          <span className="absolute -top-[3px] size-3 rounded-full border-2 border-card bg-up" style={{ left: "98.5%", transform: "translateX(-50%)" }} title="高抛" />
          <span className="absolute -top-1 size-4 rounded-full border-2 border-card bg-primary shadow" style={{ left: `${pxPos}%`, transform: "translateX(-50%)" }} title="现价" />
        </div>
        <div className="num mt-1 flex items-center justify-between text-[10px] text-muted-foreground">
          <span>{nf(tp.low.price, decimals)}</span>
          <span className="text-foreground">现价 {nf(px, decimals)}</span>
          <span>{nf(tp.high.price, decimals)}</span>
        </div>
      </div>

      {tp.intraday && (
        <p className="num mt-1.5 text-[10px] text-muted-foreground">
          今日区间 {nf(tp.intraday.low, decimals)}–{nf(tp.intraday.high, decimals)}（振幅 {tp.intraday.rangePct.toFixed(2)}%），
          {tp.intraday.posPct >= 95 ? "现价贴在今日最高" : tp.intraday.posPct <= 5 ? "现价贴在今日最低" : `现价在当日振幅 ${tp.intraday.posPct}% 位置`}
        </p>
      )}

      <p className="mt-1.5 text-[11px] leading-relaxed">
        <span className="mr-1 rounded bg-primary/10 px-1 py-0.5 text-[10px] text-primary">建议</span>
        {tp.advice}
      </p>
      <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">{tp.note}</p>
    </div>
  );
}

function HorizonCard({ h, decimals }: { h: WatchHorizon; decimals: number }) {
  const top = [...h.votes].sort((a, b) => Math.abs(b.score * b.weight) - Math.abs(a.score * a.weight)).slice(0, 3);
  return (
    <div className={`card-lift anim-rise rounded-xl border p-3 ${dirBg(h.dir)}`}>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-muted-foreground">{h.label}</span>
        <span className={`text-base font-semibold ${dirCls(h.dir)}`}>{h.dirLabel}</span>
      </div>
      {h.ok ? (
        <>
          <div className="mt-1 flex items-baseline gap-1">
            <span className={`num text-2xl font-semibold ${dirCls(h.dir)}`}>{Math.abs(h.score).toFixed(0)}</span>
            <span className="text-[10px] text-muted-foreground">/100 评分</span>
            <span className="ml-auto num text-[11px] text-muted-foreground">
              偏多概率 {h.probUp}%
            </span>
          </div>
          <ScoreBar score={h.score} />
          <ul className="mt-2 space-y-1 text-[11px] leading-relaxed">
            {top.map((v) => (
              <li key={v.key} className="flex gap-1.5">
                <span className={`mt-0.5 ${v.score > 0 ? "text-up" : v.score < 0 ? "text-down" : "text-muted-foreground"}`}>
                  {v.score > 0 ? "▲" : v.score < 0 ? "▼" : "•"}
                </span>
                <span className="text-muted-foreground">
                  <span className="text-foreground">{v.label}</span> {v.detail}
                </span>
              </li>
            ))}
          </ul>
          <div className="mt-2 flex flex-wrap gap-1.5 text-[10px]">
            {h.resistance && (
              <span className="rounded border border-red-500/30 bg-red-500/10 px-1.5 py-0.5 text-up">
                压力 {fmtNum(h.resistance.price, decimals)}
              </span>
            )}
            {h.support && (
              <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-down">
                支撑 {fmtNum(h.support.price, decimals)}
              </span>
            )}
            {h.volRatio != null && (
              <span className="rounded border border-border px-1.5 py-0.5 text-muted-foreground">量比 {h.volRatio}</span>
            )}
            {h.rsi != null && (
              <span className="rounded border border-border px-1.5 py-0.5 text-muted-foreground">RSI {h.rsi}</span>
            )}
          </div>
        </>
      ) : (
        <p className="mt-2 text-[11px] text-muted-foreground">{h.reason ?? "样本不足"}</p>
      )}
    </div>
  );
}

export default function Watch({ initialCode }: { initialCode?: string }) {
  const [code, setCode] = useState<string>(() => {
    if (initialCode) return initialCode;
    try { return localStorage.getItem(CODE_KEY) || "sh000001"; } catch { return "sh000001"; }
  });
  const [scale, setScale] = useState<number>(() => {
    try { return Number(localStorage.getItem(SCALE_KEY)) || 5; } catch { return 5; }
  });
  const [data, setData] = useState<WatchData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [auto, setAuto] = useState(true);
  const [q, setQ] = useState("");
  const [results, setResults] = useState<WatchSearchResult[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [sectorOpen, setSectorOpen] = useState(false);
  const reqId = useRef(0);

  const load = useCallback(async (silent = false) => {
    const my = ++reqId.current;
    if (!silent) setLoading(true);
    try {
      const d = (await apiGet("watch", { code, scale: String(scale) })) as unknown as WatchData;
      if (my !== reqId.current) return;
      setData(d);
      setError(false);
    } catch {
      if (my !== reqId.current) return;
      if (!silent) setError(true);
    } finally {
      if (my === reqId.current) setLoading(false);
    }
  }, [code, scale]);

  // 标的 / 周期变化立刻拉一次
  useEffect(() => {
    void load(false);
  }, [load]);

  useEffect(() => {
    try {
      localStorage.setItem(CODE_KEY, code);
      localStorage.setItem(SCALE_KEY, String(scale));
    } catch { /* 隐私模式忽略 */ }
  }, [code, scale]);

  // 盘中自动刷新（15 秒；后端同样 15 秒缓存，收盘后自动放宽）
  useEffect(() => {
    if (!auto || !data?.market?.open) return;
    const iv = setInterval(() => void load(true), 15_000);
    return () => clearInterval(iv);
  }, [auto, data?.market?.open, load]);

  // 搜索：300ms 防抖
  useEffect(() => {
    const needle = q.trim();
    if (!needle) {
      setResults([]);
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const r = (await apiGet("watchsearch", { q: needle })) as unknown as { results: WatchSearchResult[] };
        setResults(Array.isArray(r?.results) ? r.results : []);
        setSearchOpen(true);
      } catch {
        setResults([]);
      }
    }, 300);
    return () => clearTimeout(timer);
  }, [q]);

  const pick = useCallback((nextCode: string) => {
    setCode(nextCode);
    setSearchOpen(false);
    setQ("");
    setResults([]);
  }, []);

  const price = data?.quote?.price ?? data?.forecast?.price ?? null;
  const pct = data?.quote?.pct ?? null;
  const shownPrice = useCountUp(price ?? 0);
  const decimals = decimalsFor(price);
  const overall = data?.forecast?.overall;
  const levels = data?.forecast?.levels;
  const kd = useMemo(
    () => (data?.candles ?? []).slice(-(DISPLAY_COUNT[scale] ?? 120)),
    [data, scale],
  );
  const maShown = useMemo(() => {
    const src = data?.ma ?? {};
    const out: Record<string, (number | null)[]> = {};
    for (const [k, arr] of Object.entries(src)) out[k] = arr.slice(-kd.length);
    return out;
  }, [data, kd.length]);

  const nameOf = useMemo(() => {
    if (data?.name) return data.name;
    const preset = [...QUICK_INDICES, ...QUICK_SECTORS].find((x) => x.code === code);
    return preset?.label ?? code;
  }, [data?.name, code]);

  return (
    <div className="space-y-3">
      {/* 搜索 + 刷新 */}
      <div className="card-lift anim-rise rounded-xl border border-border bg-card p-3 lg:p-4">
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onFocus={() => setSearchOpen(true)}
              onBlur={() => setTimeout(() => setSearchOpen(false), 150)}
              placeholder="搜板块 / 指数 / 股票 / ETF，如 白酒、半导体、茅台、sh600519"
              className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary/50"
              aria-label="搜索标的"
            />
            {searchOpen && results.length > 0 && (
              <div className="anim-fade absolute left-0 right-0 top-full z-40 mt-1 max-h-72 overflow-y-auto rounded-lg border border-border bg-popover p-1 shadow-xl">
                {results.map((r) => (
                  <button key={r.code} type="button" onMouseDown={(e) => e.preventDefault()}
                    onClick={() => pick(r.code)}
                    className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors hover:bg-secondary/70">
                    <span className="truncate">
                      {r.name}
                      <span className="ml-1.5 text-[10px] text-muted-foreground">{r.note ?? r.kind}</span>
                    </span>
                    <span className="num shrink-0 text-[11px] text-muted-foreground">{r.code}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <Button size="sm" variant="outline" onClick={() => void load(false)} disabled={loading}>
            {loading ? "刷新中" : "刷新"}
          </Button>
        </div>

        {/* 四大指数 */}
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          {QUICK_INDICES.map((x) => (
            <button key={x.code} type="button" onClick={() => pick(x.code)}
              className={`tab-pill rounded-full border px-2.5 py-1 text-xs transition-colors ${
                code === x.code
                  ? "border-primary/50 bg-primary/10 font-medium text-primary"
                  : "border-border text-muted-foreground hover:border-primary/40 hover:text-foreground"
              }`}>
              {x.label}
            </button>
          ))}
          <button type="button" onClick={() => setSectorOpen((v) => !v)}
            className="tab-pill rounded-full border border-border px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground">
            板块 {sectorOpen ? "▴" : "▾"}
          </button>
        </div>
        {sectorOpen && (
          <div className="anim-fade mt-2 flex flex-wrap gap-1.5 border-t border-border pt-2">
            {QUICK_SECTORS.map((x) => (
              <button key={x.code} type="button" onClick={() => pick(x.code)}
                className={`tab-pill rounded-full border px-2.5 py-1 text-xs transition-colors ${
                  code === x.code
                    ? "border-primary/50 bg-primary/10 font-medium text-primary"
                    : "border-border text-muted-foreground hover:border-primary/40 hover:text-foreground"
                }`}>
                {x.label}
              </button>
            ))}
            <span className="self-center text-[10px] text-muted-foreground">板块用对应行业 ETF 代理</span>
          </div>
        )}
      </div>

      {/* 行情头 + K 线 */}
      <div className="card-lift anim-rise d1 rounded-xl border border-border bg-card p-3 lg:p-4">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-sm font-medium">{nameOf}</h2>
              <span className="num rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">{code}</span>
              {data?.market && (
                <span className={`rounded px-1.5 py-0.5 text-[10px] ${
                  data.market.open ? "bg-emerald-500/15 text-success" : "bg-secondary text-muted-foreground"
                }`}>{data.market.label}</span>
              )}
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className={`num text-2xl font-semibold tracking-tight ${pct == null ? "" : pct > 0 ? "text-up" : pct < 0 ? "text-down" : ""}`}>
                {price == null ? "--" : fmtNum(shownPrice, decimals)}
              </span>
              <span className={`num text-sm ${pct == null ? "text-muted-foreground" : pct > 0 ? "text-up" : pct < 0 ? "text-down" : "text-muted-foreground"}`}>
                {fmtPct(pct)}
              </span>
            </div>
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-muted-foreground">
              <span>开 {fmtNum(data?.quote?.open, decimals)}</span>
              <span>高 {fmtNum(data?.quote?.high, decimals)}</span>
              <span>低 {fmtNum(data?.quote?.low, decimals)}</span>
              <span>均价 {fmtNum(data?.quote?.avgPrice, decimals)}</span>
              <span>量比 {data?.quote?.volumeRatio ?? "--"}</span>
              <span>成交 {data?.quote?.amount != null ? `${(data.quote.amount / 1e4).toFixed(2)} 亿` : "--"}</span>
              {data?.market?.as_of && <span>更新 {data.market.as_of.slice(11, 19)}</span>}
            </div>
          </div>
          <div className="flex flex-col items-end gap-1.5">
            <div className="flex flex-wrap justify-end gap-1">
              {SCALES.map((s) => (
                <button key={s.value} type="button" onClick={() => setScale(s.value)}
                  className={`tab-pill rounded-md px-2 py-1 text-[11px] transition-colors ${
                    scale === s.value
                      ? "bg-primary/10 font-medium text-primary"
                      : "text-muted-foreground hover:bg-secondary/60"
                  }`}>
                  {s.label}
                </button>
              ))}
            </div>
            <button type="button" onClick={() => setAuto((v) => !v)}
              className={`rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
                auto ? "border-emerald-500/40 bg-emerald-500/10 text-success" : "border-border text-muted-foreground"
              }`}>
              {auto ? "● 自动刷新 15s" : "○ 自动刷新关"}
            </button>
          </div>
        </div>

        <div className="mt-2.5">
          {error && !data ? (
            <div className="rounded-lg border border-destructive/40 p-6 text-center text-xs text-destructive">
              K 线数据暂时取不到（行情接口偶发超时）
              <button className="ml-1 underline" onClick={() => void load(false)}>重试</button>
            </div>
          ) : (
            <CandleChart bars={kd} ma={maShown} supports={levels?.supports ?? []}
              resistances={levels?.resistances ?? []} vwap={data?.forecast?.vwap ?? null}
              height={340} decimals={decimals} />
          )}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-muted-foreground">
          <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3 bg-primary" /> MA5</span>
          <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3" style={{ background: "var(--chart-2)" }} /> MA10</span>
          <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3" style={{ background: "var(--chart-4)" }} /> MA20</span>
          <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3 border-t border-dashed border-primary" /> 日内均价</span>
          <span>{kd.length} 根 · 源 {data?.sources?.candle ?? "--"}{data?.sources?.m1 ? ` / ${data.sources.m1}` : ""}</span>
        </div>
      </div>

      {/* 1 / 5 / 10 分钟方向评分 */}
      <div className="anim-rise d2 rounded-xl border border-border bg-card p-3 lg:p-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">短线方向评分（1 / 5 / 10 分钟）</h3>
          {overall && (
            <span className={`rounded-full border px-2 py-0.5 text-[11px] ${dirBg(overall.dir)}`}>
              综合 {overall.dirLabel} · {overall.score > 0 ? "+" : ""}{overall.score}
            </span>
          )}
        </div>
        <div className="grid gap-2 lg:grid-cols-3">
          {(data?.forecast?.horizons ?? []).map((h) => (
            <HorizonCard key={h.key} h={h} decimals={decimals} />
          ))}
        </div>

        {/* 支撑压力 + 指标 */}
        <div className="mt-3 grid gap-2 lg:grid-cols-2">
          <div className="rounded-lg border border-border bg-secondary/30 p-2.5">
            <p className="text-[11px] font-medium text-muted-foreground">最近价位（分钟分形 / 布林 / 前高前低 / 日内均价）</p>
            <div className="mt-1.5 space-y-1 text-[11px]">
              {(levels?.resistances ?? []).slice(0, 2).map((l, i) => (
                <div key={`r${i}`} className="flex items-baseline justify-between gap-2">
                  <span className="text-up">压力 {fmtNum(l.price, decimals)}</span>
                  <span className="num text-muted-foreground">{l.distPct != null ? `${l.distPct > 0 ? "+" : ""}${l.distPct}%` : "--"} · {l.hits ?? 1} 次触及</span>
                </div>
              ))}
              {(levels?.supports ?? []).slice(0, 2).map((l, i) => (
                <div key={`s${i}`} className="flex items-baseline justify-between gap-2">
                  <span className="text-down">支撑 {fmtNum(l.price, decimals)}</span>
                  <span className="num text-muted-foreground">{l.distPct != null ? `${l.distPct}%` : "--"} · {l.hits ?? 1} 次触及</span>
                </div>
              ))}
              {!levels?.supports?.length && !levels?.resistances?.length && <p className="text-muted-foreground">样本不足</p>}
            </div>
          </div>
          <div className="rounded-lg border border-border bg-secondary/30 p-2.5">
            <p className="text-[11px] font-medium text-muted-foreground">指标快照（5 分钟周期）</p>
            <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px]">
              <span className="text-muted-foreground">RSI(14) <span className="num text-foreground">{data?.forecast?.indicators?.rsi ?? "--"}</span></span>
              <span className="text-muted-foreground">MACD 柱 <span className="num text-foreground">{data?.forecast?.indicators?.macdHist ?? "--"}</span></span>
              <span className="text-muted-foreground">EMA5 <span className="num text-foreground">{fmtNum(data?.forecast?.indicators?.ema.e5 ?? null, decimals)}</span></span>
              <span className="text-muted-foreground">EMA20 <span className="num text-foreground">{fmtNum(data?.forecast?.indicators?.ema.e20 ?? null, decimals)}</span></span>
              <span className="text-muted-foreground">布林上轨 <span className="num text-foreground">{fmtNum(data?.forecast?.indicators?.boll.up ?? null, decimals)}</span></span>
              <span className="text-muted-foreground">布林下轨 <span className="num text-foreground">{fmtNum(data?.forecast?.indicators?.boll.low ?? null, decimals)}</span></span>
              <span className="text-muted-foreground">日线 MA20 <span className="num text-foreground">{fmtNum(data?.forecast?.indicators?.daily?.ma20 ?? null, decimals)}</span></span>
              <span className="text-muted-foreground">日线 MA60 <span className="num text-foreground">{fmtNum(data?.forecast?.indicators?.daily?.ma60 ?? null, decimals)}</span></span>
            </div>
          </div>
        </div>
        <p className="mt-2 text-[10px] leading-relaxed text-muted-foreground">
          {data?.forecast?.disclaimer ?? "分钟级方向评分为公开量价的启发式打分，不构成投资建议。"}
        </p>
      </div>

      {/* 日内 T 点：低吸 / 高抛 */}
      <TPointsCard tp={data?.tpoints ?? null} price={data?.quote?.price ?? null} decimals={decimals} />
    </div>
  );
}
