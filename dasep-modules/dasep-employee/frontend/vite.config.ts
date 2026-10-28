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

// 仓库根：从本模块配置位置向上找 pnpm 工作区标记，避免写死层级。
function findRepoRoot(start: string): string {
  let dir = start;
  while (true) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = join(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return join(here, "../../..");
}
const repoRoot = findRepoRoot(here);

// 独立构建时借用壳的 React（pnpm 未提升到根）；产物仍外部化 react，由宿主运行时提供。
const shellReact = join(repoRoot, "dasep-desktop/node_modules/react");
// chat-view（共用 Chat 页下沉 @dasep-ai/component）依赖的浏览器包由壳 node_modules 提供
// （pnpm 未提升到 dasep-component）；与壳 vite alias 语义一致。
const shellNm = join(repoRoot, "dasep-desktop/node_modules");

export default defineConfig({
  plugins: [react()],
  css: {
    modules: {
      localsConvention: "camelCase",
      generateScopedName: "[name]_[local]_[hash:5]",
    },
  },
  resolve: {
    alias: {
      react: shellReact,
      "react/jsx-runtime": join(shellReact, "jsx-runtime.js"),
      katex: join(shellNm, "katex"),
      "@tanstack/react-virtual": join(shellNm, "@tanstack/react-virtual"),
      "@tauri-apps/api/core": join(shellNm, "@tauri-apps/api/core.js"),
      "@mcp-ui/client": join(shellNm, "@mcp-ui/client"),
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
