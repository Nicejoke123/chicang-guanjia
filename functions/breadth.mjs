// M14 市场宽度（行业宽度）——纯函数，无网络、无数据库
//
// 为什么需要：M13 的「板块趋势」用的是行业/主题 ETF 的价格趋势，只看得到「价格走到哪」，
// 看不到「行业内到底有多少股票在涨」。ETF 涨 1% 可能是一只权重股拉的，也可能是全行业普涨，
// 两者的含义完全不同。宽度指标回答的是后半个问题：**参与面**。
//
// 口径（申万一级 31 个行业，成分股按新浪财经申万节点，含北交所）：
// 1) 涨跌家数宽度 advRatio = 上涨家数 / 有效交易家数（停牌剔除）；
// 2) 中位涨幅 medChg = 成分股涨跌幅中位数（比均值抗极端值，避免一只妖股带偏整个行业）；
// 3) 强势/弱势占比 strongPct/weakPct = 涨幅 ≥+3% / 跌幅 ≤−3% 的家数占比（分化程度）；
// 4) 涨停/跌停家数（按板块涨跌幅限制近似：主板 10%、创业板/科创板 20%、北交所 30%，ST 主板 5%）；
// 5) 宽度分 score = 60% 涨跌家数 + 25% 中位涨幅 + 15% 强弱分化，统一映射到 0-100。
//
// 宽度分与趋势分是两套东西，不要混：
// - 趋势分（regime.trendOf）：价格在均线结构里的位置，中期方向；
// - 宽度分（这里）：今天有多少股票在涨，短期参与度。
// 「趋势向上 + 宽度极窄」= 少数权重股拉动的虚高；「趋势向下 + 宽度回升」= 可能正在筑底。

// 申万一级 31 个行业（顺序按申万代码升序，与新浪财经 sw1_ 节点一一对应）
export const INDUSTRY_UNIVERSE = [
  { code: "110000", name: "农林牧渔", node: "sw1_110000" },
  { code: "220000", name: "基础化工", node: "sw1_220000" },
  { code: "230000", name: "钢铁", node: "sw1_230000" },
  { code: "240000", name: "有色金属", node: "sw1_240000" },
  { code: "270000", name: "电子", node: "sw1_270000" },
  { code: "280000", name: "汽车", node: "sw1_280000" },
  { code: "330000", name: "家用电器", node: "sw1_330000" },
  { code: "340000", name: "食品饮料", node: "sw1_340000" },
  { code: "350000", name: "纺织服饰", node: "sw1_350000" },
  { code: "360000", name: "轻工制造", node: "sw1_360000" },
  { code: "370000", name: "医药生物", node: "sw1_370000" },
  { code: "410000", name: "公用事业", node: "sw1_410000" },
  { code: "420000", name: "交通运输", node: "sw1_420000" },
  { code: "430000", name: "房地产", node: "sw1_430000" },
  { code: "450000", name: "商贸零售", node: "sw1_450000" },
  { code: "460000", name: "社会服务", node: "sw1_460000" },
  { code: "480000", name: "银行", node: "sw1_480000" },
  { code: "490000", name: "非银金融", node: "sw1_490000" },
  { code: "510000", name: "综合", node: "sw1_510000" },
  { code: "610000", name: "建筑材料", node: "sw1_610000" },
  { code: "620000", name: "建筑装饰", node: "sw1_620000" },
  { code: "630000", name: "电力设备", node: "sw1_630000" },
  { code: "640000", name: "机械设备", node: "sw1_640000" },
  { code: "650000", name: "国防军工", node: "sw1_650000" },
  { code: "710000", name: "计算机", node: "sw1_710000" },
  { code: "720000", name: "传媒", node: "sw1_720000" },
  { code: "730000", name: "通信", node: "sw1_730000" },
  { code: "740000", name: "煤炭", node: "sw1_740000" },
  { code: "750000", name: "石油石化", node: "sw1_750000" },
  { code: "760000", name: "环保", node: "sw1_760000" },
  { code: "770000", name: "美容护理", node: "sw1_770000" },
];

// M13 的 18 个 ETF 板块 → 申万一级行业，用来给板块卡片挂「个股宽度」小标。
// null = 没有 A 股行业口径：中概互联是港股、红利是跨行业风格、黄金是商品/贵金属，
// 硬套一个行业出来只会误导，所以宁可留空并在口径说明里写清楚。
export const SECTOR_INDUSTRY_MAP = {
  semi: ["270000"], // 半导体 ⊂ 电子
  tech: ["270000", "710000", "730000"], // 科技 = 电子+计算机+通信（宽口径）
  internet: null, // 港股中概，无 A 股行业口径
  medicine: ["370000"], // 医药生物
  medical: ["370000"], // 医疗（医疗器械/服务）同属医药生物一级行业
  liquor: ["340000"], // 白酒 ⊂ 食品饮料
  consume: ["340000"], // 主要消费 ≈ 食品饮料
  farm: ["110000"],
  bank: ["480000"],
  broker: ["490000"], // 券商 ⊂ 非银金融
  estate: ["430000"],
  military: ["650000"],
  newcar: ["630000", "280000"], // 新能源车 = 电力设备(电池/电机) + 汽车
  solar: ["630000"], // 光伏 ⊂ 电力设备
  coal: ["740000"],
  metal: ["240000"],
  dividend: null, // 跨行业高股息风格
  gold: null, // 商品/贵金属，无对应申万一级
};

export const BREADTH_CONFIG = {
  // 宽度分权重：涨跌家数是主指标，中位涨幅看「涨多少」，强弱占比看「分化」
  weights: { advRatio: 0.6, median: 0.25, spread: 0.15 },
  medianSpan: 3, // 中位涨幅 ±3% 视为完整区间
  spreadSpan: 20, // (强势% − 弱势%) ±20 视为完整区间
  strongAbove: 3, // 强势股：涨幅 ≥ +3%
  weakBelow: -3, // 弱势股：跌幅 ≤ −3%
  zones: [
    { min: 70, zone: "wide", label: "宽" },
    { min: 55, zone: "lean_wide", label: "偏宽" },
    { min: 45, zone: "neutral", label: "中性" },
    { min: 30, zone: "lean_narrow", label: "偏窄" },
    { min: -1, zone: "narrow", label: "极窄" },
  ],
  historyKeep: 12, // 宽度历史保留 12 个交易日
  avgWindow: 5, // 5 日均宽（不含当日）作为对照基线
  cacheTtlMs: 15 * 60 * 1000, // 宽度快照 15 分钟（成分股抓取比 K 线重）
  maxPagesPerNode: 8, // 单个行业最多翻 8 页（800 只，机械设备 570 只已够）
};

const r1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const r2 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// 涨跌幅限制（近似）：主板 10%、创业板/科创板 20%、北交所 30%；名称带 ST 的主板股 5%
export function limitOf(symbol, name = "") {
  const s = String(symbol ?? "").toLowerCase();
  // 北交所代码：43/83/87/88/920 开头；不能用裸 9（沪市 B 股 sh900xxx 是 10%）
  if (s.startsWith("bj") || /^(4|8|92)/.test(s.replace(/^[a-z]+/, ""))) return 30;
  const six = s.replace(/^[a-z]+/, "");
  if (/^(30|68)/.test(six)) return 20;
  if (/ST/i.test(String(name))) return 5;
  return 10;
}

// 涨跌家数 / 中位涨幅 / 强弱占比（chgs 已剔除停牌与无效值）
export function statsOf(chgs) {
  const arr = (chgs ?? []).filter((v) => Number.isFinite(v));
  const n = arr.length;
  if (!n) {
    return { count: 0, adv: 0, dec: 0, flat: 0, advRatio: null, medChg: null, avgChg: null, strong: 0, weak: 0, strongPct: null, weakPct: null };
  }
  const sorted = [...arr].sort((a, b) => a - b);
  const adv = arr.filter((v) => v > 0).length;
  const dec = arr.filter((v) => v < 0).length;
  const med = n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
  const sum = arr.reduce((a, b) => a + b, 0);
  const strong = arr.filter((v) => v >= BREADTH_CONFIG.strongAbove).length;
  const weak = arr.filter((v) => v <= BREADTH_CONFIG.weakBelow).length;
  return {
    count: n,
    adv,
    dec,
    flat: n - adv - dec,
    advRatio: r1((adv / n) * 100),
    medChg: r2(med),
    avgChg: r2(sum / n),
    strong,
    weak,
    strongPct: r1((strong / n) * 100),
    weakPct: r1((weak / n) * 100),
  };
}

// 宽度分 0-100：60% 涨跌家数 + 25% 中位涨幅 + 15% 强弱分化
export function scoreOf(stats) {
  // 三项输入任一缺失就返回 null：拿 0 当缺省值会凭空凑出「中性 50 的分项」，比没有更误导
  // （例如 {count:1, advRatio:100} 会算出 80 分，看着很强，其实只是中位涨幅/强弱占比没数据）
  if (!stats || !stats.count || stats.advRatio == null || stats.medChg == null
      || stats.strongPct == null || stats.weakPct == null) return null;
  const { weights, medianSpan, spreadSpan } = BREADTH_CONFIG;
  const adv = clamp((stats.advRatio ?? 0) / 100, 0, 1);
  const med = clamp(((stats.medChg ?? 0) + medianSpan) / (medianSpan * 2), 0, 1);
  const spread = clamp((((stats.strongPct ?? 0) - (stats.weakPct ?? 0)) + spreadSpan) / (spreadSpan * 2), 0, 1);
  return r1(100 * (weights.advRatio * adv + weights.median * med + weights.spread * spread));
}

export function zoneOf(score) {
  if (score == null) return { zone: "unknown", label: "--" };
  const z = BREADTH_CONFIG.zones.find((x) => score >= x.min) ?? BREADTH_CONFIG.zones[BREADTH_CONFIG.zones.length - 1];
  return { zone: z.zone, label: z.label };
}

// 涨停/跌停家数（近似判定，ST 与非 ST 分别处理；一字板与临时停牌都会算进当日涨跌幅）
export function countLimits(rows) {
  let limitUp = 0;
  let limitDown = 0;
  for (const row of rows ?? []) {
    if (row?.noquote || row?.chg == null) continue; // 无行情/停牌行不参与涨跌停统计
    const chg = Number(row?.chg);
    if (!Number.isFinite(chg)) continue;
    const lim = limitOf(row.symbol ?? row.code, row.name);
    const eps = 0.15; // 允许 9.85/19.85 这类四舍五入误差
    if (chg >= lim - eps) limitUp++;
    else if (chg <= -(lim - eps)) limitDown++;
  }
  return { limitUp, limitDown };
}

// 单行业宽度：stats + 宽度分 + 档位 + 涨停家数 + 成交额
export function industryBreadth(meta, rows) {
  const list = Array.isArray(rows) ? rows : [];
  // 注意 Number(null)===0：必须显式排除 null，否则「无行情」会被当成平盘进分母
  const active = list.filter((x) => !x?.noquote && x?.chg != null && Number.isFinite(Number(x.chg)));
  const stats = statsOf(active.map((x) => Number(x.chg)));
  const score = scoreOf(stats);
  const { zone, label } = zoneOf(score);
  const amount = active.reduce((a, x) => a + (Number(x.amount) || 0), 0);
  return {
    code: meta.code,
    name: meta.name,
    node: meta.node,
    ok: stats.count > 0,
    ...stats,
    ...countLimits(active),
    amount: r2(amount / 1e8), // 成交额（亿元）
    noquote: list.length - active.length,
    score,
    zone,
    label,
  };
}

// 多行业合并（给 M13 的 ETF 板块挂宽度小标用）：家数直接相加，中位/强弱按家数加权
export function mergeIndustries(list) {
  const valid = (list ?? []).filter((x) => x && x.count > 0);
  if (!valid.length) return null;
  const count = valid.reduce((a, x) => a + x.count, 0);
  const adv = valid.reduce((a, x) => a + x.adv, 0);
  const dec = valid.reduce((a, x) => a + x.dec, 0);
  const flat = valid.reduce((a, x) => a + x.flat, 0);
  const strong = valid.reduce((a, x) => a + x.strong, 0);
  const weak = valid.reduce((a, x) => a + x.weak, 0);
  const wsum = (key) => valid.reduce((a, x) => a + (x[key] ?? 0) * x.count, 0) / count;
  const stats = {
    count,
    adv,
    dec,
    flat,
    advRatio: r1((adv / count) * 100),
    medChg: r2(wsum("medChg")),
    strong,
    weak,
    strongPct: r1((strong / count) * 100),
    weakPct: r1((weak / count) * 100),
  };
  const score = scoreOf(stats);
  const { zone, label } = zoneOf(score);
  return {
    ...stats,
    score,
    zone,
    label,
    limitUp: valid.reduce((a, x) => a + (x.limitUp ?? 0), 0),
    limitDown: valid.reduce((a, x) => a + (x.limitDown ?? 0), 0),
    amount: r2(valid.reduce((a, x) => a + (x.amount ?? 0), 0)),
    industries: valid.map((x) => ({ code: x.code, name: x.name, advRatio: x.advRatio })),
  };
}

// 全市场宽度：直接用全部成分股算（中位数要精确，不能用行业加权凑）
export function marketBreadth(industries, rows) {
  const valid = (industries ?? []).filter((x) => x?.ok);
  const list = Array.isArray(rows) ? rows : [];
  // 注意 Number(null)===0：必须显式排除 null，否则「无行情」会被当成平盘进分母
  const active = list.filter((x) => !x?.noquote && x?.chg != null && Number.isFinite(Number(x.chg)));
  const stats = statsOf(active.map((x) => Number(x.chg)));
  const score = scoreOf(stats);
  const { zone, label } = zoneOf(score);
  const distribution = { wide: 0, lean_wide: 0, neutral: 0, lean_narrow: 0, narrow: 0 };
  for (const ind of valid) if (ind.zone in distribution) distribution[ind.zone]++;
  return {
    count: stats.count,
    adv: stats.adv,
    dec: stats.dec,
    flat: stats.flat,
    advRatio: stats.advRatio,
    medChg: stats.medChg,
    avgChg: stats.avgChg,
    strong: stats.strong,
    weak: stats.weak,
    strongPct: stats.strongPct,
    weakPct: stats.weakPct,
    ...countLimits(active),
    amount: r2(active.reduce((a, x) => a + (Number(x.amount) || 0), 0) / 1e8),
    noquote: list.length - active.length,
    score,
    zone,
    label,
    distribution,
    industries_ok: valid.length,
    industries_total: (industries ?? []).length,
  };
}

// 18 个 ETF 板块 → 个股宽度小标（无口径的板块返回 null）
export function sectorBreadthMap(industries) {
  const byCode = new Map((industries ?? []).filter((x) => x?.ok).map((x) => [x.code, x]));
  const out = {};
  for (const [sectorKey, codes] of Object.entries(SECTOR_INDUSTRY_MAP)) {
    if (!codes?.length) {
      out[sectorKey] = null;
      continue;
    }
    const picked = codes.map((c) => byCode.get(c)).filter(Boolean);
    const merged = mergeIndustries(picked);
    out[sectorKey] = merged
      ? { score: merged.score, label: merged.label, zone: merged.zone, advRatio: merged.advRatio, medChg: merged.medChg, count: merged.count, adv: merged.adv, dec: merged.dec }
      : null;
  }
  return out;
}

// 宽度历史：同一天只留一条（页面一天内多次刷新不会把历史刷满），按日期升序保留最近 N 个交易日，
// 据此算 5 日均宽与前 5 日对比。历史需要时间累积，刚上线时 avg5 为 null（前端显示「样本不足」）。
export function withHistory(industries, market, prevHist, today) {
  const keep = BREADTH_CONFIG.historyKeep;
  const prev = Array.isArray(prevHist) ? prevHist.filter((h) => h?.d && h.d !== today) : [];
  const ind = {};
  for (const x of industries ?? []) if (x?.ok && x.advRatio != null) ind[x.code] = x.advRatio;
  const entry = { d: today, m: market?.advRatio ?? null, ind };
  const hist = [...prev, entry].sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0)).slice(-keep);

  const avgOver = (pick, n) => {
    const vals = hist.slice(0, -1).map(pick).filter((v) => Number.isFinite(v));
    if (!vals.length) return null;
    const take = vals.slice(-n);
    return take.reduce((a, b) => a + b, 0) / take.length;
  };
  const enrich = (item, key) => {
    const base = key ? avgOver((h) => (h.ind ? h.ind[item.code] : null), BREADTH_CONFIG.avgWindow) : avgOver((h) => h.m, BREADTH_CONFIG.avgWindow);
    if (base == null || item.advRatio == null) return { ...item, avg5: null, chg5: null, hist_days: hist.length };
    return { ...item, avg5: r1(base), chg5: r1(item.advRatio - base), hist_days: hist.length };
  };
  return {
    industries: (industries ?? []).map((x) => (x?.ok ? enrich(x, true) : { ...x, avg5: null, chg5: null, hist_days: hist.length })),
    market: market ? enrich(market, false) : market,
    hist,
  };
}
