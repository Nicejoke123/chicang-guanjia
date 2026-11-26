# 给后续 AI 会话的约定（持仓管家）

## 提交信息：一行就够

用户明确要求「不要把提交日志写那么长」。所以：

- **只写一行标题**，≤ 40 字，说清「改了什么」，不要正文、不要 bullet、不要贴验证数字。
- 细节（口径、DDL、测试条数、验收方法）写进 `DESIGN.md` 对应章节和 `README.md`，**不要塞进 commit message**。
- 反例（已被用户批评）：“M15++ …（用户「…」「…」「…」）\n\n- K 线图叠三类标注…\n- 场外基金…”（6 行正文）。
- 正例：`M15++ 图上标 T 点与买卖点 + 场外基金净值线 + 收盘不再 15 秒轮询`

## 其它长期约定

- 部署是手动的：改完要 `bash deploy/cloudrun/pack.sh` 重新打包，然后让用户在云托管控制台重新部署并硬刷新；推送不会自动上线。
- 改前端必须：`cd frontend && pnpm exec tsc --noEmit && pnpm exec vite build --mode production && rm -rf ../dist && cp -r dist ../dist`，并跑 `.diag/run-all.sh`。
- 提交前 `rm -f dist/__shot.html`（截图脚手架不进仓库）。
