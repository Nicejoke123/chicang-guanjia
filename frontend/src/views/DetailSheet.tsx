import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Area, AreaChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import {
  Sheet, SheetContent, SheetHeader, SheetTitle,
} from "@/components/ui/sheet";
import { apiGet } from "../api";
import { ACTION_META, RULE_LABELS, TYPE_LABELS, fmtMoney, fmtNum, fmtPct, pnlCls } from "../shared";
import type { FundInfoResp, FundPeriod, TodayRow, TodayStatus } from "../types";

export const STATUS_META: Record<TodayStatus, { label: string; cls: string }> = {
  realtime: { label: "实时", cls: "bg-sky-500/15 text-sky-300" },
  closed: { label: "已收盘", cls: "bg-secondary text-secondary-foreground" },
  confirmed: { label: "已更新", cls: "bg-emerald-500/15 text-emerald-300" },
  estimate: { label: "估算", cls: "bg-amber-500/15 text-amber-300" },
  pending: { label: "待更新", cls: "bg-secondary/60 text-muted-foreground" },
  none: { label: "无数据", cls: "bg-secondary/60 text-muted-foreground" },
};

export const isCountedStatus = (s: TodayStatus) =>
  s === "realtime" || s === "closed" || s === "confirmed" || s === "estimate";

// 估算行按基准显示不同徽章（指数/持仓/隔夜外盘）
export function statusMetaOf(row: TodayRow) {
  const meta = STATUS_META[row.status];
  const label = row.status === "estimate" && row.basis === "holdings" ? "粗估"
    : row.status === "estimate" && row.basis === "overseas" ? "估·隔夜外盘" : meta.label;
  return { ...meta, label };
}

const r0 = (n: number) => Math.round(n) || 0;
// 盈亏精确到分（2026-10-13 用户要求）：两位小数显示，正负号按原始值
const fmtY2 = (n: number) => `${n > 0 ? "+" : ""}${n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtScale = (yuan: number | null) => {
  if (yuan == null || !Number.isFinite(yuan)) return "--";
  if (yuan >= 1e8) return `${(yuan / 1e8).toFixed(2)} 亿元`;
  if (yuan >= 1e4) return `${(yuan / 1e4).toFixed(2)} 万元`;
  return `${r0(yuan)} 元`;
};

const RISK_LABELS: Record<string, string> = { "1": "低风险", "2": "中低风险", "3": "中风险", "4": "中高风险", "5": "高风险" };

function Cell({ label, value, cls }: { label: string; value: ReactNode; cls?: string }) {
  return (
    <div className="rounded-lg bg-secondary/60 px-2 py-2.5 text-center">
      <p className="text-[10px] text-muted-foreground">{label}</p>
      <p className={`num mt-0.5 text-sm font-medium ${cls ?? ""}`}>{value}</p>
    </div>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <p className="text-xs text-muted-foreground">
        {title}{hint && <span className="ml-1.5 opacity-80">{hint}</span>}
      </p>
      {children}
    </section>
  );
}

function PeriodTable({ periods }: { periods: FundPeriod[] }) {
  if (!periods.length) return null;
  return (
    <table className="w-full text-[11px]">
      <thead>
        <tr className="text-muted-foreground">
          <th className="py-1 text-left font-normal">区间</th>
          <th className="py-1 text-right font-normal">本基金</th>
          <th className="py-1 text-right font-normal">同类平均</th>
          <th className="py-1 text-right font-normal">沪深300</th>
          <th className="py-1 text-right font-normal">同类排名</th>
        </tr>
      </thead>
      <tbody>
        {periods.map((p) => (
          <tr key={p.key} className="border-t border-border/60">
            <td className="py-1.5 text-muted-foreground">{p.label}</td>
            <td className={`num py-1.5 text-right font-medium ${pnlCls(p.mine)}`}>{fmtPct(p.mine)}</td>
            <td className={`num py-1.5 text-right ${pnlCls(p.avg)}`}>{fmtPct(p.avg)}</td>
            <td className={`num py-1.5 text-right ${pnlCls(p.hs300)}`}>{fmtPct(p.hs300)}</td>
            <td className="num py-1.5 text-right text-muted-foreground">
              {p.rank != null && p.total ? `${p.rank}/${p.total}` : "--"}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export default function DetailSheet({ row, groupType, onClose }: {
  row: TodayRow | null;
  groupType: string;
  onClose: () => void;
}) {
  const [points, setPoints] = useState<{ date: string; price: string }[] | null>(null);
  const [info, setInfo] = useState<FundInfoResp | null>(null);
  const isFund = groupType === "fund";
  const key = row?.code;

  useEffect(() => {
    setPoints(null);
    setInfo(null);
    if (!key) return;
    apiGet("history", { code: key, days: "60" })
      .then((r) => setPoints((r as { points: { date: string; price: string }[] }).points))
      .catch(() => setPoints([]));
    if (isFund) {
      apiGet("fundinfo", { code: key })
        .then((r) => setInfo(r as unknown as FundInfoResp))
        .catch(() => setInfo(null));
    }
  }, [key, isFund]);

  const meta = row ? statusMetaOf(row) : null;
  const pf = info?.profile ?? null;
  const priceLabel = isFund ? "最新净值" : groupType === "gold" ? "现价（元/克）" : "现价";
  const shownPrice = row?.price ?? pf?.nav ?? null;
  const unit = groupType === "gold" ? "克" : isFund ? "份" : "股";

  return (
    <Sheet open={!!row} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="bottom" className="max-h-[86dvh] overflow-y-auto">
        <SheetHeader>
          <SheetTitle>
            {row?.name}
            <span className="ml-2 text-xs font-normal text-muted-foreground">{row?.code}</span>
            {meta && (
              <span className={`ml-2 rounded px-1.5 py-0.5 align-middle text-[10px] font-normal ${meta.cls}`}>
                {meta.label}
              </span>
            )}
          </SheetTitle>
        </SheetHeader>

        {row && (
          <div className="mt-2 space-y-5 px-4 pb-8">
            {/* 今日 */}
            <div className="grid grid-cols-3 gap-2 text-center">
              <Cell label={`${isFund ? "当日（预估）涨跌" : "当日涨跌"}`}
                value={fmtPct(row.day_pct)} cls={pnlCls(isCountedStatus(row.status) ? row.day_pct : null)} />
              <Cell label="当日收益" value={row.day_amount == null ? "--" : fmtY2(row.day_amount)}
                cls={pnlCls(row.day_amount == null ? null : (isCountedStatus(row.status) ? r0(row.day_amount) : null))} />
              <Cell label="持仓市值" value={row.market_value == null ? "--" : fmtMoney(row.market_value)} />
            </div>
            <div className="grid grid-cols-3 gap-2 text-center">
              <Cell label={priceLabel} value={shownPrice == null ? "--" : fmtNum(shownPrice, groupType === "gold" ? 2 : 4)} />
              <Cell label="成本价" value={row.cost_price ? fmtNum(row.cost_price, 4) : "--"} />
              <Cell label="累计浮动盈亏"
                value={row.pnl_pct == null ? "--"
                  : `${fmtPct(row.pnl_pct)} ${row.pnl_amount == null ? "" : fmtY2(row.pnl_amount)}`}
                cls={pnlCls(row.pnl_pct)} />
            </div>
            <p className="text-[11px] leading-relaxed text-muted-foreground">
              {row.quantity != null ? `${fmtNum(row.quantity, 2)} ${unit} · ` : ""}
              持有 {row.days_held ?? "--"} 天
              {row.ref_date ? ` · 收益数据截至 ${row.ref_date}` : ""}
              {row.bank ? ` · 报价渠道：${row.bank}` : ""}
              {row.status === "pending" && row.is_qdii ? " · QDII 净值约 T+2 公布" : ""}
              {isFund ? " · 场外基金净值为 T+1 确认价，无实时行情" : ""}
              {groupType === "gold" ? " · 信号基于上金所Au99.99基准价，银行买卖实际成交价以银行App为准" : ""}
            </p>

            {/* 最新建议 */}
            {row.advice && (
              <Section title="最新建议" hint={`${row.advice.advice_date} · 规则引擎产物，仅供参考`}>
                <div className="rounded-lg border border-border bg-card/60 p-3">
                  <div className="flex items-center gap-2">
                    <span className={`rounded px-1.5 py-0.5 text-[10px] ${ACTION_META[row.advice.action]?.cls ?? "bg-secondary text-secondary-foreground"}`}>
                      {ACTION_META[row.advice.action]?.label ?? row.advice.action}
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      {row.advice.rule_id} {RULE_LABELS[row.advice.rule_id] ?? ""}
                    </span>
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed">{row.advice.reason}</p>
                </div>
              </Section>
            )}

            {/* 走势 */}
            <Section title="近 60 日走势" hint="收盘快照">
              <div className="h-40">
                {points == null ? (
                  <p className="pt-16 text-center text-xs text-muted-foreground">加载中…</p>
                ) : points.length < 2 ? (
                  <p className="pt-16 text-center text-xs text-muted-foreground">快照积累中，暂不足以绘图</p>
                ) : (
                  <ResponsiveContainer>
                    <AreaChart data={points.map((p) => ({ ...p, v: Number(p.price) }))}>
                      <defs>
                        <linearGradient id="tg" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.35} />
                          <stop offset="100%" stopColor="var(--primary)" stopOpacity={0} />
                        </linearGradient>
                      </defs>
                      <XAxis dataKey="date" hide />
                      <YAxis domain={["auto", "auto"]} hide />
                      <Tooltip
                        labelStyle={{ color: "var(--foreground)" }}
                        formatter={(v) => [fmtNum(Number(v), 4), "价格"] as [string, string]}
                        contentStyle={{ background: "var(--popover)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }}
                      />
                      <Area type="monotone" dataKey="v" stroke="var(--primary)" fill="url(#tg)" strokeWidth={1.5} />
                    </AreaChart>
                  </ResponsiveContainer>
                )}
              </div>
            </Section>

            {/* 基金档案 */}
            {isFund && (
              <Section title="基金档案" hint={pf ? `${TYPE_LABELS.fund} · 数据来源：天天基金公开数据` : undefined}>
                {!pf ? (
                  <p className="text-xs text-muted-foreground">档案加载中…</p>
                ) : (
                  <div className="space-y-2">
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-[11px]">
                      {[
                        ["类型", pf.ftype], ["基金公司", pf.company],
                        ["成立日期", pf.estab_date], ["基金规模", fmtScale(pf.scale_yuan)],
                        ["风险等级", pf.risk_level != null ? `${pf.risk_level} 级 ${RISK_LABELS[String(pf.risk_level)] ?? ""}`.trim() : null],
                        ["最新净值", pf.nav != null ? `${fmtNum(pf.nav, 4)}${pf.nav_date ? `（${pf.nav_date}）` : ""}` : null],
                        ["日涨跌", pf.day_pct != null ? fmtPct(pf.day_pct) : null],
                        ["累计净值", pf.cum_nav != null ? fmtNum(pf.cum_nav, 4) : null],
                        ["申购状态", pf.buy_status], ["赎回状态", pf.redeem_status],
                        ["起购金额", pf.min_buy != null ? `${pf.min_buy} 元` : null],
                        ["跟踪指数", pf.index_name],
                      ].map(([k, v]) => (
                        <div key={String(k)} className="flex justify-between gap-2 border-b border-border/40 pb-1">
                          <span className="shrink-0 text-muted-foreground">{k}</span>
                          <span className={`truncate text-right ${String(k) === "日涨跌" ? pnlCls(pf.day_pct) : ""}`}>
                            {v ?? "--"}
                          </span>
                        </div>
                      ))}
                    </div>
                    {pf.bench && (
                      <p className="text-[11px] leading-relaxed text-muted-foreground">
                        业绩比较基准：{pf.bench}
                      </p>
                    )}
                    {(pf.sharpe_1y != null || pf.max_retra_1y != null || pf.stddev_1y != null) && (
                      <div className="grid grid-cols-3 gap-2 text-center">
                        <Cell label="夏普（近1年）" value={fmtNum(pf.sharpe_1y, 2)} />
                        <Cell label="最大回撤（近1年）"
                          value={pf.max_retra_1y != null ? `${pf.max_retra_1y.toFixed(2)}%` : "--"} />
                        <Cell label="年化波动（近1年）"
                          value={pf.stddev_1y != null ? `${pf.stddev_1y.toFixed(2)}%` : "--"} />
                      </div>
                    )}
                  </div>
                )}
              </Section>
            )}

            {isFund && !!info?.periods?.length && (
              <Section title="阶段涨幅" hint="本基金 vs 同类平均 vs 沪深300">
                <div className="rounded-lg border border-border bg-card/60 px-3 py-1">
                  <PeriodTable periods={info.periods} />
                </div>
              </Section>
            )}

            {isFund && !!info?.rows?.length && (
              <Section title="持仓大头 · 前十大重仓"
                hint={info.disclosure_date ? `${info.disclosure_date} 季报披露` : "季报披露"}>
                <div className="space-y-1.5">
                  {info.rows.map((h) => (
                    <div key={`${h.market}-${h.code}`} className="text-[11px]">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="truncate">
                          {h.name ?? h.code}
                          <span className="ml-1.5 text-[10px] text-muted-foreground">{h.market}·{h.code}</span>
                          {h.change && (
                            <span className={`ml-1.5 rounded px-1 py-0.5 text-[10px] ${h.change === "减持" ? "bg-red-500/15 text-red-300" : "bg-emerald-500/15 text-emerald-300"}`}>
                              {h.change}
                            </span>
                          )}
                        </span>
                        <span className="num shrink-0">{h.weight_pct.toFixed(2)}%</span>
                      </div>
                      <div className="mt-1 h-1 rounded-full bg-secondary">
                        <div className="h-1 rounded-full bg-primary"
                          style={{ width: `${Math.max(4, (h.weight_pct / (info.rows[0]?.weight_pct || h.weight_pct)) * 100)}%` }} />
                      </div>
                    </div>
                  ))}
                </div>
              </Section>
            )}

            <p className="pt-1 text-[10px] leading-relaxed text-muted-foreground">
              当日收益为毛额（未计赎回费），估算仅供参考。
              {isFund && "阶段涨幅、重仓与风险指标来自公开数据，重仓为最近季度定期报告披露、非实时仓位。"}
              建议由规则引擎生成，仅供参考，不构成投资建议。
            </p>
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}
