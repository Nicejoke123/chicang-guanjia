// 蜡烛图（M15 看盘）：纯 SVG 手绘，不引第三方图表库。
// 结构：价格区（蜡烛 + MA + 支撑压力虚线 + 日内均价）+ 成交量区 + 右侧价格轴 + 底部时间轴 + 悬停十字光标。
import { useEffect, useMemo, useRef, useState } from "react";
import type { WatchBar, WatchLevel } from "../src/types";

type Props = {
  bars: WatchBar[];
  ma: Record<string, (number | null)[]>;
  supports?: WatchLevel[];
  resistances?: WatchLevel[];
  vwap?: number | null;
  height?: number;
  decimals?: number;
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

const fmtVol = (v: number | null | undefined) => {
  if (v == null || !Number.isFinite(v)) return "--";
  if (v >= 1e8) return `${(v / 1e8).toFixed(2)} 亿`;
  if (v >= 1e4) return `${(v / 1e4).toFixed(2)} 万`;
  return String(Math.round(v));
};

export function CandleChart({ bars, ma, supports = [], resistances = [], vwap, height = 320, decimals = 2 }: Props) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<number | null>(null);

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

  const geo = useMemo(() => {
    const n = bars.length;
    if (!n || width < 80) return null;
    const pad = { l: 4, r: 54, t: 8, b: 18 };
    const innerW = Math.max(10, width - pad.l - pad.r);
    const innerH = Math.max(60, height - pad.t - pad.b);
    const volH = Math.round(innerH * 0.2);
    const priceH = innerH - volH - 10;
    const volTop = pad.t + priceH + 10;
    const step = innerW / n;

    // 纵轴按 K 线本身定；离得超过 6% 的支撑压力既不画也不参与定标（否则 K 线会被压成一条线）
    const candlePool = bars.flatMap((b) => [b.high, b.low]).filter((p) => Number.isFinite(p));
    const rawMin = Math.min(...candlePool);
    const rawMax = Math.max(...candlePool);
    const limitLo = rawMin * 0.97;
    const limitHi = rawMax * 1.03;
    const near = (p: number | null | undefined): p is number =>
      typeof p === "number" && Number.isFinite(p) && p >= limitLo && p <= limitHi;
    const shownSupports = supports.filter((l) => near(l.price));
    const shownResistances = resistances.filter((l) => near(l.price));
    const shownVwap = near(vwap) ? vwap : null;
    const pool = [...candlePool, ...shownSupports.map((l) => l.price), ...shownResistances.map((l) => l.price),
      ...(shownVwap ? [shownVwap] : [])];
    let minP = Math.min(...pool);
    let maxP = Math.max(...pool);
    if (!(maxP > minP)) { maxP = minP + 1; }
    const padP = (maxP - minP) * 0.06;
    minP -= padP;
    maxP += padP;

    const vols = bars.map((b) => b.volume ?? 0);
    const maxVol = Math.max(1, ...vols);

    const x = (i: number) => pad.l + (i + 0.5) * step;
    const y = (p: number) => pad.t + ((maxP - p) / (maxP - minP)) * priceH;
    const yVol = (v: number) => volTop + volH - (v / maxVol) * volH;
    const candleW = Math.max(1, Math.min(10, step * 0.62));

    const maPaths = Object.entries(ma ?? {}).map(([n, arr]) => {
      let d = "";
      let open = false;
      for (let i = 0; i < Math.min(arr.length, bars.length); i++) {
        const v = arr[i];
        if (v == null || !Number.isFinite(v)) { open = false; continue; }
        d += `${open ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
        open = true;
      }
      return { n, d };
    });

    const gridLines = 4;
    const ticks = Array.from({ length: gridLines + 1 }, (_, k) => {
      const p = minP + ((maxP - minP) * k) / gridLines;
      return { p, y: y(p) };
    });

    const dayOf = (t: string) => String(t ?? "").slice(0, 10);
    const days: number[] = []; // 每个交易日的首根下标
    for (let i = 0; i < n; i++) {
      if (i === 0 || dayOf(bars[i].t) !== dayOf(bars[i - 1].t)) days.push(i);
    }
    const multiDay = days.length > 1;
    let timeIdx: number[];
    let labels: string[];
    if (multiDay && days.length <= 6) {
      // 每个交易日一根标签（首日 + 各日开盘处），日期写在轴上最不容易误读
      timeIdx = days;
      labels = days.map((i) => bars[i].t.slice(5, 10));
    } else {
      const labelCount = Math.min(6, n);
      timeIdx = Array.from({ length: labelCount }, (_, k) => Math.round((k * (n - 1)) / Math.max(1, labelCount - 1)));
      labels = timeIdx.map((i) => (multiDay ? bars[i].t.slice(5, 10) : bars[i].t.slice(11, 16) || bars[i].t.slice(5)));
    }

    // 标签防重叠：从上往下扫，与前一个已画标签不足 11px 的档位只留虚线不画字
    const drawnY: number[] = [];
    const canLabel = (py: number) => {
      if (drawnY.some((d) => Math.abs(d - py) < 11)) return false;
      drawnY.push(py);
      return true;
    };
    const resLabels = shownResistances.map((l) => canLabel(y(l.price) - 4));
    const supLabels = shownSupports.map((l) => canLabel(y(l.price) + 10));

    return { n, pad, innerW, innerH, volH, priceH, volTop, step, x, y, yVol, candleW, minP, maxP,
      maPaths, ticks, timeIdx, labels, shownSupports, shownResistances, shownVwap, resLabels, supLabels };
  }, [bars, ma, supports, resistances, vwap, width, height]);

  const active = geo && hover != null ? bars[Math.min(bars.length - 1, Math.max(0, hover))] : null;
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

  return (
    <div ref={wrapRef} className="relative w-full select-none" style={{ height }}>
      {geo && (
        <svg width={width} height={height} role="img" aria-label="K 线图">
          {/* 价格网格 */}
          {geo.ticks.map((t, i) => (
            <g key={`g${i}`}>
              <line x1={geo.pad.l} x2={width - geo.pad.r} y1={t.y} y2={t.y}
                stroke="var(--border)" strokeWidth={0.6} strokeDasharray="2 3" opacity={0.75} />
              <text x={width - geo.pad.r + 4} y={t.y + 3} fontSize={9} fill="var(--muted-foreground)"
                className="num">{fmt(t.p, decimals)}</text>
            </g>
          ))}
          {/* 成交量区分隔 */}
          <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.volTop - 4} y2={geo.volTop - 4}
            stroke="var(--border)" strokeWidth={0.6} opacity={0.6} />
          {/* 蜡烛 */}
          {bars.map((b, i) => {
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
          })}
          {/* 成交量柱 */}
          {bars.map((b, i) => {
            const v = b.volume ?? 0;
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
          {shownResistances.map((l, i) => (
            <g key={`r${i}`}>
              <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.y(l.price)} y2={geo.y(l.price)}
                stroke="var(--up)" strokeWidth={0.7} strokeDasharray={i === 0 ? "5 3" : "2 4"} opacity={i === 0 ? 0.75 : 0.4} />
              {geo.resLabels[i] && (
                <g opacity={i === 0 ? 1 : 0.72}>
                  <rect x={geo.pad.l + 1} y={geo.y(l.price) - 13} width={labelW(`压力 ${fmt(l.price, decimals)}`)}
                    height={12} rx={2} fill="var(--card)" opacity={0.86} />
                  <text x={geo.pad.l + 3} y={geo.y(l.price) - 3.5} fontSize={9} fill="var(--up)"
                    className="num">压力 {fmt(l.price, decimals)}</text>
                </g>
              )}
            </g>
          ))}
          {shownSupports.map((l, i) => (
            <g key={`s${i}`}>
              <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.y(l.price)} y2={geo.y(l.price)}
                stroke="var(--down)" strokeWidth={0.7} strokeDasharray={i === 0 ? "5 3" : "2 4"} opacity={i === 0 ? 0.75 : 0.4} />
              {geo.supLabels[i] && (
                <g opacity={i === 0 ? 1 : 0.72}>
                  <rect x={geo.pad.l + 1} y={geo.y(l.price) + 1} width={labelW(`支撑 ${fmt(l.price, decimals)}`)}
                    height={12} rx={2} fill="var(--card)" opacity={0.86} />
                  <text x={geo.pad.l + 3} y={geo.y(l.price) + 10.5} fontSize={9} fill="var(--down)"
                    className="num">支撑 {fmt(l.price, decimals)}</text>
                </g>
              )}
            </g>
          ))}
          {/* 日内均价 */}
          {shownVwap != null && (
            <g>
              <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.y(shownVwap)} y2={geo.y(shownVwap)}
                stroke="var(--primary)" strokeWidth={0.8} strokeDasharray="6 4" opacity={0.8} />
            </g>
          )}
          {/* 时间轴 */}
          {geo.timeIdx.map((i, k) => {
            const anchor = k === 0 ? "start" : k === geo.timeIdx.length - 1 ? "end" : "middle";
            const x = k === 0 ? geo.pad.l + 1 : k === geo.timeIdx.length - 1 ? width - geo.pad.r : geo.x(i);
            return (
              <text key={`t${i}`} x={x} y={height - 5} fontSize={9} fill="var(--muted-foreground)"
                textAnchor={anchor}>{geo.labels[k]}</text>
            );
          })}
          {/* 十字光标 */}
          {hover != null && bars[hover] && (
            <g pointerEvents="none">
              <line x1={geo.x(hover)} x2={geo.x(hover)} y1={geo.pad.t} y2={geo.volTop + geo.volH}
                stroke="var(--foreground)" strokeWidth={0.7} strokeDasharray="3 3" opacity={0.45} />
              <line x1={geo.pad.l} x2={width - geo.pad.r} y1={geo.y(bars[hover].close)} y2={geo.y(bars[hover].close)}
                stroke="var(--foreground)" strokeWidth={0.7} strokeDasharray="3 3" opacity={0.45} />
            </g>
          )}
          {/* 鼠标热区 */}
          <rect x={geo.pad.l} y={geo.pad.t} width={geo.innerW} height={geo.innerH} fill="transparent"
            onMouseMove={(e) => {
              const rect = (e.currentTarget.ownerSVGElement as SVGSVGElement).getBoundingClientRect();
              const px = e.clientX - rect.left - geo.pad.l;
              setHover(Math.max(0, Math.min(bars.length - 1, Math.round(px / geo.step - 0.5))));
            }}
            onMouseLeave={() => setHover(null)} />
        </svg>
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
