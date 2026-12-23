// M15 实时看盘：搜索标的 / 四大指数一键切换 / 板块快捷入口 / 分钟 K 线 + 成交量 / 1·5·10 分钟方向评分
//
// 界面口径（必须与后端一致，别把评分说成预测）：
// - 方向评分是公开量价的启发式打分，概率是「信心刻度」而非回测胜率；
// - 支撑/压力来自分钟分形、布林带、日内均价、前高前低；
// - 盘中每 15 秒自动刷新（后端也有 15 秒缓存），收盘后 5 分钟缓存；
// - 只是建议，不自动下单，不构成投资建议。
// - 图上会标三样东西：支撑/压力（细虚线）、日内 T 点（粗虚线 + 右列价签）、我自己的买卖点
//   （买 ▲ / 卖 ▼，来自 trades；有买入记录的还会画一条买入均价虚线）。
// - 「分时」= 当天 1 分钟收盘价连成的折线：画当日均价（VWAP）+ 昨收基准虚线 + 现价上下的压力/支撑
//   （量价启发式位置，不是必到点）；分时只画当天，非交易日 / 盘前就是空的，不编数据。
// - K 线可缩放：按住滚轮上/下拖、Ctrl+滚轮、或右上角 ＋/－。
// - 搜索结果右侧的 ☆ 可以把 ETF / 股票加进「自选」（= 信号页买卖点监测范围），看盘顶部也会显示自选 chip。
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { toast } from "sonner";
import { apiGet, apiPost } from "../api";
import { CandleChart, type ChartMarker } from "@/components/CandleChart";
import { Button } from "@/components/ui/button";
import { fmtNum, fmtPct } from "../shared";
import { useCountUp } from "../motion";
import type {
  PositionView, TGuard, WatchData, WatchHorizon, WatchPlan, WatchPlanPlay, WatchReview, WatchReviewTone,
  WatchSearchResult, WatchShape, WatchSignalAlert, WatchSignals, WatchTPoint, WatchTPoints, WatchlistEntry,
} from "../types";

const SCALES = [
  { value: 1, label: "分时" },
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
// 分时一天就 240 根（09:30–11:30 + 13:00–15:00），整段画出来才像分时
const DISPLAY_COUNT: Record<number, number> = { 1: 240, 5: 120, 15: 96, 30: 96, 60: 80, 240: 120 };

const CODE_KEY = "watch:code";
const SCALE_KEY = "watch:scale";
const NOTIFY_KEY = "watch:alert-toast"; // 「播报提醒」开关（只是页面内提示，不推送）
const CARD_TAB_KEY = "watch:card-tab"; // K 线下方几块内容记住上次看的那块

type CardTabKey = "signal" | "review" | "forecast" | "tpoint" | "shape";
type CardTabMeta = { key: CardTabKey; label: string; badge: string | null; tone: string; show: boolean };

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
// 历史形态：带符号百分比 + 涨跌色（null / 缺数据一律 -- 灰）
const signedPct = (v: number | null | undefined) =>
  v == null ? "--" : `${v > 0 ? "+" : ""}${v.toFixed(2)}%`;
const pctTone = (v: number | null | undefined) =>
  v == null ? "text-muted-foreground" : v > 0 ? "text-up" : v < 0 ? "text-down" : "text-muted-foreground";
// 区间端点可能比报价多一位（0.4277），小数位按数值本身的最大精度取
const decimalsOf = (v: number, base: number) => {
  const s = String(v);
  const d = s.includes(".") ? s.split(".")[1].length : 0;
  return Math.min(4, Math.max(base, d));
};

// 时间戳三种写法都认：ISO「2026-12-04T09:35:00+08:00」/「2026-12-04 09:35:12」/ 已经是「09:35」
const hhmm = (t: string | null | undefined) => {
  if (!t) return "";
  const s = String(t);
  const i = s.includes("T") ? s.indexOf("T") : s.indexOf(" ");
  const clock = i >= 0 ? s.slice(i + 1, i + 6) : s.slice(0, 5);
  return /^\d{2}:\d{2}$/.test(clock) ? clock : "";
};

const T_STATE_TEXT: Record<string, string> = {
  touched: "今日已触及",
  near: "临近",
  wait: "等价格过来",
};

function TPointBox({ p, side, decimals, paused = false, segHit, segAt }: {
  p: WatchTPoint; side: "low" | "high"; decimals: number; paused?: boolean;
  /** 这一档生效期内第一次触及的时间（null = 这一档还没到）；undefined = 没有 pin，走老逻辑 */
  segHit?: string | null;
  /** 这一档起算时间 HH:mm（有 pin.seg 才传） */
  segAt?: string;
}) {
  const isLow = side === "low";
  const tone = isLow ? "text-down" : "text-up";
  // 有 pin.seg 就按「这一档自己的生效期」说触及；没有就完全保持原来的 p.state 文案
  const segMode = segAt !== undefined;
  const segBadge = !segMode ? null : segHit ? `${hhmm(segHit)} 已触及` : "这一档还没到";
  const badgeCls = paused
    ? "bg-red-500/10 text-red-500"
    : segMode
      ? (segHit ? `${tone}` : "bg-secondary text-muted-foreground")
      : p.state === "wait" ? "bg-secondary text-muted-foreground" : `${tone}`;
  const badgeText = paused ? "低吸已暂停" : (segBadge ?? T_STATE_TEXT[p.state] ?? p.state);
  const ring = paused
    ? "border-border bg-secondary/20 opacity-60"
    : p.state === "touched"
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
        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${badgeCls}`}>{badgeText}</span>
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
      {/* 两个事实都写出来：今天早些时候确实摸到过，但那一档是后来才起算的 */}
      {segMode && !segHit && p.state === "touched" && (
        <div className="mt-0.5 text-[10px] leading-snug text-muted-foreground">
          今天早些时候摸到过（这一档 {segAt} 才起算）
        </div>
      )}
      {p.basis && <div className="mt-1 text-[10px] leading-snug text-muted-foreground">{p.basis}</div>}
      {paused && <div className="mt-1 text-[10px] leading-snug text-muted-foreground">这个价位先别买 —— 见上方「今天为什么暂停低吸」</div>}
    </div>
  );
}

function TGuardBanner({ guard }: { guard: TGuard | null | undefined }) {
  if (!guard || guard.level === "ok") return null;
  const pause = guard.level === "pause";
  return (
    <div className={`mb-2 rounded-lg border p-2.5 ${pause ? "border-red-500/40 bg-red-500/[0.06]" : "border-amber-500/40 bg-amber-500/[0.06]"}`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${pause ? "bg-red-500/15 text-red-500" : "bg-amber-500/15 text-amber-600"}`}>
          {pause ? "暂停低吸" : "低吸谨慎"}
        </span>
        <span className="text-[11px] font-medium">{guard.headline}</span>
        {guard.marketPct != null && (
          <span className={`num text-[10px] ${guard.marketPct < 0 ? "text-down" : "text-up"}`}>上证 {guard.marketPct > 0 ? "+" : ""}{guard.marketPct}%</span>
        )}
      </div>
      <ul className="mt-1 space-y-0.5">
        {guard.reasons.map((r) => (
          <li key={r.key} className="flex gap-1.5 text-[10px] leading-relaxed text-muted-foreground">
            <i className={`mt-1.5 size-1 shrink-0 rounded-full ${r.level === "pause" ? "bg-red-500" : "bg-amber-500"}`} />
            <span>{r.text}</span>
          </li>
        ))}
      </ul>
      <p className="mt-1 text-[10px] leading-relaxed">{guard.advice}</p>
    </div>
  );
}

// T 点标题跟着选中周期走：日线是「波段 T 点」，分钟档写清是按几 分钟结构算的
function tpTitle(period?: { scale: number; label: string } | null) {
  if (!period) return "日内 T 点（低吸 / 高抛）";
  return period.scale >= 240 ? "波段 T 点（日线结构 · 低吸 / 高抛）" : `日内 T 点（${period.label} · 低吸 / 高抛）`;
}

function TPointsCard({ tp, price, decimals, guard }: {
  tp: WatchTPoints | null; price: number | null; decimals: number; guard?: TGuard | null;
}) {
  if (!tp) return null;
  if (!tp.ok) {
    return (
      <div className="anim-rise d2 rounded-xl border border-border bg-card p-3 lg:p-4">
        <h3 className="text-sm font-medium">{tpTitle(tp.period)}</h3>
        <p className="mt-1 text-[11px] text-muted-foreground">{tp.reason ?? "样本不足，算不出 T 点"}</p>
      </div>
    );
  }
  // 档位锚定：pin 缺失（老缓存回包 / 场外基金）就三行提示都不渲染，其它保持原样
  const pin = tp.pin ?? null;
  // 当前这一档（从锁定/重算那一刻起算）：触及只看它生效之后的走势
  const seg = pin?.seg ?? null;
  const segAt = seg ? hhmm(seg.at) : "";
  // 重算留痕：一条一行小字，形如「09:35 低吸 1492.44 → 10:02 1466.50」（只列低吸这一侧）
  const pinRevised = (() => {
    if (!pin || pin.status !== "revised" || !pin.revision) return null;
    const hs = [...(pin.history ?? [])].sort((a, b) => (a.at < b.at ? -1 : 1));
    const lines = hs.map((h, i) => {
      const toLow = h.to?.low ?? null;
      const fromLow = h.from?.low ?? null;
      if (fromLow == null) return `${hhmm(h.at)} 低吸 ${nf(toLow, decimals)}`;
      // 旧价位是什么时候立的：上一条重算的时间，第一条就用今天的锁定时间
      const prevAt = i > 0 ? hs[i - 1].at : pin.lockedAt;
      const fromTime = hhmm(prevAt);
      return fromTime
        ? `${fromTime} 低吸 ${nf(fromLow, decimals)} → ${hhmm(h.at)} ${nf(toLow, decimals)}`
        : `${hhmm(h.at)} 低吸 ${nf(fromLow, decimals)} → ${nf(toLow, decimals)}`;
    });
    return lines.length > 0 ? lines : null;
  })();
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
      <TGuardBanner guard={guard} />
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{tpTitle(tp.period)}</h3>
        <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
          <span className="rounded-full border border-border bg-secondary/40 px-2 py-0.5 text-muted-foreground">
            理论价差 <span className="num text-foreground">{tp.spreadPct.toFixed(2)}%</span>
            <span className="num"> · 约 {tp.costRatio.toFixed(1)} 倍双边成本{tp.costBasis ? "（ETF 代理）" : ""}</span>
          </span>
          <span className={`rounded-full border px-2 py-0.5 ${gradeTone}`}>{gradeText}</span>
          {!tp.tradeable && <span className="rounded-full border border-border px-2 py-0.5 text-muted-foreground">指数仅作参考</span>}
        </div>
      </div>

      {/* 档位锚定说明：给「为什么刷新几次价位都不动」一个明确的说法 */}
      {pin && (
        <div className="mb-2 space-y-1">
          {pin.giveUp && (
            <div className="rounded border border-red-500/30 bg-red-500/10 px-2.5 py-1.5 text-[11px] text-up">
              今天低吸档已经被跌破 {pin.breaks} 次 —— 这是单边下跌，不是震荡，做 T 的环境不成立，今天别接。
            </div>
          )}
          {pinRevised && (
            <div className="rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-warn">
              档位刚重算：{pin.revision?.reason}
              <span className="mt-0.5 block text-[10px] leading-relaxed text-muted-foreground">
                {pinRevised.join(" · ")}
              </span>
            </div>
          )}
          {(!pin.revision && pin.status !== "new") && (
            <p className="text-[11px] text-muted-foreground">
              {pin.status === "locked" && pin.lockedAt
                ? `档位 ${hhmm(pin.lockedAt)} 锁定 · 不随现价漂移`
                : "档位今天已锁定 · 不随现价漂移"}
            </p>
          )}
          {pin.status === "new" && (
            <p className="text-[11px] text-muted-foreground">今天档位刚锁定（随时刷新都不会再往下挪）</p>
          )}
          {/* 起算口径：这一档的「触及」只算它生效之后的走势（status=new 时上面那句已经说了，不重复） */}
          {segAt && pin.status !== "new" && (
            <p className="text-[10px] leading-relaxed text-muted-foreground">
              这一档从 {segAt} 起算，触及只算起算之后的走势
            </p>
          )}
          {/* 上一档（被重算替换掉的）：价位和「最后有没有被摸到」都留着，能回看 */}
          {pin.prev && (
            <div className="rounded-lg border border-border bg-secondary/30 p-2">
              <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
                <span>
                  上一档（<span className="num">{hhmm(pin.prev.at) || "--"}</span>
                  {hhmm(pin.prev.revisedAt) ? (
                    <>–<span className="num">{hhmm(pin.prev.revisedAt)}</span>）</>
                  ) : " 起）"}
                </span>
                <span className="text-[10px]">已重算</span>
              </div>
              <div className="mt-0.5 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[11px]">
                <span className="whitespace-nowrap">
                  <span className="text-muted-foreground">低吸 </span>
                  <span className="num">{nf(pin.prev.low, decimals)}</span>
                  <span className="text-muted-foreground">
                    {" · "}{pin.prev.hitLowAt ? `${hhmm(pin.prev.hitLowAt)} 触及` : "没到"}
                  </span>
                </span>
                <span className="whitespace-nowrap">
                  <span className="text-muted-foreground">高抛 </span>
                  <span className="num">{nf(pin.prev.high, decimals)}</span>
                  <span className="text-muted-foreground">
                    {" · "}{pin.prev.hitHighAt ? `${hhmm(pin.prev.hitHighAt)} 触及` : "没到"}
                  </span>
                </span>
              </div>
              <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground line-clamp-2">
                重算原因：{pin.prev.reason}
              </p>
            </div>
          )}
        </div>
      )}

      <div className="grid gap-2 sm:grid-cols-2">
        <TPointBox p={tp.low} side="low" decimals={decimals} paused={guard?.buyAllowed === false}
          segAt={segAt || undefined} segHit={seg ? seg.hitLowAt ?? null : undefined} />
        <TPointBox p={tp.high} side="high" decimals={decimals}
          segAt={segAt || undefined} segHit={seg ? seg.hitHighAt ?? null : undefined} />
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
        <span className="mr-1 rounded bg-primary/10 px-1 py-0.5 text-[10px] text-primary">
          建议{guard?.buyAllowed === false ? "（低吸已暂停）" : ""}
        </span>
        {tp.advice}
        {guard?.buyAllowed === false && (
          <span className="text-muted-foreground"> —— 低吸这一侧今天先不做，别等接回了；闸门解除（量能回来、抛压减轻、大盘转稳）再看。</span>
        )}
      </p>
      <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">{tp.note}</p>
    </div>
  );
}

// 复盘：把今天怎么开的、收在哪儿、量放没放、站没站上均线读成一段人话。
// tone 与涨跌色同一套（偏强=红、偏弱=绿、震荡=灰）；points / flags / note 的文案全部来自后端。
const REVIEW_TONE: Record<WatchReviewTone, string> = {
  up: "bg-red-500/15 text-up",
  down: "bg-emerald-500/15 text-down",
  flat: "bg-secondary text-muted-foreground",
};

function ReviewCard({ review, decimals }: { review: WatchReview; decimals: number }) {
  const s = review.stats;
  const pctCell = (v: number | null, signed = true) =>
    v == null ? "--" : `${signed && v > 0 ? "+" : ""}${v.toFixed(2)}%`;
  const chgTone = (v: number | null) => (v == null ? "" : v > 0 ? "text-up" : v < 0 ? "text-down" : "");
  // 连涨 / 连跌只显示当天占那边，两边都是 0 就是走平（场外基金没有天数，一律 --）
  const streak = s.upDays != null && s.upDays > 0
    ? { text: `连涨 ${s.upDays} 天`, cls: "text-up" }
    : s.downDays != null && s.downDays > 0
      ? { text: `连跌 ${s.downDays} 天`, cls: "text-down" }
      : (s.upDays === 0 && s.downDays === 0 ? { text: "走平", cls: "" } : { text: "--", cls: "" });
  // 网格照常铺满：场外基金没有盘中高低 / 量比，那些格子自己显示 --
  const cells: { label: string; value: string; cls?: string }[] = [
    { label: "今开", value: nf(s.open, decimals) },
    { label: "最高", value: nf(s.high, decimals) },
    { label: "最低", value: nf(s.low, decimals) },
    { label: "收盘", value: nf(s.close, decimals) },
    { label: "涨跌", value: pctCell(s.chgPct), cls: chgTone(s.chgPct) },
    { label: "振幅", value: pctCell(s.amplitudePct, false) },
    { label: "收盘位置", value: s.closePos == null ? "--" : `${Math.round(s.closePos)}%` },
    { label: "量比", value: nf(s.volRatio, 2) },
    { label: "成交额", value: s.amountYi == null ? "--" : `${nf(s.amountYi, 2)} 亿` },
    {
      label: "主力净额",
      value: s.mainNetYi == null ? "--" : `${s.mainNetYi > 0 ? "+" : ""}${nf(s.mainNetYi, 2)} 亿`,
      cls: chgTone(s.mainNetYi),
    },
    { label: "距 MA20", value: pctCell(s.ma20GapPct), cls: chgTone(s.ma20GapPct) },
    { label: "距 MA60", value: pctCell(s.ma60GapPct), cls: chgTone(s.ma60GapPct) },
    { label: "距 60 日高点", value: pctCell(s.high60GapPct), cls: chgTone(s.high60GapPct) },
    { label: "连涨(跌)天数", value: streak.text, cls: streak.cls },
  ];
  return (
    <div className="anim-rise d2 rounded-xl border border-border bg-card p-3 lg:p-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">复盘 · 今天怎么走的</h3>
        <span className="rounded-full border border-border bg-secondary/40 px-2 py-0.5 text-[10px] text-muted-foreground">
          按今日行情推算 · 不是预测
        </span>
      </div>

      <div className="flex flex-wrap items-start gap-2">
        <span className={`shrink-0 rounded px-2 py-0.5 text-[11px] font-medium ${REVIEW_TONE[review.tone] ?? REVIEW_TONE.flat}`}>
          {review.verdict}
        </span>
        <span className="min-w-0 flex-1 text-[13px] leading-relaxed">{review.headline}</span>
      </div>

      {review.flags.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {review.flags.map((f, i) => (
            <span key={`${i}-${f.label}`} className={`rounded-full px-2 py-0.5 text-[10px] ${REVIEW_TONE[f.tone] ?? REVIEW_TONE.flat}`}>
              {f.label}
            </span>
          ))}
        </div>
      )}

      <div className="mt-2 grid grid-cols-3 gap-1.5 sm:grid-cols-4">
        {cells.map((c) => (
          <div key={c.label} className="min-w-0 rounded-lg border border-border bg-secondary/30 px-2 py-1">
            <p className="truncate text-[10px] text-muted-foreground">{c.label}</p>
            <p className={`num text-[11px] font-medium ${c.cls ?? ""}`}>{c.value}</p>
          </div>
        ))}
      </div>

      {review.intraday && (
        <p className="num mt-1.5 text-[10px] text-muted-foreground">
          上午 {pctCell(review.intraday.amPct)} · 下午 {pctCell(review.intraday.pmPct)} · 尾盘 {pctCell(review.intraday.tailPct)}
          {review.intraday.tailLabel ? `（${review.intraday.tailLabel}）` : ""}
        </p>
      )}

      <ul className="mt-2 space-y-1">
        {review.points.map((p, i) => (
          <li key={`${i}-${p}`} className="flex gap-1.5 text-[11px] leading-relaxed">
            <i className="mt-1.5 size-1 shrink-0 rounded-full bg-primary/60" />
            <span className="text-muted-foreground">{p}</span>
          </li>
        ))}
      </ul>

      <p className="mt-1.5 text-[10px] leading-relaxed text-muted-foreground">{review.note}</p>
    </div>
  );
}

// ---- 历史形态（M37）----
// 拿最近 20 个交易日的收盘走势，去日线历史里找相似的走法，再看它们后来怎么走。
// 只是对历史相似段后续走势的统计，不代表这次会重演；文案与数字全部来自后端 shape。
const SHAPE_HORIZONS: { key: "d5" | "d10" | "d20"; label: string }[] = [
  { key: "d5", label: "之后 5 个交易日" },
  { key: "d10", label: "之后 10 个交易日" },
  { key: "d20", label: "之后 20 个交易日" },
];

// 手写小图：形态段实线（主色）+ 之后段虚线（琥珀）；refPath = 当前形态的淡灰底图。
// 当前形态与匹配形态共用主 path 的 x 轴比例：refPath 末点（下标 len-1）正好叠在形态末点上，
// 主 path 多出来的「之后」点只向右延伸；y 轴按 path + refPath 全体数值统一缩放。
function ShapeSpark({ path, split = path.length, refPath = null, width = 120, height = 32 }: {
  path: number[]; split?: number; refPath?: number[] | null; width?: number; height?: number;
}) {
  if (path.length < 2) return null;
  const all = refPath && refPath.length > 1 ? [...path, ...refPath] : path;
  let min = Math.min(...all);
  let max = Math.max(...all);
  if (max - min < 0.01) { min -= 1; max += 1; } else { min -= 1.5; max += 1.5; }
  const x = (i: number) => (i / (path.length - 1)) * (width - 2) + 1;
  const y = (v: number) => height - ((v - min) / (max - min)) * height;
  const points = (arr: number[], from: number, to: number) =>
    arr.slice(from, to).map((v, k) => `${x(from + k).toFixed(2)},${y(v).toFixed(2)}`).join(" ");
  const shapeEnd = Math.min(Math.max(split, 1), path.length);
  const shapePts = points(path, 0, shapeEnd);
  const afterPts = path.length > shapeEnd ? points(path, shapeEnd - 1, path.length) : "";
  const refPts = refPath && refPath.length > 1 ? points(refPath, 0, Math.min(refPath.length, path.length)) : "";
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="shrink-0" style={{ width, height }} aria-hidden="true">
      <line x1={1} x2={width - 1} y1={y(100)} y2={y(100)} stroke="var(--border)" strokeDasharray="2 2" />
      {refPts && (
        <polyline points={refPts} fill="none" stroke="var(--muted-foreground)" strokeOpacity={0.35}
          strokeWidth={1} strokeLinejoin="round" strokeLinecap="round" />
      )}
      <polyline points={shapePts} fill="none" stroke="var(--primary)" strokeWidth={1.4}
        strokeLinejoin="round" strokeLinecap="round" />
      {afterPts && (
        <polyline points={afterPts} fill="none" stroke="#f59e0b" strokeWidth={1.4} strokeDasharray="3 2"
          strokeLinejoin="round" strokeLinecap="round" />
      )}
    </svg>
  );
}

function ShapeCard({ shape, scale }: { shape: WatchShape; scale: number }) {
  const matches = shape.matches ?? [];
  const summary = shape.summary;
  return (
    <div className="anim-rise d2 rounded-xl border border-border bg-card p-3 lg:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">历史形态 · 最近 20 个交易日像以前哪一段？</h3>
        <span className="rounded-full border border-border bg-secondary/40 px-2 py-0.5 text-[10px] text-muted-foreground">
          按日线 · {shape.len} 个交易日
        </span>
      </div>
      {scale !== 240 && (
        <p className="mt-1 text-[10px] text-muted-foreground">这个页签固定按日线算，不随上面的分钟周期切换。</p>
      )}

      {shape.ok && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-secondary/30 px-2.5 py-2">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-[10px] text-muted-foreground">当前形态</span>
            <span className="num text-[11px]">{shape.from ?? "--"} → {shape.to ?? "--"}</span>
            <span className="text-[11px] text-muted-foreground">
              区间 <span className={`num font-medium ${pctTone(shape.returnPct)}`}>{signedPct(shape.returnPct)}</span>
            </span>
          </div>
          {shape.path && shape.path.length > 1 && (
            <ShapeSpark path={shape.path} width={140} height={36} />
          )}
        </div>
      )}

      {(!shape.ok || matches.length === 0) && (
        <div className="mt-2 rounded-lg border border-dashed border-border px-4 py-3 text-xs text-muted-foreground">
          {shape.reason ?? (shape.ok ? "没找到相似形态" : "样本不足")}
        </div>
      )}

      {shape.ok && matches.length > 0 && (
        <>
          {summary && (
            <>
              <p className="mt-2 text-[10px] text-muted-foreground">
                {summary.count} 段相似形态的后续表现（样本少，只能当参考）
              </p>
              <div className="mt-1.5 grid gap-2 sm:grid-cols-3">
                {SHAPE_HORIZONS.map(({ key, label }) => {
                  const h = summary[key];
                  return (
                    <div key={key} className="rounded-lg border border-border bg-secondary/30 px-2.5 py-2">
                      <p className="text-[10px] text-muted-foreground">{label}</p>
                      <div className="mt-0.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
                        <span className="num text-[11px] font-medium">
                          {h.up} 涨 {h.down} 跌{h.flat > 0 ? ` ${h.flat} 平` : ""}
                        </span>
                        <span className={`num text-[11px] font-medium ${pctTone(h.median)}`}>中位 {signedPct(h.median)}</span>
                      </div>
                      <p className="mt-0.5 text-[10px] text-muted-foreground">
                        {h.n === 0 ? "—" : `最好 ${signedPct(h.best)} · 最差 ${signedPct(h.worst)}`}
                      </p>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          <ol className="mt-3 space-y-2">
            {matches.map((m, i) => (
              <li key={`${m.start}-${m.end}-${i}`} className="rounded-lg border border-border bg-secondary/20 p-2.5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex min-w-[200px] flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="num text-[11px] text-muted-foreground">#{m.rank}</span>
                    <span className="num text-xs font-medium">{m.start} → {m.end}</span>
                    <span className="num text-[11px] font-medium">相似度 {m.corr.toFixed(2)}</span>
                    <span className="rounded bg-primary/10 px-1 py-0.5 text-[9px] text-primary">{m.label}</span>
                    <span className={`num text-[11px] ${pctTone(m.rangePct)}`}>区间 {signedPct(m.rangePct)}</span>
                  </div>
                  <ShapeSpark path={m.path} split={shape.len} refPath={shape.path ?? null} width={120} height={32} />
                </div>
                <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[11px]">
                  {([
                    ["之后 5 日", m.fwd.d5],
                    ["之后 10 日", m.fwd.d10],
                    ["之后 20 日", m.fwd.d20],
                  ] as const).map(([label, v]) => (
                    <span key={label} className="text-muted-foreground">
                      {label} <span className={`num font-medium ${pctTone(v)}`}>{signedPct(v)}</span>
                    </span>
                  ))}
                  {(m.maxUp10 != null || m.maxDown10 != null) && (
                    <span className="text-[10px] text-muted-foreground">
                      后 10 日{m.maxUp10 != null ? `最高 ${signedPct(m.maxUp10)}` : ""}
                      {m.maxUp10 != null && m.maxDown10 != null ? " / " : ""}
                      {m.maxDown10 != null ? `最低 ${signedPct(m.maxDown10)}` : ""}
                    </span>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </>
      )}

      <p className="mt-2 text-[10px] leading-relaxed text-muted-foreground">{shape.note}</p>
    </div>
  );
}

// ---- 今日操作（M38）----
// 结论先行：先说「今天该怎么做」，再把这只票近两年 5 种打法的胜率摊开（胜率都是扣完双边成本后的）。
// 数字和文案全来自后端 plan（functions/strategy.mjs），前端只负责排版；不是预测、不保证。
const PLAN_VERDICT_TONE: Record<string, string> = {
  up: "border-primary/45 bg-primary/[0.06]",
  muted: "border-border bg-secondary/30",
};

// 行情头下面的小数据格（开/高/低/均价/量比/成交）
function QuoteStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 bg-secondary/30 px-2.5 py-1.5">
      <p className="text-[10px] text-muted-foreground">{label}</p>
      <p className="num mt-0.5 truncate text-xs font-medium">{value}</p>
    </div>
  );
}

// 胜率条：金色填充 + 中间那道 50% 小刻度（过半才算有优势）
function PlanBar({ value }: { value: number | null }) {
  const w = Math.max(0, Math.min(100, value ?? 0));
  return (
    <div className="relative h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-secondary sm:w-24">
      <div className="h-full rounded-full bg-primary/75" style={{ width: `${w}%` }} />
      <i className="absolute left-1/2 top-0 h-full w-px bg-card/80" aria-hidden="true" />
    </div>
  );
}

function PlanRow({ p, isBest }: { p: WatchPlanPlay; isBest: boolean }) {
  const wr = p.winRate ?? 0;
  const pos = (p.avgNet ?? 0) > 0;
  const good = p.enough && p.todayTrigger && pos && wr >= 52;
  return (
    <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border px-2.5 py-2 transition-colors ${
      good ? "border-primary/45 bg-primary/[0.05]" : p.todayTrigger ? "border-border bg-secondary/40" : "border-border/60 bg-secondary/15"
    }`}>
      <div className="min-w-0 flex-1 basis-[220px]">
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <span className="text-xs font-medium">{p.name}</span>
          <span className="text-[10px] text-muted-foreground">{p.rule}</span>
          {isBest && <span className="rounded bg-primary/10 px-1 py-0.5 text-[9px] leading-none text-primary">胜率最高</span>}
          {p.todayTrigger && (
            <span className={`rounded px-1 py-0.5 text-[9px] leading-none ${
              good ? "bg-primary text-primary-foreground" : "bg-secondary text-muted-foreground"
            }`}>今天触发</span>
          )}
        </div>
        {p.todayTrigger && p.todayNote && (
          <p className="mt-0.5 text-[10px] leading-relaxed text-muted-foreground">{p.todayNote}</p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <PlanBar value={p.winRate} />
        <span className="num w-[50px] text-right text-xs font-medium">{p.winRate == null ? "--" : `${p.winRate}%`}</span>
        <span className={`num w-[54px] text-right text-[11px] ${pos ? "text-up" : "text-down"}`}>{signedPct(p.avgNet)}</span>
        <span className="num w-[42px] text-right text-[10px] text-muted-foreground">{p.n} 次</span>
      </div>
    </div>
  );
}

function PlanCard({ plan, held }: { plan: WatchPlan; held: PositionView | null }) {
  if (!plan.ok) {
    return (
      <section className="anim-rise d2 rounded-xl border border-border bg-card p-3 lg:p-4">
        <h3 className="text-sm font-medium">今日操作</h3>
        <p className="mt-2 text-xs text-muted-foreground">{plan.reason ?? "样本不足，今天给不出操作参考。"}</p>
        {plan.note && <p className="mt-2 text-[10px] leading-relaxed text-muted-foreground">{plan.note}</p>}
      </section>
    );
  }
  const v = plan.verdict;
  if (!v) return null;
  const plays = [...(plan.plays ?? [])].sort((a, b) => (b.winRate ?? -1) - (a.winRate ?? -1));
  const actionable = v.key !== "none";
  const headline = actionable ? v.label : (held ? "建议持仓不动" : "建议观望");
  const best = plan.best;
  const cost = held ? Number(held.cost_price) : NaN;
  return (
    <section className="anim-rise d2 rounded-xl border border-border bg-card p-3 lg:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">今日操作</h3>
        <span className="rounded-full border border-border bg-secondary/40 px-2 py-0.5 text-[10px] text-muted-foreground">
          按这只票近两年日线回测{plan.days ? ` · ${plan.days} 个交易日` : ""}
        </span>
      </div>

      {/* 结论 */}
      <div className={`mt-2.5 rounded-xl border px-3.5 py-3 ${PLAN_VERDICT_TONE[v.tone] ?? PLAN_VERDICT_TONE.muted}`}>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className={`rounded-lg px-2.5 py-1 text-sm font-semibold ${
            actionable ? "bg-primary text-primary-foreground" : "bg-secondary text-foreground"
          }`}>{headline}</span>
          {!actionable && <span className="text-[11px] text-muted-foreground">{v.label}</span>}
          {held && (
            <span className="ml-auto text-[10px] text-muted-foreground">
              你持有 <span className="num text-foreground">{fmtNum(Number(held.quantity), 0)}</span> 份
              {Number.isFinite(cost) && cost > 0 && (
                <> · 成本 <span className="num text-foreground">{cost.toFixed(cost >= 10 ? 2 : 3)}</span></>
              )}
            </span>
          )}
        </div>
        <p className="mt-2 text-xs leading-relaxed text-foreground/85">{v.why}</p>
      </div>

      {/* 胜率最高 */}
      {best && (
        <p className="mt-2.5 text-[11px] leading-relaxed text-muted-foreground">
          近两年胜率最高：<span className="font-medium text-foreground">{best.name}</span>
          <span className="num"> {best.winRate}%</span>（{best.n} 次，平均{" "}
          <span className={`num ${best.avgNet > 0 ? "text-up" : "text-down"}`}>{signedPct(best.avgNet)}</span>）
          {!best.positive && " —— 但扣费后平均是亏的，别照做。"}
        </p>
      )}

      {/* 打法对比（按胜率从高到低） */}
      <div className="mt-2.5 space-y-1.5">
        {plays.map((p) => <PlanRow key={p.key} p={p} isBest={best?.key === p.key} />)}
      </div>

      {plan.baseline && (
        <p className="mt-2 text-[10px] leading-relaxed text-muted-foreground">
          基准（{plan.baseline.rule}）：<span className="num">{plan.baseline.winRate ?? "--"}%</span> 赚钱 · 平均{" "}
          <span className={`num ${(plan.baseline.avgNet ?? 0) > 0 ? "text-up" : "text-down"}`}>{signedPct(plan.baseline.avgNet)}</span>
          {" "}· {plan.baseline.n} 次 —— 打法要跑赢它才算真有优势。
        </p>
      )}
      {plan.note && <p className="mt-2 text-[10px] leading-relaxed text-muted-foreground">{plan.note}</p>}
    </section>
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

type TradeRow = {
  id: string;
  position_id: string;
  position_code?: string | null;
  position_name?: string;
  side: "buy" | "sell";
  price: string | number;
  quantity: string | number;
  trade_date: string;
  source?: string | null;
};

// ---- 实时播报卡片（M17）----
// 提示按「严重度」上色（红=风险、琥珀=注意、绿=偏正面、灰=中性），
// 与涨跌色（红涨绿跌）分开，避免「资金流出」被读成上涨。
const LEVEL_STYLE: Record<WatchSignalAlert["level"], { dot: string; text: string }> = {
  alert: { dot: "bg-red-500", text: "text-red-500" },
  warn: { dot: "bg-amber-500", text: "text-amber-600" },
  good: { dot: "bg-emerald-500", text: "text-emerald-600" },
  info: { dot: "bg-muted-foreground/50", text: "text-muted-foreground" },
};

const STANCE_TONE: Record<string, string> = {
  bull: "border-red-500/40 bg-red-500/10 text-up",
  bear: "border-emerald-500/40 bg-emerald-500/10 text-down",
  neutral: "border-border bg-secondary/60 text-muted-foreground",
};

// 播报去重放在模块级：页面每 15 秒刷新一次，若只在组件内用 ref，
// 组件重挂（切标的/重新渲染）后就会忘掉「已经提示过」，导致同一句话反复弹。
const toastShown = new Map<string, number>();
const TOAST_COOLDOWN_MS = 3 * 60 * 1000;

const VOL_TONE: Record<string, string> = {
  heavy_shrink: "text-amber-600",
  shrink: "text-amber-600/90",
  heavy_expand: "text-primary",
  expand: "text-primary/90",
  normal: "text-foreground",
};

function SignalsCard({ sig, notifyOn, onToggleNotify, code }: {
  sig: WatchSignals;
  notifyOn: boolean;
  onToggleNotify: () => void;
  code: string;
}) {
  // 同一条提示 3 分钟内只弹一次（页面每 15 秒刷新一次，否则会一直弹）
  useEffect(() => {
    if (!notifyOn || !sig?.alerts?.length) return;
    const now = Date.now();
    for (const a of sig.alerts) {
      if (a.level !== "alert" && a.level !== "warn") continue;
      const key = `${code}:${a.key}`;
      if (now - (toastShown.get(key) ?? 0) < TOAST_COOLDOWN_MS) continue;
      toastShown.set(key, now);
      toast(a.title, { description: a.detail, id: key, duration: 7000 });
    }
  }, [sig, notifyOn, code]);

  const vol = sig.volume;
  const flow = sig.flow;
  const buyPct = vol.buyShare != null ? Math.round(vol.buyShare * 100) : null;
  const volTitle = sig.mode === "daily" ? "今日量比" : "近 5 根 / 前 20 根";

  return (
    <div className="anim-rise d2 rounded-xl border border-border bg-card p-3 lg:p-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">实时播报 · 量能 / 资金 / 关键位</h3>
        <div className="flex items-center gap-2">
          <span className={`rounded-full border px-2 py-0.5 text-[11px] ${STANCE_TONE[sig.stance.dir] ?? STANCE_TONE.neutral}`}>
            {sig.stance.label} · {sig.stance.score > 0 ? "+" : ""}{sig.stance.score}
          </span>
          <button
            type="button"
            onClick={onToggleNotify}
            title="开启后，出现「资金撤退 / 量能异常 / 跌破支撑」这类提示会在页面右下角弹出（只在本页面，不推送微信）"
            className={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] transition-colors ${
              notifyOn ? "border-primary/40 bg-primary/10 text-primary" : "border-border text-muted-foreground hover:bg-secondary/60"
            }`}
          >
            <i className={`size-1.5 rounded-full ${notifyOn ? "bg-primary" : "bg-muted-foreground/50"}`} />
            播报提醒 {notifyOn ? "开" : "关"}
          </button>
        </div>
      </div>

      <p className="text-[13px] font-medium">{sig.stance.headline || "暂时没有异常量价"}</p>
      <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">建议：{sig.stance.advice}</p>

      <div className="mt-2.5 grid grid-cols-3 gap-2 text-[11px]">
        <div className="rounded-lg border border-border bg-secondary/30 p-2">
          <p className="text-muted-foreground">量能 · {volTitle}</p>
          <p className={`num mt-0.5 text-sm font-medium ${VOL_TONE[vol.state ?? "normal"] ?? ""}`}>
            {vol.ok ? vol.label : "数据不足"}
          </p>
          <p className="num text-muted-foreground">
            {vol.ok ? `${vol.ratio} 倍${vol.ratioBasis === "volumeRatio" ? "（已按已交易时间加权）" : ""}` : vol.reason}
          </p>
        </div>
        <div className="rounded-lg border border-border bg-secondary/30 p-2">
          <p className="text-muted-foreground">主动买盘（量价推算）</p>
          <p className={`num mt-0.5 text-sm font-medium ${buyPct == null ? "" : buyPct >= 55 ? "text-up" : buyPct <= 45 ? "text-down" : ""}`}>
            {buyPct == null ? "--" : `${buyPct}%`}
          </p>
          <p className="text-muted-foreground">{vol.buyLabel ?? "无数据"} · 近 {vol.windowBars ?? 0} 根</p>
        </div>
        <div className="rounded-lg border border-border bg-secondary/30 p-2">
          <p className="text-muted-foreground">主力资金（新浪）</p>
          <p className={`num mt-0.5 text-sm font-medium ${!flow.available ? "text-muted-foreground" : (flow.netMainYi ?? 0) >= 0 ? "text-up" : "text-down"}`}>
            {flow.available ? `${(flow.netMainYi ?? 0) > 0 ? "+" : ""}${flow.netMainYi} 亿` : "无该口径"}
          </p>
          <p className="text-muted-foreground">
            {flow.available ? `${flow.label}${flow.mainPct != null ? ` · 占成交额 ${flow.mainPct}%` : ""}` : "指数不做资金统计"}
          </p>
        </div>
      </div>

      <ul className="mt-2.5 space-y-1.5">
        {sig.alerts.map((a) => {
          const s = LEVEL_STYLE[a.level] ?? LEVEL_STYLE.info;
          return (
            <li key={a.key} className="flex gap-2 text-[11px] leading-relaxed">
              <i className={`mt-1.5 size-1.5 shrink-0 rounded-full ${s.dot}`} />
              <div>
                <p className={`font-medium ${s.text}`}>{a.title}</p>
                <p className="text-muted-foreground">{a.detail}</p>
              </div>
            </li>
          );
        })}
      </ul>

      <p className="mt-2 text-[10px] text-muted-foreground">{sig.disclaimer}</p>
    </div>
  );
}

export default function Watch({ initialCode, userId, notify, positions, onChanged, onBack, backLabel }: {
  initialCode?: string;
  /** 从别的页面跳进来时回到那一页（侧栏直接进看盘则没有） */
  onBack?: () => void;
  /** 来源页名字，如「找机会」「热点」 */
  backLabel?: string;
  userId?: string;
  notify?: (m: string, k?: "ok" | "err") => void;
  /** 持仓（做 T 助手要知道有没有底仓、有多少） */
  positions?: PositionView[];
  onChanged?: (o?: { refresh?: boolean }) => void;
}) {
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
  // 播报提醒：默认开，用户关掉后记住（只是页面内 toast，不发微信/系统通知）
  const [notifyOn, setNotifyOn] = useState<boolean>(() => {
    try { return localStorage.getItem(NOTIFY_KEY) !== "0"; } catch { return true; }
  });
  // K 线下方几块内容（播报 / 复盘 / 方向评分 / T 点 / 历史形态）收成 tab，一屏只显示一块
  const [cardTab, setCardTab] = useState<CardTabKey>(() => {
    try {
      const v = localStorage.getItem(CARD_TAB_KEY);
      return v === "review" || v === "forecast" || v === "tpoint" || v === "shape" ? v : "signal";
    } catch { return "signal"; }
  });
  const pickTab = useCallback((k: CardTabKey) => {
    setCardTab(k);
    try { localStorage.setItem(CARD_TAB_KEY, k); } catch { /* 隐私模式忽略 */ }
  }, []);
  const [q, setQ] = useState("");
  const [results, setResults] = useState<WatchSearchResult[]>([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [sectorOpen, setSectorOpen] = useState(false);
  const [trades, setTrades] = useState<TradeRow[]>([]);
  const [watchlist, setWatchlist] = useState<WatchlistEntry[]>([]);
  const [settingsRaw, setSettingsRaw] = useState<Record<string, unknown> | null>(null);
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

  // 自选（= 设置 → 自选股，也是信号页买卖点监测范围）：取不到就当空，不打扰
  useEffect(() => {
    if (!userId) return;
    let alive = true;
    void (async () => {
      try {
        const r = (await apiGet("settings", { user_id: userId })) as unknown as { settings?: Record<string, unknown> };
        if (!alive) return;
        const st = r?.settings ?? {};
        setSettingsRaw(st);
        setWatchlist(Array.isArray(st.watchlist) ? (st.watchlist as WatchlistEntry[]) : []);
      } catch {
        if (alive) setWatchlist([]);
      }
    })();
    return () => { alive = false; };
  }, [userId]);

  const inWatch = useCallback((c: string) => watchlist.some((w) => w.code === c), [watchlist]);

  // 加/取消自选：乐观更新，失败回滚（后端 set_settings 是整份覆盖，所以带上原 settings 一起提交）
  const toggleWatch = useCallback(async (c: string, name?: string | null) => {
    if (!userId) return;
    const has = watchlist.some((w) => w.code === c);
    if (!has && watchlist.length >= 20) {
      notify?.("自选最多 20 只，先在下面 × 掉一个再加", "err");
      return;
    }
    const next: WatchlistEntry[] = has
      ? watchlist.filter((w) => w.code !== c)
      : [...watchlist, { code: c, name: String(name ?? c).trim().slice(0, 24) || c }];
    const prev = watchlist;
    setWatchlist(next);
    try {
      await apiPost("set_settings", { user_id: userId, data: { ...(settingsRaw ?? {}), watchlist: next } });
      setSettingsRaw((v) => ({ ...(v ?? {}), watchlist: next }));
      notify?.(has ? `已从自选移除 ${c}` : `已加入自选 ${name ?? c}`, "ok");
    } catch (e) {
      setWatchlist(prev);
      notify?.(e instanceof Error ? e.message : "自选保存失败", "err");
    }
  }, [userId, watchlist, settingsRaw, notify]);

  // 我的买卖记录：图上打点 + 做 T 助手问「有没有真的成交」，取不到就当没登录/没交易，不报错
  const loadTrades = useCallback(async () => {
    if (!userId) return;
    try {
      const r = (await apiGet("trades", { user_id: userId })) as unknown as { trades?: TradeRow[] };
      setTrades(Array.isArray(r?.trades) ? r.trades : []);
    } catch {
      setTrades([]);
    }
  }, [userId]);

  useEffect(() => { void loadTrades(); }, [loadTrades]);

  useEffect(() => {
    try {
      localStorage.setItem(CODE_KEY, code);
      localStorage.setItem(SCALE_KEY, String(scale));
    } catch { /* 隐私模式忽略 */ }
  }, [code, scale]);

  // 自动刷新节奏：
  // - 盘中：15 秒（后端同样是 15 秒缓存，再快只会拿到同一根未完成的 bar）；
  // - 已收盘 / 休市 / 场外基金：**不再 15 秒空转**，改成每 3 分钟静默校对一次，
  //   既能在开盘那一刻自动切回 15 秒，也能在收盘后把最后一笔数据补准；
  // - 页面切到后台（document.hidden）一律不拉，回来时补一次。
  const marketOpen = !!data?.market?.open;
  useEffect(() => {
    if (!auto) return;
    const period = marketOpen ? 15_000 : 180_000;
    const tick = () => { if (!document.hidden) void load(true); };
    const iv = setInterval(tick, period);
    const onVis = () => { if (!document.hidden) void load(true); };
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(iv);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [auto, marketOpen, load]);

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
  // 当前标的是否在持仓里：今日操作的结论据此说「建议持仓不动」还是「建议观望」。
  // 注意 quantity = 0 的「空壳持仓」（卖光了但行还在）不算持有 —— 否则会显示「你持有 0 份」。
  const heldPosition = useMemo(() => {
    const p = (positions ?? []).find((x) => x.code === code);
    return p && Number(p.quantity) > 0 ? p : null;
  }, [positions, code]);
  // 分时只画当天：日内走势就该是一个交易日的一段，跨日拼在一起反而误导。
  // 当天一根都没有（盘前 / 非交易日）就返回空数组，交给空状态说清楚，不拿昨天凑数。
  const kd = useMemo(() => {
    const all = data?.candles ?? [];
    if (scale === 1 && data?.kind !== "fund") {
      if (!all.length) return [];
      // 「今天」= 东八区今天，不是「最后一根那天」：盘前/非交易日只有上一交易日的 bar，
      // 按最后一天取会把昨天的分时当成今天画（1 分钟接口还会多给几百根跨日数据）。
      const todayCN = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
      return all.filter((b) => String(b.t).slice(0, 10) === todayCN);
    }
    return all.slice(-(DISPLAY_COUNT[scale] ?? 120));
  }, [data, scale]);
  const maShown = useMemo(() => {
    const src = data?.ma ?? {};
    const out: Record<string, (number | null)[]> = {};
    for (const [k, arr] of Object.entries(src)) out[k] = arr.slice(-kd.length);
    return out;
  }, [data, kd.length]);

  const isFund = data?.kind === "fund";
  // 方向评分三档的档位文案（跟着选中周期变）：「未来 5 / 10 / 15 分钟」
  const horizonTitle = (() => {
    const labels = (data?.forecast?.horizons ?? []).map((h) => h.label.replace("未来 ", "").trim());
    if (!labels.length) return "";
    const unit = labels[0].replace(/^[\d.]+\s*/, "");       // 分钟 / 天
    const nums = labels.map((l) => l.replace(/[^\d.]/g, ""));
    return nums.every((n) => n) ? `未来 ${nums.join(" / ")} ${unit}` : labels.join(" / ");
  })();
  // 分时：场内标的 + 1 分钟档。图上只留今天，参考位换成当日高低 / 昨收 / 均价 / 5 分钟结构高低点。
  const isIntraday = !isFund && scale === 1;
  const intraday = isIntraday ? (data?.intraday ?? null) : null;
  const tp = data?.tpoints?.ok ? data.tpoints : null;

  // 当前标的的买卖记录（按持仓代码对齐，不靠名称猜）
  const myTrades = useMemo(
    () => trades.filter((t) => (t.position_code ?? "") === code),
    [trades, code],
  );

  // 买卖点落位：日线按 trade_date 精确对到那根；分钟线（含跨日）对到那天的第一根
  const markers = useMemo<ChartMarker[]>(() => {
    if (!kd.length || !myTrades.length) return [];
    const dayOf = (s: unknown) => String(s ?? "").slice(0, 10);
    const firstIdxByDay = new Map<string, number>();
    for (let i = 0; i < kd.length; i++) {
      const d = dayOf(kd[i].t);
      if (!firstIdxByDay.has(d)) firstIdxByDay.set(d, i);
    }
    const out: ChartMarker[] = [];
    for (const t of myTrades) {
      const d = dayOf(t.trade_date);
      const i = firstIdxByDay.get(d);
      if (i == null) continue;
      const price = Number(t.price);
      const qty = Number(t.quantity);
      if (!Number.isFinite(price) || price <= 0) continue;
      const isSell = t.side === "sell";
      out.push({
        i,
        side: isSell ? "sell" : "buy",
        price,
        text: `${d} ${isSell ? "卖出" : "买入"} ${fmtNum(price, decimals)}${Number.isFinite(qty) && qty > 0 ? ` · ${qty} 份` : ""}`,
      });
    }
    return out;
  }, [kd, myTrades, decimals]);

  // 买入均价（按自己的买入记录加权；卖出不改成本，只当参考线）
  const costLine = useMemo(() => {
    let qty = 0;
    let amt = 0;
    for (const t of myTrades) {
      if (t.side === "sell") continue;
      const q = Number(t.quantity);
      const p = Number(t.price);
      if (q > 0 && p > 0) { qty += q; amt += q * p; }
    }
    return qty > 0 ? amt / qty : null;
  }, [myTrades]);

  // 东八区今天的日期（与后端 trades.trade_date 同口径）
  const today = useMemo(() => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10), []);

  // K 线下方几块内容的 tab 徽标（一眼看出哪块有情况）
  const guard = data?.tguard ?? null;
  const reviewData = data?.review ?? null;
  const sigHits = (data?.signals?.alerts ?? []).filter((a) => a.level === "alert" || a.level === "warn").length;
  const allTabs: CardTabMeta[] = [
    {
      key: "signal", label: "播报",
      badge: data?.signals ? (sigHits ? `${sigHits} 条提醒` : "无异动") : null,
      tone: sigHits ? "bg-red-500/15 text-red-500" : "bg-secondary text-muted-foreground",
      show: !isFund && !!data?.signals,
    },
    {
      key: "review", label: "复盘",
      badge: reviewData?.ok ? reviewData.verdict : null,
      tone: reviewData?.tone === "up" ? "bg-red-500/15 text-up"
        : reviewData?.tone === "down" ? "bg-emerald-500/15 text-down" : "bg-secondary text-muted-foreground",
      show: !!reviewData?.ok,
    },
    {
      key: "forecast", label: "方向评分",
      badge: overall ? `${overall.dirLabel} ${overall.score > 0 ? "+" : ""}${overall.score}` : null,
      tone: overall?.dir === "up" ? "bg-red-500/15 text-up"
        : overall?.dir === "down" ? "bg-emerald-500/15 text-down" : "bg-secondary text-muted-foreground",
      show: !isFund,
    },
    {
      key: "tpoint", label: "T 点",
      badge: data?.tpoints?.ok
        ? (data.tpoints.grade === "good" ? "值得做" : data.tpoints.grade === "ok" ? "够成本" : "太窄")
        : null,
      tone: data?.tpoints?.ok && data.tpoints.grade === "good" ? "bg-emerald-500/15 text-success" : "bg-secondary text-muted-foreground",
      show: !!data?.tpoints,
    },
    {
      key: "shape", label: "历史形态",
      badge: data?.shape ? (data.shape.ok && (data.shape.matches?.length ?? 0) > 0 ? `${data.shape.matches!.length} 段相似` : (data.shape.ok ? "没找到" : "样本不足")) : null,
      tone: "bg-secondary text-muted-foreground",
      show: !isFund && !!data?.shape,
    },
  ];
  const cardTabs = allTabs.filter((t) => t.show);
  const tab: CardTabKey = cardTabs.some((t) => t.key === cardTab) ? cardTab : (cardTabs[0]?.key ?? "signal");

  const nameOf = useMemo(() => {
    if (data?.name) return data.name;
    const preset = [...QUICK_INDICES, ...QUICK_SECTORS].find((x) => x.code === code);
    return preset?.label ?? code;
  }, [data?.name, code]);

  return (
    <div className="space-y-3">
      {/* 搜索 + 刷新 */}
      <div className="card-lift anim-rise rounded-xl border border-border bg-card p-3 lg:p-4">
        {onBack && (
          // 从热点/找机会点「看盘」进来的：给一条回去的路（浏览器后退在 SPA 里不可靠）
          <button type="button" onClick={onBack}
            className="mb-2 inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:bg-secondary hover:text-foreground">
            <span aria-hidden="true">←</span>返回{backLabel ? `「${backLabel}」` : "上一页"}
          </button>
        )}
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
                  <div key={r.code} className="flex w-full items-center gap-1 rounded-md pr-1 transition-colors hover:bg-secondary/70">
                    <button type="button" onMouseDown={(e) => e.preventDefault()}
                      onClick={() => pick(r.code)}
                      className="flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm">
                      <span className="truncate">
                        {r.name}
                        <span className="ml-1.5 text-[10px] text-muted-foreground">{r.note ?? r.kind}</span>
                      </span>
                      <span className="num shrink-0 text-[11px] text-muted-foreground">{r.code}</span>
                    </button>
                    {/^(sh|sz|bj)\d{6}$/.test(r.code) ? (
                      <button type="button" onMouseDown={(e) => e.preventDefault()}
                        onClick={() => void toggleWatch(r.code, r.name)}
                        title={inWatch(r.code) ? "已在自选，点击移除" : "加入自选（信号页买卖点也会监测）"}
                        className={`shrink-0 rounded px-1.5 py-1 text-sm leading-none transition-colors ${
                          inWatch(r.code) ? "text-primary" : "text-muted-foreground hover:text-foreground"
                        }`}>
                        {inWatch(r.code) ? "★" : "☆"}
                      </button>
                    ) : (
                      <span className="shrink-0 px-1.5 py-1 text-[9px] leading-none text-muted-foreground/50"
                        title="场外基金暂不支持自选（买卖点监测只覆盖场内 ETF / 股票）">—</span>
                    )}
                  </div>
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

        {/* 我的自选：搜索结果里点 ☆ 加进来，点 chip 直接看盘 */}
        <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border pt-2">
          <span className="text-[10px] text-muted-foreground">我的自选</span>
          {watchlist.length === 0 ? (
            <span className="text-[10px] text-muted-foreground/75">
              还没有 —— 搜索后点结果右侧的 ☆ 就能把 ETF / 股票加进来（最多 20 只，也是「信号」页买卖点监测范围）
            </span>
          ) : (
            <>
              {watchlist.map((w) => (
                <span key={w.code}
                  className={`inline-flex items-center rounded-full border ${
                    code === w.code ? "border-primary/50 bg-primary/10 text-primary" : "border-border text-muted-foreground"
                  }`}>
                  <button type="button" onClick={() => pick(w.code)}
                    className="py-1 pl-2.5 text-xs hover:text-foreground" title={w.code}>
                    {w.name && w.name !== w.code ? w.name : w.code}
                  </button>
                  <button type="button" onClick={() => void toggleWatch(w.code, w.name)}
                    className="py-1 pl-0.5 pr-1.5 text-[10px] leading-none text-muted-foreground/60 hover:text-destructive"
                    title="从自选移除">×</button>
                </span>
              ))}
              <span className="text-[10px] text-muted-foreground/60">{watchlist.length}/20</span>
            </>
          )}
        </div>
      </div>

      {/* 行情头 + K 线 */}
      <div className="card-lift anim-rise d1 rounded-xl border border-border bg-card p-3 lg:p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h2 className="truncate text-base font-semibold tracking-tight">{nameOf}</h2>
              <span className="num rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">{code}</span>
              {/^(sh|sz|bj)\d{6}$/.test(code) && (
                <button type="button" onClick={() => void toggleWatch(code, nameOf)}
                  title={inWatch(code) ? "已在自选，点击移除" : "加入自选（信号页买卖点也会监测）"}
                  className={`rounded px-1 py-0.5 text-[10px] transition-colors ${
                    inWatch(code) ? "bg-primary/10 text-primary" : "text-muted-foreground hover:text-foreground"
                  }`}>
                  {inWatch(code) ? "★ 自选" : "☆ 自选"}
                </button>
              )}
              {data?.market && (
                <span className={`rounded px-1.5 py-0.5 text-[10px] ${
                  data.market.open ? "bg-emerald-500/15 text-success" : "bg-secondary text-muted-foreground"
                }`}>{data.market.label}</span>
              )}
            </div>
            <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className={`num text-3xl font-semibold leading-none tracking-tight ${pct == null ? "" : pct > 0 ? "text-up" : pct < 0 ? "text-down" : ""}`}>
                {price == null ? "--" : fmtNum(shownPrice, decimals)}
              </span>
              <span className={`num text-sm font-medium ${pct == null ? "text-muted-foreground" : pct > 0 ? "text-up" : pct < 0 ? "text-down" : "text-muted-foreground"}`}>
                {fmtPct(pct)}
              </span>
              {!isFund && data?.market?.as_of && (
                <span className="text-[10px] text-muted-foreground">更新 {data.market.as_of.slice(11, 19)}</span>
              )}
            </div>
          </div>
          <div className="flex flex-col items-end gap-1.5">
            {!isFund && (
              <div className="flex flex-wrap justify-end gap-0.5 rounded-lg bg-secondary/60 p-0.5">
                {SCALES.map((s) => (
                  <button key={s.value} type="button" onClick={() => setScale(s.value)}
                    className={`tab-pill rounded-md px-2 py-1 text-[11px] transition-colors ${
                      scale === s.value
                        ? "bg-card font-medium text-primary shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}>
                    {s.label}
                  </button>
                ))}
              </div>
            )}
            {isFund ? (
              <span className="rounded-full border border-border px-2 py-0.5 text-[10px] text-muted-foreground">
                场外基金 · 每日净值 · 不做日内
              </span>
            ) : null}
            {!isFund && (marketOpen ? (
              <button type="button" onClick={() => setAuto((v) => !v)}
                className={`rounded-full border px-2 py-0.5 text-[10px] transition-colors ${
                  auto ? "border-emerald-500/40 bg-emerald-500/10 text-success" : "border-border text-muted-foreground"
                }`}>
                {auto ? "● 盘中自动刷新 15s" : "○ 自动刷新关"}
              </button>
            ) : (
              <span className="rounded-full border border-border px-2 py-0.5 text-[10px] text-muted-foreground"
                title="刚才显示的是收盘数据；收盘后每 3 分钟静默校对一次，开盘那一刻会自动切回 15 秒。想立刻要最新就点「刷新」。">
                {auto ? "已收盘 · 不自动刷新 15s" : "○ 自动刷新关"}
              </span>
            ))}
          </div>
        </div>

        {/* 关键数据条：开 / 高 / 低 / 均价 / 量比 / 成交 —— 六个小格，比一行 10px 文字好扫 */}
        <div className={`mt-2.5 grid gap-px overflow-hidden rounded-lg border border-border bg-border ${isFund ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3 sm:grid-cols-6"}`}>
          {isFund ? (
            <>
              <QuoteStat label="单位净值" value={fmtNum(price, decimals)} />
              <QuoteStat label="净值日" value={String(data?.quote?.quoteTime ?? "--")} />
              <QuoteStat label="近 N 个交易日" value={`${kd.length} 个交易日`} />
              <QuoteStat label="我的买入均价" value={costLine != null ? fmtNum(costLine, decimals) : "--"} />
            </>
          ) : (
            <>
              <QuoteStat label="今开" value={fmtNum(data?.quote?.open, decimals)} />
              <QuoteStat label="最高" value={fmtNum(data?.quote?.high, decimals)} />
              <QuoteStat label="最低" value={fmtNum(data?.quote?.low, decimals)} />
              <QuoteStat label="均价" value={fmtNum(data?.quote?.avgPrice, decimals)} />
              <QuoteStat label="量比" value={data?.quote?.volumeRatio != null ? Number(data.quote.volumeRatio).toFixed(2) : "--"} />
              <QuoteStat label="成交额" value={data?.quote?.amount != null ? `${(data.quote.amount / 1e4).toFixed(2)} 亿` : "--"} />
            </>
          )}
        </div>

        <div className="mt-2.5">
          {error && !data ? (
            <div className="rounded-lg border border-destructive/40 p-6 text-center text-xs text-destructive">
              K 线数据暂时取不到（行情接口偶发超时）
              <button className="ml-1 underline" onClick={() => void load(false)}>重试</button>
            </div>
          ) : isIntraday && kd.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs leading-relaxed text-muted-foreground">
              今天还没有分时数据{marketOpen ? "（刚开盘，第一根还没出来）" : "（非交易日或盘前）"}
              <br />分时只画当天，不拿昨天的走势凑。
            </div>
          ) : (
            <CandleChart bars={kd} ma={isIntraday ? {} : maShown}
              supports={isIntraday ? (intraday?.supports ?? []) : (levels?.supports ?? [])}
              resistances={isIntraday ? (intraday?.resistances ?? []) : (levels?.resistances ?? [])}
              vwap={isIntraday
                ? (intraday?.vwap ?? data?.quote?.avgPrice ?? null)
                : (data?.forecast?.vwap ?? null)}
              baseline={isIntraday && intraday?.prevClose != null
                ? { price: intraday.prevClose, label: "前收" } : null}
              height={340} decimals={decimals} lineMode={isFund || isIntraday} volume={isIntraday}
              slots={isIntraday ? intraday?.slots : undefined}
              series={isIntraday ? (intraday?.closes ?? null) : null}
              ticks={isIntraday ? intraday?.ticks : undefined}
              tpoints={tp ? { low: tp.low.price, high: tp.high.price } : null}
              markers={markers} costLine={costLine} resetKey={`${code}|${scale}`} />
          )}
        </div>
        {isIntraday && (
          <p className="mt-1.5 text-[10px] leading-relaxed text-muted-foreground" title={intraday?.note}>
            分时固定一天 240 格（09:31–11:30 + 13:01–15:00），不缩放；虚线是支撑 / 压力（位置参考，不是必到点），均价线是当日成交均价。
          </p>
        )}
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-muted-foreground">
          {/* 分时是指数/ETF 当天的折线，不叠均线；MA 图例只在 K 线档出现 */}
          {!isIntraday && (
            <>
              <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3 bg-primary" /> MA5</span>
              <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3" style={{ background: "var(--chart-2)" }} /> MA10</span>
              <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3" style={{ background: "var(--chart-4)" }} /> MA20</span>
            </>
          )}
          {isIntraday && (
            <>
              <span className="flex items-center gap-1">
                <i className="inline-block h-0.5 w-3 border-t border-dashed border-muted-foreground" /> 前收
              </span>
              <span className="flex items-center gap-1">
                <i className="inline-block h-0.5 w-3" style={{ background: "var(--primary)" }} /> 分时价
              </span>
            </>
          )}
          {((isIntraday && (intraday?.vwap ?? data?.quote?.avgPrice) != null) || (!isIntraday && data?.forecast?.vwap != null)) && (
            <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3 border-t border-dashed border-primary" /> 当日均价</span>
          )}
          {tp && (
            <>
              <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3 border-t-2 border-dashed" style={{ borderColor: "var(--down)" }} /> 低吸 T 点</span>
              <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3 border-t-2 border-dashed" style={{ borderColor: "var(--up)" }} /> 高抛 T 点</span>
              <span className="flex items-center gap-1"><i className="inline-block size-2 rounded-full" style={{ background: "var(--primary)" }} /> T 区间 · 触点点</span>
            </>
          )}
          {markers.length > 0 && (
            <span className="flex items-center gap-1 text-success">
              <i className="inline-block h-0 w-0 border-x-[4px] border-b-[6px] border-x-transparent" style={{ borderBottomColor: "var(--down)" }} />
              我的买入 {markers.filter((m) => m.side === "buy").length}
              {markers.some((m) => m.side === "sell") && (
                <span className="ml-1 flex items-center gap-1 text-destructive">
                  <i className="inline-block h-0 w-0 border-x-[4px] border-t-[6px] border-x-transparent" style={{ borderTopColor: "var(--up)" }} />
                  卖出 {markers.filter((m) => m.side === "sell").length}
                </span>
              )}
            </span>
          )}
          {costLine != null && markers.length > 0 && (
            <span className="flex items-center gap-1">成本线 {fmtNum(costLine, decimals)}</span>
          )}
          {isFund && <span>净值日线 · 场外基金没有分钟行情</span>}
          <span>共 {kd.length} 根 · 源 {data?.sources?.candle ?? "--"}{data?.sources?.m1 ? ` / ${data.sources.m1}` : ""}</span>
          {isIntraday && (intraday?.filled ?? 0) > 0 && (
            <span>· 没成交的 {intraday?.filled} 分钟按前一笔价连起来</span>
          )}
        </div>
        {myTrades.length > 0 && markers.length === 0 && (
          <p className="mt-1 text-[10px] text-muted-foreground">
            这个标的你有 {myTrades.length} 条买卖记录，但都不在当前周期内 —— 切到「日 K」就能看到买入点标在图上。
          </p>
        )}
      </div>

      {/* 今日操作（M38）：结论先行 —— 今天该怎么做 + 这只票近两年各打法胜率（都扣完双边成本） */}
      {/* 指数本身不能直接买卖（没有「买指数」这回事），不给「操作」结论；要看就看对应 ETF */}
      {data?.plan && data.kind !== "index" && <PlanCard plan={data.plan} held={heldPosition} />}

      {/* K 线下方几块内容收成 tab：播报 / 复盘 / 方向评分 / T 点 / 历史形态 */}
      {cardTabs.length > 1 && (
        <div className="anim-rise d2 flex flex-wrap items-center gap-1 rounded-xl border border-border bg-card p-1.5">
          {cardTabs.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => pickTab(t.key)}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[13px] transition-colors ${
                tab === t.key
                  ? "bg-primary/10 font-medium text-primary ring-1 ring-inset ring-primary/20"
                  : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
              }`}
            >
              {t.label}
              {t.badge && <span className={`rounded px-1.5 py-0.5 text-[10px] leading-none ${t.tone}`}>{t.badge}</span>}
            </button>
          ))}
        </div>
      )}

      {/* 实时播报：点开哪个单品就分析哪个 —— 量能有没有缩、资金在不在撤、贴着哪个关键位，最后给一句建议 */}
      {tab === "signal" && !isFund && data?.signals && (
        <SignalsCard
          sig={data.signals}
          notifyOn={notifyOn}
          onToggleNotify={() => setNotifyOn((v) => { const next = !v; localStorage.setItem(NOTIFY_KEY, next ? "1" : "0"); return next; })}
          code={code}
        />
      )}

      {/* 复盘：按今日行情推算的解读（不是预测）—— 文案全在后端 points / flags 里，前端只做展示 */}
      {tab === "review" && reviewData?.ok && <ReviewCard review={reviewData} decimals={decimals} />}

      {/* 方向评分：三档永远跟着选中的周期（1 分钟→1/2/3 分钟，5 分钟→5/10/15 分钟，日 K→1/2/3 天） */}
      {tab === "forecast" && !isFund && (
      <div className="anim-rise d2 rounded-xl border border-border bg-card p-3 lg:p-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">
            {scale === 240 ? "日线方向评分（未来 1 / 2 / 3 天）" : `短线方向评分（${horizonTitle || "当前周期"}）`}
          </h3>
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
            <p className="text-[11px] font-medium text-muted-foreground">
              {scale === 240 ? "最近价位（日线分形 / 布林 / 前高前低）" : "最近价位（分钟分形 / 布林 / 前高前低 / 日内均价）"}
            </p>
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
            <p className="text-[11px] font-medium text-muted-foreground">
              {scale === 240 ? "指标快照（日线周期）" : "指标快照（5 分钟周期）"}
            </p>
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
      )}

      {/* 日内 T 点：低吸 / 高抛（含做 T 闸门：行情烂 / 量少 / 抛压重就暂停低吸） */}
      {tab === "tpoint" && (
        <TPointsCard
          tp={data?.tpoints ?? null} price={data?.quote?.price ?? null} decimals={decimals} guard={guard} />
      )}

      {/* 历史形态：最近 20 个交易日收盘走势 vs 日线历史相似段（固定按日线，不随分钟周期切换） */}
      {tab === "shape" && data?.shape && <ShapeCard shape={data.shape} scale={scale} />}
    </div>
  );
}
