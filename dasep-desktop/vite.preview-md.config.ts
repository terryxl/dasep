// 临时预览构建配置：只为渲染 MarkdownText 样式效果，不影响主构建。
import { defineConfig } from "vite";

export default defineConfig({
  root: ".workbuddy/scratch/md-preview",
  base: "./",
  build: {
    outDir: "out",
    emptyOutDir: true,
    assetsInlineLimit: 100_000_000,
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
