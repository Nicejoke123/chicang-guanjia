# frontend/ · 持仓管家前端源码

补上 `DESIGN.md` §8.4 标注的「源码缺口」：仓库根 `dist/` 是**部署产物**（云托管镜像 `COPY dist/ ./dist/` 取的就是它），本目录是它的**源码**。两者必须一起提交，否则日后只能逆向 bundle。

## 技术形态

React 19 + Vite（rolldown 打包）+ Tailwind CSS 4 + shadcn 风格组件（`components/ui/`），纯静态 SPA，无服务端渲染、无路由库（Tab 状态切换）。所有数据走同源 `/functions/v1/app?action=…`（`action` 必须在 URL query，不放 body），接口契约见 `DESIGN.md` §5。

目录：`src/`（入口 `main.tsx`、`App.tsx`、`views/` 各页面与抽屉、`api.ts`/`types.ts`/`fees.ts`）· `components/ui/`（shadcn 组件）· `lib/` `hooks/` · `vendor/`（vendored shadcn Tailwind CSS + 许可证，`src/globals.css` 以 `@import "../vendor/…"` 引入）· `scripts/`（`build.mjs`、`check-node.mjs`、`m5-e2e.mjs`、`m6-e2e.mjs`、`m6-trade-e2e.mjs`）· `dev/`（`local-server.mjs`：内存假数据库跑**真后端** `functions/handler.mjs` 的本地 fixture API）。

别名 `@` = 本目录（`vite.config.ts` 与 `tsconfig.json` 的 `paths` 一致），所以 `src/`、`components/` 必须在同一层，勿单独挪动。

## 环境

Node **22.12+ 的 22.x**（`scripts/check-node.mjs` 会在 preinstall/prebuild 直接拦下不合规版本）。若默认 shell 是 node 16：

```sh
NODE22=$(ls -d $HOME/.nvm/versions/node/v22* | tail -1); PATH="$NODE22/bin:$PATH" …
```

## 构建 → 同步部署产物（改前端的标准动作）

```sh
cd frontend
npm ci && npm run build          # tsc --noEmit + vite build，产物 frontend/dist/（已 gitignore）
rsync -a --delete dist/ ../dist/ # 把产物写进仓库根 dist/，与源码一起提交
```

仓库根 `dist/` 才是线上用的那份；只提交 `frontend/` 忘了同步 `dist/`，等于前端没改。

> **pnpm 备选**：仓库同时收录 `pnpm-lock.yaml`（由 `pnpm import` 从 package-lock 生成，版本一致）。
> 若本机 `npm ci` 报 `ECIGLOBAL`（用户级 `~/.npmrc` 误写 `location=global` 所致），改用：
> `pnpm import && pnpm install --ignore-scripts`，然后 `pnpm exec tsc --noEmit && pnpm exec vite build --mode production`。

## 本地联调

```sh
# 终端 1：仓库根起后端（内存库，禁用于生产）
PORT=8000 DB_DEV=memory node server.mjs
# 终端 2：本目录起 vite（dev 代理已把 /functions/v1/app 指向 127.0.0.1:8000）
npm run dev
```

也可以用 `node dev/local-server.mjs`（同一套 handler + 持久化到 `dev/local-store.json` 的假 Supabase，行情打真实上游；该文件已 gitignore）。端到端断言：起一个后端后依次跑 `node scripts/m5-e2e.mjs`、`m6-e2e.mjs`、`m6-trade-e2e.mjs`（均默认打 `127.0.0.1:8011`，故常用 `PORT=8011 DB_DEV=memory node server.mjs`）。`m6-trade-e2e.mjs` 覆盖交易录入三条后端能力线：金额式申购（M6.4）、价格留空自动净值与 `navwait` 待补单（M6.2）、场内佣金（M6.1）；待补路径用「下一个周六」下单，断言与当日净值是否已公布无关。

`package.json` 里的 `dev:function` / `check:function` 是 Qoder Sites（deno + `functions/index.ts`）时代遗留，本仓库无 deno 与该文件，**忽略即可**。

## 一个已知的无害差异

在 `frontend/` 内构建时 Tailwind 只扫描本目录；在别的工作区根构建会把后端文件里的单词（如 `functions/quotes.mjs` 注释里的 "top-10"、`deploy/cloudrun/memory-pool.mjs` 里的 "container"）也当候选类名，多生成 `.top-10`、`.container` 两条从未使用的杂类。JS 产物逐字节一致，CSS 仅差这两条，无 UI 差异。

## 部署侧

生产走 `push main` → GitHub Actions → ECS `docker build`，Dockerfile = 仓库根 `Dockerfile`（构建上下文=仓库根）。根 `.dockerignore` 已排除 `frontend`，源码不会进镜像。
