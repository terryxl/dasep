// 批量构建 dasep-modules 下各模块的前端产物，并校验产物名与各自 plugin.manifest.yml 一致。
// 壳（dasep-desktop）通过 module-loader 加载这些产物；故每次模块前端代码变更后、
// 构建壳之前，先运行本脚本刷新产物。仅处理带 package.json 的 frontend 子包。
//
// 产物名 / 目录 / 技术栈的约定全部声明在各模块的 plugin.manifest.yml（frontend 块），
// 本脚本只读取、不写死 —— 某模块改用其他技术栈或产物不叫 index.js，只需改自己的 manifest。
import { readdirSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const repoRoot = resolve(import.meta.dirname, "..");
const modulesDir = resolve(repoRoot, "dasep-modules");

// 读取某模块 plugin.manifest.yml 的 frontend 块（产物名 / 目录的单一真源）。
function readPluginManifest(ymlPath) {
  if (!existsSync(ymlPath)) return null;
  const text = readFileSync(ymlPath, "utf8");
  let inFrontend = false;
  const fe = { dist: "frontend/dist", entry: "index.js", css: "index.css" };
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "");
    const indent = line.length - line.trimStart().length;
    const content = line.trim();
    if (indent === 0 && /^frontend\s*:/.test(content)) { inFrontend = true; continue; }
    if (indent === 0 && content && !content.startsWith("#")) { inFrontend = false; continue; }
    if (inFrontend && indent === 2) {
      if (content.startsWith("dist:")) fe.dist = content.slice(5).trim();
      else if (content.startsWith("entry:")) fe.entry = content.slice(6).trim();
      else if (content.startsWith("css:")) fe.css = content.slice(4).trim();
    }
  }
  return fe;
}

let built = 0;
for (const moduleId of readdirSync(modulesDir)) {
  const fe = resolve(modulesDir, moduleId, "frontend");
  if (!existsSync(resolve(fe, "package.json"))) continue;
  const manifest = readPluginManifest(resolve(modulesDir, moduleId, "plugin.manifest.yml"));
  if (!manifest) {
    console.error(`[build-module-frontends] ${moduleId} 缺少 plugin.manifest.yml，跳过`);
    continue;
  }
  console.log(`[build-module-frontends] 构建 ${moduleId}/frontend …`);
  const r = spawnSync("pnpm", ["exec", "vite", "build"], {
    cwd: fe,
    shell: process.platform === "win32",
    stdio: "inherit",
  });
  if (r.status !== 0) {
    console.error(`[build-module-frontends] ${moduleId}/frontend 构建失败（exit ${r.status}）`);
    process.exit(r.status ?? 1);
  }
  // 校验产物名符合该模块 manifest 声明：模块若改了 build.lib 的 fileName / cssFileName，
  // 但没同步改 manifest，壳会静默 404。这里在构建后立刻暴露，避免推到运行时。
  const distDir = resolve(modulesDir, moduleId, manifest.dist);
  const entryPath = resolve(distDir, manifest.entry);
  const cssPath = resolve(distDir, manifest.css);
  if (!existsSync(entryPath)) {
    console.error(
      `[build-module-frontends] ${moduleId}/frontend 产物缺失 ${manifest.entry}（请确认 build.lib.fileName 与 plugin.manifest.yml 的 frontend.entry 一致）`,
    );
    process.exit(1);
  }
  if (!existsSync(cssPath)) {
    console.error(
      `[build-module-frontends] ${moduleId}/frontend 产物缺失 ${manifest.css}（请确认 build.lib.cssFileName 与 plugin.manifest.yml 的 frontend.css 一致）`,
    );
    process.exit(1);
  }
  built += 1;
}
console.log(`[build-module-frontends] 完成：${built} 个模块前端产物已刷新。`);
