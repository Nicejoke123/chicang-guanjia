// Client-side mirror of functions/rules.mjs fee helpers (preview only;
// the server stays the source of truth when a trade is actually recorded).
import type { FeeCfg, FeeTier, TradeRow } from "./types";

export const DEFAULT_FEE: FeeCfg = {
  subscribePct: 0.15,
  tiers: [
    { maxDays: 7, pct: 1.5 },
    { maxDays: 365, pct: 0.5 },
    { maxDays: 730, pct: 0.25 },
    { maxDays: null, pct: 0 },
  ],
};

export function resolveFeeCfg(
  settingsFee?: Partial<FeeCfg> | null,
  overrideFee?: Partial<FeeCfg> | null,
): FeeCfg {
  const pick = (...vals: (FeeTier[] | undefined)[]): FeeTier[] => {
    for (const v of vals) if (Array.isArray(v) && v.length) return v;
    return DEFAULT_FEE.tiers;
  };
  return {
    subscribePct: overrideFee?.subscribePct ?? settingsFee?.subscribePct ?? DEFAULT_FEE.subscribePct,
    tiers: pick(overrideFee?.tiers, settingsFee?.tiers),
  };
}

export function redeemRatePct(cfg: FeeCfg, days: number): number {
  for (const tr of cfg.tiers) {
    if (tr.maxDays == null || days < tr.maxDays) return Number(tr.pct) || 0;
  }
  return 0;
}

export interface BuyLot { date: string; qty: number }

export function buildBuyLots(trades: TradeRow[]): BuyLot[] {
  const sorted = [...trades].sort((a, b) => (a.trade_date < b.trade_date ? -1 : 1));
  const lots: BuyLot[] = [];
  for (const t of sorted) {
    const q = Number(t.quantity);
    if (!(q > 0)) continue;
    if (t.side === "buy") lots.push({ date: t.trade_date, qty: q });
    else {
      let need = q;
      while (need > 1e-9 && lots.length) {
        if (lots[0].qty <= need + 1e-9) { need -= lots[0].qty; lots.shift(); }
        else { lots[0].qty -= need; need = 0; }
      }
    }
  }
  return lots;
}

const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const round2 = (n: number) => Math.round(n * 100) / 100;

export function sellFeeEstimate(lots: BuyLot[], sellQty: number, nav: number, cfg: FeeCfg, sellDate: string) {
  let need = sellQty, fee = 0;
  for (const lot of lots) {
    if (need <= 1e-9) break;
    const take = Math.min(lot.qty, need);
    need -= take;
    fee += (take * nav * redeemRatePct(cfg, daysBetween(lot.date, sellDate))) / 100;
  }
  const gross = sellQty * nav;
  return {
    fee: round2(fee), gross: round2(gross), net: round2(gross - fee),
    pct: gross > 0 ? round2((fee / gross) * 100) : 0,
  };
}
