// Upstream market data fetchers (server-side only; browser never calls these).
// Sources verified working 2026-10-11: qt.gtimg.cn, hq.sinajs.cn, fundmobapi.eastmoney.com,
// web.ifzq.gtimg.cn kline, smartbox.gtimg.cn search, fund.eastmoney.com/pingzhongdata.
import { setDefaultResultOrder } from "node:dns";

// 阿里云 ECS 没有 IPv6 出口，而部分上游（push2.eastmoney.com 等）的 DNS 会先返回 AAAA，
// undici 不会自动换族 → 直接 ENETUNREACH。强制 IPv4 优先（2026-11-30 实测）。
try {
  setDefaultResultOrder("ipv4first");
} catch {
  // 老版本 node 没有这个 API，忽略
}

const TIMEOUT_MS = 8000;

const decodeGbk = (buf) => new TextDecoder("gbk").decode(buf);

async function get(url, headers = {}) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`upstream_${res.status}`);
  return res;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// ---- A-share stocks & exchange-traded funds (Tencent realtime) ----
// code format: prefixed exchange, e.g. sh600519 / sz000001 / sh518880
export async function fetchTencentRealtime(codes) {
  if (!codes.length) return {};
  const res = await get(`https://qt.gtimg.cn/q=${codes.join(",")}`);
  const text = decodeGbk(await res.arrayBuffer());
  const out = {};
  for (const m of text.matchAll(/v_([a-z]{2}\d{6})="([^"]*)"/g)) {
    const [, code, body] = m;
    const f = body.split("~");
    if (f.length < 33) continue;
    out[code] = {
      name: f[1],
      price: num(f[3]),
      prevClose: num(f[4]),
      open: num(f[5]),
      high: num(f[33] ?? f[41]),
      low: num(f[34] ?? f[42]),
      pct: num(f[32]),
      quoteTime: f[30],
      // M12 买卖点引擎用到的「量价」字段（腾讯行情固定位，2026-10-27 实测核对）
      volume: num(f[36]), // 成交量（手）
      amount: num(f[37]), // 成交额（万元）
      turnover: num(f[38]), // 换手率 %
      amplitude: num(f[43]), // 振幅 %
      limitUp: num(f[47]),
      limitDown: num(f[48]),
      volumeRatio: num(f[49]), // 量比（已按已交易时间加权）
      avgPrice: num(f[51]), // 均价（当日 VWAP）
    };
  }
  return out;
}

// ---- Bank 积存金 realtime quotes (JD Finance aggregator; verified 2026-10-12) ----
// Bank price ≈ SGE realtime + per-bank spread; 浙商 quotes run 24h. 招行 has NO public
// feed (probed all CMB-* codes: empty), so it stays on the SGE basis.
export const GOLD_BANKS = {
  CZB: { jd: "CZB-JCJ", label: "浙商积存金" },
  ICBC: { jd: "ICBC-JCJ", label: "工商积存金" },
  CMBC: { jd: "CMBC-JCJ", label: "民生积存金" },
  CNCB: { jd: "CNCB-JCJ", label: "中信积存金" },
  CGB: { jd: "CGB-JCJ0", label: "广发积存金" },
  CIB: { jd: "CIB-JCJ0", label: "兴业积存金" },
};

export async function fetchBankGoldRealtime(bank) {
  const g = GOLD_BANKS[bank];
  if (!g) throw new Error("unknown_gold_bank");
  const res = await get(
    `https://api.jdjygold.com/gw2/generic/produTools/h5/m/getGoldPrice?goldCode=${g.jd}`,
  );
  const json = await res.json();
  const d = json?.resultData?.data;
  const price = num(d?.lastPrice);
  if (price == null || price <= 0) throw new Error("bank_gold_unavailable");
  const prev = num(d?.preClose);
  const rp = num(d?.raisePercent); // fraction, e.g. 0.0018699 = +0.187%
  const t = d?.tradeDateTime; // serialized Java object
  const p2 = (x) => String(x ?? 0).padStart(2, "0");
  const quoteTime = t?.year
    ? `${t.year}-${p2(t.monthValue)}-${p2(t.dayOfMonth)} ${p2(t.hour)}:${p2(t.minute)}:${p2(t.second)}`
    : null;
  return {
    name: String(d?.name ?? g.label),
    price,
    prevClose: prev ?? price,
    pct: rp != null ? Number((rp * 100).toFixed(2))
      : prev ? Number((((price - prev) / prev) * 100).toFixed(2)) : 0,
    quoteTime,
    bankLabel: g.label,
  };
}

// ---- 主力资金（新浪资金流向；指数没有该口径，返回 null） ----
// 2026-11-30 实测：阿里云可访问（东财 push2 已被 TCP 重置，故改用新浪这一支）。
// 口径：`netamount` = 超大单 + 大单净流入（元），正=净流入；r0/r1 是大单成交额。
export async function fetchMoneyFlow(code) {
  if (!/^(sh|sz)\d{6}$/.test(String(code ?? ""))) return null;
  const res = await get(
    `https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssi_ssfx_flzjtj?daima=${code}`,
    { Referer: "https://finance.sina.com.cn/" },
  );
  const j = await res.json();
  if (!j || typeof j !== "object") return null;
  const net = num(j.netamount);
  if (net == null) return null;
  const xbig = (num(j.r0_in) ?? 0) - (num(j.r0_out) ?? 0);
  const big = (num(j.r1_in) ?? 0) - (num(j.r1_out) ?? 0);
  return {
    source: "sina",
    day: new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10),
    netMain: net,
    netXBig: xbig,
    netBig: big,
    bigAmount: (num(j.r0) ?? 0) + (num(j.r1) ?? 0), // 大单+超大单成交额（元）
    price: num(j.trade),
    pct: num(j.changeratio) != null ? Number((num(j.changeratio) * 100).toFixed(2)) : null,
  };
}

// ---- Shanghai Gold Au99.99 (CNY per gram) — basis for 积存金 ----
// 双源：新浪 gds_AUTD（最贴现货）→ 东方财富 118.AU9999（上金所黄金9999）。
// 2026-11-30 事故：新浪对阿里云杭州整段返回 403，导致「加积存金」报 name_unresolved、
// 持仓黄金取不到价；东财同机可用，因此新浪失败必须自动切东财。
export const GOLD_NAME = "上金所Au99.99";

async function fetchGoldSina() {
  const res = await get("https://hq.sinajs.cn/list=gds_AUTD", {
    Referer: "https://finance.sina.com.cn",
  });
  const text = decodeGbk(await res.arrayBuffer());
  const m = text.match(/hq_str_gds_AUTD="([^"]*)"/);
  if (!m) throw new Error("gold_parse_failed");
  const f = m[1].split(",");
  const price = num(f[0]);
  if (!price || price <= 0) throw new Error("gold_unavailable");
  const prev = num(f[7]);
  return {
    name: GOLD_NAME,
    price,
    prevClose: prev ?? price,
    pct: prev ? Number((((price - prev) / prev) * 100).toFixed(2)) : 0,
    quoteDate: f[12],
    source: "sina",
  };
}

// 东财有两个行情域名：push2 偶发连接重置，push2delay 延迟行情更稳，两个都试
const GOLD_EM_HOSTS = ["push2.eastmoney.com", "push2delay.eastmoney.com"];

async function fetchGoldEastmoney(host = GOLD_EM_HOSTS[0]) {
  const res = await get(
    `https://${host}/api/qt/stock/get?secid=118.AU9999&fields=f43,f44,f45,f46,f58,f59,f60,f86,f169,f170`,
  );
  const j = await res.json();
  const d = j?.data;
  const scale = 10 ** (num(d?.f59) ?? 2); // f59 = 小数位；f43/f60 是放大后的整数
  const raw = num(d?.f43);
  const price = raw != null ? raw / scale : null;
  if (!price || price <= 0) throw new Error("gold_unavailable");
  const rawPrev = num(d?.f60);
  const prev = rawPrev != null ? rawPrev / scale : price;
  const quoteDate = quoteDateOfTs(num(d?.f86));
  return {
    name: GOLD_NAME,
    price: Number(price.toFixed(2)),
    prevClose: Number(prev.toFixed(2)),
    pct: prev ? Number((((price - prev) / prev) * 100).toFixed(2)) : 0,
    quoteDate,
    source: "eastmoney",
  };
}

function quoteDateOfTs(ts) {
  if (!ts) return null;
  const dt = new Date(ts * 1000);
  if (Number.isNaN(dt.getTime())) return null;
  const p2 = (x) => String(x).padStart(2, "0");
  return `${dt.getFullYear()}-${p2(dt.getMonth() + 1)}-${p2(dt.getDate())}`;
}

// 第三源：京东金聚合的银行积存金（浙商/工商/民生/中信/广发/兴业）。
// 阿里云实测：新浪 403、东财 TCP 重置、上金所官网 403，只有京东金稳定可用；
// 银行积存金价 ≈ SGE 现货 + 各行点差（实测差 0~0.5 元/克），取 6 家中位数最稳。
const GOLD_BANK_LIST = Object.keys(GOLD_BANKS);

function median(nums) {
  const v = nums.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid] : Number(((v[mid - 1] + v[mid]) / 2).toFixed(2));
}

async function fetchGoldBankMedian() {
  const settled = await Promise.allSettled(GOLD_BANK_LIST.map((b) => fetchBankGoldRealtime(b)));
  const ok = settled.filter((s) => s.status === "fulfilled").map((s) => s.value);
  if (!ok.length) throw new Error("bank_gold_unavailable");
  const price = median(ok.map((x) => x.price));
  const prevClose = median(ok.map((x) => x.prevClose)) ?? price;
  if (!price) throw new Error("bank_gold_unavailable");
  const byTime = ok.filter((x) => x.quoteTime).sort((a, b) => String(b.quoteTime).localeCompare(String(a.quoteTime)));
  const quoteTime = byTime[0]?.quoteTime ?? null;
  return {
    name: GOLD_NAME,
    price: Number(price.toFixed(2)),
    prevClose: Number(prevClose.toFixed(2)),
    pct: prevClose ? Number((((price - prevClose) / prevClose) * 100).toFixed(2)) : 0,
    quoteDate: quoteTime ? String(quoteTime).slice(0, 10) : null,
    quoteTime,
    source: "jd_bank",
    basis: "bank", // 银行积存金价，不是 SGE 现货报价
    providers: ok.length,
  };
}

// 最近一次成功的报价：所有源都挂时用它兜底（标 stale），总比页面上空着强
let GOLD_LAST_GOOD = null;

export function goldLastGood() {
  return GOLD_LAST_GOOD ? { ...GOLD_LAST_GOOD } : null;
}

const remember = (v) => {
  if (v && v.price > 0) GOLD_LAST_GOOD = { ...v, at: Date.now() };
  return v;
};

export async function fetchGoldRealtime() {
  // 取价顺序（每一级都实测过可用性，见 DESIGN §4）：
  //   1. 新浪 gds_AUTD（SGE 现货，最贴价；云厂商 IP 会被 403）
  //   2. 东财 118.AU9999 push2 / push2delay（SGE 黄金9999；偶发 TCP 重置）
  //   3. 京东金 6 家银行积存金中位（云上唯一稳定源，≈现货 + 点差）
  //   4. 本进程最近一次成功价（标注 stale，24 小时内有效）
  let primaryErr = null;
  try {
    return remember(await fetchGoldSina());
  } catch (e) {
    primaryErr = e;
  }
  for (const host of GOLD_EM_HOSTS) {
    const attempts = host === GOLD_EM_HOSTS[0] ? 2 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        return remember(await fetchGoldEastmoney(host));
      } catch {
        if (attempt + 1 < attempts) await new Promise((r) => setTimeout(r, 400));
      }
    }
  }
  try {
    return remember(await fetchGoldBankMedian());
  } catch {
    // 继续往下走缓存
  }
  const cached = GOLD_LAST_GOOD;
  if (cached && Date.now() - cached.at < 24 * 3600 * 1000) {
    const { at, ...rest } = cached;
    return { ...rest, stale: true, staleMinutes: Math.round((Date.now() - at) / 60000) };
  }
  throw primaryErr ?? new Error("gold_unavailable"); // 全挂：抛主源错误，保持原有错误语义
}

// ---- Daily kline history for stocks / ETFs / index (Tencent ifzq) ----
// 返回完整 OHLCV（M12 买卖点引擎需要 high/low/volume；老调用方只用 date/close，仍是兼容的）
export async function fetchKlineHistory(code, days = 60) {
  // 主源：腾讯前复权日线（qfq）；失败时重试一次（免费接口偶发 5xx/限流）
  let primary = [];
  let primaryErr = null;
  for (let attempt = 0; attempt < 2 && primary.length === 0; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 700));
    try {
      const res = await get(
        `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${code},day,,,${days},qfq`,
      );
      const json = await res.json();
      const node = json?.data?.[code];
      const rows = node?.qfqday ?? node?.day ?? [];
      // row: [date, open, close, high, low, volume, ...]
      primary = rows
        .filter((r) => Array.isArray(r) && r.length >= 3)
        .map((r) => ({
          date: String(r[0]),
          open: num(r[1]),
          close: num(r[2]),
          high: num(r[3]) ?? num(r[2]),
          low: num(r[4]) ?? num(r[2]),
          volume: num(r[5]),
        }))
        .filter((r) => r.close != null);
    } catch (e) {
      primaryErr = e;
    }
  }
  if (primary.length >= 30) return primary;
  // 备源：新浪日线（不复权；成交量单位=股，指标只用比值，故不影响 MA/RSI/量比口径）。
  // 腾讯 kline 接口被限流时（302/501）仍能出发买卖点，避免整块信号/回测全黑。
  const alt = await fetchKlineSina(code, days).catch(() => []);
  if (alt.length > primary.length) return alt;
  if (primary.length) return primary;
  throw primaryErr ?? new Error("kline_empty");
}

// 新浪日线备源：scale=240（日线），datalen 上限约 1023；返回不复权 OHLCV（volume 单位：股）
export async function fetchKlineSina(code, days = 300) {
  const n = Math.min(1023, Math.max(30, Number(days) || 300));
  const res = await get(
    `https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=${code}&scale=240&ma=no&datalen=${n}`,
    { Referer: "https://finance.sina.com.cn/" },
  );
  const text = await res.text();
  let rows;
  try {
    rows = JSON.parse(text);
  } catch {
    throw new Error("sina_kline_bad_json");
  }
  if (!Array.isArray(rows)) throw new Error("sina_kline_empty");
  return rows
    .map((r) => ({
      date: String(r.day ?? "").slice(0, 10),
      open: num(r.open),
      close: num(r.close),
      high: num(r.high) ?? num(r.close),
      low: num(r.low) ?? num(r.close),
      volume: num(r.volume),
    }))
    .filter((r) => r.date && r.close != null);
}

// ---- 分钟线（M15 实时看盘）：新浪主源 → 腾讯备源 ----
// 新浪 scale 支持 1/5/15/30/60（还有 240=日线）；datalen 上限约 1023；带 amount（元）。
// 腾讯 mkline 用 m1/m5/m15/m30/m60，无成交额，且该宿主会被腾讯 WAF 拦（501），只做备源。
// 返回统一结构：{ t: "YYYY-MM-DD HH:mm", open, close, high, low, volume, amount }
function normMinuteBar(t, o, c, h, l, v, a) {
  const open = num(o), close = num(c);
  if (open == null || close == null) return null;
  const ts = String(t ?? "").trim();
  const when = /^\d{12}$/.test(ts) // 腾讯 "202611261335"
    ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)} ${ts.slice(8, 10)}:${ts.slice(10, 12)}`
    : ts;
  if (!when) return null;
  return {
    t: when,
    open,
    close,
    high: num(h) ?? Math.max(open, close),
    low: num(l) ?? Math.min(open, close),
    volume: num(v),
    amount: num(a),
  };
}

export async function fetchMinuteKlineSina(code, scale = 5, n = 240) {
  const k = Math.min(1023, Math.max(30, Number(n) || 240));
  const res = await get(
    `https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=${code}&scale=${scale}&ma=no&datalen=${k}`,
    { Referer: "https://finance.sina.com.cn/" },
  );
  const text = await res.text();
  let rows;
  try {
    rows = JSON.parse(text);
  } catch {
    throw new Error("sina_mkline_bad_json");
  }
  if (!Array.isArray(rows) || !rows.length) throw new Error("sina_mkline_empty");
  const bars = rows
    .map((r) => normMinuteBar(r.day, r.open, r.close, r.high, r.low, r.volume, r.amount))
    .filter(Boolean);
  if (!bars.length) throw new Error("sina_mkline_empty");
  return bars.slice(-k);
}

export async function fetchMinuteKlineTencent(code, scale = 5, n = 320) {
  const tag = `m${Math.max(1, Math.round(Number(scale) || 5))}`;
  const res = await get(
    `https://web.ifzq.gtimg.cn/appstock/app/kline/mkline?param=${code},${tag},,${n}`,
    { Referer: "https://gu.qq.com/" },
  );
  const json = await res.json();
  const rows = json?.data?.[code]?.[tag];
  if (!Array.isArray(rows) || !rows.length) throw new Error("tencent_mkline_empty");
  const bars = rows
    .map((r) => normMinuteBar(r?.[0], r?.[1], r?.[2], r?.[3], r?.[4], r?.[5], null))
    .filter(Boolean);
  if (!bars.length) throw new Error("tencent_mkline_empty");
  return bars.slice(-n);
}

export async function fetchMinuteKline(code, scale = 5, n = 240) {
  let primaryErr = null;
  try {
    const bars = await fetchMinuteKlineSina(code, scale, n);
    if (bars.length >= 12) return { bars, source: "sina" };
    primaryErr = new Error("sina_mkline_short");
  } catch (e) {
    primaryErr = e;
  }
  try {
    const bars = await fetchMinuteKlineTencent(code, scale, n);
    return { bars, source: "tencent" };
  } catch {
    throw primaryErr ?? new Error("mkline_empty");
  }
}

// ---- 看盘搜索（M15）：腾讯 smartbox，支持中文；指数/ETF/LOF/股票都返回 ----
// smartbox 返回 GBK 页面：v_hint="sh~600519~\u8d35\u5dde\u8305\u53f0~gzmt~GP-A^..."
// kind: GP-A 股票 / ZS 指数 / LOF 场内基金 / ETF 场内基金 / KJ 场外基金
export async function searchSymbols(query, { limit = 12 } = {}) {
  const q = String(query ?? "").trim();
  if (!q || q.length > 20) return [];
  const res = await get(`https://smartbox.gtimg.cn/s3/?v=2&q=${encodeURIComponent(q)}&t=all`);
  const text = decodeGbk(await res.arrayBuffer());
  const body = text.match(/v_hint="([^"]*)"/)?.[1] ?? "";
  if (!body || body === "N;") return [];
  const out = [];
  for (const item of body.split("^")) {
    const p = item.split("~");
    if (p.length < 3) continue;
    const market = p[0];
    const pureCode = p[1] ?? "";
    const kindRaw = (p[4] ?? "").toUpperCase();
    let code = null;
    if (["sh", "sz", "bj"].includes(market)) code = market + pureCode;
    else if (market === "jj" && /^\d{6}$/.test(pureCode)) code = `f${pureCode}`;
    if (!code) continue;
    const kind = kindRaw === "ZS" ? "index"
      : kindRaw === "ETF" || kindRaw === "LOF" ? "etf"
        : kindRaw.startsWith("GP") ? "stock"
          : market === "jj" ? "fund" : "stock";
    out.push({ code, pureCode, name: unescapeUnicode(decodeURIComponent(p[2] ?? "")), kind });
    if (out.length >= limit) break;
  }
  return out;
}

// ---- 申万一级行业成分股（M14 市场宽度）----
// 新浪财经节点接口：num 上限 100，需要逐页翻；https 失败回落 http（同一接口，
// 避免单协议抖动把整块宽度打死）。返回统一后的行，只保留宽度计算要用的字段。
const SW_HOSTS = [
  "https://vip.stock.finance.sina.com.cn",
  "http://vip.stock.finance.sina.com.cn",
];
let swHostIdx = 0;

async function fetchSinaNodePage(node, page, host) {
  const url = `${host}/quotes_service/api/json_v2.php/Market_Center.getHQNodeData`
    + `?page=${page}&num=100&sort=symbol&asc=1&node=${node}&symbol=&_s_r_a=page`;
  const res = await get(url, { Referer: "https://finance.sina.com.cn/" });
  const text = await res.text();
  let rows;
  try {
    rows = JSON.parse(text);
  } catch {
    throw new Error("sina_node_bad_json");
  }
  if (!Array.isArray(rows)) throw new Error("sina_node_empty");
  return rows;
}

async function sinaNodePage(node, page) {
  const first = SW_HOSTS[swHostIdx];
  try {
    return await fetchSinaNodePage(node, page, first);
  } catch (e) {
    swHostIdx = swHostIdx === 0 ? 1 : 0;
    try {
      return await fetchSinaNodePage(node, page, SW_HOSTS[swHostIdx]);
    } catch {
      throw e;
    }
  }
}

// 单个申万行业（或任意新浪板块节点）的全部成分股，逐页翻到不足 100 只为止。
// 注意：新浪节点对北交所个股只给 trade=0 / changepercent=0（无行情），这类行必须标成 chg=null，
// 否则会被当成「平盘」混进宽度分母——实测 31 个行业里约 300 只是这种情况。
export async function fetchSw1Constituents(node, { maxPages = 8 } = {}) {
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const rows = await sinaNodePage(node, page);
    for (const r of rows) {
      const trade = num(r.trade);
      out.push({
        symbol: String(r.symbol ?? ""),
        code: String(r.code ?? ""),
        name: String(r.name ?? ""),
        chg: trade > 0 ? num(r.changepercent) : null,
        amount: trade > 0 ? num(r.amount) : null,
        noquote: !(trade > 0),
      });
    }
    if (rows.length < 100) break;
    if (page < maxPages) await new Promise((r) => setTimeout(r, 100));
  }
  return out;
}

// 最近一个交易日（yyyy-mm-dd）：取上证指数行情时间戳，周末/节假日跑也能落到正确的交易日
export async function fetchTradingDate() {
  try {
    const q = await fetchTencentRealtime(["sh000001"]);
    const t = String(q?.["sh000001"]?.quoteTime ?? "");
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(t);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  } catch {
    /* 落到下面的自然日兜底 */
  }
  return new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
}

// ---- Intraday minute series (Tencent) ----
// 返回当日分时：{ date, points:[{t, price, cumVol, cumAmount}], last, vwap, open }
// cumVol 单位=手、cumAmount 单位=元 → 均价线 VWAP = cumAmount / (cumVol*100)
export async function fetchMinuteSeries(code) {
  const res = await get(`https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=${code}`, {
    Referer: "https://gu.qq.com/",
  });
  const json = await res.json();
  const node = json?.data?.[code]?.data;
  const raw = node?.data ?? [];
  const points = [];
  for (const line of raw) {
    const parts = String(line).split(" ");
    if (parts.length < 3) continue;
    const t = parts[0];
    const price = num(parts[1]);
    const cumVol = num(parts[2]);
    const cumAmount = num(parts[3]);
    if (price == null) continue;
    points.push({ t, price, cumVol, cumAmount });
  }
  const last = points[points.length - 1] ?? null;
  const vwap = last && last.cumVol ? last.cumAmount / (last.cumVol * 100) : null;
  return {
    date: String(node?.date ?? ""),
    points,
    last,
    vwap: vwap != null ? Number(vwap.toFixed(4)) : null,
    open: points[0]?.price ?? null,
  };
}

// ---- OTC fund NAV history (Eastmoney mobile API) ----
const FUND_QS = "deviceid=1&plat=Iphone&product=EFund&version=6.2.8";

export async function fetchFundNavHistory(fundCode, days = 60) {
  const res = await get(
    `https://fundmobapi.eastmoney.com/FundMNewApi/FundMNHisNetList?FCODE=${fundCode}&pageIndex=1&pageSize=${days}&${FUND_QS}`,
  );
  const json = await res.json();
  if (!json?.Success) throw new Error("fund_nav_unavailable");
  const rows = (json.Datas ?? [])
    .map((d) => ({ date: String(d.FSRQ), nav: num(d.DWJZ), pct: num(d.JZZZL) }))
    .filter((d) => d.nav != null);
  return rows.reverse(); // oldest first
}

// ---- 场外基金搜索（东财基金搜索，给「同行业参考」找同类基金）----
// 返回 [{ code: "161725", name, ftype: "指数型-股票", company }]；接口偶尔返回空体，一律当「没搜到」
export async function searchFundsByKeyword(keyword) {
  const kw = String(keyword ?? "").trim();
  if (!kw) return [];
  const res = await get(
    `https://fundsuggest.eastmoney.com/FundSearch/api/FundSearchAPI.ashx?m=1&key=${encodeURIComponent(kw)}&_=${Date.now()}`,
  );
  const text = await res.text();
  if (!text.trim()) return [];
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    return [];
  }
  return (json?.Datas ?? [])
    .filter((d) => d?.CATEGORYDESC === "基金" && d?.FundBaseInfo?.FTYPE)
    .map((d) => ({
      code: String(d.CODE ?? "").trim(),
      name: String(d.NAME ?? d.FundBaseInfo?.SHORTNAME ?? "").trim(),
      ftype: String(d.FundBaseInfo?.FTYPE ?? ""),
      company: String(d.FundBaseInfo?.JJGS ?? ""),
    }))
    .filter((x) => /^\d{6}$/.test(x.code) && x.name);
}

// ---- 单只基金基本信息（规模 / 费率 / 近一年风险指标，一次请求）----
// ENDNAV 是「元」，这里换成年（亿元，2 位）；MAXRETRA1 是正数的回撤百分比，这里转成负数口径
export async function fetchFundBasic(fundCode) {
  const res = await get(
    `https://fundmobapi.eastmoney.com/FundMNewApi/FundMNNBasicInformation?FCODE=${fundCode}&${FUND_QS}`,
  );
  const d = (await res.json())?.Datas;
  if (!d || !d.FCODE) return null;
  const pct = (v) => nnum(String(v ?? "").replace("%", ""));
  const endNav = nnum(d.ENDNAV);
  return {
    code: String(d.FCODE),
    name: dash(d.SHORTNAME),
    ftype: dash(d.FTYPE),
    company: dash(d.JJGS),
    nav: nnum(d.DWJZ),
    navDate: dash(d.FSRQ),
    dayPct: nnum(d.RZDF),
    scaleYi: endNav == null ? null : Number((endNav / 1e8).toFixed(2)),
    ratePct: pct(d.RATE),
    sourceRatePct: pct(d.SOURCERATE),
    maxDrawdown1yPct: (() => {
      const v = pct(d.MAXRETRA1);
      return v == null ? null : -Math.abs(v);
    })(),
    sharpe1y: nnum(d.SHARP1),
    stddev1y: nnum(d.STDDEV1),
    indexName: dash(d.INDEXNAME),
    estabDate: dash(d.ESTABDATE),
    buyable: d.BUY === true,
  };
}

// ---- Fund name (Eastmoney pingzhongdata, UTF-8) ----
export async function fetchFundName(fundCode) {
  const res = await get(`https://fund.eastmoney.com/pingzhongdata/${fundCode}.js`);
  const text = await res.text();
  const m = text.match(/var fS_name\s*=\s*"([^"]+)"/);
  return m ? m[1] : null;
}

// ---- 全市场宽基 ETF 资金流（design 6.14, M11）----
// 数据源：上交所官方「ETF 规模」报表
//   http://query.sse.com.cn/commonQuery.do?sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L&STAT_DATE=YYYY-MM-DD
//   → SEC_CODE / SEC_NAME / ETF_TYPE（单市·跨市）/ TOT_VOL（总份额，万份），支持任意历史交易日
//   金额换算用东财基金净值（fetchFundNavHistory，日期已对齐）。
// 口径：净申赎(元) =（份额_t − 份额_{t−1}）× 净值_t —— 与集思录／东财「ETF 资金流」的
// 规模变化口径一致（份额变化折算金额）。覆盖 7 大宽基族、14 只沪市挂牌宽基 ETF（含跨市场 ETF）。
// 未覆盖：纯深市宽基（创业板 159915、深证100 159901 等）——深交所只提供当日份额快照、
// 无公开历史，需按日自建快照后补齐（见 design 6.14 的遗留项）。
export const BROAD_ETF_FAMILIES = [
  { key: "sz50", label: "上证50", items: [["510050", "50ETF"]] },
  { key: "hs300", label: "沪深300", items: [["510300", "300ETF"], ["510310", "HS300ETF"], ["510330", "华夏300"]] },
  { key: "zz500", label: "中证500", items: [["510500", "500ETF"], ["512500", "中证500"], ["510580", "ZZ500ETF"]] },
  { key: "zz1000", label: "中证1000", items: [["512100", "1000ETF"]] },
  { key: "kc50", label: "科创50", items: [["588000", "科创50"], ["588080", "科创板50"]] },
  { key: "a500", label: "中证A500", items: [["563360", "A500基金"], ["512050", "A500E"], ["560610", "A500指数"]] },
  { key: "sc50", label: "双创50", items: [["588400", "双创50"]] },
];
export const BROAD_ETF_CODES = BROAD_ETF_FAMILIES.flatMap((f) => f.items.map(([code]) => code));

const SSE_GM_SQL = "COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L";
const SSE_HEADERS = {
  Referer: "https://www.sse.com.cn/",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
};

// 上交所 ETF 当日总份额。date 省略=最新；空 date（未公布/非交易日）返回空 Map。
export async function fetchSseEtfShareMap(date) {
  const qs = [
    `sqlId=${SSE_GM_SQL}`, "isPagination=true", "pageHelp.pageSize=1200",
    "pageHelp.pageNo=1", "pageHelp.beginPage=1", "pageHelp.cacheSize=1", "pageHelp.endPage=1",
  ];
  if (date) qs.push(`STAT_DATE=${date}`);
  const res = await get(`http://query.sse.com.cn/commonQuery.do?${qs.join("&")}`, SSE_HEADERS);
  const json = await res.json();
  const out = new Map();
  for (const r of json?.pageHelp?.data ?? []) {
    const code = String(r.SEC_CODE ?? "").trim();
    const wan = num(r.TOT_VOL);
    if (!/^\d{6}$/.test(code) || wan == null) continue;
    out.set(code, {
      name: String(r.SEC_NAME ?? "").trim() || null,
      type: String(r.ETF_TYPE ?? "").trim() || null,
      wan,
    });
  }
  return out;
}

// ---- Intraday estimation sources (verified 2026-10-11) ----
// Official fund intraday valuation feeds were taken offline by regulation; we build
// our own estimate: index funds via their tracked index, active funds via the latest
// quarterly top-10 holdings. Display only — never for advice or billing.

export async function fetchFundIndexBinding(fundCode) {
  // -> { indexCode: "sh000300"|"usNDX"|null, indexName, ftype } | null
  const res = await get(
    `https://fundmobapi.eastmoney.com/FundMNewApi/FundMNNBasicInformation?FCODE=${fundCode}&${FUND_QS}`,
  );
  const json = await res.json();
  const d = json?.Datas;
  if (!d) return null;
  const ftype = d.FTYPE ?? null;
  const disclosureDate = /^\d{4}-\d{2}-\d{2}$/.test(String(d.FEGMRQ ?? "")) ? d.FEGMRQ : null;
  const idx = String(d.INDEXCODE ?? "").trim();
  const exch = String(d.NEWINDEXTEXCH ?? d.INDEXTEXCH ?? "");
  if (/^\d{6}$/.test(idx)) {
    const prefix = exch === "1" ? "sh" : exch === "0" ? "sz" : null;
    if (prefix) return { indexCode: prefix + idx, indexName: d.INDEXNAME ?? null, ftype, disclosureDate };
  }
  const ov = OVERSEAS_INDEX_MAP[idx.toUpperCase()];
  if (ov) return { indexCode: ov, indexName: d.INDEXNAME ?? null, ftype, disclosureDate, overseas: true };
  return { indexCode: null, indexName: null, ftype, disclosureDate };
}

// ---- Overseas index quotes (Tencent; verified 2026-10-12) — QDII overnight estimate ----
// Only codes whose layout we parsed & cross-checked are whitelisted (usSPX doesn't exist,
// HKCEI field order differs from A-share layout → excluded until verified).
// hkHSTECH verified 2026-10-12: price/prevClose at f[3]/f[4] parse correctly.
export const OVERSEAS_INDEX_MAP = { NDX100: "usNDX", HSI: "hkHSI", HSTECH: "hkHSTECH" };
export const OVERSEAS_CODE_RE = /^(us|hk)[A-Z][A-Z0-9]{1,9}$/;

export async function fetchOverseasIndex(code) {
  const res = await get(`https://qt.gtimg.cn/q=${code}`);
  const text = decodeGbk(await res.arrayBuffer());
  const m = text.match(/v_[A-Za-z0-9]+="([^"]*)"/);
  if (!m) throw new Error("overseas_index_unavailable");
  const f = m[1].split("~");
  const price = num(f[3]);
  const prev = num(f[4]);
  if (price == null) throw new Error("overseas_index_unavailable");
  const quoteTime = f.slice(28, 33).find((x) => /20\d\d[-/]\d{2}[-/]\d{2}/.test(String(x))) ?? null;
  return {
    name: null,
    price,
    prevClose: prev,
    pct: prev ? Number((((price - prev) / prev) * 100).toFixed(2)) : num(f[32]),
    quoteTime,
  };
}

// ---- Full top-10 holdings for display (持仓大头): A + HK + US, all markets ----
export async function fetchFundHoldingsDetail(fundCode) {
  const qs = FUND_QS;
  const [posRes, basicRes] = await Promise.all([
    get(`https://fundmobapi.eastmoney.com/FundMNewApi/FundMNInverstPosition?FCODE=${fundCode}&${qs}`),
    get(`https://fundmobapi.eastmoney.com/FundMNewApi/FundMNNBasicInformation?FCODE=${fundCode}&${qs}`)
      .catch(() => null),
  ]);
  const posJson = await posRes.json();
  const stocks = posJson?.Datas?.fundStocks ?? [];
  const marketOf = (t) => (t === "1" || t === "0" ? "A" : t === "116" ? "港"
    : t === "105" || t === "106" || t === "107" ? "美" : "—");
  const rows = stocks.slice(0, 10)
    .map((s) => ({
      code: String(s.GPDM ?? "").trim(),
      name: s.GPJC ?? null,
      market: marketOf(String(s.NEWTEXCH ?? "")),
      weight_pct: num(s.JZBL),
      change: ["增持", "减持", "不变", "新进"].includes(s.PCTNVCHGTYPE) ? s.PCTNVCHGTYPE : null,
    }))
    .filter((r) => r.code && r.weight_pct != null)
    .sort((a, b) => b.weight_pct - a.weight_pct);
  let disclosure_date = null;
  try {
    const d = (await basicRes?.json())?.Datas;
    if (/^\d{4}-\d{2}-\d{2}$/.test(String(d?.FEGMRQ ?? ""))) disclosure_date = d.FEGMRQ;
  } catch { /* optional */ }
  return { rows, disclosure_date };
}

// ---- Fund profile + period returns for the detail sheet (公开档案，无用户数据) ----
// NOTE: Number("") === 0, so blank upstream cells must be nulled explicitly.
const nnum = (v) => (String(v ?? "").trim() === "" ? null : num(v));
const dash = (v) => {
  const s = String(v ?? "").trim();
  return s === "" || s === "--" ? null : s;
};
const PERIOD_LABELS = {
  Z: "近1周", Y: "近1月", "3Y": "近3月", "6Y": "近6月", "1N": "近1年",
  "2N": "近2年", "3N": "近3年", "5N": "近5年", JN: "今年来", LN: "成立来",
};

export async function fetchFundProfile(fundCode) {
  const qs = FUND_QS;
  const [basicRes, periodRes] = await Promise.all([
    get(`https://fundmobapi.eastmoney.com/FundMNewApi/FundMNNBasicInformation?FCODE=${fundCode}&${qs}`),
    get(`https://fundmobapi.eastmoney.com/FundMNewApi/FundMNPeriodIncrease?FCODE=${fundCode}&${qs}`)
      .catch(() => null),
  ]);
  const d = (await basicRes.json())?.Datas;
  if (!d || !d.FCODE) throw new Error("fund_profile_unavailable");
  const profile = {
    name: dash(d.SHORTNAME), ftype: dash(d.FTYPE), company: dash(d.JJGS),
    estab_date: dash(d.ESTABDATE), scale_yuan: nnum(d.ENDNAV), risk_level: nnum(d.RISKLEVEL),
    nav: nnum(d.DWJZ), nav_date: dash(d.FSRQ), day_pct: nnum(d.RZDF), cum_nav: nnum(d.LJJZ),
    buy_status: dash(d.SGZT), redeem_status: dash(d.SHZT), min_buy: nnum(d.MINSG),
    rate_pct: nnum(String(d.RATE ?? "").replace("%", "")),
    source_rate_pct: nnum(String(d.SOURCERATE ?? "").replace("%", "")),
    index_name: dash(d.INDEXNAME), bench: dash(d.BENCH),
    qdii: /QDII|海外/.test(String(d.FTYPE ?? "")),
    // 近1年风险指标（东财口径；SHARP2/3 与跟踪误差语义不明，不展示）
    sharpe_1y: nnum(d.SHARP1), max_retra_1y: nnum(d.MAXRETRA1), stddev_1y: nnum(d.STDDEV1),
  };
  let periods = [];
  try {
    const list = (await periodRes?.json())?.Datas;
    if (Array.isArray(list)) {
      periods = list
        .filter((x) => PERIOD_LABELS[x.title] && nnum(x.syl) != null)
        .map((x) => ({
          key: x.title, label: PERIOD_LABELS[x.title], mine: nnum(x.syl),
          avg: nnum(x.avg), hs300: nnum(x.hs300),
          rank: nnum(x.rank) ?? null, total: nnum(x.sc) ?? null,
        }));
    }
  } catch { /* periods optional */ }
  return { profile, periods };
}

export async function fetchFundTopHoldings(fundCode) {
  // latest disclosed top-10 A-share holdings: [{code:"sz002821", name, weightPct}]
  const res = await get(
    `https://fundmobapi.eastmoney.com/FundMNewApi/FundMNInverstPosition?FCODE=${fundCode}&${FUND_QS}`,
  );
  const json = await res.json();
  const stocks = json?.Datas?.fundStocks ?? [];
  const out = [];
  for (const s of stocks.slice(0, 10)) {
    const code = String(s.GPDM ?? "").trim();
    const t = String(s.NEWTEXCH ?? "");
    const prefix = t === "1" ? "sh" : t === "0" ? "sz" : null; // HK-connect / BJ skipped
    const w = Number(s.JZBL);
    if (code.length === 6 && prefix && Number.isFinite(w) && w > 0) {
      out.push({ code: prefix + code, name: s.GPJC ?? null, weightPct: w });
    }
  }
  return out;
}

// ---- ETF feeder fund -> target ETF (design: fundmeta3) ----
// Eastmoney's position API carries top-level ETFCODE/ETFSHORTNAME: the on-exchange ETF
// a feeder fund tracks. Feeder funds otherwise have no estimate basis (no INDEXCODE and
// their top-10 "stock" list holds only 0~2% of stray stocks). Verified 2026-10-12:
// 007467→sh512890, 013309(QDII)→sh513010, 025766→sz159170. 5xxxxx=SH, 15xxxx=SZ.
export async function fetchFundTargetEtf(fundCode) {
  const res = await get(
    `https://fundmobapi.eastmoney.com/FundMNewApi/FundMNInverstPosition?FCODE=${fundCode}&${FUND_QS}`,
  );
  const json = await res.json();
  const code = String(json?.Datas?.ETFCODE ?? "").trim();
  if (!/^\d{6}$/.test(code)) return null;
  return { code: (code.startsWith("5") ? "sh" : "sz") + code, name: json?.Datas?.ETFSHORTNAME ?? null };
}

// ---- Code lookup for the position form ----
const unescapeUnicode = (s) => s.replace(/\\u([\da-f]{4})/gi, (_, h) =>
  String.fromCharCode(parseInt(h, 16)));

export async function lookupSymbol(query) {
  const q = query.trim();
  if (!/^[0-9A-Za-z]{1,10}$/.test(q)) return [];
  const results = [];
  try {
    const res = await get(`https://smartbox.gtimg.cn/s3/?v=2&q=${encodeURIComponent(q)}&t=all`);
    const text = decodeGbk(await res.arrayBuffer());
    const body = text.match(/v_hint="([^"]*)"/)?.[1] ?? "";
    if (body && body !== "N;") {
      for (const item of body.split("^")) {
        const p = item.split("~");
        if (p.length < 3) continue;
        const market = p[0]; // sh/sz/hk/us/mk...
        if (!["sh", "sz", "bj"].includes(market)) continue;
        const kind = (p[4] ?? "").toLowerCase();
        if (kind === "zs") continue; // skip plain indexes
        results.push({
          code: market + p[1],
          pureCode: p[1],
          name: unescapeUnicode(decodeURIComponent(p[2])),
          kind,
        });
      }
    }
  } catch { /* smartbox optional */ }
  // OTC fund: six digits without an exchange hit -> probe Eastmoney by code
  if (/^\d{6}$/.test(q) && !results.length) {
    try {
      const name = await fetchFundName(q);
      if (name) results.push({ code: `f${q}`, pureCode: q, name, kind: "otc" });
    } catch { /* ignore */ }
  }
  return results.slice(0, 10);
}

// ---- normalize user-entered codes to fetch keys ----
export const GOLD_CODE = "SGE_AU9999";

export function isFundCode(code) {
  return code.startsWith("f") && /^\d{6}$/.test(code.slice(1));
}

export function isExchangeCode(code) {
  return /^(sh|sz|bj)\d{6}$/.test(code);
}

export async function fetchRealtimeByCodes(codes) {
  // codes: normalized list (+ optional overseas index codes like usNDX).
  // Returns { [code]: {name, price, prevClose, pct, quoteTime} }
  const out = {};
  const exch = codes.filter(isExchangeCode);
  const funds = codes.filter(isFundCode);
  const overseas = codes.filter((c) => OVERSEAS_CODE_RE.test(c));
  const gold = codes.includes(GOLD_CODE);
  const jobs = [];
  if (overseas.length) {
    jobs.push(
      Promise.all(
        overseas.map(async (code) => {
          try { out[code] = await fetchOverseasIndex(code); } catch { /* per-code failure tolerated */ }
        }),
      ),
    );
  }
  if (exch.length) {
    jobs.push(
      fetchTencentRealtime(exch).then((m) => {
        for (const [k, v] of Object.entries(m)) out[k] = v;
      }).catch(() => {}),
    );
  }
  if (funds.length) {
    jobs.push(
      Promise.all(
        funds.map(async (code) => {
          try {
            const hist = await fetchFundNavHistory(code.slice(1), 3);
            const last = hist[hist.length - 1];
            if (last) {
              out[code] = {
                name: null,
                price: last.nav,
                prevClose: hist.length > 1 ? hist[hist.length - 2].nav : last.nav,
                pct: last.pct ?? 0,
                quoteTime: last.date,
              };
            }
          } catch { /* per-fund failure tolerated */ }
        }),
      ),
    );
  }
  if (gold) {
    jobs.push(
      fetchGoldRealtime().then((v) => { out[GOLD_CODE] = v; }).catch(() => {}),
    );
  }
  await Promise.all(jobs);
  return out;
}
