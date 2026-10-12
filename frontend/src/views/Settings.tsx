import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiGet, apiPost, ApiError } from "../api";
import { TYPE_LABELS } from "../shared";
import { DEFAULT_FEE } from "../fees";
import { DEFAULT_THRESHOLDS, THRESHOLD_FIELDS, type FeeTier, type SettingsData } from "../types";

const ALLOC_TYPES = ["stock", "etf", "fund", "gold"] as const;
const TIER_KEYS: { maxDays: number | null; label: string }[] = [
  { maxDays: 7, label: "赎回费 持有<7天（%）" },
  { maxDays: 365, label: "赎回费 持有<1年（%）" },
  { maxDays: 730, label: "赎回费 持有<2年（%）" },
  { maxDays: null, label: "赎回费 持有≥2年（%）" },
];
const tk = (d: number | null) => (d == null ? "inf" : String(d));

export default function Settings({ userId, notify, onChanged }: {
  userId: string;
  notify: (m: string, k?: "ok" | "err") => void;
  onChanged: (opts?: { refresh?: boolean }) => void;
}) {
  const [settings, setSettings] = useState<SettingsData | null>(null);
  const [alloc, setAlloc] = useState<Record<string, string>>({});
  const [gold, setGold] = useState("");
  const [globalVals, setGlobalVals] = useState<Record<string, string>>({});
  const [feeSub, setFeeSub] = useState("");
  const [feeTiers, setFeeTiers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    apiGet("settings", { user_id: userId })
      .then((d) => {
        const s = (d as { settings: SettingsData }).settings ?? {};
        setSettings(s);
        const a: Record<string, string> = {};
        for (const t of ALLOC_TYPES) a[t] = s.targetAllocation?.[t] != null ? String(s.targetAllocation[t]) : "";
        setAlloc(a);
        setGold(s.targetGoldPct != null ? String(s.targetGoldPct) : "");
        const g: Record<string, string> = {};
        for (const [type, fields] of Object.entries(THRESHOLD_FIELDS)) {
          for (const f of fields) {
            const v = s.global?.[f.rule]?.[f.key];
            g[`${f.rule}.${f.key}`] = v != null ? String(v) : "";
          }
          void type;
        }
        setGlobalVals(g);
        setFeeSub(s.fee?.subscribePct != null ? String(s.fee.subscribePct) : "");
        const ft: Record<string, string> = {};
        for (const td of TIER_KEYS) {
          const t = s.fee?.tiers?.find((x: FeeTier) => x.maxDays === td.maxDays);
          ft[tk(td.maxDays)] = t != null ? String(t.pct) : "";
        }
        setFeeTiers(ft);
      })
      .catch((e) => notify(e?.message ?? "设置加载失败", "err"));
  }, [userId]);

  if (!settings) return <p className="py-10 text-center text-sm text-muted-foreground">加载中…</p>;

  const save = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const targetAllocation: Record<string, number> = {};
      let sum = 0;
      for (const t of ALLOC_TYPES) {
        const raw = alloc[t].trim();
        if (raw !== "") {
          const n = Number(raw);
          if (!Number.isFinite(n) || n < 0 || n > 100) throw new ApiError("占比需为 0-100 的数字", "invalid");
          targetAllocation[t] = n;
          sum += n;
        }
      }
      if (Object.keys(targetAllocation).length && Math.abs(sum - 100) > 0.01) {
        throw new ApiError(`目标配置占比合计为 ${sum}%，需等于 100%（未设置的类别请全部留空）`, "invalid");
      }
      const global: Record<string, Record<string, number>> = {};
      for (const [key, raw] of Object.entries(globalVals)) {
        const v = raw.trim();
        if (v === "") continue;
        const n = Number(v);
        if (!Number.isFinite(n)) throw new ApiError("阈值需为数字", "invalid");
        const [rule, field] = key.split(".");
        (global[rule] ??= {})[field] = n;
      }
      const data: SettingsData = {};
      if (Object.keys(targetAllocation).length) data.targetAllocation = targetAllocation;
      if (gold.trim() !== "") {
        const g = Number(gold);
        if (!Number.isFinite(g) || g < 0 || g > 100) throw new ApiError("黄金目标占比需为 0-100", "invalid");
        data.targetGoldPct = g;
      }
      if (Object.keys(global).length) data.global = global;
      const fee: { subscribePct?: number; tiers?: FeeTier[] } = {};
      const subRaw = feeSub.trim();
      if (subRaw !== "") {
        const n = Number(subRaw);
        if (!Number.isFinite(n) || n < 0 || n > 2) throw new ApiError("申购费率需为 0-2 的数字", "invalid");
        fee.subscribePct = n;
      }
      if (TIER_KEYS.some((td) => (feeTiers[tk(td.maxDays)] ?? "").trim() !== "")) {
        fee.tiers = TIER_KEYS.map((td) => {
          const raw = (feeTiers[tk(td.maxDays)] ?? "").trim();
          const def = DEFAULT_FEE.tiers.find((x) => x.maxDays === td.maxDays)?.pct ?? 0;
          const n = raw === "" ? def : Number(raw);
          if (!Number.isFinite(n) || n < 0 || n > 5) throw new ApiError("赎回费档需为 0-5 的数字", "invalid");
          return { maxDays: td.maxDays, pct: n };
        });
      }
      if (fee.subscribePct != null || fee.tiers) data.fee = fee;
      await apiPost("set_settings", { user_id: userId, data });
      notify("设置已保存", "ok");
      onChanged({ refresh: true });
    } catch (e) {
      notify(e instanceof ApiError ? e.message : "保存失败", "err");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6 pb-4">
      <section>
        <h2 className="mb-1 text-sm font-medium">目标资产大类配置（G1 再平衡用，可留空关闭）</h2>
        <p className="mb-3 text-xs text-muted-foreground">各类占比合计需为 100%。触发条件：实际占比偏离目标 ≥5 个百分点。</p>
        <div className="grid grid-cols-2 gap-3">
          {ALLOC_TYPES.map((t) => (
            <label key={t} className="block">
              <span className="mb-1.5 block text-xs text-muted-foreground">{TYPE_LABELS[t]} 目标占比（%）</span>
              <Input inputMode="decimal" className="num" value={alloc[t]}
                onChange={(e) => setAlloc((s) => ({ ...s, [t]: e.target.value }))} placeholder="如 40" />
            </label>
          ))}
        </div>
      </section>

      <section>
        <h2 className="mb-3 text-sm font-medium">黄金目标占比（GD1 用）</h2>
        <label className="block max-w-40">
          <span className="mb-1.5 block text-xs text-muted-foreground">目标 %（默认 12）</span>
          <Input inputMode="decimal" className="num" value={gold}
            onChange={(e) => setGold(e.target.value)} placeholder="12" />
        </label>
      </section>

      <section>
        <h2 className="mb-1 text-sm font-medium">全局阈值默认值</h2>
        <p className="mb-3 text-xs text-muted-foreground">留空使用系统默认；单个持仓可在「持仓管理 → 规则」里再覆盖。改完点底部保存并立即重算。</p>
        {Object.entries(THRESHOLD_FIELDS).map(([type, fields]) => (
          <div key={type} className="mb-4">
            <p className="mb-2 text-xs font-medium text-primary">{TYPE_LABELS[type]}</p>
            <div className="grid grid-cols-2 gap-3">
              {fields.map((f) => (
                <label key={`${f.rule}.${f.key}`} className="block">
                  <span className="mb-1.5 block text-xs text-muted-foreground">
                    {f.rule} {f.label}{f.unit ? `（${f.unit}）` : ""} — 默认 {DEFAULT_THRESHOLDS[f.rule]?.[f.key] ?? "--"}
                  </span>
                  <Input inputMode="decimal" className="num" value={globalVals[`${f.rule}.${f.key}`]}
                    onChange={(e) => setGlobalVals((s) => ({ ...s, [`${f.rule}.${f.key}`]: e.target.value }))}
                    placeholder="留空用默认" />
                </label>
              ))}
            </div>
          </div>
        ))}
      </section>

      <section>
        <h2 className="mb-1 text-sm font-medium">场外基金默认费率（M5）</h2>
        <p className="mb-3 text-xs text-muted-foreground">
          留空使用系统典型默认值（申购 0.15% 折后；赎回 &lt;7天 1.5% / &lt;1年 0.5% / &lt;2年 0.25% / ≥2年 0）。
          单个基金可在「持仓管理 → 规则」里按持仓覆盖；填写任一档赎回费率将整档替换默认阶梯。费用为预估值，以基金公司实际确认为准。
        </p>
        <div className="grid grid-cols-2 gap-3">
          <label className="block">
            <span className="mb-1.5 block text-xs text-muted-foreground">申购费率（%）— 默认 0.15</span>
            <Input inputMode="decimal" className="num" value={feeSub}
              onChange={(e) => setFeeSub(e.target.value)} placeholder="留空用默认" />
          </label>
          {TIER_KEYS.map((td) => (
            <label key={tk(td.maxDays)} className="block">
              <span className="mb-1.5 block text-xs text-muted-foreground">
                {td.label} — 默认 {DEFAULT_FEE.tiers.find((x) => x.maxDays === td.maxDays)?.pct ?? "--"}
              </span>
              <Input inputMode="decimal" className="num" value={feeTiers[tk(td.maxDays)] ?? ""}
                onChange={(e) => setFeeTiers((s) => ({ ...s, [tk(td.maxDays)]: e.target.value }))}
                placeholder="留空用默认" />
            </label>
          ))}
        </div>
      </section>

      <Button className="w-full" disabled={busy} onClick={save}>
        {busy ? "保存中…" : "保存设置并重算建议"}
      </Button>
    </div>
  );
}
