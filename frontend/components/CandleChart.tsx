// 蜡烛图（M15 看盘）：纯 SVG 手绘，不引第三方图表库。
// 结构：价格区（蜡烛或分时折线 + MA + 支撑压力虚线 + 昨收基准线 + 日内均价 + T 点 + 我的买卖点）
//       + 成交量区 + 右侧价格轴 + 底部时间轴 + 悬停十字光标。
// 场外基金只有每日净值、分时只有每分钟收盘价 → lineMode 画折线，不画蜡烛（分时用 volume 保留成交量区）。
// 缩放：按住滚轮上下拖（或 Ctrl/⌘+滚轮、或右上角 ＋/－）放大缩小；放大后按住左键左右拖翻历史。
import { useEffect, useMemo, useRef, useState } from "react";
import type { WatchBar, WatchLevel } from "../src/types";

export type ChartMarker = {
  i: number;                       // 说明：标在第几根 K 线上
  side: "buy" | "sell";
  price: number;                   // 成交价（画在 K 线上下沿之外，避免压住实体）
  text: string;                    // 悬停提示（日期 + 价格 + 份额）
};

type Props = {
  bars: WatchBar[];
  ma: Record<string, (number | null)[]>;
  supports?: WatchLevel[];
  resistances?: WatchLevel[];
  vwap?: number | null;
  height?: number;
  decimals?: number;
  /** 场外基金：按净值画折线（没有开高低，硬画蜡烛是假的） */
  lineMode?: boolean;
  /** 日内 T 点：画成两条横线并在右侧标价 */
  tpoints?: { low: number | null; high: number | null } | null;
  /** 我的买卖点（来自 trades，按 trade_date 落到对应的 K 线上） */
  markers?: ChartMarker[];
  /** 我的买入均价（虚线） */
  costLine?: number | null;
  /** 基准线（分时用昨收）：贯穿全图的细虚线 + 右侧小价签，颜色走中性灰，不跟支撑/压力撞色 */
  baseline?: { price: number | null; label: string } | null;
  /** 折线模式下是否仍画成交量区（分时看量能要画；场外基金没有成交量，不画） */
  volume?: boolean;
  /**
   * 分时固定槽（240 个「HH:MM」，09:31…11:30 + 13:01…15:00）。
   * 传了它就按固定时间轴铺开：还没走到的时间槽留空、x 轴不随 bar 根数伸缩，并且禁掉缩放/拖动。
   */
  slots?: string[];
  /** 分时时间轴刻度（「HH:MM」，允许 13:00 这种没有 bar 的钟点，落在午休那道缝上） */
  ticks?: string[];
  /**
   * 分时折线专用的连续收盘价（长度 = slots 长度，没走到的分钟为 null）。
   * 冷门标的有些分钟没成交、接口不给那根 bar，直接按 bar 画会断成一截一截；
   * 后端已经把空槽用前一笔收盘价补齐，这里优先用它，没有就退回按 bar 画。
   */
  series?: (number | null)[] | null;
  /** 换标的 / 换周期时清掉缩放（如 "sh600519|1"） */
  resetKey?: string;
};

const MA_COLORS: Record<string, string> = {
  "5": "var(--primary)",
  "10": "var(--chart-2)",
  "20": "var(--chart-4)",
};

const fmt = (v: number | null | undefined, d = 2) =>
  v == null || !Number.isFinite(v) ? "--" : v.toFixed(d);

// 9px 字号下的粗估宽度：中文按 9px，ASCII 按 5.2px
const labelW = (text: string) => {
  let w = 0;
  for (const ch of text) w += /[\u4e00-\u9fa5]/.test(ch) ? 9 : 5.2;
  return Math.ceil(w) + 6;
};

const MIN_VISIBLE = 12;             // 最多放大到只剩 12 根，再往里就没形状了
const ZOOM_STEP = 1.18;             // 每一格滚轮的缩放倍率
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

const fmtVol = (v: number | null | undefined) => {
  if (v == null || !Number.isFinite(v)) return "--";
  if (v >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(2)} 万`;
  return String(Math.round(v));
};

export function CandleChart({
  bars, ma, supports = [], resistances = [], vwap, height = 320, decimals = 2,
  lineMode = false, tpoints = null, markers = [], costLine = null, baseline = null, volume,
  slots, ticks, series = null, resetKey,
}: Props) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  // 缩放：可见根数（null = 全览）；panEnd = 视野右端离最后一根的根数，用来左右翻历史
  const [zoomN, setZoomN] = useState<number | null>(null);
  const [panEnd, setPanEnd] = useState(0);
  const drag = useRef<{ mode: "mid" | "pan"; x: number; y: number; zoom0: number; pan0: number } | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (w > 0) setWidth(Math.round(w));
    });
    ro.observe(el);
    setWidth(Math.round(el.getBoundingClientRect().width));
    return () => ro.disconnect();
  }, []);

  // 换标的/换周期 → 回到全览
  useEffect(() => {
    setZoomN(null);
    setPanEnd(0);
  }, [resetKey]);

  // ---- 分时固定槽 ----
  // A 股 1 分钟线的标号是「这一分钟的结束时刻」：没有 09:30，第一根是 09:31；下午第一根是 13:01。
  // 所以 bar → 槽位：09:31 = 槽 0 … 11:30 = 槽 119，13:01 = 槽 120 … 15:00 = 槽 239。
  const slotCount = slots?.length ?? 0;
  const slotMode = slotCount > 0;
  const hmOf = (t: string): number | null => {
    const raw = String(t ?? "");
    const hm = raw.length > 5 ? raw.slice(11, 16) : raw.slice(0, 5);
    if (!/^\d{2}:\d{2}$/.test(hm)) return null;
    return Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
  };
  // bar 落到哪个槽（0..239），落在午休/收盘后就丢掉（隔夜尾巴不会混进来）
  const slotOf = (t: string): number | null => {
    const m0 = hmOf(t);
    if (m0 == null) return null;
    if (m0 >= 571 && m0 <= 690) return m0 - 571;              // 09:31–11:30
    if (m0 >= 781 && m0 <= 900) return m0 - 781 + 120;        // 13:01–15:00
    return null;
  };
  // 刻度落在哪条「分钟边界」上（1..240）：13:00 是 120，正好夹在 11:30(120) 和 13:01(121) 之间
  const seamOf = (t: string): number | null => {
    const m0 = hmOf(t);
    if (m0 == null) return null;
    if (m0 >= 571 && m0 <= 690) return m0 - 570;              // 09:31–11:30
    if (m0 >= 780 && m0 <= 900) return m0 - 780 + 120;        // 13:00–15:00
    return null;
  };
  const vslot = useMemo<(WatchBar | null)[]>(() => {
    if (!slotMode) return [];
    const arr: (WatchBar | null)[] = new Array(slotCount).fill(null);
    // 1 分钟数据会多取几百根（跨到前一交易日），只认最后一根那天的 bar：
    // 否则昨天的 bar 会填进同样的槽位，把今天的分时画花。
    let day = "";
    for (let i = bars.length - 1; i >= 0; i--) {
      const b = bars[i];
      if (b) { day = String(b.t ?? "").slice(0, 10); break; }
    }
    for (const b of bars) {
      if (String(b.t ?? "").slice(0, 10) !== day) continue;
      const i = slotOf(String(b.t));
      if (i != null && i >= 0 && i < slotCount) arr[i] = b;
    }
    return arr;
  }, [bars, slotMode, slotCount]);

  // 可见窗口（尾部对齐；放大后可以用 panEnd 往回翻）。固定槽模式下没有窗口概念：整天 240 格
  const total = slotMode ? slotCount : bars.length;
  const viewN = slotMode ? slotCount : total ? clamp(Math.round(zoomN ?? total), MIN_VISIBLE, total) : 0;
  const end = slotMode ? slotCount : total ? clamp(total - panEnd, viewN, total) : 0;
  const start = slotMode ? 0 : Math.max(0, end - viewN);
  const vb = useMemo<(WatchBar | null)[]>(
    () => (slotMode ? vslot : bars.slice(start, end)),
    [slotMode, vslot, bars, start, end],
  );
  const vma = useMemo(() => {
    const out: Record<string, (number | null)[]> = {};
    // 固定槽模式下 x 轴是槽位、不是 bar 下标，均线切片对不上；分时页本来就不传 ma
    for (const [k, arr] of Object.entries(ma ?? {})) out[k] = slotMode ? [] : (arr ?? []).slice(start, end);
    return out;
  }, [ma, start, end, slotMode]);
  const vmarkers = useMemo(() => {
    if (slotMode) {
      // markers 的下标对齐的是传进来的 bars（分时 = 当天的分钟 K），槽位要按时间重新算
      const out: ChartMarker[] = [];
      for (const m of markers) {
        const t = bars[m.i]?.t;
        if (t == null) continue;
        const i = slotOf(String(t));
        if (i != null && i >= 0 && i < slotCount) out.push({ ...m, i });
      }
      return out;
    }
    return markers.map((m) => ({ ...m, i: m.i - start })).filter((m) => m.i >= 0 && m.i < vb.length);
  }, [markers, start, vb.length, slotMode, bars, slotCount]);
  const tpLow = tpoints?.low != null && Number.isFinite(tpoints.low) ? tpoints.low : null;
  const tpHigh = tpoints?.high != null && Number.isFinite(tpoints.high) ? tpoints.high : null;
  const cost = costLine != null && Number.isFinite(costLine) && costLine > 0 ? costLine : null;
  const basePrice = baseline?.price != null && Number.isFinite(baseline.price) ? baseline.price : null;
  // 折线模式默认不画成交量（场外基金没有量）；分时用 volume 显式打开
  const showVol = volume ?? !lineMode;

  const geo = useMemo(() => {
    const n = vb.length;
    if (!n || width < 80) return null;
    const pad = { l: 4, r: 54, t: 8, b: 18 };
    const innerW = Math.max(10, width - pad.l - pad.r);
    const innerH = Math.max(60, height - pad.t - pad.b);
    const volH = showVol ? Math.round(innerH * 0.2) : 0;
    const priceH = showVol ? innerH - volH - 10 : innerH;
    const volTop = pad.t + priceH + 10;
    const step = innerW / n;

    // 纵轴按 K 线本身定；离得超过 ±3% 的支撑压力既不画也不参与定标（否则 K 线会被压成一条线）
    const candlePool = vb.flatMap((b) => (b ? [b.high, b.low] : [])).filter((p) => Number.isFinite(p));
    const rawMin = Math.min(...candlePool);
    const rawMax = Math.max(...candlePool);
    const limitLo = rawMin * 0.97;
    const limitHi = rawMax * 1.03;
    const near = (p: number | null | undefined): p is number =>
      typeof p === "number" && Number.isFinite(p) && p >= limitLo && p <= limitHi;
    // 昨收既画基准线，也可能被后端当作压力/支撑列出来（tags[0] = 「前收」）：
    // 同一价位叠两条虚线只会糊成一片，所以有基准线时把「前收」那条让给基准线，其余照画。
    const dupOfBaseline = (l: WatchLevel) => basePrice != null && l.tags?.[0] === "前收";
    const shownSupports = supports.filter((l) => near(l.price) && !dupOfBaseline(l));
    const shownResistances = resistances.filter((l) => near(l.price) && !dupOfBaseline(l));
    const shownVwap = near(vwap) ? vwap : null;
    // T 点 / 买入均价 / 买卖点必须可见（哪怕在 1 分钟图上偏出去一点），所以不做 ±3% 过滤，
    // 只在偏得离谱（>8%）时丢——那种情况多半是周期没切对，画进来只会把 K 线压扁。
    const wide = (p: number | null | undefined): p is number =>
      typeof p === "number" && Number.isFinite(p) && p >= rawMin * 0.92 && p <= rawMax * 1.08;
    // 昨收多半就在今日区间里；放宽到 ±8%，分时开盘头几分钟也能看到基准线
    const shownBase = wide(basePrice) ? basePrice : null;
    const shownTpLow = wide(tpLow) ? tpLow : null;
    const shownTpHigh = wide(tpHigh) ? tpHigh : null;
    const shownCost = wide(cost) ? cost : null;
    const markerPrices = vmarkers.map((m) => m.price).filter((p) => wide(p));
    const pool = [...candlePool, ...shownSupports.map((l) => l.price), ...shownResistances.map((l) => l.price),
      ...(shownVwap ? [shownVwap] : []), ...(shownBase != null ? [shownBase] : []),
      ...(shownTpLow ? [shownTpLow] : []), ...(shownTpHigh ? [shownTpHigh] : []),
      ...(shownCost ? [shownCost] : []), ...markerPrices];
    let minP = Math.min(...pool);
    let maxP = Math.max(...pool);
    if (!(maxP > minP)) { maxP = minP + 1; }
    const padP = (maxP - minP) * 0.06;
    minP -= padP;
    maxP += padP;

    const vols = vb.map((b) => b?.volume ?? 0);
    const maxVol = Math.max(1, ...vols);

    const x = (i: number) => pad.l + (i + 0.5) * step;
    const y = (p: number) => pad.t + ((maxP - p) / (maxP - minP)) * priceH;
    const yVol = (v: number) => volTop + volH - (v / maxVol) * Math.max(1, volH);
    const candleW = Math.max(1, Math.min(10, step * 0.62));

    const maPaths = Object.entries(vma).map(([n2, arr]) => {
      let d = "";
      let open = false;
      for (let i = 0; i < Math.min(arr.length, n); i++) {
        const v = arr[i];
        if (v == null || !Number.isFinite(v)) { open = false; continue; }
        d += `${open ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
        open = true;
      }
      return { n: n2, d };
    });

    // 折线模式的净值曲线 / 分时线
    // 分时优先用后端补齐过的连续序列（没成交的分钟 = 前一笔价），否则冷门标的会断成好几截
    const lineSrc = slotMode && Array.isArray(series) && series.length === n ? series : null;
    let navPath = "";
    if (lineMode) {
      let open = false;
      for (let i = 0; i < n; i++) {
        const v = lineSrc ? lineSrc[i] : vb[i]?.close;
        if (v == null || !Number.isFinite(v)) { open = false; continue; }
        navPath += `${open ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
        open = true;
      }
    }

    const gridLines = 4;
    const gridTicks = Array.from({ length: gridLines + 1 }, (_, k) => {
      const p = minP + ((maxP - minP) * k) / gridLines;
      return { p, y: y(p) };
    });

    const dayOf = (t: string) => String(t ?? "").slice(0, 10);
    const days: number[] = []; // 每个交易日的首根下标
    if (!slotMode) {
      for (let i = 0; i < n; i++) {
        const cur = vb[i];
        if (!cur) continue;
        const prev = i > 0 ? vb[i - 1] : null;
        if (!prev || dayOf(cur.t) !== dayOf(prev.t)) days.push(i);
      }
    }
    const multiDay = !slotMode && days.length > 1;
    let timeIdx: number[];
    let labels: string[];
    let timeX: number[] | null = null;
    if (slotMode) {
      // 只画后端给的 10 个整点刻度，位置按「分钟边界」算（13:00 正好落在午休缝上）
      // 11:30 和 13:00 是同一道缝（都落在分钟边界 120），两个标签叠一起没法看 → 合成「11:30/13:00」
      const bySeam = new Map<number, string[]>();
      for (const tk0 of ticks ?? []) {
        const b = seamOf(tk0);
        if (b == null) continue;
        const lab = String(tk0).length > 5 ? String(tk0).slice(11, 16) : String(tk0).slice(0, 5);
        bySeam.set(b, [...(bySeam.get(b) ?? []), lab]);
      }
      const tk = [...bySeam.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([b, labs]) => ({ b, label: [...new Set(labs)].join("/") }));
      if (tk.length >= 2) {
        timeX = tk.map((x) => clamp(pad.l + x.b * step, pad.l, width - pad.r));
        timeIdx = tk.map((x) => clamp(x.b - 1, 0, Math.max(0, n - 1)));
        labels = tk.map((x) => x.label);
      } else {
        // slots 有、ticks 没给（老缓存回包）：退回「每 30 分钟一个刻度」
        const pick: number[] = [];
        for (let i = 0; i < n; i += 30) pick.push(i);
        if (pick[pick.length - 1] !== n - 1) pick.push(n - 1);
        timeIdx = pick;
        timeX = pick.map((i) => clamp(pad.l + (i + 0.5) * step, pad.l, width - pad.r));
        labels = pick.map((i) => String((slots ?? [])[i] ?? "").slice(-5));
      }
    } else if (multiDay && days.length <= 6) {
      // 每个交易日一根标签（首日 + 各日开盘处），日期写在轴上最不容易误读
      timeIdx = days;
      labels = days.map((i) => String(vb[i]?.t ?? "").slice(5, 10));
    } else if (n > 0 && String(vb[0]?.t ?? "").includes(":")) {
      // 分钟图（分时 / 单日的 5·15·30·60 分）：每 30 分钟一个刻度，09:30 10:00 … 15:00。
      // 240 根均分 6 个标签会落在 09:31 / 10:19 这种怪时间上，不如按整半点打。
      const halfHours = ["09:30", "10:00", "10:30", "11:00", "11:30", "13:00", "13:30", "14:00", "14:30", "15:00"];
      const firstAt = new Map<string, number>();
      for (let i = 0; i < n; i++) {
        const hm = String(vb[i]?.t ?? "").slice(11, 16);
        if (!firstAt.has(hm)) firstAt.set(hm, i);
      }
      const hit = halfHours.flatMap((sl) => {
        const i = firstAt.get(sl);
        return i == null ? [] : [{ i, label: sl }];
      });
      if (hit.length >= 2) {
        timeIdx = hit.map((h) => h.i);
        labels = hit.map((h) => h.label);
      } else {
        const labelCount = Math.min(6, n);
        timeIdx = Array.from({ length: labelCount }, (_, k) => Math.round((k * (n - 1)) / Math.max(1, labelCount - 1)));
        labels = timeIdx.map((i) => String(vb[i]?.t ?? "").slice(11, 16) || String(vb[i]?.t ?? "").slice(5));
      }
    } else {
      const labelCount = Math.min(6, n);
      timeIdx = Array.from({ length: labelCount }, (_, k) => Math.round((k * (n - 1)) / Math.max(1, labelCount - 1)));
      labels = timeIdx.map((i) => {
        const t = String(vb[i]?.t ?? "");
        return multiDay ? t.slice(5, 10) : t.slice(11, 16) || t.slice(5);
      });
    }

    // 标签防重叠：从上往下扫，与前一个已画标签不足 11px 的档位只留虚线不画字
    const drawnY: number[] = [];
    const canLabel = (py: number) => {
      if (drawnY.some((d) => Math.abs(d - py) < 11)) return false;
      drawnY.push(py);
      return true;
    };
    // 「上下真的到了点位没有」：找出当天摸到低吸/高抛的那根 K 线，画个点标出来（§6.21）
    const tpTouch = (() => {
      const empty = { low: null as number | null, high: null as number | null, lowN: 0, highN: 0, intraday: false };
      if (shownTpLow == null && shownTpHigh == null) return empty;
      const intraday = n > 0 && String(vb[0]?.t ?? "").includes(":");
      // 固定槽模式下后面全是空槽，最后一天要取「最后一根真的有数据的 bar」
      let lastDay = "";
      for (let i = n - 1; i >= 0; i--) {
        const b = vb[i];
        if (b) { lastDay = dayOf(b.t); break; }
      }
      const pool: number[] = [];
      for (let i = 0; i < n; i++) {
        const b = vb[i];
        if (!b) continue;
        // 分钟视图只看当天；日 K 视图里 T 点是「今天的日内价位」，只有最后一根有意义
        if (intraday ? dayOf(b.t) === lastDay : i === n - 1) pool.push(i);
      }
      let low: number | null = null;
      let lowN = 0;
      let high: number | null = null;
      let highN = 0;
      for (const i of pool) {
        const b = vb[i];
        if (!b) continue;
        if (shownTpLow != null && Number.isFinite(b.low) && b.low <= shownTpLow * 1.0005) {
          lowN += 1;
          if (low == null) low = i;
        }
        if (shownTpHigh != null && Number.isFinite(b.high) && b.high >= shownTpHigh * 0.9995) {
          highN += 1;
          if (high == null) high = i;
        }
      }
      return { low, high, lowN, highN, intraday };
    })();

    // 和 T 点同价的支撑/压力不再单独标字：同一条线上写「支撑 3455.97」+「低吸 3455.97」是重复信息，
    // 低吸/高抛更可执行，留它。线本身照画。
    const sameAsTp = (p: number) => (shownTpLow != null && Math.abs(p - shownTpLow) / p < 0.0015)
      || (shownTpHigh != null && Math.abs(p - shownTpHigh) / p < 0.0015);
    const resLabels = shownResistances.map((l) => (sameAsTp(l.price) ? false : canLabel(y(l.price) - 4)));
    const supLabels = shownSupports.map((l) => (sameAsTp(l.price) ? false : canLabel(y(l.price) + 10)));

    // 右列（T 点 / 买入均价）单独防重叠：它们贴在价格轴内侧，不能和左列抢
    const drawnRight: number[] = [];
    const canRight = (py: number) => {
      if (drawnRight.some((d) => Math.abs(d - py) < 12)) return false;
      drawnRight.push(py);
      return true;
    };
    const guardLow = shownTpLow != null ? canRight(y(shownTpLow)) : false;
    const guardHigh = shownTpHigh != null ? canRight(y(shownTpHigh)) : false;
    const guardCost = shownCost != null ? canRight(y(shownCost)) : false;
    const guardBase = shownBase != null ? canRight(y(shownBase) - 4) : false;

    return { n, pad, innerW, innerH, volH, priceH, volTop, step, x, y, yVol, candleW, minP, maxP,
      maPaths, navPath, gridTicks, timeIdx, labels, timeX, shownSupports, shownResistances, shownVwap,
      resLabels, supLabels, shownTpLow, shownTpHigh, shownCost, guardLow, guardHigh, guardCost,
      shownBase, guardBase, showVol, tpTouch };
  }, [vb, vma, vmarkers, supports, resistances, vwap, width, height, lineMode, showVol, basePrice, series,
    tpLow, tpHigh, cost, start, ticks, slotMode]);

  // 缩放：锚定光标所在的 K 线（不传 clientX 就锚在右端）
  const zoomBy = (factor: number, clientX?: number) => {
    if (slotMode || !total || !geo) return;
    const next = clamp(Math.round(viewN * factor), MIN_VISIBLE, total);
    if (next === viewN) return;
    let anchorI = end - 1;
    let frac = 1;
    if (clientX != null) {
      const rect = wrapRef.current?.getBoundingClientRect();
      if (rect) {
        frac = clamp((clientX - rect.left - geo.pad.l) / geo.innerW, 0, 1);
        anchorI = start + frac * viewN;
      }
    }
    const newStart = clamp(anchorI - frac * next, 0, Math.max(0, total - next));
    setZoomN(next);
    setPanEnd(Math.max(0, total - (newStart + next)));
  };

  const resetZoom = () => { setZoomN(null); setPanEnd(0); };

  // 滚轮缩放：按住滚轮（中键按下）时的滚动、或 Ctrl/⌘ + 滚轮；普通滚轮照旧滚页面
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (slotMode) return; // 分时固定一天，不给缩放
      const zoomIntent = e.ctrlKey || e.metaKey || (e.buttons & 4) === 4;
      if (!zoomIntent) return;
      e.preventDefault();
      zoomBy(e.deltaY > 0 ? ZOOM_STEP : 1 / ZOOM_STEP, e.clientX);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  });

  // 中键按下别触发浏览器的自动滚动
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const stop = (e: MouseEvent) => { if (e.button === 1) e.preventDefault(); };
    el.addEventListener("mousedown", stop);
    el.addEventListener("auxclick", stop);
    return () => {
      el.removeEventListener("mousedown", stop);
      el.removeEventListener("auxclick", stop);
    };
  });

  const onDown = (e: React.MouseEvent) => {
    if (slotMode) return;
    if (e.button === 1) {
      e.preventDefault();
      drag.current = { mode: "mid", x: e.clientX, y: e.clientY, zoom0: viewN, pan0: panEnd };
      return;
    }
    if (e.button === 0 && viewN < total) {
      drag.current = { mode: "pan", x: e.clientX, y: e.clientY, zoom0: viewN, pan0: panEnd };
    }
  };

  const onMove = (e: React.MouseEvent) => {
    if (slotMode) return;
    const d = drag.current;
    if (!d) return;
    if (d.mode === "mid") {
      // 按住滚轮上拖放大、下拖缩小
      const next = clamp(Math.round(d.zoom0 * Math.exp((d.y - e.clientY) / 160)), MIN_VISIBLE, total);
      setZoomN(next);
      setPanEnd(clamp(d.pan0, 0, Math.max(0, total - next)));
      return;
    }
    if ((e.buttons & 1) !== 1) { drag.current = null; return; }
    const perBar = geo?.step ?? 6;
    setPanEnd(clamp(d.pan0 + Math.round((e.clientX - d.x) / perBar), 0, Math.max(0, total - viewN)));
  };

  const onUp = () => { drag.current = null; };

  const active = geo && hover != null ? (vb[Math.min(vb.length - 1, Math.max(0, hover))] ?? null) : null;
  // 折线末端那个小圆点：固定槽模式下尾部是「还没到的时间」，要落在最后一根真有数据的 bar 上
  const lastIdx = (() => {
    for (let i = vb.length - 1; i >= 0; i--) if (vb[i]) return i;
    return -1;
  })();
  const lastBar = lastIdx >= 0 ? vb[lastIdx] : null;
  const shownSupports = geo?.shownSupports ?? [];
  const shownResistances = geo?.shownResistances ?? [];
  const shownVwap = geo?.shownVwap ?? null;

  if (!bars.length) {
    return (
      <div ref={wrapRef} className="flex items-center justify-center rounded-lg border border-border bg-card text-xs text-muted-foreground"
        style={{ height }}>
        暂无 K 线数据
      </div>
    );
  }

  const rightLabel = (py: number, text: string, color: string, above = true) => {
    const w = labelW(text);
    const lx = width - (geo?.pad.r ?? 54) - w - 2;
    const ly = above ? py - 13 : py + 1;
    return (
      <g>
        <rect x={lx} y={ly} width={w} height={12} rx={2} fill="var(--card)" opacity={0.92} />
        <rect x={lx} y={ly} width={2} height={12} rx={1} fill={color} opacity={0.9} />
        <text x={lx + 4} y={ly + 9} fontSize={9} fill={color} className="num">{text}</text>
      </g>
    );
  };

  return (
    <div ref={wrapRef} className="relative w-full select-none" style={{ height }}
      onMouseDown={onDown} onMouseMove={onMove} onMouseUp={onUp}
      onMouseLeave={() => { onUp(); setHover(null); }}>
      {geo && (
        <svg width={width} height={height} role="img"
          aria-label={lineMode ? (showVol ? "分时走势图" : "净值走势图") : "K 线图"}
          className={!slotMode && viewN < total ? "cursor-grab active:cursor-grabbing" : undefined}>
          {/* 价格网格 */}
          {geo.gridTicks.map((t, i) => (
            <g key={`g${i}`}>
              <line x1={geo.pad.l} x2={width - geo.pad.r} y1={t.y} y2={t.y}
                stroke="var(--border)" strokeWidth={0.6} strokeDasharray="2 3" opacity={0.75} />
              <text x={width - geo.pad.r + 4} y={t.y + 3} fontSize={9} fill="var(--muted-foreground)"
                className="num">{fmt(t.p, decimals)}</text>
            </g>
          ))}
          {geo.showVol && (
            <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.volTop - 4} y2={geo.volTop - 4}
              stroke="var(--border)" strokeWidth={0.6} opacity={0.6} />
          )}
          {/* 蜡烛 / 净值折线 */}
          {lineMode ? (
            <>
              <path d={geo.navPath} fill="none" stroke="var(--primary)" strokeWidth={1.7}
                strokeLinejoin="round" strokeLinecap="round" />
              {lastBar && (
                <circle cx={geo.x(lastIdx)} cy={geo.y(lastBar.close)} r={2.6}
                  fill="var(--primary)" stroke="var(--card)" strokeWidth={1.2} />
              )}
            </>
          ) : (
            vb.map((b, i) => {
              if (!b) return null;
              const up = b.close >= b.open;
              const color = up ? "var(--up)" : "var(--down)";
              const cx = geo.x(i);
              const yO = geo.y(b.open);
              const yC = geo.y(b.close);
              const top = Math.min(yO, yC);
              const h = Math.max(0.9, Math.abs(yC - yO));
              return (
                <g key={i}>
                  <line x1={cx} x2={cx} y1={geo.y(b.high)} y2={geo.y(b.low)} stroke={color} strokeWidth={0.9} opacity={0.9} />
                  <rect x={cx - geo.candleW / 2} y={top} width={geo.candleW} height={h} fill={color}
                    opacity={up ? 0.92 : 0.92} rx={geo.candleW > 3 ? 0.6 : 0} />
                </g>
              );
            })
          )}
          {/* 成交量柱（基金净值没有成交量，不画） */}
          {geo.showVol && vb.map((b, i) => {
            if (!b) return null;
            const v = b.volume ?? 0;
            if (!v) return null;
            const up = b.close >= b.open;
            const h = Math.max(0.5, geo.volTop + geo.volH - geo.yVol(v));
            return (
              <rect key={`v${i}`} x={geo.x(i) - geo.candleW / 2} y={geo.volTop + geo.volH - h}
                width={geo.candleW} height={h} fill={up ? "var(--up)" : "var(--down)"} opacity={0.45} />
            );
          })}
          {/* 均线 */}
          {geo.maPaths.map(({ n, d }) => (
            <path key={n} d={d} fill="none" stroke={MA_COLORS[n] ?? "var(--chart-3)"} strokeWidth={1.3}
              strokeLinejoin="round" strokeLinecap="round" opacity={0.95} />
          ))}
          {/* 支撑/压力 */}
          {shownResistances.map((l, i) => {
            // 有名字就写名字（分时上是「前收 / 当日高 / 均价 / 5分结构高」），没有才退回「压力」
            const nm = l.tags?.[0] ?? "压力";
            const text = `${nm} ${fmt(l.price, decimals)}`;
            return (
              <g key={`r${i}`}>
                <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.y(l.price)} y2={geo.y(l.price)}
                  stroke="var(--up)" strokeWidth={0.7} strokeDasharray={i === 0 ? "5 3" : "2 4"} opacity={i === 0 ? 0.75 : 0.4} />
                {geo.resLabels[i] && (
                  <g opacity={i === 0 ? 1 : 0.72}>
                    <rect x={geo.pad.l + 1} y={geo.y(l.price) - 13} width={labelW(text)}
                      height={12} rx={2} fill="var(--card)" opacity={0.86} />
                    <text x={geo.pad.l + 3} y={geo.y(l.price) - 3.5} fontSize={9} fill="var(--up)"
                      className="num">{text}</text>
                  </g>
                )}
              </g>
            );
          })}
          {shownSupports.map((l, i) => {
            const nm = l.tags?.[0] ?? "支撑";
            const text = `${nm} ${fmt(l.price, decimals)}`;
            return (
              <g key={`s${i}`}>
                <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.y(l.price)} y2={geo.y(l.price)}
                  stroke="var(--down)" strokeWidth={0.7} strokeDasharray={i === 0 ? "5 3" : "2 4"} opacity={i === 0 ? 0.75 : 0.4} />
                {geo.supLabels[i] && (
                  <g opacity={i === 0 ? 1 : 0.72}>
                    <rect x={geo.pad.l + 1} y={geo.y(l.price) + 1} width={labelW(text)}
                      height={12} rx={2} fill="var(--card)" opacity={0.86} />
                    <text x={geo.pad.l + 3} y={geo.y(l.price) + 10.5} fontSize={9} fill="var(--down)"
                      className="num">{text}</text>
                  </g>
                )}
              </g>
            );
          })}
          {/* 日内均价 */}
          {shownVwap != null && (
            <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.y(shownVwap)} y2={geo.y(shownVwap)}
              stroke="var(--primary)" strokeWidth={0.8} strokeDasharray="6 4" opacity={0.8} />
          )}
          {/* 买入均价：整条虚线 + 右列标注 */}
          {geo.shownCost != null && (
            <g>
              <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.y(geo.shownCost)} y2={geo.y(geo.shownCost)}
                stroke="var(--muted-foreground)" strokeWidth={0.9} strokeDasharray="3 3" opacity={0.75} />
              {geo.guardCost && rightLabel(geo.y(geo.shownCost), `成本 ${fmt(geo.shownCost, decimals)}`, "var(--muted-foreground)", false)}
            </g>
          )}
          {/* 基准线（分时用昨收）：中性灰细虚线 + 右列小价签；颜色刻意避开支撑绿 / 压力红 */}
          {geo.shownBase != null && (
            <g>
              <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.y(geo.shownBase)} y2={geo.y(geo.shownBase)}
                stroke="var(--muted-foreground)" strokeWidth={0.8} strokeDasharray="4 3" opacity={0.7} />
              {geo.guardBase && rightLabel(geo.y(geo.shownBase),
                `${baseline?.label ?? "基准"} ${fmt(geo.shownBase, decimals)}`, "var(--muted-foreground)", false)}
            </g>
          )}
          {/* T 工作区间：低吸与高抛之间铺一层很淡的底色，一眼看出来「今天该在哪上下」 */}
          {geo.shownTpLow != null && geo.shownTpHigh != null && geo.shownTpLow > geo.shownTpHigh && (
            <rect x={geo.pad.l} y={geo.y(geo.shownTpHigh)}
              width={Math.max(0, width - geo.pad.l - geo.pad.r)}
              height={Math.max(1, geo.y(geo.shownTpLow) - geo.y(geo.shownTpHigh))}
              fill="var(--primary)" opacity={0.07} />
          )}
          {/* 日内 T 点：低吸 / 高抛（比支撑压力更粗、更长的虚线，一眼能分出来） */}
          {geo.shownTpLow != null && (
            <g>
              <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.y(geo.shownTpLow)} y2={geo.y(geo.shownTpLow)}
                stroke="var(--down)" strokeWidth={1.3} strokeDasharray="8 4" opacity={0.95} />
              {geo.guardLow && rightLabel(geo.y(geo.shownTpLow), `低吸 ${fmt(geo.shownTpLow, decimals)}`, "var(--down)", true)}
            </g>
          )}
          {geo.shownTpHigh != null && (
            <g>
              <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.y(geo.shownTpHigh)} y2={geo.y(geo.shownTpHigh)}
                stroke="var(--up)" strokeWidth={1.3} strokeDasharray="8 4" opacity={0.95} />
              {geo.guardHigh && rightLabel(geo.y(geo.shownTpHigh), `高抛 ${fmt(geo.shownTpHigh, decimals)}`, "var(--up)", true)}
            </g>
          )}
          {/* T 点触点：上下真到了价位的那根 K 线打一个点 + 「低吸触及 / 高抛触及」价签 */}
          {([
            { key: "low", idx: geo.tpTouch.low, price: geo.shownTpLow, n: geo.tpTouch.lowN, color: "var(--down)", text: "低吸触及", below: true },
            { key: "high", idx: geo.tpTouch.high, price: geo.shownTpHigh, n: geo.tpTouch.highN, color: "var(--up)", text: "高抛触及", below: false },
          ] as const).map((t) => {
            if (t.idx == null || t.price == null) return null;
            const cx = geo.x(t.idx);
            const cy = geo.y(t.price);
            const label = t.n > 1 ? `${t.text} ×${t.n}` : t.text;
            const w = labelW(label);
            const tx = Math.min(width - geo.pad.r - w - 2, Math.max(geo.pad.l + 2, cx - w / 2));
            const ty = t.below ? cy + 5 : cy - 17;
            return (
              <g key={`tpt-${t.key}`}>
                <line x1={cx} y1={cy} x2={cx} y2={t.below ? ty - 1 : ty + 13}
                  stroke={t.color} strokeWidth={0.7} strokeDasharray="2 2" opacity={0.75} />
                <circle cx={cx} cy={cy} r={3.2} fill={t.color} stroke="var(--card)" strokeWidth={1.2} />
                <rect x={tx} y={ty} width={w} height={12} rx={2} fill="var(--card)" opacity={0.9} />
                <text x={tx + 3} y={ty + 9} fontSize={9} fill={t.color} className="num">{label}</text>
              </g>
            );
          })}
          {/* 我的买卖点：买 ▲ 绿、卖 ▼ 红，画在 K 线上/下沿之外，不压实体 */}
          {(() => {
            const drawnMarkY: number[] = [];
            return vmarkers.map((m, k) => {
              const i = Math.max(0, Math.min(vb.length - 1, m.i));
              const b = vb[i];
              if (!b) return null;
              const isBuy = m.side === "buy";
              const color = isBuy ? "var(--down)" : "var(--up)";
              const py = isBuy ? geo.y(b.low) + 10 : geo.y(b.high) - 10;
              const cx = geo.x(i);
              const text = `${isBuy ? "买" : "卖"} ${fmt(m.price, decimals)}`;
              const showText = !drawnMarkY.some((d) => Math.abs(d - py) < 11);
              if (showText) drawnMarkY.push(py);
              const tx = Math.min(width - geo.pad.r - labelW(text), cx + 6);
              return (
                <g key={`m${k}`}>
                  <title>{m.text}</title>
                  {showText && (
                    <>
                      <rect x={tx - 1} y={py - 12} width={labelW(text)} height={11} rx={2} fill="var(--card)" opacity={0.9} />
                      <text x={tx} y={py - 3.5} fontSize={8.5} fill={color} className="num">{text}</text>
                    </>
                  )}
                  {isBuy ? (
                    <path d={`M${cx},${py - 5.4} L${cx + 4.8},${py + 3.8} L${cx - 4.8},${py + 3.8} Z`}
                      fill={color} opacity={0.95} stroke="var(--card)" strokeWidth={1} />
                  ) : (
                    <path d={`M${cx},${py + 5.4} L${cx + 4.8},${py - 3.8} L${cx - 4.8},${py - 3.8} Z`}
                      fill={color} opacity={0.95} stroke="var(--card)" strokeWidth={1} />
                  )}
                </g>
              );
            });
          })()}
          {/* 时间轴 */}
          {geo.timeIdx.map((i, k) => {
            const anchor = k === 0 ? "start" : k === geo.timeIdx.length - 1 ? "end" : "middle";
            const x = geo.timeX
              ? geo.timeX[k]
              : k === 0 ? geo.pad.l + 1 : k === geo.timeIdx.length - 1 ? width - geo.pad.r : geo.x(i);
            return (
              <text key={`t${i}`} x={x} y={height - 5} fontSize={9} fill="var(--muted-foreground)"
                textAnchor={anchor}>{geo.labels[k]}</text>
            );
          })}
          {/* 十字光标 */}
          {hover != null && active && (
            <g pointerEvents="none">
              <line x1={geo.x(hover)} x2={geo.x(hover)} y1={geo.pad.t} y2={geo.volTop + geo.volH}
                stroke="var(--foreground)" strokeWidth={0.7} strokeDasharray="3 3" opacity={0.45} />
              <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.y(active.close)} y2={geo.y(active.close)}
                stroke="var(--foreground)" strokeWidth={0.7} strokeDasharray="3 3" opacity={0.45} />
            </g>
          )}
          {/* 鼠标热区 */}
          <rect x={geo.pad.l} y={geo.pad.t} width={geo.innerW} height={geo.innerH} fill="transparent"
            onMouseMove={(e) => {
              const rect = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
              const px = e.clientX - rect.left - geo.pad.l;
              setHover(clamp(Math.round(px / geo.step - 0.5), 0, vb.length - 1));
            }}
            onClick={(e) => {
              const rect = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
              const px = e.clientX - rect.left - geo.pad.l;
              setHover(clamp(Math.round(px / geo.step - 0.5), 0, vb.length - 1));
            }}
            onMouseLeave={() => setHover(null)} />
        </svg>
      )}
      {/* 缩放控制：＋/－/全览，手机或不想用滚轮时也能缩放 */}
      {!slotMode && total > MIN_VISIBLE && (
        <div className="absolute right-[58px] top-1 z-10 flex items-center gap-0.5 rounded-md border border-border bg-card/90 px-1 py-0.5 text-[10px] text-muted-foreground shadow-sm backdrop-blur">
          <button type="button" onClick={() => zoomBy(1 / 1.4)} className="px-1 leading-5 hover:text-foreground"
            title="放大（也可按住滚轮上拖 / Ctrl+滚轮）" aria-label="放大">＋</button>
          <span className="num min-w-10 text-center">{vb.length} 根</span>
          <button type="button" onClick={() => zoomBy(1.4)} className="px-1 leading-5 hover:text-foreground"
            title="缩小（也可按住滚轮下拖 / Ctrl+滚轮）" aria-label="缩小">－</button>
          {viewN < total && (
            <>
              <span className="ml-0.5 select-none text-[9px] text-muted-foreground/70" title="放大后按住左键左右拖可以翻历史">⇠⇢</span>
              <button type="button" onClick={resetZoom} className="rounded px-1 leading-5 text-primary hover:underline"
                title="回到全览（也可按住滚轮向下拖）">
                全览
              </button>
            </>
          )}
        </div>
      )}
      {/* 悬停读数 */}
      {active && (
        <div className="pointer-events-none absolute left-1 top-1 rounded-md border border-border bg-popover/95 px-2 py-1 text-[10px] leading-4 shadow-sm backdrop-blur">
          <div className="num text-muted-foreground">{active.t}</div>
          <div className="num">
            开 <span className="text-foreground">{fmt(active.open, decimals)}</span>{" "}
            高 <span className="text-up">{fmt(active.high, decimals)}</span>{" "}
            低 <span className="text-down">{fmt(active.low, decimals)}</span>{" "}
            收 <span className={active.close >= active.open ? "text-up" : "text-down"}>{fmt(active.close, decimals)}</span>
          </div>
          <div className="num text-muted-foreground">量 {fmtVol(active.volume)}</div>
        </div>
      )}
    </div>
  );
}
