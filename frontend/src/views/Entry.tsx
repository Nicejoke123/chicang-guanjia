import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiGet, apiPost, ApiError } from "../api";
import type { UserInfo } from "../types";

export default function Entry({ onEnter }: { onEnter: (u: UserInfo) => void }) {
  const [users, setUsers] = useState<UserInfo[] | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    apiGet("users")
      .then((d) => setUsers((d as { users: UserInfo[] }).users))
      .catch(() => setUsers([]));
  }, []);

  const enter = async (rawName?: string) => {
    const n = (rawName ?? name).trim();
    if (!n || busy) return;
    setBusy(true);
    setError("");
    try {
      const d = (await apiPost("create_user", { name: n })) as { user: UserInfo };
      onEnter(d.user);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "进入失败，请重试");
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto flex min-h-dvh max-w-md flex-col justify-center px-6">
      <div className="mb-8 text-center">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-primary/10 text-2xl">
          <span className="font-semibold text-primary">¥</span>
        </div>
        <h1 className="text-2xl font-semibold tracking-tight">持仓管家</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          基金 · 黄金 · 股票，每个交易日收盘后给你一份可追溯的买卖建议
        </p>
      </div>

      {users && users.length > 0 && (
        <div className="mb-5">
          <p className="mb-2 text-xs text-muted-foreground">选择用户</p>
          <div className="flex flex-wrap gap-2">
            {users.map((u) => (
              <Button key={u.id} variant="secondary" size="lg"
                className="rounded-full" onClick={() => enter(u.name)}>
                {u.name}
              </Button>
            ))}
          </div>
        </div>
      )}

      <div>
        <p className="mb-2 text-xs text-muted-foreground">新用户：输入姓名进入（首次输入即创建）</p>
        <div className="flex gap-2">
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && enter()}
            placeholder="你的姓名"
            maxLength={20}
          />
          <Button onClick={() => enter()} disabled={busy || !name.trim()}>
            {busy ? "进入中…" : "进入"}
          </Button>
        </div>
      </div>
      {error && <p className="mt-3 text-sm text-destructive">{error}</p>}
      <p className="mt-10 text-center text-xs leading-relaxed text-muted-foreground">
        建议基于你设定的规则与公开行情数据计算，仅供参考，不构成投资建议
      </p>
    </div>
  );
}
