import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Toaster, toast } from "sonner";
import { apiGet, apiPost } from "./api";
import { annotatePositions } from "./shared";
import type { DashboardData, UserInfo } from "./types";
import Entry from "./views/Entry";
import Dashboard from "./views/Dashboard";
import Market from "./views/Market";
import Hot from "./views/Hot";
import Watch from "./views/Watch";
import Opportunities from "./views/Opportunities";
import Today from "./views/Today";
import Positions from "./views/Positions";
import Settings from "./views/Settings";

const USER_KEY = "cc_user";
const TABS = [
  { id: "dash", label: "总览" },
  { id: "market", label: "市场" },
  { id: "hot", label: "热点" },
  { id: "watch", label: "看盘" },
  { id: "opps", label: "找机会" },
  { id: "today", label: "今日" },
  { id: "positions", label: "持仓" },
  { id: "settings", label: "设置" },
] as const;
type TabId = (typeof TABS)[number]["id"];

const TAB_KEY = "app:tab";
const THEME_KEY = "app:theme";
type Theme = "light" | "dark";

// 主题：默认浅色（暖象牙白 + 香槟金），可切到深色（午夜海军蓝）。
// 初值从 <html data-theme> 读——index.html 里的内联脚本已在首帧前写好，避免闪一下白/黑。
const readTheme = (): Theme =>
  document.documentElement.dataset.theme === "dark" ? "dark" : "light";

function ThemeGlyph({ dark }: { dark: boolean }) {
  return dark ? (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
      strokeLinecap="round" strokeLinejoin="round" className="size-4" aria-hidden>
      <path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.6 6.6 0 0 0 9.8 9.8Z" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
      strokeLinecap="round" strokeLinejoin="round" className="size-4" aria-hidden>
      <circle cx="12" cy="12" r="4.2" />
      <path d="M12 2.6v2.2M12 19.2v2.2M2.6 12h2.2M19.2 12h2.2M5.4 5.4l1.6 1.6M17 17l1.6 1.6M18.6 5.4 17 7M7 17l-1.6 1.6" />
    </svg>
  );
}

// 顶部（手机）和左侧（大屏）共用的一组主 Tab 按钮
function TabButtons({ tab, onPick, vertical }: {
  tab: TabId; onPick: (id: TabId) => void; vertical?: boolean;
}) {
  return (
    <>
      {TABS.map((t) => (
        <button key={t.id}
          className={`${vertical ? "w-full px-3 text-left" : "shrink-0 whitespace-nowrap px-2.5"} tab-pill rounded-md py-1.5 text-sm ${
            tab === t.id
              ? `bg-primary/10 font-medium text-primary${vertical ? " nav-active" : ""}`
              : "text-muted-foreground hover:bg-secondary/60"
          }`}
          onClick={() => onPick(t.id)}>
          {t.label}
        </button>
      ))}
    </>
  );
}

// Tab 状态以 URL hash 为准（#/market、#/market/breadth）：刷新后浏览器把地址原样还回来，
// 不依赖 localStorage 是否被清、也不依赖 webview 的存储策略；localStorage 只当「URL 没带 tab 时」的兜底。
const readHashTab = (): TabId | null => {
  const m = /^#\/([a-z]+)/.exec(window.location.hash);
  return m && TABS.some((t) => t.id === m[1]) ? (m[1] as TabId) : null;
};
const SCROLL_PREFIX = "app:scroll:";

// 记住每个主 Tab 的滚动位置：切 Tab 之前、以及页面隐藏/刷新前各存一次快照。
// 不在 scroll 事件里连续存——切 Tab 时内容变短会把 scrollY 归零，那种「收缩归零」不能当用户的真实位置。
// 恢复时按 rAF 轮询「内容够不够高」（接口没回来时页面很短），最长等 8 秒；用户一动滚轮/触摸/按键就放弃。
function useScrollMemory(key: string) {
  const keyRef = useRef(key);
  keyRef.current = key;

  const remember = useCallback(() => {
    try {
      sessionStorage.setItem(`${SCROLL_PREFIX}${keyRef.current}`, String(Math.round(window.scrollY)));
    } catch { /* 隐私模式忽略 */ }
  }, []);

  useEffect(() => {
    const onHide = () => remember();
    window.addEventListener("pagehide", onHide);
    window.addEventListener("beforeunload", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      window.removeEventListener("beforeunload", onHide);
    };
  }, [remember]);

  useEffect(() => {
    let target = 0;
    try {
      target = Number(sessionStorage.getItem(`${SCROLL_PREFIX}${key}`)) || 0;
    } catch { /* 忽略 */ }
    if (target <= 0) {
      window.scrollTo(0, 0);
      return;
    }
    let cancelled = false;
    const cancel = () => { cancelled = true; };
    window.addEventListener("wheel", cancel, { passive: true, once: true });
    window.addEventListener("touchstart", cancel, { passive: true, once: true });
    window.addEventListener("keydown", cancel, { once: true });
    const started = Date.now();
    const tick = () => {
      if (cancelled) return;
      const max = document.documentElement.scrollHeight - window.innerHeight;
      if (max >= target - 8) {
        window.scrollTo(0, Math.min(target, max));
        return;
      }
      if (Date.now() - started > 8000) return;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      window.removeEventListener("wheel", cancel);
      window.removeEventListener("touchstart", cancel);
      window.removeEventListener("keydown", cancel);
    };
  }, [key]);

  return remember;
}

export default function App() {
  const [user, setUser] = useState<UserInfo | null>(() => {
    try {
      const raw = localStorage.getItem(USER_KEY);
      if (!raw) return null;
      const u = JSON.parse(raw);
      return typeof u?.id === "string" && typeof u?.name === "string" ? u : null;
    } catch {
      return null;
    }
  });
  const [tab, setTabState] = useState<TabId>(() => {
    const fromHash = readHashTab();
    if (fromHash) return fromHash;
    try {
      const saved = localStorage.getItem(TAB_KEY);
      return TABS.some((t) => t.id === saved) ? (saved as TabId) : "dash";
    } catch {
      return "dash";
    }
  });
  // 找机会页点「看盘 →」时带来的代码：先存这儿，再切到看盘页；Watch 只在挂载时读 initialCode。
  // 离开看盘页就清空，否则下次直接点「看盘」会被上一次的跳转代码抢走（看盘页自己也记着 watch:code）。
  const [watchCode, setWatchCode] = useState<string | null>(null);
  // 从哪个页面点进来的（热点 / 找机会 …）：只在「带代码跳进去」时记，用来在看盘页显示「← 返回 xxx」。
  // 从侧栏直接点「看盘」不算跳转，不给返回按钮。用 ref 传值是因为 setTab 会先于 state 更新读到它。
  const [watchFrom, setWatchFrom] = useState<TabId | null>(null);
  const watchFromRef = useRef<TabId | null>(null);
  const rememberScroll = useScrollMemory(tab);
  const setTab = useCallback((id: TabId) => {
    rememberScroll(); // 先把当前滚动位置存进「旧 Tab」名下，再切内容
    if (id !== "watch") setWatchCode(null);
    // 进看盘：只有「别的页面带着代码跳过来」才有返回目标；其它情况一律清空（侧栏直接进 = 不需要返回）
    setWatchFrom(id === "watch" ? watchFromRef.current : null);
    if (id !== "watch") watchFromRef.current = null;
    setTabState(id);
    try {
      localStorage.setItem(TAB_KEY, id);
    } catch { /* 隐私模式忽略 */ }
    const next = `#/${id}`;
    if (window.location.hash !== next) window.history.replaceState(null, "", next);
  }, [rememberScroll]);

  /** 从某个页面点「看盘」跳过去：记住来源页，看盘页据此显示「← 返回 xxx」 */
  const gotoWatch = useCallback((code: string, from: TabId) => {
    watchFromRef.current = from;
    setWatchCode(code);
    setTab("watch");
  }, [setTab]);

  // 地址栏反过来也能驱动 Tab：用户手改 URL 或用浏览器的前进/后退时同步过来
  // （自己用 replaceState 写 hash 不会触发 hashchange，所以不会自激）
  useEffect(() => {
    const onHash = () => {
      const fromHash = readHashTab();
      if (!fromHash || fromHash === tab) return;
      setWatchCode(null); // 手改地址/前进后退这次没有「带代码跳看盘」的意图，别拿旧代码顶替
      setTabState(fromHash);
      try {
        localStorage.setItem(TAB_KEY, fromHash);
      } catch { /* 忽略 */ }
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [tab]);

  // 首次进入时也把 Tab 写进地址栏（含从 localStorage 兜底还原的情况）
  useEffect(() => {
    const next = `#/${tab}`;
    if (window.location.hash !== next && !/^#\/market\//.test(window.location.hash)) {
      window.history.replaceState(null, "", next);
    }
  }, [tab]);
  const [data, setData] = useState<DashboardData | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [addSignal, setAddSignal] = useState(0);
  const [theme, setTheme] = useState<Theme>(readTheme);
  // 页脚构建时间：优先用线上镜像的构建时间（/version），拿不到才退回前端打包时的常量
  const [buildStamp, setBuildStamp] = useState<string>(__BUILD_ID__);

  useEffect(() => {
    let alive = true;
    fetch("/version", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((v: { build_time?: string } | null) => {
        if (alive && v && typeof v.build_time === "string" && v.build_time) setBuildStamp(v.build_time);
      })
      .catch(() => {
        /* 本地 vite dev 或旧版本服务没有该接口：保持常量，不打扰用户 */
      });
    return () => {
      alive = false;
    };
  }, []);

  // 主题落到 <html data-theme>，顺带更新移动端浏览器地址栏颜色
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* 隐私模式忽略 */ }
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#0d1420" : "#f7f4ed");
  }, [theme]);
  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === "dark" ? "light" : "dark"));
  }, []);
  const sessionRefreshed = useRef(false);

  // 刷新后回到原来那个 Tab 的滚动位置（关闭浏览器自带恢复，避免两边抢滚动条）
  useEffect(() => {
    if ("scrollRestoration" in history) history.scrollRestoration = "manual";
  }, []);

  const notify = useCallback((msg: string, kind: "ok" | "err" = "ok") => {
    kind === "ok" ? toast.success(msg) : toast.error(msg);
  }, []);

  const loadDashboard = useCallback(async () => {
    if (!user) return;
    try {
      const d = (await apiGet("dashboard", { user_id: user.id })) as unknown as DashboardData;
      setData(d);
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, [user]);

  const refreshAll = useCallback(async (silent = false) => {
    if (!user || refreshing) return;
    setRefreshing(true);
    try {
      await apiPost("refresh", { user_id: user.id });
      await loadDashboard();
      if (!silent) notify("行情已更新，建议已重算");
    } catch {
      if (!silent) notify("行情源暂时不可用，显示的是最近快照", "err");
      await loadDashboard();
    } finally {
      setRefreshing(false);
    }
  }, [user, refreshing, loadDashboard, notify]);

  const onChanged = useCallback((opts?: { refresh?: boolean }) => {
    if (opts?.refresh) void refreshAll(true);
    else void loadDashboard();
  }, [refreshAll, loadDashboard]);

  useEffect(() => {
    if (!user) return;
    void loadDashboard();
    if (!sessionRefreshed.current) {
      sessionRefreshed.current = true;
      void refreshAll(true);
    }
    const iv = setInterval(() => void loadDashboard(), 60_000);
    return () => clearInterval(iv);
  }, [user, loadDashboard, refreshAll]);

  const annotatedPositions = useMemo(() => (data ? annotatePositions(data) : []), [data]);

  const enter = (u: UserInfo) => {
    localStorage.setItem(USER_KEY, JSON.stringify(u));
    sessionRefreshed.current = false;
    setData(null);
    setTab("dash");
    setUser(u);
  };
  const switchUser = () => {
    localStorage.removeItem(USER_KEY);
    setUser(null);
    setData(null);
  };

  if (!user) {
    return (
      <div className="min-h-dvh bg-background text-foreground">
        <Entry onEnter={enter} />
        <Toaster position="top-center" theme={theme} />
      </div>
    );
  }

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-lg flex-col bg-background text-foreground lg:max-w-none lg:flex-row">
      {/* 大屏：左侧固定导航 */}
      <aside className="sticky top-0 hidden h-dvh w-60 shrink-0 flex-col border-r border-border bg-sidebar px-4 py-6 lg:flex">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-sm font-semibold tracking-wide">持仓管家</h1>
          <span className="rounded-full bg-secondary px-2 py-0.5 text-xs text-secondary-foreground">
            {user.name}
          </span>
        </div>
        <div className="mt-2 flex items-center gap-3">
          <button
            className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            onClick={switchUser}>
            切换用户
          </button>
          <button
            className="flex items-center gap-1.5 rounded-full border border-border px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
            onClick={toggleTheme}
            title="切换浅色 / 深色">
            <ThemeGlyph dark={theme === "dark"} />
            {theme === "dark" ? "深色" : "浅色"}
          </button>
        </div>
        <nav className="mt-6 flex flex-col gap-0.5" aria-label="主菜单">
          <TabButtons tab={tab} onPick={setTab} vertical />
        </nav>
        <p className="mt-auto text-[10px] leading-relaxed text-muted-foreground">
          规则引擎基于公开行情计算，仅供参考
          <span className="mt-1 block opacity-70">构建 {buildStamp}</span>
        </p>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
      <header className="sticky top-0 z-30 border-b border-border bg-background/90 backdrop-blur lg:hidden">
        <div className="flex items-center justify-between px-4 py-3">
          <h1 className="text-sm font-semibold tracking-wide">
            持仓管家
            <span className="ml-2 rounded-full bg-secondary px-2 py-0.5 text-xs font-normal text-secondary-foreground">
              {user.name}
            </span>
          </h1>
          <div className="flex items-center gap-3">
            <button className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
              onClick={switchUser}>
              切换用户
            </button>
            <button
              className="rounded-full border border-border p-1.5 text-muted-foreground transition-colors hover:border-primary/40 hover:text-foreground"
              onClick={toggleTheme}
              aria-label="切换浅色 / 深色主题">
              <ThemeGlyph dark={theme === "dark"} />
            </button>
          </div>
        </div>
        <nav className="scrollbar-none flex gap-1 overflow-x-auto px-3 pb-2" aria-label="主菜单">
          <TabButtons tab={tab} onPick={setTab} />
        </nav>
      </header>

      <main className="mx-auto w-full max-w-lg flex-1 px-4 pt-4 md:max-w-2xl lg:max-w-5xl lg:px-8 lg:pt-7 2xl:max-w-7xl">
        {loadError && !data && (
          <div className="rounded-lg border border-destructive/40 p-4 text-center text-sm text-destructive">
            数据加载失败，请检查网络后
            <button className="underline" onClick={() => loadDashboard()}>重试</button>
          </div>
        )}
        <div key={tab} className="anim-rise">
        {!data ? (
          loadError ? null : (
            <div className="space-y-4 pt-4">
              {[96, 140, 88].map((h, i) => (
                <div key={i} className={`skeleton d${i + 1} rounded-xl`} style={{ height: h }} />
              ))}
              <p className="text-center text-xs text-muted-foreground">正在加载行情与建议…</p>
            </div>
          )
        ) : tab === "dash" ? (
          <Dashboard data={data} refreshing={refreshing}
            onAddPosition={() => { setTab("positions"); setAddSignal((n) => n + 1); }}
            onManualRefresh={() => refreshAll()}
            onGotoWatch={(code) => gotoWatch(code, "dash")} />
        ) : tab === "market" ? (
          <Market />
        ) : tab === "hot" ? (
          <Hot onGotoWatch={(code) => gotoWatch(code, "hot")} />
        ) : tab === "watch" ? (
          <Watch userId={user.id} notify={notify} positions={annotatedPositions} onChanged={onChanged}
            initialCode={watchCode ?? undefined}
            backLabel={watchFrom ? TABS.find((t) => t.id === watchFrom)?.label : undefined}
            onBack={watchFrom ? () => { watchFromRef.current = null; setTab(watchFrom); } : undefined} />
        ) : tab === "opps" ? (
          <Opportunities userId={user.id}
            onGotoWatch={(code) => gotoWatch(code, "opps")}
            onGotoPositions={() => setTab("positions")} />
        ) : tab === "today" ? (
          <Today userId={user.id} />
        ) : tab === "positions" ? (
          <Positions userId={user.id} positions={annotatedPositions}
            feeDefaults={data.fee_defaults} feeCfgByPos={data.fee_cfg_by_pos}
            onChanged={onChanged} notify={notify} addSignal={addSignal}
            onAddSignalConsumed={() => setAddSignal(0)} />
        ) : (
          <Settings userId={user.id} notify={notify} onChanged={onChanged} />
        )}
        </div>
      </main>

      <footer className="mx-auto w-full max-w-lg px-4 pb-5 pt-3 text-center text-[10px] leading-relaxed text-muted-foreground md:max-w-2xl lg:max-w-5xl lg:pb-8 2xl:max-w-7xl">
        建议由规则引擎基于公开行情计算，仅供参考，不构成投资建议；场外基金净值为 T+1 确认价，积存金基准价与银行成交价存在价差
        <span className="mt-1 block text-muted-foreground/75">构建 {buildStamp}</span>
      </footer>
      </div>
      <Toaster position="top-center" theme={theme} />
    </div>
  );
}
