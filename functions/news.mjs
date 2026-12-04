// 消息面（M30）：把「公告」变成一句能看的信息 —— 只做关键词命中，不做情绪分析、不做涨跌预测。
// 用户要求「找机会里可以加入消息面的利好」，但公开数据里没有现成的「利好」标签：
// 券商研报要付费、题材库不公开、LLM 判读又在页面上编不出依据。所以这一版走**交易所公开公告**：
//   东财公告接口（np-anotice-stock，无需 token）→ 标题 + 公告类型 → 两组关键词（利好 / 风险）命中。
// 三条自我约束：
//   1) 只说「命中哪个词」，不说「这是利好所以会涨」；正文读不到，标题也可能标题党。
//   2) 利好**不加分**（不给技术分注水）；命中风险关键词只做**降级提示**（A 降到 B），因为这是风险披露。
//   3) 取不到公告就 ok:false 并说明，不硬凑「暂无消息」。

const ANN_TIMEOUT_MS = 12000;
const ANN_PAGE_SIZE = 30;

/** 统计窗口（天）：只看近 30 天公告，翻旧账对「找机会」没意义 */
export const NEWS_WINDOW_DAYS = 30;
export const NEWS_MAX_ITEMS = 8;

// 利好关键词：都是「公司主动做多自己/业绩改善/拿到订单」这类，命中即归类，不判断幅度
export const NEWS_GOOD_WORDS = [
  "回购", "增持", "中标", "中签", "签约", "签订", "战略合作", "框架协议", "订单",
  "预增", "扭亏", "业绩增长", "净利润增长", "营收增长", "分红", "派息", "高送转",
  "股权激励", "员工持股", "获批", "获准", "核准", "过会", "注册生效", "提价", "涨价", "扩产",
];

// 风险关键词：减持/质押/诉讼/立案这类，命中就把 A 降级（只是提示，不改成 C）
export const NEWS_BAD_WORDS = [
  "减持", "质押", "冻结", "诉讼", "仲裁", "处罚", "立案", "调查", "问询", "警示函", "监管函",
  "预亏", "亏损", "下修", "终止", "解禁", "商誉减值", "违规", "退市风险", "风险警示",
  "停牌", "被出具", "无法表示意见", "保留意见", "被执行", "担保逾期",
];

const firstHit = (text, words) => words.find((w) => text.includes(w)) ?? null;

/** 单条公告归到 利好 / 风险 / 中性，并回传命中的那个词（页面上要显示「命中：回购」） */
export function classifyAnnouncement(title = "") {
  const t = String(title ?? "");
  const bad = firstHit(t, NEWS_BAD_WORDS);
  // 风险优先：一条公告里同时出现「回购」和「立案」时，风险更要紧
  if (bad) return { tone: "bad", hit: bad };
  const good = firstHit(t, NEWS_GOOD_WORDS);
  if (good) return { tone: "good", hit: good };
  return { tone: "neutral", hit: null };
}

/** 标题去掉前缀「贵州茅台:」这种公司名，页面上重复且占宽 */
export function cleanAnnTitle(title = "") {
  const t = String(title ?? "").trim();
  const m = /^[^:：]{2,10}[:：]\s*(.+)$/.exec(t);
  return m ? m[1].trim() : t;
}

/**
 * 把公告清单压成一句人话 + 结构化条目。
 * list: [{ title, date }]（date 形如 2026-11-28）
 */
export function buildNewsDigest({ code = null, name = null, list = [], days = NEWS_WINDOW_DAYS, now = Date.now() } = {}) {
  const cutoff = now - days * 86400 * 1000;
  const rows = (Array.isArray(list) ? list : [])
    .map((x) => {
      const title = cleanAnnTitle(x?.title ?? "");
      const date = String(x?.date ?? "").slice(0, 10);
      const ts = Date.parse(`${date}T00:00:00+08:00`);
      return { title, date, ts, ...classifyAnnouncement(title) };
    })
    .filter((x) => x.title && x.date && Number.isFinite(x.ts) && x.ts >= cutoff)
    .sort((a, b) => b.ts - a.ts || a.title.localeCompare(b.title));

  if (!rows.length) {
    return {
      ok: false,
      code, name, source: "eastmoney", days,
      total: 0, goodCount: 0, badCount: 0,
      tone: "none", toneLabel: "无公告",
      summary: `近 ${days} 天没有查到公告（可能本来就没发，也可能取数失败）`,
      gradeNote: null,
      items: [],
      note: NEWS_NOTE,
    };
  }
  const goodHits = rows.filter((r) => r.tone === "good");
  const badHits = rows.filter((r) => r.tone === "bad");
  const tone = badHits.length ? "bad" : goodHits.length ? "good" : "neutral";
  const toneLabel = tone === "bad" ? "有风险" : tone === "good" ? "偏利好" : "中性";
  const goodWords = [...new Set(goodHits.map((r) => r.hit))].slice(0, 2);
  const badWords = [...new Set(badHits.map((r) => r.hit))].slice(0, 2);
  const parts = [`近 ${days} 天 ${rows.length} 条公告`];
  if (goodHits.length) parts.push(`命中利好 ${goodHits.length} 条（${goodWords.join("、")}）`);
  if (badHits.length) parts.push(`风险关键词 ${badHits.length} 条（${badWords.join("、")}）`);
  if (!goodHits.length && !badHits.length) parts.push("没有命中利好/风险关键词");
  return {
    ok: true,
    code, name, source: "eastmoney", days,
    total: rows.length,
    goodCount: goodHits.length,
    badCount: badHits.length,
    tone, toneLabel,
    // 第一段用冒号引出来，后面几段用逗号隔开：「近 30 天 3 条公告：命中利好 1 条（回购），风险关键词 1 条（减持）」
    summary: `${parts[0]}：${parts.slice(1).join("，")}`,
    gradeNote: badHits.length
      ? `公告里命中风险关键词（${badWords.join("、")}），这条最多给到 B 级 —— 先看清楚公告再决定`
      : null,
    items: rows.slice(0, NEWS_MAX_ITEMS).map((r) => ({ title: r.title, date: r.date, tone: r.tone, hit: r.hit })),
    note: NEWS_NOTE,
  };
}

export const NEWS_NOTE = "消息面 = 近 30 天公开公告标题的关键词命中（利好/风险各一组词），程序读不懂公告正文，也不判断真假与影响大小；命中利好不代表会涨，命中风险也不代表必跌，只是让你翻公告时先看哪条。";

/**
 * 命中风险关键词就把 A 降到 B（只降一级，不改 C）：公告里的立案/减持/预亏是**已披露的风险**，
 * 技术面再好也不该给 A。利好不加分 —— 关键词命中不是「会涨」的证据。
 */
export function capGradeByNews(grade, digest) {
  return digest?.badCount > 0 && grade === "A" ? "B" : grade;
}

/** 东财公告接口：一只票一次请求，A 股/ETF 都支持（ETF 公告是基金公告） */
export async function fetchAnnouncementList(code, { pageSize = ANN_PAGE_SIZE } = {}) {
  const m = /^(sh|sz|bj)(\d{6})$/.exec(String(code ?? ""));
  if (!m) return [];
  const url = `https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=${pageSize}&page_index=1`
    + `&ann_type=A&client_source=web&stock_list=${m[2]}`;
  const res = await fetch(url, {
    headers: { Referer: "https://data.eastmoney.com/", "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(ANN_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`ann_upstream_${res.status}`);
  const j = await res.json();
  const list = j?.data?.list;
  if (!Array.isArray(list)) return [];
  return list.map((x) => ({
    title: String(x?.title_ch ?? x?.title ?? "").trim(),
    date: String(x?.notice_date ?? x?.display_time ?? "").slice(0, 10),
  })).filter((x) => x.title && x.date);
}

/** 取一只票的消息面摘要（不缓存，缓存交给调用方：公告一天几条，30 分钟足够） */
export async function fetchNewsDigest(code, name = null) {
  const list = await fetchAnnouncementList(code);
  return buildNewsDigest({ code, name, list });
}
