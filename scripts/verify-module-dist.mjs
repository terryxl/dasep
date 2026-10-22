// 验证「模块 frontend 独立打包产物」可被消费方加载。
// dist/index.js 是 ESM 库包：external 了 react/react-dom/dasep-common，
// 由消费方（壳 dasep-desktop）提供运行时。本脚本仅验证产物的导出结构，
// 不触发 activate（无需 react 渲染）。
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

// 仓库根 = 本脚本所在目录（scripts/）的上一级；不写死盘符/绝对路径。
const repoRoot = resolve(import.meta.dirname, "..");
const distEntry = resolve(repoRoot, "dasep-modules/dasep-automation/frontend/dist/index.js");
if (!exists(distEntry)) {
  console.error("dist 不存在，请先运行模块独立打包：pnpm exec vite build");
  process.exit(1);
}

// 动态 import 产物（ESM）。react/react-dom/dasep-common 由模块 frontend 的
// node_modules 与根 workspace 解析到（已验证存在），此处只关心导出结构。
// Windows 上 node ESM 需 file:// URL。
const mod = await import(pathToFileURL(distEntry));
const bundle = mod.default;

const checks = [
  ["存在 default 导出 bundle", !!bundle],
  ["bundle.id === 'dasep.automation'", bundle?.id === "dasep.automation"],
  ["bundle.version 为字符串", typeof bundle?.version === "string"],
  ["bundle.activate 是函数", typeof bundle?.activate === "function"],
];
let ok = true;
for (const [name, pass] of checks) {
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}`);
  if (!pass) ok = false;
}

if (ok) {
  console.log("==> 独立打包产物可被消费方加载 ✅");
} else {
  console.error("==> 产物结构不符预期");
  process.exit(1);
}

function exists(p) {
  try {
    readFileSync(p);
    return true;
  } catch {
    return false;
  }
}
