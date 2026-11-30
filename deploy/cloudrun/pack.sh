#!/bin/bash
# ⚠️ 已停用（2026-11-30）：微信云托管到期，生产已迁到阿里云 ECS，push main 即自动部署。
#    本脚本仅为历史保留，不要再用它生成代码包去云托管控制台上传。
# 历史用法：bash deploy/cloudrun/pack.sh → 生成仓库根 chicang-cloudrun.zip（文件平铺，含 Dockerfile）
set -euo pipefail
cd "$(dirname "$0")/../.." || exit 1

OUT="chicang-cloudrun.zip"
rm -f "$OUT"

python3 - "$OUT" <<'PY'
import os, sys, zipfile

out = sys.argv[1]
# 平铺打包：云托管的构建上下文 = 压缩包根目录
FILES = [
    "server.mjs", "mysql-supabase.mjs", "memory-pool.mjs", "package.json",
    "schema.sql", "migrate-m4.sql", "migrate-m5.sql", "Dockerfile", ".dockerignore",
]
TREES = ["functions", "dist"]

def add(zf, path):
    for root, dirs, files in os.walk(path):
        dirs.sort()
        for f in sorted(files):
            full = os.path.join(root, f)
            arc = os.path.relpath(full, ".").replace(os.sep, "/")
            zf.write(full, arc)

with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for f in FILES:
        if os.path.isfile(f):
            zf.write(f, f)
    for t in TREES:
        if os.path.isdir(t):
            add(zf, t)

# 自检：dist 必须是最新构建产物，业务模块必须齐
names = zipfile.ZipFile(out).namelist()
assert "dist/index.html" in names, "dist/index.html 缺失（先构建前端）"
for need in ("functions/handler.mjs", "functions/signals.mjs", "functions/regime.mjs", "functions/breadth.mjs", "server.mjs"):
    assert need in names, f"{need} 缺失"
size = os.path.getsize(out)
print(f"打包完成：{out}（{len(names)} 个文件，{size/1024:.0f} KB）")
print("含 assets：" + ", ".join(n for n in names if n.startswith("dist/assets/") and not n.endswith("/")))
PY
