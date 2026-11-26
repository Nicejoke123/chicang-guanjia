import { useEffect, useState } from "react";
import { apiGet } from "../api";
import { AdviceCard } from "../shared";
import type { Advice } from "../types";

export default function History({ userId }: { userId: string }) {
  const [advices, setAdvices] = useState<Advice[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    apiGet("advice_history", { user_id: userId })
      .then((d) => setAdvices((d as { advices: Advice[] }).advices))
      .catch((e) => setError(e?.message ?? "加载失败"));
  }, [userId]);

  if (error) return <p className="py-10 text-center text-sm text-destructive">{error}</p>;
  if (advices == null) return <p className="py-10 text-center text-sm text-muted-foreground">加载中…</p>;
  if (advices.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
        暂无历史建议。每个交易日收盘后生成，会在这里逐日归档。
      </p>
    );
  }
  const groups: [string, Advice[]][] = [];
  const map = new Map<string, Advice[]>();
  for (const a of advices) {
    if (!map.has(a.advice_date)) {
      const arr: Advice[] = [];
      map.set(a.advice_date, arr);
      groups.push([a.advice_date, arr]);
    }
    map.get(a.advice_date)!.push(a);
  }
  return (
    <div className="grid gap-5 pb-4 lg:grid-cols-2 lg:items-start 2xl:grid-cols-3">
      {groups.map(([date, list], i) => (
        <section key={date}>
          <h2 className="mb-2 text-sm font-medium">
            {date}
            {i === 0 && <span className="ml-2 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">最新</span>}
          </h2>
          {list.length === 0 ? (
            <p className="text-xs text-muted-foreground">当日全部持仓在规则区间内，无触发建议</p>
          ) : (
            <div className="space-y-2.5">
              {list.map((a, j) => <AdviceCard key={`${date}-${j}`} advice={a} />)}
            </div>
          )}
        </section>
      ))}
    </div>
  );
}
