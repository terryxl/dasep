/**
 * 模块 frontend 独立打包配置（library mode）。
 *
 * 产物：dist/index.js（ESM bundle，自包含页面 + 壳共享 UI 资源）
 * 外部化：react / react-dom / react/jsx-runtime / dasep-common —— 由宿主（dasep-desktop）提供，
 *         壳构建期把各模块产物作为输入合并，避免每模块自带一份 React / 装配核心。
 * 说明：模块页面暂复用壳的共享 UI 资源（icons/ConfirmDialog/Overlay/useWorkspace/log/
 *       useAnchoredPopup），打包时内联进产物；待平台共享 UI 上移 dasep-common 后再外部化。
 */
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const here = fileURLToPath(new URL(".", import.meta.url));

// 读取本模块的 plugin.manifest.yml（产物名 / 目录 / 技术栈的单一真源，不写死在构建脚本里）。
// 壳与 build 脚本也读同一份，模块改产物名只需改自己的 manifest。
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

// 仓库根：从本模块配置位置向上找 pnpm 工作区标记，避免写死 "../../../" 的层级
//（模块一旦移动目录就断）。兜底仍按「模块位于 <repo>/dasep-modules/<id>/frontend」回退。
function findRepoRoot(start: string): string {
  let dir = start;
  while (true) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = join(dir, "..");
    if (parent === dir) break; // 已到盘符根仍未找到
    dir = parent;
  }
  return join(here, "../../..");
}
const repoRoot = findRepoRoot(here);

// 独立构建时借用壳的 React（pnpm 未提升到根）；产物仍外部化 react，由宿主运行时提供。
const shellReact = join(repoRoot, "dasep-desktop/node_modules/react");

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
    },
  },
  build: {
    cssCodeSplit: false,
    lib: {
      entry: join(here, "index.ts"),
      formats: ["es"],
      // 文件名取自本模块 manifest 的 frontend.entry（保留 .js 扩展；Vite 对 lib 入口不自动补扩展名，
      // 而 cssFileName 会补 .css）。与壳清单插件、build 脚本读同一份 manifest，模块改产物名只需改自己的 manifest。
      fileName: () => ownManifest.entry,
      // CSS 独立产物（cssFileName 不带扩展名，Vite 自动补 .css），供宿主（module-loader）统一注入页面。
      cssFileName: ownManifest.css.replace(/\.css$/, ""),
    },
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      // 外部化必须以**正式包名**（@dasep-ai/...）为键：模块源码与 dasep-component 内部
      // 实际 import 的都是 '@dasep-ai/common' / '@dasep-ai/component'。若用裸名
      // 'dasep-common'/'dasep-component' 则匹配不到 → 组件与装配核心被整体内联进产物，
      // 模块实例与壳不同步（工作空间 host 单例拿不到 → 自动化创建弹窗列表为空）。
      // 宿主（dasep-desktop）经壳 vite alias（dev）与 importmap→vendor-shim（生产）把
      // 这两个 @ 包名收敛到壳的同一实例，实现跨壳/模块共享。
      external: ["react", "react-dom", "react/jsx-runtime", "@dasep-ai/common", "@dasep-ai/component"],
    },
  },
});
