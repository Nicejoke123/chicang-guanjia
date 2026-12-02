import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiGet, apiPost, ApiError } from "../api";
import { TYPE_LABELS, TYPE_ORDER, fmtMoney, fmtNum, fmtMD, weekdayCN, fmtPct, pnlCls } from "../shared";
import { DEFAULT_FEE, buildBuyLots, resolveFeeCfg, sellFeeEstimate } from "../fees";
// @ts-expect-error 无类型声明的二维码库（qrcode 1.5 不带 d.ts，按约定不额外装 @types/qrcode）
import QRCode from "qrcode";
import {
  DEFAULT_THRESHOLDS, THRESHOLD_FIELDS,
  type DcaPlan, type FeeCfg, type LookupHit, type PositionView, type TradeRow,
  type YjbAccount, type YjbApplyItem, type YjbPreview, type YjbPreviewRow, type YjbQrStart,
  type YjbQrState, type YjbStatus,
} from "../types";

const ASSET_TYPES = ["stock", "etf", "fund", "gold"] as const;

// 流水行文案。待补净值单（source=navwait，后端 M6.2 自动净值 / M6.4 金额式申购 / M10 定投自动补记）
// 在净值公布前份额或价格未知：后端按「金额式」记账时 quantity=0 且 net_amount=投入金额，
// 按「份额式」记账时 quantity 已知而 price=0。两种都要渲染成待确认文案，不能显示 0 @ 0。
function describeTrade(t: TradeRow): { main: string; pending: boolean; note: string | null } {
  const buy = t.side === "buy";
  const qty = Number(t.quantity);
  const note = t.publish_date ? `预计 ${fmtMD(t.publish_date)} 自动入账` : null; // M9
  if (t.source === "navwait") {
    if (qty === 0 && t.net_amount != null) {
      // M10：定投扣款的待确认行说「定投」，手工金额式申购说「申购」
      const verb = t.dca ? "定投" : buy ? "申购" : "赎回";
      return { main: `${verb} ¥${fmtNum(Number(t.net_amount), 2)} · 份额待折算`, pending: true, note };
    }
    return { main: `${buy ? "买入" : "卖出"} ${fmtNum(qty, 4)} 份 · 净值待确认`, pending: true, note };
  }
  return {
    main: `${buy ? "买入" : "卖出"} ${fmtNum(qty, 4)} @ ${fmtNum(Number(t.price))}`,
    pending: false, note: null,
  };
}

// M9：后端 navdates 只读接口的返回（休市表与 QDII 判定都在后端，前端只展示）
interface NavPlan {
  trade_date: string; is_trading_day: boolean; after_close: boolean;
  nav_date: string; deferred: boolean; publish_date: string; qdii: boolean;
}

export default function Positions({
  userId, positions, feeDefaults, feeCfgByPos, onChanged, notify, addSignal, onAddSignalConsumed,
}: {
  userId: string;
  positions: PositionView[];
  feeDefaults?: Partial<FeeCfg>;
  feeCfgByPos?: Record<string, FeeCfg>;
  onChanged: (opts?: { refresh?: boolean }) => void;
  notify: (msg: string, kind?: "ok" | "err") => void;
  addSignal: number;
  /** 弹窗已打开：让 App 把 addSignal 清零，避免切走再回来又弹一次 */
  onAddSignalConsumed: () => void;
}) {
  const [editing, setEditing] = useState<PositionView | null>(null);
  const [trading, setTrading] = useState<PositionView | null>(null);
  const [dcaFor, setDcaFor] = useState<PositionView | null>(null);
  const [retyping, setRetyping] = useState<PositionView | null>(null);
  const [confirmDel, setConfirmDel] = useState<PositionView | null>(null);
  const [confirmTrade, setConfirmTrade] = useState<TradeRow | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [showYjb, setShowYjb] = useState(false);
  const [trades, setTrades] = useState<TradeRow[]>([]);
  const [tradesTick, setTradesTick] = useState(0);
  const [tab, setTab] = useState<string>("all");

  // 流水列表在弹窗开关时会自动重取；删除流水/删除持仓不改变这些依赖，
  // 故额外用 tradesTick 显式触发（否则删掉待补单后行仍留在界面上）。
  useEffect(() => {
    apiGet("trades", { user_id: userId })
      .then((d) => setTrades((d as { trades: TradeRow[] }).trades))
      .catch(() => setTrades([]));
  }, [userId, showAdd, trading, dcaFor, tradesTick]);
  const reloadTrades = () => setTradesTick((x) => x + 1);

  // 总览点「添加持仓」会把 addSignal 加一。信号在 App 里，持仓页切走会卸载，
  // 所以不能只在组件里「记住消费过没」（卸载就丢），必须消费完让 App 把它清零，
  // 否则每次切回持仓 tab 都会再弹一次。
  useEffect(() => {
    if (addSignal > 0) {
      setShowAdd(true);
      onAddSignalConsumed();
    }
  }, [addSignal]);

  // M10：定投扣款到期即进流水（先记待确认行），份额要等净值公布才折算。
  // 持仓卡上给一句状态，避免用户看到「扣了钱但份额没变」以为没生效。
  const pendingDcaByPos = new Map<string, { count: number; amount: number; publish: string | null }>();
  for (const t of trades) {
    if (t.source !== "navwait" || !t.dca) continue;
    const e = pendingDcaByPos.get(t.position_id) ?? { count: 0, amount: 0, publish: null };
    e.count += 1;
    e.amount += Number(t.net_amount ?? 0);
    if (t.publish_date && (!e.publish || t.publish_date < e.publish)) e.publish = t.publish_date;
    pendingDcaByPos.set(t.position_id, e);
  }
  const dcaPendingNote = (posId: string): string | null => {
    const e = pendingDcaByPos.get(posId);
    if (!e) return null;
    return `定投 ${e.count} 笔 ¥${fmtNum(e.amount, 2)} 已扣款 · 份额待折算`
      + (e.publish ? ` · 预计 ${fmtMD(e.publish)} 自动入账` : "");
  };

  const grandTotal = positions.reduce((s, p) => s + p.market_value, 0);
  const typeTabs = TYPE_ORDER
    .map((t) => {
      const items = positions
        .filter((p) => p.asset_type === t)
        .sort((a, b) => b.market_value - a.market_value);
      return {
        t,
        items,
        mv: items.reduce((s, p) => s + p.market_value, 0),
        pnl: items.reduce((s, p) => s + (p.pnl_amount ?? 0), 0),
      };
    })
    .filter((g) => g.items.length > 0);
  const cur = tab !== "all" && typeTabs.some((g) => g.t === tab)
    ? typeTabs.find((g) => g.t === tab)!
    : null;

  return (
    <div className="space-y-4 pb-4">
      <div className="flex flex-wrap gap-2">
        <Button className="w-full lg:w-auto" onClick={() => setShowAdd(true)}>+ 添加持仓</Button>
        <Button variant="outline" className="w-full lg:w-auto" onClick={() => setShowYjb(true)}
          title="从养基宝（第三方基金记账 App）扫码读取持仓，确认后才写入">
          从养基宝同步
        </Button>
      </div>

      <section className="space-y-3">
        <h2 className="text-sm font-medium">持仓管理（{positions.length}）</h2>
        {positions.length === 0 && (
          <p className="rounded-lg border border-dashed border-border p-4 text-center text-sm text-muted-foreground">
            暂无持仓，点击上方按钮录入
          </p>
        )}
        {positions.length > 0 && (
          <>
            <div className="flex gap-1.5 overflow-x-auto pb-0.5">
              <button
                type="button"
                className={`shrink-0 rounded-full border px-3 py-1.5 text-xs transition-colors ${
                  !cur ? "border-primary bg-primary/10 font-medium text-primary" : "border-border bg-secondary/40 text-muted-foreground"
                }`}
                onClick={() => setTab("all")}>
                全部 {positions.length}
              </button>
              {typeTabs.map((g) => (
                <button key={g.t} type="button"
                  className={`shrink-0 rounded-full border px-3 py-1.5 text-xs transition-colors ${
                    cur?.t === g.t ? "border-primary bg-primary/10 font-medium text-primary" : "border-border bg-secondary/40 text-muted-foreground"
                  }`}
                  onClick={() => setTab(g.t)}>
                  {TYPE_LABELS[g.t]} {g.items.length}
                </button>
              ))}
            </div>
            <div className="flex items-end justify-between px-0.5">
              <p className="text-xs font-medium text-muted-foreground">
                {cur ? `${TYPE_LABELS[cur.t]} · ${cur.items.length} 只` : `共 ${typeTabs.length} 类 · ${positions.length} 只`}
              </p>
              <p className="num text-xs text-muted-foreground">
                小计 {fmtMoney(cur ? cur.mv : grandTotal)}
                {" · "}{grandTotal ? ((cur ? cur.mv : grandTotal) / grandTotal * 100).toFixed(1) : "0"}%
                <span className={pnlCls(cur ? cur.pnl : positions.reduce((s, p) => s + (p.pnl_amount ?? 0), 0))}>
                  {" · "}{(cur ? cur.pnl : positions.reduce((s, p) => s + (p.pnl_amount ?? 0), 0)) >= 0 ? "+" : "-"}
                  {fmtMoney(Math.abs(cur ? cur.pnl : positions.reduce((s, p) => s + (p.pnl_amount ?? 0), 0)))}
                </span>
              </p>
            </div>
            <div className="space-y-2 lg:grid lg:grid-cols-2 lg:gap-2 lg:space-y-0 2xl:grid-cols-3">
            {(cur ? cur.items : positions.slice().sort((a, b) => b.market_value - a.market_value)).map((p) => {
              const dcaNote = dcaPendingNote(p.id);
              return (
              <div key={p.id} className="card-lift rounded-lg border border-border bg-card p-3.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">
                      {p.name}
                      {p.asset_type === "fund" && p.dca && (
                        <span className={`ml-2 rounded px-1.5 py-0.5 text-[10px] ${
                          p.dca.status === "active" ? "bg-amber-500/15 text-primary" : "bg-secondary text-muted-foreground"
                        }`}>
                          定投 {fmtMoney(Number(p.dca.amount))}·{p.dca.freq_label}
                          {p.dca.status === "paused" ? "·已暂停" : ""}
                        </span>
                      )}
                    </p>
                    <p className="num mt-1 text-xs text-muted-foreground">
                      {p.code} · 成本 {fmtNum(Number(p.cost_price))} × {fmtNum(Number(p.quantity), 4)}
                      {p.asset_type === "gold" ? "克" : ""} · 开仓 {p.opened_date}
                      {p.asset_type === "fund" && p.est && (
                        <span className={pnlCls(p.est.pct)}> · {p.est.label} {fmtNum(p.est.est_nav, 4)} ({fmtNum(p.est.pct, 2)}%)</span>
                      )}
                    </p>
                    {dcaNote && (
                      <p className="num mt-1 text-[11px] text-primary/80">{dcaNote}</p>
                    )}
                  </div>
                  <div className="shrink-0 text-right">
                    <p className="num text-sm font-medium">{fmtMoney(p.market_value)}</p>
                    <p className={`num mt-0.5 text-xs ${pnlCls(p.pnl_pct)}`}>
                      {fmtPct(p.pnl_pct)}
                      {p.pnl_amount != null && (
                        <span className="ml-1">{p.pnl_amount >= 0 ? "+" : "-"}{fmtMoney(Math.abs(p.pnl_amount))}</span>
                      )}
                    </p>
                  </div>
                </div>
                <div className="mt-2.5 flex flex-wrap justify-end gap-1.5">
                  <Button size="sm" variant="outline" onClick={() => setTrading(p)}>买卖</Button>
                  {p.asset_type === "fund" && (
                    <Button size="sm" variant="outline" onClick={() => setDcaFor(p)}>定投</Button>
                  )}
                  <Button size="sm" variant="outline" onClick={() => setEditing(p)}>规则</Button>
                  {(p.asset_type === "stock" || p.asset_type === "etf") && (
                    <Button size="sm" variant="outline" onClick={() => setRetyping(p)}>改类型</Button>
                  )}
                  <Button size="sm" variant="ghost" className="text-muted-foreground" onClick={() => setConfirmDel(p)}>删除</Button>
                </div>
              </div>
              );
            })}
            </div>
          </>
        )}
      </section>

      <section>
        <h2 className="mb-2 text-sm font-medium">最近交易流水</h2>
        {trades.length === 0 ? (
          <p className="text-xs text-muted-foreground">暂无交易流水</p>
        ) : (
          <div className="overflow-hidden rounded-lg border border-border">
            {trades.slice(0, 15).map((t) => {
              const desc = describeTrade(t);
              return (
              <div key={t.id} className="num flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-xs last:border-b-0 odd:bg-card even:bg-secondary/40">
                <span className="min-w-0 truncate">
                  {t.trade_date} · {t.position_name}
                  {(t.source === "dca" || t.dca) && (
                    <span className="ml-1 rounded bg-amber-500/15 px-1 py-0.5 text-[9px] text-primary">定投</span>
                  )}
                  {desc.pending && (
                    <span className="ml-1 rounded bg-sky-500/15 px-1 py-0.5 text-[9px] text-info">
                      {desc.note ?? "待确认净值"}
                    </span>
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className={t.side === "buy" ? "text-up" : "text-down"}>
                    {desc.main}
                  </span>
                  {t.fee != null && (
                    <span className="text-muted-foreground">
                      费 {fmtNum(Number(t.fee), 2)}
                      {t.side === "sell" && t.net_amount != null ? ` · 到手 ${fmtNum(Number(t.net_amount), 2)}` : ""}
                    </span>
                  )}
                  <button className="text-muted-foreground underline-offset-2 hover:underline"
                    onClick={() => setConfirmTrade(t)}>删除</button>
                </span>
              </div>
              );
            })}
          </div>
        )}
      </section>

      {showAdd && (
        <AddForm
          userId={userId}
          onClose={() => setShowAdd(false)}
          onDone={(msg) => { setShowAdd(false); notify(msg, "ok"); onChanged({ refresh: true }); }}
          notify={notify}
        />
      )}
      {showYjb && (
        <YjbSync
          userId={userId}
          onClose={() => setShowYjb(false)}
          onDone={() => { setShowYjb(false); onChanged({ refresh: true }); }}
          notify={notify}
        />
      )}
      {trading && (
        <TradeForm
          position={trading} userId={userId}
          feeCfg={trading.asset_type === "fund"
            ? feeCfgByPos?.[trading.id] ?? resolveFeeCfg(feeDefaults, (trading.overrides?.FEE ?? undefined) as Partial<FeeCfg> | undefined)
            : undefined}
          positionTrades={trades.filter((t) => t.position_id === trading.id)}
          onClose={() => setTrading(null)}
          onDone={(msg) => { setTrading(null); notify(msg, "ok"); onChanged({ refresh: true }); }}
          notify={notify}
        />
      )}
      {dcaFor && (
        <DcaForm
          position={dcaFor} plan={dcaFor.dca ?? null} userId={userId}
          pendingNote={dcaPendingNote(dcaFor.id)}
          onClose={() => setDcaFor(null)}
          onDone={(msg) => { setDcaFor(null); notify(msg, "ok"); onChanged({ refresh: true }); }}
          notify={notify}
        />
      )}
      {editing && (
        <OverridesForm
          position={editing} userId={userId}
          feeCfg={editing.asset_type === "fund"
            ? feeCfgByPos?.[editing.id] ?? resolveFeeCfg(feeDefaults, (editing.overrides?.FEE ?? undefined) as Partial<FeeCfg> | undefined)
            : undefined}
          onClose={() => setEditing(null)}
          onDone={(msg) => { setEditing(null); notify(msg, "ok"); onChanged({ refresh: true }); }}
          notify={notify}
        />
      )}
      {retyping && (
        <RetypeForm
          position={retyping} userId={userId}
          onClose={() => setRetyping(null)}
          onDone={(msg) => { setRetyping(null); notify(msg, "ok"); onChanged({ refresh: true }); }}
          notify={notify}
        />
      )}
      {confirmDel && (
        <Modal title={`删除「${confirmDel.name}」？`} onClose={() => setConfirmDel(null)}>
          <p className="text-sm text-muted-foreground">
            将同时移除该持仓的交易流水{confirmDel.asset_type === "fund" && confirmDel.dca ? "及其定投计划" : ""}。此操作不可撤销。
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setConfirmDel(null)}>取消</Button>
            <Button size="sm" className="bg-destructive text-white"
              onClick={async () => {
                try {
                  await apiPost("delete_position", { user_id: userId, id: confirmDel.id });
                  if (confirmDel.asset_type === "fund" && confirmDel.dca) {
                    await apiPost("delete_dca", { user_id: userId, id: confirmDel.dca.id }).catch(() => {});
                  }
                  setConfirmDel(null);
                  notify("已删除", "ok");
                  reloadTrades();
                  onChanged({ refresh: true });
                } catch (e) {
                  notify(e instanceof ApiError ? e.message : "删除失败", "err");
                }
              }}>删除</Button>
          </div>
        </Modal>
      )}
      {confirmTrade && (
        <Modal title={`删除这笔流水？`} onClose={() => setConfirmTrade(null)}>
          <p className="text-sm text-muted-foreground">
            {confirmTrade.trade_date} · {confirmTrade.position_name}：{describeTrade(confirmTrade).main}
            。删除后持仓份额与成本将按剩余流水自动重算。
            {confirmTrade.source === "dca" ? "若这是定投生成的记录，该期不会再次自动生成。" : ""}
            {confirmTrade.source === "navwait"
              ? `${confirmTrade.dca ? "这是定投扣款生成的待确认记录" : "这是待确认净值的记录"}（${describeTrade(confirmTrade).note ?? "净值公布后自动入账"}），删除后该期不再自动补齐入账${confirmTrade.dca ? "，等同于手工更正这笔扣款" : ""}。`
              : ""}
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setConfirmTrade(null)}>取消</Button>
            <Button size="sm" className="bg-destructive text-white"
              onClick={async () => {
                try {
                  await apiPost("delete_trade", { user_id: userId, id: confirmTrade.id });
                  setConfirmTrade(null);
                  notify("流水已删除，持仓已重算", "ok");
                  reloadTrades();
                  onChanged({ refresh: true });
                } catch (e) {
                  notify(e instanceof ApiError ? e.message : "删除失败", "err");
                }
              }}>删除</Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ---------------- DCA plan form ----------------
const WDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

function DcaForm({ position, plan, pendingNote, userId, onClose, onDone, notify }: {
  position: PositionView; plan: DcaPlan | null; pendingNote?: string | null; userId: string;
  onClose: () => void; onDone: (msg: string) => void;
  notify: (m: string, k?: "ok" | "err") => void;
}) {
  const [amount, setAmount] = useState(plan?.amount ?? "");
  const [freq, setFreq] = useState<"daily" | "weekly" | "monthly">(plan?.freq ?? "weekly");
  const [wday, setWday] = useState(plan?.wday ?? "4");
  const [mday, setMday] = useState(plan?.mday ?? "1");
  const [start, setStart] = useState(plan?.start_date ?? new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10));
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const payload: Record<string, unknown> = {
        user_id: userId, amount: amount.trim(), freq, start_date: start,
      };
      if (freq === "weekly") payload.wday = Number(wday);
      if (freq === "monthly") payload.mday = Number(mday);
      const res = plan
        ? await apiPost("update_dca", { ...payload, id: plan.id })
        : await apiPost("add_dca", { ...payload, position_id: position.id });
      const billed = Number((res as { billed?: number }).billed ?? 0);
      onDone(plan
        ? `定投计划已更新${billed ? `，自动补记 ${billed} 笔扣款` : ""}`
        : `定投计划已创建${billed ? `，已补记历史扣款 ${billed} 笔` : "，此后扣款将自动记入流水"}`);
    } catch (e) {
      notify(e instanceof ApiError ? e.message : "保存失败", "err");
    } finally {
      setBusy(false);
    }
  };

  const togglePause = async () => {
    if (!plan || busy) return;
    try {
      await apiPost("update_dca", { user_id: userId, id: plan.id, status: plan.status === "active" ? "paused" : "active" });
      onDone(plan.status === "active" ? "定投已暂停（已记流水保留）" : "定投已恢复");
    } catch (e) {
      notify(e instanceof ApiError ? e.message : "操作失败", "err");
    }
  };

  const remove = async () => {
    if (!plan || busy) return;
    try {
      await apiPost("delete_dca", { user_id: userId, id: plan.id });
      onDone("定投计划已删除（已记入的流水保留，可在流水中逐笔修正）");
    } catch (e) {
      notify(e instanceof ApiError ? e.message : "删除失败", "err");
    }
  };

  return (
    <Modal title={`${position.name} · 定投计划`} onClose={onClose}>
      <div className="space-y-4">
        {plan && pendingNote && (
          <p className="num rounded-lg border border-dashed border-primary/40 px-3 py-2 text-xs text-primary/90">
            {pendingNote}
          </p>
        )}
        <Field label="每次扣款金额（元）">
          <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="500" />
        </Field>
        <Field label="扣款频率">
          <div className="grid grid-cols-3 gap-2">
            {(["daily", "weekly", "monthly"] as const).map((f) => (
              <button key={f} type="button"
                className={`rounded-lg border px-2 py-2 text-xs transition-colors ${
                  freq === f
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-border bg-secondary/40 text-muted-foreground"
                }`}
                onClick={() => setFreq(f)}>
                {f === "daily" ? "每日" : f === "weekly" ? "每周" : "每月"}
              </button>
            ))}
          </div>
        </Field>
        {freq === "weekly" && (
          <Field label="扣款星期">
            <div className="grid grid-cols-7 gap-1.5">
              {WDAY_LABELS.map((l, i) => (
                <button key={i} type="button"
                  className={`rounded-md border py-1.5 text-[11px] ${
                    wday === String(i) ? "border-primary bg-primary/10 text-primary" : "border-border bg-secondary/40 text-muted-foreground"
                  }`}
                  onClick={() => setWday(String(i))}>
                  {l.slice(1)}
                </button>
              ))}
            </div>
          </Field>
        )}
        {freq === "monthly" && (
          <Field label="扣款日期（每月 1-28 号）">
            <Input inputMode="numeric" value={mday} onChange={(e) => setMday(e.target.value.trim())} placeholder="1" />
          </Field>
        )}
        <Field label="开始日期">
          <Input type="date" value={start} onChange={(e) => setStart(e.target.value)} className="num" />
        </Field>
        <p className="text-xs leading-relaxed text-muted-foreground">
          扣款遇到周末顺延至下一交易日；份额按扣款日（或其后首个公布日）的确认净值自动计算并记入流水。
          支付宝偶发调整（节假日顺延、扣款失败）时，可在流水里删除该笔，系统不会重复生成。
        </p>
        <div className="flex justify-end gap-2">
          {plan && plan.status === "active" && (
            <Button variant="outline" size="sm" onClick={togglePause}>暂停</Button>
          )}
          {plan && plan.status === "paused" && (
            <Button variant="outline" size="sm" onClick={togglePause}>恢复</Button>
          )}
          {plan && (
            <Button variant="ghost" size="sm" className="text-destructive" onClick={remove}>删除计划</Button>
          )}
          <Button variant="outline" size="sm" onClick={onClose}>取消</Button>
          <Button size="sm" disabled={busy || !amount.trim()} onClick={save}>
            {busy ? "保存中…" : plan ? "保存修改" : "创建定投"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------- shared modal shell ----------------
// 必须挂到 body：页面上那层 <div className="anim-rise"> 有 animation-fill-mode: both 的 transform，
// 带 transform 的祖先会成为 position: fixed 的包含块 —— 于是遮罩跟着 3000px 高的内容算尺寸，
// 弹窗「居中」到内容中间去，用户在视口里根本看不见（要往下滚）。createPortal 到 body 就没这问题。
function Modal({ title, children, onClose }: {
  title: string; children: React.ReactNode; onClose: () => void;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  // onClose 每次渲染都是新函数，用 ref 存住，避免每次父组件重渲染都重新锁滚动/抢焦点
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") closeRef.current(); };
    window.addEventListener("keydown", onKey);
    // 打开就把焦点放到第一个可输入控件，键盘用户不用一路 Tab
    const first = boxRef.current?.querySelector<HTMLElement>("input:not([type=hidden]), textarea, select");
    first?.focus();
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, []);

  const overlay = (
    <div
      className="anim-fade fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-[2px] sm:items-center sm:p-6"
      onClick={onClose}
    >
      <div
        ref={boxRef}
        className="anim-pop max-h-[85dvh] w-full max-w-md overflow-y-auto rounded-t-2xl border border-border bg-card p-5 shadow-2xl sm:rounded-2xl lg:max-w-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 className="mb-4 text-base font-medium">{title}</h3>
        {children}
      </div>
    </div>
  );
  return createPortal(overlay, document.body);
}

const Field = ({ label, children, className }: {
  label: string; children: React.ReactNode; className?: string;
}) => (
  <label className={className ? `block ${className}` : "block"}>
    <span className="mb-1.5 block text-xs text-muted-foreground">{label}</span>
    {children}
  </label>
);

// ---------------- 养基宝同步（扫码登录 → 预览 → 勾选导入） ----------------
// 口径（页面上也要写，用户在意诚实）：
// - 只读：不写养基宝、不存账号密码；扫码登录后只在服务器存一个登录态 token；
// - 导入和手工记一笔一致：申购费计入成本，并补一条 buy 流水；
// - 预览不写库，用户勾选并点「导入」才落库。
const YJB_BADGE: Record<YjbPreviewRow["status"], { label: string; cls: string }> = {
  add: { label: "新增", cls: "bg-red-500/15 text-up" },
  update: { label: "更新", cls: "bg-secondary text-muted-foreground" },
  skip: { label: "跳过", cls: "bg-secondary/60 text-muted-foreground/70" },
};

function YjbSync({ userId, onClose, onDone, notify }: {
  userId: string;
  onClose: () => void;
  /** 导入成功后由父组件刷新持仓（onChanged({refresh:true})） */
  onDone: () => void;
  notify: (m: string, k?: "ok" | "err") => void;
}) {
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [linked, setLinked] = useState(false);
  const [accounts, setAccounts] = useState<YjbAccount[]>([]);
  const [accountId, setAccountId] = useState<string | undefined>(undefined);
  const [statusErr, setStatusErr] = useState<string | null>(null);

  // 二维码：id + dataURL（url 是 weixin.qq.com 的登录串，交给 qrcode 画成图片）
  const [qr, setQr] = useState<{ id: string; dataUrl: string } | null>(null);
  const [qrState, setQrState] = useState<"idle" | "waiting" | "expired" | "error">("idle");
  const [qrMsg, setQrMsg] = useState<string | null>(null);

  // 预览（不写库）
  const [preview, setPreview] = useState<YjbPreview | null>(null);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<"qr" | "preview" | "apply" | "unlink" | null>(null);

  // 连接状态：进弹窗先问一次（顺带把已连接账户列表拿回来）
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const r = (await apiGet("yjb_status", { user_id: userId })) as unknown as YjbStatus;
        if (!alive) return;
        setLinked(!!r.linked);
        setAccounts(r.accounts ?? []);
        setAccountId((prev) => prev ?? r.accounts?.[0]?.id);
      } catch (e) {
        if (alive) setStatusErr(e instanceof ApiError ? e.message : "连接状态取不到");
      } finally {
        if (alive) setLoadingStatus(false);
      }
    })();
    return () => { alive = false; };
  }, [userId]);

  /** 登录态过期的统一处理：退回未连接，让用户重新扫码 */
  const handleAuthLost = (e: unknown, fallback: string) => {
    if (e instanceof ApiError && e.code === "yjb_unauthorized") {
      setLinked(false);
      setPreview(null);
      setQr(null);
      setQrState("idle");
      notify("养基宝登录态过期了，重新扫一次码", "err");
      return true;
    }
    if (e instanceof ApiError && e.code === "yjb_not_linked") {
      setLinked(false);
      setPreview(null);
      notify("还没连接养基宝，先扫码连接", "err");
      return true;
    }
    notify(e instanceof ApiError ? e.message : fallback, "err");
    return false;
  };

  // 预览：accountIdArg 显式传（扫码成功后立刻按第一个账户读一次）
  const loadPreview = async (accountIdArg?: string) => {
    if (busy) return;
    setBusy("preview");
    try {
      const body: Record<string, unknown> = { user_id: userId };
      const want = accountIdArg ?? accountId;
      if (want) body.account_id = want;
      const r = (await apiPost("yjb_preview", body)) as unknown as YjbPreview;
      setPreview(r);
      setAccounts(r.accounts ?? accounts);
      setAccountId(r.account?.id ?? accountId);
      // 默认只勾「新增 / 更新」，跳过的不勾（跳过本来也不给导）
      const init: Record<string, boolean> = {};
      for (const row of r.rows ?? []) init[row.code] = row.status !== "skip";
      setPicked(init);
    } catch (e) {
      handleAuthLost(e, "持仓读取失败");
    } finally {
      setBusy(null);
    }
  };

  // 生成二维码
  const genQr = async () => {
    if (busy) return;
    setBusy("qr");
    setQrMsg(null);
    try {
      const r = (await apiPost("yjb_qr", { user_id: userId })) as unknown as YjbQrStart;
      const dataUrl = (await QRCode.toDataURL(r.url, { margin: 1, width: 220 })) as string;
      setQr({ id: r.id, dataUrl });
      setQrState("waiting");
    } catch (e) {
      setQrState("error");
      setQrMsg(e instanceof ApiError ? e.message : "二维码生成失败，稍后重试");
    } finally {
      setBusy(null);
    }
  };

  // 轮询扫码状态：每 2 秒一次；done / expired / 出错 / 满 3 分钟 / 卸载（关弹窗）都会停
  useEffect(() => {
    if (!qr || qrState !== "waiting") return;
    const startedAt = Date.now();
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      if (Date.now() - startedAt > 3 * 60 * 1000) {
        stopped = true;
        setQrState("expired");
        setQrMsg("二维码 3 分钟没扫到，已经失效，重新生成一个");
        return;
      }
      try {
        const r = (await apiGet("yjb_qr_state", { user_id: userId, id: qr.id })) as unknown as YjbQrState;
        if (stopped) return;
        if (r.state === "done") {
          stopped = true;
          const accs = r.accounts ?? [];
          setLinked(true);
          setAccounts(accs);
          setAccountId(accs[0]?.id);
          setQrState("idle");
          setQr(null);
          notify("养基宝已连接，正在读取持仓…", "ok");
          void loadPreview(accs[0]?.id);
        } else if (r.state === "expired") {
          stopped = true;
          setQrState("expired");
          setQrMsg(r.message || "二维码过期了，重新生成一个");
        }
      } catch (e) {
        if (stopped) return;
        stopped = true;
        setQrState("error");
        setQrMsg(e instanceof ApiError ? e.message : "扫码状态取不到，重新生成一个");
      }
    };
    const timer = setInterval(() => { void tick(); }, 2000);
    void tick();
    return () => { stopped = true; clearInterval(timer); };
    // loadPreview 每次渲染都是新函数，故意不进依赖（进了会每 2 秒重建定时器）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qr, qrState, userId]);

  // 断开连接：只删服务器上的登录态，不动持仓
  const unlink = async () => {
    if (busy) return;
    setBusy("unlink");
    try {
      await apiPost("yjb_unlink", { user_id: userId });
      setLinked(false);
      setAccounts([]);
      setPreview(null);
      setQr(null);
      setQrState("idle");
      notify("已断开养基宝（服务器上的登录态已删，持仓没动）", "ok");
    } catch (e) {
      notify(e instanceof ApiError ? e.message : "断开失败，稍后重试", "err");
    } finally {
      setBusy(null);
    }
  };

  // 勾选后真正要导入的行（跳过的一律不带）
  const chosen: YjbApplyItem[] = (preview?.rows ?? [])
    .filter((r) => r.status !== "skip" && picked[r.code])
    .map((r) => ({
      code: r.code, code6: r.code6, name: r.name,
      share: r.share, cost: r.cost, openedDate: r.openedDate, status: r.status,
    }));

  const apply = async () => {
    if (busy || chosen.length === 0) return;
    setBusy("apply");
    try {
      const r = (await apiPost("yjb_apply", { user_id: userId, items: chosen })) as unknown as { total: number };
      notify(`导入 ${r.total ?? chosen.length} 条，已刷新持仓`, "ok");
      onDone();
    } catch (e) {
      handleAuthLost(e, "导入失败，稍后重试");
    } finally {
      setBusy(null);
    }
  };

  const screen: "link" | "ready" | "preview" = preview ? "preview" : linked ? "ready" : "link";

  return (
    <Modal title="从养基宝同步" onClose={onClose}>
      <div className="space-y-3">
        {/* 口径：三屏都显示，写清楚只读与导入口径 */}
        <div className="rounded-lg bg-secondary/50 p-3 text-[11px] leading-relaxed text-muted-foreground">
          <p>只读：我们不写养基宝，也不保存你的账号密码（扫码登录，只存一个登录态 token 在服务器）。</p>
          <p className="mt-1">导入口径和手工记一笔一致：申购费计入成本，并补一条 buy 流水。</p>
        </div>

        {loadingStatus ? (
          <p className="text-xs text-muted-foreground">正在看连接状态…</p>
        ) : screen === "link" ? (
          // ---------- 第一屏：未连接（扫码授权） ----------
          <div className="space-y-3">
            <p className="text-xs leading-relaxed">
              用养基宝 App 扫码授权，我们只读取持仓，不会改你在养基宝里的数据。
            </p>
            {statusErr && <p className="text-[11px] text-destructive">{statusErr}</p>}
            {qrState === "idle" ? (
              <Button className="w-full" onClick={() => void genQr()} disabled={busy === "qr"}>
                {busy === "qr" ? "正在生成…" : "生成二维码"}
              </Button>
            ) : (
              <div className="space-y-2 text-center">
                {qr && (
                  <img src={qr.dataUrl} alt="养基宝登录二维码"
                    className="mx-auto block size-[220px] rounded-lg border border-border bg-white p-1" />
                )}
                {qrState === "waiting" && (
                  <p className="text-xs text-muted-foreground">等待扫码…（打开养基宝 App 扫上面的码，最多等 3 分钟）</p>
                )}
                {qrState === "expired" && (
                  <p className="text-xs text-amber-600">{qrMsg || "二维码过期了，重新生成一个"}</p>
                )}
                {qrState === "error" && (
                  <p className="text-xs text-destructive">{qrMsg || "二维码状态取不到，重新生成一个"}</p>
                )}
                <Button variant="outline" size="sm" onClick={() => void genQr()} disabled={busy === "qr"}>
                  {busy === "qr" ? "正在生成…" : "重新生成"}
                </Button>
              </div>
            )}
          </div>
        ) : screen === "ready" ? (
          // ---------- 第二屏：已连接 ----------
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="text-muted-foreground">已连接：</span>
              {accounts.length > 1 ? (
                <select
                  className="rounded-lg border border-border bg-background px-2 py-1 text-xs"
                  value={accountId ?? ""}
                  onChange={(e) => setAccountId(e.target.value)}
                  title="养基宝里读了多个账户，选一个来同步"
                >
                  {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              ) : (
                <span className="font-medium">{accounts[0]?.name ?? "—"}</span>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void loadPreview()} disabled={busy === "preview"}>
                {busy === "preview" ? "正在读取…" : "读取持仓"}
              </Button>
              <Button variant="outline" onClick={() => void unlink()} disabled={busy === "unlink"}>
                {busy === "unlink" ? "断开中…" : "断开连接"}
              </Button>
            </div>
          </div>
        ) : preview ? (
          // ---------- 第三屏：预览（不写库，勾了才导） ----------
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="num">
                新增 <span className="text-up">{preview.counts?.add ?? 0}</span>
                {" / "}更新 <span className="text-foreground">{preview.counts?.update ?? 0}</span>
                {" / "}跳过 <span className="text-muted-foreground">{preview.counts?.skip ?? 0}</span>
              </span>
              {(preview.accounts ?? []).length > 1 && (
                <select
                  className="rounded-lg border border-border bg-background px-2 py-1 text-[11px]"
                  value={accountId ?? preview.account.id}
                  onChange={(e) => { setAccountId(e.target.value); void loadPreview(e.target.value); }}
                  title="换一个养基宝账户重新读"
                >
                  {(preview.accounts ?? []).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </select>
              )}
            </div>
            {(preview.unmapped ?? 0) > 0 && (
              <p className="text-[11px] text-amber-600">
                还有 {preview.unmapped} 条识别不出（字段对不上），先只同步上面这些。
              </p>
            )}
            <div className="max-h-64 overflow-y-auto rounded-lg border border-border">
              {(preview.rows ?? []).length === 0 && (
                <p className="p-3 text-center text-xs text-muted-foreground">这个账户里没有可读的基金持仓</p>
              )}
              {(preview.rows ?? []).map((r) => {
                const b = YJB_BADGE[r.status];
                const disabled = r.status === "skip";
                return (
                  <label key={r.code}
                    className={`flex items-start gap-2 border-b border-border px-2 py-1.5 last:border-b-0 ${disabled ? "opacity-60" : "cursor-pointer"}`}>
                    <input type="checkbox" className="mt-1 accent-[hsl(var(--primary))]"
                      checked={!!picked[r.code]} disabled={disabled}
                      onChange={(e) => setPicked((v) => ({ ...v, [r.code]: e.target.checked }))} />
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-1">
                        <span className="min-w-0 truncate text-[12px] font-medium" title={r.name}>{r.name}</span>
                        <span className="num shrink-0 rounded bg-secondary px-1 py-0.5 text-[10px] text-muted-foreground">{r.code}</span>
                        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${b.cls}`}>{b.label}</span>
                      </span>
                      <span className="num mt-0.5 block text-[10px] text-muted-foreground">
                        份额 {fmtNum(r.share, 2)} / 成本 {fmtNum(r.cost, 3)}
                        {r.existing && (
                          <span className="ml-1">
                            · 现在：份额 {fmtNum(Number(r.existing.quantity), 2)} 成本 {fmtNum(Number(r.existing.cost_price), 3)}
                          </span>
                        )}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
            <p className="text-[10px] leading-relaxed text-muted-foreground">
              预览不会写库：勾选后点下面的「导入」才会落到持仓里（新增 + 更新各记一条 buy 流水）。
            </p>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void apply()} disabled={busy === "apply" || chosen.length === 0}>
                {busy === "apply" ? "正在导入…" : `导入 ${chosen.length} 条`}
              </Button>
              <Button variant="outline" onClick={() => { setPreview(null); }} disabled={busy === "apply"}>
                返回
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

// ---------------- add position ----------------
function AddForm({ userId, onClose, onDone, notify }: {
  userId: string;
  onDone: (msg: string) => void;
  notify: (m: string, k?: "ok" | "err") => void;
  onClose: () => void;
}) {
  const [assetType, setAssetType] = useState<(typeof ASSET_TYPES)[number]>("fund");
  const [code, setCode] = useState("");
  const [hits, setHits] = useState<LookupHit[]>([]);
  const [quantity, setQuantity] = useState("");
  const [cost, setCost] = useState("");
  const [fee, setFee] = useState("");
  const [date, setDate] = useDateState();
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onCodeChange = (v: string) => {
    setCode(v);
    if (timer.current) clearTimeout(timer.current);
    if (assetType === "gold") return;
    timer.current = setTimeout(() => {
      const q = v.trim();
      if (/^[0-9A-Za-z]{3,10}$/.test(q)) {
        apiGet("lookup", { q })
          .then((d) => setHits((d as { results: LookupHit[] }).results))
          .catch(() => setHits([]));
      } else setHits([]);
    }, 350);
  };

  const pickHit = (h: LookupHit) => {
    setCode(h.code);
    setHits([]);
  };

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        user_id: userId,
        code: assetType === "gold" ? "gold" : code.trim(),
        asset_type: assetType,
        quantity: quantity.trim() || (assetType === "gold" ? "1" : ""),
        cost_price: cost.trim(),
        opened_date: date,
      };
      if (assetType !== "fund" && fee.trim()) body.fee = fee.trim(); // 建仓佣金，计入成本
      await apiPost("add_position", body);
      onDone("持仓已添加，正在重算建议…");
    } catch (e) {
      notify(e instanceof ApiError ? e.message : "添加失败", "err");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title="添加持仓" onClose={onClose}>
      <div className="space-y-4">
        <Field label="资产类型">
          <div className="grid grid-cols-4 gap-2">
            {ASSET_TYPES.map((t) => (
              <button
                key={t} type="button"
                className={`rounded-lg border px-2 py-2 text-xs transition-colors ${
                  assetType === t
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-border bg-secondary/40 text-muted-foreground"
                }`}
                onClick={() => { setAssetType(t); setHits([]); }}
              >
                {TYPE_LABELS[t]}
              </button>
            ))}
          </div>
        </Field>

        {assetType === "gold" ? (
          <p className="rounded-lg bg-secondary/50 p-3 text-xs leading-relaxed text-muted-foreground">
            积存金以<b className="text-foreground">上金所 Au99.99（元/克）</b>为基准价计算信号；
            请填写你在银行的<b className="text-foreground">实际成交克数和每克成本价</b>，收益按你的真实成本算。
          </p>
        ) : (
          <Field label={assetType === "fund" ? "基金代码（6位）" : "代码（如 sh600519，可输入数字搜索）"}>
            <div className="relative">
              <Input value={code} onChange={(e) => onCodeChange(e.target.value)}
                placeholder={assetType === "fund" ? "000001" : "sh518880 / 600519"} />
              {hits.length > 0 && (
                <div className="absolute z-10 mt-1 w-full overflow-hidden rounded-lg border border-border bg-popover shadow-lg">
                  {hits.map((h) => (
                    <button key={h.code} type="button"
                      className="flex w-full items-center justify-between px-3 py-2 text-left text-sm hover:bg-accent"
                      onClick={() => pickHit(h)}>
                      <span>{h.name}</span>
                      <span className="num text-xs text-muted-foreground">{h.code}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </Field>
        )}

        <div className="grid grid-cols-2 gap-3">
          <Field label={assetType === "gold" ? "克数" : assetType === "fund" ? "份额" : "数量（股/份）"}>
            <Input inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder="0" />
          </Field>
          <Field label={assetType === "gold" ? "每克成本（元）" : "成本价 / 买入净值"}>
            <Input inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} placeholder="0" />
          </Field>
          {assetType !== "fund" && (
            <Field label="建仓佣金（元，可选）" className="col-span-2">
              <Input inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} placeholder="0" />
            </Field>
          )}
        </div>
        {assetType !== "fund" && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            佣金会并入成本价（口径与券商摊薄成本一致）：成本 =（数量 × 成交价 + 佣金）/ 数量。
          </p>
        )}
        <Field label="买入日期">
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="num" />
        </Field>

        <div className="flex justify-end gap-2 pt-1">
          <Button variant="outline" size="sm" onClick={onClose}>取消</Button>
          <Button size="sm" disabled={busy} onClick={submit}>
            {busy ? "提交中…" : "添加并重算"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function useDateState() {
  const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  return useState(today);
}

// ---------------- buy / sell ----------------
function TradeForm({ position, userId, feeCfg, positionTrades, onClose, onDone, notify }: {
  position: PositionView; userId: string;
  feeCfg?: FeeCfg; positionTrades: TradeRow[];
  onClose: () => void; onDone: (msg: string) => void;
  notify: (m: string, k?: "ok" | "err") => void;
}) {
  const isFund = position.asset_type === "fund";
  const [side, setSide] = useState<"buy" | "sell">("buy");
  // 金额式申购（M6.4 / design 10.4）：手机上只知道「买 1000 元」，份额由后端按确认日净值折算
  const [qtyMode, setQtyMode] = useState<"amount" | "shares">(isFund ? "amount" : "shares");
  const [price, setPrice] = useState("");
  const [quantity, setQuantity] = useState("");
  const [amount, setAmount] = useState("");
  const [fee, setFee] = useState("");
  // M9 分档：3 点前=当日净值（当晚公布、次日起可见收益）；3 点后或非交易日=顺延下一交易日（第三天可见）。
  // 默认按时钟判定（仅当交易日=今天且已过 15:00 才默认 3 点后，补录历史单一律 3 点前），用户可手动覆盖。
  const cnNow = new Date(Date.now() + 8 * 3600e3);
  const todayStr = cnNow.toISOString().slice(0, 10);
  const minutesNow = cnNow.getUTCHours() * 60 + cnNow.getUTCMinutes();
  const autoAfterClose = (d: string) => d === todayStr && minutesNow >= 15 * 60;
  const [date, setDate] = useState(todayStr);
  const [afterClose, setAfterClose] = useState(() => autoAfterClose(todayStr));
  const [busy, setBusy] = useState(false);
  const [navPlan, setNavPlan] = useState<NavPlan | null>(null);

  const amountBuy = isFund && side === "buy" && qtyMode === "amount";
  const amtN = Number(amount.replace(/[,，￥¥\s]/g, "")) || 0;
  const qtyN = Number(quantity) || 0;
  const priceN = Number(price) || 0;
  const feeN = Number(fee) || 0;
  // 场内：价格留空沿用旧口径代填当前现价；基金：留空即提交空值，由后端按确认日净值入账
  const priceFilled = price.trim() || (isFund ? "" : String(position.price ?? ""));
  const priceEff = Number(priceFilled) || 0;
  // 费用预估用的净值参考：填了用填的，否则退回最新净值/估值
  const navRef = priceN || Number(position.price) || position.est?.est_nav || 0;
  const autoNav = isFund && !amountBuy && !price.trim();
  const byNav = isFund && (amountBuy || autoNav);
  const qtyOk = amountBuy ? amtN > 0 && amtN < 1e9 : qtyN > 0;
  const priceOk = isFund || priceEff > 0;

  // M9：分档或日期一变就问一次后端「确认净值日 / 预计可见日」（防抖 250ms；取不到只是不回显，不挡提交）
  useEffect(() => {
    if (!byNav) { setNavPlan(null); return; }
    let dead = false;
    const timer = setTimeout(() => {
      apiGet("navdates", { code: position.code, date, after_close: String(afterClose) })
        .then((d) => { if (!dead) setNavPlan(d as unknown as NavPlan); })
        .catch(() => { if (!dead) setNavPlan(null); });
    }, 250);
    return () => { dead = true; clearTimeout(timer); };
  }, [byNav, date, afterClose, position.code]);

  const submit = async () => {
    if (busy || !qtyOk || !priceOk) return;
    setBusy(true);
    try {
      const body: Record<string, unknown> = {
        user_id: userId, position_id: position.id, side,
        price: priceFilled, // 基金留空=提交空值 → 后端按确认净值；场内留空=代填现价
        trade_date: date,
      };
      if (amountBuy) { body.quantity = ""; body.amount = String(amtN); }
      else body.quantity = quantity.trim();
      if (byNav) body.after_close = afterClose; // M9：显式分档（3 点前=false 也不会再被录入钟点改写）
      if (!isFund && fee.trim()) body.fee = fee.trim(); // 场内佣金（M6.1 后端 fee）
      const res = await apiPost("add_trade", body) as {
        fee?: string | null; net_amount?: string | null;
        pending?: boolean; nav_date?: string; publish_date?: string; shares_added?: string;
      };
      if (res.pending) {
        onDone(`已记为待确认单：${res.nav_date ?? "下一交易日"} 出净值`
          + (res.publish_date ? `，${fmtMD(res.publish_date)} 起自动折算份额并计入收益`
            : "，净值公布后自动折算份额与成本"));
        return;
      }
      const feeNote = res.fee != null
        ? side === "sell" && res.net_amount != null
          ? `，预计赎回费 ¥${fmtNum(Number(res.fee), 2)}，到账约 ¥${fmtNum(Number(res.net_amount), 2)}`
          : `，申购费约 ¥${fmtNum(Number(res.fee), 2)}`
        : "";
      const navNote = amountBuy && res.shares_added != null
        ? `，按 ${res.nav_date ?? "确认日"} 净值折算 ${fmtNum(Number(res.shares_added), 2)} 份`
        : "";
      onDone(side === "buy" ? `买入已记录，成本自动加权（含费）${feeNote}${navNote}` : `卖出已记录，持仓已更新${feeNote}`);
    } catch (e) {
      notify(e instanceof ApiError ? e.message : "提交失败", "err");
    } finally {
      setBusy(false);
    }
  };

  const r2 = (n: number) => Math.round(n * 100) / 100;
  let feePreview: string | null = null;
  let feeSuffix = "（预估，以实际确认为准）";
  if (isFund && feeCfg) {
    if (amountBuy && amtN > 0) {
      // 与后端同口径：净申购 = 金额 /(1+申购费率)，份额 = 净申购 /确认净值
      const netAmt = r2(amtN / (1 + feeCfg.subscribePct / 100));
      const feeAmt = r2(amtN - netAmt);
      feePreview = `申购费 ¥${fmtNum(feeAmt, 2)}（${fmtNum(feeCfg.subscribePct, 2)}%），净申购 ¥${fmtNum(netAmt, 2)}`
        + (navRef > 0
          ? `；按净值 ${fmtNum(navRef)} 约可折 ${fmtNum(r2(netAmt / navRef), 2)} 份`
          : "；份额待确认日净值折算");
      feeSuffix = "（份额以确认日实际净值为准）";
    } else if (qtyN > 0 && navRef > 0) {
      if (side === "buy") {
        const net = r2(qtyN * navRef);
        const feeAmt = r2(net * feeCfg.subscribePct / 100);
        feePreview = `申购费约 ¥${fmtNum(feeAmt, 2)}（${fmtNum(feeCfg.subscribePct, 2)}%），实付约 ¥${fmtNum(net + feeAmt, 2)}；净申购 ¥${fmtNum(net, 2)}，成本按含费摊入`;
      } else if (qtyN <= Number(position.quantity) + 1e-9) {
        const est = sellFeeEstimate(buildBuyLots(positionTrades), qtyN, navRef, feeCfg, date);
        feePreview = est.fee > 0
          ? `按持有期 FIFO 预计赎回费 ¥${fmtNum(est.fee, 2)}（约 ${fmtNum(est.pct, 2)}%），到手约 ¥${fmtNum(est.net, 2)}`
          : `按持有期 FIFO 免赎回费，预计到手 ¥${fmtNum(est.net, 2)}`;
      }
    }
  } else if (!isFund && feeN > 0 && qtyN > 0 && priceEff > 0) {
    feePreview = side === "buy"
      ? `佣金 ¥${fmtNum(feeN, 2)} 计入成本，含费成本约 ¥${fmtNum((qtyN * priceEff + feeN) / qtyN, 4)}`
      : `佣金 ¥${fmtNum(feeN, 2)} 从成交额扣除，到账约 ¥${fmtNum(r2(qtyN * priceEff - feeN), 2)}`;
    feeSuffix = "";
  }

  return (
    <Modal title={`${position.name} · 记录买卖`} onClose={onClose}>
      <div className="space-y-4">
        {position.fee_warning && side === "sell" && (
          <p className="rounded-lg bg-amber-500/10 p-3 text-xs leading-relaxed text-primary">
            该基金持有仅 {position.days_held} 天（&lt;7 天），赎回费通常高达 1.5%（惩罚性费率），请确认是否仍要赎回。
          </p>
        )}
        <div className="grid grid-cols-2 gap-2">
          {(["buy", "sell"] as const).map((s) => (
            <button key={s} type="button"
              className={`rounded-lg border px-3 py-2.5 text-sm ${
                side === s
                  ? s === "buy" ? "border-red-400/60 bg-red-500/10 text-up" : "border-emerald-400/60 bg-emerald-500/10 text-down"
                  : "border-border bg-secondary/40 text-muted-foreground"
              }`}
              onClick={() => setSide(s)}>
              {s === "buy" ? "买入 / 加仓" : "卖出 / 赎回"}
            </button>
          ))}
        </div>
        {isFund && side === "buy" && (
          <div className="grid grid-cols-2 gap-2">
            {([["amount", "按金额（申购 ¥）"], ["shares", "按份额（确认份数）"]] as const).map(([k, lbl]) => (
              <button key={k} type="button"
                className={`rounded-lg border px-3 py-2 text-xs ${
                  qtyMode === k
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-border bg-secondary/40 text-muted-foreground"
                }`}
                onClick={() => setQtyMode(k)}>
                {lbl}
              </button>
            ))}
          </div>
        )}
        <div className="grid grid-cols-2 gap-3">
          {amountBuy ? (
            <Field label="申购金额（元）" className="col-span-2">
              <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="1000" />
            </Field>
          ) : (
            <>
              <Field label={position.asset_type === "gold" ? "克数" : "数量 / 份额"}>
                <Input inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)}
                  placeholder={`当前 ${fmtNum(Number(position.quantity), 4)}`} />
              </Field>
              <Field label={isFund ? "成交净值（留空=按确认日净值）" : "成交价（留空=按现价）"}>
                <Input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)}
                  placeholder={position.price != null ? `最新 ${fmtNum(position.price)}` : "0"} />
              </Field>
            </>
          )}
          {!isFund && (
            <Field label="佣金（元，可选）" className="col-span-2">
              <Input inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} placeholder="0" />
            </Field>
          )}
        </div>
        <Field label="交易日期">
          <Input type="date" value={date} className="num"
            onChange={(e) => {
              const v = e.target.value;
              setDate(v);
              if (isFund) setAfterClose(autoAfterClose(v)); // 改日期重算默认分档（仍可手动切）
            }} />
        </Field>
        {byNav && (
          <>
            <div className="grid grid-cols-2 gap-2">
              {([[false, "3 点前下单"], [true, "3 点后下单"]] as const).map(([v, lbl]) => (
                <button key={String(v)} type="button" onClick={() => setAfterClose(v)}
                  className={`rounded-lg border px-3 py-2.5 text-sm ${afterClose === v
                    ? "border-primary/60 bg-primary/10 text-foreground"
                    : "border-border bg-secondary/40 text-muted-foreground"}`}>
                  {lbl}
                </button>
              ))}
            </div>
            {navPlan && (
              <p className="rounded-lg bg-secondary/50 p-3 text-xs leading-relaxed text-muted-foreground">
                {!navPlan.is_trading_day && <>该日非交易日，按下一交易日 </>}
                确认净值日 <b className="num text-foreground">{fmtMD(navPlan.nav_date)}（{weekdayCN(navPlan.nav_date)}）</b>
                {" · "}当晚约 20:30 后公布 · <b className="num text-foreground">{fmtMD(navPlan.publish_date)}</b> 起可见收益
                {navPlan.qdii && <>（QDII 净值通常再晚一天）</>}
                {side === "sell" && <>；赎回资金到账另计</>}
              </p>
            )}
            <p className="rounded-lg bg-secondary/50 p-3 text-xs leading-relaxed text-muted-foreground">
              <b className="text-foreground">按确认日净值自动入账</b>：确认日 = 15:00 前下单取当日净值，15:00 后（或周末/节假日）顺延下一交易日。
              净值一般当日 20:30 前后公布——已公布会立即折算份额与成本；尚未公布则先记一条<b className="text-foreground">待确认</b>流水，
              净值一出来（刷新概览时）自动补齐份额、费用和持仓，无需再录一次。
            </p>
          </>
        )}
        {!isFund && !price.trim() && priceEff > 0 && quantity.trim() !== "" && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            成交价留空 → 按当前现价 <b className="num text-foreground">{fmtNum(priceEff)}</b> 入账；
            与券商实际成交价不同时，请手动填真实价格（佣金可另填）。
          </p>
        )}
        {feePreview && (
          <p className="rounded-lg bg-secondary/50 p-3 text-xs leading-relaxed text-muted-foreground">
            {feePreview}{feeSuffix}
          </p>
        )}
        <p className="text-xs leading-relaxed text-muted-foreground">
          买入自动重算加权成本{isFund ? "（含申购费）" : "，佣金计入成本"}；卖出数量超持仓会被拒绝。
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onClose}>取消</Button>
          <Button size="sm" disabled={busy || !qtyOk || !priceOk} onClick={submit}>
            {busy ? "提交中…" : amountBuy ? "提交申购" : "记录交易"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------- per-position rule overrides (+ fund fee override) ----------------
const TIER_DEFS: { maxDays: number | null; label: string }[] = [
  { maxDays: 7, label: "持有 <7 天（惩罚性）" },
  { maxDays: 365, label: "持有 <1 年" },
  { maxDays: 730, label: "持有 <2 年" },
  { maxDays: null, label: "持有 ≥2 年" },
];
const tk = (d: number | null) => (d == null ? "inf" : String(d));

function OverridesForm({ position, userId, feeCfg, onClose, onDone, notify }: {
  position: PositionView; userId: string; feeCfg?: FeeCfg;
  onClose: () => void; onDone: (msg: string) => void;
  notify: (m: string, k?: "ok" | "err") => void;
}) {
  const fields = THRESHOLD_FIELDS[position.asset_type] ?? [];
  const [values, setValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const f of fields) {
      const v = position.overrides?.[f.rule]?.[f.key];
      init[`${f.rule}.${f.key}`] = v != null ? String(v) : "";
    }
    return init;
  });
  const feeOverride = (position.overrides?.FEE ?? null) as Partial<FeeCfg> | null;
  const GOLD_BANK_OPTIONS: [string, string][] = [
    ["", "上金所基准"], ["CZB", "浙商"], ["ICBC", "工商"], ["CMBC", "民生"],
    ["CNCB", "中信"], ["CGB", "广发"], ["CIB", "兴业"],
  ];
  const [bank, setBank] = useState<string>(
    ((position.overrides as Record<string, unknown> | null)?.gold_bank as string) ?? "");
  const [feeSub, setFeeSub] = useState(feeOverride?.subscribePct != null ? String(feeOverride.subscribePct) : "");
  const [tierVals, setTierVals] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const td of TIER_DEFS) {
      const t = feeOverride?.tiers?.find((x) => x.maxDays === td.maxDays);
      init[tk(td.maxDays)] = t != null ? String(t.pct) : "";
    }
    return init;
  });
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const overrides: Record<string, Record<string, unknown>> = { ...(position.overrides ?? {}) };
      for (const f of fields) {
        const raw = values[`${f.rule}.${f.key}`].trim();
        if (raw === "") {
          if (overrides[f.rule]?.[f.key] != null) delete overrides[f.rule][f.key];
          if (!Object.keys(overrides[f.rule] ?? {}).length) delete overrides[f.rule];
          continue;
        }
        const n = Number(raw);
        if (!Number.isFinite(n)) throw new Error("bad");
        (overrides[f.rule] ??= {})[f.key] = n;
      }
      if (position.asset_type === "fund") {
        const fee: Partial<FeeCfg> = {};
        const subRaw = feeSub.trim();
        if (subRaw !== "") {
          const n = Number(subRaw);
          if (!Number.isFinite(n) || n < 0 || n > 2) throw new Error("bad");
          fee.subscribePct = n;
        }
        if (TIER_DEFS.some((td) => tierVals[tk(td.maxDays)].trim() !== "")) {
          fee.tiers = TIER_DEFS.map((td) => {
            const raw = tierVals[tk(td.maxDays)].trim();
            const def = DEFAULT_FEE.tiers.find((x) => x.maxDays === td.maxDays)?.pct ?? 0;
            const n = raw === "" ? def : Number(raw);
            if (!Number.isFinite(n) || n < 0 || n > 5) throw new Error("bad");
            return { maxDays: td.maxDays, pct: n };
          });
        }
        if (fee.subscribePct != null || fee.tiers) overrides.FEE = fee as unknown as Record<string, unknown>;
        else delete overrides.FEE;
      }
      await apiPost("update_position", {
        user_id: userId, id: position.id,
        overrides: Object.keys(overrides).length ? overrides : null,
        ...(position.asset_type === "gold" ? { gold_bank: bank } : {}),
      });
      onDone(position.asset_type === "gold" ? "设置已保存并重算（报价渠道即时生效）"
        : "规则/费率设置已保存并重算");
    } catch (e) {
      notify(e instanceof ApiError && e.code !== "bad" ? e.message : "请输入有效数字（费率限 0-2%，赎回档 0-5%）", "err");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={`${position.name} · 规则覆盖（留空 = 跟随全局默认）`} onClose={onClose}>
      <div className="space-y-4">
        {fields.map((f) => (
          <Field key={`${f.rule}.${f.key}`}
            label={`${f.rule} ${f.label}${f.unit ? `（${f.unit}）` : ""} — 默认 ${DEFAULT_THRESHOLDS[f.rule]?.[f.key] ?? "--"}`}>
            <Input inputMode="decimal" value={values[`${f.rule}.${f.key}`]}
              onChange={(e) => setValues((s) => ({ ...s, [`${f.rule}.${f.key}`]: e.target.value }))}
              placeholder="留空使用默认" className="num" />
          </Field>
        ))}
        {position.asset_type === "fund" && (
          <div className="space-y-3 rounded-lg border border-border bg-secondary/30 p-3">
            <p className="text-xs font-medium text-primary">手续费率覆盖（FEE）</p>
            <Field label={`申购费率 % — 当前生效 ${feeCfg ? fmtNum(feeCfg.subscribePct, 2) : "0.15"}`}>
              <Input inputMode="decimal" value={feeSub}
                onChange={(e) => setFeeSub(e.target.value)}
                placeholder="留空使用默认" className="num" />
            </Field>
            {TIER_DEFS.map((td) => (
              <Field key={tk(td.maxDays)}
                label={`赎回费 ${td.label} % — 当前生效 ${feeCfg ? fmtNum(feeCfg.tiers.find((x) => x.maxDays === td.maxDays)?.pct ?? 0, 2) : "--"}`}>
                <Input inputMode="decimal" value={tierVals[tk(td.maxDays)]}
                  onChange={(e) => setTierVals((s) => ({ ...s, [tk(td.maxDays)]: e.target.value }))}
                  placeholder="留空使用默认" className="num" />
              </Field>
            ))}
            <p className="text-[10px] leading-relaxed text-muted-foreground">
              填写任一档赎回费率将整档替换默认阶梯。费率用于买卖费用预估与建议文案，买入成本按含费摊入。
            </p>
          </div>
        )}
        {position.asset_type === "gold" && (
          <div className="space-y-2 rounded-lg border border-border bg-secondary/30 p-3">
            <p className="text-xs font-medium text-primary">积存金报价渠道（实时价）</p>
            <div className="flex flex-wrap gap-1.5">
              {GOLD_BANK_OPTIONS.map(([v, l]) => (
                <button key={v || "sge"} type="button" onClick={() => setBank(v)}
                  className={`rounded-full px-2.5 py-1 text-[11px] transition-colors ${
                    bank === v ? "bg-primary/15 font-medium text-primary"
                      : "bg-secondary/60 text-muted-foreground hover:bg-secondary"}`}>
                  {l}
                </button>
              ))}
            </div>
            <p className="text-[10px] leading-relaxed text-muted-foreground">
              银行积存金实时价来自公开行情（浙商支持 24 小时报价），约等于上金所价+各行点差；
              所选渠道接口不可用时自动回退上金所基准。招商银行无公开行情接口，暂未覆盖。
              买卖信号与建议仍按上金所基准计算，不受渠道选择影响。
            </p>
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onClose}>取消</Button>
          <Button size="sm" disabled={busy} onClick={save}>{busy ? "保存中…" : "保存并重算"}</Button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------- stock <-> etf reclassification ----------------
function RetypeForm({ position, userId, onClose, onDone, notify }: {
  position: PositionView; userId: string;
  onClose: () => void; onDone: (msg: string) => void;
  notify: (m: string, k?: "ok" | "err") => void;
}) {
  const [busy, setBusy] = useState(false);
  const target = position.asset_type === "stock" ? "etf" : "stock";
  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await apiPost("update_position", { user_id: userId, id: position.id, asset_type: target });
      onDone(`已改判为${TYPE_LABELS[target]}，规则集已按新类型重算`);
    } catch (e) {
      notify(e instanceof ApiError ? e.message : "改判失败", "err");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={`将「${position.name}」改为${TYPE_LABELS[target]}？`} onClose={onClose}>
      <div className="space-y-4">
        <p className="text-xs leading-relaxed text-muted-foreground">
          用于纠正录入选错的类型：代码与历史流水保持不变，建议将改按{TYPE_LABELS[target]}规则组（
          {target === "etf" ? "E1/E2/E3 网格与止盈" : "S1-S4 止损止盈回撤"}）重算。
          仅支持股票↔ETF 互转；场外基金/黄金数据源不同，需删除后重新录入。
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onClose}>取消</Button>
          <Button size="sm" disabled={busy} onClick={submit}>{busy ? "提交中…" : "确认改判并重算"}</Button>
        </div>
      </div>
    </Modal>
  );
}
