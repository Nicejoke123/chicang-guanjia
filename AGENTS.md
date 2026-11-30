# 给后续 AI 会话的约定（持仓管家）

## 提交信息：一行就够

用户明确要求「不要把提交日志写那么长」。所以：

- **只写一行标题**，≤ 40 字，说清「改了什么」，不要正文、不要 bullet、不要贴验证数字。
- 细节（口径、DDL、测试条数、验收方法）写进 `DESIGN.md` 对应章节和 `README.md`，**不要塞进 commit message**。
- 反例（已被用户批评）：“M15++ …（用户「…」「…」「…」）\n\n- K 线图叠三类标注…\n- 场外基金…”（6 行正文）。
- 正例：`M15++ 图上标 T 点与买卖点 + 场外基金净值线 + 收盘不再 15 秒轮询`

## 其它长期约定

- **生产环境 = 阿里云 ECS（`cn-hangzhou`，实例 `i-bp1byvgkkeo9il0w1qma`），地址 `http://120.26.36.114:8082`。**
- **push 到 `main` 就会自动上线**：GitHub Actions（`.github/workflows/auto-deploy.yml`）→ SSH → 服务器 `/root/auto-deploy.sh chicang-guanjia` → `docker build` + 重建容器（约 20 秒，期间短暂中断）。**不需要再手动打包或点控制台。**
- 服务器上的 `/root/chicang` 每次部署都会 `git reset --hard`，**不要在那里手改代码**；改动一律走仓库 + push。
- **微信云托管已于 2026-11-30 到期停用**：`chicang-cloudrun.zip`、`deploy/cloudrun/pack.sh`、README 里「上传 zip→控制台重新部署」那套流程**全部作废**，不要再按它指引用户。
- 上线后让用户强刷（Ctrl+Shift+R）；页面页脚「构建 YYYY-MM-DD HH:mm」= **镜像构建时间**，来自 `GET /version`（免口令）。核对线上版本直接 `curl http://120.26.36.114:8082/version`，不要再用「前端打包常量」那一套去判断。
- 数据库在同机 MySQL 容器 `cc-mysql`（库 `chicang`），**改动表结构前先备份**：`docker exec cc-mysql mysqldump -uroot -p<pwd> --single-transaction chicang | gzip > /root/backups/chicang-$(date +%Y%m%d-%H%M%S).sql.gz`。
- 改前端必须：`cd frontend && pnpm exec tsc --noEmit && pnpm exec vite build --mode production && rm -rf ../dist && cp -r dist ../dist`，并跑 `.diag/run-all.sh`。
- 提交前 `rm -f dist/__shot.html`（截图脚手架不进仓库）。
