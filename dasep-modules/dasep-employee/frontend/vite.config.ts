/**
 * 数字员工模块 frontend 独立打包配置（library mode）—— 模板与 dasep-automation 同源。
 *
 * 产物：dist/index.js（ESM bundle，自包含页面 + 壳共享 UI 资源）
 * 外部化：react / react-dom / react/jsx-runtime / @dasep-ai/common / @dasep-ai/component
 *         —— 由宿主（dasep-desktop）提供，壳构建期把各模块产物作为输入合并。
 */
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const here = fileURLToPath(new URL(".", import.meta.url));

// 读取本模块的 plugin.manifest.yml（产物名 / 目录 / 技术栈的单一真源，不写死在构建脚本里）。
function readOwnManifest(): { entry: string; css: string } {
  const path = join(here, "..", "plugin.manifest.yml");
  const text = readFileSync(path, "utf8");
  let inFrontend = false;
  const fe = { entry: "index.js", css: "index.css" };
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const indent = line.length - line.trimStart().length;
    const content = line.trim();
    if (indent === 0 && /^frontend\s*:/.test(content)) { inFrontend = true; continue; }
    if (indent === 0 && content && !content.startsWith("#")) { inFrontend = false; continue; }
    if (inFrontend && indent === 2) {
      if (content.startsWith("entry:")) fe.entry = content.slice(6).trim();
      else if (content.startsWith("css:")) fe.css = content.slice(4).trim();
    }
  }
  return fe;
}
const ownManifest = readOwnManifest();

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      // 模块领域层（前后端共享，纯类型/纯函数）：数字员工专属代码 2026-10-29 起不再放
      // @dasep-ai/common —— 那是公共包，可选模块的代码不该进去。前端只取类型与纯函数，
      // 走 alias 避免 ../../../backend/src/domain 这种脆路径。
      '@domain': join(here, '..', 'backend', 'src', 'domain'),
    },
  },
  css: {
    modules: {
      localsConvention: "camelCase",
      generateScopedName: "[name]_[local]_[hash:5]",
    },
  },
  build: {
    cssCodeSplit: false,
    lib: {
      entry: join(here, "index.ts"),
      formats: ["es"],
      fileName: () => ownManifest.entry,
      cssFileName: ownManifest.css.replace(/\.css$/, ""),
    },
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      external: ["react", "react-dom", "react/jsx-runtime", "@dasep-ai/common", "@dasep-ai/component"],
    },
  },
});
