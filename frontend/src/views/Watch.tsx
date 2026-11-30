// M15 实时看盘：搜索标的 / 四大指数一键切换 / 板块快捷入口 / 分钟 K 线 + 成交量 / 1·5·10 分钟方向评分
//
// 界面口径（必须与后端一致，别把评分说成预测）：
// - 方向评分是公开量价的启发式打分，概率是「信心刻度」而非回测胜率；
// - 支撑/压力来自分钟分形、布林带、日内均价、前高前低；
// - 盘中每 15 秒自动刷新（后端也有 15 秒缓存），收盘后 5 分钟缓存；
// - 只是建议，不自动下单，不构成投资建议。
// - 图上会标三样东西：支撑/压力（细虚线）、日内 T 点（粗虚线 + 右列价签）、我自己的买卖点
//   （买 ▲ / 卖 ▼，来自 trades；有买入记录的还会画一条买入均价虚线）。
// - 紫色波段线连接当前周期已确认的高低拐点；最新一段是虚线，表示还可能被后续价格改写。
// - 1 分钟级别只看当天（日内就该只画今天）；K 线可缩放：按住滚轮上/下拖、Ctrl+滚轮、或右上角 ＋/－。
// - 搜索结果右侧的 ☆ 可以把 ETF / 股票加进「自选」（= 信号页买卖点监测范围），看盘顶部也会显示自选 chip。
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { toast } from "sonner";
import { apiGet, apiPost } from "../api";
import { CandleChart, type ChartMarker } from "@/components/CandleChart";
import { Button } from "@/components/ui/button";
import { fmtNum, fmtPct } from "../shared";
import { useCountUp } from "../motion";
import type {
  PositionView, TGuard, WatchData, WatchHorizon, WatchSearchResult, WatchSignalAlert, WatchSignals,
  WatchTPoint, WatchTPoints, WatchlistEntry,
} from "../types";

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
const NOTIFY_KEY = "watch:alert-toast"; // 「播报提醒」开关（只是页面内提示，不推送）
const CARD_TAB_KEY = "watch:card-tab"; // K 线下方四块内容记住上次看的那块

type CardTabKey = "signal" | "forecast" | "tpoint" | "tassist";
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

function TPointBox({ p, side, decimals, paused = false }: {
  p: WatchTPoint; side: "low" | "high"; decimals: number; paused?: boolean;
}) {
  const isLow = side === "low";
  const tone = isLow ? "text-down" : "text-up";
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
        <span className={`rounded px-1.5 py-0.5 text-[10px] ${
          paused ? "bg-red-500/10 text-red-500" : p.state === "wait" ? "bg-secondary text-muted-foreground" : `${tone}`
        }`}>
          {paused ? "低吸已暂停" : (T_STATE_TEXT[p.state] ?? p.state)}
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

function TPointsCard({ tp, price, decimals, guard }: {
  tp: WatchTPoints | null; price: number | null; decimals: number; guard?: TGuard | null;
}) {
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
      <TGuardBanner guard={guard} />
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
        <TPointBox p={tp.low} side="low" decimals={decimals} paused={guard?.buyAllowed === false} />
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

function TAssistant({
  tp, kind, code, decimals, pos, baseQty, planN, setPlan, suggestQty, guard,
  todayTrades, tAns, tForm, setTForm, baseForm, setBaseForm, busy,
  onSubmitTrade, onSubmitBase, onSkip,
}: {
  tp: WatchTPoints | null;
  kind: "index" | "etf" | "stock" | "fund" | null;
  code: string;
  decimals: number;
  pos: PositionView | null;
  baseQty: number;
  planN: number;
  setPlan: (v: string) => void;
  suggestQty: number;
  todayTrades: TradeRow[];
  guard: TGuard | null;
  tAns: "" | "skip" | "done";
  tForm: { side: "buy" | "sell"; price: string; qty: string } | null;
  setTForm: (v: { side: "buy" | "sell"; price: string; qty: string } | null) => void;
  baseForm: { qty: string; cost: string } | null;
  setBaseForm: (v: { qty: string; cost: string } | null) => void;
  busy: boolean;
  onSubmitTrade: () => void;
  onSubmitBase: () => void;
  onSkip: () => void;
}) {
  if (!tp || !tp.ok) return null;
  if (!tp.tradeable) {
    return (
      <div className="anim-rise d3 rounded-xl border border-border bg-card p-3 lg:p-4">
        <h3 className="text-sm font-medium">做 T 助手（底仓 / 真实成交）</h3>
        <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
          指数不能直接买卖，也没有「底仓」这回事 —— 想做 T 请换成对应的 ETF（比如沪深300 → sh510300），
          那里才谈得上先卖后买、摊薄成本。
        </p>
      </div>
    );
  }
  const isFund = kind === "fund";
  // T+1：先卖后买需要底仓；买回来之前得先有一份可卖的
  const canSell = baseQty > 0;
  const lowTouched = tp.low.state === "touched";
  const highTouched = tp.high.state === "touched";
  // 低吸被闸门暂停时，不要再问「你买了吗」——那等于鼓励逆势接刀
  const buyOk = guard?.buyAllowed !== false;
  const askSide: "buy" | "sell" | null = !tAns && !tForm
    ? (buyOk && lowTouched ? "buy" : highTouched ? "sell" : null)
    : null;
  const lowSkipped = lowTouched && !buyOk && !highTouched;
  const spread = Math.max(0, tp.high.price - tp.low.price);
  const qty = Math.max(0, planN);
  const feePct = tp.costPct / 100;
  const grossDiff = spread * qty;
  const feeBoth = (tp.low.price + tp.high.price) * qty * feePct;
  const netDiff = grossDiff - feeBoth;
  const sellCash = tp.high.price * qty;
  const buyCash = tp.low.price * qty;
  return (
    <div className="anim-rise d3 rounded-xl border border-primary/25 bg-primary/[0.04] p-3 lg:p-4">
      <TGuardBanner guard={guard} />
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">做 T 助手（先看底仓，再看真实成交）</h3>
        <span className="rounded-full border border-border bg-secondary/40 px-2 py-0.5 text-[10px] text-muted-foreground">
          {isFund ? "场外基金份额 T+1 确认，做不了日内 T" : "T+1：有底仓才能先卖后买"}
        </span>
      </div>

      {/* 1) 底仓：有没有、多少 */}
      <div className="rounded-lg border border-border bg-card/70 p-2.5">
        <p className="text-[11px] font-medium">① 你现在有多少底仓？</p>
        {canSell ? (
          <>
            <p className="num mt-1 text-[11px] text-muted-foreground">
              持仓里有 <span className="text-foreground">{baseQty}</span> 份
              {Number(pos?.cost_price) > 0 && <> · 成本 {nf(Number(pos?.cost_price), decimalsOf(Number(pos?.cost_price), decimals))}</>}
              {pos?.pnl_pct != null && (
                <> · 浮盈 <span className={pos.pnl_pct >= 0 ? "text-up" : "text-down"}>{fmtPct(pos.pnl_pct)}</span></>
              )}
              <span className="ml-1 text-muted-foreground/80">
                （可卖上限 = 底仓。A 股 T+1 只能「先卖后买」：卖的是昨天及以前买的份额，当天买回来不受限制；
                反过来「先买后卖」不行 —— 今天买的份额明天才可卖）
              </span>
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px]">
              <label className="flex items-center gap-1.5">
                <span className="text-muted-foreground">这次做 T 用</span>
                <input
                  value={planN === suggestQty ? "" : String(planN)}
                  onChange={(e) => setPlan(e.target.value)}
                  placeholder={String(suggestQty)}
                  inputMode="numeric"
                  className="num w-20 rounded border border-input bg-background px-1.5 py-0.5 text-right text-[11px] outline-none focus:border-primary/50"
                />
                <span className="text-muted-foreground">份（默认 1/3 底仓 = {suggestQty}）</span>
              </label>
            </div>
          </>
        ) : baseForm ? (
          <div className="mt-1.5 flex flex-wrap items-end gap-1.5 text-[11px]">
            <label className="flex items-center gap-1">
              <span className="text-muted-foreground">份数</span>
              <input value={baseForm.qty} inputMode="numeric"
                onChange={(e) => setBaseForm({ ...baseForm, qty: e.target.value })}
                className="num w-20 rounded border border-input bg-background px-1.5 py-0.5 text-right outline-none focus:border-primary/50" />
            </label>
            <label className="flex items-center gap-1">
              <span className="text-muted-foreground">成本价</span>
              <input value={baseForm.cost} inputMode="decimal"
                onChange={(e) => setBaseForm({ ...baseForm, cost: e.target.value })}
                className="num w-20 rounded border border-input bg-background px-1.5 py-0.5 text-right outline-none focus:border-primary/50" />
            </label>
            <Button size="sm" onClick={onSubmitBase} disabled={busy}>{busy ? "记录中" : "记入持仓"}</Button>
            <button type="button" onClick={() => setBaseForm(null)} className="text-muted-foreground hover:text-foreground">取消</button>
          </div>
        ) : (
          <>
            <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
              这只不在你的持仓里 —— <span className="text-foreground">没底仓就做不了 T</span>：T+1 想「先卖后买」，
              得先有一份能卖的。要么先建仓（下一交易日才有可卖份额），要么这次就当纯观察。
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <Button size="sm" variant="outline" onClick={() => setBaseForm({ qty: "", cost: "" })}>我有底仓，记一下</Button>
              <span className="text-[10px] text-muted-foreground">（记入持仓后，这里的价位和收益都按你的实际份数算）</span>
            </div>
          </>
        )}
      </div>

      {/* 2) 触点后问：到底有没有真的成交 */}
      <div className="mt-2 rounded-lg border border-border bg-card/70 p-2.5">
        <p className="text-[11px] font-medium">② 触点了，你实际动手了吗？</p>
        {!lowTouched && !highTouched && (
          <p className="mt-1 text-[11px] text-muted-foreground">
            今天两个价位都还没碰到（低吸 {nf(tp.low.price, decimals)} / 高抛 {nf(tp.high.price, decimals)}）。
            碰到了我再问你。
          </p>
        )}
        {lowSkipped && !tForm && (
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
            今天<span className="text-down">低吸 {nf(tp.low.price, decimals)}</span> 触及过，但低吸已暂停（见上方闸门），
            这一侧不记成交 —— 今天只做「先卖后买」。
          </p>
        )}
        {tAns === "skip" && !tForm && (
          <p className="mt-1 text-[11px] text-muted-foreground">今天记过了：没做。价位再触及也不重复问（明天重新问）。</p>
        )}
        {tAns === "done" && !tForm && (
          <p className="mt-1 text-[11px] text-success">今天已经记过真实成交，见下面「今日 T 记录」。</p>
        )}
        {askSide && (
          <>
            <p className="mt-1 text-[11px] leading-relaxed">
              {askSide === "buy"
                ? <>今天<span className="text-down">低吸 {nf(tp.low.price, decimals)}</span> 触及了（今日最低 {nf(tp.intraday?.low ?? tp.low.price, decimals)}）——你实际买了吗？</>
                : <>今天<span className="text-up">高抛 {nf(tp.high.price, decimals)}</span> 触及了（今日最高 {nf(tp.intraday?.high ?? tp.high.price, decimals)}）——你实际卖了吗？</>}
            </p>
            <div className="mt-1.5 flex flex-wrap items-center gap-2">
              <Button size="sm" variant={askSide === "buy" ? "default" : "destructive"} disabled={busy}
                onClick={() => setTForm({
                  side: askSide,
                  price: String(askSide === "buy" ? tp.low.price : tp.high.price),
                  qty: String(planN > 0 ? planN : suggestQty),
                })}>
                {askSide === "buy" ? "买了，记一笔" : "卖了，记一笔"}
              </Button>
              <Button size="sm" variant="outline" onClick={onSkip} disabled={busy}>没做</Button>
              {askSide === "sell" && !canSell && (
                <span className="text-[10px] text-warn">没有底仓，卖不了 —— 先在上面记底仓</span>
              )}
            </div>
          </>
        )}
        {tForm && (
          <div className="mt-1.5 flex flex-wrap items-end gap-1.5 text-[11px]">
            <span className={`rounded px-1.5 py-0.5 text-[10px] ${tForm.side === "buy" ? "bg-emerald-500/15 text-down" : "bg-red-500/15 text-up"}`}>
              {tForm.side === "buy" ? "买入" : "卖出"}
            </span>
            <label className="flex items-center gap-1">
              <span className="text-muted-foreground">成交价</span>
              <input value={tForm.price} inputMode="decimal"
                onChange={(e) => setTForm({ ...tForm, price: e.target.value })}
                className="num w-20 rounded border border-input bg-background px-1.5 py-0.5 text-right outline-none focus:border-primary/50" />
            </label>
            <label className="flex items-center gap-1">
              <span className="text-muted-foreground">份数</span>
              <input value={tForm.qty} inputMode="numeric"
                onChange={(e) => setTForm({ ...tForm, qty: e.target.value })}
                className="num w-20 rounded border border-input bg-background px-1.5 py-0.5 text-right outline-none focus:border-primary/50" />
            </label>
            <Button size="sm" onClick={onSubmitTrade} disabled={busy}>{busy ? "记录中" : "确认记录"}</Button>
            <button type="button" onClick={() => setTForm(null)} className="text-muted-foreground hover:text-foreground">取消</button>
            <span className="text-[10px] text-muted-foreground">写进 trades，图上的买卖点和持仓会一起更新</span>
          </div>
        )}
        {todayTrades.length > 0 && (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10px]">
            <span className="text-muted-foreground">今日 T 记录：</span>
            {todayTrades.map((t) => (
              <span key={t.id} className={`num rounded px-1.5 py-0.5 ${t.side === "buy" ? "bg-emerald-500/10 text-down" : "bg-red-500/10 text-up"}`}>
                {t.side === "buy" ? "买" : "卖"} {nf(Number(t.price), decimals)} × {Math.round(Number(t.quantity))}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 3) 按底仓推算：这一趟能赚多少 */}
      <div className="mt-2 rounded-lg border border-border bg-card/70 p-2.5">
        <p className="text-[11px] font-medium">③ 按 {qty > 0 ? `${qty} 份` : "你的份数"}推算</p>
        {qty > 0 ? (
          <p className="num mt-1 text-[11px] leading-relaxed text-muted-foreground">
            高抛 {qty} 份 ≈ 到手 <span className="text-foreground">{sellCash.toFixed(2)}</span> 元 ·
            低吸 {qty} 份 ≈ 支出 <span className="text-foreground">{buyCash.toFixed(2)}</span> 元 ·
            一次完整 T 的价差 <span className={netDiff > 0 ? "text-success" : "text-muted-foreground"}>{netDiff.toFixed(2)}</span> 元
            （毛 {nf(grossDiff, 2)} − 双边成本约 {nf(feeBoth, 2)}，费率 {(tp.costPct).toFixed(2)}%{tp.costBasis ? "（ETF 代理）" : ""}）
          </p>
        ) : (
          <p className="mt-1 text-[11px] text-muted-foreground">先在上面填底仓/份数，这里才谈得上金额。</p>
        )}
        <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">
          T 点价位来自支撑压力 + ATR 换算（不是方向预测）；上面只是价差×份数的手算，不含滑点、不含税费差异，
          也不代表一定能成交。{code.startsWith("f") ? "" : "卖出前请确认底仓是「可卖」状态（当日买入的份额 T+1 才可卖）。"}
        </p>
      </div>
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

export default function Watch({ initialCode, userId, notify, positions, onChanged }: {
  initialCode?: string;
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
  // K 线下方四块内容（播报 / 方向评分 / T 点 / 做 T 助手）收成 tab，一屏只显示一块
  const [cardTab, setCardTab] = useState<CardTabKey>(() => {
    try {
      const v = localStorage.getItem(CARD_TAB_KEY);
      return v === "forecast" || v === "tpoint" || v === "tassist" ? v : "signal";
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
  // 1 分钟级别只画当天：日内走势就该是一个交易日的一段，跨日拼在一起反而误导
  const kd = useMemo(() => {
    const all = data?.candles ?? [];
    if (scale === 1 && all.length) {
      const lastDay = String(all[all.length - 1]?.t ?? "").slice(0, 10);
      const today = all.filter((b) => String(b.t).slice(0, 10) === lastDay);
      if (today.length >= 2) return today;
    }
    return all.slice(-(DISPLAY_COUNT[scale] ?? 120));
  }, [data, scale]);
  const maShown = useMemo(() => {
    const src = data?.ma ?? {};
    const out: Record<string, (number | null)[]> = {};
    for (const [k, arr] of Object.entries(src)) out[k] = arr.slice(-kd.length);
    return out;
  }, [data, kd.length]);

  // 接口的拐点下标对齐完整 candles；页面截尾/1 分钟只留当天后，要按时间映射到当前 kd。
  // 同时保留 kd 前最后一个拐点（负下标），让第一段波段从图左边界外接进来。
  const swingShown = useMemo(() => {
    const points = data?.swing?.points ?? [];
    if (!points.length || !kd.length) return [];
    const idxByTime = new Map(kd.map((b, i) => [b.t, i]));
    const mapped = points.flatMap((p) => {
      const i = idxByTime.get(p.t);
      return i == null ? [] : [{ ...p, i }];
    });
    const firstT = kd[0].t;
    const before = points.filter((p) => p.t < firstT).at(-1);
    return before ? [{ ...before, i: -1 }, ...mapped] : mapped;
  }, [data, kd]);

  const isFund = data?.kind === "fund";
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

  // ---------- 做 T 助手：先问底仓，再问真实成交，再按底仓推收益 ----------
  // 东八区今天的日期（与后端 trades.trade_date 同口径）
  const today = useMemo(() => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10), []);
  const myPos = useMemo(() => (positions ?? []).find((p) => p.code === code) ?? null, [positions, code]);
  const baseQty = myPos ? Math.floor(Number(myPos.quantity)) : 0;
  // ETF/股票一手 100 股；底仓不足一手就按实际份数
  const lotOf = (q: number) => (q >= 100 ? Math.floor(q / 100) * 100 : q);
  const suggestQty = baseQty > 0 ? Math.max(lotOf(Math.round(baseQty / 3)), Math.min(lotOf(baseQty), 100) || 1) : 0;

  const [planQty, setPlanQty] = useState<string>("");
  const [tAns, setTAns] = useState<"" | "skip" | "done">("");     // 今天问过没有
  const [tForm, setTForm] = useState<{ side: "buy" | "sell"; price: string; qty: string } | null>(null);
  const [tBusy, setTBusy] = useState(false);
  const [baseForm, setBaseForm] = useState<{ qty: string; cost: string } | null>(null);

  // 换标的：恢复「这次做 T 打算用多少份」和「今天是否已经问过」（都只存本地，不占 DDL）
  useEffect(() => {
    let q = "";
    let ans: "" | "skip" | "done" = "";
    try {
      q = localStorage.getItem(`watch:tqty:${code}`) ?? "";
      const raw = localStorage.getItem(`watch:tans:${code}`) ?? "";
      if (raw.startsWith(`${today}:`)) ans = raw.split(":")[1] === "done" ? "done" : "skip";
    } catch { /* 隐私模式忽略 */ }
    setPlanQty(q);
    setTAns(ans);
    setTForm(null);
  }, [code, today]);

  const planN = useMemo(() => {
    const raw = Number(planQty);
    if (Number.isFinite(raw) && raw > 0) return Math.floor(raw);
    return suggestQty;
  }, [planQty, suggestQty]);

  const setPlan = (v: string) => {
    setPlanQty(v);
    try { localStorage.setItem(`watch:tqty:${code}`, v); } catch { /* 忽略 */ }
  };
  const markAnswered = (v: "skip" | "done") => {
    setTAns(v);
    try { localStorage.setItem(`watch:tans:${code}`, `${today}:${v}`); } catch { /* 忽略 */ }
  };

  const todayTrades = useMemo(
    () => myTrades.filter((t) => String(t.trade_date ?? "").slice(0, 10) === today),
    [myTrades, today],
  );

  // 记录真实成交（买/卖）→ 写 trades，图上的买卖点和持仓都会跟着更新
  const submitTrade = useCallback(async () => {
    if (!tForm || !myPos || tBusy) return;
    const price = Number(tForm.price);
    const qty = Number(tForm.qty);
    if (!Number.isFinite(price) || price <= 0) { notify?.("价格要填正整数/小数（>0）", "err"); return; }
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isInteger(qty)) { notify?.("份数要填正整数", "err"); return; }
    if (tForm.side === "sell" && qty > baseQty) { notify?.(`卖出不能超过底仓 ${baseQty} 份`, "err"); return; }
    setTBusy(true);
    try {
      await apiPost("add_trade", {
        user_id: userId, position_id: myPos.id, side: tForm.side,
        price: String(price), quantity: String(qty), trade_date: today, after_close: false,
      });
      notify?.(`已记录${tForm.side === "buy" ? "买入" : "卖出"} ${qty} 份 @ ${price}`, "ok");
      markAnswered("done");
      setTForm(null);
      await loadTrades();
      onChanged?.({ refresh: true });
    } catch (e) {
      notify?.(e instanceof Error ? e.message : "成交记录失败", "err");
    } finally {
      setTBusy(false);
    }
  }, [tForm, myPos, tBusy, baseQty, userId, today, notify, loadTrades, onChanged]);

  // 没有底仓时先补底仓（写 positions），再谈做 T
  const submitBase = useCallback(async () => {
    if (!baseForm || !userId || tBusy) return;
    const qty = Number(baseForm.qty);
    const cost = Number(baseForm.cost);
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isInteger(qty)) { notify?.("底仓份数要填正整数", "err"); return; }
    if (!Number.isFinite(cost) || cost <= 0) { notify?.("底仓成本价要大于 0", "err"); return; }
    const kind = data?.kind ?? "stock";
    if (kind === "index") { notify?.("指数没有持仓，做 T 请用对应的 ETF", "err"); return; }
    setTBusy(true);
    try {
      await apiPost("add_position", {
        user_id: userId, code, asset_type: kind === "fund" ? "fund" : kind === "etf" ? "etf" : "stock",
        name: data?.name ?? undefined, quantity: String(qty), cost_price: String(cost), opened_date: today,
      });
      notify?.(`已记入持仓：${qty} 份 @ ${cost}`, "ok");
      setBaseForm(null);
      onChanged?.({ refresh: true });
    } catch (e) {
      notify?.(e instanceof Error ? e.message : "底仓记录失败", "err");
    } finally {
      setTBusy(false);
    }
  }, [baseForm, userId, tBusy, data?.kind, data?.name, code, notify, onChanged, today]);

  // K 线下方四块内容的 tab 徽标（一眼看出哪块有情况）
  const guard = data?.tguard ?? null;
  const sigHits = (data?.signals?.alerts ?? []).filter((a) => a.level === "alert" || a.level === "warn").length;
  const allTabs: CardTabMeta[] = [
    {
      key: "signal", label: "播报",
      badge: data?.signals ? (sigHits ? `${sigHits} 条提醒` : "无异动") : null,
      tone: sigHits ? "bg-red-500/15 text-red-500" : "bg-secondary text-muted-foreground",
      show: !isFund && !!data?.signals,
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
      key: "tassist", label: "做 T 助手",
      badge: guard ? (guard.level === "pause" ? "已暂停低吸" : guard.level === "caution" ? "低吸谨慎" : null) : null,
      tone: guard?.level === "pause" ? "bg-red-500/15 text-red-500"
        : guard?.level === "caution" ? "bg-amber-500/15 text-amber-600" : "bg-secondary text-muted-foreground",
      show: !!data?.tpoints,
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
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-sm font-medium">{nameOf}</h2>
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
            <div className="mt-1 flex items-baseline gap-2">
              <span className={`num text-2xl font-semibold tracking-tight ${pct == null ? "" : pct > 0 ? "text-up" : pct < 0 ? "text-down" : ""}`}>
                {price == null ? "--" : fmtNum(shownPrice, decimals)}
              </span>
              <span className={`num text-sm ${pct == null ? "text-muted-foreground" : pct > 0 ? "text-up" : pct < 0 ? "text-down" : "text-muted-foreground"}`}>
                {fmtPct(pct)}
              </span>
            </div>
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-muted-foreground">
              {isFund ? (
                <>
                  <span>单位净值 {fmtNum(price, decimals)}</span>
                  <span>净值日 {data?.quote?.quoteTime ?? "--"}</span>
                  <span>近 {kd.length} 个交易日</span>
                  {costLine != null && <span>我的买入均价 {fmtNum(costLine, decimals)}</span>}
                  {markers.length > 0 && <span className="text-success">图上 {markers.length} 个买卖点</span>}
                </>
              ) : (
                <>
              <span>开 {fmtNum(data?.quote?.open, decimals)}</span>
              <span>高 {fmtNum(data?.quote?.high, decimals)}</span>
              <span>低 {fmtNum(data?.quote?.low, decimals)}</span>
              <span>均价 {fmtNum(data?.quote?.avgPrice, decimals)}</span>
              <span>量比 {data?.quote?.volumeRatio ?? "--"}</span>
              <span>成交 {data?.quote?.amount != null ? `${(data.quote.amount / 1e4).toFixed(2)} 亿` : "--"}</span>
              {data?.market?.as_of && <span>更新 {data.market.as_of.slice(11, 19)}</span>}
                </>
              )}
            </div>
          </div>
          <div className="flex flex-col items-end gap-1.5">
            <div className="flex flex-wrap justify-end gap-1">
              {!isFund && SCALES.map((s) => (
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

        <div className="mt-2.5">
          {error && !data ? (
            <div className="rounded-lg border border-destructive/40 p-6 text-center text-xs text-destructive">
              K 线数据暂时取不到（行情接口偶发超时）
              <button className="ml-1 underline" onClick={() => void load(false)}>重试</button>
            </div>
          ) : (
            <CandleChart bars={kd} ma={maShown} supports={levels?.supports ?? []}
              resistances={levels?.resistances ?? []} vwap={data?.forecast?.vwap ?? null}
              height={340} decimals={decimals} lineMode={isFund}
              tpoints={tp ? { low: tp.low.price, high: tp.high.price } : null}
              markers={markers} costLine={costLine} swing={swingShown} resetKey={`${code}|${scale}`} />
          )}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-muted-foreground">
          <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3 bg-primary" /> MA5</span>
          <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3" style={{ background: "var(--chart-2)" }} /> MA10</span>
          <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3" style={{ background: "var(--chart-4)" }} /> MA20</span>
          {data?.forecast?.vwap != null && (
            <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3 border-t border-dashed border-primary" /> 日内均价</span>
          )}
          {tp && (
            <>
              <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3 border-t-2 border-dashed" style={{ borderColor: "var(--down)" }} /> 低吸 T 点</span>
              <span className="flex items-center gap-1"><i className="inline-block h-0.5 w-3 border-t-2 border-dashed" style={{ borderColor: "var(--up)" }} /> 高抛 T 点</span>
            </>
          )}
          {data?.swing?.ok && swingShown.length > 1 && (
            <span className="flex items-center gap-1" title={data.swing.note}>
              <i className="inline-block h-0.5 w-3" style={{ background: "var(--swing)" }} /> 波段 · {SCALES.find((s) => s.value === scale)?.label ?? "日 K"}
              <i className="ml-1 inline-block h-0.5 w-3 border-t border-dashed" style={{ borderColor: "var(--swing)" }} /> 未确认段
            </span>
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
          {data?.swing?.ok && <span title={data.swing.note}>波段按 {data.swing.thresholdPct?.toFixed(2) ?? "--"}% 反转阈值确认 · 虚线末段会回改</span>}
          <span>共 {kd.length} 根 · 源 {data?.sources?.candle ?? "--"}{data?.sources?.m1 ? ` / ${data.sources.m1}` : ""}</span>
        </div>
        {myTrades.length > 0 && markers.length === 0 && (
          <p className="mt-1 text-[10px] text-muted-foreground">
            这个标的你有 {myTrades.length} 条买卖记录，但都不在当前周期内 —— 切到「日 K」就能看到买入点标在图上。
          </p>
        )}
      </div>

      {/* K 线下方四块内容收成 tab：播报 / 方向评分 / T 点 / 做 T 助手 */}
      {cardTabs.length > 1 && (
        <div className="anim-rise d2 flex flex-wrap items-center gap-1 rounded-xl border border-border bg-card p-1">
          {cardTabs.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => pickTab(t.key)}
              className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs transition-colors ${
                tab === t.key ? "bg-primary/10 font-medium text-primary" : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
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

      {/* 方向评分：分钟周期是 1/5/10 分钟，日 K 是 1/3/5 个交易日（场外基金没有分钟行情，整块不显示） */}
      {tab === "forecast" && !isFund && (
      <div className="anim-rise d2 rounded-xl border border-border bg-card p-3 lg:p-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">
            {scale === 240 ? "日线方向评分（未来 1 / 3 / 5 个交易日）" : "短线方向评分（1 / 5 / 10 分钟）"}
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

      {/* 做 T 助手：先确认底仓 → 触点了问真实成交 → 按底仓推收益 */}
      {tab === "tassist" && (
        <TAssistant
          tp={data?.tpoints ?? null} kind={data?.kind ?? null} code={code} decimals={decimals} guard={guard}
          pos={myPos} baseQty={baseQty} planN={planN} setPlan={setPlan} suggestQty={suggestQty}
          todayTrades={todayTrades} tAns={tAns} tForm={tForm} setTForm={setTForm}
          baseForm={baseForm} setBaseForm={setBaseForm} busy={tBusy}
          onSubmitTrade={() => void submitTrade()} onSubmitBase={() => void submitBase()}
          onSkip={() => markAnswered("skip")} />
      )}
    </div>
  );
}
