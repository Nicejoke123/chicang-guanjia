// M37 看盘「历史形态」：最近 N 个交易日的收盘走势，在更长历史里找最像的几段，看看它们之后怎么走。
// 纯函数（无网络、无数据库）；输入是看盘拿到的日线 bars。
//
// 口径（与看盘其它模块一样，只说事实、不预测）：
//   - 「形态」= 最近 20 个交易日的**收盘价曲线**（归一化后只比形状，不看幅度、不看量能、不看大盘）；
//   - 「相似度」= 两段 20 日收盘价的皮尔逊相关系数（1 = 完全同形，0 = 无关；四舍五入到 0.01）；
//   - 匹配段必须在当前这段**开始之前**就结束，而且它「之后 20 日」的走势也要完整落在历史里
//     —— 不拿「现在这段」当答案，也不让两段候选共用同一段后续行情（每段选中的形态连同它的后续
//     都会从候选里拿掉，避免同一波行情被数好几次）；
//   - 「之后 N 日」= 匹配段最后一天收盘 → N 个交易日后收盘 的涨跌（%）；不够 N 根就是 null；
//   - 「后 10 日最高 / 最低」= 匹配段最后一天收盘之后 10 个交易日里，收盘价的最大 / 最小涨跌（%）。
//
// 历史相似 ≠ 会重演：样本只有几段，而且只比收盘价形状。不构成投资建议。

export const SHAPE_CONFIG = {
  shapeLen: 20, // 用最近 20 个交易日的收盘走势当「当前形态」
  maxMatches: 6, // 最多列 6 段最像的
  horizons: [5, 10, 20], // 之后 N 个交易日
  afterBars: 10, // 走势小图里画「之后」几根（也用于最高 / 最低）
  minCorr: 0.5, // 最像的都不到 0.5 → 算「没找到像的」，不硬凑
  minHistory: 60, // 日线少于 60 根就不做（连 1 个候选窗口都凑不齐）
};

export const SHAPE_NOTE =
  "「相似度」= 两段 20 日收盘走势的相关系数（1 = 同形，0 = 无关），只比形状、不看幅度也不看量能。"
  + "「之后 N 日」= 匹配段最后一天收盘到 N 个交易日后收盘的涨跌；匹配段的「之后 20 日」必须在历史里已经走完（不拿现在这段当答案）。"
  + "历史相似不等于会重演，样本只有几段，不构成投资建议。";

const num = (v) => {
  if (v == null || v === "") return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};
const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
const r3 = (v) => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);

/** 皮尔逊相关系数：两段等长序列的「形状」相似度。常数序列（方差 0）→ null（不算相似） */
export function pearson(a = [], b = []) {
  const m = Math.min(a.length, b.length);
  if (m < 2) return null;
  let sa = 0, sb = 0;
  for (let i = 0; i < m; i++) { sa += a[i]; sb += b[i]; }
  const ma = sa / m, mb = sb / m;
  let cov = 0, va = 0, vb = 0;
  for (let i = 0; i < m; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    cov += x * y; va += x * x; vb += y * y;
  }
  if (!(va > 0) || !(vb > 0)) return null;
  return cov / Math.sqrt(va * vb);
}

/** 相似度的人话分档（页面徽标用） */
export function similarityLabel(corr) {
  if (corr == null || corr === "") return "";
  const c = Number(corr);
  if (!Number.isFinite(c)) return "";
  if (c >= 0.85) return "很像";
  if (c >= 0.75) return "较像";
  if (c >= 0.65) return "有点像";
  return "勉强";
}

/** 一段数组合计：涨 / 跌 / 平 家数 + 中位数 + 最好 / 最差（null 的跳过） */
export function summarizeFwd(values = []) {
  const xs = (Array.isArray(values) ? values : []).filter((v) => v != null && Number.isFinite(v));
  const n = xs.length;
  if (!n) return { n: 0, up: 0, down: 0, flat: 0, median: null, best: null, worst: null };
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  const median = n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    n,
    up: xs.filter((v) => v > 0).length,
    down: xs.filter((v) => v < 0).length,
    flat: xs.filter((v) => v === 0).length,
    median: r2(median),
    best: r2(sorted[n - 1]),
    worst: r2(sorted[0]),
  };
}

/**
 * 主入口。bars 沿用手接口径 [{ t: "YYYY-MM-DD", open, high, low, close }]（升序、可含今天那根）。
 * price：最新价（盘中日线最后一根可能还没收完，用它覆盖最后一根 close，让「当前形态」跟着现价动）。
 * 返回 { ok, len, from, to, returnPct, path, matches[], summary, bestCorr, reason?, note }。
 */
export function buildShapeMatch({ bars = [], price = null, cfg = SHAPE_CONFIG } = {}) {
  const L = cfg.shapeLen;
  const list = (Array.isArray(bars) ? bars : [])
    .map((b) => ({
      t: String(b?.t ?? b?.date ?? "").slice(0, 10),
      close: num(b?.close),
    }))
    .filter((b) => b.close != null && b.close > 0 && /^\d{4}-\d{2}-\d{2}$/.test(b.t))
    .sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  const n = list.length;
  const base = { ok: false, len: L, note: SHAPE_NOTE };
  if (n < cfg.minHistory) {
    return { ...base, reason: `日线只有 ${n} 根，至少要 ${cfg.minHistory} 根才找得动相似形态`, bars: n };
  }
  const closes = list.map((b) => b.close);
  const px = num(price);
  if (px != null && px > 0) closes[n - 1] = px; // 最新价覆盖最后一根（若日线还没收完）

  const curStart = n - L;
  const cur = closes.slice(curStart);
  const from = list[curStart].t;
  const to = list[n - 1].t;
  const returnPct = r2((cur[L - 1] / cur[0] - 1) * 100);
  // 归一化：终点 = 100（当前 = 100；匹配段的形态部分也 = 100，之后从 100 继续画）
  const path = cur.map((v) => r3((v / cur[L - 1]) * 100));

  // 匹配段必须在当前这段开始之前结束，且「之后 maxHorizon 日」完整落在历史里：
  //   e <= curStart - 1 - maxHorizon
  const maxH = Math.max(...cfg.horizons);
  const eMax = curStart - 1 - maxH;
  const cands = [];
  for (let e = L - 1; e <= eMax; e++) {
    const corr = pearson(closes.slice(e - L + 1, e + 1), cur);
    if (corr == null) continue;
    cands.push({ e, corr });
  }
  cands.sort((a, b) => b.corr - a.corr || a.e - b.e);
  const bestCorr = cands.length ? r3(cands[0].corr) : null;

  // 贪心挑最像的几段：选中的形态连同它之后 maxH 根一起「占位」，重叠的候选跳过（避免同一波行情数好几遍）
  const picked = [];
  const taken = []; // [start, end] 已占用的下标区间
  for (const c of cands) {
    if (c.corr < cfg.minCorr) break;
    const s = c.e - L + 1;
    const z = c.e + maxH;
    if (taken.some(([a, b]) => !(z < a || s > b))) continue;
    taken.push([s, z]);
    picked.push(c);
    if (picked.length >= cfg.maxMatches) break;
  }

  const matches = picked.map(({ e, corr }, i) => {
    const c0 = closes[e];
    const fwd = {};
    for (const h of cfg.horizons) {
      fwd[`d${h}`] = e + h < n ? r2((closes[e + h] / c0 - 1) * 100) : null;
    }
    const aft = [];
    for (let k = 1; k <= cfg.afterBars && e + k < n; k++) aft.push(closes[e + k]);
    const pathM = [
      ...closes.slice(e - L + 1, e + 1).map((v) => r3((v / c0) * 100)),
      ...aft.map((v) => r3((v / c0) * 100)),
    ];
    return {
      rank: i + 1,
      start: list[e - L + 1].t,
      end: list[e].t,
      corr: r3(corr),
      similarity: Math.round(corr * 100),
      label: similarityLabel(corr),
      rangePct: r2((c0 / closes[e - L + 1] - 1) * 100),
      fwd,
      maxUp10: aft.length ? r2((Math.max(...aft) / c0 - 1) * 100) : null,
      maxDown10: aft.length ? r2((Math.min(...aft) / c0 - 1) * 100) : null,
      afterBars: aft.length,
      path: pathM,
    };
  });

  const summary = { count: matches.length };
  for (const h of cfg.horizons) summary[`d${h}`] = summarizeFwd(matches.map((m) => m.fwd[`d${h}`]));

  const out = {
    ok: true,
    len: L,
    from,
    to,
    returnPct,
    path,
    bars: n,
    candidates: cands.length,
    bestCorr,
    matches,
    summary,
    note: SHAPE_NOTE,
  };
  if (!matches.length) {
    out.reason = bestCorr == null
      ? "历史太短，找不到可比较的 20 日走势"
      : (bestCorr < cfg.minCorr
        ? `过去 ${n} 个交易日里没找到相似度 ≥ ${Math.round(cfg.minCorr * 100)} 的 20 日形态（最像的一段只有 ${Math.round(bestCorr * 100)}）`
        : "没找到满足条件的相似形态");
  }
  return out;
}
