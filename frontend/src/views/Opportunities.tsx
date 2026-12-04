// M18 找机会：把「现在价格到位、结构清楚」的候选标的列成一张清单，点一下就能去看盘。
//
// 口径（页面文案必须与后端一致，别把候选说成信号）：
// - score 是「此刻值不值得看」的启发式打分，不是上涨概率；
// - 每条都有 entry（观察价）/ 支撑 / 压力 / stop（失效价），stop 跌破了就认错；
// - winRate 是同类策略在该标的历史胜率，样本不足时只写「胜率样本不足」；
// - 机会卡按 score 降序由后端排好，前端不重排（重排会让「为什么这条在前」变得不可解释）；
// - 页面只在进入/切范围/手动点「重新扫描」时拉取，不做轮询：扫描是重活，交给人决定什么时候扫。
// - 渠道（M21）：场内 = ETF / 股票（盘中随时买卖）；场外 = 场外基金（按当日净值成交，
//   15:00 前申购算当日净值、之后算下一交易日，不能做 T）。两套口径的卡片标签/指标不同。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { apiGet, apiPost } from "../api";
import { Button } from "@/components/ui/button";
import { fmtNum, fmtPct } from "../shared";
import type {
  OpportunityChannel, OpportunityEnv, OpportunityGate, OpportunityItem, OpportunityNews,
  OpportunityNewsItem, OpportunityNewsTone, OpportunityOtcMetrics,
  OpportunityPayload, OpportunityPicks, OpportunityScope, OpportunityTone, OpportunityType,
  OpportunityTypeKey, OtcPickFund, OtcPickGroup, OtcSellBoard, PickSignal, WatchlistEntry,
} from "../types";

const SCOPE_KEY = "opps:scope";
const CHANNEL_KEY = "opps:channel"; // 场内 / 场外，选过一次就记住
const SCOPES: { key: OpportunityScope; label: string }[] = [
  { key: "pool", label: "精选池" },
  { key: "mine", label: "我的自选" },
];

// 渠道切换 pill（短标签，完整名字放在 title 里）
const CHANNELS: { key: OpportunityChannel; label: string; full: string }[] = [
  { key: "exchange", label: "场内", full: "场内 · ETF / 股票：交易所里能随时买卖的，盘中就有价格" },
  { key: "otc", label: "场外", full: "场外 · 场外基金：按当日净值成交，15:00 前申购算今天" },
];

// 第一次进页面要问的两种口径（大按钮 + 一句副文案）
const CHANNEL_CHOICES: { key: OpportunityChannel; title: string; sub: string }[] = [
  { key: "exchange", title: "场内 · ETF / 股票", sub: "交易所里能随时买卖的，盘中就有价格" },
  { key: "otc", title: "场外 · 场外基金", sub: "按当日净值成交，15:00 前申购算今天" },
];

const KIND_LABEL: Record<OpportunityItem["kind"], string> = {
  etf: "ETF",
  stock: "股票",
  index: "指数",
  fund: "基金",
};

// 闸门：安全=绿、谨慎=琥珀、暂停=红（与做 T 闸门、播报卡片同一套颜色语义）
const GATE_STYLE: Record<OpportunityGate, string> = {
  ok: "bg-emerald-500/15 text-down",
  caution: "bg-amber-500/15 text-amber-600",
  pause: "bg-red-500/15 text-red-500",
};

// 类型 tone：up 用红（顺势/偏多）、down 用绿（超跌/反向）、neutral 用灰
const TONE_CHIP: Record<OpportunityTone, string> = {
  up: "bg-red-500/15 text-up",
  down: "bg-emerald-500/15 text-down",
  neutral: "bg-secondary text-muted-foreground",
};

// 消息面（公告关键词命中）的色调：跟 A 股习惯 + 本工程的涨跌色一致 —— 利好偏红、风险偏绿、中性灰。
// 这里说的「红/绿」是新闻性质，不是涨跌方向；但颜色跟「涨红跌绿」对齐，用户扫一眼不会理解反。
const NEWS_CHIP: Record<OpportunityNewsTone, string> = {
  good: "bg-red-500/15 text-up",
  bad: "bg-emerald-500/15 text-down",
  neutral: "bg-secondary text-muted-foreground",
  none: "bg-secondary text-muted-foreground",
};
const NEWS_DOT: Record<OpportunityNewsItem["tone"], string> = {
  good: "bg-up",
  bad: "bg-down",
  neutral: "bg-muted-foreground/60",
};

// 评级：A 金、B 中性、C 灰（只有徽标上色，卡片整体不上色，免得一屏全是红绿块）
const GRADE_STYLE: Record<OpportunityItem["grade"], string> = {
  A: "border-amber-500/50 bg-amber-500/15 text-amber-600",
  B: "border-border bg-secondary/60 text-muted-foreground",
  C: "border-border bg-secondary/30 text-muted-foreground/80",
};

const chgCls = (n: number | null | undefined) =>
  n == null ? "text-muted-foreground" : n > 0 ? "text-up" : n < 0 ? "text-down" : "text-muted-foreground";

// 类型 chip 的文字色：场内五个类型沿用原来的语义色；场外三类没有写死，按 payload.types 的 tone 走
const TYPE_CHIP_CLS: Record<string, string> = {
  breakout: "text-up",
  trend: "text-up",
  rebound: "text-down",
};
const typeCls = (key: string, tone?: OpportunityTone) =>
  TYPE_CHIP_CLS[key] ?? (tone === "up" ? "text-up" : tone === "down" ? "text-down" : "text-muted-foreground");

// 场外指标是另一套字段：用「有没有 devMa60Pct」判别，不靠 channel 强转
const isOtcMetrics = (m: OpportunityItem["metrics"]): m is OpportunityOtcMetrics => "devMa60Pct" in m;

/** 环境条：大盘标签 + 闸门 + 宽度 + 最挤的行业，再把「今天该怎么做」写成一句人话 */
function EnvBar({ env }: { env: OpportunityEnv }) {
  const r = env.regime;
  const b = env.breadth;
  return (
    <div className="card-lift anim-rise d1 rounded-xl border border-border bg-card p-3 lg:p-4">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-sm font-medium">大盘 · {r.label}</span>
        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${GATE_STYLE[r.gate]}`}
          title="闸门决定今天能不能动手：安全=按纪律做，谨慎=轻仓试，暂停=别动手">
          {r.gateLabel}
        </span>
        {r.score != null && (
          <span className="num rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
            趋势分 {fmtNum(r.score, 1)}
          </span>
        )}
        {b && (
          <span className="num rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground"
            title="全市场上涨 / 下跌家数">
            {b.label} · 涨 <span className="text-up">{b.up ?? "--"}</span> / 跌 <span className="text-down">{b.down ?? "--"}</span>
          </span>
        )}
      </div>
      {env.note && <p className="mt-1.5 text-[11px] leading-relaxed">{env.note}</p>}
      {env.hot.length > 0 && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          <span className="text-[10px] text-muted-foreground">最挤</span>
          {env.hot.map((h) => (
            <span key={h.name}
              className="num rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-600"
              title={`${h.name} 拥挤度 ${h.crowd == null ? "--" : Math.round(h.crowd)} /100${h.chg != null ? ` · 今日 ${fmtPct(h.chg)}` : ""}：人多的地方别追，只当情绪参考`}>
              {h.name} {h.crowdLabel ?? "拥挤"} {h.crowd == null ? "--" : Math.round(h.crowd)}
              {h.chg != null && <span className={chgCls(h.chg)}> {fmtPct(h.chg)}</span>}
            </span>
          ))}
        </div>
      )}
      {!r.ok && <p className="mt-1 text-[10px] text-muted-foreground">大盘趋势分取不到，闸门按「谨慎」处理</p>}
    </div>
  );
}

/** 第一次进页面：先问看场内还是场外（选完写 localStorage，之后默认记住，页面上也能随时切） */
function ChannelPicker({ onPick }: { onPick: (c: OpportunityChannel) => void }) {
  return (
    <div className="card-lift anim-rise d1 rounded-xl border border-border bg-card p-4 lg:p-5">
      <h3 className="text-sm font-semibold">先选你要看哪一种</h3>
      <div className="mt-2.5 grid gap-2 sm:grid-cols-2">
        {CHANNEL_CHOICES.map((c) => (
          <button key={c.key} type="button" onClick={() => onPick(c.key)}
            className="rounded-xl border border-border bg-secondary/30 p-3 text-left transition-colors hover:border-primary/40 hover:bg-secondary/50">
            <p className="text-[13px] font-medium">{c.title}</p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">{c.sub}</p>
            <span className="mt-2 inline-block text-[10px] text-primary">按这个看 →</span>
          </button>
        ))}
      </div>
      <p className="mt-2 text-[10px] leading-relaxed text-muted-foreground">
        选完以后默认按这个进，随时能在页面上切换。
      </p>
    </div>
  );
}

/** 展开后的指标明细：只是解释「为什么入选」，不改变买卖判断 */
function MetricGrid({ id, m }: { id: string; m: OpportunityItem["metrics"] }) {
  // 场内：量价 + 资金；场外：净值口径的均线偏离 / 区间涨跌 / 回撤 / 连涨天数
  const rows: { label: string; value: string; cls?: string }[] = isOtcMetrics(m)
    ? [
      { label: "距 MA60", value: fmtPct(m.devMa60Pct), cls: chgCls(m.devMa60Pct) },
      { label: "距 MA20", value: fmtPct(m.ma20GapPct), cls: chgCls(m.ma20GapPct) },
      { label: "RSI", value: fmtNum(m.rsi, 1) },
      { label: "近 20 日", value: fmtPct(m.ret20), cls: chgCls(m.ret20) },
      { label: "近 60 日", value: fmtPct(m.ret60), cls: chgCls(m.ret60) },
      { label: "距一年高点", value: fmtPct(m.drawdownPct), cls: chgCls(m.drawdownPct) },
      { label: "连涨天数", value: m.upDays == null ? "--" : `${m.upDays} 天` },
    ]
    : [
      { label: "量比", value: fmtNum(m.volRatio, 2) },
      { label: "RSI", value: fmtNum(m.rsi, 1) },
      { label: "距 MA20", value: fmtPct(m.ma20GapPct), cls: chgCls(m.ma20GapPct) },
      { label: "主力净流入占成交额", value: fmtPct(m.flowPct), cls: chgCls(m.flowPct) },
      { label: "20 日区间宽度", value: m.rangePct == null ? "--" : `${fmtNum(m.rangePct, 2)}%` },
      { label: "T 成本倍数", value: m.tCostMult == null ? "--" : `${fmtNum(m.tCostMult, 1)} 倍` },
    ];
  return (
    <div id={id} className="anim-fade mt-1.5 grid grid-cols-2 gap-1.5 rounded-lg border border-border bg-secondary/30 p-2 sm:grid-cols-3">
      {rows.map((x) => (
        <div key={x.label} className="min-w-0">
          <p className="truncate text-[10px] text-muted-foreground">{x.label}</p>
          <p className={`num text-[11px] font-medium ${x.cls ?? ""}`}>{x.value}</p>
        </div>
      ))}
    </div>
  );
}

/** 卡片上的消息面一行（克制：一个 chip + 计数 + 一句 summary，最多两行） */
function NewsLine({ news }: { news: OpportunityNews }) {
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[10px]">
      <span className={`shrink-0 rounded px-1.5 py-0.5 ${NEWS_CHIP[news.tone]}`}
        title={news.note}>
        消息面 · {news.toneLabel}
      </span>
      {news.goodCount > 0 && (
        <span className="shrink-0 text-muted-foreground">
          利好 <span className="num text-foreground">{news.goodCount}</span>
        </span>
      )}
      {news.badCount > 0 && (
        <span className="shrink-0 text-muted-foreground">
          {news.goodCount > 0 ? "/ " : ""}风险 <span className="num text-foreground">{news.badCount}</span>
        </span>
      )}
      <span className="min-w-0 flex-1 basis-40 text-[11px] leading-relaxed text-muted-foreground line-clamp-2">
        {news.summary}
      </span>
      {news.gradeNote && (
        <span className="shrink-0 text-[10px] text-warn">{news.gradeNote}</span>
      )}
    </div>
  );
}

/** 展开后的消息面：近 N 天公告，最多 5 条（日期 + 标题，左侧小圆点按 tone 上色） */
function NewsBlock({ id, news }: { id: string; news: OpportunityNews }) {
  return (
    <div id={id} className="anim-fade mt-1.5 rounded-lg border border-border bg-secondary/30 p-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <p className="text-[10px] font-medium">消息面 · 近 {news.days} 天公告</p>
        <p className="num text-[10px] text-muted-foreground">
          共 {news.total} 条
          {news.goodCount > 0 ? ` · 利好 ${news.goodCount}` : ""}
          {news.badCount > 0 ? ` · 风险 ${news.badCount}` : ""}
        </p>
      </div>
      {news.items.length > 0 && (
        <ul className="mt-1 space-y-0.5">
          {news.items.slice(0, 5).map((n, k) => (
            <li key={`${n.date}-${k}`} className="flex items-start gap-1.5 text-[11px] leading-relaxed">
              <i className={`mt-1.5 size-1 shrink-0 rounded-full ${NEWS_DOT[n.tone]}`} />
              <span className="num shrink-0 text-[10px] text-muted-foreground">{n.date.slice(5)}</span>
              <span className="min-w-0 flex-1">
                {n.title}
                {n.hit && <span className="ml-1 text-[10px] text-muted-foreground">（命中：{n.hit}）</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-1 text-[10px] leading-relaxed text-muted-foreground">{news.note}</p>
    </div>
  );
}

function OppCard({ item, meta, channel, open, index, onToggle, onGotoWatch }: {
  item: OpportunityItem;
  meta: OpportunityType | undefined;
  channel: OpportunityChannel;
  open: boolean;
  index: number;
  onToggle: () => void;
  onGotoWatch: (code: string) => void;
}) {
  const panelId = `opp-metrics-${item.code}`;
  const isOtc = channel === "otc";
  // 消息面可能整个缺 / ok=false：那种情况一行都不占，别留「暂无消息」的占位
  const news = item.news?.ok ? item.news : null;
  // 场外全是单位净值（1.8342 这种），标签要说「净值」，别让人当成盘中价
  const levels: { label: string; value: string; cls: string; title?: string }[] = [
    { label: isOtc ? "观察净值" : "观察价", value: fmtNum(item.entry, item.decimals), cls: "text-foreground" },
    { label: isOtc ? "支撑净值" : "支撑", value: fmtNum(item.support, item.decimals), cls: "text-down" },
    { label: isOtc ? "压力净值" : "压力", value: fmtNum(item.resistance, item.decimals), cls: "text-up" },
    { label: isOtc ? "失效净值" : "失效", value: fmtNum(item.stop, item.decimals), cls: "text-down" },
    {
      label: "盈亏比",
      value: item.rr == null ? "--" : `1 : ${item.rr.toFixed(1)}`,
      cls: "text-foreground",
      // 场外的盈亏比是粗口径（没有盘中止损），后端给了说明就挂在 title 上
      title: isOtc ? item.rrNote ?? undefined : undefined,
    },
  ];
  const hasWin = item.winRate != null && item.samples != null;
  return (
    <article
      className={`card-lift anim-rise d${(index % 6) + 1} rounded-xl border bg-card p-3 lg:p-4 ${
        open ? "border-primary/35" : "border-border"
      }`}>
      {/* 卡主体：鼠标点哪儿都能展开/收起明细；键盘和读屏走下方那个「指标明细」真按钮 */}
      <div onClick={onToggle} className="cursor-pointer">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-medium">{item.name}</span>
              <span className="num shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">{item.code}</span>
              <span className="shrink-0 rounded bg-secondary/60 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                {KIND_LABEL[item.kind] ?? item.kind}
              </span>
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              {isOtc && <span className="text-[10px] text-muted-foreground">净值</span>}
              <span className="num text-sm font-medium">{fmtNum(item.price, item.decimals)}</span>
              <span className={`num text-[11px] ${chgCls(item.chg)}`}>{fmtPct(item.chg)}</span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <span className={`rounded px-1.5 py-0.5 text-[10px] ${TONE_CHIP[meta?.tone ?? "neutral"]}`}
              title={meta ? `${meta.desc} —— ${meta.action}` : undefined}>
              {item.typeLabel}
            </span>
            <span className="num text-lg font-semibold leading-none">{Math.round(item.score)}</span>
            <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium leading-none ${GRADE_STYLE[item.grade]}`}
              title={`评级 ${item.grade}：A=结构最清楚，B=可以看，C=只在没别的选择时看`}>
              {item.grade}
            </span>
          </div>
        </div>

        {/* 关键位小网格：全都是价格，null 一律 -- */}
        <div className="mt-2 grid grid-cols-3 gap-1.5 sm:grid-cols-5">
          {levels.map((x) => (
            <div key={x.label} className="rounded-lg border border-border bg-secondary/30 px-2 py-1" title={x.title}>
              <p className="text-[10px] text-muted-foreground">{x.label}</p>
              <p className={`num text-[11px] font-medium ${x.cls}`}>{x.value}</p>
            </div>
          ))}
        </div>

        {news && <NewsLine news={news} />}

        {/* 为什么是现在：2-4 条人话 */}
        <ul className="mt-1.5 space-y-0.5">
          {item.reasons.map((r, k) => (
            <li key={`${k}-${r}`} className="flex gap-1.5 text-[11px] leading-relaxed">
              <i className="mt-1.5 size-1 shrink-0 rounded-full bg-primary/60" />
              <span>{r}</span>
            </li>
          ))}
        </ul>
      </div>

      <button type="button" onClick={onToggle} aria-expanded={open}
        aria-controls={news ? `${panelId} ${panelId}-news` : panelId}
        className="mt-1 text-[10px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
        {open ? "收起指标明细 ▴" : "指标明细 ▾"}
      </button>

      {open && <MetricGrid id={panelId} m={item.metrics} />}
      {open && news && <NewsBlock id={`${panelId}-news`} news={news} />}

      {/* 失效条件 + 净值日 + 历史胜率 + 去看盘 */}
      <div className="mt-2 flex flex-wrap items-end justify-between gap-2 border-t border-border pt-2">
        <p className="min-w-0 flex-1 basis-40 text-[10px] leading-relaxed text-muted-foreground">
          失效：{item.invalidate || "--"}
        </p>
        <div className="flex shrink-0 items-center gap-2">
          {isOtc && item.navDate && (
            <span className="num text-[10px] text-muted-foreground" title="这条净值是哪一天的">
              净值日 {item.navDate}
            </span>
          )}
          <span className="num text-[10px] text-muted-foreground"
            title="同类策略在该标的历史胜率，只是参考，不是这次的概率">
            {hasWin ? `胜率 ${Math.round(item.winRate as number)}%（${item.samples} 次）` : "胜率样本不足"}
          </span>
          <Button size="xs" variant="outline" onClick={() => onGotoWatch(item.code)}
            title={`去看 ${item.name}（${item.code}）的盘面`}>
            看盘 →
          </Button>
        </div>
      </div>
    </article>
  );
}

// 态度色（纯文字用这个；徽标继续用 TONE_CHIP）
const toneText = (t: OpportunityTone) =>
  t === "up" ? "text-up" : t === "down" ? "text-down" : "text-muted-foreground";

/** 按板块看场外里的一只基金：名称 + 份额 + 位置 + 近一年/回撤/规模，行尾「加自选」「看盘 →」 */
function PickRow({ fund, watched, watchReady, onToggleWatch, onGotoWatch }: {
  fund: OtcPickFund;
  watched: boolean;
  watchReady: boolean;
  onToggleWatch: (code: string, name?: string | null) => void;
  onGotoWatch: (code: string) => void;
}) {
  // 综合分/评级/净值/夏普/费率只进 title，别占版面：这块是「比一比」，不是第二份机会清单
  const tips = [
    `${fund.name}（${fund.code6}）`,
    `同类综合分 ${Math.round(fund.score)} · 评级 ${fund.grade}`,
    fund.nav != null ? `单位净值 ${fmtNum(fund.nav, 4)}（${fund.navDate || "--"}）` : null,
    fund.sharpe1y != null ? `近一年夏普 ${fmtNum(fund.sharpe1y, 2)}` : null,
    fund.ratePct != null ? `申购费率 ${fmtPct(fund.ratePct, false)}` : null,
  ].filter(Boolean).join(" · ");
  return (
    <div className="rounded-lg border border-border bg-secondary/25 px-2 py-1.5" title={tips}>
      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
        <span className="min-w-0 flex-1 basis-32 truncate text-[12px] font-medium" title={fund.name}>
          {fund.name}
        </span>
        {fund.shareClass && (
          <span className="shrink-0 rounded bg-secondary px-1 py-0.5 text-[10px] text-muted-foreground"
            title={`份额类别 ${fund.shareClass}：A 类一般收申购费、C 类收销售服务费，持有期不同费用不同`}>
            {fund.shareClass}
          </span>
        )}
        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${TONE_CHIP[fund.verdictTone]}`}
          title={`当前净值位置：${fund.verdictLabel}`}>
          {fund.verdictLabel}
        </span>
        <div className="ml-auto flex shrink-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className={`num text-[11px] ${chgCls(fund.ret1yPct)}`} title="近一年收益（净值口径）">
            近一年 {fmtPct(fund.ret1yPct)}
          </span>
          <span className={`num text-[11px] ${chgCls(fund.maxDrawdownPct)}`} title="近一年最大回撤（净值口径，负数）">
            回撤 {fmtPct(fund.maxDrawdownPct)}
          </span>
          <span className="num text-[11px] text-muted-foreground" title="基金规模（亿元），取不到时显示 --">
            规模 {fund.scaleYi == null ? "--" : `${fmtNum(fund.scaleYi, 2)} 亿`}
          </span>
        </div>
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
        {fund.reasons.length > 0 ? (
          <span className="min-w-0 flex-1 basis-40 text-[10px] leading-relaxed text-muted-foreground">
            {fund.reasons.join(" · ")}
          </span>
        ) : <span />}
        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="xs" variant="outline" disabled={!watchReady}
            onClick={() => onToggleWatch(fund.code, fund.name)}
            title={!watchReady ? "正在读取你的自选…" : watched ? "从自选里去掉" : "加进自选，之后在看盘页能直接点开"}>
            {watched ? "已在自选 ★" : "加自选 ☆"}
          </Button>
          <Button size="xs" variant="outline" onClick={() => onGotoWatch(fund.code)}
            title={`去看 ${fund.name}（${fund.code6}）的净值走势`}>
            看盘 →
          </Button>
        </div>
      </div>
    </div>
  );
}

/** 一个板块一张卡：板块名 + 节点徽标 + 理由 + 板块指标 chips + 你持有的 + 1-3 只参考基金 + 对比结论 */
function PickGroupCard({ g, index, inWatch, watchReady, onToggleWatch, onGotoWatch }: {
  g: OtcPickGroup;
  index: number;
  inWatch: (code: string) => boolean;
  watchReady: boolean;
  onToggleWatch: (code: string, name?: string | null) => void;
  onGotoWatch: (code: string) => void;
}) {
  const signals = g.signals ?? [];
  const mine = g.mine ?? [];
  return (
    <article className={`card-lift anim-rise d${(index % 6) + 1} rounded-xl border border-border bg-card p-3 lg:p-4`}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="min-w-0 truncate text-sm font-medium">{g.industryLabel || g.industry}</span>
        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${TONE_CHIP[g.stateTone]}`}
          title={`板块节点：${g.stateLabel}`}>
          {g.stateLabel}
        </span>
        {g.group && <span className="shrink-0 text-[10px] text-muted-foreground/70">{g.group}</span>}
        <span className="num ml-auto shrink-0 text-[10px] text-muted-foreground">{g.funds.length} 只参考</span>
      </div>

      <p className="mt-1 text-[11px] leading-relaxed">{g.why}</p>

      <SignalChips signals={signals} className="mt-1.5" />

      {mine.length > 0 && (
        <p className="mt-1.5 text-[10px] leading-relaxed text-muted-foreground">
          你持有：
          {mine.map((m, k) => (
            <span key={m.code}>
              {k > 0 && "、"}
              <span className="text-foreground/80">{m.name}</span>
              {m.ret1yPct != null && <span className={`num ${chgCls(m.ret1yPct)}`}> {fmtPct(m.ret1yPct)}</span>}
              {m.rankInIndustry != null && m.totalInIndustry != null && (
                <span className="num text-muted-foreground/70">
                  {` 同类 ${m.rankInIndustry}/${m.totalInIndustry}`}
                </span>
              )}
            </span>
          ))}
        </p>
      )}

      <div className="mt-1.5 space-y-1.5">
        {g.funds.map((f) => (
          <PickRow key={f.code} fund={f} watched={inWatch(f.code)} watchReady={watchReady}
            onToggleWatch={onToggleWatch} onGotoWatch={onGotoWatch} />
        ))}
      </div>

      {g.line && (
        <p className="mt-2 border-t border-border pt-1.5 text-[11px] leading-relaxed text-muted-foreground">{g.line}</p>
      )}
    </article>
  );
}

/** 板块指标 chips：买侧 / 卖侧共用同一套样式（label 灰、value 按 tone 上色） */
function SignalChips({ signals, className = "" }: { signals: PickSignal[]; className?: string }) {
  if (signals.length === 0) return null;
  return (
    <div className={`flex flex-wrap items-center gap-1 ${className}`}>
      {signals.map((x, k) => (
        <span key={`${k}-${x.label}`} className="rounded bg-secondary/60 px-1.5 py-0.5 text-[10px]">
          <span className="text-muted-foreground">{x.label}</span>{" "}
          <span className={`num ${toneText(x.tone)}`}>{x.value}</span>
        </span>
      ))}
    </div>
  );
}

/** 该减的板块：一张卡一个板块（竖排单列，这是要动手的事，比参考清单更显眼） */
function SellBoardCard({ b, onGotoWatch }: { b: OtcSellBoard; onGotoWatch: (code: string) => void }) {
  const mine = (b.mine ?? []).slice(0, 3);
  return (
    <article className="card-lift anim-rise rounded-xl border border-border bg-card p-3 lg:p-4">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="min-w-0 truncate text-sm font-medium">{b.industryLabel || b.industry}</span>
        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${TONE_CHIP[b.stateTone]}`}
          title={`板块节点：${b.stateLabel}`}>
          {b.stateLabel}
        </span>
        {b.group && <span className="shrink-0 text-[10px] text-muted-foreground/70">{b.group}</span>}
      </div>

      <p className="mt-1 text-[11px] leading-relaxed">{b.why}</p>

      <SignalChips signals={b.signals ?? []} className="mt-1.5" />

      {mine.length > 0 && (
        <div className="mt-1.5 space-y-0.5">
          <p className="text-[10px] text-muted-foreground">你持有：</p>
          {mine.map((m) => (
            <div key={m.code} className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
              <span className="min-w-0 truncate text-[11px] text-foreground/80" title={m.name}>{m.name}</span>
              {m.ret1yPct != null && (
                <span className={`num shrink-0 text-[10px] ${chgCls(m.ret1yPct)}`} title="近一年收益（净值口径）">
                  {fmtPct(m.ret1yPct)}
                </span>
              )}
              {m.code && (
                <Button size="xs" variant="outline" className="ml-auto shrink-0"
                  onClick={() => onGotoWatch(m.code)} title={`去看 ${m.name} 的净值走势`}>
                  看盘 →
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      {b.action && (
        <p className={`mt-1.5 text-[11px] leading-relaxed ${toneText(b.stateTone)}`} title="动作建议：先按这个顺序做，别一次全砍">
          → {b.action}
        </p>
      )}
    </article>
  );
}

/** 卖出侧小区块：「该减的板块」；只提醒自己持有的板块 —— sells 为空时整块（含小标题）不渲染 */
function SellBoards({ sells, onGotoWatch }: {
  sells: OtcSellBoard[];
  onGotoWatch: (code: string) => void;
}) {
  if (sells.length === 0) return null;
  return (
    <section className="space-y-1.5">
      <div className="flex flex-wrap items-baseline justify-between gap-1.5">
        <h4 className="text-[13px] font-semibold">该减的板块</h4>
        <span className="text-[10px] text-muted-foreground">只提醒你自己持有的板块</span>
      </div>
      <div className="space-y-2">
        {sells.map((b, i) => <SellBoardCard key={`${b.industry}-${i}`} b={b} onGotoWatch={onGotoWatch} />)}
      </div>
    </section>
  );
}

/** 块标题：标题 + 一句口径（两块共用，空状态也保留这一块） */
function PicksHeader() {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-1.5">
      <h3 className="text-sm font-semibold">按板块看场外</h3>
      <span className="text-[10px] text-muted-foreground">
        板块到了可以开仓 / 补仓的节点，再从同板块里挑几只数据更好的 —— 先加自选盯着，别急着买
      </span>
    </div>
  );
}

/** 按板块看场外整块：只在场外渠道出现；取不到数据也留着这块（显示一句话，不报错） */
function PicksBlock({ picks, inWatch, watchReady, onToggleWatch, onGotoWatch }: {
  picks: OpportunityPicks;
  inWatch: (code: string) => boolean;
  watchReady: boolean;
  onToggleWatch: (code: string, name?: string | null) => void;
  onGotoWatch: (code: string) => void;
}) {
  const groups = picks.groups ?? [];
  const sells = picks.sells ?? [];
  if (!picks.ok || groups.length === 0) {
    // 这是用户明确要的功能位：没数据也留一块虚线卡说明「现在为什么没得看」，不整块消失
    // （买侧没得看的时候，卖出侧提醒照样要显示 —— 该减的板块和有没有买点无关）
    return (
      <section className="space-y-2">
        <PicksHeader />
        <SellBoards sells={sells} onGotoWatch={onGotoWatch} />
        <div className="rounded-xl border border-dashed border-border bg-card p-3">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {picks.note || "现在没有可以按板块参考的场外基金 —— 先把持仓或自选里的场外基金加几只。"}
          </p>
        </div>
      </section>
    );
  }
  return (
    <section className="space-y-2">
      <PicksHeader />

      {/* 大盘闸门提醒：闸门不让开新仓时，这里的意思就是「先加自选，别急着买」 */}
      {picks.gate && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-secondary/30 px-2 py-1">
          <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${TONE_CHIP[picks.gate.tone]}`}>
            {picks.gate.label}
          </span>
          <span className="min-w-0 text-[11px] leading-relaxed text-muted-foreground">{picks.gate.text}</span>
        </div>
      )}

      {/* 该减的板块排在最前面（买侧卡片之前）：要动手的事先看到 */}
      <SellBoards sells={sells} onGotoWatch={onGotoWatch} />

      <div className="grid items-start gap-2.5 lg:grid-cols-2">
        {groups.map((g, i) => (
          <PickGroupCard key={`${g.industry}-${i}`} g={g} index={i}
            inWatch={inWatch} watchReady={watchReady}
            onToggleWatch={onToggleWatch} onGotoWatch={onGotoWatch} />
        ))}
      </div>

      {picks.note && (
        <p className="text-[10px] leading-relaxed text-muted-foreground">
          {picks.note}
          <span className="num ml-1 text-muted-foreground/75">
            （板块 {picks.universe?.industries ?? "--"} · 搜到 {picks.universe?.searched ?? "--"} · 评估 {picks.universe?.evaluated ?? "--"}
            {picks.cached ? " · 缓存" : ""}）
          </span>
        </p>
      )}
    </section>
  );
}

export default function Opportunities({ userId, onGotoWatch, onGotoPositions }: {
  userId: string;
  /** 点「看盘 →」：把代码交给 App，由 App 切到看盘页并带上这个标的 */
  onGotoWatch: (code: string) => void;
  /** 场外空状态里「去持仓添加」的可点跳转 */
  onGotoPositions: () => void;
}) {
  // 渠道：第一次进来是 null（先问一次），选完写 localStorage，以后再进直接按记住的走
  const [channel, setChannel] = useState<OpportunityChannel | null>(() => {
    try {
      const v = localStorage.getItem(CHANNEL_KEY);
      return v === "exchange" || v === "otc" ? v : null;
    } catch { return null; }
  });
  const [scope, setScope] = useState<OpportunityScope>(() => {
    try { return localStorage.getItem(SCOPE_KEY) === "mine" ? "mine" : "pool"; } catch { return "pool"; }
  });
  const [typeKey, setTypeKey] = useState<"all" | OpportunityTypeKey>("all");
  const [data, setData] = useState<OpportunityPayload | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  // 展开明细可以同时开多条：记在 map 里，不占接口数据
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const reqId = useRef(0);
  // 自选（= 设置 → 自选，存的是 settings.watchlist）：按板块参考里能直接「加自选」，逻辑照 Watch 页
  const [settingsRaw, setSettingsRaw] = useState<Record<string, unknown> | null>(null);
  const [watchlist, setWatchlist] = useState<WatchlistEntry[]>([]);
  const [watchReady, setWatchReady] = useState(false);

  // 场外没有统一候选池（后端 scope=pool 恒返回空），范围固定走「我的基金」= scope=mine
  const effScope: OpportunityScope = channel === "otc" ? "mine" : scope;

  // keepOld：手动重扫时失败就保留上一次的清单（只弹一句提示），首屏/切范围失败才整块报错
  const load = useCallback(async (keepOld = false) => {
    if (!channel) return; // 还没选场内 / 场外，先别扫
    const my = ++reqId.current;
    setBusy(true);
    try {
      const d = (await apiGet("opportunities", {
        scope: effScope, channel, user_id: userId,
      })) as unknown as OpportunityPayload;
      if (my !== reqId.current) return;
      setData(d);
      setError(false);
      // 选中的类型在这批数据里 0 条就回到「全部」，否则会看到「有 12 个候选但列表空白」
      setTypeKey((prev) => (prev !== "all" && (d.counts?.byType?.[prev] ?? 0) <= 0 ? "all" : prev));
    } catch (e) {
      if (my !== reqId.current) return;
      if (keepOld) {
        toast.error("这次扫描没成功，先看上次的清单", {
          description: e instanceof Error ? e.message : undefined,
          duration: 6000,
        });
      } else {
        setError(true);
        setData(null);
      }
    } finally {
      if (my === reqId.current) setBusy(false);
    }
  }, [channel, effScope, userId]);

  // 进入页面、切范围、切渠道（load 变了）都重新扫描一次；还没选渠道时不扫
  useEffect(() => { if (channel) void load(false); }, [channel, load]);

  // 自选：进页面拉一次（取不到就当空，不打扰）；只在第一次进页面请求，切渠道不重拉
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
      } finally {
        if (alive) setWatchReady(true);
      }
    })();
    return () => { alive = false; };
  }, [userId]);

  // 提示：本文件没有 App 传来的 notify（不加 props），用项目统一的 sonner toast
  const notify = useCallback((msg: string, kind: "ok" | "err" = "ok") => {
    if (kind === "err") toast.error(msg);
    else toast.success(msg);
  }, []);

  const inWatch = useCallback((c: string) => watchlist.some((w) => w.code === c), [watchlist]);

  // 加/取消自选：乐观更新 + 失败回滚（set_settings 是整份覆盖，所以带上原 settings 一起提交）
  const toggleWatch = useCallback(async (c: string, name?: string | null) => {
    if (!userId) return;
    if (!watchReady) { notify("自选还在读取，稍等一下再点", "err"); return; }
    const has = watchlist.some((w) => w.code === c);
    const next: WatchlistEntry[] = has
      ? watchlist.filter((w) => w.code !== c)
      : [...watchlist, { code: c, name: String(name ?? c).trim().slice(0, 24) || c }];
    if (next.length > 20) {
      notify("自选已满 20 个，先去「看盘」删一个", "err");
      return;
    }
    const prev = watchlist;
    setWatchlist(next);
    try {
      await apiPost("set_settings", { user_id: userId, data: { ...(settingsRaw ?? {}), watchlist: next } });
      setSettingsRaw((v) => ({ ...(v ?? {}), watchlist: next }));
      notify(has ? "已从自选移除" : "已加自选");
    } catch (e) {
      setWatchlist(prev);
      notify(e instanceof Error ? e.message : "自选保存失败", "err");
    }
  }, [userId, watchlist, settingsRaw, watchReady, notify]);

  const pickChannel = useCallback((next: OpportunityChannel) => {
    if (next === channel) return;
    setChannel(next);
    setTypeKey("all"); // 两套口径的类型和指标完全不同，筛选必须回到「全部」
    setExpanded({});
    setData(null); // 别拿场内卡片顶着场外标签渲染：清掉旧数据走骨架
    setError(false);
    setBusy(true); // 紧接着那次扫描会自己收尾；先盖上骨架，避免中间闪一帧空白
    try { localStorage.setItem(CHANNEL_KEY, next); } catch { /* 隐私模式忽略 */ }
  }, [channel]);

  const pickScope = useCallback((next: OpportunityScope) => {
    setScope(next);
    setTypeKey("all"); // 换候选集合时回到「全部」，别让旧筛选把新结果藏起来
    try { localStorage.setItem(SCOPE_KEY, next); } catch { /* 隐私模式忽略 */ }
  }, []);

  const refresh = useCallback(() => { if (channel) void load(true); }, [channel, load]);

  const toggle = useCallback((code: string) => {
    setExpanded((prev) => ({ ...prev, [code]: !prev[code] }));
  }, []);

  const typeMeta = useMemo(() => {
    const map: Partial<Record<OpportunityTypeKey, OpportunityType>> = {};
    for (const t of data?.types ?? []) map[t.key] = t;
    return map;
  }, [data]);

  const items = useMemo(() => {
    const list = data?.items ?? [];
    return typeKey === "all" ? list : list.filter((x) => x.type === typeKey);
  }, [data, typeKey]);

  const typeLabel = typeKey === "all" ? "全部" : (typeMeta[typeKey]?.label ?? typeKey);
  // 场外统一叫「我的基金」，场内沿用精选池 / 我的自选
  const scopeLabel = channel === "otc" ? "我的基金" : (SCOPES.find((s) => s.key === scope)?.label ?? "精选池");
  const isOtc = channel === "otc";

  return (
    <div className="space-y-3">
      {/* 标题区：找机会 + 扫描时间 + 重新扫描 */}
      <div className="card-lift anim-rise rounded-xl border border-border bg-card p-3 lg:p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">找机会</h2>
          <div className="flex items-center gap-2">
            {channel ? (
              <>
                <span className="num text-[10px] text-muted-foreground">
                  {data?.as_of ? `更新 ${data.as_of}` : "还没有扫描结果"}
                  {data?.cached ? "（缓存）" : ""}
                </span>
                <Button size="sm" variant="outline" onClick={refresh} disabled={busy} aria-busy={busy}>
                  {busy ? "扫描中…" : "重新扫描"}
                </Button>
              </>
            ) : (
              <span className="text-[10px] text-muted-foreground">先选场内还是场外，再扫候选</span>
            )}
          </div>
        </div>
      </div>

      {!channel ? (
        // 第一次进页面：先问一次（选完写 localStorage，以后默认按这个进）
        <ChannelPicker onPick={pickChannel} />
      ) : busy && !data ? (
        // 首屏骨架：与 App 里的首屏骨架同一写法
        <div className="space-y-3">
          {[76, 96, 150].map((h, i) => (
            <div key={i} className={`skeleton d${i + 1} rounded-xl`} style={{ height: h }} />
          ))}
          <p className="text-center text-xs text-muted-foreground">
            {isOtc ? "正在按净值扫一遍持仓和自选里的基金…" : "正在扫一遍价格和结构…"}
          </p>
        </div>
      ) : error && !data ? (
        <div className="rounded-xl border border-destructive/40 bg-card p-6 text-center">
          <p className="text-sm font-medium text-destructive">找机会暂时不可用</p>
          <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
            扫描接口没给结果（行情源偶发超时，或后端还没上线）。看盘、持仓不受影响。
          </p>
          <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
            <Button size="sm" variant="outline" onClick={() => void load(false)} disabled={busy}>
              重试
            </Button>
            {/* 报错时也别把人锁在一个渠道里：这里能直接切回去（正常时用上面那排渠道 pill） */}
            <Button size="sm" variant="outline" onClick={() => pickChannel(isOtc ? "exchange" : "otc")}>
              切到{isOtc ? "场内" : "场外"}
            </Button>
          </div>
        </div>
      ) : data ? (
        <>
          <EnvBar env={data.env} />

          {/* 渠道 + 范围 + 类型 chips */}
          <div className="card-lift anim-rise d2 rounded-xl border border-border bg-card p-3 lg:p-4">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] text-muted-foreground">渠道</span>
              {CHANNELS.map((c) => (
                <button key={c.key} type="button" onClick={() => pickChannel(c.key)} aria-pressed={channel === c.key}
                  title={c.full}
                  className={`tab-pill rounded-full border px-2.5 py-1 text-xs transition-colors ${
                    channel === c.key
                      ? "border-primary/50 bg-primary/10 font-medium text-primary"
                      : "border-border text-muted-foreground hover:border-primary/40 hover:text-foreground"
                  }`}>
                  {c.label}
                </button>
              ))}
              <span className="num ml-auto text-[10px] text-muted-foreground">{data.counts.total} 个候选</span>
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border pt-2">
              <span className="text-[10px] text-muted-foreground">范围</span>
              {isOtc ? (
                <>
                  {/* 场外没有统一候选池，范围固定是「我的基金」= 持仓 + 自选里的基金 */}
                  <span className="tab-pill rounded-full border border-primary/50 bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">
                    我的基金
                  </span>
                  <span className="text-[10px] leading-relaxed text-muted-foreground">
                    机会只扫你自己的基金；下面按板块给参考
                  </span>
                </>
              ) : (
                SCOPES.map((s) => (
                  <button key={s.key} type="button" onClick={() => pickScope(s.key)} aria-pressed={scope === s.key}
                    className={`tab-pill rounded-full border px-2.5 py-1 text-xs transition-colors ${
                      scope === s.key
                        ? "border-primary/50 bg-primary/10 font-medium text-primary"
                        : "border-border text-muted-foreground hover:border-primary/40 hover:text-foreground"
                    }`}>
                    {s.label}
                  </button>
                ))
              )}
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-border pt-2">
              <span className="text-[10px] text-muted-foreground">类型</span>
              <button type="button" onClick={() => setTypeKey("all")} aria-pressed={typeKey === "all"}
                className={`tab-pill rounded-full border px-2.5 py-1 text-xs transition-colors ${
                  typeKey === "all"
                    ? "border-primary/50 bg-primary/10 font-medium text-primary"
                    : "border-border text-muted-foreground hover:border-primary/40 hover:text-foreground"
                }`}>
                全部 ({data.counts.total})
              </button>
              {data.types.map((t) => {
                const n = data.counts.byType?.[t.key] ?? 0;
                const on = typeKey === t.key;
                return (
                  <button key={t.key} type="button" onClick={() => setTypeKey(t.key)} disabled={n <= 0}
                    aria-pressed={on} aria-disabled={n <= 0}
                    title={`${t.desc} —— ${t.action}`}
                    className={`tab-pill rounded-full border px-2.5 py-1 text-xs transition-colors ${
                      n <= 0
                        ? "cursor-not-allowed border-border/60 text-muted-foreground/40"
                        : on
                          ? "border-primary/50 bg-primary/10 font-medium text-primary"
                          : "border-border text-muted-foreground hover:border-primary/40 hover:text-foreground"
                    }`}>
                    <span className={n <= 0 ? "" : typeCls(t.key, t.tone)}>{t.label}</span> ({n})
                  </button>
                );
              })}
            </div>
          </div>

          {/* 机会卡列表：后端已按 score 降序，前端不重排 */}
          {items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border p-6 text-center">
              <p className="text-sm leading-relaxed text-muted-foreground">
                {data.counts.total > 0 && typeKey !== "all"
                  ? `「${typeLabel}」这一类${isOtc ? "现在" : "今天"}没有符合条件的${isOtc ? "基金" : "标的"} —— ${isOtc ? "净值" : "价格"}都没到位置。`
                  : isOtc
                    ? "你的持仓和自选里，现在没有值得动手的场外基金 —— 净值没到位置，等它自己跌下来 / 站上去。"
                    : scope === "mine"
                      ? "你的自选里现在没有值得动手的机会 —— 价格没到位置，等它自己跌下来 / 站上去。"
                      : "现在没有值得动手的机会 —— 价格没到位置，等它自己跌下来 / 站上去。"}
              </p>
              <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
                {isOtc ? (
                  <>
                    还没有可扫的场外基金？去
                    <button type="button" onClick={onGotoPositions}
                      className="mx-1 underline underline-offset-2 hover:text-foreground">
                      持仓
                    </button>
                    添加一只（或先加进自选），这里就能按净值帮你找位置。
                    场外按当日净值成交，15:00 前申购算当日净值，不能做 T。
                  </>
                ) : scope === "pool" ? (
                  <>
                    也可以切到
                    <button type="button" onClick={() => pickScope("mine")}
                      className="mx-1 underline underline-offset-2 hover:text-foreground">
                      我的自选
                    </button>
                    看看自己盯着的那几只；没机会的时候空仓也是一种持仓。
                  </>
                ) : (
                  <>
                    在
                    <button type="button" onClick={() => pickScope("pool")}
                      className="mx-1 underline underline-offset-2 hover:text-foreground">
                      精选池
                    </button>
                    里也没看到合适的？那就今天不动手，盯着就行。
                  </>
                )}
              </p>
            </div>
          ) : (
            <div className={`grid items-start gap-2.5 transition-opacity lg:grid-cols-2 2xl:grid-cols-3 ${busy ? "opacity-60" : ""}`}>
              {items.map((it, i) => (
                <OppCard key={it.code} item={it} meta={typeMeta[it.type]} channel={channel} index={i}
                  open={!!expanded[it.code]} onToggle={() => toggle(it.code)} onGotoWatch={onGotoWatch} />
              ))}
            </div>
          )}

          {/* 同行业参考（只在场外出现）：自己的机会清单可以是 0 条，这里照样有得比一比 */}
          {isOtc && data.picks && (
            <PicksBlock picks={data.picks} inWatch={inWatch} watchReady={watchReady}
              onToggleWatch={toggleWatch} onGotoWatch={onGotoWatch} />
          )}

          {/* 底部口径：候选清单不是信号 */}
          <div className="anim-rise d3 rounded-xl border border-border bg-card p-3 text-[10px] leading-relaxed text-muted-foreground">
            {data.note && <p>{data.note}</p>}
            <p className={data.note ? "mt-1" : ""}>
              机会是候选清单，不是买入信号；每条都有失效条件，跌破就认错，不构成投资建议。
            </p>
            {isOtc && (
              <p className="mt-1">
                场外基金按当日净值成交：15:00 前申购算当日净值，15:00 之后算下一交易日；只能按净值申赎、不能做 T，
                所以「失效净值」是纪律提醒，不是盘中止损价。
              </p>
            )}
            <p className="num mt-1 text-muted-foreground/75">
              候选 {data.pool.candidates} · 评估 {data.pool.evaluated} · 取数失败 {data.pool.failed}
              {data.pool.byKind ? `（ETF ${data.pool.byKind.etf} + 个股 ${data.pool.byKind.stock}）` : null}
              <span className="ml-1">（范围：{scopeLabel}）</span>
            </p>
          </div>
        </>
      ) : null}
    </div>
  );
}
