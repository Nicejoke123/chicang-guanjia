# 持仓管家 · 系统设计文档（Design Doc）

> 本文档基于仓库当前代码（M6 版本，2026-10 从 shuaishuaiBook 剥离后的独立仓库）逆向整理，
> 目标是作为**后续开发的唯一事实参考**：架构、数据模型、API 契约、业务规则、部署与已知风险。
> 代码中引用的旧设计编号（design 9.1 / 9.3 / 10.2 / 10.3 / 11）在本文中的对应章节已标注。
>
> 阅读顺序建议：§1 概览 → §2 架构 → §3 数据模型 → §5 API → §6 业务逻辑 → §11 风险 → §12 演进建议。

---

## 1. 项目概览

### 1.1 定位

面向个人/双人私用的**持仓跟踪 + 规则化建议**工具。用户录入持仓（股票 / 场内 ETF / 场外基金 / 积存金）与交易流水，系统：

1. 拉取行情与净值，维护快照历史；
2. 按一组可调阈值的**规则引擎**生成买卖/观察建议（仅供参考，非投资建议）；
3. 管理场外基金**定投计划**（自动模拟扣费入账）；
4. 记录场外基金**申购费/赎回费（FIFO）**，成本价含费；
5. 提供盘中**基金估值**（仅展示）与「今日收益」分组视图。

### 1.2 功能里程碑

| 里程碑 | 内容 | 数据库变更 |
| --- | --- | --- |
| M1–M3（隐含） | 用户/持仓/交易/快照/建议/设置、规则引擎 v1 | `schema.sql` 基础 7 表 |
| M4 | 定投（dca_plans）/ 分组 / 盘中估算 | `migrate-m4.sql`：trades.source、dca_plans 表 |
| M5 | 场外基金手续费（申购/赎回 FIFO、实付/到账净额） | `migrate-m5.sql`：trades.fee、trades.net_amount |
| M6 | 「今日收益」Tab（design 11，只读，无 DDL） | 无 |
| M6.1（2026-10-12） | 今日盈亏对齐券商口径、场内佣金录入、成本 8 位精度、联接基金目标 ETF 估算（§6.9） | 无 DDL（复用 trades.fee/net_amount）；run_state 换 `fundmeta3:` key |
| M6.2（2026-10-12） | 基金买卖自动净值：价格留空/0 → 按 15:00 截止规则取确认日净值，未公布先记待补、公布后自动回填（§6.10） | 无 DDL（trades.source 复用 `navwait` 值）；run_state 增 `navwait:{userId}` |
| M6.3（2026-10-12） | A股交易日历：内置 2025–2026 法定休市日（指数日线反推核对），isTradingDay/顺延/今日锚点/定投扣款全面接入（§11-4 修复） | 无 DDL |
| M6.4（2026-10-12） | 金额式基金买入：份额栏填「1000元」/「¥1000」（或 API `amount` 参数）→ 只知金额不知份额的申购场景，份额=净额÷确认净值，未公布先待补、公布后自动折算 | 无 DDL |
| M9（2026-10-12） | 场外基金「3 点前 / 3 点后」分档 + 「哪天能看到收益」露出（§6.12） | 无 DDL |
| M10（2026-10-12） | 定投扣款到期即进交易流水，净值未到先记待确认行、公布后自动折算（§6.13） | 无 DDL（trades 复用 `navwait` 源） |
| M11（2026-10-22） | 全市场宽基资金流指标：新 Tab「市场」，沪市 7 族 14 只宽基 ETF 净申赎（§6.14） | 无 DDL；run_state 增 `etfflow:*`（份额/净值/汇总三级缓存） |
| M12（2026-10-28） | 交易系统：新 Tab「信号」，三策略买卖点 + 回测 + 触发去重 + 自选股（§6.15） | 无 DDL；run_state 增 `sig:kline:*` `sig:bt:*` `sig:v1:*` |
| M13（2026-11-04） | 趋势市判定 + 建议闸门：空头/偏弱市场里补仓类建议降级限流；新「市场」页趋势市卡片 + 18 个板块趋势与拐点（§6.16） | 无 DDL；run_state 增 `mkt:v1`（快照 10 分钟）、`mkt:k:{code}`（21 码 K 线 40 分钟） |
| M14（2026-11-25） | 行业宽度：申万一级 31 行业 × 全部成分股的当日涨跌结构（上涨家数占比 / 中位涨幅 / 强弱占比 / 涨跌停 / 成交额）+ 全市场宽度分五档；18 个 ETF 板块挂行业宽度小标（§6.17） | 无 DDL；run_state 增 `mkt:bw:v1`（宽度快照 15 分钟 + 12 日历史） |
| M19（2026-11-30） | 日 K 预测三档由 1/3/5 个交易日改为未来 1/2/3 天（`HORIZONS_DAILY` 改 d1/d2/d3 + aggregate 1/2/3，只动常量与文案）§6.23 | 无 DDL |
| M38（2026-12-23） | **看盘「今日操作」+ 界面梳理**（用户「重新梳理看盘功能…尤其做 T…第一天买第二天卖 / 日间先卖后买 / 按不同股票给胜率最高的策略 / 建议持仓、建议加仓 / 更好看」）：新增 `functions/strategy.mjs`（`statOf`/`backtestPlays`/`buildStrategyPlan` 纯函数）——按这只票近两年日线回测 5 种打法（隔日 T / 逢跌买 / 先卖后买 / 回踩加仓 / 突破加仓）+ 基准，`watch` 回包新增 `plan`；前端新「今日操作」卡（结论徽标 + why + 胜率最高 + 胜率条对比 + 今日触发 + 持有信息）；行情头重排（大价格 + 6 格数据条 + 分段周期切换 + 分时说明压缩 + tab 样式）(§6.42) | 无 DDL、无新接口；`m-plan` **87 条**，全套 **1513 条全过** |
| M37（2026-12-22） | **看盘「历史形态」页签**（用户「看盘下面加个功能，历史形态」）：新增 `functions/shape.mjs`（`pearson` / `similarityLabel` / `summarizeFwd` / `buildShapeMatch`，纯函数）—— 最近 20 个交易日收盘走势 vs 日线历史（500 根≈2 年）里最像的 6 段（corr ≥ 0.5、互不重叠、之后 20 日须已走完），给出每段之后 5/10/20 日与后 10 日最高/最低 + 汇总；`watch` 回包新增 `shape`（`watchPayload` 日线 240→500 根，无新接口/新上游请求）；前端 `Watch.tsx` 加第 5 个页签 `历史形态` + `ShapeCard`/`ShapeSpark`(手写 SVG) ( §6.41 ) | 无 DDL、无新接口；`m-shape` **79 条**，全套 **1426 条全过** |
| M36（2026-12-22） | **总览「今日提醒」**（用户「在总览上加上今日提醒的功能，例如量能不够啊，或者突破放量啥的」）：新增 `functions/alerts.mjs`（`priorRange` 前 20 日高低点·不含今天、`volState` 量比分档、`alertFor` 13 种提醒、`buildTodayAlerts` 汇总排序），`dashboard` 回包增 `today_alerts`，覆盖「持仓场内 ∪ 自选场内」，场外基金/积存金排除并说明；盘中 60s 缓存、休市/未开盘不拿昨天充今天(§6.40)；前端 `Dashboard.tsx` 新增区块 + 点击跳看盘（返回「总览」） | 无 DDL、无新接口；新增 `m-alerts` **100 条**断言，全套 **1348 条全过** |
| M35（2026-12-10） | **分时线连续性**（用户「sh589490 分时图咋不连续」）：冷门 ETF 有些分钟没成交、接口不给那根 bar，折线在空槽断成几截。新增 `fillIntradayCloses()` 纯函数（空槽用前一笔价补、不往未来延伸、跨日丢弃），`intraday.closes/filled/realBars` 下发，`CandleChart` 新 prop `series` 优先画它，脚注写「没成交的 N 分钟按前一笔价连起来」(§6.39) | 无 DDL、无新接口；只补「线」不补 K 线（成交量/评分/T 点仍用真 bar）；`m15` 380→**396**，全套 **1248 条全过** |
| M34（2026-12-10） | **分档触及 + 保留上一档**（用户「价格重新计算了，但最好保留上一次的结果，重新设定有没有触及到上下点」）：新增 `tPointTouches()` 纯函数，`pin.seg`（这一档生效期内的触及时刻/最低最高）与 `pin.prev`（重算时把旧档连同触及结算进 `revisions[i].seg`）；触及只算起算之后，已记录的触及不会因为取不到 K 线而丢；页面显示「上一档（09:35–11:38）：低吸 101.00 10:02 触及、高抛没到 · 因…重算」(§6.38) | 无 DDL（仍用 run_state）；只有新增/重算/首次触及才写库；`m15` 358→**380**，全套 **1232 条全过** |
| M33（2026-12-04） | **看盘页加「返回」按钮**（用户「从别的页面链接到看盘里，能不能加个返回的按钮啊」）：`App.tsx` 记来源页 `watchFrom`/`watchFromRef` + `gotoWatch(code, from)`，侧栏直接进看盘不给返回；`Watch.tsx` `onBack`/`backLabel` 顶部「← 返回「找机会」」；纯前端、无接口改动(§6.37)；顺带修 `m15` 分时支撑断言的 `-0` 舍入假失败 | 无 DDL、无新接口；`tsc` 0 error；全套 **1210 条全过** |
| M32（2026-12-04） | **日内 T 点锚定（修「T 点一直变、越跌越低吸点越低」）**：`buildTPoints` 加 `pin/now/dayKey`，当天首次锁定档位、只在价格走穿 0.3% 时重算并留痕（`run_state` `tpin:<code>:<scale>:<date>`，最多 20 条修订），跌破 3 次直接劝退；`TPIN_CONFIG`、`cnTimeStamp`；前端 `TPointsCard` 显示锁定/重算/劝退三种状态(§6.36) | 无 DDL（用 run_state）；locked 分支不写库；`m15` 331→**357**，全套 **1209 条全过** |
| M31（2026-12-04） | **新增「热点」页：全局突发消息 + 今天被带起来的个股**（用户「想要有个板块专门放突发利好，消息是全局推送…昨晚出了啥量子什么玩意的，今天一堆涨疯了」）：新增 `functions/hot.mjs`（同花顺快讯 4 页去重 + `stock[]/field[]` 关联标的 + `stockMarket` 编解码 + `buildHotPayload` 纯函数）与 `action=hot`（免 user_id、3 分钟缓存、回退新浪 7x24），前端新增 `views/Hot.tsx` + 「热点」Tab(§6.35) | 无 DDL、无新依赖；冷请求 1.4 s；新增 `m-hot` **52 条断言**，全套 **1183~1184 条全过** |
| M30（2026-12-04） | **找机会加消息面（公告利好/风险）**（用户「在找机会中可以加入消息面的利好」）：新增 `functions/news.mjs`（东财公告库 + 利好/风险关键词两组表 + `buildNewsDigest` / `capGradeByNews` 纯函数），`opportunitiesPayload` 给头部 12 条**个股**候选挂 `news`，30 分钟 `run_state` 缓存；利好不加分、命中风险关键词 A→B，ETF 不补（没有上市公司公告）(§6.34) | 无 DDL（复用 run_state）；`m20` 260 → **292 条断言**，全套 **1131~1132 条全过** |
| M29（2026-12-03） | **日内 T 点跟着选中周期算**（用户「日内 T 点也随选择的 k 线时间来推测」）：`buildForecast` 的支撑/压力改成「选中周期的结构」（K 线虚线、方向评分价位、T 点三处同源），`buildTPoints` 新增 `periodBars/scale` 并回包 `period={scale,label,intradayLabel}`，前端标题「日内 T 点（5 分钟结构）」/「波段 T 点（日线结构）」；顺手修日线档「当日区间」取了昨天的 bug（盘中日线还没有今天这根，改用今天分时算）(§6.33) | 无 DDL、无新接口；`m15` 321 → **331 条断言**，全套 **1099~1100 条全过** |
| M28（2026-12-03） | **精选池加 19 只个股龙头**（用户问「为啥精选池里只有 ETF，没有个股」）：`functions/opps.mjs` 新增并 export `OPP_STOCK_POOL`（每个行业一只龙头，对应 18 个 ETF 代理 + 保险/家电，中概互联无 A 股龙头跳过），`functions/handler.mjs` 的 `oppCandidates(pool)` 改成 `[...OPP_POOL, ...OPP_STOCK_POOL]`（41 只），回包新增 `pool.byKind`；顺手修「minScore 55 只在第一次判」的漏洞 —— 方向不一致/盈亏比扣分后会出现 53 分卡片，改成所有压分之后再审（场内 + 场外）(§6.32) | 无 DDL、无新接口、无新依赖；冷扫描 22→41 只，本机 7.0 s / 命中缓存 100 ms；`m20` 250 → **260 条断言**，全套 **1089~1090 条全过**（视当天是否有分时数据） |
| M27（2026-12-02） | **方向评分三档跟着选中周期走**：1 分钟图看未来 1/2/3 分钟、5 分钟图看 5/10/15、15 分钟看 15/30/45……日 K 仍是 1/2/3 天；`horizonsForScale(scale)` 取代写死的 `HORIZONS`，`buildForecast` 新增 `scaleBars/scale` 入参，回包每档带 `minutes`、顶层带 `scale`；价位仍看 5 分钟结构（1 分钟分形全是噪声）；前端标题改成从档位文案拼（§6.31） | 无 DDL、无新接口、无新依赖；`m15` 313 → **322 条断言**，全套 **1080 条全过** |
| M26（2026-12-02） | **分时图固定一天、不缩放**：1 分钟数据从 240 根改取 400 根（原来盘中下午早盘被挤掉，时间轴从 10:00 起）；`intraday` 新增 `slots`（240 个分钟槽）/`ticks`（10 个刻度），前端按槽位画固定轴、未来槽留空、`11:30/13:00` 合并成一道缝的标签；`＋－`/滚轮/拖拽全部禁用；分时「今天」改按东八区判（盘前不再拿昨天冒充）。**持仓页两处交互修复**：`Modal` 改 `createPortal` 到 body（原来被 `anim-rise` 的 transform 当成包含块，弹窗跑到 3000px 内容中间）、`addSignal` 改成只消费一次（切回持仓 tab 不再重复弹「添加持仓」）（§6.29.1、§6.30） | 无 DDL、无新接口、无新依赖；`m15` 301 → **313 条断言**，全套 **1071 条全过** |
| M25（2026-12-02） | 看盘加**分时图**：`1 分` 档改成「分时」（折线、只画当天），图上标**当日压力/支撑**（昨收 / 当日高低 / 均价 VWAP / 5 分钟结构拐点，每侧最多 3 条）+ 昨收基准虚线；**波段图下线**（看盘的波段 tab、波段线、图例与阈值说明删掉，`action=watch` 不再返回 `swing/swingRead`；`buildSwingLine` 只留给找机会用）（§6.29） | 无 DDL、无新接口、无新依赖；`m15` 289 → **301 条断言**，全套 **1059 条全过** |
| M24（2026-12-01） | **从养基宝同步持仓**：二维码登录（养基宝 App 扫码，不经手账号密码）→ 读账户/持仓 → 映射成 `f`+6 位代码 + 份额/成本 → 和已有持仓对比出「新增/更新/跳过」→ 勾选导入（口径与手工记一笔一致：申购费进成本 + 补 buy 流水）；token 只存服务端且不下发；**只读、不写回养基宝**（§6.28） | 无 DDL、无新环境变量；前端新增唯一依赖 `qrcode`；`m24` **30 条断言**，全套 **1047 条全过** |
| M23（2026-12-01） | 场外「按板块看」：22 个板块（4 宽基 + 18 行业）逐个判**补仓节点**（超跌 / 打折定投 / 趋势还在，其余先别动；判定复用市场快照，0 额外请求），到位板块前 3 展示、不足 3 个用「最接近的」补齐；每板块下钻挑 3 只被动指数基金（同类百分位排序），并给「你持有那只排第几 / 要不要换」的结论；**同一档节点按你有没有持仓分成「可开仓 / 可补仓」两种说法**；**卖出侧**：只提醒你自己持有的板块（趋势坏了 / 涨到高位 / 走弱了，分批减，永不说清仓），页面排在买入卡片之前；卡片可**一键加自选**（走 `settings`+`set_settings`，无新接口）+「看盘 →」；大盘闸门关着时提示「先加自选别急着买」（§6.27） | 无 DDL、无新接口；`opp:otcsearch:*` 7 天、`opp:otcbasic:*` 12 小时、整份板块清单按用户缓存 1 小时；`m20` 167 → **250 条断言**，全套 **1017 条全过** |
| M22（2026-12-01） | 场外**同行业参考**（M23 已升级为按板块看，保留此条记录演进）：认出你场外基金所属行业，在同行业里按近一年收益 / 最大回撤 / 夏普 / 规模挑 3 只摆在一起比 | 无 DDL；`opp:otcsearch:*` 7 天、`opp:otcbasic:*` 12 小时 |
| M21（2026-12-01） | 找机会分**场内 / 场外**两个渠道（首次进页面先问并记住，`localStorage`）；场外只扫持仓/自选里的场外基金、按净值给三类机会（打折定投 / 超跌补仓 / 趋势持有，§6.25）；看盘新增**复盘** tab，按今日日线 + 报价 + 资金 + 分时给一段解释今天的解读（§6.26）；自选允许 `f` 前缀场外代码 | 无 DDL；净值序列 `run_state opp:nav:*` 30 分钟缓存 |
| M20（2026-12-01） | 删「信号」与「建议记录」两个 Tab；新增「找机会」：22 只精选池（4 宽基 ETF + 18 行业 ETF 代理）按五类模板（突破回踩/趋势延续/超跌反弹/资金异动/做 T 窗口）打分，产出带观察价·支撑·压力·失效价的候选清单（§6.24） | 无 DDL；进程内 60 秒缓存；复用 `sig:kline:*` 日线缓存（改名 `opp:k:*` 口径不变） |
| M18（2026-11-30） | 删做 T 助手；修放大后波段线错位（绝对/相对下标）；波段拐点判定改成「先更新极值再判反转」；新增波段解读 `buildSwingRead` + 「波段」tab（§6.22） | 无 DDL；`swingRead` 随 `action=watch` 回传 |
| M17b（2026-11-30） | 做 T 闸门（行情烂 / 量少 / 抛压重 → 暂停低吸）+ K 线下四块内容收成 tab（§6.21） | 无 DDL；上证报价并入同一批腾讯请求 |
| M17（2026-11-30） | 实时播报：看盘点开任一标的，实时播报「量能是否萎缩 / 资金是否在撤 / 贴着哪个关键位」并给一句建议（阈值见 §6.20） | 无 DDL；复用当前 K 线与一次新浪资金流向（15 秒缓存内不重复请求） |
| M16（2026-11-27） | 行业情绪度 + 拥挤度：申万一级 31 行业各加两个维度（§6.19） | 无 DDL（`run_state` 多存一组 `shr` 占比序列；缓存 key 不变） |
| M15+++++（2026-11-27） | 看盘增加波段线：按当前周期用 ATR + 最小反转百分比识别高低拐点，已确认波段实线、最新未确认波段虚线（§6.18-11） | 无 DDL；复用当前 K 线，不新增行情请求 |
| M15++++（2026-11-27） | 做 T 助手：底仓（份数/成本/浮盈）→ 触点后问真实买卖并写 `add_trade` → 按底仓推价差收益；指数/无底仓/场外基金各给对应口径（§6.18-10） | 无 DDL（复用 `add_trade` / `add_position`；「没做」只存 localStorage） |
| M15+++（2026-11-27） | 1 分钟只画当天 + K 线缩放平移（滚轮中键拖 / Ctrl+滚轮 / ＋－）+ 看盘搜索结果的 ☆ 自选（写入 `settings.watchlist`，「我的自选」chip 一栏）（§6.18-9） | 无 DDL |
| M15++（2026-11-27） | 图上标注：T 点粗虚线 + 我的买卖点（买 ▲ / 卖 ▼，来自 `trades`）+ 买入均价线；场外基金 `f` 代码进看盘走净值折线（明确不给 T 点与分钟评分）；刷新节奏改为「盘中 15 秒 / 收盘 3 分钟 / 后台不刷」（§6.18-7） | 无 DDL；基金净值 10 分钟缓存 |
| M15+（2026-11-27） | 日内 T 点：看盘页再加一张卡，把支撑压力 + ATR 换算成「低吸 / 高抛」两个价位区间（含距现价、触及次数、依据、今日是否已触及、理论价差与双边成本倍数），指数标注仅作参考（§6.18-6） | 无 DDL；纯算，不新增外部请求 |
| M15（2026-11-26） | 实时看盘：新 Tab「看盘」，搜板块/指数/个股/ETF（支持中文）、四大指数一键切换（默认上证）、1/5/15/30/60 分 + 日 K 蜡烛图（含成交量/MA/支撑压力/日内均价）、1·5·10 分钟三档方向评分与依据、盘中 15 秒自动刷新（§6.18） | 无 DDL；分钟行情只在进程内 Map 缓存 15 秒 / 5 分钟，不落库 |

### 1.3 技术栈

| 层 | 选型 |
| --- | --- |
| 前端 | React + Vite(rolldown) + Tailwind CSS 4 + recharts（源码 `frontend/`，部署产物 `dist/`，见 §8.4） |
| 运行时 | Node.js ≥ 22（ESM，原生 fetch/Request/Response/crypto.randomUUID/node:sqlite） |
| 后端 | 自写 `node:http` 单容器服务 `server.mjs`（静态文件 + API 桥接） |
| 业务 | `functions/handler.mjs`（路由+业务）、`functions/quotes.mjs`（行情）、`functions/rules.mjs`（规则，纯函数） |
| 存储 | MySQL（mysql2 连接池），通过 `mysql-supabase.mjs` 的 **supabase-js 兼容查询层**访问 |
| 部署 | 阿里云 ECS（`cn-hangzhou`，`http://120.26.36.114:8082`），Docker 单容器；push 即自动部署（§9.1）。微信云托管已于 2026-11-30 到期停用 |
| 外部数据 | 腾讯行情、新浪（日线/分钟线/申万行业成分股）、东方财富（基金 API + 黄金 118.AU9999）、京东金行情聚合（详见 §4） |

---

## 2. 总体架构

### 2.1 部署拓扑

```
阿里云 ECS cn-hangzhou（Docker 单容器，容器内 node:22-alpine 端口 80 → 宿主 8082）
│  同机另有 MySQL 8.0 容器 cc-mysql（库 chicang），走 docker 网络 cc-net
│  发布：push main → GitHub Actions → SSH → /root/auto-deploy.sh（build + 重建容器）
┌──────────────────────────────────────────────────┐
│ server.mjs (node:http)                            │
│  ├─ /healthz                  健康检查            │
│  ├─ /functions/v1/app?action= 业务 API            │
│  │    └─ handleApp()  [functions/handler.mjs]     │
│  │         ├─ quotes.mjs  → 5 个外部行情源        │
│  │         ├─ rules.mjs   → 纯函数规则引擎        │
│  │         └─ supabase 查询层 → MySQL 连接池      │
│  └─ /*                    静态前端 dist/（SPA）   │
└──────────────────────────────────────────────────┘
```

- **同一容器**同时服务静态前端与 API，前端与 API 同域（`/functions/v1/app`），无 CORS。
- 实例数可缩到 0：全部状态在 MySQL，冷启动不丢数据。
- 唯一第三方依赖：`mysql2`（`DB_DEV=memory` 本地冒烟模式用 `node:sqlite`，无额外依赖）。

### 2.2 请求流程

1. 浏览器 → `GET/POST /functions/v1/app?action=<name>`（GET 读、POST 写）；
2. `server.mjs` 把 `node:http` 请求桥接成 Web `Request`（POST body 上限 1MB，handler 内再限 20KB）；
3. `handler.route()` 按 `action` 分发，所有写操作先做参数校验（正则/白名单/数值范围）；
4. 数据访问统一走 `selectWhere / insertRow / deleteWhere` 小工具 → `mysql-supabase.mjs` 链式查询；
5. 行情在**服务端**拉取（浏览器永不直连上游），失败按「快照兜底 / 跳过 / 降级」策略处理（§4.5）；
6. 响应统一 `Response.json`，`cache-control: no-store`。

### 2.3 模块职责

| 文件 | 职责 | 关键点 |
| --- | --- | --- |
| `server.mjs` | 进程入口、静态服务、HTTP↔Web 桥接、DB 初始化 | 路径穿越防护、SPA fallback、assets 长缓存 |
| `functions/handler.mjs` | 全部路由与业务编排 | 校验、时间模型、快照、定投扣费、建议重算、看板/今日视图组装 |
| `functions/quotes.mjs` | 外部行情抓取与代码归一化 | 只导出纯抓取函数；GBK 解码；8s 超时 |
| `functions/rules.mjs` | 规则引擎 + 费用模型 | **纯函数**，handler 供数；每条建议携带 rule_id 与数字明细 |
| `mysql-supabase.mjs` | supabase-js 兼容层（仅实现用到的子集） | 标识符消毒、JSON 列编解码、重复键幂等 |
| `memory-pool.mjs` | 本地冒烟（node:sqlite 同 schema） | 仅开发，禁止上线 |

### 2.4 关键设计决策（为什么这么做）

1. **数字以文本存储、日期为 `YYYY-MM-DD` 字符串**：沿用 Supabase 版约定，避免浮点/时区问题，展示侧全链路可控。
2. **`run_state` 键值表做幂等与缓存**：快照「每日每码一次」、定投「每计划每期一次」、建议「每用户每日一次」、基金元数据 7 天缓存，全部落库而非进程内，天然支持多实例/缩 0 冷启动。
3. **建议是「每日重建」而非增量**：`refresh` 时删除当日全部建议后整体重插，保证与当前数据一致（代价见 §11-3）。
4. **定投采用惰性扣费（design 9.1）**：无定时器；任何一次 dashboard/refresh 触发时补齐到期且净值已公布的期次，单次最多补 40 期。
5. **盘中估算只读展示（design 9.3）**：官方基金估值接口被监管下线后自研估算；**永不**用于建议或扣费。
6. **查询层兼容 supabase-js**：业务代码从 Supabase 版原样迁移 MySQL 版时改动最小。

---

## 3. 数据模型

### 3.1 通用约定

- 主键：应用侧生成 `crypto.randomUUID()`，`CHAR(36)`。
- 数值字段（价格/数量/金额/百分比）：`VARCHAR`，写入前经 `amountStr()`（有限、>0、<1e12）或显式 `String()` 校验；百分比等允许 0/负数的字段直接存字符串。
- 日期：`YYYY-MM-DD` 字符串（中国时区口径，§6.9）；时间戳：`toISOString()` UTC 字符串（仅展示用，不参与业务判断）。
- JSON 列：`positions.overrides`、`advices.detail`、`settings.data`、`run_state.value`（写入序列化、读取反序列化，见 §7）。
- 字符集 utf8mb4，InnoDB。
- **无外键、无事务**：一致性靠唯一键 + `run_state` 幂等 + 业务编排（风险见 §11-2）。

### 3.2 表结构（8 张）

```
users 1─N positions 1─N trades
positions 1─1 dca_plans（场外基金，唯一）
users 1─1 settings
users 1─N advices
users 1─N run_state（按 key 前缀复用）
snapshots（按 code 全局共享，跨用户）
```

#### users
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id | CHAR(36) PK | UUID |
| name | VARCHAR(64) UNIQUE NOT NULL | 1–20 字符；**仅数据分隔，非鉴权**（§10） |
| created_at | VARCHAR(40) | ISO |

#### positions
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id / user_id | | 用户隔离主键 |
| code | VARCHAR(20) | 归一化代码：`sh600519` / `f000001` / `SGE_AU9999`（§4.1） |
| name | VARCHAR(64) | 创建时必填或由上游解析，≤40 字符 |
| asset_type | VARCHAR(10) | `stock` / `etf` / `fund` / `gold` |
| quantity / cost_price | VARCHAR(32) | 数量；**成本价对基金含申购费**（§6.3） |
| opened_date | VARCHAR(10) | 开仓日，用于「持有期高点」与持有天数 |
| overrides | JSON NULL | 规则阈值覆盖 + `FEE` 费率覆盖 + `gold_bank`（§6.6.4、§5.3） |
| UNIQUE (user_id, code) | | 同用户同代码唯一持仓 |

#### trades
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id / user_id / position_id | | |
| side | VARCHAR(6) | `buy` / `sell` |
| price / quantity | VARCHAR(32) | |
| trade_date | VARCHAR(10) | 卖出不可填未来日期 |
| source | VARCHAR(12) DEFAULT 'manual' | `manual` / `dca`（M4） |
| fee | VARCHAR(32) NULL | 申购费/赎回费（M5）；非基金、旧数据为 NULL |
| net_amount | VARCHAR(32) NULL | 买入=实付净额（qty×price），卖出=到账净额（毛额−赎回费）（M5） |
| KEY (user_id, trade_date), (position_id) | | |

> 流水是**事实来源**：删除任意流水后 `rebuildPositionFromTrades()` 会按剩余流水重放重算 quantity/cost（§6.2.4）。

#### dca_plans（M4）
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| id / user_id / position_id | | `UNIQUE (position_id)`：一个持仓至多一个计划 |
| amount | VARCHAR(32) | 每期扣费额（**毛额**，含费） |
| freq | VARCHAR(8) | `daily` / `weekly` / `monthly`；仅场外基金 |
| wday / mday | | weekly: 0(日)–6(六)；monthly: 1–28；互斥 |
| status | VARCHAR(8) | `active` / `paused` |
| start_date / last_billed_date | | 起始日；最近已扣期次（扣费游标） |

#### snapshots
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| code / snapshot_date / price | | `UNIQUE (code, snapshot_date)` → 写入天然幂等 |
| source | VARCHAR(32) | `close`（refresh 收盘快照）/ `backfill`（历史回填）/ `proxy:sh518880`（积存金代理历史） |

> 全用户共享、按 code 维度：既是行情缓存，也是规则引擎的历史序列来源（§6.1）。

#### advices
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| user_id / code / name / asset_type | | 组合级建议 code=`PORTFOLIO` |
| action | `sell` / `buy` / `watch` | |
| rule_id | VARCHAR(8) | G1…GD5（§6.6） |
| severity | `high` / `mid` / `info` | 前端显示 紧急/建议/知悉 |
| reason | VARCHAR(512) | 人读文案（含数字） |
| detail | JSON NULL | 机器读明细：阈值、金额、回撤、赎回费估算、趋势等 |
| advice_date | VARCHAR(10) | 当日建议按 (user, date) 重建 |

#### settings
| 字段 | 类型 | 说明 |
| --- | --- | --- |
| user_id UNIQUE | | 每用户一行 |
| data | JSON | `{ targetAllocation:{stock,fund,etf,gold}, targetGoldPct, global:{规则覆盖}, fee:{订阅率,赎回分档} }`（§5.3 sanitize 白名单） |

#### run_state（幂等/缓存中枢）
| key 模式 | value | 用途 |
| --- | --- | --- |
| `snap:{code}:{date}` | `"done"` | 每日收盘快照只写一次（多实例安全） |
| `dca:{planId}:{occDate}` | 扣款日 | 定投每期只扣一次（多实例安全） |
| `backfill:{code}` | 当日 | 该代码历史回填只做一次 |
| `advices:{userId}` | 当日 | 当日建议已生成标记 |
| `fundmeta2:{code}` | `{indexCode, holdings, qdii, cached_at}` | 基金指数挂钩/前十大重仓/QDII 标记，TTL 7 天（无有效内容 1 天） |

> ⚠️ `run_state` 目前**无清理任务**，随时间线性增长（§11-8）。

---

## 4. 行情层（quotes.mjs）

### 4.1 代码体系与归一化

| 资产 | 存储码 | 识别 | 备注 |
| --- | --- | --- | --- |
| 股票/ETF | `sh600519` / `sz000001` / `bj…` | `/^(sh|sz|bj)\d{6}$/` | 用户输 6 位数字自动按资产类型补前缀 |
| 场外基金 | `f000001` | `f` + 6 位 | 6 位数字无交易所命中时探测东财 |
| 积存金 | `SGE_AU9999`（GOLD_CODE） | 常量 | 用户输入 `gold` 归一化为此 |
| 海外指数 | `usNDX` / `hkHSI` | `/^(us|hk)[A-Z][A-Z0-9]{1,9}$/` | 仅白名单映射（NDX100→usNDX、HSI→hkHSI），QDII 估算用 |

`normalizeCode()`：去空格小写 → gold 特判 → 交易所码 → 基金码 → `sh/sz/bj+6位` 补前缀；失败返回 null（拒绝录入）。

### 4.2 数据源清单（全部服务端调用，8s 超时）

| 用途 | 源 | 关键点 |
| --- | --- | --- |
| A股/ETF 实时 | `qt.gtimg.cn/q=…` | **GBK** 编码；`~` 分隔取位：f[1]名 f[3]价 f[4]昨收 f[5]开 f[32]涨跌幅 f[30]时间 f[33/34]高低 |
| 日 K 历史（前复权） | `web.ifzq.gtimg.cn/…fqkline` | 回填 60 日历史、F5 基准（sh000300） |
| 积存金基准①（主源） | `hq.sinajs.cn/list=gds_AUTD` | 需 Referer 头；f[0]价 f[7]昨收；SGE Au99.99。**会对云厂商 IP 直接 403**（2026-11-30 阿里云杭州实测，见下方注意事项） |
| 积存金基准②（兜底） | `push2.eastmoney.com/api/qt/stock/get?secid=118.AU9999&fields=f43,f58,f59,f60,f86` | 东财·上金所黄金9999：`f43`现价 `f60`昨收（都按 `f59` 位小数放大，需除以 10^f59）、`f86` 时间戳、`f58` 名称。偶发连接重置 → **重试一次**，仍失败换 `push2delay.eastmoney.com`（延迟行情，同字段） |
| 银行积存金 | `api.jdjygold.com`（京东聚合） | 白名单：浙商/工商/民生/中信/广发/兴业；**招行无公开源**留 SGE；浙商约 24h 报价 |
| 基金净值历史 | `fundmobapi.eastmoney.com/FundMNHisNetList` | 实时「基金价」=最近 1–3 条净值（quoteTime=净值日期） |
| 基金名称/档案 | `fund.eastmoney.com/pingzhongdata`、`FundMNNBasicInformation` | 档案含风险指标、申赎状态、费率、QDII 判定 |
| 基金指数挂钩 | `FundMNNBasicInformation` | INDEXCODE + 交易所前缀；海外走 OVERSEAS_INDEX_MAP |
| 前十大重仓 | `FundMNInverstPosition` | 市场码 1/0=A、116=港、105-107=美；**估算只用 A 股**，展示用全市场 |
| 阶段涨幅 | `FundMNPeriodIncrease` | 近1周…成立来，含同类均值/沪深300 对照 |
| 代码搜索 | `smartbox.gtimg.cn/s3` | 只取 sh/sz/bj、排除指数；6 位数字未命中再探测东财 OTC |
| ETF 总份额（宽基资金流） | `query.sse.com.cn/commonQuery.do?sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L` | 上交所官方报表，需 `Referer: https://www.sse.com.cn/`；`STAT_DATE=YYYY-MM-DD` 取任意历史交易日；`TOT_VOL`=总份额（万份），`SEC_CODE/SEC_NAME/ETF_TYPE`；**深交所无等价历史接口**（§6.14） |
| 日线主源（K 线/趋势/回测） | `web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=<code>,day,,,N,qfq` | 腾讯前复权日线，最多 300+ 根；**失败重试一次，仍失败则回落新浪备源**（见下一行） |
| 日线备源（降级） | `quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=<code>&scale=240&ma=no&datalen=N` | 新浪**不复权**日线（≤1023 根，`volume` 单位=股）；仅在腾讯 kline 被限流（302/501）或返回空时启用。指标只用 MA/RSI/量比等**比值**，不复权只影响分红除权跳空，可接受（§11-5） |
| 指数/板块日线（趋势市与板块趋势） | 同「日线主源/备源」，3 指数 + 18 板块 ETF 代理各 280 根 | 3 个宽基指数（`sh000300`/`sh000001`/`sz399006`）+ 18 个行业主题 ETF 代理（半导体/医药/白酒/军工/券商/银行/新能源车/光伏/消费/科技/红利/有色/煤炭/地产/农业/医疗/黄金/中概互联），各 280 根 OHLCV；逐码 run_state 缓存 40 分钟（§6.16） |
| 分钟线主源（M15 实时看盘） | `quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData?symbol=<code>&scale=1\|5\|15\|30\|60&ma=no&datalen=N` | 与「日线备源」同一接口，**同一 URL 换个 `scale` 就是分钟线**；返回 `{day, open, high, low, close, volume, amount}`，`amount` 单位=元（日线接口没有成交额，分钟线有）；`datalen` ≤1023，看盘取 240 根；`Referer: https://finance.sina.com.cn/`（§6.18） |
| 分钟线备源（降级） | `web.ifzq.gtimg.cn/appstock/app/kline/mkline?param=<code>,m1\|m5\|m15\|m30\|m60,,N` | 腾讯分钟线，行格式 `[时间, 开, 收, 高, 低, 量]`（时间 `202611261335` 需归一成 `YYYY-MM-DD HH:mm`），**无成交额**；开发机实测该宿主返回 501（腾讯 WAF），故只做备源、新浪失败才回落（§6.18） |
| 看盘搜索（M15） | `smartbox.gtimg.cn/s3/?v=2&q=<中文>&t=all` | 与持仓录入同一个 smartbox，但**保留指数与场内基金**：`v_hint` 里 `GP-A`=股票、`ZS`=指数、`LOF`/`ETF`=场内基金、`KJ`=场外基金；`jj` 前缀转 `f012414` 形式。M12 的 `lookupSymbol` 明确拒绝中文、且丢掉 `zs`，所以看盘另开 `searchSymbols`（老接口行为不变）（§6.18） |
| 申万一级行业成分股（M14 行业宽度） | `vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?node=sw1_XXXXXX&num=100&page=N` | 31 个一级行业节点（`sw1_110000` 农林牧渔 … `sw1_770000` 美容护理），返回 `code/name/changepercent/amount/trade`；**`num` 上限 100 必须翻页**，单行业最多 8 页（机械设备 570 只）；`trade=0` 表示停牌**或北交所个股无行情**（实测 31 行业里约 300 只），一律标 `chg=null` 且不计入宽度分母；https 失败回落 http；另取一次 `qt.gtimg.cn` 上证快照确认交易日（§6.17） |

### 4.3 fetchRealtimeByCodes 路由

一次调用内并行分发：海外指数（逐个，失败容忍）→ 交易所码（单请求批量）→ 基金（逐只取 3 日净值，失败容忍）→ 黄金（SGE，如含）。返回 `{[code]: {name, price, prevClose, pct, quoteTime}}`。

### 4.4 银行金渠道

持仓 `overrides.gold_bank` 白名单银行 key；dashboard/today 用银行实时价**替换展示价**，接口失败自动回退 SGE；**快照与规则仍按 SGE 基准**，不受渠道影响（规则一致性优先于展示）。

### 4.5 失败策略总览

- 单上游失败：该码返回空 → 展示层按「实时价 → 最近快照 → 无数据」降级（§6.8 状态机）；
- 回填失败：不写 run_state，下次 refresh 重试；
- 建议重算中上游失败：对应规则静默跳过（如 F5 无基准数据）；
- 定投扣费中净值未发布：当期停等，下次触发再补（§6.4）。
- 行业宽度取数失败：只影响失败的那个行业（`ok:false`）；有效行业 <24 个时不写快照、继续服务旧快照（`cached:true`）；宽度整体不可用时 `action=market` 仍正常返回趋势市与板块趋势（`breadth.ok:false`，§6.17）。

---

## 5. API 设计

### 5.1 通用约定

- 路由：`/functions/v1/app?action=<name>`；GET=读，POST=写；其他方法 405。
- POST body：`application/json`，≤20,000 字节（服务端 1MB 兜底 413）。
- 用户身份：查询参数/请求体 `user_id`（UUID 正则校验）；**无鉴权**（§10）。
- 统一响应：`{ok:true,…}` 或 `{ok:false,error:<code>}`；DB 错误 → 503 + 错误码；未知异常 → 500 `internal_error`。
- 写操作返回落库结果的关键字段（如新 quantity/cost_price/fee/net_amount），便于前端展示与重试判断。

### 5.2 GET 接口

| action | 参数 | 返回要点 | 说明 |
| --- | --- | --- | --- |
| `users` | – | `users[]`（id,name,created_at） | 首页选人/建人 |
| `lookup` | `q`（1–10 位字母数字） | `results[]`（code,pureCode,name,kind） | 代码搜索，≤10 条 |
| `holdings` | `code=f…` | 前十大重仓（A/港/美）+披露日 | 公开数据，免 user_id；只读不落库 |
| `fundinfo` | `code=f…` | 档案+阶段涨幅+重仓 | 两路上游 allSettled，重仓失败不阻塞 |
| `history` | `code`,`days`≤120（默认 60） | 快照序列升序 | 公开历史，免 user_id |
| `dashboard` | `user_id` | 持仓视图+总额+当日盈亏+最新建议+估算+定投+费率 | **先惰性扣定投（try/catch 不阻塞展示）**，再组装（§6.7） |
| `today` | `user_id` | 今日收益分组（M6，§6.8） | **纯只读**：不落库、不重算建议、不扣定投 |
| `trades` | `user_id` | 流水（倒序）+持仓名 | |
| `dcas` | `user_id` | 定投计划+freq_label+持仓名/码 | |
| `settings` | `user_id` | `settings.data` | |
| `etfflow`（M11） | `days`≤20（默认 6） | 宽基族净申赎/规模/流入率/族内 ETF 明细 + 近 N 日逐日序列 + 连续天数 | **公开市场指标，免 user_id**；上交所份额 × 东财净值，三级缓存（§6.14） |
| `market`（M13/M14） | – | `regime`（趋势市四档/分数/闸门）+ `indices[]` + `sectors[]`（18 板块趋势/拐点 + **`bw` 行业宽度小标**）+ `benchmark` + `universe` + **`breadth`**（申万一级 31 行业宽度：`market` 汇总 / `industries[]` / `sector_bw` / `hist`） | **公开市场指标，免 user_id**；趋势快照 10 分钟 + 宽度快照 15 分钟，两者并行取（§6.16 / §6.17） |
| `watch`（M15） | `code`（须带 sh/sz/bj 前缀，默认 `sh000001`）、`scale`∈{1,5,15,30,60,240}（默认 5） | `name` + `quote`（实时快照）+ `candles[]`（240 根 OHLCV）+ `ma`（5/10/20 三条，与 candles 等长）+ `swing`（当前周期波段拐点 `points[]` + 阈值 + 免责声明）+ `forecast`（1/5/10 分钟三档：`dir/dirLabel/score/probUp/votes[]` + `levels` 支撑压力 + `indicators` 指标快照 + `overall` + `disclaimer`）+ `market`（盘中/已收盘 + `as_of`）+ `sources`（数据源标记） | **公开行情，免 user_id**；一条请求并行取「目标周期分钟线 + 1 分钟 + 5 分钟 + 日线 + 实时快照」；盘中缓存 15 秒、收盘后 5 分钟（§6.18） |
| `watchsearch`（M15） | `q`（可空，支持中文） | `results[]`（`code/name/kind/note`），预置指数 + 18 板块 ETF 代理 + smartbox 个股/ETF/指数，按 code 去重 | **免 user_id**；上游失败时退化成只返回本地预置清单（§6.18） |
| `opportunities`（M20） | `scope`=`pool`\|`mine`（默认 pool）+ `user_id` | `env`（大盘闸门/宽度/最挤行业/一句人话）+ `types[]`（五类口径）+ `items[]`（观察价/支撑/压力/失效价/盈亏比/理由/失效条件/历史胜率/指标）+ `counts` + `pool`（候选/评估/取数失败）+ `note` | 「精选池」= 4 宽基 ETF + 18 行业 ETF 代理（去重 22 只）；「我的自选」= 持仓 stock/etf ∪ 自选（≤30）；进程内 60 秒缓存（只缓存精选池）、日线复用 20 分钟缓存（§6.24） |

### 5.3 POST 接口

| action | 必填 | 关键校验与行为 |
| --- | --- | --- |
| `create_user` | `name`（1–20） | 同名幂等返回 `existed:true` |
| `refresh` | – | 全码实时 → 收盘后写快照（幂等）→ 扣定投 → **重算当日建议** |
| `add_position` | `asset_type, code, quantity, cost_price, opened_date` | 代码归一化；名称缺省解析上游；重复 409；**基金首笔成本含申购费**（默认 0.15%，可被 settings 覆盖），并写首条 buy 流水（含 fee/net） |
| `update_position` | `id` + 任意 patch | 仅允许 stock↔etf 改类型；`gold_bank` 白名单（`""`=回 SGE）；`overrides` 走 sanitize；空 patch 400 |
| `delete_position` | `id` | 级联删流水；**注意：不处理其 dca_plans**（孤儿计划被扣费循环跳过，§11-6） |
| `add_trade` | `position_id, side, price, quantity, trade_date` | 卖出不可超持仓/不可未来；基金按 FIFO 估赎回费（§6.3）；更新 quantity/cost |
| `add_dca` | `position_id, amount, freq, start_date≤今日` | 仅基金；一持仓一计划（409）；weekly 需 wday 0–6，monthly 需 mday 1–28；创建后立即试扣 |
| `update_dca` | `id` | 可改 amount/freq 字段/status/start_date（允许未来 30 天）；恢复 active 立即试扣 |
| `delete_dca` | `id` | 计划删除后**已生成流水保留**（改历史请删流水） |
| `delete_trade` | `id` | 删流水 → **重放剩余流水重算** quantity/cost 并返回 |
| `set_settings` | `data` | 白名单 sanitize 后整存（§5.4，M12 起含 `watchlist` ≤20 只场内代码） |

### 5.4 输入净化（sanitize）

- `sanitizeSettings(data)`：只保留 `targetAllocation`（四资产类型，有限数）、`targetGoldPct`、`global`（规则 map）、`fee`（费率）、`watchlist`（M12：≤20 条 `{code: /^(sh\|sz\|bj)\d{6}$/，name ≤24 字}`）。
- `sanitizeRuleMap`：键白名单 `^(G|S|F|E|GD)\d$|^G\d+$`，≤10 条；值只保留有限数字与 `ladder`（≤6 个数）；`FEE` 键单独走费率净化。
- `sanitizeFeeCfg`：`subscribePct` ∈ [0,2]；`tiers` ≤6 档，每档 `{maxDays: int>0|null, pct ∈ [0,5]}`。
- 前端另校验目标配置占比合计 = 100%（未设置类别须全部留空）。

### 5.5 错误码速查（节选）

`invalid_name / invalid_code / invalid_amount / invalid_date / invalid_user_id / invalid_asset_type / invalid_id / invalid_trade / invalid_freq / invalid_wday / invalid_mday / invalid_start_date / invalid_status / invalid_gold_bank / invalid_content_type / invalid_body`、
`not_found`(404/400)、`duplicate_code`(409)、`duplicate_plan`(409)、`sell_exceeds_position`、`asset_type_locked`、`fund_only`、`name_unresolved`、`empty_patch`、`method_not_allowed`(405)、`db_*`(503)、`internal_error`(500)、`holdings_unavailable / fundinfo_unavailable`（上游失败，非错误态，前端降级展示）。

完整中文文案映射见前端 bundle（如 `duplicate_plan`→「该基金已有定投计划请直接修改现有计划」）。

---

## 6. 核心业务逻辑

### 6.1 快照与历史回填

**收盘快照**（`refresh` 中）：仅交易日、到达截止时刻后（§6.9），对每只取得实时价的码写 `snapshots`（source=`close`），以 `run_state snap:{code}:{date}` 保证每码每日一次。**基金快照日期取净值日期**（quoteTime，可能滞后于自然日），其余取当日。

**回填**（规则需要 ≥60 日历史时）：某码快照 <40 条且无 `backfill:{code}` 标记时：
- 股票/ETF：拉 60 日前复权 K 线；
- 基金：拉 60 日净值；
- 积存金：无免费日线 → 用黄金 ETF `sh518880` K 线**按当前价/末值比例缩放**（source=`proxy:sh518880`，近似）。

回填后重读历史供规则使用；上游失败不标记，下次重试。

### 6.2 交易与成本模型

#### 6.2.1 成本价（加权平均，含费口径）
- 非基金买入：`newCost = (qty·cost + n·p)/(qty+n)`；
- 基金买入：`newCost = (qty·cost + 净额 + 申购费)/(qty+n)`；
- 基金建仓（add_position）：`costStored = 录入价 × (1 + 申购费率)`，首笔流水 fee/net 同步记录；
- 卖出：数量减、成本不变。

> 口径说明：**申购费进成本**（买入侧真实成本），赎回费不摊入成本（卖出侧现金流出，体现在到账净额）。历史持仓成本不追溯补费，重算需删流水重录（README 已注明）。

#### 6.2.2 FIFO 批次
`buildBuyLots()`：按日期升序重放 buy/sell，维护剩余买入批次队列（卖出按先进先出消耗批次）。

#### 6.2.3 赎回费（design 10.2/10.3）
`sellFeeEstimate(lots, qty, nav, cfg, sellDate)`：对 FIFO 消耗的每批 `fee += 数量 × nav × 持有期档费率%`；
费率档 `redeemRatePct`：首个满足 `days < maxDays` 的档（`maxDays:null` 表无上限）。
默认档：`<7天 1.5%（惩罚）/ <365天 0.5% / <730天 0.25% / 之后 0%`；申购率默认 0.15%。
生效优先级：`DEFAULT_FEE ← settings.fee ← position.overrides.FEE`（subscribePct 逐字段、tiers 整体取第一个非空）。

#### 6.2.4 重放重算
`rebuildPositionFromTrades()`：删流水后按剩余流水升序重放，`paid = q·p + (fee||0)` 加权平均得 cost，卖出只减数量。删除操作因此是**可逆校正**手段。

### 6.3 定投（M4，design 9.1 惰性扣费）

**触发点**：`dashboard`（GET，try/catch 不阻塞）、`refresh`、`add_dca`、`update_dca(恢复/修改后)`。无定时器。

`billDcaPlans(userId, today)` 对每个 active 计划：
1. 游标 = `last_billed_date+1` 或 `start_date`；
2. 循环（单次触发 ≤40 期）：取下一发生日 `occ`（daily=仅工作日，weekly=指定星期，monthly=指定日）；
3. `occ > today` 停止；
4. 幂等：`run_state dca:{plan}:{occ}` 已存在则跳过（**人工校正通道**：删除该 key 可重扣）；
5. 扣款日 = `nextWeekday(occ)`（周末顺延周一）；未到期停止；
6. 净值 = `[occ, occ+12]` 内首个有效快照；**未发布则停等**（假期/晚间发布场景，下次触发补齐）；
7. 入账：扣费额为**毛额** `A`：`净额 = A/(1+r)`，`份额 = round2(净额/净值)`，`费 = round2(A−净额)`；
   写流水（`source:"dca"`, fee, net_amount=份额×净值），更新持仓（成本含毛额 A），写幂等键与 `last_billed_date`。

**计划约束**：仅场外基金；一持仓一计划；`amount`>0；start_date：创建时 ≤今日，更新时 ≤今日+30 天。

### 6.4 盘中估算（design 9.3，仅展示）

`buildEstimates(fundCodes, latestNav)`：
1. `fundMeta(code)`：指数挂钩（东财 INDEXCODE）→ 有则按**指数当日涨跌幅**估算（QDII/海外指数标记 basis=`overseas`）；无挂钩 → 季报**前十大 A 股重仓**加权（覆盖 <20% 不估，basis=`holdings` 显示「粗估」+覆盖率）。元数据缓存 7 天（`fundmeta2:`，无有效内容 1 天重试）。
2. `估值 = 最新净值 × (1 + 加权涨跌幅/100)`。

**使用限制**：
- `dashboard`：仅交易日 9:30–15:00 计算；
- `today`：开盘起、且当日净值未发布（navDate ≠ anchor）的基金；
- **永不**参与建议、扣费、快照。
- 官方估值接口被监管下线是自建此机制的原因（quotes.mjs 注释）。

### 6.5 时间模型（全部中国时区）

| 常量 | 值 | 用途 |
| --- | --- | --- |
| `cnParts()` | UTC+8 推导 today/minutes/weekday | 全系统日期口径 |
| `isTradingDay` | 周一~周五 | ⚠️ **不含节假日表**（§11-4） |
| `CUTOFF` | 交易所 15:05 / 黄金 20:30 / 基金 20:30 | 收盘快照写入门槛 |
| `SESSION` | 9:30–15:00 | 基金估算窗口 |
| goldSession | 9:00–20:30 | 今日页黄金实时判定 |

### 6.6 规则引擎（rules.mjs，纯函数）

#### 6.6.1 结构

- 五组规则：`G` 组合级 / `S` 股票 / `F` 场外基金 / `E` 场内ETF / `GD` 黄金；
- 输入 `evaluatePosition(ctx)`：持仓、实时/快照价、升序历史（≤65 日）、组合总市值、settings、基准指数（sh000300 60 日，仅当有基金持仓时拉取）、定投信息、FIFO 批次（基金）；
- 组合级 `evaluateAllocation(rows, settings)`：G1 再平衡（需用户设置 `targetAllocation`）；
- 每条建议携带 `rule_id + severity + reason（含数字）+ detail（机器读明细）`，前端按 rule_id 显示中文规则名。

#### 6.6.2 阈值三级覆盖

`thresholdsFor(rule) = DEFAULT_THRESHOLDS[rule] ← settings.global[rule] ← position.overrides[rule]`（浅合并）。

#### 6.6.3 规则全表（默认阈值）

| 规则 | 名称 | 触发条件 | 动作/级别 | 参考金额 |
| --- | --- | --- | --- | --- |
| G1 | 再平衡 | 某资产实际占比偏离 `targetAllocation` ≥ 5pp | buy/sell · mid | 差额（基金侧附「可提高定投金额」） |
| G2 | 集中度 | 单持仓占比 ≥ 25% | sell · mid | 超出上限部分（按 95% 上限留缓冲） |
| S1 | 止损 | 浮亏 ≤ −10% | sell · **high** | 50% 仓位 |
| S2 | 止盈 | 浮盈 ≥ +20%（<40% 档） | sell · mid | 1/3 |
| S3 | 阶梯止盈 | 浮盈 ≥ 40%（ladder [20,40,60] 第 2 档起） | sell · mid | 1/3 |
| S4 | 回撤卖出 | 有正收益且自**开仓以来高点**回撤 ≥ 8% | sell · mid | 1/3 |
| F1 | 阶梯补仓 | 净值较 60 日高点回撤达 −10/−20/−30% 档 | buy · mid | 单笔默认 ¥1000（`F1.trancheAmount` 可覆盖）；有定投则提示并入 |
| F2 | 基金止盈 | 浮盈 ≥ +15% | sell · mid | 1/3（**附 FIFO 赎回费估算**） |
| F3 | 回撤兑现 | 有正收益且收益率自高点回撤 ≥ 8% | sell · mid | 1/3（附赎回费估算） |
| F5 | 跑输基准 | 近 60 日跑输沪深300 ≥ 5pp | watch · info | –（提示考虑转换，不硬止损） |
| E1 | 网格 | 60 日区间分 5 档，处最低档/最高档 | buy/sell · mid | 1 档 = 市值/5 |
| E2 | ETF止盈 | 浮盈 ≥ +20% | sell · mid | 1/3 |
| E3 | ETF回撤 | 自开仓高点回撤 ≥ 10% | sell · mid | 1/3 |
| GD1 | 黄金配置 | 黄金占比偏离目标（`overrides.GD1.targetPct ← settings.targetGoldPct ← 12%`）≥ 5pp | buy/sell · mid | 差额 |
| GD2 | 超买观察 | 价 ≥ MA20 × 1.05 | watch · info | 不追高、可持有 |
| GD3 | 配置区间 | 价 ≤ MA20 × 0.95 | buy · mid | 分 3 批，单笔 1/3 |
| GD4 | 单日急变 | \|日涨跌\| ≥ 3% | watch · **high** | 次日再决策 |
| GD5 | 定投节奏 | 处 GD3 区间且 ≥20 日未买入（`lastBuyDate`） | buy · info | 提示临时提高定投 |

辅助：`S5 均线趋势`（MA20 位置+斜率）不单独立条，**附加**到当日股票类建议的 `detail.trend`。
基金卖出类建议自动追加：`按持有期 FIFO 预计赎回费 ¥x（约 y%），到手约 ¥z`（`detail.redeemFee/redeemNet`）。

「开仓以来高点/回撤」以 `opened_date` 为窗口起点；历史不足时退化为 max(成本,现价)。

### 6.7 建议重算（regenerateAdvices）

仅由 `refresh`（POST）触发：
1. 并行载入 positions/settings/trades/dca_plans；
2. 每码 `loadHistory` + `backfillIfNeeded`；有基金持仓时拉 sh000300 基准；
3. 每持仓：`realtime ?? 最近快照` 定市值，市值 ≤0 剔除；`evaluatePosition`（基金附 feeCfg + buyLots + 定投信息）；
4. `evaluateAllocation` 追加组合级 G1；
5. **删除当日全部建议 → 逐条插入** → 写 `advices:{userId}=today`。

`dashboard` 只读展示 `advice_date` 最新一天的建议；从未 refresh 过则 `advices:[]`、`advice_date:null`。
⚠️ 删-插非事务（§11-3）。

### 6.8 今日收益 Tab（M6，design 11）

**定位**：只读聚合视图。不落库、不重算建议、不扣定投（与 dashboard 的关键区别之一）。

**anchor**：交易日=今日；非交易日=最近一个周五（只回退周末，不处理节假日）。

**每行状态机**（决定计入与否、展示样式）：

| status | 条件 | 计入合计 |
| --- | --- | --- |
| `realtime` | 场内：盘中 9:30–15:00；黄金：9:00–20:30 或银行当日报价 | ✅ 按实时价 |
| `closed` | 同上但非盘中（已收盘） | ✅ 按最新价 |
| `confirmed` | 基金当日净值已发布（navDate = anchor） | ✅ 按净值日涨跌 |
| `estimate` | 基金净值未发布且有盘中估值 | ✅ 按估值（basis 显示 估/粗估+覆盖率） |
| `pending` | 基金净值未发布且无估值（含 QDII 次日报送） | ❌ 灰显，显示**最近已发布日**涨跌 |
| `none` | 无任何价格 | ❌ |

**价格降级链**：银行金实时价（若 overrides.gold_bank）→ `fetchRealtimeByCodes`（含基金 3 日净值）→ 最近两条快照（price/prevClose 推算 pct，`fromSnapshot` 标记）。

**输出结构**：
```
{ anchor_date, anchor_is_today, in_session,
  total: {amount, pct},                       // 各组合计（排除 pending/none）
  groups: [{ type, label,                     // 顺序: fund/etf/gold/stock → 场外基金/场内ETF/积存金/股票
             subtotal: {amount, pct, live_amt, confirmed_amt, estimate_amt},
             pending_count, none_count,
             rows: [{code,name,status,price,prev_close,day_pct,day_amount,
                     market_value,ref_date,basis,cost_price,quantity,
                     pnl_pct,pnl_amount,days_held,advice, bank, is_qdii}]}] }
```
- `advice`：该代码**最近一条**建议（任意日期），供详情抽屉展示；
- `bank`：银行渠道展示名；渠道失败显示「SGE基准(渠道暂不可用)」；
- `is_qdii`：基金 QDII 标记（净值多为次日发布，「待更新」属正常，前端文案提示）。

**口径提示**（前端固定文案）：当日收益为**毛额**，未计赎回费；估算仅供参考非买卖依据。

### 6.9 M6.1 口径修订（2026-10-12）

对账差异修复，全部向后兼容（响应字段无增删）：

1. **今日盈亏对齐券商口径**（dashboard `day_pnl` + today 行 `day_amount`，仅场内资产）：
   `(现价−昨收)×昨日持有 + (现价−今日买入均价)×今日买入 − 今日买入佣金 + (今日卖出均价−昨收)×今日卖出`。
   昨日持有 = 当前量 + 今日卖出 − 今日买入。之前对不上账的根因：整仓都按昨收算，当日加仓份额的（加仓价−昨收）差额被放大到全天持仓（昊 sz159971 差 ~80 元即此）。
2. **场内佣金**：`add_position`/`add_trade` 接受可选 `fee`（非基金资产）；买入佣金摊入成本（与券商一致），卖出佣金只扣到账额。基金费率仍自动计算、忽略手工输入。前端已接上佣金输入框（见 §6.11），无效值由后端 `invalid_fee` 400 拒绝并提示。
3. **成本精度 4→8 位**（add_position/add_trade/账本重放/定投扣费 4 处）：消除两位用户加仓后成本被 toFixed(4) 截断的分位差。
4. **场内代码误录为 fund**（如 sz161217 国投资源 LOF）：today Tab 按 `isExchangeCode` 判定 → 归入场内组、走实时/收盘状态机，不再永远「待更新」。
   注：实际用户案例中该 LOF 为**场外申购**（923.27 份带小数），最终按数据层修正——持仓代码改录为 `f161217` 走净值口径（弃场内价快照、回填 90 天净值历史、fundmeta3 绑定 sh000961 中证资源指数实时估算）；本条代码路径保留给真正持有场内份额的场景。
5. **联接基金估算**：东财持仓 API 顶层 `ETFCODE/ETFSHORTNAME` 给出目标 ETF（quotes.mjs `fetchFundTargetEtf`）；估算基准优先级 = 指数 → 目标 ETF → 前十大粗估。run_state 缓存 key 升级 `fundmeta2:` → `fundmeta3:`（多 etfCode 字段；useful 判定含 etfCode）。
6. **hkHSTECH 入海外指数白名单**（已实测）；东财 INDEXCODE=HSTECH 的基金可估。
7. **粗估覆盖门槛 20% → 15%**（`EST_MIN_COVERAGE`）：f002834（19.2%）纳入；债基/低仓位仍不估。
8. **QDII 指数联接兜底**：目标 ETF 不在 A 股行情源时，按名称关键词（恒生科技/纳指100/恒生指数）映射已验证的海外指数；仅对 ftype 为「指数型」的基金生效，主动基金不受影响。
9. **delete_position 级联清理 dca_plans**（残留计划会一直挂在列表里）。

### 6.10 基金买卖自动净值（M6.2，design 10.4）

**动机**：场外基金申购/赎回按净值成交，15:00 截止决定用哪天净值；用户补录时不想手查净值。

**语义**（仅 `asset_type=fund` 的 add_trade）：

- **触发**：`price` 留空或 `0` → 自动净值模式；填了正常价格 → 完全走原手动路径（向后兼容）。
  前端价格框留空即**显式提交空值**（不再代填当前净值），故 UI 与 API 口径一致；场内留空则按钮禁用并提示填实际成交价。

**金额式买入（M6.4）**：申购时只知投入金额、不知份额 → 份额栏填「1000元」/「¥1000」
（前端 `quantity` 原样透传，无数字校验），或 API 直传 `amount` 且份额留空。
折算口径与定投计费一致（billDcaPlans）：净申购金额 = 金额/(1+申购费率)，份额 = round(净额/净值, 2)，
申购费 = 金额−净额，成本按投入总金额摊入。净值已出 → 立即折算入账；未出 → 待补单
（quantity='0'，net_amount=已知金额），补齐器按 `kind:'amount'` 队列条目折算回填。
仅限基金买入；卖出与场内资产带「元」标记 → invalid_trade。
- **确认净值日 navDate**（`navDateFor`）：`after_close:true`（API 参数，3 点后）→ `nextWeekday(tradeDate)`；
  未提供时——当天单按**录入钟点**推断（≥15:00 视为 3 点后）；历史单默认 3 点前（3 点后的直接录下一交易日=确认日）。
- **净值已公布** → 按 navDate 立即入账：trade_date 存 navDate（确认日），申购费/赎回费照旧自动计算，持仓照旧更新；
  响应 `{ok, nav_date, pending:false}`。
- **未公布**（约 20:30 前或节假日）→ 记**待补单**：trades 落库 `source:'navwait'`、price='0'，**持仓不动**；
  待补队列写 run_state `navwait:{userId}`（数组 {tradeId, navDate,…}）；响应 `{ok, pending:true, nav_date}`。
- **补齐器 `resolvePendingNavTrades`**：dashboard/refresh 每次触发。按 navDate 升序逐条：查净值（东财）
  → 回填 price/fee/net、trade_date=navDate、source→'manual'，并按 side 更新持仓（买：加权成本含费；卖：FIFO 赎回费）。
  未公布继续保留，删除自愈（trade 不存在即出队）。

**隔离约定**：`source='navwait'` 的流水**不参与** FIFO lots（buildBuyLots 输入过滤）、账本重放（rebuildPositionFromTrades）、
建议引擎（regenerateAdvices 的 posTrades）、今日盈亏分段（dayPnlOf 跳过 price≤0）——防止 0 价污染成本与费率档。

**边界**：navDate 顺延跳过周末与法定休市日（M6.3 交易日历）；待补卖出若与后续持仓冲突会一直重试（显示价 0），可删除重录。

### 6.11 交易录入 UI 接线（M6.1/M6.2/M6.4 前端，2026-10-12）

后端能力自 2026-10-12 起在 `frontend/src/views/Positions.tsx` 全部可达，无 DDL、无后端改动：

1. **金额式申购（M6.4）**：基金买入弹窗默认「按金额（申购 ¥）」，与「按份额（确认份数）」并列可切；
   金额模式提交 `{quantity:"", amount}`（后端 amountMode），价格框隐藏（净值由确认日决定），
   实时预览「申购费 ¥x（0.15%）、净申购 ¥y、按净值 z 约可折 n 份」。响应含 `shares_added` 时提示实际折算份额。
2. **自动净值（M6.2）**：基金价格框留空即提交空值（旧实现会代填当前净值，已移除），框标签写明「留空=按确认日净值」；
   净值路径下额外提供「这是 15:00 之后下的单」勾选 → `body.after_close:true`，用于把确认日顺延到下一交易日；
   弹窗内固定说明 15:00 截止 / 20:30 公布 / 待确认自动补齐三段语义。
   **场内（股票/ETF/积存金）保持原代填口径**：价格留空仍按当前现价提交（后端对空价返回 `invalid_trade`），
   仅在界面上明示「留空 → 按现价 X 入账，与实际成交价不同请手动填」，避免录入摩擦（2026-10-12 用户决定）。
3. **场内佣金（M6.1）**：`AddForm`（非基金）与 `TradeForm`（非基金）各有「佣金（元，可选）」框，
   有值才带 `body.fee`；买入预览含费成本、卖出预览到手额；`invalid_fee` 已进 `src/api.ts` MESSAGES 中文提示。
4. **待补单渲染**：`describeTrade()` 统一处理 `source==='navwait'`——金额式显示「申购 ¥1,000 · 份额待折算」、
   份额式显示「买入 300 份 · 净值待确认」，并加「待确认净值」徽标；删除确认弹窗同文案 + 「该期不再自动补齐入账」提示。
   此前这类行显示为「买入 0 @ 0」。
5. **流水即时刷新**：删除流水/删除持仓后 `tradesTick` 触发重取（原依赖数组不含删除动作，删掉的行会残留在界面上）。

回归：`scripts/m6-trade-e2e.mjs`（47 项，含金额式/份额式同净值交叉校验、待补单幂等与出队、佣金入成本、
`invalid_fee`/场内必填价拒绝）；与 `m5-e2e`(22) + `m6-e2e`(83) 合计 152 项全绿。
待补路径用「下一个周六」下单，确认日落在未来交易日，故净值是否已公布不影响断言。

---

### 6.12 基金「3 点前 / 3 点后」分档与「哪天能看到收益」（M9，2026-10-12 用户提出）

用户诉求原话：「场外基金分三点前和三点后，三点前是第二天就能看收益，三点后第三天才能看，
再增加输入买入金额，后续最新净值出来后，自动填入」。其中**金额式录入 + 净值公布后自动折算**已由
§6.10（M6.2 自动净值）/§6.11（M6.4 前端金额切换）覆盖并上线，本节补的是**分档录入的显式化**与
**「预计哪天可见收益」的可感知性**——界面上原先只有一个 15:00 勾选框和一句抽象说明，
下单前看不到具体日期，事后也不知道待确认单哪天会自动入账。

1. **口径（沿用后端 `navDateFor`，不新增资金规则）**
   - 3 点前（交易日 15:00 前下单）：确认净值日 = **当日**；净值当晚 20:30 前后公布 → **次日起可见这笔收益**（可见日 = 确认日 + 1 个自然日）。
   - 3 点后（>15:00、周末、节假日）：确认净值日 = **下一交易日**；该交易日当晚公布 → 相对下单日是**第三天可见**。
   - QDII / 海外标的：净值发布通常再晚一天（与 M7「QDII 净值约 T+2 公布」同口径）→ 可见日 = 确认日 + 2 个自然日。
   - 卖出/赎回同样按 15:00 分档确认份额；**赎回资金到账不预测**（各销售机构 T+1～T+4 不一），文案只标「到账另计」。
   - 界面一律显示**具体日期**（「10-14 起可见收益」），不写"第二天/第三天"，避免自然日与交易日混淆。

2. **录入弹窗（`frontend/src/views/Positions.tsx` · `TradeForm`）**
   - 净值路径（`byNav`）下把单个「这是 15:00 之后下的单」勾选换成**分段控件「3 点前 / 3 点后」**；
     默认自动判定：交易日期=今天且已过 15:00 → 3 点后，其余（含补录历史单）→ 3 点前；
     用户改动等价于现有 `body.after_close`，**后端入账语义不变**。
   - 控件下实时回显一行：`确认净值日 10-13（周一）· 当晚约 20:30 公布 · 10-14 起可见收益`，
     QDII 追加 `· QDII 通常再晚一天（10-15）`；交易日期为非交易日时灰字提示 `该日非交易日，按下一交易日 10-13 净值入账`。
   - 提交成功 toast 从「已记为待确认单（确认日 X）」升级为「已记为待确认单：X 日出净值，Y 日起自动折算份额并计入收益」。

3. **数据侧把「哪天自动入账」露出来（无 DDL）**
   - `add_trade` 净值未公布分支响应新增 `publish_date`；`navwait` 队列项（`run_state` JSON）同步存 `publishDate`，折算完成后照旧出队。
   - `trades` 接口对 `source="navwait"` 的行补出 `nav_date` / `publish_date`（关联 `run_state` 队列，**不加表列**）；
     持仓页「待确认净值」徽标副文案显示「预计 Y 日自动入账」。
   - `today` 接口 pending 基金行新增 `visible_date`，前端「待更新」副文案升级为「预计 Y 日可见」。

4. **日期推算放后端（单一口径，用户 2026-10-12 选定）**
   休市表（M6.3 `MARKET_HOLIDAYS` 2025–2027）在后端，前端不复制节假日以免双口径漂移。
   新增公开只读 `action=navdates&date=&after_close=&qdii=&code=`
   → `{trade_date, is_trading_day, after_close, nav_date, deferred, publish_date, qdii}`，
   放在 `holdings`/`fundinfo` 同一区（纯日历推算 + 至多一次基金档案查询、不落库、不读用户数据）；弹窗改日期/改分档时防抖调用一次。
   `code` 收持仓的 `f` 前缀代码（与 `positions.code` 同形，前端直接透传 `position.code`）：未显式传 `qdii` 时由后端 `fundMeta` 判定，
   取不到档案按国内口径（+1）；非 `f` 前缀视为未提供。`date` 需在 [今日−3年, 今日+1年] 且能被 `Date.parse` 解析，否则 400 `invalid_date`。
   金额式买入已是基金默认档位（§6.11-1），本节不改，只在其下补日期回显。

5. **验收（已执行，2026-10-12）**
   扩 `scripts/m6-trade-e2e.mjs` 至 **74 条断言**（+27）：`navdates` 的交易日 3 点前 / 3 点后 / 周六 / QDII / 缺省分档 /
   伪日期与超窗口 400 / `code` 自动判 QDII 与裸代码不查档案；`add_trade` 同日期两档 `nav_date` 不同且清理后持仓回原值、
   金额式周末单响应含 `publish_date`；`trades` 的 navwait 行带 `nav_date/publish_date` 且普通行不掺；
   `today` 用一只净值滞后的 QDII 基金单独验证 `visible_date` 与 `navdates` 同口径。
   m5 22 条、m6 今日 83 条同-server 复跑全绿（179/179，:8011 memory 库，不写真实数据）。
   浏览器本地验收（新建测试用户「分档验收」）：默认按当下钟点选中「3 点后」；切「3 点前」回显由
   `10-13（周二）·10-14 起可见（QDII）` 变 `10-12（周一）·10-14 起可见`；交易日期改 2026-10-17（周六）提示
   「该日非交易日，按下一交易日」并回显 `10-19（周一）·10-20 起可见`；提交 ¥300 金额式申购后流水徽标为
   「预计 10-20 自动入账 · 申购 ¥300 · 份额待折算」，持仓份额/成本未变；场内 ETF 弹窗无分档控件、佣金栏仍在；
   今日页 QDII 行副文案「收益截至 10-09 · QDII 净值约 T+2 公布 · 预计 10-14 可见」。线上仍只做只读验收。

**不在本节范围**：定投（`dca_plans`）自动补记的确认日口径不动（支付宝扣款时点由用户侧决定，M4 起按当日净值补记）；
赎回到账时间、QDII 汇率影响、C 类费率校正（见 §11）均不改。
（注：定投这一条在次日被 §6.13/M10 推翻——用户 2026-10-12 选定了「统一成手动单口径」，见下节。）

### 6.13 定投扣款即时进流水 + 待确认自动折算（M10，2026-10-12 用户提出「帮我把定投的也加入交易流水中」）

**实测根因**（线上昊 4 笔每日定投 `last_billed_date` 全为 `null`、`trades` 里 `source="dca"` **0 条**；
本地 :8011 复现 `refresh` 返回 `dca_billed: 0`，快照里明明已有 10-12 的净值）：
`billDcaPlans` 有三个问题——
①**必须等净值落库才写流水**：`if (!nav) break;` / `if (billDate > today) break;`，扣完当天流水里什么都看不到
（QDII 净值滞后 2 天，要等更久），与 §6.12 手动手「先记待确认单、净值出来自动折算」的体验割裂；
②**日期与净值错开一天**：`billDate = nextTradingDay(occ)` 对"扣款日本身就是交易日"的情况也 +1，
而净值取的是 `snapshot_date >= occ` 的第一条（= T 日净值）→ 流水日期记 T+1、钱按 T 的净值折，两者不一致；
③用 `break` 而不是跳过：一个计划里碰到"净值还没出"就停止追赶该计划后续所有扣款日。

**口径（用户 2026-10-12 AskUserQuestion 选定 A：统一成手动单口径）**
- 扣款日 T 是交易日 → 确认净值日 = **T**、流水日期 = **T**（等价于手动的「3 点前」档，不引入扣款时点概念）；
  扣款日是非交易日 → 顺延**下一交易日**，净值与流水日期都用那一天。即 `navDate = isTradingDayOf(occ) ? occ : nextTradingDay(occ)`，
  **不再用 `nextTradingDay(occ)`**。
- 份额/费用算法不动：毛额扣款、净申购 = 金额 /(1+申购费率)、份额 = 净申购 /确认日净值、成本按投入总额摊入（与 §10.4 金额式同源）。
- 取数改走**精确日期**：定投补记按 code 一次性取回净值窗口（`navHistoryOf` → `fetchFundNavHistory(code, 60)`）建 `date→nav` 映射，
  每个 code 每次触发只打一次上游；`fetchNavOnDate` 也改为共用这条 60 日窗口（原 15 条只够回溯两周，见下方「实测发现的回归」）。
- 历史行不回填（当前 `source="dca"` 实际 0 条，无对账风险）；今后行的 `trade_date` 比旧口径少一天，
  会让 FIFO 持有天数差一档（<7 天惩罚费判定），属预期内。

**数据侧改动（无 DDL，复用 M6.2/M9 的 navwait 机器）**
1. `billDcaPlans` 每个到期 occurrence（`navDate <= today`）：
   - 净值已到 → 照旧立即写 `source="dca"` 行（但 `trade_date = navDate`），写 `run_state dca:{planId}:{occ}`；
   - 净值未到 → **写一条 `source="navwait"` 占位行**（`side=buy, price="0", quantity="0", net_amount=扣款额, trade_date=occ`）并入队
     `{tradeId, positionId, side:"buy", kind:"amount", amount, navDate, publishDate: publishDateFor(navDate, qdii), pureCode,
     origin:"dca", planId, occ}`；不再 `break`，继续下一个扣款日。
   - 两种情况都把 `last_billed_date` 推进到 `occ`（钱确实扣了，游标必须走）；
     待确认期间的重复建行靠 **队列项自带的 `(planId, occ)`** 去重（读队列时建 `queuedKeys` 集合），**不新增 run_state 键**；
     窗口覆盖不到的更早扣款日（比最近 60 个交易日还早）既不建行也不推进游标，留给手工补录。
2. `resolvePendingNavTrades`：队列项带 `origin:"dca"` 时，折算成功后该行 `source` 写回 **"dca"**（手工单仍写 "manual"，行为不变），
   并写 `dca:{planId}:{occ}`；`trade_date` 用队列项的 `navDate`（=确认日，与口径一致）。
3. `delete_trade` 删 origin=dca 的待确认行 = 出队 + **写 `dca:{planId}:{occ}`**（视为手工更正，下次不再自动重记，沿用现有幂等语义）。
4. 待确认行照旧**不计入**今日盈亏/成本/建议/FIFO（`isNavwait` 全面生效），折算完成时一次性计入。

**露出（前端）**
- `trades` 对 navwait 行返回 `dca: true`（来自队列项 `origin`）+ 已有的 `nav_date/publish_date`；
  流水行文案「**定投** ¥50 · 份额待折算」+ 徽标「预计 10-14 自动入账」（沿用 §6.12 的 `describeTrade`，只是前缀换定投）。
- 定投管理行加一句状态：「今日扣款已记入流水，待 10-12 净值公布后自动折算」。
- 弹窗与今日页不新增东西：待确认定投行不进「今日」页（今日页只渲染持仓净值态），避免与手动单混淆。

**验收**
新 `scripts/m10-dca-e2e.mjs`（:8011 memory 库跑法：`PORT=8011 DB_DEV=memory DB_DEV_FILE=/tmp/guanjia-m10.sqlite node server.mjs`，
脚本用 `node:sqlite` 直连同一个库文件改 `run_state` 队列，等价于「等到净值公布再刷新」，因此断言与钟点无关）：
①QDII 当日扣款（净值 T+2 才出）→ 当场 1 条 navwait 定投行、`last_billed_date` 推进、份额/成本不变；
②重复 dashboard/refresh 不产生第二条（队列 `(planId,occ)` 去重）；
③队列 `navDate` 前移模拟净值公布 → 该行 `source="dca"`、`trade_date=确认日`、回填净值=上游该日净值、份额费用摊入持仓、再刷新不重复建行；
④删除待确认定投行 → 不再自动重记、游标不回退、历史行保留；⑤周六扣款 → 确认日=下一交易日（不再多顺延一天）；⑥QDII → `publish_date`=确认日+2。
另加：逐行校验「定投行价格 = 该行自身日期的净值」（专打旧口径的 T/ T+1 错配）、同基金同日「手工金额式申购 vs 定投」价格·份额·费用三项完全相同、
手工待确认行 `dca:false` 且普通行不掺 `dca` 字段、今日页行数仍等于持仓数。**58/58 通过**。
复跑 m5 22 / m6-trade 74 / m6-今日 83 全绿（合计 237 条，:8011 memory 库，不写真实数据）。

**实测发现的回归（m5 抓到，已修）**：M10 把取数换成 `fetchNavOnDate` 后沿用其 **15 条窗口**（实测只够回溯到两周前，
`fetchFundNavHistory("000001",15)` 最新页首 = 2026-09-14），于是「自 9 月初补记」的定投扣款日落在窗口外 →
被误判成「净值尚未公布」→ 写出两条永远折算不了的待确认行（旧实现读 `snapshots` 60 日回填，反而没这个问题）。
修法：净值窗口统一为 `NAV_WINDOW_DAYS=60`（`navHistoryOf` 建 `date→nav` 映射，`fetchNavOnDate` 与 `billDcaPlans` 共用），
并给 `billDcaPlans` 加「早于窗口起就不建行也不推进游标」的覆盖度保护；手工补录历史单同样受益（同一处共用）。
教训：**把「读库快照」换成「读上游精确日期」时必须同时核对回溯深度**，窗口宽度是新旧数据源最容易差出来的那一项。
线上：push 前先问；上线后只做只读验收（刷新概览看是否生成待确认行），agent 不写生产库。

**不在本节范围**：定投「扣款时点/15:00 分档」自定义（用户选 A，若日后要需 `dca_plans` 加列，先 DDL 再 push）；
赎回类定投行不存在（定投只买）；月投入统计口径、暂停计划的历史行清理、周/月频的节假日顺延表不动。

### 6.14 全市场宽基资金流指标（M11，2026-10-22 用户提出「增加一个对全市场的指标，监控宽基流入流出」）

**用户要的是什么**：「不看我自己的持仓，看整个市场——宽基指数基金今天是净申购还是净赎回、买了多少」。
属于**市场情绪/资金面**指标，与个人持仓无关，因此独立成一个 Tab，不进 dashboard（避免拖慢每次刷新）。

**口径（唯一正确的算法）**：ETF 的净申赎不能直接看成交额（二级市场买卖只是换手，钱没进出基金）。
真正的资金进出 = **基金总份额的变化**，折成金额：

```
净申赎(元) =（当日总份额 − 上一交易日总份额）× 当日单位净值
```

这与集思录、东方财富「ETF 资金流」的规模变化口径一致（同一只 ETF 上验证：510300 于 2026-10-21
份额 2,940,078.77 → 3,019,908.77 万份，Δ=+798.30 亿份 × 净值 4.1856 = **+33.41 亿元**，与接口逐位相同）。

**数据源（关键发现，决定了 v1 的覆盖范围）**：

| 交易所 | 份额历史 | 结论 |
| --- | --- | --- |
| 上交所 `query.sse.com.cn/commonQuery.do?sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L` | **支持任意历史交易日**：`STAT_DATE=YYYY-MM-DD` 返回当日全市场 ETF 的 `TOT_VOL`（总份额，万份） | v1 全部走沪市 |
| 深交所 `www.szse.cn/api/report/ShowReport`（`CATALOGID=1945/1956`、`_fund_child` 系列） | **只有当日快照**：`txtQueryDate`/`STAT_DATE`/`PAGESIZE` 等参数全被忽略（已穷举 1000–2600 CATALOGID 与 `{1700..1900}_fund_child`） | v1 不覆盖，留 §11 |

金额换算用东财净值历史（`FundMNHisNetList`，已有 fetcher），同一交易日对齐；净值缺失的那一天该 ETF 跳过、不猜。
沪市份额与净值都不含「用户持仓」，所以 `action=etfflow` 与 holdings/fundinfo 一样**免 user_id**（纯公开行情）。

**覆盖的 7 个宽基族 / 14 只 ETF**（`quotes.mjs` 的 `BROAD_ETF_FAMILIES`，含跨市场 ETF）：

上证50 `510050`；沪深300 `510300 510310 510330`；中证500 `510500 512500 510580`；
中证1000 `512100`；科创50 `588000 588080`；中证A500 `563360 512050 560610`；双创50 `588400`。

**接口 `action=etfflow&days=6`（GET，免 user_id，默认 6 个交易日，上限 20）**：

```jsonc
{ "ok": true,
  "as_of": "2026-10-21", "prev": "2026-10-20", "days": 6,
  "total": { "flow": 64.68, "flow5": 810.58, "scale": 5540.10, "inflow_rt": 1.17,
             "streak": 5, "streak_dir": "in", "inflow_count": 12, "outflow_count": 1, "count": 14 },
  "families": [ { "key": "hs300", "label": "沪深300", "flow": 38.22, "flow5": 484.78,
                  "scale": 2381.30, "day_pct": -0.92, "inflow_rt": 1.61,
                  "items": [ { "code": "510300", "name": "300ETF", "flow": 33.41, "flow5": 233.21,
                               "scale": 1264.01, "day_pct": -0.92, "nav": 4.1856,
                               "delta_wan": 79830, "shares_wan": 3019908.77 } ] } ],
  "history": [ { "date": "2026-10-21", "flow": 64.68 } ],   // 近 N 日逐日合计，画柱状图
  "meta": { "source": "上交所官方 ETF 份额 × 东财净值", "unit": "亿元",
            "covered": "沪深300 / 中证500 / 中证1000 / 上证50 / 科创50 / 中证A500 / 双创50",
            "uncovered": "纯深市宽基（创业板 159915、深证100 159901 等）暂未覆盖：深交所无公开历史份额接口",
            "cache_ttl_min": 20 } }
```

金额一律**亿元、两位小数**（沿用 §6.9 的「钱精确到分」）；`inflow_rt` = 净申赎 / 当日规模（%），
把「大 ETF 动 1 亿」与「小 ETF 动 1 亿」拉平到可比口径；`streak` = 截至 `as_of` 的连续同向天数
（`streak_dir` in/out，断档即归零）。

**缓存策略（必须，否则单次请求打 6 次交易所接口）**：

| key | 内容 | TTL |
| --- | --- | --- |
| `etfflow:shares:{date}` | 该交易日 14 只宽基的份额（只存用到的码，不存 924 行全表） | **非空**：既往日 **30 天**（份额不会再变）、当日 20 分钟（晚间可能更新）<br>**空结果**：一律 20 分钟（见下方「跨日陷阱」） |
| `etfflow:nav:{code}` | 单只 ETF 近 40 条净值映射（**空结果不缓存**） | 6 小时 |
| `etfflow:v1:{days}` | 组装好的整个响应 | 20 分钟 |

**跨日陷阱（2026-10-23 实测踩到，已修）**：缓存 TTL 依赖「这个日期是不是今天」——当日份额未公布时缓存的是**空结果**，
过了零点这个日期就变成「历史日」，若沿用 30 天 TTL，那一天的「空」会被当成「那天没有数据」永久生效，
`as_of` 于是永远停在再前一天（现象：10-23 上午指标仍显示 10-21，而上游 10-22 的 924 行份额早已公布）。
修法：**空结果只按短 TTL（20 分钟）缓存**，不参与「历史日 30 天」判定；净值缓存同理，空 map 干脆不写。
教训：**「按日期决定 TTL」的缓存里，空值必须单独定性**——空值是「当时还没准备好」，不是「永远为空」。

`as_of` 不写死：从今天往前按 `isTradingDayOf` 找最近一个「份额已公布」的交易日（收盘后当晚或次日公布），
所以周末/节假日/尚未公布时自动回落到上一交易日，前端标题直接显示 `as_of`。份额按 3 个日期一批并发，
上游偶发超时**重试 3 次**（失败不写缓存，下次重取）；净值单只失败只影响该 ETF，不整体 503。
冷启动实测 **1.8 秒**（7 个交易日 × 1.4s 分批 + 14 只净值并发），二次命中缓存 **1ms**。

**前端（`frontend/src/views/Market.tsx`，新 Tab「市场」，排在「总览」之后）**：

- 头部大数字 = 当日合计净申赎（红涨绿跌，沿用 `.up/.down`）+ 「近5日累计 / 宽基总规模 / 当日流入率」三宫格
  + 状态胶囊「连续 N 个交易日净流入」「流入 12 只 · 流出 1 只」；
- 近 N 日柱状图（recharts `BarChart` + 按正负给 `Cell` 填色，`isAnimationActive={false}`：无头截图/低端机下动画帧被
  饿死时柱子会停在高度 0，这是实测踩到的坑）；
- 分族列表：默认收起显示族净申赎/规模/近5日/流入率/当日涨跌，点开展开该族 ETF 明细（代码/名称/净值/份额变化/规模）；
- 底部口径脚注：算法、覆盖范围、**深市未覆盖**、更新时间与缓存时长——宁可说清楚缺哪块，也不假装全市场；
- 首次进入显示骨架屏（「正在拉取上交所份额与净值（首次约 2 秒）」），失败给「重试」而不是空白。

**验证**：`frontend/scripts/m11-etfflow-e2e.mjs` **22 条断言**全绿（对 :8011 memory 服务跑，与 m5/m6/m10 同风格）——
**新鲜度断言**会直接问上交所「最新已公布的交易日」并与接口 `as_of` 对齐（专防上文那个跨日缓存陷阱）；
接口免 user_id 可用；`as_of/prev` 交易日序列；7 族齐全；14 只 ETF；**每只 ETF 自校验 `净申赎 = 份额变化 × 净值`**；
合计=Σ各族=Σ明细=历史最后一点；流入/流出家数与明细一致；流入率公式；连续天数与历史同向计数一致；
元信息含「深市未覆盖」；`days` 参数 clamp（3→20）；二次调用命中缓存 <300ms。
另用 512px 无头 Chrome 实测页面：6 个 Tab 齐全、柱状图 10 根、点开 510300/510310/510330 明细正常。
既有回归全绿：m5 22 / m6-今日 83 / m6-trade 74 / m10 58 / 4 个 smoke（含日历），合计 237+22 条。

**顺带修掉的测试坑**：`m5-e2e` 的两条定投断言（「each dca trade fee ~4.98」「dca idempotent on GET」）
在 **15:00 收盘后**跑必红——因为当日扣款按 T+1 变成待确认行（`source=navwait, dca:true`），
`billed` 计数含它而 `trades` 里不叫 dca。改成「dca 行 + 定投待确认行 = billed」，并在注释写明原因；
实测该断言在收盘后 22/22 通过（该问题与本功能无关，属既有测试的钟点敏感性）。

**不在本节范围**：深市宽基历史份额（需自建每日快照，从上线次日起才有数据，见 §11-13）；
把指标接进规则引擎（如「宽基连续大额流出 → 提示加仓」需要先定阈值与回测，留 §12.2）；
单只行业/主题 ETF 资金流（口径同上，只是扩码表）；ETF 二级市场成交额/换手率（那是另一类指标）。

---

### 6.15 交易系统·买卖点与回测（M12，2026-10-28 用户提出「把股票那块做成自己的交易系统，实时监测买卖点」）

> **⚠️ 本节页面已在 M20（2026-12-01）下线**：「信号」Tab 和它背后的 `action=signals / backtest / ack_signal`、`sig:v1:*` 触发记录全部移除。保留本节是因为 `functions/signals.mjs` 的三策略回测**没有删**——找机会页每条候选的「历史胜率」就是用它算的（§6.24）。下面描述的是当时的页面设计，供追溯。

**定位**：在既有「持仓 + 规则引擎」之上加一层**多策略买卖点监测**——只做信号、不做自动下单（无券商接口，
资金自动化风险也高于收益）；监测范围 = 持仓中的股票与场内 ETF ∪ 设置里的自选股（≤30 只）。

**三种策略**（`functions/signals.mjs` 纯函数，实时判定与回测共用同一份 `SIGNAL_CONFIG`，杜绝「回测一套实盘一套」）：

| 策略 | 买入 | 卖出 | 备注 |
| --- | --- | --- | --- |
| 趋势突破 | 现价突破近 20 日最高 **且** MA20>MA60（RSI14<78 防追高） | 跌破 MA20 且 MA5 已在其下方 | 「临近」=距 20 日高点 ≤2% |
| 超跌反弹 | RSI14≤32 **且** 现价在 MA20 下方；或偏离 MA20 ≤−12%（极端超跌） | 近 10 日出现过超卖点 **且回到 MA20 上方**，或 RSI14≥60 | 不用固定跌幅门槛——大盘股 −8% 一年难出现、科创一抓一把，RSI 天然按自身波动归一化（2026-10-27 实测 6 只标的分布后定稿） |
| 量价异动 | 量比≥1.6 且现价站上近 10 日高点 | 量比≥1.6 且跌破 MA5 | 量比优先用腾讯实时「量比」字段（已按已交易时间加权） |

**盘中口径**：`qt.gtimg.cn` 实时行情给现价/量比/换手/均价(VWAP)/涨跌停；开盘时段（9:30–11:30 / 13:00–15:00，
节假日由日历排除）用现价**覆盖最后一根日线**并标 `intraday:true`（前端显示「盘中价」），收盘后一律回到收盘价口径，
避免盘后信号反复横跳。日线 300 根缓存 20 分钟（`sig:kline:{code}`），触发记录按 `code+策略+方向+交易日` 去重落
`sig:v1:{userId}`（保留 120 条），同一天同一信号只提示一次；`POST ack_signal` 一键已读。

**回测**（`backtestAll`）：同一套条件在近 300 根日线上逐日撮合——触发日收盘买入，出现卖出信号或满 20 个交易日
收盘离场，计双边 0.08% 成本，同一时间只持一笔。输出笔数/胜率/均收益/均持有/最大回撤/最佳最差 + **同期买入持有基准**
（策略好不好要跟「拿着不动」比）。结果缓存半天。无未来函数（单测：截掉尾部重算，历史信号逐字节一致）。

**前端**（`frontend/src/views/Signals.tsx`，新 Tab「信号」）：开盘时段每 15 秒轮询（页面切后台暂停、回前台立即刷），
收盘/休市停轮询并说明；顶部提示条列出未确认触发（时间+方向+策略+标的+价格），可全部已读；信号卡按
「卖点 > 买点 > 临近 > 观望」排序，展示现价/涨跌/量比/换手/均价 + 三策略徽标 + 触发理由（直接引用判定数值）+
MA5/MA20/MA60/20日高/RSI14/偏离度指标行；每卡可展开**回测面板**（含基准对照与口径说明）；
持仓标的可「按信号记买入 / 记卖出」（预填现价与今日，走既有 `add_trade`，佣金按持仓设置自动预估），
自选股给「去持仓添加」。设置页新增「自选股」多行编辑（每行 `代码 可选名称`，6 开头=沪、0/3=深、4/8=北交，≤20 只）。

**验证**：`frontend/scripts/m12-signals-e2e.mjs` **34 条断言**全绿——自选股设置往返、监测范围（基金/黄金被排除）、
market 时段结构、三策略元信息、每策略理由可读、关键指标齐备、stance 结构、触发去重（二拉零新增）、
一键已读闭环、回测结构（胜率∈[0,100]、基准为数字、回撤≤0）、回测缓存 <300ms、无效代码 400、
按信号 `add_trade` 落库并清理。另有引擎纯函数冒烟 `.diag/smoke-signals.mjs` **24 条**（构造行情验证三策略触发、
盘中覆盖、边界拒绝、无未来函数）。既有回归全绿：m5 22 / m6-今日 81 / m6-trade 74 / m10 58 / m11 22 /
5 个 smoke（含日历），合计 **257+34+24 条**。
另用 512px 无头 Chrome 实测页面：7 个 Tab 齐全、信号卡渲染、回测面板展开正常（截图存档 §6.15 附注）。

**不在本节范围**：自动下单与券商接口；微信/推送提醒（云托管无常驻进程，需外部服务配合，见 §12）；
分钟级 K 线（mkline 接口被墙，用分时+实时均价替代）；基本面/资金流向因子；期权可转债。

---
### 6.16 趋势市判定、建议闸门与板块趋势（M13，2026-11-04 用户提出「在买入卖出建议的时候加入趋势市的判断，不然熊市的时候买入无穷无尽，然后加上各个板块的分析，哪些出现向上趋势、哪些还是向下趋势，标记拐点」）

**要解决的问题**（用户原话）：空头市场里 F1 阶梯补仓 / E1 网格下沿 / G1 增配会**每天**重复触发，
「越跌越买」的建议无穷无尽；同时缺少全市场视角，看不清哪些板块在向上、哪些还在向下。

**三段实现**，全部是纯函数 + 公开行情，**无 DDL、无新增环境变量**：

1. **趋势市判定**（`functions/regime.mjs` `trendOf()`/`marketRegime()`）：3 个宽基指数（沪深300 权重 0.5、
   上证 0.25、创业板指 0.25）各算 0–100 分（均线结构 40 + MA60 十日斜率 20 + 20 日动量 20 + 250 日回撤位置 20，
   再按趋势档位收敛：向上≥65、修复 45–80、震荡 30–70、向下≤40），指数分按权重合并占 **55%**；
   18 个板块代理里「向上 + 修复中」的占比（广度）占 **45%**。总分四档：
   `≥65 多头趋势 / 40–65 震荡市 / 25–40 偏弱市 / <25 空头趋势`，并给出 `advice` 口径说明。
   板块广度比单一指数更能代表「账户里那些板块有没有机会」。
2. **建议闸门**（`gateAdvices()`，在 `regenerateAdvices` 里调用）：总分 **< 40** 时，F1/E1/G1 这类补仓/增配类
   **买入**建议一律：`action: buy → watch`、`severity: mid → info`、`reason` 追加「已限流：当前市场「空头趋势」（15.52/100），
   补仓类建议降级为观察，每 7 天最多提示一次」、`detail.gated = {state,label,score}`（前端显示「已限流」徽标）。
   同 `代码+规则` 的买入建议 **7 个自然日（≈5 个交易日）内只提示一次**，冷却期内的重复触发**直接不生成**——
   这才是「买入无穷无尽」的根治点。**卖出建议永不被闸门改动**（熊市该做的是控制回撤）；同日重算幂等
   （当天的旧建议不算冷却，否则点两次刷新建议会凭空消失）。
3. **板块趋势与拐点**（`sectorTrend()`/`turningPoint()`）：18 个行业/主题 ETF 代理，各算趋势档位、
   MA5/20/60/120、MA60 十日斜率、5/20/60 日涨幅、250 日回撤、RSI14、**相对沪深300 的 20 日超额**（`rel20`）。
   **拐点**只认最近 10 个交易日内发生的事件，按「关键位突破 > 均线交叉 > 斜率翻转」排序取最近一条：
   `reclaim60` 收复 MA60 / `break60` 跌破 MA60 / `golden` MA5 上穿 MA20 / `death` 死叉 / `slope60` MA60 斜率翻转。
   页面按「向上 → 修复中 → 震荡 → 向下」排序，同类按 20 日涨幅降序，拐点行高亮 + 「⚡向上拐点 今日/3日前」徽标 + 依据原文。

**接口与缓存**：`GET ?action=market`（免 `user_id`，公开行情）返回 `regime / indices / sectors / benchmark / universe`；
逐码 K 线缓存 `mkt:k:{code}`（40 分钟，21 码并发受限 3）、汇总快照 `mkt:v1`（10 分钟）。
**有效码不足（指数 <2 或板块 <10）时不写缓存**——沿用 §6.14 的教训，避免把一次网络抖动固化 10 分钟。
`dashboard` 只读缓存（`cachedMarketBrief`，不触发 21 次上游拉取），`signals` 与 `refresh` 走完整快照。

**前端**：「市场」Tab 顶部新增**趋势市卡片**（大分数 + 档位 + 进度条 + 指数趋势分/板块广度/闸门状态 + 三指数行 + 口径说明）
与**板块趋势列表**（筛全部/向上/修复中/向下/拐点 8 个、每行趋势徽标 + 拐点徽标 + 20/60 日涨幅 + 相对 300 + RSI + 距高 + 拐点依据）；
「总览 → 今日建议」上方一条趋势市说明条（空头时琥珀色警示），被降级的建议卡显示**「已限流」**琥珀徽标；
「信号」Tab 监测卡内也带一行趋势市提示。红涨绿跌沿用全局 `.up/.down`。

**验证**：`frontend/scripts/m13-market-e2e.mjs` **45 条断言**全绿——regime 结构/score 映射/gated 口径、3 指数与
18 板块字段完整、score 与档位自洽、拐点字段与类型合法、广度与计数自洽、总分 = 指数 55% + 广度 45%、
快照缓存命中 <800ms、market 免 user_id、dashboard/signals 附带同一 regime、**闸门实测**（空头日 4 条补仓建议
全部降级为 watch/info 且带 `detail.gated`，卖出建议零改动）、同日重算幂等（建议集合不变）。
引擎纯函数冒烟 `.diag/smoke-regime.mjs` **35 条**（合成牛/熊/横盘序列、金叉/死叉/收复60日线/斜率翻转、
闸门降级与冷却丢弃、同日幂等、无量纲边界）。

**已知局限**（同时写入 §11-15）：趋势市只是 3 指数 + 18 板块 ETF 代理的技术面近似，不含宏观/流动性/政策；
ETF 代理 ≠ 行业全样本（个别行业 ETF 规模小、折溢价会污染趋势）；拐点是均线交叉类的**滞后**信号（不是预测）；
闸门只降级与限频，**不阻止手动加仓**；「每 7 天一条」的冷却按自然日计算，跨长假会略早解锁。

### 6.17 行业宽度（M14，2026-11-25 用户提出「帮我给所有行业加上市场宽度这个指标吧」）

**要解决的问题**：M13 的板块趋势只看 ETF 的价格位置——ETF 涨 1% 可能是几只权重股拉的，也可能是全行业普涨，
两者的含义完全不同。「宽度」补的就是参与面：今天这个行业里到底有多少股票在涨。**趋势（中期方向，§6.16）× 宽度（当日参与度，本节）**
交叉，才能分出「少数权重股拉动的虚涨」和「全员参与的强势」，也才能看出「趋势还在向下但宽度先转好」的早期修复。

**1) 数据与口径**（`functions/breadth.mjs` 纯函数 + `functions/quotes.mjs` `fetchSw1Constituents()`）：

- **宇宙 = 申万一级 31 个行业 × 全部成分股**（新浪 `sw1_*` 节点，约 5350 只；北交所个股在该节点没有行情，
  `trade=0` 一律标 `chg=null` 剔除，有效样本约 5050 只）。不做抽样、不用 ETF 成分近似，所以是「行业全样本宽度」。
- 每个行业 5 个截面指标：`advRatio` 上涨家数占比（主指标）、`medChg` 涨跌幅中位数（抗极端值，避免一只妖股带偏整个行业）、
  `strongPct/weakPct` 涨幅 ≥+3% / ≤−3% 的占比（分化度）、`limitUp/limitDown` 涨跌停家数
  （涨跌幅限制近似：主板 10%、创业板/科创板 20%、北交所 30%、主板 ST 5%）、`amount` 成交额（亿元）。
- **宽度分** `score = 60% × 上涨家数占比 + 25% × 中位涨幅（±3% 线性映射） + 15% × 强弱占比差（±20pp 线性映射）`，映射到 0–100；
  五档：`≥70 宽 / 55–70 偏宽 / 45–55 中性 / 30–45 偏窄 / <30 极窄`。
- 全市场汇总**用全部成分股重算**（中位数必须精确，不能拿行业加权凑），并给出档位分布（多少个行业落在哪一档）。

**2) 与 M13 的整合**：`GET ?action=market` 现在**并行**取「趋势快照（10 分钟）+ 宽度快照（15 分钟）」，响应新增 `breadth`
（`market` 汇总 + `industries[31]` + `sector_bw` + `hist` + `universe`）；18 个 ETF 板块按 `SECTOR_INDUSTRY_MAP` 挂
`sectors[i].bw` 小标（半导体=电子、白酒=食品饮料、券商=非银金融、科技=电子+计算机+通信、新能源车=电力设备+汽车、光伏=电力设备 …；
**中概互联/红利/黄金没有 A 股行业口径，恒为 null**，宁可留空也不硬套，避免用一个不相关的行业误导判断）。
**趋势市评分公式完全不动**（宽度是附加信息、不进闸门），保证既有闸门行为与 M13 的 45 条断言不受影响。

**3) 历史与缓存**：`mkt:bw:v1` 快照（15 分钟）自带 `hist`（按交易日去重、保留 12 个交易日），据此算
`avg5`（前 5 个交易日均宽，不含当日）与 `chg5`（当日 − 5 日均）。样本不足时 `avg5/chg5 = null`，前端显示「样本累积中」，
**不伪造成 0**。有效行业 <24 个时不写缓存（沿用 §6.14/§6.16 的「空结果别当历史缓存」原则）。

**4) 降级**：宽度整体失败不影响 `action=market`（`breadth.ok:false`，前端渲染虚线提示、趋势市与板块趋势照常）；
单个行业失败只让该行 `ok:false`、其余行业照常；缓存命中时直接返回快照（约 180ms，冷启动约 3 秒抓 31 个行业 ~56 页）。

**前端**：「市场」页新增**行业宽度子 Tab**（原先 4 个模块纵向堆叠，现改为「趋势市 / 行业宽度 / 板块趋势 / 资金流」四个子 Tab，见 §8.2）——**行业宽度卡片**——全市场上涨/下跌/平家数 + 宽度分与档位 +
涨停/跌停家数 + 带 50% 刻线的上涨占比进度条（附中位涨幅、成交额）+ 五档分布 + 31 个行业宽度条
（按宽度分降序，可筛「全部/宽/中性/窄」，默认 8 行可展开全部，每行含涨跌家数、中位涨幅、档位徽标、涨停家数）；
板块趋势列表每行挂「宽度 x%」小标（红=宽、绿=窄）。口径脚注说明「这是当日涨跌结构，不是站上 MA20 的均线宽度」。

**验证**：`frontend/scripts/m14-breadth-e2e.mjs` **71 条断言**——31 行业齐全且顺序与分类表一致、家数守恒 `adv+dec+flat=count`、
上涨占比/强弱占比与家数自洽、每个行业宽度分 = 纯函数 `scoreOf()` 重算值、全市场聚合 = 各行业之和、档位分布合计自洽、
18 个板块 `bw` 与「映射行业合并」结果一致、历史按日期去重且样本不足时 `avg5/chg5` 为 null、缓存命中与快照稳定、
`dashboard` 附带宽度摘要（读缓存不额外拉取）、`signals` 的闸门不受宽度影响。纯函数冒烟 `.diag/smoke-breadth.mjs`
**124 条**（统计量边界、强弱阈值、涨跌停判定、行业合并加权、历史累积与去重、配置常量自检）。

**已知局限**（同时写入 §11-16）：宽度是**当日截面**，不是「站上 MA20 的个股占比」（5000+ 只个股均线在免费源下不可行）；
申万一级与 M13 的 18 个 ETF 主题不完全对齐（三个板块恒为 null）；北交所个股无行情已剔除；5 日均宽需时间累积，
上线首日只能看单日；宽度不进闸门，闸门行为与 M13 完全一致。

---

### 6.18 实时看盘（M15，2026-11-26 用户提出「可以增加一个实时看盘的功能吗，可以搜索不同的板块或者公司，默认显示上证，可切换四大指数，可以看K线，然后可以实时预测K线大概走向，运用各种策略，预测未来1分钟，5分钟，10分钟，这样的，根据成交量，压力位，支撑位等等，只是建议」）

**要解决的问题**：M12 的「信号」页是**日线级**买卖点（每天收盘看一次），M13/M14 的「市场」页是**大盘今天怎么样**。想在盘中盯某个指数、板块或个股的分钟走势时，这两个都不合用——既没有分钟 K 线，也没有短周期（1/5/10 分钟）的方向倾向。这一版补的正是这一层：一个纯读、无状态（不落库）的「看盘」页。

**1) 取数（`GET ?action=watch&code=&scale=`）**

- 分钟线：新浪 `CN_MarketDataService.getKLineData`，`scale=1/5/15/30/60`（`240` 即日线），`datalen≤1023`；腾讯 `mkline` 只做备源（开发机实测被 WAF 拦成 501，不能当唯一来源）。
- 归一：两家的行都转成 `{ t: "YYYY-MM-DD HH:mm", open, close, high, low, volume, amount }`，腾讯的 `202611261335` 补成标准格式。
- 一条请求并行取 5 路：目标周期分钟线 240 根 + **1 分钟 240 根** + **5 分钟 240 根** + 日线 240 根 + 一次实时快照（`fetchTencentRealtime`）。三档预测共用这些数据，不为 10 分钟再打一次接口。
- 缓存：进程内 `Map`（键 `code|scale`），**盘中 15 秒、收盘后 5 分钟**。「盘中」= 周一~周五且 09:15–11:35 / 12:55–15:05（不认法定休市日，行情本身是停的，不影响读数）。15 秒正好是 1 分钟线的最小刷新粒度，再快只会重复拿同一根未完成的 bar。

**2) 三档方向评分（`functions/watch.mjs`，纯函数）**

- 周期映射：未来 1 分钟 → 1 分钟线；未来 5 分钟 → 5 分钟线；未来 10 分钟 → 5 分钟线**两两合并**（`aggregateBars(bars, 2)`）。
- 8 个维度各投一票（−1~+1），加权平均后 ×100 映射到 −100~+100：

  | 维度 | 权重 | 怎么算 |
  | --- | --- | --- |
  | 均线结构 | 0.21 | EMA5 vs EMA10、EMA10 vs EMA20、现价 vs EMA20 各占一部分 |
  | 压力支撑 | 0.17 | 上方最近压力与下方最近支撑的剩余空间之比（空间大的一侧加分），突破再补一点 |
  | MACD | 0.15 | 柱状零轴上下、柱体相对上一根放大/收敛、DIF vs DEA |
  | 量价配合 | 0.14 | 量比（末根量 ÷ 近 20 根均量）与末根涨跌的四种组合 |
  | RSI(14) | 0.11 | 70/80 以上减分、30/20 以下加分、其余按偏离 50 线性 |
  | 短线动量 | 0.10 | 近 5 根 ROC ÷ (ATR×√n) 做归一 |
  | 日均价偏离 | 0.05 | 现价与 VWAP 的偏离，偏离过大按均值回归反向 |
  | 日线趋势 | 0.07 | 日线 MA20 vs MA60 定方向，现价在 MA20 上/下加成 |

  （权重合计 1.0，e2e 里有断言；权重和公式都只在这里定义一次，前端不再算第二份。）
- 判定：`|score| ≥ 18` 才给方向（偏多 / 偏空），否则「震荡」；`probUp = clamp(50 + |score| × 0.22, 50, 72)`——**这是「信心刻度」不是回测胜率**，接口里带 `disclaimer`、页面上也原样印出来。
- 每档同时输出 8 条中文依据（「MACD 红柱放大」「量比 2.95 · 放量上涨」「EMA5>10>20 多头排列」…），前端按「权重 × 绝对值」取前三条展示：既能看见结论怎么来的，也能看见有哪几条在唱反调。

**3) 支撑 / 压力（`supportResistance`）**

分钟分形高低点（前后各 2 根的极值）+ 布林上/下轨 + 日内均价 VWAP + 日线近 60 根前高前低 + 昨日前高前低 → 候选价**按 0.35% 邻近合并**（同一价位被反复触碰累加 `hits`，界面显示「N 次触及」）→ 按现价分到上下两侧，各取最近 3 档并给 `distPct`。

**4) 搜索（`GET ?action=watchsearch&q=`）**

先出本地**预置指数 + 18 个板块（ETF 代理）**，再叠腾讯 smartbox（GBK 页面，支持中文）。按 code 去重，最多 14 条。上游挂了只影响远程那段（退化成只返回预置清单），页面不会白屏。
> M12 的 `lookupSymbol` **明确拒绝非 ASCII 且丢掉 `zs` 指数**（它服务于持仓录入，行为不能改），所以看盘另开一条 `searchSymbols`：保留指数、场内基金、债券外的 `jj` 场外基金，中文查询直接透传。

**5) 前端「看盘」Tab（第 3 个，紧跟市场）**

- 搜索框（300ms 防抖，下拉出结果）+ 四大指数一键切换（**上证 / 深成 / 创业板 / 科创50，默认上证**）+「板块」展开 9 个常用板块（半导体/白酒/医药/银行/券商/新能源车/光伏/有色/黄金，均标「ETF 代理」）。
- 周期：1 / 5 / 15 / 30 / 60 分 + 日 K。
- K 线：**手绘 SVG**（`frontend/components/CandleChart.tsx`，不引图表库，bundle 不涨）：蜡烛 + 成交量副图 + MA5/10/20 + 支撑压力虚线（标签垫一层卡片底色，压在密集 K 线上也读得清）+ 日内均价虚线 + 悬停十字光标与读数；宽度靠 `ResizeObserver` 自适应；跨多个交易日的分钟线**按交易日标日期**，不画一排重复的 `09:35`。
- 下方三张卡：未来 1 / 5 / 10 分钟的方向、评分、偏多概率、前三条依据、压力/支撑/量比/RSI；再下面是「最近价位」与「指标快照」（RSI / MACD 柱 / EMA5 / EMA20 / 布林上下轨 / 日线 MA20·MA60）。
- 刷新：盘中 15 秒自动刷新（可关，默认开），页头显示「盘中 / 已收盘」与数据时间 `as_of`；各周期只画最近 N 根（1 分 180、5 分 120、15/30 分 96、60 分 80、日 K 120）——240 根压在 800px 里会糊成一片。
- 手机端主 Tab 增加到 8 个后横向挤不下，Tab 条改成**横向可滚动 + 不换行不压缩**（大屏左侧栏不受影响）。

**6) 日内 T 点（`buildTPoints`，2026-11-27 用户提出「最好给出 t 点」）**

「做 T」在 A 股的意思不是当日往返套利（股票和 ETF 都是 **T+1**），而是**用底仓先卖后买**把成本摊低一点。所以 T 点要回答的其实是两句话：**回落到哪儿把这一手接回来**、**反弹到哪儿先把这一手还掉**。这一节就是把 M15 已有的支撑压力 + ATR 换算成这两个可执行价位——它是**价位换算**，不是方向预测：价位从量价推，能不能到、到了会不会破位仍由市场决定。

- 输入：现价、5 分钟 ATR（`indicatorsFor` 的 `atr`）、支撑/压力各 3 档（`supportResistance` 的输出）、今日分钟线（算当日高低）、品种（`classifyCode`）。
- **候选档位的三条过滤**：
  1. **离现价至少 `max(现价×0.15%, 0.35×ATR)`** —— 贴着现价报一个「点」没有意义（0.03% 的「低吸点」等于现价）；
  2. **不超过现价 ±3%** —— 更远的是波段位，不是日内 T；
  3. 低吸只取现价下方**最高**的一档、高抛只取上方**最低**的一档；附近没有合格档位时退化为 **0.8×ATR 的波动位**，并在依据里注明「ATR 波动位（附近没有合适档位）」。
- **依据按方向挑标签**：同一价位常被分形两头打标（既是分钟前低又是分钟前高），低吸只显示「前低 / 布林下轨」类、高抛只显示「前高 / 布林上轨」类，避免出现「高抛点：分钟前低」这种自相矛盾的说明。
- **区间**：每个点给一档可挂单的区间（`±min(现价×0.12%, gap×0.4)`），小数位随品种精度走，四舍五入后两端重合就自动加一位（ETF `0.4277–0.4283`、个股 `1,460.24–1,462.00`）。
- **能不能做**：`spreadPct = (高抛 − 低吸) / 现价`，对比**双边成本粗估**（佣金 + 印花税 + 过户费）：ETF 0.06%、股票 0.16%、场外基金 1%；**指数按它的 ETF 代理口径 0.06% 算**（指数本身不能下单，实际交易的是 ETF）。倍数 ≥ 3 判「值得做」、≥ 1.5 判「勉强够成本」、否则「太窄，别折腾」。
- **状态用「今天摸过没」而不是「现价穿过没」**：T 点是从现价推出来的，现价不可能穿过自己，所以 `touched` 的比较对象是**今日最高/最低**（今日最低 ≤ 低吸点 → `touched`），再往下才是 `near`（离得 ≤ 0.35%）和 `wait`。四种组合给四套不同措辞的建议（两头都摸到 / 只摸到低吸 / 只摸到高抛 / 都没碰到）。
- **指数**：`tradeable=false`，建议里直接写「指数本身不能直接交易，要做 T 请用对应 ETF 或成分股」，页面上再挂一个「指数仅作参考」的标签。
- 页面上是独立一张卡：两个价位块（低吸绿、高抛红，带区间 / 距现价 / 触及次数 / 依据）+ 一条「低吸 —— 现价 —— 高抛」的价差条（现价在条上的相对位置一眼可见）+ 今日振幅与现价位置 + 一句中文建议 + **T+1 说明**（「所谓做 T 只能用底仓先卖后买，本质是摊低成本，不是当日往返套利」）。

**7) 图上的三类标注 + 场外基金净值线（2026-11-27 用户提出「可以标在图上的一分钟 k 线图上吗」「日线图标注基金买入点」）**

同一个 K 线组件（`frontend/components/CandleChart.tsx`）上叠三样东西，切到任何周期都在：

| 图上元素 | 画法 | 数据来源 |
| --- | --- | --- |
| 日内 T 点 | **粗虚线**（`8 4`）+ 右列价签「低吸 3455.97」「高抛 3501.24」，绿/红 | `watch` 响应的 `tpoints` |
| 我的买卖点 | 买 **▲ 绿**、卖 **▼ 红**，画在该根 K 线的高/低沿之外，不压实体；旁边小字「买 1,450.00」，悬停给「日期 + 方向 + 价格 + 份数」 | `trades`，按 `position_code` 对齐当前标的、按 `trade_date` 落到那根 K 线（分钟线落到当天第一根） |
| 买入均价 | 灰色细虚线 + 右列「成本 3.120」 | 自己的买入记录加权平均（卖出不参与，只是参考线） |

- **可见性**：T 点/成本线/买卖点**不做**支撑压力那套 ±3% 过滤（否则 1 分钟图上偏出去一点就消失了），只有偏出 K 线区间 ±8% 才丢——那多半是周期没切对，画进来只会把 K 线压扁。
- **不重复标价**：和 T 点同价（±0.15%）的支撑/压力只画线不标字，避免同一水平线上同时写「支撑 3455.97」和「低吸 3455.97」。
- **对不上就说清楚**：有买卖记录但当前周期里一根都对不上（比如 1 分钟只显示最近两天），图下会提示「切到日 K 就能看到买入点」，而不是安静地什么都不画。
- **场外基金（`f######`）也能看**：基金只有每日净值，没有开高低，所以 `kind="fund"` 时切**折线模式**（不画蜡烛、不画成交量柱），T 点直接给 `ok:false` 并说明「按每日净值申赎、份额 T+1 确认，做不了日内 T」，1/5/10 分钟评分整块不显示——不给一个假的评分撑场面。基金缓存 10 分钟（净值本来就日更）。

**刷新节奏（用户提出「未开盘的时候，不需要十五秒就去刷新」）**

- **盘中**：15 秒。后端同样 15 秒缓存，再快只会拿到同一根未完成的 bar。
- **收盘 / 休市 / 周末 / 场外基金**：**不再 15 秒空转**，改成每 **3 分钟**静默校对一次——只为两件事：开盘那一刻自动切回 15 秒、收盘后把最后一笔数据补准。想立刻要最新就点「刷新」。
- **页面在后台**（`document.hidden`）一律不拉，切回来补一次。
- 状态胶囊也跟着说实话：盘中显示「● 盘中自动刷新 15s」，收盘显示「**已收盘 · 不自动刷新 15s**」（不再是那个看起来还在转的绿点）。

**9) 1 分钟只看当天 + K 线缩放 + 自选（2026-11-27 用户提出「日内K线图，一分钟级别的只显示当天的就行了，然后按住滚轮可以放大缩小」「把我的自选ETF或者股票也放到备选里」→ 补充说明「就是看盘里面搜索出来的结果，可以加个自选的功能」）**

- **1 分钟级别只画当天**：按最后一根 bar 的日期过滤，时间轴只出现当天 09:30–15:00。跨日拼在一张图上（原来 180 根 ≈ 大半天 + 前一日尾盘）看着像连着的走势，其实中间隔了一夜，容易读错。5/15/30/60 分仍按 `DISPLAY_COUNT` 截尾，不跨日过滤。
- **缩放/平移**（`CandleChart` 内置，任何周期都能用）：可见根数 `viewN`（默认全览）+ 右侧偏移 `panEnd`。三种手势都行——**按住滚轮上下拖**（中键 + 拖动，上拖放大下拖缩小）、**Ctrl/⌘ + 滚轮**（普通滚轮不动，页面照常滚）、右上角 **＋/－/全览**（手机可用）。滚轮按光标位置锚定那一根 K 线，放大后**按住左键左右拖**翻历史；换标的/换周期自动回到全览（`resetKey`）。最多放大到 12 根。
- **自选（= 设置 → 自选股 = 信号页监测范围）**：搜索结果右侧 `☆` 一键加入/移除，当前标的名称旁也有 `☆ 自选 / ★ 自选`；顶部「我的自选」一栏列出全部自选（点 chip 直接看盘、`×` 移除、显示 `n/20`）。写入走 `set_settings` 的整份覆盖，所以前端**先读整份 settings → 只改 watchlist → 整份写回**（失败回滚 + 提示）。场外基金 `f` 代码不给星标（监测只覆盖场内 ETF / 股票，硬塞进去会被后端 sanitize 丢掉）。

**10) 做 T 助手：先问底仓，再问真实成交，再按底仓推收益（2026-11-27 用户提出「做T的那个，触点后，问一下到底有没有真实的买入和卖出，优先询问是否有底仓，是多少，然后再去推算高点低点」）**

顺序被用户指定死了：**底仓 → 真实成交 → 价位/收益推算**，不是先给一堆漂亮价位。

- **① 底仓（优先问）**：读 `positions` 里当前标的的份数与成本（含浮盈）。有底仓才谈得上「先卖后买」，文案直接写清 A 股 T+1 的边界：能卖的是**昨天及以前**买的份额，当天买回来不受限制；反过来「先买后卖」不行。「这次做 T 用多少份」默认 **1/3 底仓**（按手取整，底仓不足一手按实际），可手改，存 `localStorage` 按代码记忆。
- **② 触点了才问真实成交**：`tpoints.low/high.state === "touched"` 时出现「今天低吸 X 触及了（今日最低 Y）——你实际买了吗？」→【买了，记一笔】/【没做】。点前者展开「成交价 + 份数」（预填 T 点价与计划份数）→ 写 `add_trade`（`side=buy`）；高抛同理 `side=sell`，份数超过底仓直接拦。**「没做」只记本地**（`localStorage` 按「代码 + 日期」），当天不再问，明天重新问。
- **③ 按底仓推收益**：`份数 × (高抛 − 低吸)` 给毛利，再扣双边成本（用已有的 `costPct`，指数走 ETF 代理）得到净价差，并给「高抛到手 / 低吸支出」两个金额。附心态提醒：价差×份数的手算，不含滑点与税费差异，也不代表能成交。
- **写回的效果**：`add_trade` 落库后，**图上的买卖点、持仓成本、今日 T 记录**会一起更新（`onChanged({refresh:true})`），形成「建议 → 真实成交 → 图上可见」的闭环，而不是只停在建议。
- **不适用分支**：指数 → 卡片直接说「指数不能直接买卖、没有底仓，想做 T 换成对应 ETF」；场外基金 → T 点本来就不给（份额 T+1 确认），这里同样只讲口径不给操作；没底仓的个股/ETF → 「没底仓就做不了 T」+【我有底仓，记一下】（写 `add_position`，当天建仓的份额下一交易日才可卖）。

**11) 波段线：把已确认的涨跌拐点连起来（2026-11-27 用户提出「帮我在看盘上，加上波段的线」）**

波段线不是把每一根分钟 K 线的高低点都连起来，也不是给一条未来方向 prediction，而是把**当前周期里达到最小反转幅度的高低拐点**串成一条路径，用来看已经走出的波段结构。

- **按当前周期识别，不拿 1 分钟噪声冒充波段**：1 分钟图用较小的反转阈值，日 K 用较大的阈值；切换周期就重新识别，图例写清「波段 · 1 分」等。**1 分钟波段只在当天 K 线内确认**，隔夜跳空不算日内反转，接口下标仍映射回完整 `candles`。分钟线与日 K 都适用；场外基金净值折线也可显示，但只代表净值波段。
- **双阈值过滤**：反转幅度必须同时达到 `max(1.15 × ATR14, 现价 × 周期最小百分比)`。周期最小百分比暂定：1 分 0.20%、5 分 0.30%、15/30 分 0.45%、60 分 0.60%、日 K 2.00%。ATR 会随波动自适应，百分比下限避免低波动时把微小抖动连成波段。
- **拐点需要反向确认**：上涨段只跟踪最高价，从最高点回落达到阈值才确认高点，随后改跟踪最低点；下跌段对称。没有达到阈值就只更新极值，不提前画拐点。因此拐点带有自然的右侧确认延迟，这是过滤噪音的代价。
- **实线与虚线分开**：已确认的高低点之间用**紫色实线 + 小圆点**；最后一个已确认拐点到当前极值的路径是**紫色虚线 + 空心点**，表示这一段还可能被后续价格改写。悬停显示时间、价格、高点/低点、是否已确认。
- **只画当前可见窗口**：算法基于接口返回的完整 K 线计算，再按当前缩放/平移窗口裁剪。窗口左边界外、但与窗口内首个波段点相连的拐点保留，并裁到绘图区，避免放大后每段线都凭空断掉；波段价格本来来自 K 线极值，不参与纵轴扩标。
- **与现有元素的关系**：波段线是**斜向路径**，T 点是**当前可执行水平价位**，支撑压力是**历史密集价位横线**，三者含义不同，可以同时显示。波段线不改 M15 的方向评分、T 点、支撑压力或任何交易建议。
- **接口与存储**：`watch` 响应新增 `swing: { ok, scale, points[], thresholdPct, note }`；点字段为 `{ i, t, price, kind: "high"|"low", confirmed }`，`i` 对齐 `candles`。计算放在 `functions/watch.mjs` 的纯函数 `buildSwingLine()`，与评分/T 点同一份代码口径；缓存沿用 `watch` 原有 TTL，无 DDL、无新外部请求、不落库。
- **样本不足**：少于 20 根或 ATR 不可用时返回 `ok:false` 与中文原因，前端不画线也不拿 0 凑阈值。说明固定写清「波段线按历史极值确认，会随新 K 线回改未确认段；不构成投资建议」。

**12) 不做的事**

**不自动下单**、不改任何建议与趋势市闸门（与 M13/M14 完全一致）、不写 DDL。分钟数据不进 `run_state`：15 秒级缓存落库没有意义，进程内 `Map` 就够。

**局限（页面上也写着）**：分钟级方向的可预测性本来就薄，评分是**启发式打分**、概率是**信心刻度**；只看量价，不含盘口/资金流/消息面；板块是 ETF 代理不是行业全样本；`market.open` 只按「周一到周五 + 时段」判断，法定休市日仍显示「盘中」；不构成投资建议。

**验证**：`frontend/scripts/m15-watch-e2e.mjs` **177 条断言**（纯函数：序列工具/支撑压力/评分不变量/权重合计/复现性/T 点过滤与兜底/品种分类/成本口径/波段双阈值与反向确认；HTTP：五个标的 × 五种周期、缓存命中、非法入参、搜索结果、`tpoints` 三种品种口径、场外基金净值线、`trades` 的 `position_code`、1 分钟当天口径、波段下标映射与基金波段、自选写入与上限），全套 e2e 累计 **658 条**。

### 6.19 行业情绪度与拥挤度（M16，2026-11-27 用户提出「可以给每个行业加上情绪度和拥挤度吗」）

行业宽度（§6.17）只回答「涨的票多不多」，回答不了「今天这个行业有多亢奋」和「钱是不是都挤在这里」。M16 在同一份申万一级成分股快照上再算两个侧重不同的维度，**不新增外部请求、不改宽度分与档位**。

**1) 情绪度（`sentimentOf`）—— 看极值与龙头，不看参与面**

```
情绪度 = 45% 涨停溢价 + 35% 强弱差 + 20% 龙头带动      （0–100，五档）
涨停溢价 = clamp(((涨停 − 跌停) / 行业家数 × 100 + 6) / 12, 0, 1)
强弱差   = clamp(((强势% − 弱势%) + 20) / 40, 0, 1)     （≥+3% 为强势、≤−3% 为弱势，同 §6.17）
龙头带动 = clamp(((均值涨幅 − 中位涨幅) + 2) / 4, 0, 1)  （>0 龙头领涨，<0 被少数股票拖累）
```

- 档位：**亢奋 ≥70 / 偏暖 58–70 / 中性 45–58 / 偏冷 30–45 / 冰冷 <30**。
- 为什么这么取：涨跌停是「极值」而不是「家数占比」，宽度 60% 的上涨占比已经在看参与面了，情绪再叠一个参与面等于复读；`均值 − 中位` 是唯一能区分「大票带指数」和「几只票砸盘」的廉价信号（中位不动、均值被拉低 = 少数拖累）。
- 三个分项缺任一（`strongPct/weakPct` 为 null、`count` 为 0、`ok===false`）直接返回 `null`，**不拿 0 兜底**——兜底会凑出一个「中性」的分项，比没有更误导。

**2) 拥挤度（`crowdingOf`）—— 成交额占比的位置，不是资金流真值**

个股层面没有逐笔资金流，但每只成分股的成交额（`amount`）都在快照里，所以拥挤度用**行业成交额占全市场比重**这个可复算的口径：

```
占比 share = 行业成交额 / 全市场成交额 × 100      （31 个行业合计 ≈ 100%）
拥挤度 = 50 + 15 × z，z = (今日占比 − 该行业近 N 日占比均值) / 标准差
```

- 档位：**极度拥挤 ≥80 / 拥挤 65–80 / 正常 45–65 / 冷清 30–45 / 极度冷清 <30**；每 1 个标准差 15 分，±2σ ≈ 80/20 分。
- **两档口径，界面必须写明是哪一档**：自身历史够 `crowding_min_hist = 8` 个交易日 → `basis="hist"`（相对自己的平时水平）；不够 → `basis="rank"`（31 个行业之间的**横向分位**，只说明「今天谁更挤」，**不能**说「比它自己平时更挤」）。payload 里 `universe.crowding_basis` 反映**实际用到的口径**（按行业口径过半决定），`universe.crowding_hist_days` = 历史天数。
- 历史占比几乎没有离散度（标准差 < `minSd = 0.05` 个百分点）时，z 分位会被放大成离谱极值，此时**整体退回横向口径**，不编一个数。
- 历史落在 `run_state` 的同一条快照记录里：`hist[i] = { d, m, ind, shr }`，`shr` 是各行业当日占比；保留天数 `historyKeep` 从 12 提到 **30**（拥挤度要自身历史，5 日均宽仍只取近 5 天）。同一天重复抓取按日期去重，页面刷一天不会刷爆序列；市场成交额缺失时 `share/shr` 整段留空，不硬算。
- **向后兼容**：缓存 key 仍是 `mkt:bw:v1`，旧快照没有 `shr` 字段，读者一律 `?.` + `Number.isFinite` 过滤，序列从「有 `shr` 的那天」开始累积，不会崩也不会把旧数据当 0 占比。

**3) UI（市场页 › 行业宽度）**

- 汇总行加**全市场情绪度** chip（与宽度分、涨跌停家数并列），行内每个行业加一行小字：`情绪 {分} {档}` + `拥挤 {分}` + `占成交 {占比}%`，全部带 `title` 悬浮说明（分项数值 / 占比 / z 值 / 口径）。
- 新增**排序切换**：宽度（默认，按上涨占比）/ 情绪 / 拥挤——两个新维度不排序就只能靠肉眼扫 31 行。
- 板块趋势卡片（ETF 代理、18 个板块）也挂同一个情绪度 chip（板块是多行业合并口径，`mergeIndustries` 后直接复用 `sentimentOf`）；**不挂拥挤度**——板块与行业多对多重叠，占比相加没有意义。
- 卡片脚注与页面底部口径块写清：情绪度三段公式与五档、拥挤度五档与当前口径（自身历史 / 横向分位 + 需 8 天）、以及「拥挤只说明钱挤不挤，不代表要跌——极端拥挤之后既可能继续涨也可能踩踏，要配合趋势与宽度一起看」。
- 窄屏（390）分段 Tab 加了 `whitespace-nowrap`，四个模块不再折行。

**4) 验证**

`frontend/scripts/m16-temp-e2e.mjs` **71 条断言**：纯函数（中性 ≈50、涨跌停/强势占比/龙头带动的方向性、极端值夹在 0–100、全涨停=100 且全跌停=0、缺字段返回 null；拥挤度横向/自身历史两档、均值处 ≈50、±2σ 方向、无离散度退回横向、`withHistory` 的 `shr` 记录与去重、30 天截断、成交额缺失留空、口径字段与行业口径一致）＋ HTTP（每个行业带情绪度/拥挤度且与纯函数**复算完全一致**、占比合计 100%、`占比 = 行业成交额 / 全市场成交额` 可复算、档位取值合法、`universe` 三参数、快照 `shr`、板块情绪度、缓存稳定、dashboard 不破坏）。全套 e2e 累计 **637 条**。

顺带修了两条**数据依赖型脆弱断言**（与本功能无关，跑全套时红的）：`m6-e2e` 的「period 1N … rank<total」等于要求用户永远不垫底（垫底时 `rank === total` 是合法结果），改成校验名次落在 `1..total`；`m13-market-e2e` 的「闸门开启：确有补仓建议被降级」要求当天恰好存在补仓信号，改成「凡是补仓建议都必须被降级为 watch、且没有任何 buy 漏出闸门」（无补仓信号时自然成立）。

### 6.20 实时播报：量能 / 资金 / 关键位 → 一句建议（M17，2026-11-30 用户提出「看盘页面，点到哪个单品，可以消息提示，实时的分析当前的量能是不是缩了，是不是资金撤退了，等等信息，给我个建议」）

**要解决的问题**：§6.18 的三档方向评分回答「偏多还是偏空」，但用户点开一个标的时最先想知道的是更具体的三件事：**量能有没有缩**、**资金是不是在撤**、**现在贴着哪个关键位**。这一版把这三件事做成「播报」：每条提示都带依据与阈值，最后一句话给可执行建议。

**1) 数据来源与口径（`GET ?action=watch` 回包新增 `signals`）**

| 维度 | 口径 | 阈值（`WATCH_SIGNAL_CONFIG`） |
| --- | --- | --- |
| 量能（分钟周期） | 最近 5 根均量 ÷ 之前 20 根均量；**剔除最后一根未完成 K 线**（刚开盘时那根量少，会误判成缩量） | <0.5 明显萎缩 / <0.7 萎缩 / >2 暴增 / >1.35 放大 / 其余正常 |
| 量能（日 K） | 优先用腾讯**量比**（`quote.volumeRatio`，已按已交易时间加权，才回答「今天这会儿量算大还是小」）；没有量比才回落到「近 5 日 ÷ 前 20 日」 | 同上 |
| 主动买盘（量价推算） | 近 30 根（日 K 用近 5 根）里**收阳**的成交量占比；平盘记半量 | ≥60% 买盘占优 / ≤40% 卖盘占优 |
| 主力资金 | 新浪 `MoneyFlow.ssi_ssfx_flzjtj` 的 `netamount`（超大单+大单净额，元）；占比 = 净额 ÷ 当日成交额（腾讯 `amount` 万元 ×1e4） | 占比 ≤-5% 大幅流出 / ≤-2% 流出 / ≥+2% 流入 / ≥+5% 大幅流入。**指数没有该口径**（接口返回 null），播报会明说「资金数据不可用」而不是假装 0 |
| 关键位 | 复用 §6.18 的支撑/压力（分形 + 布林 + 前高前低）与日内均价 | 距关键位 ≤0.3% 算「贴着」；已突破/已跌破则只报突破，**不再重复报贴着**（避免「贴着压力 0.7220」和「已突破压力 0.7220」同时出现） |

- **为什么资金用新浪而不是东财**：2026-11-30 实测东财 `push2` 对阿里云 IP 直接 TCP 重置（连 `stock/get` 都不通），而新浪 `vip.stock.finance.sina.com.cn` 正常。口径上 `netamount` = 超大单 + 大单净流入，与东财「主力净额」定义一致。

**2) 结论怎么合成（`buildWatchSignals`，纯函数）**

- 三维加权：趋势（`forecast.overall.score`）0.45、量能 0.30、资金 0.25；**没有资金数据时**权重并为趋势 0.55 / 量能 0.45（不把缺失维度当 0 分）。
- 量能分内部：当日涨跌方向 0.45 + 放量/缩量方向 0.3 + 主动买盘 0.25。
- 综合分 ±0.15 内判「没方向」，否则偏多 / 偏空。
- 建议话术按「已突破 / 贴着压力 / 已跌破」分档，例：偏空 → 「别急着加：资金还在往外走，反弹到 1470.69 附近先减一部分，跌破 1460.99 就更不该抄」；偏多且未突破 → 「方向偏多，但现价离压力 X 不远就别追：回落靠 Y 再加」。价位统一格式化成 2~4 位小数（不能出现 `10.402331942262219`）。

**3) 界面**

- 播报卡片放在 K 线图正下方（不用往下翻就能看到）：结论徽章 + 一句话结论 + 建议 + 三张小卡（量能 / 主动买盘 / 主力资金）+ 提示明细（红=风险、琥珀=注意、绿=偏正面、灰=中性，**与涨跌色分开**，避免「资金流出」被读成上涨）+ 免责声明。
- 「播报提醒」开关（默认开，存 localStorage `watch:alert-toast`）：`alert` / `warn` 级新提示会在页面右下角弹 toast，**同一条 3 分钟内不重复弹**（页面 15 秒刷新一次，否则会刷屏）。只在当前页面提示，不推送微信/系统通知 —— 要真推送得另配通道（§11）。
- 场外基金没有分钟行情，整块不显示（与方向评分一致）。

### 6.21 做 T 闸门 + K 线下四块内容收成 tab（M17b，2026-11-30 用户提出「优化一下做T，比如说当前行情烂，就暂停了，比如量少了，或者抛压重，就不建议买入；k线下方的四个card做成tab样式」）

**1) 做 T 闸门（`buildTGuard`，纯函数）**

T 点价位本身是客观的（支撑压力 + ATR 换算），这一版不动价位，只在**买入这一侧**加一道闸：硬条件命中 → `buyAllowed=false`（低吸暂停，价位灰掉并标「低吸已暂停」），软条件只提示「挑更狠的价、份数减半」。**高抛（先卖后买）始终允许** —— 烂行情里先卖是自保。

| 维度 | 硬条件（暂停低吸） | 软条件（谨慎） |
| --- | --- | --- |
| 大盘 | 上证当日 ≤ **-1.0%**（泥沙俱下别逆势接） | ≤ -0.5% |
| 量能 | 量能比 < **0.6**（缩量阴跌 = 卖压没消化完，低吸就是接刀） | < 0.75 |
| 抛压（量价推算） | 主动买盘占比 ≤ **40%** | ≤ 45% |
| 主力资金（新浪） | 状态 `heavy_out`（净额占成交额 ≤ -5%） | `out`（≤ -2%） |
| 位置 | 播报里出现「已跌破支撑」 | 现价跌破日内均价 |

- 结论三档：`pause`（第一条硬理由直接写进结论）/ `caution` / `ok`，都带 `reasons[]`（`key` + `level` + 人话解释）和一句 `advice`。
- 暂停时的做法话术：「有底仓的话可以先卖后买（高抛照做），但别指望反弹高度：到高抛点一半以上就可以落袋」。
- 数据缺失（没有量价/大盘）**不当作「行情好」也不当作「禁买」**：只有能判断的维度参与，结论退化为 `ok` 但不给多头理由。
- 上证报价复用同一批腾讯请求（`fetchTencentRealtime([code, "sh000001"])`），不额外增加一次网络往返。

**2) T 点标在 K 线上（2026-11-30 用户提出「把 T 点也标在 k 线上，就是上下到了点位，可以让人看清」）**

- 低吸/高抛两条价位线本来就是粗虚线 + 右列价签，这一版再加三样让「到没到」一眼可见：
  1. **T 工作区间**：两条线之间铺 5% 透明度的底色，视觉上是个「今天该在这上下折腾」的通道；
  2. **触点标记**：在当天**真摸到**低吸（`low ≤ 低吸价`）/ 高抛（`high ≥ 高抛价`）的那根 K 线上打一个实心圆点 + 「低吸触及 / 高抛触及」价签，摸到多次标 `×N`；
  3. 图例里补「T 区间 · 触点点」。
- 触点只在**当天**范围内找（分钟视图取最后一个交易日；日 K 视图只有最后一根是今天）—— 跨 120 天去找「摸到过」没有意义。

**3) K 线下四块内容收成 tab**

原来的「实时播报 / 方向评分 / T 点 / 做 T 助手」四张卡纵向排下来要滚三屏，现在合成一条 tab 栏（默认「播报」，选择记在 localStorage `watch:card-tab`），一屏只看一块：

- tab 徽标直接给出状态：播报显示「N 条提醒 / 无异动」；方向评分显示「偏多 +31.8」；T 点显示「值得做 / 够成本 / 太窄」；做 T 助手显示「已暂停低吸 / 低吸谨慎」。
- 场外基金只留「T 点 / 做 T 助手」两个 tab（没有分钟行情，播报与方向评分整块不显示）。
- 面板本身逻辑不变，闸门横幅在「T 点」「做 T 助手」两个 tab 里都会显示。
- **做 T 助手去掉「你买了吗 / 卖了吗 / 没做」那一整段**（用户 2026-11-30 提出「做T下面的你买了吗啥的都去掉吧」）：现在只保留「① 底仓 / 份数」→「② 按份数推算价差收益」，不再引导当场记真实成交（记账仍走「今日」页的正常买卖入口）。

### 6.22 波段核查 + 波段解读 + 删做 T 助手（M18，2026-11-30 用户提出「做T助手删掉吧，然后帮我看看k线上的波段，是否正确，还有我一放大，波段的线就乱了，再增加对波段的解读」）

**1) 做 T 助手整块删除**

上一轮已经砍掉「你买了吗/卖了吗/没做」，这一轮连卡片一起去掉：底仓录入、份数推算、`submitBase`、`planQty/tBusy/baseForm` 等状态全部移除（记账仍走「今日」页的正常买卖入口）。K 线下 tab 变成 **播报 / 方向评分 / T 点 / 波段**。

**2) 放大后波段线错乱：确诊是下标口径不一致（已修）**

`buildSwingLine` 返回的 `points[].i` 是**整段 K 线**里的绝对下标，而 `CandleChart` 里 `geo.x()` 吃的是**当前可见窗口**内的下标（`bars.slice(start, end)`）。未缩放时 `start = 0` 两者恰好相等，所以一开始是好的；一旦放大/平移，`start > 0`，整条波段线就往右错位，看上去「全乱了」。

修法：`swingSegments` 用 `a.i - start`、`b.i - start` 画线，`swingDots` 先过滤到窗口内再带上相对下标 `vi`，hover 命中（`activeSwing`）也改用 `vi` 比对。买卖点 `markers` 当初就是先减 `start` 的，这次把波段对齐到同一口径。

**3) 波段算法核查结论：算法本身是对的，另修了一个「峰不到顶」的小毛病**

- 复核方法：① 造已知拐点的标准锯齿（100→112→104→120→108→124）验证落点与价格；② 取 5 组真实数据（`sz300750@60`、`sh000300@30`、`sh588940@15`、`sz159915@1`、`sh600519@5`，各 240 根）逐点验证。
- 结果：拐点 56–65 个/组，**下标严格递增、高低严格交替**，每个拐点都恰好是本段极值（比较口径按「同一根 K 线内先后不可知」，高点只看 `(上一个拐点, 本拐点]`、低点只看 `[本拐点, 下一个拐点)`），偏差 > 0.05% 的 **0 个**。
- 顺手修掉的毛病：原来「先判反转、再更新极值」，冲高回落那根（长上影）的最高点不会被采纳，图上波峰会明显低于实际 K 线高点（实测最大差 2.15%）。现改为「先把同方向极值更新到这一根 → 再判反向是否够阈值 → 拐点必须记在更早的那根上（`extreme.i < i`）」，既让波峰落在真正最高的一根，又保证同一根不会同时确认两个拐点（下标严格递增）。
- 阈值仍是 `max(ATR14 × 1.15, 收盘价 × 周期最小百分比)`（1 分 0.2%、5 分 0.3%…日 K 2%）。

**4) 波段解读（`buildSwingRead`，纯函数）**

把拐点翻译成人话，回包新增 `swingRead`：

| 字段 | 含义 |
| --- | --- |
| `trend` / `trendLabel` | 上升波段 / 下降波段 / 震荡区间。判定：最近两个高点与两个低点同时抬高→上升，同时压低→下降，否则震荡；**带 0.4% 容差**（只比前高高一点点本质还是震荡，不硬说成「结构抬高」） |
| `headline` | 一句话结论，比如「上升波段 · 高点抬高、低点抬高 · 回撤 38%」 |
| `advice` | 怎么用：上升=「`支撑价` 不破就还是上升波段，跌破才按走坏处理」；下降=「反弹到 `压力价` 附近先减，别在下降结构里接刀」；震荡=「`下沿`—`上沿` 之间来回：靠下沿低吸、靠上沿高抛，别在中间追」 |
| `levels` | 波段支撑（最近一个低点）/ 波段压力（最近一个高点），带时间 |
| `current` | 现价在区间的位置百分比、回撤比例（从高点回落）或反弹比例（从低点反弹） |
| `legs[]` | 最近 4 段：方向、起止价、幅度%、几根 K 线、是否已确认、是否「进行中」 |
| `stats` | 已确认段数、涨跌段数、平均/最大/最小波幅、平均每段几根 K 线（只统计已确认段，末段会回改） |
| `amplitudeNote` | 「这一段走了 X%，是平均波段（Y%）的 Z 倍」——判断这波是不是走得比平常大 |

前端新增「波段」tab（徽标直接写结构，红/绿对应上升/下降），卡里依次是：结构 + 结论 + 怎么用 → 波段支撑/压力（带距现价 %）→ 最近 4 段列表 → 历史波幅统计 → 免责。日 K 和场外基金净值线也走同一套（`swingRead` 在两个分支都回传）。

### 6.23 日 K 预测三档改「未来 1 / 2 / 3 天」（M19，2026-11-30 用户提出「还是把日k级别的预测改成1天，2天，3天把」）

上一轮（M15++）把日 K 的三档从「复用分钟档」改成 1/3/5 个交易日，跑了一上午后用户觉得**5 天太远**：日线本来就慢，看 5 天对做 T、短线加减仓没有指导意义。改成 **未来 1 天 / 2 天 / 3 天**。

改动只有常量与文案，打分器、权重、八个策略维度全部不动：

| 项 | 改前 | 改后 |
| --- | --- | --- |
| `HORIZONS_DAILY` | `d1/d3/d5`，label「未来 1/3/5 个交易日」 | `d1/d2/d3`，label「未来 1 天 / 未来 2 天 / 未来 3 天」 |
| 聚合倍数 `aggregate` | 1 / 3 / 5（240 根 → 240/80/48） | 1 / 2 / 3（240 根 → 240/120/80） |
| 前端标题 | 「日线方向评分（未来 1 / 3 / 5 个交易日）」 | 「日线方向评分（未来 1 / 2 / 3 天）」 |
| 免责声明 | 「1/3/5 个交易日按 1/3/5 根日线聚合」 | 「未来 1/2/3 个交易日，分别按 1/2/3 根日线聚合」 |

口径说明（沿用原有设计，没有变）：

- 三档差别**只来自观察粒度**：2 天档把 2 根日线合成一根、3 天档把 3 根合成一根，同一套打分器换个窗口看趋势；不是三条独立模型。
- 样本门槛仍是「聚合后 ≥ 25 根」。60 根日线时：1 天档 60 根、2 天档 30 根都够，3 天档只剩 20 根 → **只有末档自己降级**为「样本不足」，结构仍是三档。
- 概率是信心刻度而非回测胜率；不预测点位、不构成投资建议。

### 6.24 找机会：把「现在价格到位、结构说得清」的标的列成候选清单（M20，2026-12-01 用户提出「删掉信号和建议记录模块，加个找机会的模块，功能你自己设计一下」）

**为什么删旧的两个**：「信号」页给的是三个策略的**买卖点约定**（跌破 MA20 就卖、RSI≤32 就买），跑了一个多月，
用户的实际动作还是「先看看哪些标的有戏」——信号页却要求先有自选/持仓，且一次只回答一只票的买卖点，
缺少「今天整体该看哪几只」这一层；「建议记录」页则是规则引擎的流水，用户从不回看。所以两个都删，换成**候选清单**。

**定位（页面文案与后端口径必须一致）**：

- 机会 = **值得打开看一眼的候选**，不是买入信号、不是点位预测、不自动下单；底部固定写「不构成投资建议」。
- 每条机会必须同时给出**观察价 / 支撑 / 压力 / 失效价**：没有失效条件的机会等于没有纪律，所以 `invalidate` 是必填字段（后端拼好中文句子，前端只展示）。
- **盈亏比 < 1 的机会直接不算**（赚 1 块要冒 1 块以上风险的不看），这是硬门槛而不是扣分项。

**候选池（`scope`）**：

| 范围 | 组成 | 说明 |
| --- | --- | --- |
| `pool` 精选池（默认） | 4 只宽基 ETF（沪深300 `sh510300`、中证500 `sh510500`、创业板 `sz159915`、科创50 `sh588000`）+ 18 个行业 ETF 代理（复用 `SECTOR_UNIVERSE`，红利 ETF 只算一次）→ 共 22 只 | 都能直接交易、都有 260+ 根日线；不扫个股：全市场 5000 只 × 日线在当前 2C 机器上取不全，硬扫只会超时 |
| `mine` 我的自选 | 持仓里的 stock/etf ∪ `settings.watchlist`（去重，≤30 只） | 想让某个个股进扫描，去看盘点 ☆ 加自选即可 |

**五类机会（互斥，一只标的只出一个类型，取分最高的那类）**：

| 类型 | 什么时候算 | 关键门槛（`OPP_CONFIG`） | 观察价 / 失效价 |
| --- | --- | --- | --- |
| 突破回踩 `breakout` | 最近 6 根里突破过 20 日高点，回踩到突破位附近且**缩量** | 距 20 日高点 ∈ [−2%, +0.8%]；量比 ≤ 1.0；距 MA20 ≥ −4% | 观察价 = min(现价, 突破位)；失效 = 突破位 ×0.985；目标 = 突破位 + 区间高度 ×0.5（等距测量，不预测点位） |
| 趋势延续 `trend` | 波段结构**上升**（高点抬高、低点抬高），价格回到支撑附近 | 波段 `trend=up`；距 MA20 ∈ [−4%, +6%]；RSI ≤ 72 | 观察价 = 波段支撑（或 MA20）；失效 = 支撑 ×0.985；压力 = 波段压力（或 20 日高点） |
| 超跌反弹 `rebound` | 5 日跌 ≥4%、RSI 进超卖区、**缩量**贴着 20 日低点 | 5 日跌幅 ≤ −4%；RSI ≤ 36；距 20 日低点 ≤ 3%；量比 ≤ 1.05 | 观察价 = 20 日低点；失效 = 低点 ×0.985；压力 = MA20 |
| 资金异动 `flow` | 主力资金净流入占当日成交额 ≥3%，但**价格还没反应** | 净流入占比 ≥ 3%；当日涨幅 < 3.5%；距 MA20 ≥ −4% | 观察价 = 现价；失效 = 现价 ×0.97（就近 3%，不拿远处的 MA20 当止损）；压力 = 20 日高点 |
| 做 T 窗口 `twindow` | 波段结构是**震荡**，区间宽度够覆盖双边成本 | 区间宽度 ∈ [1.2%, 7%]；T 价差 ≥ 3 倍双边成本（`T_CONFIG.costPct`：ETF 0.06%/边） | 观察价 = 区间下沿；失效 = 下沿 ×0.98；压力 = 区间上沿 |

**打分（0–100）**：每类一个 56–64 的基准分 + 该类特征的加权小项（如突破回踩看缩量程度、超跌反弹看 RSI 有多低），
再扣**环境分**（大盘闸门 `pause` −10、`caution` −4）、按盈亏比微调（<1.2 −10、<1.6 −4、≥2.5 +3）；
最后 `minScore=55` 才进清单，按分数降序、同分比盈亏比，最多 12 条。
评级 A（≥76）/ B（≥62）/ C（其余）——**评级只表示「结构清不清楚」，不是赚钱概率**。

**环境（`env`）**：复用 M13 的趋势市快照（`mkt:v1`）与 M14 的宽度快照（`mkt:bw:v1`），只读缓存、不触发 21 次上游拉取。

- 闸门三态沿用 M13 口径：`gated`（<40 分）→ `pause`「暂停开新仓」；40–52 或**取不到分数**→ `caution`「谨慎」（没数据时宁可少动手）；否则 `ok`「可做」。
- 宽度 = 全市场**上涨 / 下跌家数**（取不到给 null，页面显示 `--`）。
- 「最挤」= 宽度快照里拥挤度最高的 3 个行业（`crowding.score` + 档位）。只当情绪参考：「人多的地方别追」。
- `note` 由后端拼一句人话（如「大盘趋势偏弱、闸门不让开新仓——这里的机会先看着，别急着动」），前端只展示不再判断。
- 回包顶层的 `note` 只写**扫描口径**（日线结构 + 当日行情 + 主力资金、同一套阈值、最多 12 条），「不是买入信号」那句免责由页面固定文案承担，两边不重复。

**性能与缓存**：

- 一次 `fetchRealtimeByCodes` 取全部候选的当日行情（22 码一次请求）；日线走既有的 20 分钟 `run_state` 缓存（`sig:kline:*`，300 根，`mapLimit(4)` 并发）。
- 主力资金（新浪 `vip.stock.finance.sina.com.cn` 资金流向）**只给第一遍评分排前 10 只**拉：22 只全拉要 22 次上游请求，收益很小。第二遍带上资金再打一次分（纯函数，重复打分不花钱）。
- 进程内 `Map` 缓存：盘中 60 秒、收盘 5 分钟；**只缓存精选池**——自选会被用户随时改，缓存 60 秒会让人以为刚加的标的没生效。取数成功率不到 40% 时不写缓存，避免把一次网络抖动固化 5 分钟。
- 页面**不轮询**：进入 / 切范围 / 手动点「重新扫描」才请求（扫描是重活，且后端已有缓存）。

**降级**：

- 大盘/宽度取不到 → `env.regime.ok=false` 但闸门按 `caution` 兜底，页面照常出清单并写明「大盘趋势分取不到，闸门按谨慎处理」。
- 某只标的日线不足 80 根 → 计入 `pool.failed`，不影响其它标的。
- 全网取数失败 → `503 {ok:false, error:"opportunities_unavailable"}`，前端保留上一份清单 + toast，不清空。
- 自选为空 → `200` + `items: []` + 一句「去『看盘』搜一个标的，点 ☆ 加进自选」，不留白屏。

**已知局限（页脚与本节都写明）**：五类门槛是**全池共用的一套阈值**（没有按标的单独拟合，否则就是曲线拟合）；
`winRate` 是同类策略在该标的历史胜率（回测样本 <3 次时不给，页面写「胜率样本不足」），不是这次的概率；
池子里只有 ETF，个股要看只能加自选；不含交易成本以外的滑点。

**验证**：`frontend/scripts/m20-opps-e2e.mjs` **218 条断言** —— 场内部分：指标口径（量比剔除当日、低价 ETF 保留三位小数、横盘/单边下跌）、
五类各自「该触发 / 反例不触发」（放量回踩、放量下跌、净流入占比太小、当日已大涨、区间太窄）、评分与分级、盈亏比硬门槛、
环境闸门三态与拥挤度排序、批量排序与 12 条上限、内部字段不外泄、HTTP 回包形状与两种 scope、缓存命中；
场外部分与复盘部分见 §6.25 / §6.26；
旧接口（`signals`/`backtest`/`advice_history`/`ack_signal`）已不再返回数据。

### 6.25 场外渠道：场外基金只能按净值找位置（M21，2026-12-01 用户提出「帮我再区分一下场内场外的，进找机会页面第一次先问是场外还是场内，以后默认进入对应的板块」）

**为什么必须分开，而不是在场内那五类里加个「基金」**：场外基金没有盘口、没有成交量、没有分钟行情、没有主力资金口径，
按当日净值申赎（15:00 前算今天、T+1 确认份额），做不了 T —— 用「突破回踩 / 资金异动 / 做 T 窗口」去描述它，等于拿错尺子量东西。

**入口与记忆**：

- 第一次进页面（`localStorage["opps:channel"]` 不存在）→ 页面内选择卡：「场内 · ETF / 股票」/「场外 · 场外基金」两个大按钮 + 「选完以后默认按这个进，随时能在页面上切换」。不是 `window.confirm`，也不是写死默认值。
- 选完写 `localStorage`，以后进页面直接按记住的渠道扫；页面顶部常驻「场内 / 场外」两个 pill，随时可切（切换时类型筛选回「全部」、清旧数据走骨架，避免场内卡片顶着场外标签渲染）。
- 扫描失败时错误块里也给「切到另一个渠道」的按钮 —— 否则渠道 pill 只在有数据时渲染，用户会被锁死在失败的那个渠道里。

**接口**：`GET ?action=opportunities&scope=pool|mine&channel=exchange|otc`（默认 `exchange`，行为与 M20 完全一致；非法值 `400 invalid_channel`）。

**候选（`channel=otc`）**：场外**没有精选池** —— 同一只指数有几十只场外基金，挑哪只本身是另一件事，硬编一个「场外池」就是替用户做了一件没依据的选择。
所以 `scope=pool` 恒返回 `items: []` + 一句说明；实际只扫 `scope=mine` = **持仓里 `asset_type=fund` 的基金 ∪ `settings.watchlist` 里的 `f\d{6}` 代码**（M21 起自选允许场外代码，去重、≤20 只）。

**指标（`otcMetrics`，净值序列 ≥120 个交易日）**：`nav/navDate/chgPct`、`ma20/ma60`、`devMa60Pct`（净值偏离 60 日均线）、
`ma20GapPct`、`rsi(14)`、`ret20/ret60`、`drawdownPct`（距近 250 日高点）、`low60/high250`、`upDays/downDays`（按净值逐日数）、
`slopeMa20Pct/slopeMa60Pct`（均线相对 20 个交易日前的变化）。

**三类机会（互斥，取分最高那一类；门槛在 `OPP_CONFIG_OTC`）**：

| 类型 | 什么时候算 | 关键门槛 | 观察净值 / 目标 / 失效净值 |
| --- | --- | --- | --- |
| 打折定投 `dca` | 长期向上的基金，净值**小幅**跌到 60 日均线下方 | 偏离 60 日线 ∈ [−12%, −1.5%]；60 日线这 20 个交易日仍在往上（≥ −0.5%）；RSI ≤ 62 | 观察 = 当前净值；目标 = 近一年高点；失效 = min(近 60 日低点, MA60) ×0.97 |
| 超跌补仓 `dip` | 从近一年高点深度回撤且 RSI 进超卖区 | 回撤 ≥ 12%；RSI ≤ 38 | 观察 = 当前净值；目标 = MA60（均值回归，不猜新高）；失效 = 近 60 日低点 ×0.97 |
| 趋势持有 `trendhold` | 净值在 60 日线上方、20 日线没掉头 | 偏离 60 日线 ≥ 0；20 日线斜率 ≥ −0.3%；RSI ≤ 78；距 MA20 ≤ 8%（别追太远） | 观察 = 当前净值；目标 = 近一年高点（**已经贴着新高时不给目标**，页面显示 `--`）；失效 = MA60 ×0.97 |

**盈亏比是粗口径（`OTC_RR_NOTE`）**：场外没有盘中止损，拿「3% 止损」去算会得出一堆 10 倍以上的假数字。
所以目标最多算到 **+15%**、认错至少按 **−4%** 估 → 盈亏比上限 3.75，`title` 里注明是相对值、不是精确值。`rr < 1` 仍然不出。

**缓存与降级**：净值序列走 `run_state` 键 `opp:nav:{纯数字代码}`，30 分钟（净值一天只更新一次，约 20:30 后）；
请求只落在这几只基金上，不做进程内缓存（用户随时会加基金，缓存会让人以为刚加的那只没生效）。
净值不足 60 条不写缓存；不足 120 条的基金计入 `pool.evaluated` 之外（不计入 items），页面「候选 / 评估」两个数字会说清楚。

**已知局限**：没有场外基金宇宙（只能扫自己关心的那几只）；同一指数的几十只场外基金无法自动挑优（那是选基问题，不是找位置问题）；
QDII 净值发布晚一天，最新一天可能还没有净值；「失效净值」是纪律提醒，不是盘中止损价。

### 6.26 看盘复盘：按今日行情给一段「今天到底发生了什么」（M21，同日用户提出「看盘再加入一个复盘的功能，根据今日行情进行解读」）

**定位**：复盘**解释今天**，不预测明天。所以全部文案都是「今天怎么走的、量能怎么样、关键位守住没有」，
一句预测都不写，次日只给「关注位」（今天的高低点 = 站上/跌破的判定线），并在 `note` 里写明「不是预测、不构成投资建议」。

**数据来源（全部已有，不新增上游请求）**：日线（含当日；收盘后当天那根还没并进日线时，用当日报价补一根算连涨连跌）、
当日报价（开/高/低/收、量比、成交额）、主力资金（新浪资金流向）、5 分钟分时（算上午 / 下午 / 尾盘 30 分钟的形状，`intraday`）。

**字段**：`{ ok, tone, verdict, headline, points[3-6], flags[2-5], stats{…14 项…}, intraday|null, note }`。
`stats` 里拿不到的字段一律 `null`（页面显示 `--`），不编 0。

**今日性质 `verdict` 的判定（先判形态，再看分数）**：

| 判定顺序 | 条件 | verdict / tone |
| --- | --- | --- |
| 1 | 低开 ≤ −0.5%，收涨 > +0.3% 且收盘在当日区间 ≥55% 位置 | 低开高走 / up |
| 2 | 振幅 ≥2%、收盘在区间 ≤30% 位置且当日下跌 | 冲高回落 / down |
| 3 | 综合分 ≥2 | 偏强 / up |
| 4 | 综合分 ≤−2 | 偏弱 / down |
| 5 | 其余 | 震荡 / flat |

综合分 = 涨跌幅方向（±1）+ 收盘位置（≥70% 加 1 / ≤30% 减 1）+ 量能（放量时同向 ±1，缩量下跌 +0.5）+ 距 MA20（±1）+ 距 MA60（±0.5）+ 主力资金（±1）。
这是**解释用的刻度**，不是预测概率。

`flags` 是能一眼看完的标签（放量/缩量/站上或跌破 MA20/在 MA60 上下/主力净流入流出/振幅偏大/连涨连跌 N 天），最多 5 个。

**场外基金分支**：只用净值（`stats.open/high/low/amplitudePct/volRatio` 全是 `null`、`intraday` 为 `null`），
`headline` 改成「净值 1.7049（+1.19%），已经连涨 3 天，在 60 日均线下方 2.40%」这种口径，
`points` 讲净值 / 均线偏离 / 近 60 日高点回撤 / 连涨跌，并固定补一句「场外按 15:00 前净值申赎，没有盘口和量能，只讲趋势和回撤」。

**前端**：看盘页 K 线下方的 tab 条新增「复盘」（位置在「播报」之后、「方向评分」之前），badge 直接显示 `verdict`（按 tone 上色），
`show: !!review.ok` —— K 线不足 20 根时这个 tab 不出现（后端 `ok:false, reason`）。

**已知局限**：分时形状依赖 5 分钟数据（取不到就只按日线解释，`intraday=null`）；盘中打开时数据不完整（收盘后才算完整复盘）；
涨跌停/连板个股的量比会失真；不解释消息面（没有新闻源），也不做个股与板块的相对强弱对比。

**验证**：`frontend/scripts/m20-opps-e2e.mjs` 第 7/8 段 —— 场外（净值不足 120 条不出指标、20/60 日均线与回撤/RSI/连涨天数、
三类各自「该触发 / 反例不触发」、贴新高不给目标且无盈亏比、盈亏比上限 3.75 与粗口径说明、item 形状 8 项、批量上限 8 条与分类加总、
输入顺序无关；HTTP：`scope=pool` 在场外返回 0 条并说明、非法 channel 400、`mine` = 持仓基金 ∪ 自选基金、场外条目全是 `f` 代码、场内回包仍标 `exchange`）；
复盘（放量收在高位 → 偏强 / 冲高回落单独成类 / K 线不足明确拒绝 / stats 是 0-100 百分位且无 NaN / 一句话带涨跌幅 / 底注写明不是预测 /
场外基金没有开高低、headline 用净值、固定提醒 15:00、无分时；HTTP：`sh512000` 与 `f110020` 都带 `review`）。
场外「同行业参考」的断言见 §6.27。

### 6.27 场外「按板块看」：板块到了开仓 / 补仓节点才列并推荐同板块基金，走弱时反过来提醒该减（M23，2026-12-01 用户提出「根据不同板块，到了可以补仓的节点，显示对应的板块，然后里面有一些比较强势优质的基金供挑选，然后可以加自选」「场外的是补仓+开仓哦」「板块要卖出的也提醒下」）

**为什么要按板块、而不是按「你持有的行业」**：M22 先做了「从你的基金认行业 → 同行业挑几只」，用户指出方向反了 ——
场外要的是「**哪些板块现在到了可以动手的位置**」（板块层面择时），再在板块里挑基金（个基层面选品），最后能一键加自选盯着。
所以判定收在**板块指数**这一层，基金只是板块的下钻。

**场外既能开仓也能补仓**：同一档节点有两种说法 —— 你手上**没有**这个板块的基金 → 「超跌了 · 可开仓」；已经有 → 「超跌了 · 可补仓」。
`otcBoardActionLabel(state, holds)` 负责这层文案，同时把没持仓那只基金的位置徽标从「超跌补仓」改成「超跌 · 可开仓」，`why` 后面补一句「你手上没有这个板块的基金，所以这是开仓不是补仓」。

**板块池**：4 个宽基（沪深300 / 中证500 / 创业板 / 科创50）+ `SECTOR_UNIVERSE` 的 18 个行业 = **22 个板块**。
判定直接用 `marketSnapshot()` 里已经算好的 `trendOf` 结果（10 分钟缓存，**不额外花上游请求**）。

**补仓节点（三档，低于门槛就当没到，不展示或降级成「先别动」）**：

| 档 | 条件 | 意思 |
| --- | --- | --- |
| 超跌补仓 `dip` | 近一年回撤 ≤ −12% **且** RSI14 ≤ 38 | 跌够了且在超卖区，抛压在释放（趋势未必转好 → 分批补，不是一把梭） |
| 打折定投 `dca` | 趋势向上/修复中 **且** 跌破 MA60 **至少 1%** **且** 回撤没深过 −25% | 趋势没坏，价格打折，同样的钱多买份额 |
| 趋势还在 `trendhold` | 趋势向上、站上 MA60，但**离 MA60 不超过 +2%**，RSI ≤ 68 | 回调到均线附近可以按计划接；离得远就是追高，不算补仓点 |
| 先别动 `watch` | 其余 | 还没到补仓位 |

排序：`dip`(100 + 回撤超出量 + RSI 低于门槛量) > `dca`(80 + 跌破 MA60 的距离 + 斜率) > `trendhold`(50 + 斜率)；取前 3。
**到位板块不足 3 个时，用 `otcBoardGap()` 补「最接近的」几个**（state 仍是 `watch`，卡片标「先别动」）—— 这样今天只有黄金跌到位时，页面也不会只剩一张卡，
而且这些板块正是「加自选盯着」最有用的对象。

**每个板块下钻到基金**（同一套过滤，M22 已写）：
- 搜 `{板块}ETF联接` + `{板块}` 两次 → 只要**场外份额**（6 位、非 5xxxxx/15xxxx）、**被动指数型**（FTYPE 含「指数」或名字含 指数/ETF联接/联接；
  排除货币/债券/QDII/FOF、排除名字带 增强/量化/优选/精选/主动 的主动产品、排除 港股/海外/纳指 这类不同市场的联接）、名字确实含该板块关键词；
- 每板块最多 6 只进打分，规模/夏普只给分数靠前的 5 只 + **你持有那只**补；
- 排分：近一年收益 40 + 近一年最大回撤 30 + 夏普 20 + 规模 10，再换成**同类百分位**（100 = 同板块最好）；
- 展示 3 只，按去份额后缀的名字去重（A/C 不重复占位），**你自己持有的那只不重复推荐**，但会出现在 `mine` 并显示「同类 3/7」。

**对比结论 `line`**（后端拼好，前端不改写）：你那只排第 1 → 「没必要换，下面只是备选」；有更好的 → 「同类里 Y 排第 1/7（…），你的 X 排第 3/7（…）—— 收益高 3.6 个点、回撤小 2.2 个点」；
没有对比对象 → 「这个板块里按近一年收益 / 最大回撤 / 夏普 / 规模挑的 N 只，同板块差别主要在跟踪误差和费率」。

**卖出侧（板块要卖也要提醒）**：`picks.sells` 只扫**你自己持有的板块**（没买的板块不需要让你卖），
`otcBoardSellState()` 给三档里的一档（也永远比买入侧保守 —— 说「先减一点」，不说「清仓」）：

| 档 | 条件 | 动作文案 |
| --- | --- | --- |
| 趋势坏了 `exit` | 趋势向下 + 跌破 60 日线 + 跌破 120 日线 + 中期斜率 < −0.5% | 别再补了，先减一半，剩下的看能否站回 60 日线 |
| 涨到高位 `reduce` | 趋势向上 + RSI ≥ 78 + 离一年高点不到 2% | 分批止盈：先减 1/3，剩下的按 20 日线跟 |
| 走弱了 `reduce` | 趋势向下，或跌破 20 日线且 60 日线斜率转平/下压 | 先落一部分浮盈、别再补，站回 20 日线再考虑加回 |
| 不提醒 | 结构没坏、也没超买 | —— |

每个卖出板块带：板块名 + 档位徽标 + `why` + 5 个信号 + `mine`（你持有的那几只，带近一年收益）+ `action`（一句动作）+ 最多 3 个（按严重度排序）。
页面把「该减的板块」渲染在买入卡片**之前**（竖排单列，比参考更显眼），且**买侧没有买点时也照样显示** —— 该减的事不该被「今天没有买点」吞掉。

**闸门**：`picks.gate` 由 `buildEnv()` 给（`暂停开新仓 / 谨慎 / 可做` + 一句人话）。大盘闸门关着的时候，板块到了补仓位也只提示
「先加自选盯着，别急着买」——避免「板块买点」被当成「大盘可以开新仓」。

**加自选**：不加新接口、不加 DDL。前端照「看盘」页的做法：`settings` 取整份 → 合并 `watchlist` → `set_settings` 整份写回；
上限 20（和看盘一致，满了提示先去删）；`code` 用 `f`+6 位纯码（和看盘 ☆ 存的格式一致，所以加完在看盘里能直接看到）。
另加一道 `watchReady` 保险：整份自选还没读到时按钮禁用，避免「整份自选被覆盖成 1 只」。

**缓存与开销**：板块判定 = 0 次额外请求（复用市场快照）；基金搜索结果 `opp:otcsearch:{关键词}` 7 天（空结果只挡 10 分钟）；
规模/夏普 `opp:otcbasic:{代码}` 12 小时；整份板块清单按用户缓存 1 小时（进程内）。三个板块并发生成：
**全新冷启动约 7 秒**（主要是 6 次基金搜索，全局缓存 7 天，所以只有第一次这么慢），搜索/净值命中缓存后 1-3 秒，整份清单命中 0.1 秒。取数失败不写缓存。

**降级**：板块行情取不到 → `picks.ok=false` + 「这次没取到板块行情」；22 个板块都没到位 → 给「最接近的 2 个」并说明；
某个板块搜不到合格基金 → 该板块不出现在列表里（其它板块照常）；东财搜索不通 → 整块保留、只显示说明文案，不报错。

**口径（页面固定文案，别改写成推荐）**：「板块到了可以开仓 / 补仓的节点，再从同板块里按近一年收益 / 最大回撤 / 夏普 / 规模挑了几只被动指数基金 —— 只是候选，
不是推荐买入，也不预测收益；点『加自选』先盯着」+ 「不是让你换基金」；卖出侧固定写「只提醒你自己持有的板块」。

**已知局限**：只覆盖被动指数基金（增强/量化型不比）；板块归类靠名字关键词，稀奇名字会归错或归不出；每个关键词搜索结果约 10 条，冷门板块同类少（会出现「1 只」）；
规模/夏普是东财 12 小时快照；回撤自己按净值算（不混用东财 `MAXRETRA1`）；板块择时用的是日线均线/RSI，震荡市里会反复触发「到了/没到」。

**验证**：`frontend/scripts/m20-opps-e2e.mjs` 第 9/10 段 —— 份额类别解析、综合分单调性与边界、同类百分位、排序过滤、
**板块判定四态与门槛**（超跌要回撤+RSI 双条件、打折要真跌破 MA60 ≥1%、趋势还在离 MA60 不能超 2%、取不到给 null）、
**开仓/补仓两种说法**（同一档：没持仓说开仓、有持仓说补仓；基金的「超跌补仓」徽标在没持仓时改成「超跌 · 可开仓」）、
**卖出侧三档**（趋势坏了 / 涨到高位分批减 / 走弱了先减一点；结构没坏不给提醒；趋势坏了排最前）、
**优先级与 gap 排序**（超跌 > 打折 > 趋势还在；gap 已到位 = 0、取不到 = Infinity）、
HTTP（picks 一定存在、state/stateLabel/stateTone 齐全、signals ≥4、到位板块排在「先别动」前面、每板块 ≤3 只且降序、f 前缀、gate 字段、universe 三个数字、第二次走缓存、场内与场外 pool 都不带 picks）。

### 6.28 从养基宝同步持仓（M24，2026-12-01 用户提出「基金加仓可以图片识别吗」→「或者可以同步养基宝的数据」→「你去 github 上找一找，有没有养基宝的 api」）

**为什么最后没做图片识别**：加仓/建仓真正需要的只有四样东西（基金代码、份额、成本、日期），截图 OCR 的识别率撑不住
（基金名能认、份额/净值/日期容易串行错列），而且错的成本价会污染后面所有盈亏比和 T 成本。既然养基宝**有现成接口**，
直接读它的持仓比 OCR 准一个量级 —— 所以优先做「同步」，OCR 留作以后的可选补充。

**接口来源（第三方逆向，非官方开放平台）**：GitHub `Ye-Yu-Mo/yjb-api`（README + API.md + `yjb_tool.py`，自称「仅供学习和个人使用」）
记录了养基宝浏览器插件的老接口 `http://browser-plug-api.yangjibao.com`：

| 用途 | 接口 | 说明 |
| --- | --- | --- |
| 登录二维码 | `GET /qr_code` | 返回 `{url, id}`；`url` 形如 `http://weixin.qq.com/q/xxx`，用**养基宝 App 扫码** |
| 扫码状态 | `GET /qr_code_state/{id}` | `state "1"` = 等扫码；`2` = 成功，`data.token` 是登录态 |
| 账户列表 | `GET /user_account` | 基金账户（一个用户可有多个） |
| 基金持仓 | `GET /fund_hold?account_id=N` | `fund_code / hold_share / hold_cost / …` |
| 探活 | `GET /notice` | 用来判断接口通不通 |

签名口径：`Request-Time` = 秒级时间戳；`Request-Sign` = `md5(路径 + token + 时间戳 + SECRET)`（查询串不参与签名）；`Authorization` = token。

**三条硬约束**（写进代码注释，别后人改坏）：
1. **只读**。除了登录，只读账户和持仓；**绝不调用它的写入接口**，也**不代登录抓取**（那要账号密码）。
2. **token 只存在服务端**：落在 `settings.data.yjb`，`action=settings` 的响应里被剥掉，前端只拿得到 `yjbLinked` 和账户名；
   `set_settings` 是全量覆盖，所以服务端在写入前会把库里的 `yjb` 原样接回，避免「前端存一次自选就把登录态冲掉」。
3. 第三方私有接口**随时可能变、可能限流**：每一步失败都要能优雅降级到手工记一笔，文案要说清「同步失败不影响手工录入」。

**流程（4 个动作 + 2 个查询）**：
1. `POST yjb_qr` → `{id, url}`；前端用 `qrcode` 把 url 渲染成二维码；
2. `GET yjb_qr_state?id=` 每 2 秒轮询（最多 3 分钟）→ `done` 时后端落 token + 回账户列表；
3. `POST yjb_preview` → 拉持仓 → `mapYjbHoldings()` 映射成 `f` + 6 位代码的候选（份额、成本、持仓日期、金额）
   → 和本项目已有持仓 `diffYjbHolding()` 对比成 **新增 / 更新 / 跳过**（份额或成本差 0.5% 以内算没变）；
4. `POST yjb_apply` → 只写用户勾选的条目，口径和手工 `add_position` 完全一致（**申购费计入成本**、补一条 `source:"yjb"` 的 buy 流水）；
5. `GET yjb_status`（有没有连、连的账户）、`POST yjb_unlink`（只删 token，不动持仓）。

**映射绝不猜数**：代码不足 6 位、份额 ≤0、成本 ≤0、日期认不出但份额成本都在 → 该给 `null` 就给 `null`（日期为空时不硬填今天，
由导入时兜底成当天）；映射不出的行不静默丢弃，`yjb_preview` 会回 `unmapped` 计数，前端提示「还有 X 条识别不出」。

**已知局限**（必须如实说）：
- 用的是**第三方逆向私有接口**，不是官方授权，可能违反养基宝的服务条款；接口变更/限流时功能会失效（失效时提示重新扫码或手工录入）。
- 老接口是 **http 明文**：token 在「我们的服务器 → 养基宝服务器」链路上是明文传输；token 本身存 MySQL 里（未加密，和现有 settings 同级）。
- **只能读、不能写回**：在这里改持仓不会同步到养基宝，两边会不一致；同步是「一次性对齐」，不是双向。
- **扫码登录自动化测不了**：`m24` 只覆盖签名、映射、去重、diff、未登录/过期分支和二维码创建+轮询 pending；
  真正的「扫码成功 → 拉到持仓」必须在真机上手测（本文附验收步骤）。
- 只覆盖**场外基金持仓**；股票账户部分（`/stock_hold`）没接（本项目股票是场内，走行情）。

**验收步骤（手动）**：养基宝 App 扫码 → 显示账户 → 读取持仓 → 预览里核对份额/成本 → 勾选导入 → 持仓页出现这些基金、
点开「交易」能看到一条 `yjb` 来源的买入流水 → 断开连接后再点「读取持仓」应提示重新扫码。

**不新增 DDL、不新增环境变量**；`qrcode` 是前端唯一新依赖（只在弹窗里按需渲染二维码）。

### 6.29 看盘加「分时」折线图（带压力/支撑），波段图下线（M25，2026-12-02 用户提出「能不能增加一个分时图，分时图上有压力和支撑位，波段图不要」）

**改了什么**：
1. 看盘周期选择里第一档 `1 分` 改成 **`分时`**：同一份 1 分钟数据，但用**折线**画（`lineMode`），只画当天，配成交量区；
2. 图上标**当日压力/支撑**（`intraday.supports / resistances`）+ **昨收基准虚线**（`baseline`）+ 当日均价 VWAP；
3. **波段图整体下线**：`swing` / `swingRead` 不再出现在 `action=watch` 的响应里，看盘的「波段」tab、波段结构卡、
   K 线上的紫色波段线、图例与反转阈值说明全部删掉。

**压力/支撑怎么算的（`intradayLevels()`，`functions/watch.mjs`）** —— 只用当天看得见的四类位置，不预测：
| 候选 | 来源 | 名字（画在右侧价签） |
| --- | --- | --- |
| 昨收 | `quote.prevClose` | 前收 |
| 当日最高 / 最低 | `quote.high / low` | 当日高 / 当日低 |
| 当日均价 | `quote.avgPrice`（VWAP） | 均价 |
| 5 分钟结构高低点 | `fetchMinuteKline(code,5)` 的分形拐点（严格高于/低于左右各一根） | 5分结构高 / 5分结构低 |

分堆规则：**低于现价的是支撑、高于现价的是压力**；各自按离现价由近到远排，**每侧最多 3 条**，同价位 0.15% 内去重
（不然「前收」和「均价」几乎重合时会画两条线糊在一起）；每条带 `distPct`（距现价百分比）。
现价取不到（盘前、停牌、上游缺字段）→ `intradayLevels()` 返回 `null`，`intraday: null`，前端显示空状态，**不编数据**。
日 K（`scale=240`）那档没有「日内」概念，`intraday` 一律 `null`；场外基金只有每日净值，同样 `null`。

**为什么把波段去掉**：用户明确不要（「波段图不要」）。波段线在做多周期 K 线时会把图压得很花，而它的判断在「找机会」页已经用得上
（`buildSwingLine / buildSwingRead` 仍保留在 `watch.mjs`，`opps.mjs` 的方向评分还在用），所以**只从看盘下线和从 watch 回包里移除**，
函数本身没删 —— 别误以为是死代码又给删了。

### 6.29.1 分时固定一天、不缩放、时间轴按整天铺（同日晚些时候用户反馈：「分时图最好是不能放大缩小的，固定一天，然后下面的坐标时间点有问题」）

**「坐标时间点有问题」的真因不是画轴代码，是数据不够**：1 分钟线只取 `datalen=240`，而一天有 240 分钟 ——
盘中 14:00 之后，最近 240 根只能覆盖到当天 10:00 左右，早盘被挤掉，轴自然从 `10:00` 起。
现在 `scale=1` 取 **400 根**（`fetchMinuteKline(code,1,400)`），全天 240 根都在。

**轴改成固定 240 槽，不再按回包根数均分**（`intradaySlots()`，`functions/watch.mjs`）：

| 段 | 槽 | 说明 |
| --- | --- | --- |
| 上午 | `09:31 … 11:30` → 槽 0…119 | A 股 1 分钟线的标号是**分钟结束时刻**：没有 `09:30`，第一根是 `09:31` |
| 下午 | `13:01 … 15:00` → 槽 120…239 | 同理没有 `13:00`，下午第一根是 `13:01` |
| 午休 | 不占槽 | 11:30 的槽 119 与 13:01 的槽 120 相邻，折线直连、不画缺口 |

回包 `intraday` 里给 `slots`（240 个 `HH:MM`）和 `ticks`（该打刻度的 10 个：`09:31 10:00 10:30 11:00 11:30 13:00
13:30 14:00 14:30 15:00`），前端据此画固定轴：bar 按 `HH:MM` 换算出槽位（上午 `m0-571`、下午 `m0-781+120`），
**没走到的时间槽留空** —— 早盘曲线只占左边一段、收盘铺满，跟券商分时图一致；盘中看图时轴不会「越走越长」。

**不缩放**：分时传了 `slots` 后 `zoomBy / 滚轮 / 拖拽 / ＋－` 全部短路，`MIN_VISIBLE` 那条放大路径走不到；
悬停十字光标与读数保留。刻度按「分钟边界」定位，`11:30` 与 `13:00` 落在同一道午休缝上 → 合并成一个 `11:30/13:00`
标签（否则两个标签叠死）。没有 `slots` 的老回包回落成原来的「按根数均分 + 可缩放」，不白屏。

**「今天」按东八区取，不按「最后一根 bar 那天」**：取 400 根会跨进上一交易日，盘前/非交易日按「最后一天」就会拿昨天的分时
冒充今天。现在直接判东八区今天，没有今天就显示空状态（「不拿昨天的走势凑」）；`CandleChart` 里再按同一天过滤一次做双保险。

**验证**：`m15-watch-e2e.mjs` 289 → **313 条**（在 301 条基础上再加：`intradaySlots()` 的 240 槽/上午下午边界/午休不占槽/
严格递增/刻度含开盘第一根与收盘/两次调用一致；HTTP 回包带 `slots` 长度 240、首尾 `09:31…15:00`、`ticks` ≥6；
下午跑时断言当天第一根 ≤ `10:00` —— 只看数据够不够，不看画得好不好看）；全套 **1071 条全过**。

### 6.30 持仓页两处交互修复（弹窗跑到内容中间 / 从别的页进持仓还在弹「添加持仓」）

**① 弹窗位置错了**：`Positions.tsx` 里手写的 `Modal` 用 `fixed inset-0`，但它渲染在 App 的
`<div key={tab} className="anim-rise">` 里面 —— 那个 div 有 `animation … both`（`rise` 带 `transform`），
**带 transform 的祖先会成为 `position: fixed` 的包含块**，于是遮罩按内容高度（实测 3000px）算盒子，
弹窗「居中」到内容中间去了，用户得滚滚动条才看得到。
修法：`Modal` 改 `createPortal(overlay, document.body)`，挂到 body 与内容高度脱钩；顺带打开时
`document.body.style.overflow = "hidden"` 锁滚动（存/恢复原值）、`Escape` 关闭、打开即聚焦弹窗里第一个输入框，
`onClose` 用 ref 存住避免父组件重渲染时 effect 重跑把焦点抢回去。Positions 里所有弹窗共用这一个 shell，一处改全生效。

**② 从别的页进「持仓」还在弹「添加持仓」**：`addSignal`（总览点「添加持仓」时 +1）原来只判 `addSignal > 0`，
组件卸载时信号仍是 1，下次挂载又满足条件 → 又弹一次。
**第一版修法踩了坑**：在 Positions 里用 `consumedSignal = useRef(0)` 记住「消费到哪个信号」—— 但切走 tab 时
Positions 会**卸载**，`useRef` 跟着丢，回到持仓页又从 0 比 → 照样弹（实机验证时发现的）。
**最终修法：信号消费后让 App 清零** —— Positions 弹窗打开后调 `onAddSignalConsumed()`，App 里
`setAddSignal(0)`；下次总览再点「添加持仓」从 0 加回 1，条件成立。
验收（线上实机走过一遍）：总览点「添加持仓」→ 跳持仓弹一次、弹窗居视口正中 → 取消 → 去总览再点「持仓」→ **不弹**；
看盘 → 持仓 → **不弹**；再从总览点「添加持仓」→ 弹一次。

**验证**：这两处是纯前端交互，`tsc` 干净 + 线上实机走查（见截图），不新增自动化断言。

### 6.31 方向评分的三档跟着「选中周期」走（M27，2026-12-02 用户提出「我想要方向评分功能里，是根据选择的不同时点的 K 线图，进行不同的分析，比如 1 分钟，就预测未来 1-3 分钟的趋势，五分钟的图就是 5、10、15；就是永远是下面三根线的」）

**改了什么**：方向评分固定三档，但**档位不再是写死的 1/5/10 分钟**，而是跟着看盘上选中的周期走：

| 选中周期 | 三档 | 分析用的序列 |
| --- | --- | --- |
| 分时 / 1 分钟 | 未来 1 / 2 / 3 分钟 | 1 分钟 K 线，按 1/2/3 根聚合 |
| 5 分钟 | 未来 5 / 10 / 15 分钟 | 5 分钟 K 线，按 1/2/3 根聚合 |
| 15 分钟 | 未来 15 / 30 / 45 分钟 | 15 分钟 K 线 |
| 30 分钟 | 未来 30 / 60 / 90 分钟 | 30 分钟 K 线 |
| 60 分钟 | 未来 60 / 120 / 180 分钟 | 60 分钟 K 线 |
| 日 K | 未来 1 / 2 / 3 天 | 日线，按 1/2/3 根聚合（跟以前一致） |

**实现**（`horizonsForScale(scale)`，`functions/watch.mjs`）：`k = 1/2/3` → `{key:h1|h2|h3, label:"未来 N 分钟", minutes: scale*k, bars:k, aggregate:k}`；
`scale >= 240` 直接返回原来的 `HORIZONS_DAILY`（d1/d2/d3）。
`buildForecast()` 新增 `scaleBars`（当前周期的 K 线）和 `scale` 两个入参，三档统一在 `scaleBars` 上按 k 根聚合；
`action=watch` 的 `forecast` 里多了 `scale` 字段，每档 `horizons[].minutes` 写明「多少分钟之后」。
拿不到当前周期 K 线时退回 5 分钟 / 1 分钟序列，老调用不会炸。

**价位（支撑/压力）继续看 5 分钟结构**：分钟档如果改用 1 分钟分形，支撑压力会全是噪声、图上一堆线；所以 `levels`
维持「5 分钟优先」，跟 K 线上画的支撑压力保持一致。顺手把 `forecast.disclaimer` 改成列出当前三档的文案。

**前端**：`方向评分` tab 的标题不再写死「1 / 5 / 10 分钟」，改成从 `forecast.horizons[].label` 拼（「短线方向评分（未来 5 / 10 / 15 分钟）」），
日 K 仍是「日线方向评分（未来 1 / 2 / 3 天）」。卡片本身没动（还是三张，每张一个「未来 N 分钟」+ 评分 + 偏多概率 + 依据）。

**口径（必须留着）**：三档是**同一套公开量价启发式**在不同粒度上的打分，`probability` 是信心刻度不是回测胜率；
1 分钟档的三档经常互相矛盾（噪声就是这么大），页面上不粉饰 —— 播报与免责声明里已经写明「不预测点位、不构成投资建议」。

**验证**：`m15-watch-e2e.mjs` 313 → **322 条**（新增：`horizonsForScale` 对 1/5/15/60/240 的档位文案与 minutes；
任何分钟周期都恰好三档；HTTP 侧 5 分钟回包 `h1/h2/h3` 且 `minutes=5,10,15`、`forecast.scale=5`；
**换周期后回包跟着变** —— 1 分钟→`1,2,3`、15 分钟→`15,30,45` 且每档 `bars` 是当前周期的 240/120/80 根）；全套 **1080 条全过**。

### 6.32 精选池加个股龙头（M28，2026-12-03 用户问「为啥精选池里只有 ETF，没有个股呢」）

**先说实话：原来是故意只放 ETF 的** —— 不是个股不能扫，是当时（M20）机器上扫不动全市场：A 股 5000 多只，
每只 300 根日线，4 并发也要跑很久，而且个股有 ST/停牌/退市/新股这些坑，挑哪只本身也是个选择。
所以那会儿的池子是「4 只宽基 ETF + 18 个行业 ETF 代理 = 22 只」，口径写在 §6.24。

**现在改成 41 只 = 22 只 ETF + 19 只个股龙头**（`OPP_STOCK_POOL`，`functions/opps.mjs` 里 export，纯数据）：

| 行业 | 个股 | 行业 | 个股 |
| --- | --- | --- | --- |
| 半导体 | 北方华创 sz002371 | 军工 | 中航沈飞 sh600760 |
| 科技 | 海康威视 sz002415 | 新能源车 | 宁德时代 sz300750 |
| 医药 | 恒瑞医药 sh600276 | 光伏 | 隆基绿能 sh601012 |
| 医疗 | 迈瑞医疗 sz300760 | 煤炭 | 中国神华 sh601088 |
| 白酒 | 贵州茅台 sh600519 | 有色 | 紫金矿业 sh601899 |
| 消费 | 伊利股份 sh600887 | 红利 | 中国石化 sh600028 |
| 农业 | 牧原股份 sz002714 | 黄金 | 山东黄金 sh600547 |
| 银行 | 招商银行 sh600036 | 保险 | 中国平安 sh601318 |
| 券商 | 中信证券 sh600030 | 家电 | 美的集团 sz000333 |
| 房地产 | 保利发展 sh600048 | | |

- 选法：**每个行业/主题市值与流动性最大的 A 股龙头**，跟上面 18 个行业 ETF 代理一一对应；中概互联没有 A 股龙头（只有港美股），跳过。
- 打分**完全复用** ETF 那套：`kind="stock"` → 价格 2 位小数、T 成本按个股费率（万 3）、涨跌停不做特殊处理。
- 回包多一个 `pool.byKind = { etf: 22, stock: 19 }`，页面底部口径写「候选 41（ETF 22 + 个股 19）」，
  并补一句：个股有涨跌停、停牌、退市与业绩暴雷风险，波动比 ETF 大，没练熟先做 ETF。

**顺手修掉一个门槛漏洞**：`OPP_CONFIG.minScore = 55` 原来只在「类型打分 + 大盘闸门压分」之后判一次，
后面「日线方向与类型不一致」「盈亏比不足」还会再扣 4~10 分 —— 于是页面上会出现 53、54 分这种低于门槛的卡片。
现在改成**所有压分之后再判一次**（场内、场外两条路径都改），门槛写 55 就真的不会漏出 55 以下的。

**性能实测**（本机 2C，冷缓存）：41 只 × 300 根日线、4 并发 → **7.0 s**；第二次命中进程内 60 秒缓存 **100 ms**。
ECS 上网络更快，冷启动一般 4~6 s；日线还有 20 分钟 `run_state` 缓存兜底。**这是这次改动的真实代价**，不是 0 成本。

**已知限制（都写在页面上/这里，不粉饰）**：
1. 个股有涨跌停：观察价/失效价可能落在涨停板之外（买不进），程序不特殊处理，只当风险提示。
2. 池子仍是「19 只龙头」，不等于全市场选股；真正想扫全市场得换成分股清单 + 分片取数，这一版没做。
3. 个股的「历史胜率」复用同一个策略回测（`backtestStrategy`），样本是这只股票自己的日线，样本少时会显示 `--`。

**验证**：`m20-opps-e2e.mjs` 250 → **260 条**（个股池 19 只/代码格式/不重复/都有行业；HTTP `pool.candidates === 41`、
`byKind = 22 + 19`、`evaluated === candidates`（41 只都取到日线、没有静默丢码）、每条带 `kind`、口径含「个股/涨跌停」）；
全套 **1089~1090 条全过**（1090 里有一条「下午跑时分时仍有早盘」的断言只在 13:00–15:10 之间才计入，早上跑就是 1089）。

### 6.33 日内 T 点也跟着选中周期算（M29，2026-12-03 用户「日内 T 点也随选择的 k 线时间来推测」）

**改了什么**：M27 只让**方向评分**的三档跟着周期走，T 点还在吃 5 分钟的结构与 ATR。现在 T 点也跟：

| 选中的图 | T 点口径 | 支撑/压力来源 | ATR 来源 | 当日区间 |
| --- | --- | --- | --- | --- |
| 分时 / 1 分钟 | 日内 T 点（1 分钟结构） | 1 分钟分形 | 1 分钟 ATR | 今天的 1 分钟高低点 |
| 5 分钟 | 日内 T 点（5 分钟结构） | 5 分钟分形 | 5 分钟 ATR | 今天的 5 分钟高低点 |
| 15 / 30 / 60 分钟 | 日内 T 点（N 分钟结构） | N 分钟分形 | N 分钟 ATR | 今天的 N 分钟高低点 |
| 日 K | 波段 T 点（日线结构） | 日线分形 / 前高前低 | 日线 ATR | **今天**的分时高低点 |

实现：
- `buildForecast()` 的 `levels`（支撑/压力）不再固定 5 分钟，改成**当前选中周期的结构**（周期太短攒不够 25 根才退回 5 分钟）。
  所以 K 线上的压力/支撑虚线、方向评分里的「最近价位」、T 点的档位现在同源，换周期一起变。
- `buildTPoints()` 新增 `periodBars` / `scale`，回包多一个 `period = { scale, label, intradayLabel }`，
  `note` 里写明「T 点按当前选中的周期（5 分钟结构）算」。前端标题跟着变：分钟档「日内 T 点（5 分钟结构 · 低吸 / 高抛）」，
  日 K「波段 T 点（日线结构 · 低吸 / 高抛）」。
- **当日区间不受周期影响**：不管选哪一档，都是「今天的高低点」。这里顺手修了个真 bug —— 原来日线档的「当日区间」取
  最后一根日线的高低点，但盘中 sina 的日线**还没有今天这根**，那根其实是昨天（实测茅台显示 1494.74/1462 是 12-02 的区间）。
  现在日线档也优先用今天的分时数据算区间，四档实测都是 1466–1481.78。

**口径（必须留着）**：
1. T 点是**位置参考**，不是「到了就反弹」；周期越短，档位越密、越容易被一次小波动打掉。
   1 分钟档经常算出 0.5% 的理论价差 —— 那点空间被手续费吃掉，页面会直接判「太窄，别折腾」。
2. A 股 T+1，「做 T」只能用底仓先卖后买或先买后卖，本质是摊成本，不是当日往返套利。
3. 指数不能直接下单，T 点按对应 ETF 代理估成本，页面上仍写「指数仅作参考」。

**验证**：`m15-watch-e2e.mjs` 321 → **331 条**（新增：5 分钟图 `period.scale=5 / label=5 分钟结构`、口径含「5 分钟结构」；
1 分钟 → 1 分钟结构、15 分钟 → 15 分钟结构、日 K → 日线结构且 `intradayLabel=当日`；
**1 分钟档与日线档的 T 点价位不同**（确实按周期重算）；**当日高低点跨周期一致**（换周期不该改今天的区间）；
纯函数 `period` 随 scale 变、不传默认 5 分钟）；全套 **1099~1100 条全过**（视当天是上午还是下午跑）。

### 6.34 找机会加消息面：公告利好 / 风险（M30，2026-12-04 用户「在找机会中可以加入消息面的利好」）

**先说为什么不做「AI 读新闻判利好」**：券商研报要买、题材库不公开；让模型读标题下结论，页面上给不出可核对的依据，
用户看到「利好」却不知道来自哪句话 —— 那是最容易变成「编」的功能。所以这一版只做**可核对的公开公告**：

- 数据源：东财公告库 `https://np-anotice-stock.eastmoney.com/api/security/ann`（免 token，A 股公告）。
- 处理：**标题 → 两组关键词命中**（`functions/news.mjs`）：
  - 利好词：回购、增持、中标、签订、战略合作、预增、扭亏、分红、股权激励、获批、提价、扩产…
  - 风险词：减持、质押、诉讼、立案、处罚、问询、预亏、下修、终止、解禁、商誉减值、退市风险、停牌…
  - 风险优先（一条里同时有「回购」和「立案」，按风险算）。
- 展示：卡片上一行「消息面 · 偏利好 | 利好 2 / 风险 1 + 一句话汇总」，展开区列近 30 天公告标题（带「命中：回购」），
  底部固定口径 `NEWS_NOTE`。

**三条自我约束（写进代码注释和页面口径）**：
1. 利好**不加分**：技术分不因为命中「回购」就涨分 —— 关键词命中不是「会涨」的证据。
2. 命中风险关键词**只降一级**：`capGradeByNews()`，A → B（不改 C）。公告里的立案/减持/预亏是**已披露的风险**，
   技术面再好也不该给 A。纯函数，可测。
3. 取不到就 `ok:false` 并说明「公告接口这次没取到」，**不写「暂无消息」占位**；`news` 缺失时前端整行不渲染。

**覆盖范围（诚实）**：
- **只补个股**：东财公告库对 ETF（实测 510300 / 512690 / 159928）返回 0 条 —— ETF 没有「上市公司公告」，
  ETF 的消息面是指数/行业新闻，是另一套数据，这一版不做，也不给 ETF 挂「无公告」占位。
- **只补头部 12 条候选**：后面的条目本来也不看，省 29 次上游请求（41 只里只有 19 只个股，实际最多 12 次）。
- **缓存 30 分钟**（`run_state` 表 `opp:ann:<code>`）：公告一天几条，没必要每次扫描都打一遍。

**代价（实测）**：冷扫描从 5.4 s（41 只日线 + 资金）加上公告请求后仍是 5~7 s 量级（3 并发、30 分钟缓存命中后 ≈0）；
命中缓存时整个 payload 走 60 s 的进程内缓存，这件事对用户几乎不可感知。

**验证**：`m20-opps-e2e.mjs` 260 → **292 条**（纯函数：利好/风险/中性分类、风险优先、标题去公司名前缀、窗口过滤、
空清单 ok:false、条目上限 8、只有利好不降级、`capGradeByNews` 只降一级且利好不加分；HTTP：个股都带 `news`、ETF 一个都没有、
`days=30`、条目日期格式、tone 四态、**命中风险的个股不会是 A 级**、口径写明「消息面只覆盖个股」）；
全套 **1131~1132 条全过**（视当天上午/下午跑）。

### 6.35 「热点」页：全局突发消息 + 今天被带起来的个股（M31，2026-12-04 用户「想要有个板块专门放突发利好，消息是全局推送，比如昨晚出了啥量子什么玩意的，今天一堆涨疯了」）

M30 做的是**个股公告**（近 30 天公告标题命中利好/风险），用户要的其实是**全局消息面**：一条消息出来，
今天一堆相关股票涨疯。所以 M31 加了一个独立 Tab「热点」，逻辑是**把消息和它关联标的的今日涨跌并排放在一起**。

**为什么不做「利好/利空判定」**：利好要读懂正文语境，程序判不了；判了就是编。这一页只呈现三件可核对的事实：
1. 谁发的：同花顺快讯原文标题 + 原文链接 + 时间；
2. 关联了什么：同花顺自己标注的关联个股（`stock[]`）与关联概念（`field[]`）——不是我们猜的；
3. 今天涨了多少：腾讯实时行情（批量一次取完）。

**数据源与取数**（`functions/hot.mjs`）
- 快讯：`https://news.10jqka.com.cn/tapp/news/push/stock/`（免签、JSON、带 `stock[]/field[]/ctime`）。
  **取 4 页 × 60 条**：实测覆盖「昨天 19:00 → 现在」，正好对齐用户说的「昨晚出了啥，今天涨疯了」；
  只取最新 60 条只有 2 小时，覆盖不到隔夜。合并后按 `id` 去重。
- 回退：同花顺挂了退新浪 7x24（`zhibo.sina.com.cn`），只有正文、没有关联标的，页面会只剩标题 —— 但比空白强。
- 行情：`fetchRealtimeByCodes()`（腾讯，已有）。同花顺的 `stockMarket` 编码映射：`17→sh`、`33→sz`、`151/148→bj`；
  北交所行情取不到时该只 `pct = null`，不做 0 填充。

**输出结构**（`action=hot`，**不需要 user_id**，全局数据）
- `items[]`：按时间倒序最多 40 条，每条 `{id,title,digest,url,ts,source,stocks[{code,name,price,pct}],fields[{name}],avgPct,upCount,downCount,hot}`。
- `movers[]`：**关联个股平均涨幅**最高的 6 条（「今天真涨了的消息」）——在**全集**（240 条）上算，不是只看最新 40 条。
- `themes[]`：被消息反复提到的概念，`{name,count,avgPct,topName,topCode,topPct}`，按 `count` 倒序最多 12 个。
- `window`：覆盖范围（最早/最新一条时间），页面写清「看的是哪段消息」。
- `hot`：`avgPct ≥ 3` 的**跟涨标记**（`HOT_PCT`）。只是「跟涨明显」，不是「利好」判定，页面上也不写「利好」二字。

**口径（页面固定显示 `HOT_NOTE`）**：消息与涨跌只是并排展示，**不判断利好利空、也不代表因果**；
某个概念今天涨得多不代表这条消息是原因，消息也不代表明天还涨。

**已知局限（诚实写在这里）**：
1. 同一条消息挂着多只票，`avgPct` 是这几只的简单平均；一只涨停、一只跌停就会互相抵消 —— 页面上把逐只涨跌都列出来了，看细节别看平均值。
2. `themes.avgPct` 把「提到该概念的所有消息」里的所有个股汇总平均，同一只票在多条消息里会**重复计入**，属于粗口径。
3. 快讯是「批量流」，不是「只挑利好」：里面有业绩公告、减持、监管函、行业政策。真正判断哪条是利好，得点原文自己看。
4. 只覆盖 A 股个股，港股/美股/期货快讯里的关联标的会取不到行情（`pct=null`，仍显示名称）。

**代价**：冷请求实测 **1.4 s**（4 页快讯 + 60 只个股行情并发），命中 3 分钟缓存后 ≈0；页面不轮询，手动刷新。

**验证**：新增 `m-hot-e2e.mjs` **52 条断言**（时间格式化与脏值、交易所编码映射含北交所、平均涨幅/上涨只数/跟涨标记、
取不到行情给 null 不给 0、`movers` 排序与「只收有行情的」、`themes` 提及次数与平均涨幅与领涨股、时间窗、
「截断只看列表、movers/themes 用全集」、空输入不炸、口径含「不判断利好/不构成投资建议」；HTTP：来源两选一、
条目时间格式、关联个股代码格式、`movers` ≤6 且倒序、`themes` ≤12 且倒序、`window.from ≤ to`、`hot` 与 `avgPct` 一致、3 分钟缓存命中）；
全套 **1183~1184 条全过**（视当天上午/下午跑）。

### 6.36 日内 T 点锚定：锁住当天档位，失效才重算（M32，2026-12-04 用户「怎么感觉日内 T 点一直在变，价格接近低点，低点就变得更低，那我岂不是一直买不到吗……或者说当前趋势更坏了，低点只能更低这种」）

用户说的是个真 bug，不是错觉。改动前 `buildTPoints` 每次都拿**当前现价**去算：
`gap = max(现价 × minGapPct, ATR × atrGapK)`，然后在这一档里挑最近的支撑/压力 → 价格越跌，`现价 × 0.4%` 越小、
下方支撑也跟着走低，于是「低吸点」每 15 秒往下挪一点，永远差一点点够不着。这叫 moving goalpost，做 T 的人被它拖着追。

**修法：锚定（pin）+ 失效重算 + 留痕 + 反复跌破劝退**（`functions/watch.mjs` 的 `buildTPoints({ pin, now, dayKey })`、`TPIN_CONFIG`、`cnTimeStamp`）

1. **当天第一次算出来的低吸/高抛价直接锁住**（`status: "new"`，落 `run_state`，key `tpin:<code>:<scale>:<date>`，
   日期是**北京时间**）。之后每 15 秒刷新**一律沿用锁定价**（`status: "locked"`），`low/high` 的 `from` 标成 `"pin"`、
   `basis` 写「沿用今天 HH:mm 锁定的档位（锚定后不随现价漂移）」。距离、区间位置、价差、评级、触碰状态仍按
   **锁定价 vs 现价**重算 —— 所以「离低吸点还差 1.2%」这类数字是活的，但那个价位本身不动。
2. **只有价格真的走穿档位才重算**（`status: "revised"`）：现价 ≤ 低吸 ×(1−0.3%) 或 ≥ 高抛 ×(1+0.3%)。
   靠近不算（这是关键：靠近就重算等于没锁）。重算时 `breaths`/`breaks` +1，并写一条 `revision`
   （`from` 旧档位 → `to` 新档位 + 一句人话原因，如「价格跌破低吸档 1492.44（现价 1476.80），原来那个位置已经不成立，下方支撑重算」）。
   修订历史存 `run_state` 的 `revisions`（最多 20 条，页面显示最近 3 条），这就是用户说的「每次都把预测低点记录下来」。
3. **一天被跌破 3 次 → 直接劝退**（`giveUp`）：`breaks >= TPIN_CONFIG.giveUpBreaks（3）` 时，
   `advice` 换成「今天低吸档已经被跌破 N 次 —— 这是单边下跌，不是震荡。档位下调不代表『现在便宜了』，做 T 的环境不成立，今天别接。」
   —— 用户猜的「当前趋势更坏了，低点只能更低」在数据上就是这种形态，这时不给新价位、而是劝退。
4. **跨日重新锁定**：`pin.date !== 今天` 视为没有 pin（`status: "new"`）。所以隔夜不会拿昨天的档位误导人。
5. **写库只在 new / revised 两次时机**，locked 分支一个字都不写（否则 15 秒一次打 MySQL）；
   `run_state` 读失败、写失败都不影响看盘（`try/catch` 吞掉，只是当天不锚定）。

**页面**（`views/Watch.tsx` 的 `TPointsCard`）：`new` 一行灰字「今天档位刚锁定」；`locked` 一行
「档位 09:35 锁定 · 不随现价漂移」；`revised` 一条琥珀提示「档位刚重算：<原因>」+ 最近几次修订的价位变化；
`giveUp` 一条红色提示（就是上面那句劝退）。`tpoints.pin` 缺失（老数据/场外基金）时三行都不渲染。

**边界与诚实说明**：
- 锁的是「今天第一次算出来的那个预测」，不是「真底」。如果开盘瞬间水平很差就锁住了，一天都会沿用 ——
  兜底是 0.3% 走穿 + 3 次劝退；不会无声无息地往下挪。
- 同一只票**不同周期分开锁**（1/5/15/30/60 分钟、日线各一把 key），因为 M29 之后 T 点本来就按选中周期算。
- 锚定是服务端 `run_state`（全局，不分用户）——T 点是行情推导物，与用户无关。
- 场外基金没有 T 点（按净值成交），不受影响。
- 「低吸点被走穿」不等于「可以买」：`advice` 照旧只给价位，不给买卖指令。

**验证**：`m15-watch-e2e.mjs` **331 → 357 条**（+26：首次锁定 `new`、靠近不漂移 `locked`、价位与首次一致、
`from/basis` 标注、价差按锁定价重算、走穿 `revised` + 原因文案 + 旧档位留痕、突破高抛档也重算、跨日重锁、
跌破 3 次 `giveUp` 劝退、无 pin 退化、`cnTimeStamp` 北京时间、HTTP 连续两次刷新低吸档不漂移 / `pin.date` 是北京时间今天）；
全套 **1209 条全过**。

### 6.37 看盘页的「返回」按钮（M33，2026-12-04 用户「从别的页面链接到看盘里，能不能加个返回的按钮啊」）

从「找机会」卡片、「热点」个股 chip 点进看盘后，以前只能点侧栏再点回去，**浏览器后退也不可靠**（App 用
`history.replaceState` 写 hash，不产生历史条目）。现在看盘页顶部多一个「← 返回「找机会」/「热点」」。

实现（纯前端，两处）：
- `App.tsx`：新增 `watchFrom`（state）+ `watchFromRef`（ref），把「带代码跳看盘」收成一个 `gotoWatch(code, from)`；
  `setTab` 进看盘时按 ref 取来源页、离开看盘时清空（**侧栏直接点「看盘」不会有返回按钮**，因为那不是跳转）；
  `onBack` 就是 `setTab(来源页)`，顺带清 ref。
- `Watch.tsx`：新 props `onBack?` / `backLabel?`，只在 `onBack` 存在时渲染按钮（`rounded-md border border-border`
  的 11px 小按钮，`← 返回「找机会」`），位置在搜索卡片左上角、搜索框上方。

行为细节：
- 回退靠 `setTab` 恢复：Tab 切换本来就有滚动位置记忆（`useScrollMemory`），所以回到「找机会」还在原来那屏。
- 「找机会」的场内/场外选择、扫描结果都是页面内状态 + 服务端缓存，回来后不用重新扫（实测回来直接是缓存的 6 条候选）。
- 从看盘里再点别的票、换周期，返回按钮一直在（来源页没变）；点侧栏任何 Tab 后返回按钮消失。
- 手改地址栏 / 浏览器前进后退进看盘：没有来源页，不显示返回按钮。

**验证**：`pnpm exec tsc --noEmit` 0 error；真机截图三张（找机会进来、点返回回到找机会且场内/候选都在、热点进来显示「返回「热点」」）；
`m15` 顺手把「分时支撑距现价 < 0」的断言改成 `≤ 0`（`distPct` 四舍五入到 2 位，贴着现价的那条会舍成 `-0`，
`Number(-0) < 0` 为 false，14:0x 跑时偶发假失败），全套 **1210 条全过**（下午场比上午多 1 条时段门控断言）。

### 6.40 总览「今日提醒」：量能不够 / 放量突破 / 放量下跌 …（M36，2026-12-22 用户「在总览上加上今日提醒的功能，例如量能不够啊，或者突破放量啥的」）

看盘页的「播报」要看单只票得点进去；总览上原来只有收盘后生成的「今日建议」，盘中没有任何「今天它怎么了」的提示。
这次在总览（总资产 / 分布 之后、今日建议 之前）加一块**今日提醒**：盘中每 60 秒跟着 dashboard 回包一起刷新。

**覆盖谁**：`持仓里的场内标的 ∪ 自选里的场内标的`（自选与持仓重复的只算一次，标「持仓」）。
场外基金（按净值成交，没有盘中量能）和积存金（没有成交量口径）**不进提醒**，但会在角注里说清排除了几只
（`skipped: { funds, gold, watch_funds }`）。覆盖只数上限 24 只。

**读什么数据**（`functions/alerts.mjs`，纯函数；`functions/handler.mjs` 的 `todayAlertsPayload()` 负责取数/缓存）：
- **量比**：腾讯实时行情 `volumeRatio`（已按已交易时间折算），当前每分钟成交量 ÷ 过去 5 个交易日平均每分钟成交量；
  分档与看盘「播报」同一套：`<0.5` 明显萎缩 / `<0.7` 萎缩 / `>1.35` 放大 / `>2` 暴增 / 其余正常；
- **20 日新高 / 新低**：`priorRange(bars, today, 20)` —— **今天之前** 20 个交易日的最高 / 最低。
  腾讯日线盘中会带上今天那根（还没收完），必须按日期 `< today` 剔掉：否则「今天最高」永远不可能超过它，
  「突破 20 日新高」永远不成立。前面不足 20 根（次新）→ 不做突破类提醒，量能类照常；
- 现价、当日涨跌幅、当日最高/最低（用来判「冲高回落」「探底收回」）。

**每只最多一条「最要紧的」**（`alertFor()`，按优先级取第一个命中，不刷屏）：

| key | 条件 | level | 标题（示例） |
| --- | --- | --- | --- |
| `breakout_vol` | 现价 > 20 日高 且 量比 > 1.35 | good | 放量突破 20 日新高 0.765 |
| `breakout_dry` | 现价 > 20 日高 且 量比 < 0.7 | warn | 缩量突破 20 日新高 0.765 |
| `breakout` | 现价 > 20 日高（量能一般 / 缺失） | info | 站上 20 日新高 0.765 |
| `breakout_fade` | 今日最高 > 20 日高 但 现价 ≤ 20 日高 | warn | 冲高回落：盘中摸到 20 日新高 0.765 |
| `breakdown_vol` | 现价 < 20 日低 且 量比 > 1.35 | alert | 放量跌破 20 日新低 0.599 |
| `breakdown` | 现价 < 20 日低 | alert | 跌破 20 日新低 0.599 |
| `breakdown_recover` | 今日最低 < 20 日低 但 现价 ≥ 20 日低 | info | 探底收回：盘中跌破 20 日新低 0.599 |
| `divergence_down` | 涨跌幅 ≤ −0.2% 且 量比 > 1.35 | alert | 放量下跌：抛压在释放 |
| `divergence_up` | 涨跌幅 ≥ +0.2% 且 量比 < 0.7 | warn | 价涨量缩：上涨动能在衰减 |
| `move_down` | 涨跌幅 ≤ −3% | warn | 今天跌了 3.50% |
| `move_up` | 涨跌幅 ≥ +3% | info | 今天涨了 3.50% |
| `vol_shrink` | 量比 < 0.7 | warn | 量能不够：量比 0.50 倍 |
| `vol_expand` | 量比 > 1.35 | info | 放量：量比 1.80 倍 |

- 「今天跌了 3.5%」的详情里带「前面 20 个交易日的最低价 X，现价还在它上方 Y%」；`move_up` 反向带 20 日高。
- level 是**严重度**（alert 红 / warn 琥珀 / good 绿 / info 灰），和涨跌色（红涨绿跌）是两套，与看盘「播报」一致。
- 汇总排序（`buildTodayAlerts()`）：`alert → warn → good → info`，同级按涨跌幅绝对值；`total / omitted` 说明截断。
- 文案里没有「利好 / 推荐 / 抄底 / 必涨」；脚注固定写「只是事实提醒，不是买卖信号，也不构成投资建议」。

**时间口径 / 不拿昨天充今天**（`handler.mjs` `alertSession()` + `alerts.mjs` `quoteIsToday()`）：
- session：`pre`（交易日 9:15 前）/ `open`（9:15–11:35、12:55–15:05）/ `lunch`（11:35–12:55）/ `closed`（15:05 后）/ `holiday`（非交易日）。
- `holiday` / `pre` → 直接返回空提醒（不拉数据，页面显示「今天休市」/「还没开盘」），**不拿昨天的行情当今天**；
- 盘中/收盘后若某只票的 `quote.quoteTime` 不是今天（停牌等）→ 计入 `stale`，不参与提醒也不计入 `quiet`。
- `alerts.length + quiet + stale === covered.codes`（盘中）。

**缓存与成本**（`handler.mjs`）：
- 1 次腾讯实时（`fetchTencentRealtime(codes)` 批量，含量比）+ 每只 1 次年线（`fetchKlineHistory(code, 60)`，**10 分钟**缓存 `alertBarsCache`）；
- 整体 `alertCache`：**盘中 60 秒**（跟 dashboard 的 60 秒轮询同拍）、**收盘后 10 分钟**；key = `uid|date|codes`（自选/持仓一变立刻重算，不串用户）；
- 本地实测：加完 4 只标的第一次 dashboard 0.78 s（含所有其它 dashboard 数据），命中缓存 0.2 s；整体失败只让 `today_alerts = null`，不影响总览其它内容。

**前端**（`views/Dashboard.tsx` + `types.ts` + `App.tsx`）：
- `DashboardData.today_alerts?: TodayAlerts | null`；为 null/缺失 → 整块不渲染；
- 标题 `今日提醒` + 徽标 `盘中 14:19`（open/lunch 带 `as_of` 的 HH:mm，其余只显示 `session_label`），右侧 `scope_note`；
- 四种状态：休市 / 未开盘 / 今天没异动（`alerts.length === 0`）/ 列表；`note` 脚注始终显示；
- 列表默认 4 条，多了有「展开另外 N 条」；每条是一整行 `<button>`：严重度圆点 + 名称/代码/「持仓|自选」+ 标题 + 详情 + 右侧价格与涨跌幅；
- 点一条 → `gotoWatch(code, "dash")` 进看盘（`watchFrom="dash"` → 看盘页显示「← 返回「总览」」，沿用 M33 的机制）。

**边界 / 已知缺口**：
- 量比在开盘头几分钟波动大（腾讯按已交易时间折算，9:30 刚过的那一两分钟样本很少），阈值不做额外过滤；
- 20 日高低点用前复权日线、现价是不复权实时价，遇到刚除权的票可能差一点（与看盘 T 点/找机会同一口径）；
- 只读量价，不含主力资金（资金要每只多打一次新浪接口；要的话以后可加）；
- 提醒是「今天发生了什么」的规则读数，不预测、不排序「哪只更值得买」。

**验证**：新增 `frontend/scripts/m-alerts-e2e.mjs` **100 条**（纯函数：时间/价格格式、量比分档 5 档边界、20 日区间不含今天/窗口/不足 20 根为 null、
`quoteIsToday`、13 种提醒的 key+level+标题文案、优先级、空值/缺量比/无历史退化、去重/排序/截断/stale/quiet/covered；
HTTP：空用户、加仓+自选后的覆盖与跳过计数、scope_note、字段齐全与排序、60 秒缓存 as_of 相同、清空自选后覆盖回落）。
全套 **1348 条全过**（1248 + 100）。真机截图：总览「今日提醒」两块（放量下跌 + 今天跌了 3.05%），点进去看盘带「← 返回「总览」」。

### 6.41 看盘「历史形态」：最近 20 个交易日的走势，历史上像哪几段、后来怎么走（M37，2026-12-22 用户「看盘下面加个功能，历史形态」）

看盘页 K 线下方的页签栏从 4 个变 5 个：**播报 / 复盘 / 方向评分 / T 点 / 历史形态**。
回答一个问题：「现在这段走势，以前出现过类似的吗？那几次之后怎么走的？」

**怎么算**（`functions/shape.mjs`，纯函数；`watchPayload` 里算好随 `shape` 字段回给前端）
- **当前形态**：最近 `shapeLen = 20` 个交易日的**收盘价**曲线（归一化：末点 = 100）。**必须含今天**，这里有两个行情口径的坑
  （`handler.mjs` 里只给 `shape` 兜，不动 `dailyBars` / 复盘 / 日 K）：
  - 盘中：日线最后一根是今天但还没收完 → 若 `quote.quoteTime` 的日期 == 最后一根日线日期，用实时价覆盖它的 close；
  - 收盘后：腾讯日线会先把「今天」那根撤掉等晚间结算（2026-12-22 15:20 实测 `fetchKlineHistory('sh600519',500)` 只到 12-21，
    15:05 时还有 12-22）→ 缺今天时用实时行情的 `open/high/low/price` 拼一根今天的 bar 补上；
  - 日期对不上（行情过期/停牌）就不用实时价。
- **候选**：把历史上每一个 20 日窗口的收盘价和当前形态算**皮尔逊相关系数**（形状相似度：1 = 同形，0 = 无关；
  只比形状，不看幅度、不看量能）。
  - 窗口必须**在当前这段开始之前就结束**，而且它「之后 20 日」的走势要**完整落在历史里**
    （`e <= curStart - 1 - 20`）—— 不拿「现在这段」当答案；
  - 按 corr 从高到低贪心挑，选中的形态**连同它之后 20 根一起占位**，重叠的候选跳过（同一波行情不重复数）；
  - `corr < minCorr(0.5)` 不要 → 没找到就明说最像的只有多少，不硬凑；
  - 最多 `maxMatches = 6` 段。
- **每段给出**：起止日期、`corr`（相似度 0–1，四舍五入 2 位）、`label`（≥0.85 很像 / ≥0.75 较像 / ≥0.65 有点像 / 其余 勉强）、
  这段自身的区间涨跌 `rangePct`、**之后 5 / 10 / 20 个交易日**的涨跌 `fwd.d5/d10/d20`（结束日收盘 → N 根后收盘；不够 N 根 = null）、
  之后 10 个交易日内收盘的最高 / 最低 `maxUp10/maxDown10`、`path`（20 个形态点 + 之后最多 10 个点，形态末点 = 100，之后从 100 继续）。
- **汇总** `summary`：`count` + 每个 horizon 的 `{n, up, down, flat, median, best, worst}`（涨 / 跌 / 平家数、中位、最好、最差）。
- **不解**：`minHistory = 60`（日线少于 60 根 → `ok:false` + reason，前端只显示原因）；`SHAPE_NOTE` 口径脚注。

**取数**：`watchPayload` 的日线从 `fetchKlineHistory(code, 240)` 改成 **500 根（≈2 年）**（同一个上游请求，只是多要些数据；
日 K / 复盘 / 方向评分 / T 点共用这份 `dailyBars`，都只取尾部窗口，不受影响）。`shape` 随 `watch` 回包一起给（15 秒缓存同 watch），
**没有新增接口、没有新增上游请求**；一次匹配 400 多个窗口 × 20 个数，CPU 可忽略。场外基金（`fundWatchPayload`）**没有** `shape` 字段。

**前端**（`views/Watch.tsx` 的 `ShapeCard` + `ShapeSpark`）：
- 页签 `历史形态` 排在 T 点之后，徽标：`6 段相似` / `没找到` / `样本不足`；`!isFund && !!data.shape` 才显示；
- 卡片标题「历史形态 · 最近 20 个交易日像以前哪一段？」，右上角 `按日线 · 20 个交易日`；
  当上面选的不是日 K 时加一行灰字「这个页签固定按日线算，不随上面的分钟周期切换」；
- 顶部「当前形态 from → to · 区间 ±x%」+ 20 点 sparkline；
- 三格汇总：`之后 5/10/20 个交易日` → `N 涨 M 跌 · 中位 ±x%` + `最好 / 最差`；
- 匹配列表：`#1 2025-01-27 → 2025-03-03`、`相似度 0.90 [很像]`、`区间 +3.91%`、`之后 5/10/20 日`、`后 10 日最高/最低`；
  每条右侧一个手写 SVG sparkline：**实线 = 形态（20 点，`var(--primary)`）**，**虚线 = 之后（按 `afterBars`，琥珀色）**，
  底色叠一条 35% 透明的**当前形态**（两段都归一化到形态末点 = 100，天然对齐）；
- 没找到 / 样本不足 → 虚线灰块显示 `reason`；`note` 在所有状态都显示。

**边界 / 已知缺口**：
- 只比**收盘价形状**：不看成交量、不看大盘环境、不看消息面；两根走势形状像但量能完全不同的情况会算成相似；
- 样本少（最多 6 段，常常 1–4 段），相关系数高≠会重演；页面上写死「历史相似不等于会重演」；
- 相似度阈值 0.5：很多 ETF 的「最像的一段」也就 0.65–0.75（「有点像」），这是事实，不夸大；
- 用的是前复权日线 + 实时价（与看盘其它模块同口径）；
- 次新股/新 ETF（日线 < 60 根，如 2026-12 的 sh589490 只有 55 根）→ 明确说「样本不足」。

**验证**：新增 `frontend/scripts/m-shape-e2e.mjs` **79 条**（纯函数：pearson / 分档 / summarizeFwd；合成 100 根日线里放一份相同的 20 日形态 →
区间 / fwd / maxUp / path 归一化 / 排序 / summary 全对；「结束于当前段前一天」的同形段不算候选；相邻两份同形只算一段；
minCorr / 60 根门槛 / maxMatches / 现价覆盖 / 乱序容错；HTTP：watch.shape 字段齐全、匹配段都在当前段之前、path 长度 20+10、
两档（5 分钟 / 日 K）形态一致、`shape.to` = 行情日期（收盘后日线缺今天时被补上）、日 K 拿到 ≥240 根、场外基金无 shape、
次新股 ok:false、指数也有）。
另修 `m15` 一条「茅台分时 filled = 0」的写死断言（收盘后 14:58 / 14:59 无连续竞价成交 → 补 2 根是正常的，改成 ≤3）。
全套 **1426 条全过**（1348 + 79 − 1 条时段门控断言）。

### 6.42 看盘「今日操作」+ 界面梳理（M38，2026-12-23 用户「重新梳理看盘功能，设计的更适合人使用，尤其做T功能，我一般第一天买第二天卖，或者日间先卖后买，能不能根据不同股票设计出胜率最高的策略，建议持仓/建议加仓等等，界面更好看一点」）

#### 1) 结论先行：新增「今日操作」卡片

看盘页 K 线图下面、原 tab 栏上面，多了一张常驻卡片（`Watch.tsx` 的 `PlanCard` / `PlanRow` / `PlanBar`）：

- **结论**：`可考虑加仓` / `可做隔日 T` / `可做先卖后买`，或者 `建议持仓不动`（你持有这只票时）/ `建议观望`（没持有）——
  大字徽标 + 一句 `why`（触发事实 + 该打法历史胜率/平均每次/样本数）；持有的还会写 `你持有 N 份 · 成本 X`。
- **近两年胜率最高**：`突破加仓 65.1%（43 次，平均 +6.22%）`；如果所有打法扣费后都是负的，会写「但扣费后平均是亏的，别照做」。
- **打法对比**（按胜率从高到低）：一行一种打法 —— 名称 + 规则 + 胜率条（金色填充，中间 50% 刻度）+ 胜率 % + 平均每次（扣费后）+ 样本数；
  今天触发的行有「今天触发」徽标 + 触发说明（如「现价 0.754 在 MA20 0.786 下方 4.05%」），满足「触发 + 胜率≥52% + 平均为正」的行整行描金。
- **基准**：`任意一天买 → 持 10 日` 的胜率/平均/次数（打法要跑赢它才算真有优势）。
- **脚注** `PLAN_NOTE`：扣费口径、样本小、只比价量、不是未来概率、不构成投资建议。

#### 2) 五种打法（`functions/strategy.mjs`，纯函数；`watchPayload` 里算好放进 `plan` 字段）

全部只用日线 OHLC 回测（**今天不算样本**：`hist = bars.filter(t < 行情日期)`；`minBars 120` 约半年才做）：

| key | 名称 | 规则（回测口径） | 用户对应 |
| --- | --- | --- | --- |
| `overnight` | 隔日 T | 任意一天尾盘买 → 次日尾盘卖 | 「第一天买，第二天卖」 |
| `dip_buy` | 逢跌买 | 当天跌 ≥2% → 尾盘买 → 次日尾盘卖 | 隔日 T 的条件版 |
| `sell_spike` | 先卖后买 | 盘中冲高 ≥+1%（昨收×1.01 触价卖）→ 尾盘接回 | 「日间先卖后买」 |
| `ma20_add` | 回踩加仓 | 收盘跌破 MA20 → 买 → 持 5 日 | 建议加仓 |
| `breakout_add` | 突破加仓 | 收盘创 20 日新高 → 买 → 持 10 日 | 建议加仓 |
| `baseline` | 基准 | 任意一天买 → 持 10 日 | 只作参照 |

- **胜率** = **扣掉双边成本后**赚钱的比例；**平均** = 扣费后平均每次收益率（%）；**双边成本**沿用 T 点那套：股票 0.16% / ETF 0.06% / 指数 0.02%（指数不能直接买，只作参照）。
  「先卖后买」的卖价用「昨收 × 1.01」这个**触价**（不是当天最高价），避免拿最高点当成交价。
- **样本门槛** `minSamples = 20`：不到 20 次的打法只展示、不参与「胜率最高」也进不了「今天可做」的评选。
- **今天触发**（同一套规则换成实时行情）：
  `dip_buy` = 今日涨跌幅 ≤ −2%；`sell_spike` = 今日最高 ≥ 昨收×1.01；`ma20_add` = 现价 < MA20（含现价）；`breakout_add` = 现价 > 前 20 日最高；`overnight` 永远可做（所以它永远标「今天触发」）。
- **结论算法**（`buildStrategyPlan` 里的 `verdict`）：
  1. `strong` = 今天触发 且 样本 ≥20 且 扣费后平均 > 0 且 胜率 ≥ 52% → 取胜率最高的一条 → `add`（加仓）/ `t_overnight`（隔日 T）/ `t_sell`（先卖后买）；
  2. 否则，若有「有条件才触发」的打法（四种里的）今天触发 → `none`，`why` 说清触发了哪条、为何不做（扣费后不赚 / 胜率不到 52%）；
  3. 否则 → `none`，`why` 说「胜率最高的是 X，今天没到触发点」+ 隔日 T 每天可做但历史如何。
- **best**：样本够且扣费后平均 > 0 里胜率最高的一条；都为负 → 退回「样本够里胜率最高」并标 `positive:false`。
- **浮点坑**：`9.8/10−1 = −0.019999999999999907`，`<= −0.02` 会判 false → 回测里涨跌幅用百分比 + 1e-9 容差，触价用 `≥ target − 1e-6`。
- **前端**：`WatchData.plan?: WatchPlan`；指数（`kind === "index"`）不显示「今日操作」（指数不能直接买卖），场外基金没有 `plan` 字段。

**一个必须说的事实**：回测结果里「先卖后买（冲高 +1% 卖、尾盘接回）」在大多数票上是**负期望**（多数 40%–50% 胜率、平均每次 −0.2%~−0.6%）——
A 股日内强势往往延续到收盘，冲高就卖、尾盘接回经常是卖飞；「隔日 T」无条件版也基本在 45%–53%、平均接近 0（扣费后为负）。
真正跑出正期望的往往是「逢跌买」（部分票 60%+）和「突破加仓」（部分 ETF 60%–70%）；**不同票不一样**，所以按票回测、按票给结论，而不是给一个万能打法。
这些都在页面上如实展示（胜率、平均、样本、基准都在），没有挑好看的数字。

#### 3) 看盘页界面梳理（同一批改动）

- **行情头重排**：名称放大到 `text-base` 加粗；价格 `text-2xl → text-3xl` 且和涨跌幅同一行；更新时刻跟在后面；
  「今开 / 最高 / 最低 / 均价 / 量比 / 成交额」从一行 10px 小字 → **6 格数据条**（`QuoteStat`，`grid gap-px` 细线分隔，手机 3 列 / 桌面 6 列）；场外基金用 4 格（单位净值 / 净值日 / 近 N 日 / 我的买入均价）。
- **周期切换**做成分段控件（`bg-secondary/60` 里面选中项 `bg-card shadow-sm`），和自动刷新状态一起靠右。
- **分时说明**从 3 行压成 1 行（详细口径仍在 `title` 里）。
- **tab 栏**：字号 12→13px、内边距微调、选中态加 `ring-1 ring-primary/20`；「今日操作」不占 tab，永远在图下面先看到。
- 其余 tab（播报 / 复盘 / 方向评分 / T 点 / 历史形态）内容不变。

**验证**：新增 `frontend/scripts/m-plan-e2e.mjs` **87 条**（`statOf` 扣费口径/边界；6 根小手算 `backtestPlays` 的隔日 T / 逢跌买 / 先卖后买；45 根手工序列核对回踩加仓 13 次、突破加仓 1 次、基准 35 次；
250+ 根合成数据验证 verdict 的 `add` / `t_overnight` / `none`（弱触发、无触发、全亏 `best.positive=false`）分支；今日触发逐条核对；`days` 不含今天 / bars 含今天也会被剔掉；成本按品种；HTTP：`plan` 字段齐全、
`enough = n≥20`、触发与行情自洽、ETF 0.06% / 股票 0.16% / 指数 0.02%、场外基金无 plan、5 分钟档与日 K 档同一份）。
全套 **1513 条全过**（1426 + 87）。

## 7. 存储层（mysql-supabase.mjs）

- 仅实现 handler 用到的链式子集：`from().select/insert/update/delete + eq/in/order/limit/single/maybeSingle`，thenable 返回 `{data, error}`（supabase-js 语义）。
- **标识符消毒**：表名/列名只允许 `[A-Za-z0-9_]` 后加反引号，值全部 `?` 参数化 → 无注入面。
- **JSON 列**：`positions.overrides / advices.detail / settings.data / run_state.value` 写入 `JSON.stringify`（纯字符串也序列化）、读取 `JSON.parse`（失败保留原文）。
- **幂等**：insert 遇 `ER_DUP_ENTRY` 视为成功（快照/幂等键多实例安全）。
- **防护**：update/delete 无过滤条件 → `unscoped_write` 错误（防误清空表）。
- `maybeSingle` 用「先查后写」模拟 supabase 的 `select().maybeSingle()`（`LIMIT 2` 判断空）。
- **无事务支持**：多语句业务靠 run_state 幂等键兜底（§11-2）。
- 连接池：`connectionLimit` 默认 10（`DB_POOL_SIZE` 可调）。

---

## 8. 前端（dist/ 构建产物）

**口径差异（盘中容易误判成 bug）**：宽度 `as_of` 是**当日盘中实时**（新浪节点实时行情），趋势市快照 `as_of` 是**最近一个已完成交易日**（盘中不拿半根日线算趋势）；所以 09:30–15:00 之间两者日期会差 1 个交易日，收盘后（或次日盘前）自动对齐。e2e 断言按「宽度不早于趋势、最多晚 1 个交易日」校验。

### 8.1 技术形态

React SPA + Tailwind（暗色主题）+ recharts 图表；**移动优先、≥1024 走左侧栏 + 多列**（见 §8.5）；单 bundle（JS ~820KB / CSS ~165KB，内容哈希文件名）；`/` 与无扩展名路由回退 index.html（SPA）。

### 8.2 页面结构（Tab）

| Tab | id | 内容 |
| --- | --- | --- |
| 总览 | `dash` | 总资产/今日盈亏/累计浮动盈亏 + 资产配置饼图 + **趋势市说明条**（M13：空头时琥珀警示「补仓类建议已限流」，§6.16）+ 建议卡片（被闸门降级的显示「已限流」徽标）+ 持仓卡片（点击进持仓抽屉：K 线、盘中估算、定投、交易记录） |
| 市场（M11/M13/M14） | `market` | **页内 4 个子 Tab**：趋势市 / 行业宽度 / 板块趋势 / 资金流（Tab 上带角标：趋势分、上涨占比、拐点数、当日净申赎；资金流首次切到才拉取）；原为同页纵向堆叠。**Tab 状态以 URL hash 为准（`#/market`、`#/market/breadth`）：刷新时浏览器把地址原样带回，不依赖 localStorage 是否被清、也不依赖 webview 的存储策略；localStorage 只当「URL 没带 tab 时」的兜底**，滚动位置在切 Tab 前与页面隐藏时快照进 sessionStorage（见附录 C 2026-11-25/26）；页脚还印了 `构建 <YYYY-MM-DD HH:mm>`，用来一眼确认线上跑的是哪一次构建（见附录 C 2026-11-26）。四个子 Tab 分别对应下面四块：**趋势市卡片**（0–100 分 + 多头/震荡/偏弱/空头四档 + 指数趋势分/板块广度/补仓闸门状态 + 三指数趋势行，§6.16）→ **板块趋势列表**（18 个行业/主题 ETF 代理：向上/修复中/震荡/向下 + ⚡拐点徽标与依据 + 20/60 日涨幅 + 相对沪深300 超额 + RSI + 距高，可筛「全部/向上/修复中/向下/拐点」）→ **行业宽度卡片**（M14/M16：全市场上涨/下跌/平家数 + 宽度分与五档分布 + 全市场情绪度 + 31 个申万一级行业宽度条，每行附**情绪度 / 拥挤度 / 成交额占比**，可按「宽/中性/窄」筛选、按「宽度/情绪/拥挤」排序并展开全部，§6.17/§6.19）→ 宽基 ETF 当日净申赎大数字 + 近5日累计/总规模/流入率 + 连续净流入天数 + 近 N 日柱状图 + 7 个宽基族明细（点开逐只 ETF 的净值/份额变化/规模）+ 口径与覆盖范围脚注（§6.14） |
| 看盘（M15） | `watch` | **实时看盘**（§6.18）：搜索框（板块/指数/个股/ETF，支持中文）+ 四大指数一键（上证/深成/创业板/科创50，默认上证）+「板块」展开 9 个常用板块（ETF 代理）+ 周期 1/5/15/30/60 分与日 K + 实时快照（开高低/均价/量比/成交额/更新时刻）+ **手绘 SVG 蜡烛图**（成交量副图、MA5/10/20、支撑压力虚线带标签、日内均价、悬停十字光标读数）+ 三张方向卡（未来 1/5/10 分钟：方向、−100~100 评分条、偏多概率、前三条依据、压力支撑量比 RSI）+ 最近价位（含「N 次触及」）+ 指标快照（RSI/MACD 柱/EMA/布林/日线 MA20·MA60）+ **日内 T 点卡**（低吸/高抛价位与区间、距现价、触及次数、依据、今日是否已触及、理论价差与双边成本倍数、T+1 说明）+ 图上叠加 T 点粗虚线与右列价签 + **我的买卖点**（买 ▲/卖 ▼，按 `trades` 对齐）+ 买入均价虚线 + 场外基金 `f` 代码走净值折线 + 免责声明；刷新节奏：盘中 15 秒、收盘 3 分钟、后台不刷 |
| 找机会（M20） | `opps` | **候选清单**（§6.24）：扫描时刻 + 重新扫描 + 大盘环境条（趋势市标签/闸门/涨跌家数/最挤行业 + 一句怎么做）+ 范围 chips（精选池 / 我的自选）+ 类型 chips（五类，带条数）+ 机会卡列表（名称/代码/现价与涨跌、类型徽标、评分与 A/B/C 评级、观察价·支撑·压力·失效价·盈亏比五格、2–4 条人话理由、失效条件、历史胜率、指标明细展开、「看盘 →」跳转）+ 空状态（没机会时明确说「等它自己跌下来」，并引导切另一个范围）+ 底部口径（候选/评估/取数失败 + 不是买入信号） |
| 今日 | `today` | M6 今日收益：总览（金额/百分比）→ 四资产分组小计（实时/确认/估算分列）→ 行卡片（状态徽章 估算/待更新/无数据、当日金额、累计盈亏、持有天数、关联建议抽屉、QDII 提示、银行金渠道） |
| 持仓 | `positions` | 持仓列表（现价来源 realtime/snapshot、当日涨跌、市值、累计盈亏、持有天数、**持有<7 天基金红色 fee_warning**）、总额/当日盈亏（当日盈亏=Σ(价−昨收)×量，仅交易所+黄金实时贡献）、建议卡片（紧急/建议/知悉 三级）、添加持仓（代码搜索、资产类型、成本/日期）、交易录入（含申购/赎回费展示：「赎回费 ¥x 到账约 ¥y」「申购费约 ¥z」） |
| 设置 | `settings` | 目标配置（四资产占比，合计须=100%）、目标黄金占比、全局规则阈值覆盖（按规则 ID 表单，含 ladder 编辑）、**费率覆盖 FEE**（申购费率 % + 赎回分档）、持仓级覆盖与积存金报价渠道选择、**自选股**（M12，≤20 只，买卖点监测范围）（保存即重算，「设置已保存并重算报价渠道即时生效」） |

### 8.3 规则名映射（前端展示）

`G1再平衡 G2集中度 S1止损 S2止盈 S3阶梯止盈 S4回撤卖出 S5均线趋势 F1阶梯补仓 F2基金止盈 F3回撤兑现 F5跑输基准 E1网格 E2 ETF止盈 E3 ETF回撤 GD1黄金配置 GD2超买观察 GD3配置区间 GD4单日急变 GD5定投节奏`。
严重度徽章：`high→紧急(红) mid→建议(琥珀) info→知悉(天蓝)`。

### 8.4 前端源码位置（缺口已闭合，2026-10-12）

前端源码已随本仓库一并纳入 `frontend/`（React 19 + Vite/rolldown + Tailwind 4 + shadcn 风格组件；`src/` `components/` `hooks/` `lib/` `vendor/` `scripts/` `dev/` + vite/ts/postcss 配置），构建与同步流程见 `frontend/README.md`。

### 8.5 大屏适配（手机优先不变，桌面加侧栏 + 多列）

断点用 Tailwind 默认值：`md 768 / lg 1024 / xl 1280 / 2xl 1536`。

| 宽度 | 布局 |
| --- | --- |
| < 768（手机，主用场景） | 与改造前**完全一致**：单列、`max-w-lg`(512) 居中、顶部横向 Tab 条（`lg:hidden`）、页脚构建标识 |
| 768–1023（平板 / 窄窗口） | 仍单列，主内容放到 `max-w-2xl`(672)，顶部 Tab 条 |
| ≥ 1024（`lg`） | 顶部 Tab 条隐藏，改为**左侧固定导航**（240px、`lg:h-dvh`，含用户名 / 切换用户 / 构建标识）；内容区 `max-w-5xl`(1024)；各页根容器由 `space-y-*` 变**两列 grid**，卡片列表（建议 / 信号 / 持仓 / 今日行 / 板块 / 资金族 / 历史）内部再分两列；持仓与信号弹层加宽（`lg:max-w-2xl`）；市场页口径脚注 `lg:columns-2` |
| ≥ 1280（`xl`） | 设置页（表单密集）才分两列；行业宽度条目三列 |
| ≥ 1536（`2xl`） | 内容区放到 `max-w-7xl`(1280)，卡片流三列，行业宽度条目四列 |

- **只加类名、不重排结构**：唯一的结构改动是 App 外壳（`<aside>` 侧栏 + 包一层 `<div>` 承载 header/main/footer），手机端 DOM 顺序与样式不变；主 Tab 按钮抽成 `TabButtons`，顶部与侧栏共用同一份。
- **断点选 `lg` 而不是 `md`**：768 宽就切两列会把设置页的字段标签挤成换行、输入框变窄；平板宁可单列加宽。
- **跨列要显式写**：整行块（总览定投条、今日建议筛选 chips、`查看更多/更多` 按钮）加 `lg:col-span-2 2xl:col-span-3`，否则会被挤到下一列（1920 下表现为卡片跑到右上角）。
- 市场页趋势市卡片在 `lg` 变左右两栏（左：分数 / 闸门 / 建议，右：宽基指数明细），避免一张卡拉满 1024px。
- 验证方式：1280 / 1920 直接看浏览器窗口；手机与平板宽度用「外层页面 + 定宽 iframe」（媒体查询按 iframe 宽度生效，1920 再加 `transform: scale()` 缩放进视口截图），未引入额外测试依赖，也不改动 `dist/` 产物结构。

### 8.6 主题与动效（换肤：暖白 / 午夜蓝，双主题 + 微交互）

**两套主题**，以 `<html data-theme>` 切换（Tailwind 的 `dark:` 通过 `@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *))` 绑到同一属性上）：

| | 浅色（默认） | 深色（`data-theme="dark"`） |
| --- | --- | --- |
| 背景 / 卡片 | `#f7f4ed` 暖象牙白 / `#fffdf9` | `#0d1420` 午夜海军蓝 / `#141d2b` |
| 文字 / 次要文字 | `#16191d` / `#5c6470`（≈7:1） | `#eaf0f8` / `#9cb0c6`（原 `#7d8ca6` 提亮） |
| 主色（按钮、强调） | 香槟金 `#8d6428` | 香槟金 `#d7ab63` |
| 涨 / 跌 | `#bf2f24` / `#0d7a5a` | `#ff6b63` / `#34d6a0` |

- **根因修复**：`globals.css` 末尾原来有一段 `@media (prefers-color-scheme: dark){ :root{…} }`，会把调好的海军蓝+金**覆盖成 `#0a0a0a` 纯黑 + `#a1a1a1` 灰字**（还顺手把 primary 换成近白、图表换成紫色系）。系统处于深色模式的用户看到的就是「黑不拉几、字看不清」。该段已删除；浅色为默认，深色只能由用户主动切换。
- **不闪白**：`index.html` 里内联一段脚本，在首帧前把 `localStorage["app:theme"]` 写到 `data-theme`；React 侧的 `readTheme()` 也从这个属性读初值，避免「先浅后深」闪一下。切换按钮在手机 header 右上与桌面侧栏（用户名旁），同时更新 `<meta name="theme-color">`（手机地址栏配色）。
- **语义色 token**：新增 `--up / --down / --warn / --info / --success / --danger`，两套主题各定义一次；把散落在视图里的 `text-amber-300 / text-sky-300 / text-red-300 / text-red-400 / text-emerald-400` 等 **-300/-400 号色换成这些 token**（这些浅色号色在浅底上几乎不可见，是「看不清」的另一半原因）。`bg-red-500/15` 这类半透明底色两套主题都能用，保持不动。
- **图表跟随主题**：饼图/面积图早已用 `var(--chart-*)`、`var(--primary)`；本次把资金流柱状图里硬编码的 `#ef5350 / #2ebd85` 换成 `var(--up) / var(--down)`，切肤时不用重绘逻辑。
- **动效**（全部走 CSS 关键帧/过渡，仅数字滚动用 rAF；`prefers-reduced-motion: reduce` 下统一关闭）：
  - 入场：切 Tab / 首屏 `rise`（10px 上浮 + 淡入，`.anim-rise`，列表用 `.d1…d6` 依次延迟）；
  - 卡片：`.card-lift` 悬停上浮 3px + 阴影加深 + 边框转金（仅 `@media (hover: hover)`，触屏不触发）；`.sheen` 悬停扫光；
  - Tab：`.tab-pill` 背景/文字颜色过渡 + 按压缩放；侧栏当前项加金色导轨 `.nav-active`；
  - 数据条：`.anim-grow` 从 0 生长到 `--w`（趋势市分数条、行业宽度条）；
  - 数字：`useCountUp()`（`src/motion.ts`，easeOutCubic 700ms）用于总资产与趋势市分数，系统要求减少动态时直接给终值；
  - 弹层：`anim-fade` 遮罩 + `anim-pop` 面板，遮罩加 `backdrop-blur-[2px]`；
  - 骨架屏：`.skeleton` 呼吸 + 扫光。

注意：`dist/`（仓库根）仍是唯一的部署产物，镜像只 `COPY dist/`；改完前端必须在 `frontend/` 内 `npm ci && npm run build`，再 `rsync -a --delete dist/ ../dist/`，源码与 `dist/` 一起提交。若只提交 `frontend/` 而没更新根 `dist/`，线上前端不会变。`frontend/dist/`、`frontend/node_modules/`、`frontend/dev/local-store.json` 已 gitignore；根 `.dockerignore` 排除 `frontend`，源码不进镜像。


---

## 9. 部署与运维

### 9.1 部署方式（2026-11-30 起：push 即上线）

**生产环境 = 阿里云 ECS `cn-hangzhou`（实例 `i-bp1byvgkkeo9il0w1qma`），地址 `http://120.26.36.114:8082`。**

链路：`git push origin main` → GitHub Actions `.github/workflows/auto-deploy.yml`（`appleboy/ssh-action`，密钥存 repo secret `SERVER_SSH_KEY`）→ SSH 到服务器 → `bash /root/auto-deploy.sh chicang-guanjia`：

```bash
cd /root/chicang && git fetch … && git reset --hard FETCH_HEAD
docker build -t chicang:local . && docker rm -f chicang || true
docker run -d --name chicang --restart unless-stopped --network cc-net -p 8082:80 … chicang:local
```

- 镜像：`node:22-alpine`，仅 `npm install --omit=dev`（唯一依赖 mysql2）；
- 容器内监听 **80**，映射到宿主 **8082**（宿主 80 被 libretv 占用）；健康检查 `/healthz` → `{ok:true, mode:"mysql"}`；
- 网格/数据：同机 `cc-mysql`（MySQL 8.0，库 `chicang`），容器 `cc-net` 内解析；
- **每次部署 `docker rm -f` + 重建，有约 20 秒中断**；部署成功的判据 = 服务器 `/root/chicang` 的 HEAD 等于远端 main；
- **回滚**：`cd /root/chicang && git reset --hard <旧 sha> && bash /root/auto-deploy.sh chicang-guanjia`；
- **备份**：`docker exec cc-mysql mysqldump -uroot -p*** --single-transaction chicang | gzip > /root/backups/chicang-$(date +%Y%m%d-%H%M%S).sql.gz`（首次已做：`chicang-20261130-095704.sql.gz`，8 张表）。

#### 9.1.1 构建时间戳：页脚「构建 YYYY-MM-DD HH:mm」到底是谁的时间

以前页脚读的是 `__BUILD_ID__`（Vite `define` 注入），**是「前端源码打包那一刻」的本地时间**——不重建 `dist/` 就永远不变，push 后容易误判成「没部署」。

现在改成**线上镜像的构建时间**：

- `Dockerfile` 在 `COPY dist/` **之后**执行 `RUN node -e … > /app/build-time.txt`（`+08:00` 硬编码：alpine 镜像无 tzdata，中国无夏令时），所以「dist 变了才重新生成」；内容没变时该层命中缓存，时间保持上次构建时刻（这本身就是事实）。
- `server.mjs` 顺序取值：`BUILD_TIME` 环境变量 → `/app/build-time.txt` → 进程启动时间（本地直跑兜底）。
- 新增 `GET /version` → `{ok, build_time, started_at, mode}`，与 `/healthz` 一样免口令（口令开启时也能用来核对线上版本）。
- 前端 `App.tsx` 启动时 `fetch("/version")`，取到就覆盖页脚两处「构建 …」（桌面侧栏 + 页面底部）；取不到（本地 vite dev / 旧版服务）保持常量，不影响使用。

判读方式：把页脚的「构建」时间和现在时间对比——`10:06` 就是 2026-11-30 10:06 那次镜像构建；若你刚 push 完页面还显示旧时间，先强刷，再 `curl http://120.26.36.114:8082/version` 确认服务端值。

**域名**：ECS 在大陆，域名须 ICP 备案（要求包年包月实例 + 主体证件，审核 7–20 个工作日）；当前是 `ecs: trial` 按量实例，不具备案资格，因此先用 `IP:8082` 访问。若要上域名/HTTPS，需先换可备案实例或改用香港节点。

### 9.2 环境变量

| 变量 | 说明 |
| --- | --- |
| `DB_HOST/PORT/USER/PASSWORD/NAME` | 显式数据库配置（**优先级最高**；密码只填控制台） |
| `WX_MYSQL_ADDRESS/USER/PWD/DATABASE`（或 `MYSQL_ADDRESS/USERNAME/PASSWORD`） | **历史**：微信云托管自带 MySQL 自动注入（云托管已停用，代码保留兼容） |
| `DB_POOL_SIZE` | 连接池上限，默认 10 |
| `PORT`（默认 80）/ `STATIC_DIR`（默认 /app/dist）/ `HANDLER_PATH` | 容器布局适配 |
| `DB_DEV=memory` | **仅本地冒烟**（node:sqlite），禁止上线 |

### 9.3 迁移顺序（重要）

**先执行 SQL，再发布新代码**（代码先行会报表/列不存在）：

| 版本 | 新库 | 旧库（guanjia） |
| --- | --- | --- |
| M4 | `schema.sql` 已含 | `migrate-m4.sql`（trades.source + dca_plans 表） |
| M5 | 已含 | `migrate-m5.sql`（trades.fee + net_amount，均 NULL 可空） |
| M6 | 仅代码 | 仅代码（无 DDL） |

前端更新流程：前端工程 `npm run build` → 更新 `dist/` → 重新打包/推送发布。

### 9.4 本地开发

`DB_DEV=memory node server.mjs`（自动建表、内存库）→ `http://localhost:80` 冒烟；API 直接 `curl '/functions/v1/app?action=users'` 等。

---

## 10. 安全与信任模型

1. **姓名即身份，仅数据分隔，非访问控制**：开启公网访问后，拿到链接者输入姓名即可读写对应数据。当前设计面向「两人私用」；更强隔离需加口令或微信登录（README 已声明）。
2. 输入面收敛：body ≤20KB；user_id/ID 全 UUID 正则；代码/日期/数值正则+白名单；JSON 列整树 sanitize（§5.4）；SQL 参数化 + 标识符消毒。
3. 静态文件服务防路径穿越（normalize + startsWith 校验、`\0` 拦截）。
4. 上游依赖白名单化：海外指数只认已解析验证过的代码（usNDX/hkHSI），银行金只认 6 家白名单。
5. 所有输出 `cache-control: no-store`（API 层）；前端 assets 一年 immutable。
6. 建议内容附「仅供参考，不构成投资建议」免责文案（前端固定展示）。

---

## 11. 已知约束与风险（按影响排序）

| # | 风险 | 说明 | 现有缓解 / 建议 |
| --- | --- | --- | --- |
| 1 | **无鉴权** | 公网+姓名即可访问（§10-1） | 设计取舍（私用）；加口令/微信登录前勿共享链接 |
| 2 | **无事务** | 扣费=写流水+改持仓+写幂等键+改游标 4 步；建议=删-插 N 条。中途失败会留下不一致（如流水在、持仓未改） | 幂等键可人工修复（删 key 重扣、删流水重算）；建议升级为 MySQL 事务或 outbox |
| 3 | **并发竞态** | 两个实例/两次 refresh 同时跑：run_state 是 check-then-act，存在双扣窗口；建议删-插可能互相覆盖 | 数据量小、用户少，概率低；建议加 `INSERT ... ON DUPLICATE` 原子占位（run_state 行锁） |
| 4 | ~~**无节假日表**~~ **已修复（M6.3）** | ~~`isTradingDay` 仅周一~五~~ 现内置 2025–2026 休市日表（`MARKET_HOLIDAYS`，指数日线反推核对），快照/顺延/锚点/定投全部按交易日 | 每年 11 月国务院公布次年安排后补表；逾期未补退化为跳周末（不影响资金安全） |
| 5 | **上游脆弱性** | 5 个免费源按「字段位」解析（GBK/`~`/JSON 路径），任一改版即断；基金实时=逐只 3 日净值 HTTP，持仓多时 dashboard 延迟上升（估算元数据循环也是串行）；**腾讯日线接口会按 IP 限流**（实测批量抓取下返回 302/501） | 失败降级链已较完整；M13 起日线加**新浪备源**（`fetchKlineHistory` 主源重试 1 次 → 新浪 不复权 降级），限流时买卖点/回测/趋势市仍可用；建议加抓取监控/告警、基金净值批量接口、并行化 fundMeta |
| 6 | ~~**delete_position 不处理定投**~~ **已修复（M6.1）** | ~~孤儿 dca_plans 留在表里~~ 删除持仓时已级联删除计划 | M6.1 落地（§6.9-9） |
| 7 | **积存金历史为代理** | sh518880 缩放近似，与 Au99.99 实际走势有基差 → GD 规则的回撤/均线判断在回填初期有偏差 | 标注 source=`proxy:*`；可换用有免费历史的金源 |
| 8 | **run_state 只增不清** | `snap:*` 每码每日一条、`dca:*` 每期一条，长期膨胀 | 加定期清理（>2 年 snap、>1 年 dca 已完成期次、过期 fundmeta） |
| 9 | **成本口径历史断层** | M5 前流水无 fee，旧持仓成本不含费（README 已声明不追溯） | 产品侧已告知；如需精确须删流水重录 |
| 10 | ~~**前端源码缺失**~~ **已解决（2026-10-12）** | 源码已入仓 `frontend/`（§8.4）；M6.1/M6.2/M6.4 前端接线已完成（§6.11） | 剩余项：`npm run build` 自动化（CI） |
| 11 | **无测试/CI** | 只有 memory 模式手工冒烟；规则引擎是纯函数，很适合单测 | 对 rules.mjs/费用模型/FIFO/日期工具补 vitest 单测 |
| 12 | **建议同日重建** | 当日多次 refresh 会删插覆盖（预期行为，但失败半途会短暂空窗） | 可改为 upsert by (user, code, rule_id, date) |
| 13 | **深市宽基资金流未覆盖**（M11 新） | 资金流 v1 只覆盖沪市挂牌的 7 族 14 只 ETF（§6.14）。纯深市宽基（创业板 159915、深证100 159901、深市沪深300 159919 等）无公开历史份额接口，深交所报表只有当日快照 → 这些标的的申赎进不了指标 | 想补齐：每日收盘后把深市当日快照写进 run_state 自建序列（上线次日起才有数据，前端需标注「深市样本积累中」）；或改用付费源 |
| 14 | **买卖点信号为纯技术面且样本有限**（M12 新） | 三策略只用日线 K 线与实时量比，回测窗口约 300 个交易日、单标的成交 0–5 笔，统计意义有限；盘中信号用现价覆盖、未收盘可能反复；不构成投资建议，更不自动下单 | 想增强：接入分钟级数据与资金流向因子、扩大回测窗口（拉 500+ 根）、按策略做参数寻优；推送提醒需外部服务（§12.2-8） |
| 15 | **趋势市判定是技术面近似，拐点是滞后信号**（M13 新） | 趋势市 = 3 个宽基指数 + 18 个板块 ETF 代理，不含宏观/流动性/政策因子；ETF 代理 ≠ 行业全样本（小规模 ETF 的折溢价会污染趋势）；拐点＝均线交叉/关键位突破，本质滞后于价格，不是预测；闸门只降级限频、**不阻止手动加仓**；冷却按自然日算，跨长假会略早解锁 | 想增强：加入融资余额/北向/波动率等资金面因子、板块按市值加权而非等权代理、拐点结合成交量与背离；闸门阈值可做成用户可配置（放设置页） |
| 16 | **行业宽度是当日截面，不是均线宽度**（M14 新） | 宽度只吃当日涨跌幅：上涨家数占比 / 中位涨幅 / 强弱占比，**没有「站上 MA20 的个股占比」**（那需要 5000+ 只个股的 MA20，免费源下每次刷新要抓 5000+ 根日线，不可行）；申万一级 31 行业是标准分类，但与 M13 的 18 个 ETF 主题不完全对齐（中概互联/红利/黄金无 A 股行业口径，恒为 null）；北交所个股在新浪节点无行情，已剔除；5 日均宽需每日快照累积，上线首日只能看单日 | 想增强：盘中改用分时涨跌分布；「站上 MA20 占比」需自建日线缓存（每日收盘后批量落库）；二级行业下钻（新浪 `sw2_` 131 个节点已可用） |

---

## 12. 后续开发建议

### 12.1 短期（低成本高收益）
1. ~~补前端源码工程入仓~~（**已完成 2026-10-12**，见 `frontend/` 与 §8.4）；~~场内佣金输入框~~（**已完成**，§6.11）；剩余：`npm run build` CI 化；
2. ~~**delete_position 级联处理 dca_plans**（§11-6）~~ 已完成；
3. **rules.mjs 单测**：FIFO/赎回费阶梯/成本重放/日期工具（纯函数，零成本高保障）；
4. **run_state 清理任务**（启动时或每周触发一次轻量清理）；
5. **抓取健康探针**：对 5 个上游源各打一个「金丝雀」码，失败写 run_state 并在设置页显示数据源状态。

### 12.2 中期（一致性/可用性）
6. **关键写路径事务化**：扣费、删流水重算、建议重建包进 `BEGIN/COMMIT`（mysql-supabase 层加 `withTransaction`）；
7. **找机会推送**（M20 后续）：盘中整点/收盘调 `action=opportunities`，出现新的 A 级候选时走企业微信机器人/Server酱 webhook；需要外部 key 配置；
7. **原子幂等**：run_state 占位改 `INSERT … ON DUPLICATE KEY UPDATE`，根除双扣窗口（§11-3）；
8. ~~**交易日历**~~ 已完成（M6.3，静态休市日表 + 指数日线反推核对；每年 11 月补次年）；
9. **基金净值批量化**：dashboard 的基金实时改批量/缓存（分钟级内存缓存 + run_state 兜底），压低 P95；
10. **简单口令**：每用户可选口令（HMAC 校验 + Cookie），满足「半公开」场景的最小隔离。

### 12.3 长期（产品方向）
11. **微信登录**（云托管天然支持）替代姓名制，顺带获得推送能力（建议/净值发布/扣费提醒）；
12. **规则引擎扩展点**：目前规则硬编码在 rules.mjs；若要做「用户自定义规则」，建议抽象为 `{id, cond(ctx)→bool, make(ctx)→advice}` 注册表 + 阈值 schema（sanitize 已预留 JSON 承载）；
13. **回测**：snapshots + trades 已具备数据基础，可对 S2/S3/E1 等规则做「假设执行」回测，增强建议可信度；
14. **多币种/港股美股持仓**：代码体系（`hk`/`us` 前缀）上游已部分支持（海外指数、重仓含港美股），存储与规则层预留扩展位。

---

## 附录 A：接口-模块调用关系

```
GET dashboard  ─→ billDcaPlans ─→ positions/trades/snapshots/settings/dca_plans/run_state
               ─→ fetchRealtimeByCodes(交易所+黄金) / fetchBankGoldRealtime
               ─→ buildEstimates → fundMeta(run_state缓存) → fetchFundIndexBinding/fetchFundTopHoldings
GET today      ─→ fetchRealtimeByCodes(全码) + 银行金 + 快照兜底 + buildEstimates + fundMeta(QDII)
POST refresh   ─→ fetchRealtimeByCodes(全码) → 快照写入(run_state幂等) → billDcaPlans → regenerateAdvices
                 ─→ loadHistory+backfillIfNeeded → fetchKlineHistory/fetchFundNavHistory(sh000300)
                 ─→ evaluatePosition/evaluateAllocation (rules.mjs) → advices 删插
add_trade(基金) ─→ buildBuyLots → sellFeeEstimate (FIFO)
GET etfflow    ─→ fetchSseEtfShareMap(STAT_DATE, run_state 缓存) + fetchFundNavHistory(逐只缓存)
                 ─→ broadEtfFlow：Δ份额×净值 → 分族汇总/连续天数/逐日序列
GET opportunities ─→ oppCandidates(pool: 4 宽基 + 18 行业 ETF / mine: 持仓 ∪ 自选)
                 ─→ fetchRealtimeByCodes(一次性) + cachedKline(300根, run_state 20min) 逐码 mapLimit(4)
                 ─→ marketSnapshot/breadthSnapshot（并行，读缓存）→ buildEnv 出闸门与宽度
                 ─→ buildOpportunities(五类门槛 → 打分 → 排序取前 12)
                 ─→ 头部 10 只 fetchMoneyFlow → 第二遍补「资金异动」与 backtestStrategy 历史胜率
                 ─→ 进程内 Map 缓存 60 秒（只缓存精选池）
GET market     ─→ marketSnapshot：21 码(3 指数+18 板块ETF) cachedBars(mkt:k:{code}, 40min)
                 ─→ trendOf/sectorTrend + turningPoint(regime.mjs) → marketRegime → mkt:v1 快照(10min)
                 ─→ breadthSnapshot（与上并行）：31 个申万一级行业 fetchSw1Constituents 翻页 → industryBreadth/marketBreadth
                 ─→ withHistory(12 日) + sectorBreadthMap → mkt:bw:v1 快照(15min)；sectors[i].bw 由 sector_bw 回填
refresh 闸门    ─→ marketSnapshot.regime.gated ? gateAdvices(advices, regime) : 原样
                 ─→ F1/E1/G1 买入降级 watch/info + detail.gated；7 天冷却内重复触发不生成
```

## 附录 B：关键代码索引

| 主题 | 位置 |
| --- | --- |
| 路由与全部 action | `functions/handler.mjs` `route()` |
| 定投扣费 | `functions/handler.mjs` `billDcaPlans()`（design 9.1） |
| 成本重放 | `functions/handler.mjs` `rebuildPositionFromTrades()` |
| 盘中估算 | `functions/handler.mjs` `buildEstimates()/fundMeta()`（design 9.3） |
| 建议重算 | `functions/handler.mjs` `regenerateAdvices()` |
| 规则/阈值/费用模型 | `functions/rules.mjs`（DEFAULT_THRESHOLDS / feeConfig / buildBuyLots / sellFeeEstimate） |
| 行情源 | `functions/quotes.mjs`（各 fetch* + normalizeCode/lookupSymbol） |
| 宽基资金流（M11） | `functions/quotes.mjs` `BROAD_ETF_FAMILIES`/`fetchSseEtfShareMap()`；`functions/handler.mjs` `broadEtfFlow()`（§6.14） |
| 趋势市判定与建议闸门（M13） | `functions/regime.mjs`（`trendOf/marketRegime/turningPoint/sectorTrend/gateAdvices` + `INDEX_UNIVERSE/SECTOR_UNIVERSE/GATE_CONFIG`，纯函数）；`functions/handler.mjs` `marketSnapshot()/cachedMarketBrief()/cachedBars()`（§6.16） |
| 行业宽度（M14） | `functions/breadth.mjs`（`INDUSTRY_UNIVERSE/SECTOR_INDUSTRY_MAP/statsOf/scoreOf/zoneOf/industryBreadth/marketBreadth/mergeIndustries/sectorBreadthMap/withHistory`，纯函数）；`functions/handler.mjs` `breadthSnapshot()`；`functions/quotes.mjs` `fetchSw1Constituents()/fetchTradingDate()`（§6.17） |
| 看盘今日操作（M38） | `functions/strategy.mjs`（`PLAN_CONFIG/PLAN_NOTE/PLAN_PLAY_LABELS/statOf/backtestPlays/buildStrategyPlan`，纯函数）；`functions/handler.mjs` `watchPayload()` 里的 `plan`；`frontend/src/views/Watch.tsx` `PlanCard`/`PlanRow`/`PlanBar`/`QuoteStat`（§6.42） |
| 看盘历史形态（M37） | `functions/shape.mjs`（`SHAPE_CONFIG/SHAPE_NOTE/pearson/similarityLabel/summarizeFwd/buildShapeMatch`，纯函数）；`functions/handler.mjs` `watchPayload()` 里的 `shape`；`frontend/src/views/Watch.tsx` `ShapeCard`/`ShapeSpark`（§6.41） |
| 总览今日提醒（M36） | `functions/alerts.mjs`（`TODAY_ALERT_CONFIG/priorRange/volState/alertFor/buildTodayAlerts`，纯函数）；`functions/handler.mjs` `todayAlertsPayload()/alertSession()/alertDailyBars()`；`frontend/src/views/Dashboard.tsx` 今日提醒区块（§6.40） |
| 实时看盘（M15） | `functions/watch.mjs`（`HORIZONS/STRATEGY_WEIGHTS/INDEX_PRESETS/SECTOR_PROXIES/aggregateBars/emaSeries/macdSeries/atrSeries/bollingerSeries/swingPoints/supportResistance/buildForecast/SWING_CONFIG/buildSwingLine`，纯函数）；`functions/handler.mjs` `watchPayload()/watchPresetHits()/searchWatch()`；`functions/quotes.mjs` `fetchMinuteKline()/fetchMinuteKlineSina()/fetchMinuteKlineTencent()/searchSymbols()`（§6.18） |
| 找机会（M20） | `functions/opps.mjs`（`OPP_TYPES/OPP_CONFIG/oppMetrics/gate*/evalOpportunity/buildOpportunities/buildEnv`，纯函数）；`functions/handler.mjs` `opportunitiesPayload()/oppCandidates()/cnStamp()`（§6.24） |
| 三策略回测（M12 引擎，M20 复用） | `functions/signals.mjs`（STRATEGIES/SIGNAL_CONFIG/evaluateCode/backtestAll/backtestStrategy，纯函数）——页面已下线，只被找机会页的「历史胜率」调用（§6.15/§6.24） |
| 查询兼容层 | `mysql-supabase.mjs` |
| 建表/迁移 | `schema.sql` / `migrate-m4.sql` / `migrate-m5.sql` |

## 附录 C：版本与变更记录

| 版本 | 说明 |
| --- | --- |
| M6（当前） | 新增「今日收益」Tab；无 DDL |
| M5 | 场外基金手续费：trades.fee/net_amount；成本含申购费；FIFO 赎回费 |
| M4 | 定投 dca_plans；trades.source；盘中估算 |
| M1–M3 | 基础持仓/交易/快照/建议/设置 + 规则引擎 v1 |
| 2026-12-23 · M38 看盘「今日操作」+ 界面梳理 | 用户「重新梳理看盘功能，尤其做 T 功能，我一般第一天买第二天卖，或者日间先卖后买…能不能根据不同股票设计出胜率最高的策略，比如建议持仓、建议加仓…界面更好看一点」。看盘页 K 线下新「今日操作」卡（结论先行：可考虑加仓 / 可做隔日 T / 可做先卖后买 / 建议持仓不动 / 建议观望 + why + 胜率最高 + 5 种打法胜率条 + 今日触发 + 持有信息 + 基准）；`functions/strategy.mjs` 按个股 500 根日线回测（隔日 T、逢跌买、先卖后买、回踩加仓、突破加仓），胜率/平均都是扣双边成本后的口径，样本 <20 不参与评选；同步重排行情头（大价格、6 格数据条、分段周期切换、精简说明、tab 样式）。实测「先卖后买」在多数票上是负期望，页面如实展示。`m-plan` 87 条，全套 **1513 条全过** |
| 2026-12-22 · M37 看盘「历史形态」 | 用户「看盘下面加个功能，历史形态」。看盘页签栏加第 5 个「历史形态」：最近 20 个交易日收盘走势，在 500 根日线（≈2 年）里找最像的 6 段（皮尔逊相关 0.5+、互不重叠、且那段的「之后 20 日」必须已在历史里走完），给出每段的相似度/区间涨跌/之后 5·10·20 日/后 10 日最高最低 + 三档汇总；手写 SVG 小图：实线形态 + 虚线之后 + 淡灰当前形态叠加。同时兜住两个行情坑：盘中用实时价覆盖今天未完成的 close；收盘后腾讯日线会撤掉今天那根 → 用实时行情拼一根补上（只给形态）。`m-shape` 79 条，全套 **1426 条全过** |
| 2026-12-22 · M36 总览「今日提醒」 | 用户「在总览上加上今日提醒的功能，例如量能不够啊，或者突破放量啥的」。总览原来只有收盘后的「今日建议」，盘中没有任何「今天它怎么了」的提示。新增 `functions/alerts.mjs`：量比（腾讯，已按交易时间折算）+ 现价 vs **今天之前** 20 个交易日高低点 → 每只最多一条最要紧的提醒（放量突破/缩量突破/冲高回落/放量跌破新低/放量下跌/价涨量缩/量能不够/放量/涨跌≥3%…）；覆盖持仓场内 ∪ 自选场内，场外基金与积存金不进提醒但角注写明。`dashboard` 回包加 `today_alerts`（盘中 60s 缓存，休市/未开盘不拿昨天充今天）；前端总览加区块，点一条跳看盘带「← 返回「总览」」。新增 `m-alerts` 100 条，全套 **1348 条全过** |
| 2026-12-10 · M35 分时线连续（空白分钟用前一笔价补齐） | 用户「sh589490 这个的分时图，跟啥似的，咋不连续呢」。不是画错，是冷门 ETF 有些分钟根本没有成交，1 分钟接口就不返回那根 bar，240 个槽空着 107 个，折线在这些空槽断成好几截。后端新增 `fillIntradayCloses()`（空槽补前一笔收盘价、只在首尾之间补、不往未来延伸、跨日丢弃），下发给前端 `intraday.closes`；`CandleChart` 加 `series` 优先画它，脚注说明补了几分钟。**只补线不补 K 线**：成交量柱、方向评分、T 点仍走真 bar。`m15` 380→**396**，全套 **1248 条全过** |
| 2026-12-10 · M34 分档触及（重算保留上一档，触及只算生效期） | 用户「虽然价格重新计算了，但最好还是保留上一次的结果，重新设定有没有触及到上下点」。M32 只锁了价位：触及仍按整日高低点算（11:03 锁出来的档位，拿 09:35 的低点说「已触及」），重算后上一档也没结算。新增 `tPointTouches()`（窗口内首次触及时刻 + 窗口最低最高），`pin.seg` 记这一档的触及（起算时间三种来源、现价穿过即刻记、写库后不丢），`pin.prev` 在重算时把旧档连同触及与原因一起保留。`m15` 358→**380**，全套 **1232 条全过** |
| 2026-12-04 · M33 看盘页返回按钮 | 用户「从别的页面链接到看盘里，能不能加个返回的按钮啊」。SPA 用 `replaceState` 写 hash 没有历史条目，浏览器后退回不去。改成 App 记住「从哪个 Tab 带着代码跳进来」（`watchFrom` + ref，侧栏直接进不记），看盘页顶部渲染「← 返回「找机会」」；点返回 `setTab(来源页)`，滚动位置记忆让视野也回到原处。顺带把 `m15` 的分时支撑断言 `<0` 改成 `≤0`（`distPct` 舍入到 2 位会出现 `-0`，`Number(-0)<0` 为 false，下午跑偶发假失败）。全套 **1210 条全过** |
| 2026-12-04 · M32 日内 T 点锚定（锁当天档位，失效才重算） | 用户反馈「日内 T 点一直在变，价格接近低点、低点就更低，一直买不到」。根因：`gap = max(现价×0.4%, ATR×k)` 每 15 秒随现价重算，是 moving goalpost。改成：当天首次算出的低吸/高抛价落 `run_state` 锚定，`locked` 时价位不动（距离/区差/评级仍按现价重算），只有价格走穿 0.3% 才 `revised` 并留痕（`from→to`+原因，最多 20 条，页面显示最近 3 条），一天跌破 3 次直接劝退「单边下跌，今天别接」。跨日重锁。`m15` 331→**357**，全套 **1209 条全过** |
| 2026-12-04 · M31 热点页（全局消息 → 关联标的今日涨跌） | 用户澄清要的是「一个板块专门放突发利好，消息是全局推送」。M30 的个股公告不够：这次新增 `functions/hot.mjs` + `action=hot`，取同花顺快讯 4 页（覆盖昨晚 19:00 → 现在）、用同花顺标注的 `stock[]/field[]` 作关联、批量取腾讯行情算逐只涨跌与平均涨幅，输出 `items/movers/themes/window`，前端加「热点」Tab。**不判断利好利空**，只并列消息与涨跌；`hot` 仅是 avgPct≥3% 的跟涨标记。冷请求 1.4 s。`m-hot` **52 条**，全套 **1183~1184 条全过** |
| 2026-12-04 · M30 找机会加消息面 | 用户「在找机会中可以加入消息面的利好」。不做「AI 读新闻判利好」（给不出可核对依据、最容易变成编），改走**公开公告 + 标题关键词命中**：新增 `functions/news.mjs`（东财公告库、利好/风险两组词、`buildNewsDigest`、`capGradeByNews`），头部 12 条个股候选挂 `news` 并 30 分钟缓存；利好不加分、命中风险词 A→B；ETF 不补（公告库对 ETF 返回 0 条）。`m20` 260 → **292 条**，全套 **1131~1132 条全过** |
| 2026-12-03 · M29 日内 T 点跟着周期 | 用户「日内 T 点也随选择的 k 线时间来推测」：M27 只让方向评分跟周期走，T 点还吃 5 分钟结构/ATR。这次 `buildForecast.levels` 改成「选中周期结构」（周期不够 25 根才退回 5 分钟），`buildTPoints` 加 `periodBars/scale` 并回包 `period`，前端标题跟着写「日内 T 点（5 分钟结构）」/「波段 T 点（日线结构）」；顺手修「日线档当日区间其实是昨天」的 bug（盘中 sina 日线还没有今天这根）。`m15` 321 → **331 条**，全套 **1099~1100 条全过** |
| 2026-12-03 · M28 精选池加个股龙头 | 用户问「为啥精选池里只有 ETF，没有个股」。原来只放 ETF 是因为全市场 5000 只扫不动（§6.24），不是个股不能扫。这次在 `functions/opps.mjs` 加 `OPP_STOCK_POOL`（19 只行业龙头，每个行业一只，跟 18 个 ETF 代理一一对应），`oppCandidates` 池子变成 22 ETF + 19 个股 = 41 只，回包加 `pool.byKind`，页面口径补「个股有涨跌停/停牌/退市风险」；顺带把 `minScore=55` 改成「所有压分之后再判」，堵住 53/54 分漏出的门槛漏洞（场内 + 场外）。实测冷扫描 7.0 s、缓存 100 ms。`m20` 250 → **260 条**，全套 **1089~1090 条全过**（视当天是否有分时数据） |
| 2026-12-02 · M27 方向评分三档跟着周期 | 用户要求「方向评分要根据选中时点的 K 线图做不同分析，1 分钟就预测未来 1-3 分钟，5 分钟图就是 5/10/15，永远是下面三根线」：`functions/watch.mjs` 用 `horizonsForScale(scale)`（`h1/h2/h3`，`minutes = scale × k`，`scale≥240` 回到 d1/d2/d3）替换写死的 `HORIZONS`，`buildForecast` 改在「当前周期 K 线」上按 1/2/3 根聚合，回包每档带 `minutes`、顶层带 `scale`；`functions/handler.mjs` 传 `scaleBars`/`scale`，场外基金免责声明去掉「1/5/10 分钟」字样；前端方向评分标题从档位文案拼出「未来 5 / 10 / 15 分钟」。`m15` 313 → **322 条断言**，全套 **1080 条全过** |
| 2026-12-02 · M26 分时固定一天 + 两处弹窗修复 | 用户反馈「分时图最好是不能放大缩小的，固定一天，然后下面的坐标时间点有问题」「添加持仓弹窗跑到内容中间」「从总览点了添加持仓后，之后点持仓 tab 都直接弹窗」：`functions/watch.mjs` 新增 `intradaySlots()`（240 个分钟槽 + 10 个刻度，分钟线标号是结束时刻，所以从 09:31 / 13:01 起），`functions/handler.mjs` 的 `scale=1` 改取 400 根 1 分钟数据并把 `slots/ticks` 放进 `intraday`；`CandleChart` 增加固定轴模式（按槽位画、未来槽留空、禁用缩放拖动、`11:30/13:00` 合并标签），`Watch` 的分时「今天」改按东八区判；`Positions` 的 `Modal` 改 `createPortal(…, document.body)` 修好被 `anim-rise` 的 transform 破坏的定位，`addSignal` 改为「消费后由 App 清零」（`useRef` 版本因组件卸载丢失而无效）。`m15` 301 → **313 条断言**，全套 **1071 条全过** |
| 2026-12-02 · M25 分时图 + 压力支撑，波段下线 | 按用户「能不能增加一个分时图，分时图上有压力和支撑位，波段图不要」：`functions/watch.mjs` 新增 `intradayLevels()`（昨收 / 当日高低 / 均价 / 5 分钟分形拐点 → 现价下方支撑、上方压力，各按由近到远 ≤3 条、0.15% 去重）；`functions/handler.mjs` 的 `watch` 回包新增 `intraday`（日 K 与场外为 null），并**移除** `swing` / `swingRead`；前端看盘 `1 分` 档改为「分时」折线图，`CandleChart` 新增 `baseline`（昨收虚线）与价签取名（前收/当日低/均价），删除波段 tab / 波段结构卡 / 紫色波段线 / 图例与阈值说明；`m15` 289 → **301 条断言**，全套 **1059 条全过** |
| 2026-12-01 · M24 从养基宝同步持仓 | 按用户「基金加仓可以图片识别吗 → 或者可以同步养基宝的数据 → 你去 github 上找一找，有没有养基宝的 api」：从 GitHub `Ye-Yu-Mo/yjb-api` 拿到养基宝浏览器插件老接口的用法，`functions/yjb.mjs` 实现签名（`md5(路径+token+时间戳+SECRET)`）、二维码登录、账户/持仓读取、字段映射（不猜数）与 diff；`functions/handler.mjs` 新增 `yjb_qr / yjb_qr_state / yjb_status / yjb_preview / yjb_apply / yjb_unlink`，token 存 `settings.data.yjb` 且 `action=settings` 响应剥离、`set_settings` 原样接回；持仓页加「从养基宝同步」弹窗（二维码 → 扫码 → 预览勾选 → 导入，新增依赖 `qrcode`）；`m24-yjb-e2e.mjs` **30 条断言**，全套 **1047 条全过** |
| 2026-12-01 · M23 场外按板块看 | 按用户「根据不同板块，到了可以补仓的节点，显示对应的板块，然后里面有一些比较强势优质的基金供挑选，然后可以加自选」：`functions/opps.mjs` 新增 `otcBoardState`（超跌 / 打折定投 / 趋势还在 / 先别动四态 + 优先级 + 5 个信号）与 `otcBoardGap`（离最近补仓节点还差多远）；`functions/handler.mjs` 把 M22 的「按持有行业找同类」换成 **22 板块判定 → 到位板块下钻挑 3 只基金**（板块判定复用 `marketSnapshot`，0 额外请求；到位不足 3 个用最接近的补齐；`picks.gate` 带大盘闸门）；前端 `Opportunities.tsx` 重写成「按板块看场外」卡片（板块名 + 节点徽标 + 信号 chips + 3 只基金 + **加自选** + 看盘 →）；`m20-opps-e2e.mjs` 218 → **250 条断言**，全套 **1017 条全过**；同日追加「场外是补仓+开仓」与「板块要卖出的也提醒下」两次修订（`otcBoardActionLabel` / `otcFundActionLabel` / `otcBoardSellState`） |
| 2026-12-01 · M22 场外同行业参考 | 按用户「场外的也提供参考建议，从待选同行业挑出几个优质的作为建议」：场外回包新增 `picks`——从用户场外基金认出行业（4 宽基 + 18 行业，自起名用东财正式名再认），每个行业搜「XX ETF 联接」「XX」两次、只要场外被动指数份额，按近一年收益 40 / 最大回撤 30 / 夏普 20 / 规模 10 综合后换同类百分位排序，你自己的那只也参与排名并给出「排第几 / 要不要换」的一句话结论；`m20-opps-e2e.mjs` 167 → **218 条断言** |
| 2026-12-01 · M21 找机会分场内/场外 + 看盘复盘 | 按用户「区分场内场外，第一次进页面先问，以后默认记住」「看盘加个复盘，按今日行情解读」：**加** `channel=exchange|otc`（默认 exchange 行为不变；otc 只扫持仓/自选里的场外基金，净值口径三类：打折定投 / 超跌补仓 / 趋势持有，盈亏比按目标 ≤+15%、认错 ≥−4% 的粗口径）；首次进页面弹页面内渠道选择卡并写 `localStorage`，页面常驻 pill 可切；自选允许 `f\d{6}` 场外代码；`functions/watch.mjs` 新增 `buildReview`（日线 + 当日报价 + 主力资金 + 5 分钟分时 → verdict/headline/14 项 stats/flags/points/次日关注位，全场外净值分支），看盘新增「复盘」tab；`m20-opps-e2e.mjs` 87 → **167 条断言**，全套 **934 条全过** |
| 2026-12-01 · M20 找机会替代信号/建议记录 | 按用户「删掉信号和建议记录模块，加个找机会的模块」：**删** `views/Signals.tsx`、`views/History.tsx` 与后端 `action=signals / backtest / ack_signal / advice_history`（含 `computeSignals()`、`sig:v1:*` 触发记录、`sig:bt:*` 回测缓存）；**加**「找机会」页，精选池 22 只（4 宽基 + 18 行业 ETF）按五类模板打分，每条给观察价/支撑/压力/失效价/盈亏比 + 2–4 条理由 + 失效条件 + 历史胜率（复用 `functions/signals.mjs` 的 `backtestStrategy`）。新增 `functions/opps.mjs` 纯函数模块与 `action=opportunities`，进程内 60 秒缓存（只缓存精选池，自选随用户改动不缓存）。`frontend/scripts/m20-opps-e2e.mjs` 87 条断言（含旧接口已下线、盈亏比 <1 硬门槛、四类反例），替换 m12 的 34 条；全套 854 条全过（m13 +4、m14 +3 的断言改为校验找机会的环境） |
| 2026-10-12 · 前端源码入仓 | `frontend/` 收录 React+Vite 源码（修复 §8.4 缺口）；部署产物仍是仓库根 `dist/`；新增根 `.dockerignore` 排除 frontend |
| 2026-10-12 · M6.1/M6.2/M6.4 前端接线 | §6.11：金额式申购切换、价格留空走自动净值（含 15:00 顺延勾选）、场内佣金输入框、`navwait` 待补单文案与徽标、删除流水后重取列表；纯前端 + `scripts/m6-trade-e2e.mjs`，无 DDL |
| 2026-10-13 · 金额显示精确到分 | `fmtMoney`/`fmtY2`（原 `fmtY0` 取整到元）统一两位小数；流水/费用预估文案金额显式两位；净值/价格/份额精度不变（行业口径 4 位/3 位）；纯前端，无 DDL |
| 2026-10-22 · M11 宽基资金流 | §6.14：新 Tab「市场」+ `action=etfflow`，口径= ETF 总份额变化 × 净值（上交所官方历史份额，7 族 14 只）；三级 run_state 缓存；`frontend/scripts/m11-etfflow-e2e.mjs` 22 条断言；修「空结果跨日被当历史缓存」导致 as_of 卡在再前一天的缺陷；顺带修 m5-e2e 两条钟点敏感断言（收盘后误红）；无 DDL |
| 2026-11-04 · M13 趋势市闸门 + 板块趋势 | §6.16：新 `action=market`（免 user_id），趋势市四档评分（3 指数 55% + 18 板块广度 45%）+ 18 个板块趋势与拐点（金叉/死叉/收复60日线/斜率翻转，最近 10 个交易日）；建议闸门：空头/偏弱（<40 分）时 F1/E1/G1 买入建议降级 watch/info 并 7 天冷却（卖出不动、同日重算幂等）；前端市场页趋势市卡片 + 板块趋势筛选、总览/信号趋势市提示、建议卡「已限流」徽标；`frontend/scripts/m13-market-e2e.mjs` 45 条 + 引擎冒烟 35 条；无 DDL |
| 2026-11-27 · M15+++++ 看盘波段线 | §6.18-11：当前周期用 `max(1.15×ATR14, 现价×周期最小反转百分比)` 反向确认高低拐点，已确认段紫色实线、最新未确认段虚线；支持 1/5/15/30/60 分钟与日 K，1 分钟只在当天确认，场外基金按日净值识别。缩放/平移保留窗口相邻拐点并裁到价格区；图例、阈值脚注与悬停读数说明确认状态。`watch` 新增 `swing`，纯函数 `buildSwingLine()`，不新增请求/DDL/存储，不改评分、T 点与建议。`m15-watch-e2e.mjs` 156 → 177 条，全套 658 条 |
| 2026-11-30 · 日 K 档位改 1/2/3 天 | 用户嫌 5 个交易日太远：`HORIZONS_DAILY` 改 d1/d2/d3、aggregate 1/2/3（240 根 → 240/120/80），前端标题和免责声明同步；60 根日线时 1/2 天档有结论、3 天档自己降级。m15 289 条全过 |
| 2026-11-30 · 波段核查 + 解读 | 放大后波段线错位（用了绝对下标）已修；拐点判定改为先更新极值再判反转（冲高回落那根的高点不再被漏掉）；新增波段解读：结构三态（0.4% 容差）、波段支撑/压力、回撤/反弹位置、最近 4 段、平均波幅对比；删掉做 T 助手整卡。m15 扩到 287 条（+24）|
| 2026-11-30 · 做 T 闸门 + tab 化 | 低吸加闸门：大盘 ≤-1%、量能 <0.6、主动买盘 ≤40%、主力大幅流出、跌破支撑 → 暂停低吸（高抛仍可先卖后买）；软条件只提示减半。K 线下四块卡片收成 tab（徽标带状态，记住上次选择）。m15 扩到 263 条（+25）|
| 2026-11-30 · 实时播报（M17） | 看盘新增播报卡：量能（剔除未完成 K 线）/ 主动买盘（量价推算）/ 主力资金（新浪 `netamount`）/ 关键位 → 三维加权的「偏多·偏空·没方向」+ 一句建议；`alert`/`warn` 级提示弹 toast（同一条 3 分钟冷却）。东财资金接口对阿里云 TCP 重置，故资金改走新浪。m15 扩到 238 条（+41）|
| 2026-11-30 · 黄金取价再修（云上第二跳也封） | 东财 push2 对阿里云 IP 出现 **TCP 重置**、上金所官网 403、DNS 又会先返回 AAAA（ECS 无 IPv6 → ENETUNREACH），黄金价再次取不到。**修复**：取价链扩成四级「新浪 → 东财 push2/push2delay → 京东金 6 家银行积存金中位（实测云上唯一稳定源）→ 进程内最近成功价（标 stale）」；`quotes.mjs` 顶部 `setDefaultResultOrder("ipv4first")` 避免 AAAA 先解析导致直连失败。gold-source-test 扩到 26 条（新增银行中位、stale 缓存两档）|
| 2026-11-30 · 日 K 三档改 1/3/5 个交易日 | 日 K 视图此前复用分钟三档（面板写「短线方向评分 1/5/10 分钟」），与日线口径不符。改法：`HORIZONS_DAILY`（d1/d3/d5）+ `buildForecast({mode:"daily"})`，三档按 1/3/5 根日线聚合（240→240/80/48 根），打分器与权重不变；`action=watch&scale=240` 回包 `forecast.mode="daily"`。前端标题/价位卡/指标卡文案随周期切换。m15 增加 20 条断言（含聚合根数、文案、日线不足时降级、分钟周期不受影响）|
| 2026-11-30 · 黄金取价加东财兜底 | **事故**：阿里云杭州整段 IP 请求新浪 `hq.sinajs.cn` 返回 **403**（容器内/宿主机均复现），而积存金的名称与基准价唯一来源就是它 → 「添加积存金」报 `name_unresolved`（未能识别该代码的名称）、已持仓黄金取不到价。**修复**：`fetchGoldRealtime` 改为三级链「新浪 → 东财 `118.AU9999` push2（重试 1 次）→ push2delay」，各源统一返回 `{name:'上金所Au99.99', price, prevClose, pct, quoteDate, source}`；`add_position` 对 `asset_type=gold` 增加名称兜底（名称是固定常量，不再依赖上游可用性），行情源全挂也能录入。新增纯进程测试 `frontend/scripts/gold-source-test.mjs`（17 条：三条链路 + 缩放换算 + 全挂抛错），已并入 `.diag/run-all.sh`（总 675 条）|
| 2026-11-30 · 生产迁到阿里云 ECS | 微信云托管到期停用，生产改为阿里云 ECS（`cn-hangzhou`，2C/2G）+ Docker，`push main` → GitHub Actions → SSH → `/root/auto-deploy.sh` 自动 `docker build` 并重建容器（约 20 秒），地址 `http://120.26.36.114:8082`；同机 MySQL 8.0 容器 `cc-mysql`。已做首份备份（8 张表）。因实例为 trial 按量、且域名未 ICP 备案，暂只能用 IP + 端口访问，未加 HTTPS/登录鉴权（已知风险，见 §11）。仓库清理：`chicang-cloudrun.zip` 移出版本库、`deploy/cloudrun/` 标停用、README/AGENTS/DESIGN 口径全部改写 |
| 2026-11-27 · M16 行业情绪度 + 拥挤度 | §6.19：申万一级 31 行业各加两个维度——**情绪度**（45% 涨跌停净家数 + 35% 强势弱势差 + 20% 均值−中位龙头带动，五档 亢奋≥70…冰冷<30）与**拥挤度**（行业成交额占全市场比重，相对自身近 N 日 z 分位，每 σ 15 分；历史不足 8 天或占比无离散度时退回 31 行业横向分位并在 `crowding_basis` 标明，绝不混用两种口径）。`run_state` 快照多存 `shr`（各行业占比），`historyKeep` 12 → 30；缓存 key 不变、旧快照无 `shr` 也不崩。前端：汇总行全市场情绪 chip、行内情绪/拥挤/占比、新增「宽度/情绪/拥挤」排序、板块卡片挂情绪度、口径脚注与底部说明、窄屏分段 Tab 不折行。`frontend/scripts/m16-temp-e2e.mjs` 71 条，全套 637 条；顺带修 m6/m13 两条数据依赖型脆弱断言。无 DDL |
| 2026-11-27 · M15++ 图上标注 + 基金净值线 + 刷新节奏 | §6.18-7：① K 线图叠三类标注——T 点粗虚线（右列价签）、我的买卖点（买 ▲ 绿 / 卖 ▼ 红，来自 `trades` 的新字段 `position_code`，按 `trade_date` 落到对应 K 线）、买入均价灰色虚线；T 点/成本线/买卖点只按 ±8% 兜底过滤，避免 1 分钟图上偏一点就消失，和 T 点同价的支撑压力不再重复标字。② 场外基金 `f######` 进看盘：`kind="fund"` 折线模式（不画蜡烛/成交量），`tpoints.ok=false` 明说份额 T+1 确认做不了日内 T，分钟评分整块隐藏；基金净值 10 分钟缓存。③ 刷新节奏：盘中 15 秒、收盘/休市 3 分钟静默校对（开盘自动切回 15 秒）、页面后台不拉，状态胶囊收盘时显示「已收盘 · 不自动刷新 15s」。`m15-watch-e2e.mjs` 132 → 149 条，全套 558 条；无 DDL |
| 2026-11-27 · M15+ 日内 T 点 | §6.18-6：看盘的支撑压力 + 5 分钟 ATR 换算成「低吸 / 高抛」两个可执行价位（各自带可挂单区间、距现价、触及次数、方向化标签依据）。过滤：离现价至少 `max(0.15%, 0.35×ATR)`、不超过 ±3%，附近没有合格档位用 0.8×ATR 兜底；`spreadPct` 对比双边成本粗估（指数 0.02% / ETF 0.06% / 股票 0.16% / 场外 1%）判「值得做 / 勉强 / 太窄」；`touched` 用**今日最高最低**判断（T 点由现价推出，不可能被现价自己穿过），四种组合四套措辞；指数 `tradeable=false` 并提示用 ETF / 成分股。`watch` 响应新增 `tpoints`，`frontend/scripts/m15-watch-e2e.mjs` 由 87 条加到 132 条；无 DDL、不新增外部请求 |
| 2026-11-26 · M15 实时看盘 | §6.18：新增 Tab「看盘」与 `GET action=watch`（分钟 K 线 + 1/5/10 分钟三档方向评分 + 支撑压力 + 指标快照）、`GET action=watchsearch`（中文搜板块/指数/个股/ETF）；分钟线走新浪 `scale=1/5/15/30/60/240`、腾讯 mkline 只做备源；8 维加权评分（权重合计 1.0）+ `|score|≥18` 才给方向 + 概率为信心刻度而非胜率；支撑压力=分钟分形/布林/日内均价/前高前低按 0.35% 合并后各取 3 档；进程内缓存盘中 15 秒、收盘 5 分钟；`lookupSymbol` 行为未改动（另开 `searchSymbols` 保留指数与中文）；前端新增手绘 SVG 蜡烛图组件与「看盘」页，手机端 Tab 条改为横向滚动；无 DDL |
| 2026-11-25 · M14 行业宽度 | §6.17：`action=market` 增 `breadth`（申万一级 31 行业 × 全部成分股的当日涨跌结构：上涨家数占比 / 中位涨幅 / 强弱占比 / 涨跌停 / 成交额，宽度分 60/25/15 加权 + 五档 + 12 日历史），18 个 ETF 板块挂 `bw` 行业宽度小标（三个无口径板块为 null）；趋势市评分与建议闸门**未改动**；前端市场页新增行业宽度卡片；`frontend/scripts/m14-breadth-e2e.mjs` 71 条 + 纯函数冒烟 `.diag/smoke-breadth.mjs` 124 条；口径收紧：北交所代码判定 `^(4|8|92)`、`chg:null` 不得因 `Number(null)===0` 混入分母、`scoreOf` 主指标缺失返回 null；无 DDL |
| 2026-11-26 · Tab 位置进 URL + 构建标识 | ① Tab 状态改以 **URL hash** 为准（`#/dash`、`#/market`、`#/market/breadth`）：刷新时浏览器原样带回地址，不依赖 localStorage / webview 存储策略；localStorage 退化为「URL 没带 tab 时」的兜底，`hashchange` 监听让手改 URL 与前进后退也同步。② 页脚新增 `构建 <YYYY-MM-DD HH:mm>`（vite `define` 注入 `__BUILD_ID__`，构建时取当时刻；不印 sha——先构建后提交，印出来会落后一次）：线上是否为最新包的判断从「猜」变成「看一眼」。纯前端，无接口/DDL 变更 |
| 2026-11-26 · 换肤（暖白 / 午夜蓝）+ 动效 | §8.6：默认浅色主题（暖象牙白底 #f7f4ed、白卡、墨字 #16191d、香槟金主色 #8d6428），深色主题（#0d1420 海军蓝 + 金 #d7ab63）改为用户主动切换并存 `localStorage["app:theme"]`；**删掉 `prefers-color-scheme: dark` 覆盖块**——正是它把配色压成纯黑 + 灰字；新增 `warn/info/success/danger` 语义色并替换掉 21 处 `text-*-300/-400`；图表色改走 `var(--up)/var(--down)`；动效：入场上浮、卡片悬停抬升、Tab 过渡与按压、数据条从 0 生长、数字滚动（rAF）、弹层 fade+pop、骨架屏扫光、侧栏金色导轨，全部尊重 `prefers-reduced-motion`。纯前端，无接口 / DDL / 产物结构变更 |
| 2026-11-26 · 大屏适配 | §8.5：手机优先布局不变，`≥1024` 改为**左侧固定导航 + 两列内容**，`≥1536` 三列、内容区 `max-w-7xl`；断点统一抬到 `lg`（768 不切两列，避免设置页字段换行）；跨列块显式 `lg:col-span-2 / 2xl:col-span-3`；市场页趋势市卡片 `lg` 起左右两栏；持仓/信号弹层加宽；主 Tab 按钮抽成 `TabButtons` 顶部与侧栏共用。纯前端，无接口 / DDL / 产物结构变更 |
| 2026-11-25 · 刷新保持位置 | §8.2：主 Tab（`app:tab`）与市场子 Tab（`market:sub`）写入 localStorage，刷新/切回回到原 Tab；每个主 Tab 的滚动位置在**切 Tab 前**与 **pagehide/beforeunload** 各快照一次到 sessionStorage（不在 scroll 事件里连续存——切 Tab 时内容变短会让 browser 把 scrollY 归零，那种收缩归零不是用户位置），恢复时按 rAF 等「内容高度够」再滚（接口未回时页面很短，最长等 8 秒，用户一动滚轮/触摸/按键立即放弃），并置 `history.scrollRestoration = "manual"` 避免和浏览器抢滚动条。纯前端，无接口/DDL 变更 |
| 2026-11-25 · 市场页子 Tab | §8.2：市场页 4 个模块（趋势市 / 板块趋势 / 行业宽度 / 宽基资金流）由纵向堆叠改为**页内子 Tab**，Tab 上带徽标（趋势分 9.5 / 上涨占比 11% / ⚡拐点 11 / 当日净申赎 -47.73 亿）；资金流改为**切到该 Tab 才拉取**（首屏少一次交易所请求），失败仍可单独「重试」；口径脚注常驻页面底部。纯前端，无 DDL、无接口变更 |
| 2026-10-28 · M12 交易系统 | §6.15：新 Tab「信号」+ `action=signals/backtest` + `POST ack_signal`；functions/signals.mjs 三策略买卖点（趋势突破/超跌反弹/量价异动，盘中现价覆盖口径）+ 同条件历史回测（含买入持有基准）；触发按交易日去重落 run_state；设置页自选股；`frontend/scripts/m12-signals-e2e.mjs` 34 条断言 + 引擎冒烟 24 条；无 DDL |
| 2026-10 | 从 shuaishuaiBook 剥离为独立仓库；Supabase → MySQL 存储层 |
