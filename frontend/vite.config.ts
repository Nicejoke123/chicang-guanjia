import { fileURLToPath, URL } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const proxy = { "/functions/v1/app": "http://127.0.0.1:8000" };

// 构建标识：页脚显示，用来一眼确认线上跑的是哪一次构建（排查「改了却没生效」时最省事）
function buildId(): string {
  // 只印构建时刻：sha 在构建时还没生成（先构建后提交），印出来会落后一次，反而误导
  try {
    return new Date()
      .toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })
      .replace(/\//g, "-")
      .slice(0, 16);
  } catch {
    return new Date().toISOString().slice(0, 16).replace("T", " ");
  }
}

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  server: { host: "127.0.0.1", proxy },
  preview: { host: "127.0.0.1", proxy },
  define: { __BUILD_ID__: JSON.stringify(buildId()) },
  build: { outDir: "dist" },
});
