import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

/**
 * 独立预览构建 —— 只打渲染层 + fixture，和主应用打包互不影响
 * （自己的 root / outDir / base，不碰 vite.config.ts 的 dist 与代理逻辑）。
 *
 *   node node_modules/vite/bin/vite.js build --config vite.preview.config.ts
 *
 * `base: './'` 让产物用相对路径引用资源，便于就地打开或二次内联。
 */
export default defineConfig({
  base: "./",
  root: here("./preview"),
  plugins: [react()],
  css: { modules: { localsConvention: "camelCaseOnly" } },
  build: {
    outDir: here("./preview-dist"),
    emptyOutDir: true,
    target: "es2021",
    // 单入口，避免 code-splitting 生成多份 chunk（内联时更省事）
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
