# 持仓管家 · 运行时镜像（生产：阿里云 ECS，docker run -p 8082:80）
# 构建上下文 = Dockerfile 所在目录（chicang-guanjia/），与本目录文件平铺对应
# 基础镜像钉住 digest（2026-10-12 取自 hub.docker.com node:22-alpine）：
# 该标签 2026-09-23 被官方重推，云托管缓存中的旧层 blob 已被回收（blob unknown to registry），
# 钉 digest 强制按当前内容寻址拉取，不再受浮动标签重推影响。升级 node 版本时需手动更新此行。
FROM node:22-alpine@sha256:0a7108bf6c7bf5de370ffb1a3ed6be93d405b43ff159f681a8d18c0e2bc2e402
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY functions/ ./functions/
COPY dist/ ./dist/
# 构建时间戳（页脚「构建 YYYY-MM-DD HH:mm」= 本镜像构建时刻，+08:00 硬编码因为 alpine 无 tzdata、中国无夏令时）。
# 放在 COPY dist 之后：dist 变了才重新生成；没变就复用缓存层，时间自然也还是那次构建的时间。
RUN node -e "const p=n=>String(n).padStart(2,'0'),d=new Date(Date.now()+288e5);console.log([d.getUTCFullYear(),p(d.getUTCMonth()+1),p(d.getUTCDate())].join('-')+' '+[p(d.getUTCHours()),p(d.getUTCMinutes())].join(':'))" > /app/build-time.txt
COPY server.mjs mysql-supabase.mjs memory-pool.mjs schema.sql ./
ENV PORT=80 STATIC_DIR=/app/dist NODE_ENV=production
EXPOSE 80
CMD ["node", "server.mjs"]
