import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Bar, BarChart, Cell, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { apiGet } from "../api";
import { fmtMD, fmtNum, fmtPct, weekdayCN } from "../shared";
import { useCountUp } from "../motion";
import type {
  BreadthData, BreadthZone, CrowdingBreadth, CrowdingZone, EtfFlowData, EtfFlowFamily, IndexTrend,
  IndustryBreadth, MarketData, SectorTrend, SentimentBreadth, SentimentZone, TrendState,
} from "../types";

// 金额一律亿元、两位小数（与 design 6.14 的「金额精确到分」口径一致）
const fmtYi = (n: number | null | undefined, sign = true) =>
  n == null ? "--"
    : `${sign && n > 0 ? "+" : ""}${n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const clsOf = (n: number | null | undefined) => (n == null ? "" : n > 0 ? "up" : n < 0 ? "down" : "");
const UP = "var(--up)";
const DOWN = "var(--down)";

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
  recover: { label: "修复中", cls: "bg-amber-500/15 text-warn" },
  range: { label: "震荡", cls: "bg-secondary text-muted-foreground" },
  down: { label: "向下", cls: "bg-emerald-500/15 text-down" },
};
const STATE_CLS: Record<string, string> = {
  bull: "text-up", range: "text-foreground", weak: "text-warn", bear: "text-down",
};

function TrendChip({ trend }: { trend?: TrendState }) {
  const s = TREND_STYLE[trend ?? "range"];
  return <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${s.cls}`}>{s.label}</span>;
}

// ---- M14 行业宽度（申万一级 31 行业）----
// 档位 chip：宽/偏宽红、中性灰、偏窄/极窄绿（沿用红涨绿跌的 .up/.down 语义）
const ZONE_STYLE: Record<BreadthZone, { label: string; cls: string }> = {
  wide: { label: "宽", cls: "bg-red-500/15 text-up" },
  lean_wide: { label: "偏宽", cls: "bg-red-500/10 text-up" },
  neutral: { label: "中性", cls: "bg-secondary text-muted-foreground" },
  lean_narrow: { label: "偏窄", cls: "bg-emerald-500/10 text-down" },
  narrow: { label: "极窄", cls: "bg-emerald-500/15 text-down" },
  unknown: { label: "--", cls: "bg-secondary text-muted-foreground" },
};

function ZoneChip({ zone, label }: { zone?: BreadthZone | null; label?: string | null }) {
  const s = ZONE_STYLE[zone ?? "unknown"] ?? ZONE_STYLE.unknown;
  return <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${s.cls}`}>{label ?? s.label}</span>;
}

// 情绪度档位：亢奋/偏暖用红（追涨情绪热），中性灰，偏冷/冰冷用绿
const SENT_STYLE: Record<SentimentZone, { label: string; cls: string }> = {
  hot: { label: "亢奋", cls: "bg-red-500/15 text-up" },
  warm: { label: "偏暖", cls: "bg-red-500/10 text-up" },
  neutral: { label: "中性", cls: "bg-secondary text-muted-foreground" },
  cool: { label: "偏冷", cls: "bg-emerald-500/10 text-down" },
  cold: { label: "冰冷", cls: "bg-emerald-500/15 text-down" },
  unknown: { label: "--", cls: "bg-secondary text-muted-foreground" },
};

// 拥挤度档位：挤 = 资金扎堆（琥珀/红），正常灰，冷清 = 没人玩（绿）
const CROWD_STYLE: Record<CrowdingZone, { label: string; cls: string }> = {
  extreme: { label: "极度拥挤", cls: "bg-amber-500/20 text-warn" },
  crowded: { label: "拥挤", cls: "bg-amber-500/10 text-warn" },
  normal: { label: "正常", cls: "bg-secondary text-muted-foreground" },
  light: { label: "冷清", cls: "bg-emerald-500/10 text-down" },
  empty: { label: "极度冷清", cls: "bg-emerald-500/15 text-down" },
  unknown: { label: "--", cls: "bg-secondary text-muted-foreground" },
};

function SentChip({ s, withScore = true }: { s?: SentimentBreadth | null; withScore?: boolean }) {
  if (!s) return null;
  const st = SENT_STYLE[s.zone ?? "unknown"] ?? SENT_STYLE.unknown;
  return (
    <span className={`num shrink-0 rounded px-1.5 py-0.5 text-[10px] ${st.cls}`}
      title={`情绪度 ${fmtNum(s.score, 1)} /100：涨停 ${s.limitUp ?? 0} 家 / 跌停 ${s.limitDown ?? 0} 家 · 强势 ${fmtNum(s.strongPct, 1)}% / 弱势 ${fmtNum(s.weakPct, 1)}% · 龙头带动 ${signedNum(s.leadPct, 2)}pct`}>
      情绪{s.score == null ? "" : withScore ? ` ${fmtNum(s.score, 0)}` : ""} {s.label}
    </span>
  );
}

function CrowdChip({ c }: { c?: CrowdingBreadth | null }) {
  if (!c || c.score == null) return null;
  const st = CROWD_STYLE[c.zone ?? "unknown"] ?? CROWD_STYLE.unknown;
  const basis = c.basis === "hist"
    ? `自身近 ${c.days ?? 0} 日成交额占比 z=${fmtNum(c.z, 2)}`
    : "历史不足，按 31 行业横向分位";
  return (
    <span className={`num shrink-0 rounded px-1.5 py-0.5 text-[10px] ${st.cls}`}
      title={`拥挤度 ${fmtNum(c.score, 1)} /100：成交额占全市场 ${fmtNum(c.sharePct, 2)}% · ${basis}`}>
      拥挤 {fmtNum(c.score, 0)}{c.zone === "extreme" ? " 极挤" : ""}
    </span>
  );
}

// 宽度分配色（阈值与筛选 chips 一致）：≥55 偏宽及以上红、≤45 偏窄及以下绿、中间 muted
const bwBarCls = (score: number | null | undefined) =>
  score == null ? "bg-secondary" : score >= 55 ? "bg-red-500/70" : score <= 45 ? "bg-emerald-500/70" : "bg-secondary";
const bwChipCls = (score: number | null | undefined) =>
  score == null ? "bg-secondary text-muted-foreground"
    : score >= 55 ? "bg-red-500/15 text-up"
      : score <= 45 ? "bg-emerald-500/15 text-down" : "bg-secondary text-muted-foreground";
// 宽度条：0 也留一点可见宽度，100 封顶（与 RegimeCard 的进度条写法一致）
const bwWidth = (n: number | null | undefined) => `${Math.max(2, Math.min(100, n ?? 0))}%`;
const signedNum = (n: number | null | undefined, d = 1) => (n == null ? "--" : `${n > 0 ? "+" : ""}${fmtNum(n, d)}`);

type BreadthFilter = "all" | "wide" | "neutral" | "narrow";
const BREADTH_FILTERS: [BreadthFilter, string][] = [["all", "全部"], ["wide", "宽"], ["neutral", "中性"], ["narrow", "窄"]];
const BREADTH_ROW_LIMIT = 8;
// 筛选口径按用户视角三档：宽 ≥55（宽+偏宽）、中性 45–55、窄 ≤45（偏窄+极窄）；
// 无分数（ok=false）的行业只在「全部」下显示，不混进任何一档。
const bwHit = (score: number | null | undefined, f: BreadthFilter) =>
  f === "all" ? true
    : score == null ? false
      : f === "wide" ? score >= 55
        : f === "neutral" ? score >= 45 && score < 55
          : score <= 45;

function RegimeCard({ mk, onRefresh, loading }: { mk: MarketData; onRefresh: () => void; loading: boolean }) {
  const r = mk.regime;
  const updated = mk.at ? new Date(Date.parse(mk.at) + 8 * 3600e3).toISOString().slice(11, 16) : "--";
  const shownScore = useCountUp(r.score);
  return (
    <div className={`card-lift anim-rise rounded-xl border bg-card p-4 ${r.gated ? "border-amber-500/40" : "border-border"}`}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">
            趋势市判定 · {mk.as_of ?? "--"}
            {mk.cached ? "（缓存）" : ""}
          </p>
          <div className="mt-1 flex items-end gap-2">
            <span className={`num text-3xl font-semibold tracking-tight ${STATE_CLS[r.state] ?? ""}`}>{Math.round(shownScore * 100) / 100}</span>
            <span className={`pb-1 text-sm font-medium ${STATE_CLS[r.state] ?? ""}`}>{r.label}</span>
            <span className="pb-1 text-[11px] text-muted-foreground">/100</span>
          </div>
        </div>
        <Button size="sm" variant="outline" onClick={onRefresh} disabled={loading}>
          {loading ? "刷新中…" : "刷新"}
        </Button>
      </div>

      <div className="lg:grid lg:grid-cols-[1.15fr_1fr] lg:gap-x-8">
        <div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-secondary">
            <div className={`anim-grow h-full rounded-full ${r.gated ? "bg-emerald-500/70" : "bg-red-500/70"}`}
              style={{ "--w": `${Math.max(2, Math.min(100, r.score))}%` } as CSSProperties} />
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
        </div>

        <div className="lg:border-l lg:border-border lg:pl-8">
          <p className="mt-3 text-[10px] text-muted-foreground lg:mt-0">宽基指数趋势明细</p>
          <div className="mt-1 space-y-1.5">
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
      </div>
    </div>
  );
}

function IndustryRow({ x }: { x: IndustryBreadth }) {
  if (!x.ok) {
    return (
      <div className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2">
        <span className="w-16 shrink-0 truncate text-sm font-medium">{x.name}</span>
        <span className="ml-auto text-[11px] text-muted-foreground">取数失败</span>
      </div>
    );
  }
  const has5 = (x.hist_days ?? 0) >= 2 && x.avg5 != null;
  return (
    <div className="card-lift rounded-lg border border-border bg-card px-3 py-2">
      <div className="flex items-center gap-2">
        <span className="w-16 shrink-0 truncate text-sm font-medium" title={x.name}>{x.name}</span>
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-secondary">
          <div className={`anim-grow h-full rounded-full ${bwBarCls(x.score)}`} style={{ "--w": bwWidth(x.advRatio) } as CSSProperties} />
        </div>
        <span className="num w-10 shrink-0 text-right text-[11px] text-muted-foreground">
          {x.advRatio == null ? "--" : `${fmtNum(x.advRatio, 1)}%`}
        </span>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-muted-foreground">
        <span className="num">涨{x.adv ?? 0}/跌{x.dec ?? 0}</span>
        <span className={`num ${clsOf(x.medChg)}`}>中位 {fmtPct(x.medChg)}</span>
        <ZoneChip zone={x.zone} label={x.label} />
        {(x.limitUp ?? 0) > 0 && <span className="num up">涨停 {x.limitUp}</span>}
        {(x.limitDown ?? 0) > 0 && <span className="num down">跌停 {x.limitDown}</span>}
        {has5 && (
          <span className="num">
            5日 {fmtNum(x.avg5, 1)}% <span className={clsOf(x.chg5)}>{signedNum(x.chg5)}pct</span>
          </span>
        )}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-1.5">
        <SentChip s={x.sentiment} />
        <CrowdChip c={x.crowding} />
        <span className="num text-[10px] text-muted-foreground" title="该行业成交额占全市场比重，拥挤度的原料">
          占成交 {x.sharePct == null ? "--" : `${fmtNum(x.sharePct, 2)}%`}
        </span>
      </div>
    </div>
  );
}

type BreadthSort = "width" | "sentiment" | "crowding";
const BREADTH_SORTS: [BreadthSort, string][] = [["width", "宽度"], ["sentiment", "情绪"], ["crowding", "拥挤"]];

function BreadthCard({ bw }: { bw?: BreadthData | null }) {
  const [filter, setFilter] = useState<BreadthFilter>("all");
  const [sort, setSort] = useState<BreadthSort>("width");
  const [expanded, setExpanded] = useState(false);
  const m = bw?.market ?? null;
  // 失败态（含整段缺失）：只留一张虚线小卡，绝不抛错、不留空白，页面其它部分不受影响
  if (!bw || bw.ok === false || !m) {
    return (
      <div className="rounded-lg border border-dashed border-border px-3 py-3 text-center text-xs text-muted-foreground">
        行业宽度暂不可用（行情源取数失败），趋势判定与板块分析不受影响
      </div>
    );
  }
  const industries = bw.industries ?? [];
  const total = bw.universe?.industries ?? industries.length;
  const okCount = bw.universe?.industries_ok ?? industries.filter((x) => x.ok).length;
  const list = industries
    .filter((x) => bwHit(x.score, filter))
    .sort((a, b) => {
      if (sort === "sentiment") return (b.sentiment?.score ?? -1) - (a.sentiment?.score ?? -1);
      if (sort === "crowding") return (b.crowding?.score ?? -1) - (a.crowding?.score ?? -1);
      // 默认按上涨占比（条长）降序，同宽时按宽度分兜底——排序与条形长度一致
      return (b.advRatio ?? -1) - (a.advRatio ?? -1) || (b.score ?? -1) - (a.score ?? -1);
    });
  const sortLabel = BREADTH_SORTS.find(([k]) => k === sort)?.[1] ?? "宽度";
  const crowdBasis = bw.universe?.crowding_basis ?? "none";
  const crowdDays = bw.universe?.crowding_hist_days ?? 0;
  const crowdMinHist = bw.universe?.crowding_min_hist ?? 8;
  const shown = expanded ? list : list.slice(0, BREADTH_ROW_LIMIT);
  const dist = m.distribution ?? { wide: 0, lean_wide: 0, neutral: 0, lean_narrow: 0, narrow: 0 };
  const histReady = (m.hist_days ?? 0) >= 2 && m.avg5 != null;
  const zoneStyle = ZONE_STYLE[m.zone ?? "unknown"] ?? ZONE_STYLE.unknown;
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">行业宽度 · 申万一级</span> · {bw.as_of ?? "--"}
          {bw.cached ? "（缓存）" : ""}
        </p>
        <p className="shrink-0 text-right text-[10px] leading-tight text-muted-foreground">
          有效 {okCount}/{total} 行业<br />{fmtNum(m.count, 0)} 只有效个股
        </p>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
        <span className="num rounded bg-secondary px-1.5 py-0.5">
          <span className="up">上涨 {m.adv}</span>
          <span className="text-muted-foreground"> / </span>
          <span className="down">下跌 {m.dec}</span>
          <span className="text-muted-foreground"> / 平 {m.flat}</span>
        </span>
        <span className={`num rounded px-1.5 py-0.5 ${zoneStyle.cls}`}>
          宽度分 {fmtNum(m.score, 1)} {m.label}
        </span>
        <span className="num rounded bg-secondary px-1.5 py-0.5 text-muted-foreground">
          <span className="up">涨停 {m.limitUp}</span> <span className="down">跌停 {m.limitDown}</span>
        </span>
        <SentChip s={m.sentiment} />
      </div>

      <div className="relative mt-3 h-2 overflow-hidden rounded-full bg-secondary">
        <div className={`anim-grow h-full rounded-full ${bwBarCls(m.score)}`} style={{ "--w": bwWidth(m.advRatio) } as CSSProperties} />
        <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-foreground/40" aria-hidden />
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-x-3 text-[10px] text-muted-foreground">
        <span className="num">上涨占比 {fmtNum(m.advRatio, 1)}%</span>
        <span className={`num ${clsOf(m.medChg)}`}>中位 {fmtPct(m.medChg)}</span>
        <span className="num">成交 {fmtNum(m.amount, 2)} 亿</span>
      </div>

      <p className="num mt-1.5 text-[10px] text-muted-foreground">
        分布：<span className="up">宽 {dist.wide}</span>
        {" · "}<span className="up">偏宽 {dist.lean_wide}</span>
        {" · "}中性 {dist.neutral}
        {" · "}<span className="down">偏窄 {dist.lean_narrow}</span>
        {" · "}<span className="down">极窄 {dist.narrow}</span>
      </p>

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {BREADTH_FILTERS.map(([k, label]) => (
          <button key={k} onClick={() => setFilter(k)}
            className={`rounded px-2 py-1 text-[11px] transition-colors ${filter === k ? "bg-primary/15 font-medium text-primary" : "bg-secondary/60 text-muted-foreground"}`}>
            {label}
          </button>
        ))}
        <span className="ml-1 text-[10px] text-muted-foreground">排序</span>
        {BREADTH_SORTS.map(([k, label]) => (
          <button key={k} onClick={() => setSort(k)}
            className={`rounded px-2 py-1 text-[11px] transition-colors ${sort === k ? "bg-primary/15 font-medium text-primary" : "bg-secondary/60 text-muted-foreground"}`}>
            {label}
          </button>
        ))}
      </div>

      <div className="mt-2 space-y-1.5">
        {list.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-3 text-center text-[11px] text-muted-foreground">
            {filter === "all" ? "行业明细暂不可用" : "当前筛选下没有行业"}
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-1.5 lg:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
            {shown.map((x) => <IndustryRow key={x.code} x={x} />)}
          </div>
        )}
      </div>

      <div className="mt-2 flex items-center justify-between gap-2">
        <span className="text-[10px] text-muted-foreground">
          共 {total} 个行业{filter === "all" ? "" : `（筛选 ${list.length}）`} · 按{sortLabel}降序
        </span>
        {list.length > BREADTH_ROW_LIMIT && (
          <button onClick={() => setExpanded((v) => !v)}
            className="shrink-0 rounded bg-secondary/60 px-2 py-1 text-[11px] text-muted-foreground">
            {expanded ? "收起" : `展开全部 ${list.length}`}
          </button>
        )}
      </div>

      <p className="mt-2 text-[10px] leading-relaxed text-muted-foreground">
        宽度分 = 60% 上涨占比 + 25% 中位涨幅 + 15% 强弱分化 · 强势（≥+3%）{fmtNum(m.strongPct, 1)}% /
        弱势（≤−3%）{fmtNum(m.weakPct, 1)}% · 剔除无行情 {m.noquote} 只
      </p>
      <p className="num mt-1 text-[10px] text-muted-foreground">
        {histReady
          ? `5 日均宽 ${fmtNum(m.avg5, 1)}%（当日 ${signedNum(m.chg5)}pct）`
          : "5 日变化样本累积中：需连续 2 个交易日快照，明日再看"}
      </p>
      <p className="num mt-1 text-[10px] leading-relaxed text-muted-foreground">
        情绪度 = 45% 涨跌停净家数 + 35% 强势/弱势差 + 20% 龙头带动（均值涨幅 − 中位涨幅），
        五档：亢奋 ≥70 / 偏暖 58–70 / 中性 45–58 / 偏冷 30–45 / 冰冷 &lt;30；与宽度分互补（宽度看参与面，情绪看极值）。
      </p>
      <p className="num mt-1 text-[10px] leading-relaxed text-muted-foreground">
        拥挤度 = 行业成交额占全市场比重的位置，五档：极度拥挤 ≥80 / 拥挤 65–80 / 正常 45–65 / 冷清 30–45 / 极度冷清 &lt;30。
        {crowdBasis === "hist"
          ? `当前口径：相对该行业自身近 ${crowdDays} 个交易日成交额占比的 z 分位（每 σ 15 分）。`
          : `当前口径：自身历史仅 ${crowdDays} 天（需 ${crowdMinHist} 天），先用 31 个行业之间的横向分位兜底 —— 它只说明「今天谁更挤」，不能说「比它自己平时更挤」。`}
      </p>
      <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
        板块宽度按申万一级行业映射（半导体⊂科技、白酒⊂消费、医药=医疗），板块之间不可相加，全市场口径请看上方汇总。
      </p>
    </div>
  );
}

function SectorRow({ s }: { s: SectorTrend }) {
  const digits = s.code.startsWith("sh000") || s.code.startsWith("sz399") ? 2 : 3;
  const turn = s.turn;
  return (
    <div className={`card-lift rounded-lg border px-3 py-2.5 ${turn?.recent ? "border-amber-500/40 bg-amber-500/5" : "border-border bg-card"}`}>
      <div className="flex items-center gap-2">
        <span className="text-sm font-medium">{s.name}</span>
        <span className="rounded bg-secondary px-1 py-0.5 text-[10px] text-muted-foreground">{s.group}</span>
        <TrendChip trend={s.trend} />
        {s.bw?.advRatio != null && (
          <span className={`num shrink-0 rounded px-1.5 py-0.5 text-[10px] ${bwChipCls(s.bw.score)}`}>
            宽度 {fmtNum(s.bw.advRatio, 1)}%
          </span>
        )}
        {s.bw?.sentiment && <SentChip s={s.bw.sentiment} />}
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
        {turn ? <>{` · 拐点依据：${turn.why}`}<span className="whitespace-nowrap">（{turn.date}）</span></> : null}
      </p>
    </div>
  );
}

function FamilyRow({ fam, open, onToggle }: { fam: EtfFlowFamily; open: boolean; onToggle: () => void }) {
  return (
    <div className="card-lift rounded-lg border border-border bg-card">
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

type MarketTab = "regime" | "breadth" | "sector" | "flow";
const MARKET_TAB_KEY = "market:sub";
const readHashSub = (): MarketTab | null => {
  const hit = /^#\/market\/([a-z]+)/.exec(window.location.hash);
  return hit && MARKET_TABS.some(([k]) => k === hit[1]) ? (hit[1] as MarketTab) : null;
};
const MARKET_TABS: [MarketTab, string][] = [
  ["regime", "趋势市"],
  ["breadth", "行业宽度"],
  ["sector", "板块趋势"],
  ["flow", "资金流"],
];

function LoadError({ msg, onRetry }: { msg: string; onRetry: () => void }) {
  return (
    <div className="rounded-lg border border-destructive/40 p-3 text-xs text-destructive">
      {msg}
      <button className="ml-1 underline" onClick={onRetry}>重试</button>
    </div>
  );
}

const Skeleton = ({ h }: { h: number }) => <div className="animate-pulse rounded-xl bg-card" style={{ height: h }} />;

export default function Market() {
  const [data, setData] = useState<EtfFlowData | null>(null);
  const [mk, setMk] = useState<MarketData | null>(null);
  const [mkLoading, setMkLoading] = useState(true);
  const [mkError, setMkError] = useState(false);
  const [flowLoading, setFlowLoading] = useState(false);
  const [flowError, setFlowError] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [secFilter, setSecFilter] = useState<"all" | "up" | "recover" | "down" | "turn">("all");
  const [tab, setTabState] = useState<MarketTab>(() => {
    const fromHash = readHashSub();
    if (fromHash) return fromHash;
    try {
      const saved = localStorage.getItem(MARKET_TAB_KEY);
      return MARKET_TABS.some(([k]) => k === saved) ? (saved as MarketTab) : "regime";
    } catch {
      return "regime";
    }
  });
  const setTab = useCallback((k: MarketTab) => {
    setTabState(k);
    try {
      localStorage.setItem(MARKET_TAB_KEY, k);
    } catch { /* 隐私模式忽略 */ }
    window.scrollTo(0, 0); // 换模块从顶部看起（主 Tab 的滚动记忆不受影响）
  }, []);

  // 子 Tab 同步进地址栏（#/market/breadth），刷新后浏览器原样带回
  useEffect(() => {
    const next = `#/market/${tab}`;
    if (window.location.hash !== next) window.history.replaceState(null, "", next);
  }, [tab]);

  // 地址栏反过来也能驱动子 Tab（手改 URL / 前进后退）
  useEffect(() => {
    const onHash = () => {
      const sub = readHashSub();
      if (sub && sub !== tab) setTabState(sub);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [tab]);
  const flowStarted = useRef(false);

  const loadMarket = useCallback(async () => {
    setMkLoading(true);
    try {
      const market = (await apiGet("market")) as unknown as MarketData;
      setMk(market);
      setMkError(false);
    } catch {
      setMkError(true);
    }
    setMkLoading(false);
  }, []);

  const loadFlow = useCallback(async () => {
    setFlowLoading(true);
    try {
      const flow = (await apiGet("etfflow", { days: "10" })) as unknown as EtfFlowData;
      setData(flow);
      setFlowError(false);
    } catch {
      setFlowError(true);
    }
    setFlowLoading(false);
  }, []);

  useEffect(() => { void loadMarket(); }, [loadMarket]);
  // 资金流只在切到「资金流」Tab 时拉一次（首屏更快）；失败由「重试」按钮再次触发，不自动打转
  useEffect(() => {
    if (tab !== "flow" || flowStarted.current) return;
    flowStarted.current = true;
    void loadFlow();
  }, [tab, loadFlow]);

  const chart = useMemo(
    () => (data?.history ?? []).map((h) => ({ ...h, md: fmtMD(h.date) })),
    [data],
  );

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
  const bwMarket = mk?.breadth?.market ?? null;

  // Tab 上的角标：一个数字就能交代这块内容的状态，省得来回切
  const badgeOf = (k: MarketTab) => {
    if (k === "regime") {
      return mk ? (
        <span className={`num ml-1 text-[10px] ${STATE_CLS[mk.regime.state] ?? ""}`}>{fmtNum(mk.regime.score, 1)}</span>
      ) : null;
    }
    if (k === "breadth") {
      return bwMarket ? (
        <span className={`num ml-1 text-[10px] ${clsOf(bwMarket.advRatio == null ? null : bwMarket.advRatio - 50)}`}>
          {fmtNum(bwMarket.advRatio, 0)}%
        </span>
      ) : null;
    }
    if (k === "sector") {
      return turnCount > 0 ? <span className="ml-1 text-[10px] text-warn">⚡{turnCount}</span> : null;
    }
    return t ? <span className={`num ml-1 text-[10px] ${clsOf(t.flow)}`}>{fmtYi(t.flow)}</span> : null;
  };

  return (
    <div className="space-y-4 pb-4">
      <div className="flex gap-1 rounded-xl border border-border bg-card p-1" role="tablist" aria-label="市场模块">
        {MARKET_TABS.map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
            className={`flex flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1.5 py-1.5 text-[11px] transition-colors sm:px-2 sm:text-xs ${tab === k ? "bg-primary/15 font-medium text-primary" : "text-muted-foreground hover:bg-secondary/60"}`}>
            {label}
            {badgeOf(k)}
          </button>
        ))}
      </div>

      {tab === "regime" && (
        mk ? <RegimeCard mk={mk} onRefresh={() => void loadMarket()} loading={mkLoading} />
          : mkError ? <LoadError msg="市场状态暂时取不到（K 线接口偶发超时）" onRetry={() => void loadMarket()} />
            : <Skeleton h={260} />
      )}

      {tab === "breadth" && (
        mk ? <BreadthCard bw={mk.breadth} />
          : mkError ? <BreadthCard bw={null} />
            : <Skeleton h={220} />
      )}

      {tab === "sector" && (
        sectors.length > 0 ? (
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
            <div className="grid grid-cols-1 gap-2 lg:grid-cols-2 2xl:grid-cols-3">
              {filteredSectors.map((x) => <SectorRow key={x.key} s={x} />)}
            </div>
            {filteredSectors.length === 0 && (
              <p className="rounded-lg border border-dashed border-border px-3 py-3 text-center text-xs text-muted-foreground">
                当前筛选下没有板块
              </p>
            )}
          </div>
        ) : mkError ? <LoadError msg="板块趋势暂时取不到（K 线接口偶发超时）" onRetry={() => void loadMarket()} />
          : mk ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-3 text-center text-xs text-muted-foreground">
              板块 K 线暂未取到（上游限流），趋势市卡片仍可用
            </p>
          ) : <Skeleton h={160} />
      )}

      {tab === "flow" && (
        !data || !t ? (
          flowError ? <LoadError msg="资金流数据取不到（交易所接口偶发超时）" onRetry={() => void loadFlow()} />
            : (
              <div className="space-y-4">
                <Skeleton h={260} />
                <p className="text-center text-xs text-muted-foreground">正在拉取上交所份额与净值（首次约 2 秒）…</p>
              </div>
            )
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
                <Button size="sm" variant="outline" onClick={() => void loadFlow()} disabled={flowLoading}>
                  {flowLoading ? "刷新中…" : "刷新"}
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
              <div className="grid grid-cols-1 gap-2 lg:grid-cols-2 2xl:grid-cols-3">
                {data.families.map((fam) => (
                  <FamilyRow key={fam.key} fam={fam} open={openKey === fam.key}
                    onToggle={() => setOpenKey(openKey === fam.key ? null : fam.key)} />
                ))}
              </div>
            </div>
          </>
        )
      )}

      <div className="rounded-lg border border-dashed border-border p-3 text-[10px] leading-relaxed text-muted-foreground lg:columns-2 lg:gap-6">
        <p>趋势市口径：3 个宽基指数趋势分（权重 55%）+ 18 个板块广度（45%），四档 ≥65 多头 / 40–65 震荡 / 25–40 偏弱 / &lt;25 空头；&lt;40 分时补仓类建议降级限流。</p>
        <p className="mt-1">板块趋势口径：MA5/20/60/120 结构 + MA60 十日斜率 + 20/60 日涨幅 + 250 日回撤，代理标的为对应行业/主题 ETF（真实可交易），不构成投资建议。</p>
        <p className="mt-1">行业宽度口径：当日涨跌家数结构（上涨家数占比 + 中位涨幅 + 强势/弱势占比），不是「站上 MA20 的均线宽度」；停牌与北交所无行情个股已剔除；分类为申万一级 31 行业。</p>
        <p className="mt-1">宽度分 = 60% 上涨占比 + 25% 中位涨幅 + 15% 强弱分化，分 5 档：宽 ≥70 / 偏宽 55–70 / 中性 45–55 / 偏窄 30–45 / 极窄 &lt;30；强势为涨幅 ≥+3%、弱势为跌幅 ≤−3%。</p>
        <p className="mt-1">行业宽度与 ETF 板块宽度都是当日截面，缓存 {mk?.breadth?.universe?.cache_ttl_min ?? 15} 分钟；5 日变化靠每日快照累积，刚上线时显示「样本累积中」。</p>
        <p className="mt-1">行业情绪度：45% 涨跌停净家数（涨停减跌停占行业家数）+ 35% 强弱差（≥+3% 占比减 ≤−3% 占比）+ 20% 龙头带动（均值涨幅减中位涨幅），0–100；它衡量今天这个行业「有多亢奋」，不预测明天。</p>
        <p className="mt-1">行业拥挤度：行业成交额占全市场比重，相对自身近 {mk?.breadth?.universe?.crowding_hist_days ?? 0} 个交易日的 z 分位（每 σ 15 分，至少 {mk?.breadth?.universe?.crowding_min_hist ?? 8} 天历史）；历史不足时退化成 31 个行业的横向分位并明确标注。拥挤只说明「钱是不是都挤在这里」，不代表要跌 —— 极端拥挤之后既可能继续涨也可能踩踏，需配合趋势与宽度一起看。</p>
        {data ? (
          <>
            <p className="mt-1">资金流口径：净申赎 =（当日总份额 − 上一交易日总份额）× 当日净值，与集思录/东财「ETF 资金流」一致；上涨日为红、净流出为绿。</p>
            <p className="mt-1">数据：{data.meta.source}；覆盖 {data.meta.covered}。</p>
            <p className="mt-1">{data.meta.uncovered}。份额与净值均为日更，页面缓存 {data.meta.cache_ttl_min} 分钟（更新于 {updated}）。</p>
          </>
        ) : null}
      </div>
    </div>
  );
}
