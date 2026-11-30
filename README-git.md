# 持仓管家 · 部署说明

本仓库是独立仓库（2026-10 从 shuaishuaiBook 剥离）：基金/黄金/股票持仓建议工具，自带前端（dist/）、后端（server.mjs + functions/）和建表脚本（schema.sql），数据库使用 MySQL。

## 生产环境（2026-11-30 起）

| 项 | 值 |
| --- | --- |
| 服务器 | 阿里云 ECS `cn-hangzhou`，实例 `i-bp1byvgkkeo9il0w1qma`（2C/2G，Ubuntu 22.04） |
| 访问地址 | `http://120.26.36.114:8082`（容器内 80 → 宿主 8082；宿主 80 被 libretv 占用；未 ICP 备案，暂不能用域名） |
| 代码目录 | `/root/chicang`（部署脚本每次 `git reset --hard`，勿手改） |
| 数据库 | 同机 MySQL 8.0 容器 `cc-mysql`，库 `chicang`，容器网络 `cc-net` |
| 发布 | **push 到 `main`** → GitHub Actions（`.github/workflows/auto-deploy.yml`）→ SSH → `bash /root/auto-deploy.sh chicang-guanjia` |
| 备份 | `/root/backups/chicang-*.sql.gz` |

## 部署脚本做什么

`/root/auto-deploy.sh <项目名>` 对 `chicang-guanjia` 的处理：

```bash
cd /root/chicang
git fetch git@github-chicang:Nicejoke123/chicang-guanjia.git main
git reset --hard FETCH_HEAD          # 丢弃服务器本地改动
docker build -t chicang:local .
docker rm -f chicang || true
docker run -d --name chicang --restart unless-stopped --network cc-net -p 8082:80   -e TZ=Asia/Shanghai -e DB_HOST=cc-mysql -e DB_PORT=3306 -e DB_USER=root   -e DB_PASSWORD=*** -e DB_NAME=chicang -e NODE_ENV=production chicang:local
```

同一脚本还管 `libretv`（宿主 80）与 `shuaishuaiBook`（宿主 8081），互不影响。

## 回滚

```bash
cd /root/chicang && git reset --hard <上一个好用的 sha>
bash /root/auto-deploy.sh chicang-guanjia
```

## 数据库

先在 MySQL 里建库（`CREATE DATABASE chicang DEFAULT CHARSET utf8mb4;`）并执行 `schema.sql`（8 张表）；环境变量 `DB_HOST / DB_USER / DB_PASSWORD / DB_NAME` 由部署脚本注入。**数据库密码只放在服务器脚本/环境里，不要写进代码或聊天记录。**

## 历史

微信云托管（CloudRun）已于 2026-11-30 到期停用；`chicang-cloudrun.zip`、`deploy/cloudrun/pack.sh` 与 `WX_MYSQL_*` 自动注入逻辑均为历史遗留，不再使用。
