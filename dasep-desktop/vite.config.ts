import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Tauri 开发环境下由宿主提供的 host（如局域网真机调试）
const host = process.env.TAURI_DEV_HOST;

// https://vitejs.dev/config/
export default defineConfig({
  // UI 源码目录（index.html 位于 src/ 下）
  root: "src",
  plugins: [react()],

  // 防止 Vite 清屏，保留 Tauri 编译日志
  clearScreen: false,
  server: {
    // 与 tauri.conf.json 中 devUrl 保持一致
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 避免监听 Rust 目录触发无谓重载
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    // 输出到项目根 dist/（tauri.conf.json 的 frontendDist 指向 ../dist）
    outDir: "../dist",
    emptyOutDir: true,
  },
});
