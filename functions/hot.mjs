// 热点（M31）：全局突发消息 → 关联个股/概念 → 今天的涨跌，并排展示。
// 用户原话：「想要有个板块专门放突发利好，消息是全局推送，比如昨晚出了啥量子什么玩意的，今天一堆涨疯了」。
//
// 三条设计底线：
//   1) 我们**不判断利好**。利好/利空要读懂正文与语境，程序做不到，硬判就是在编。
//      所以这一页只做三件事实：谁发的消息（同花顺快讯，带原文链接）、消息关联了哪些个股/概念（同花顺标注）、
//      这些个股此刻涨了多少（腾讯实时行情）。并列展示，因果留给用户。
//   2) 「hot」只是「关联个股平均涨幅 ≥ 3%」的**跟涨标记**，不写「利好」两个字，也不是推荐。
//   3) 消息与行情都有时效：`as_of` 写清楚，缓存 3 分钟；取不到就 ok:false 说清楚，不编条目。

const FLASH_URL = "https://news.10jqka.com.cn/tapp/news/push/stock/";
const SINA_7X24 = "https://zhibo.sina.com.cn/api/zhibo/feed";
const TIMEOUT_MS = 12000;
// 热 = 关联个股今天平均涨这么多（只是「跟涨明显」，不是「利好」）
export const HOT_PCT = 3;

// 同花顺的 stockMarket 编码 → 交易所前缀（17=沪 33=深 151/148=北交所）
const MARKET_PREFIX = { 17: "sh", 33: "sz", 151: "bj", 148: "bj", 1: "sh", 2: "sz" };

const CN_OFFSET_MS = 8 * 3600 * 1000;
/** epoch 秒 → "2026-12-04 10:23"（按北京时间，服务器时区无关） */
export function hhmmOf(epochSec) {
  const n = Number(epochSec);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n * 1000 + CN_OFFSET_MS);
  const p = (v) => String(v).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** 同花顺关联个股 → sh600371 / sz300189 / bj920087 */
export function codeOfShi(stock) {
  const prefix = MARKET_PREFIX[Number(stock?.stockMarket)];
  const num = String(stock?.stockCode ?? "").trim();
  if (!prefix || !/^\d{6}$/.test(num)) return null;
  return `${prefix}${num}`;
}

/**
 * 拉同花顺快讯（免签，带关联个股/概念）。失败抛错，由调用方回退新浪 7x24。
 * pages=4 × 60 条 ≈ 覆盖「昨晚 19:00 到现在」—— 用户要看的正是「昨晚出的消息，今天哪些跟涨」，
 * 只取最新 60 条（≈2 小时）覆盖不到隔夜。
 */
export async function fetchFlashNews({ pages = 4, pageSize = 60 } = {}) {
  const one = async (page) => {
    const res = await fetch(`${FLASH_URL}?page=${page}&tag=&track=website&pagesize=${pageSize}`, {
      headers: { "User-Agent": "Mozilla/5.0", Referer: "https://news.10jqka.com.cn/" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`flash_upstream_${res.status}`);
    const j = await res.json();
    return Array.isArray(j?.data?.list) ? j.data.list : [];
  };
  const pageNums = Array.from({ length: Math.max(1, pages) }, (_, i) => i + 1);
  const settled = await Promise.allSettled(pageNums.map(one));
  const raw = settled.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
  if (!raw.length) throw new Error("flash_empty");
  const seen = new Set();
  const list = raw.filter((it) => {
    const id = String(it?.id ?? "");
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return list.map((it) => ({
    id: String(it?.id ?? ""),
    title: String(it?.title ?? "").trim(),
    digest: String(it?.digest ?? "").trim(),
    url: String(it?.url ?? ""),
    ts: hhmmOf(it?.ctime ?? it?.rtime),
    source: "同花顺快讯",
    stocks: (Array.isArray(it?.stock) ? it.stock : [])
      .map((s) => ({ code: codeOfShi(s), name: String(s?.name ?? "").trim() }))
      .filter((s) => s.code && s.name),
    fields: (Array.isArray(it?.field) ? it.field : [])
      .map((f) => String(f?.name ?? "").trim())
      .filter(Boolean),
  })).filter((x) => x.title && x.ts);
}

/** 回退：新浪 7x24 直播（只有正文，没有关联标的） */
export async function fetchSinaFlash({ pageSize = 40 } = {}) {
  const res = await fetch(`${SINA_7X24}?page=1&page_size=${pageSize}&zhibo_id=152&tag_id=0&dire=f&dpc=1`, {
    headers: { "User-Agent": "Mozilla/5.0", Referer: "https://finance.sina.com.cn/" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`sina_upstream_${res.status}`);
  const j = await res.json();
  const list = Array.isArray(j?.result?.data?.feed?.list) ? j.result.data.feed.list : [];
  return list.map((it) => {
    const text = String(it?.rich_text ?? it?.text ?? "").replace(/<[^>]+>/g, "").trim();
    return {
      id: String(it?.id ?? ""),
      title: text.slice(0, 120),
      digest: text.length > 120 ? text.slice(120) : "",
      url: String(it?.docurl ?? ""),
      ts: hhmmOf(it?.create_time ? Date.parse(String(it.create_time).replace(" ", "T")) / 1000 : 0),
      source: "新浪 7x24",
      stocks: [],
      fields: [],
    };
  }).filter((x) => x.title && x.ts);
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * 把消息 + 行情拼成页面要的结构。
 * quoteOf(code) → { price, pct } | null
 */
export function buildHotPayload({ news = [], quoteOf = () => null, maxItems = 40 } = {}) {
  // 先把**全部**消息补上行情（覆盖到昨晚），movers / themes 在全集上算，
  // 只有列表展示的那一段再截断 —— 否则「昨晚的消息今天涨疯了」正好被截掉。
  const enriched = news.map((n) => {
    const stocks = (n.stocks ?? []).slice(0, 6).map((s) => {
      const q = quoteOf(s.code) ?? null;
      return { code: s.code, name: s.name, price: num(q?.price), pct: num(q?.pct) };
    });
    const known = stocks.filter((s) => s.pct != null);
    const avgPct = known.length ? Math.round((known.reduce((a, s) => a + s.pct, 0) / known.length) * 100) / 100 : null;
    const upCount = known.filter((s) => s.pct > 0).length;
    const downCount = known.filter((s) => s.pct < 0).length;
    return {
      id: n.id, title: n.title, digest: n.digest, url: n.url, ts: n.ts, source: n.source,
      stocks,
      fields: (n.fields ?? []).slice(0, 4).map((name) => ({ name })),
      avgPct, upCount, downCount,
      // 「跟涨明显」的标记，不是「利好」判定
      hot: avgPct != null && avgPct >= HOT_PCT,
    };
  });

  const items = enriched.slice(0, maxItems);

  // 今天真涨了的消息：关联个股平均涨幅最高的几条（没有行情的条目排不上来）
  const movers = enriched
    .filter((it) => it.avgPct != null && it.stocks.some((s) => s.pct != null))
    .sort((a, b) => b.avgPct - a.avgPct || (b.upCount - a.upCount))
    .slice(0, 6);

  // 概念热度：被几条消息提到 + 这些消息里涨最猛的那只
  const themeMap = new Map();
  for (const it of enriched) {
    for (const f of it.fields) {
      const cur = themeMap.get(f.name) ?? { name: f.name, count: 0, sumPct: 0, pctN: 0, topName: null, topCode: null, topPct: null };
      cur.count += 1;
      for (const s of it.stocks) {
        if (s.pct == null) continue;
        cur.sumPct += s.pct;
        cur.pctN += 1;
        if (cur.topPct == null || s.pct > cur.topPct) {
          cur.topName = s.name; cur.topCode = s.code; cur.topPct = s.pct;
        }
      }
      themeMap.set(f.name, cur);
    }
  }
  const themes = [...themeMap.values()]
    .map((t) => ({
      name: t.name, count: t.count,
      avgPct: t.pctN ? Math.round((t.sumPct / t.pctN) * 100) / 100 : null,
      topName: t.topName, topCode: t.topCode, topPct: t.topPct,
    }))
    .sort((a, b) => b.count - a.count || (b.avgPct ?? -99) - (a.avgPct ?? -99))
    .slice(0, 12);

  // 覆盖范围（最早 / 最新一条），页面要写清「看的是哪段时间的消息」
  const stamps = enriched.map((x) => x.ts).filter(Boolean).sort();
  const window = stamps.length ? { from: stamps[0], to: stamps[stamps.length - 1] } : null;
  return { items, movers, themes, window };
}

export const HOT_NOTE = "消息来自同花顺快讯（每条带原文链接），关联个股/概念是同花顺自己标注的，涨跌幅是此刻的实时行情快照。"
  + "这里只是把「消息」和「关联标的今天涨了多少」并排放在一起，**不判断利好利空、也不代表因果**——"
  + "某个概念今天涨得多不代表消息是原因，消息也不代表明天还涨。买卖自己决定，不构成投资建议。";
