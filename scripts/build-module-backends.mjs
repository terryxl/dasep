// 批量构建 dasep-modules 下各模块的 backend 产物，并校验产物名与各自 plugin.manifest.yml 一致。
// 宿主（dasep-desktop/host/dasep-module-backend.ts）加载的是**编译产物**
// （plugin.manifest.yml 的 backend.dist/entryFile），改 backend 源码后不重新编译，
// 运行时仍加载旧 dist —— 症状是「改了代码、重启 dev:all 行为却没变」。
// dev-all 在启动流程中调用本脚本，保证每次 dev:all 都编译最新后端代码。
//
// 编译命令统一走 `tsc -p tsconfig.json`（与各模块 backend/package.json 的 build 脚本一致）；
// 无 backend 块 / 非 nodejs 运行时 / 无 tsconfig 的模块自动跳过。
import { readdirSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const repoRoot = resolve(import.meta.dirname, "..");
const modulesDir = resolve(repoRoot, "dasep-modules");

// 解析 plugin.manifest.yml 的 backend 块（dist / entryFile / runtime），与装配器
// dasep-module-backend 的 readBackendEntry 同口径：截到下一个「行首无缩进的顶层键」。
function readBackendBlock(ymlPath) {
  if (!existsSync(ymlPath)) return null;
  const text = readFileSync(ymlPath, "utf8");
  const block = /^backend:([\s\S]*?)(?=^[A-Za-z][A-Za-z0-9_-]*:)/m.exec(text)?.[1];
  if (!block) return null;
  const dist = /^\s+dist:\s*(\S+)/m.exec(block)?.[1];
  const entryFile = /^\s+entryFile:\s*(\S+)/m.exec(block)?.[1];
  const runtime = /^\s+runtime:\s*(\S+)/m.exec(block)?.[1] ?? "nodejs";
  return { dist, entryFile, runtime };
}

let built = 0;
let skipped = 0;
for (const moduleId of readdirSync(modulesDir)) {
  const info = readBackendBlock(resolve(modulesDir, moduleId, "plugin.manifest.yml"));
  if (!info || !info.dist || !info.entryFile) {
    skipped += 1;
    continue;
  }
  if (info.runtime !== "nodejs") {
    console.log(`[build-module-backends] ${moduleId} backend runtime=${info.runtime}，跳过（nodejs 以外的运行时由各自装配器处理）`);
    skipped += 1;
    continue;
  }
  const backendDir = resolve(modulesDir, moduleId, "backend");
  if (!existsSync(resolve(backendDir, "tsconfig.json"))) {
    console.log(`[build-module-backends] ${moduleId}/backend 无 tsconfig.json，跳过`);
    skipped += 1;
    continue;
  }
  console.log(`[build-module-backends] 构建 ${moduleId}/backend …`);
  const r = spawnSync("pnpm", ["exec", "tsc", "-p", "tsconfig.json"], {
    cwd: backendDir,
    shell: process.platform === "win32",
    stdio: "inherit",
  });
  if (r.status !== 0) {
    console.error(`[build-module-backends] ${moduleId}/backend 构建失败（exit ${r.status}）`);
    process.exit(r.status ?? 1);
  }
  // 校验产物与 manifest 声明一致，避免「编译成功但入口对不上 → 宿主静默跳过」。
  const entryPath = resolve(modulesDir, moduleId, info.dist, info.entryFile);
  if (!existsSync(entryPath)) {
    console.error(
      `[build-module-backends] ${moduleId}/backend 产物缺失 ${info.dist}/${info.entryFile}（请确认 backend tsconfig outDir 与 plugin.manifest.yml 的 backend.dist/entryFile 一致）`,
    );
    process.exit(1);
  }
  built += 1;
}
console.log(`[build-module-backends] 完成：${built} 个模块后端产物已刷新（跳过 ${skipped}）。`);
