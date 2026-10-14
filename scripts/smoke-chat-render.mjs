/**
 * 聊天过程展示组件渲染冒烟（ToolCard / ExecutionBlock / 过程分组 / 页脚）。
 *
 * 用法：node scripts/smoke-chat-render.mjs
 *
 * 原理：esbuild 把真实组件 bundle 成 ESM（scss module 用 proxy mock，类名=原类名），
 * 再用 react-dom/server renderToStaticMarkup 渲染构造数据，断言关键内容出现在 HTML：
 *  - ToolCard 四状态（running/done/error/interrupted）头行与状态文案
 *  - 人话摘要（字段优先级取 path）
 *  - 结果统计「N 行 / N KB」与 diff 渲染（write/edit）
 *  - 审批按钮（P1-C：允许/拒绝）
 *  - ExecutionBlock 过程分组（组摘要「读取 3 次」）+ 实时标题 + 页脚「耗时 … 输入 … tok」
 *
 * 验证层级说明：本项目无 jsdom/vitest，组件级验证用 SSR 冒烟 + tsc + vite build 兜底；
 * 交互（点击折叠、复制）不在本脚本覆盖范围，需真机走查。
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, readdirSync, existsSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const desktop = path.join(root, "dasep-desktop");
const require = createRequire(import.meta.url);

// pnpm 结构下定位 esbuild：优先 desktop/node_modules，其次根 .pnpm/esbuild@*/node_modules/esbuild
function resolveEsbuild() {
  const direct = path.join(desktop, "node_modules", "esbuild");
  if (existsSync(direct)) return direct;
  const pnpmDir = path.join(root, "node_modules", ".pnpm");
  if (existsSync(pnpmDir)) {
    const hit = readdirSync(pnpmDir)
      .filter((n) => n.startsWith("esbuild@"))
      .map((n) => path.join(pnpmDir, n, "node_modules", "esbuild"))
      .find((p) => existsSync(p));
    if (hit) return hit;
  }
  throw new Error("esbuild 未找到（预期在 dasep-desktop/node_modules 或 node_modules/.pnpm）");
}
const esbuild = require(resolveEsbuild());

/** scss module → Proxy：任意类名访问返回类名本身（HTML 可断言 className）。
 *  katex 的 dist css（含 woff/ttf 字体引用）在 node bundle 下无 loader → 置空。 */
const scssMock = {
  name: "scss-mock",
  setup(build) {
    build.onLoad({ filter: /\.module\.scss$/ }, () => ({
      contents: `export default new Proxy({}, { get: (_t, k) => String(k) });`,
      loader: "js",
    }));
    build.onLoad({ filter: /katex[\\/]dist[\\/].*\.css$/ }, () => ({
      contents: "",
      loader: "css",
    }));
  },
};

const ENTRY = String.raw`
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ToolCard from "./src/components/chat/turn/ToolCard";
import ExecutionBlock, { ToolGroup } from "./src/components/chat/turn/ExecutionBlock";
import { groupTurn } from "./src/components/chat/projection/processGroups";

const tool = (name, argsRaw, phase, over = {}) => ({
  kind: "tool-call",
  key: "tc:" + name + ":" + phase,
  seq: 1,
  at: 1000,
  turn: 1,
  step: 1,
  callId: "c-" + name + "-" + phase,
  name,
  argsRaw,
  phase,
  resultText: "",
  resultAt: null,
  resultIsError: false,
  resultCode: null,
  resultReason: null,
  ...over,
});

const out = [];

// 1) ToolCard 四状态头行（standard：默认折叠，只验证头行 = 工具名 + 摘要 + 状态文案）
const states = [
  ["running", tool("read", JSON.stringify({ path: "src/foo.ts" }), "running", { resultText: "" })],
  ["done", tool("read", JSON.stringify({ path: "src/foo.ts" }), "done", { resultText: "line1\nline2\nline3", resultAt: 2000 })],
  ["error", tool("exec_command", JSON.stringify({ command: "npm test" }), "error", { resultText: "boom failed", resultIsError: true, resultCode: "E_TEST", resultReason: "exit 1", resultAt: 2000 })],
  ["interrupted", tool("edit", JSON.stringify({ file_path: "a.ts", content: "x" }), "interrupted", { resultText: "partial diff", resultAt: 1500 })],
];
for (const [k, t] of states) {
  out.push([k, renderToStaticMarkup(React.createElement(ToolCard, { tool: t, mode: "standard" }))]);
}

// 1b) 结果区 / 参数 / 复制 / 错误码 / diff / 审批：detailed 模式（初始展开，SSR 可见）
out.push([
  "done-open",
  renderToStaticMarkup(
    React.createElement(ToolCard, {
      tool: tool("read", JSON.stringify({ path: "src/foo.ts" }), "done", { resultText: "line1\nline2\nline3", resultAt: 2000 }),
      mode: "detailed",
    }),
  ),
]);
out.push([
  "error-open",
  renderToStaticMarkup(
    React.createElement(ToolCard, {
      tool: tool("exec_command", JSON.stringify({ command: "npm test" }), "error", { resultText: "boom failed", resultIsError: true, resultCode: "E_TEST", resultReason: "exit 1", resultAt: 2000 }),
      mode: "detailed",
    }),
  ),
]);

// 2) diff 渲染（edit 工具 + diff 结果，detailed 展开）
out.push([
  "diff",
  renderToStaticMarkup(
    React.createElement(ToolCard, {
      tool: tool("edit", JSON.stringify({ file_path: "a.ts" }), "done", {
        resultText: "--- a/ts\n+++ b/ts\n@@ -1 +1 @@\n-old\n+new",
        resultAt: 2000,
      }),
      mode: "detailed",
    }),
  ),
]);

// 3) 审批按钮（P1-C，detailed 展开）
out.push([
  "approval",
  renderToStaticMarkup(
    React.createElement(ToolCard, {
      tool: tool("read", JSON.stringify({ path: "secret.txt" }), "running", { resultText: "" }),
      mode: "detailed",
      ask: { id: "ask1", sessionId: "s1", toolName: "read", reason: "读文件", displayReason: { zh: "允许读取 secret.txt？" }, askedAt: 1000, scope: "step" as const, grantKey: "k" },
      onRespond: () => {},
    }),
  ),
]);

// 4) ExecutionBlock：过程分组（read→grep→read 同组）+ 实时标题 + 页脚（detailed：组初始展开）
const projNodes = [
  tool("read", JSON.stringify({ path: "a.ts" }), "running", { resultText: "" }),
  tool("grep", JSON.stringify({ pattern: "export" }), "running", { resultText: "" }),
  tool("read", JSON.stringify({ path: "b.ts" }), "running", { resultText: "" }),
];
const proj = {
  turn: 1,
  key: "t:1",
  status: "running",
  startSeq: 1,
  endSeq: null,
  startAt: 1000,
  endAt: null,
  endMessage: null,
  nodes: projNodes,
  toolCount: 3,
  signature: "x",
};
const groups = groupTurn(proj);
out.push([
  "execblock",
  renderToStaticMarkup(
    React.createElement(ExecutionBlock, {
      groups,
      finalAnswer: false,
      active: true,
      mode: "detailed",
      usage: { inputTokens: 123, outputTokens: 45 },
    }),
  ),
]);

// 4b) 已完成轮（active=false）：组收起为摘要行（standard 组默认折叠）→ 静态摘要可见
const doneProjNodes = [
  tool("read", JSON.stringify({ path: "a.ts" }), "done", { resultText: "x", resultAt: 2000 }),
  tool("grep", JSON.stringify({ pattern: "export" }), "done", { resultText: "y", resultAt: 2500 }),
  tool("read", JSON.stringify({ path: "b.ts" }), "done", { resultText: "z", resultAt: 3000 }),
];
const doneGroups = groupTurn({
  turn: 1,
  key: "t:2",
  status: "completed",
  startSeq: 1,
  endSeq: 6,
  startAt: 1000,
  endAt: 3000,
  endMessage: null,
  nodes: doneProjNodes,
  toolCount: 3,
  signature: "x",
});
out.push([
  "execblock-completed",
  renderToStaticMarkup(
    React.createElement(ExecutionBlock, {
      groups: doneGroups,
      finalAnswer: true,
      active: false,
      mode: "standard",
      usage: null,
    }),
  ),
]);

// 4c) ToolGroup 单独渲染：组摘要（完成组，standard 收起 → 头行摘要可见，无组体）
out.push([
  "toolgroup-collapsed",
  renderToStaticMarkup(
    React.createElement(ToolGroup, { group: doneGroups[0], mode: "standard", lastMemberActive: false }),
  ),
]);
out.push([
  "toolgroup-open",
  renderToStaticMarkup(
    React.createElement(ToolGroup, { group: doneGroups[0], mode: "detailed", lastMemberActive: false }),
  ),
]);

// 5) compact：过程不渲染（groups 空 + 非活跃 → null）
out.push([
  "compact-empty",
  renderToStaticMarkup(
    React.createElement(ExecutionBlock, { groups: [], finalAnswer: false, active: false, mode: "compact" }),
  ),
]);

module.exports = out;
`;

const OUT = path.join(desktop, "node_modules", ".smoke-chat-render.cjs");
const REPORT = path.join(root, "smoke-chat-render.report.txt");

async function main() {
  mkdirSync(path.dirname(OUT), { recursive: true });
  await esbuild.build({
    stdin: { contents: ENTRY, resolveDir: desktop, loader: "tsx", sourcefile: "smoke-entry.tsx" },
    bundle: true,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    outfile: OUT,
    plugins: [scssMock],
    logLevel: "silent",
    // 浏览器 API 兜底：markdown 内部组件在模块顶层引用 dsh/client（读 location.origin）。
    banner: { js: `globalThis.location ??= { origin: "http://localhost" };` },
    define: { "process.env.NODE_ENV": '"test"' },
  });

  // CJS 输出：require 加载（重复运行需清 require 缓存）
  const req = createRequire(import.meta.url);
  delete req.cache[req.resolve(OUT)];
  const results = req(OUT);

  mkdirSync(path.dirname(REPORT), { recursive: true });
  // 断言区用 try/catch：失败信息写入 report（Windows PowerShell 对 node stderr 有包装问题）
  try {
    const byName = new Map(results);
  const get = (name) => byName.get(name) ?? "";

  // ── 断言 ──
  // 1) 四状态头行（standard 默认折叠）：工具名 + 人话摘要 + 状态文案
  for (const [state, label] of [
    ["running", "运行中"],
    ["done", "已完成"],
    ["error", "失败"],
    ["interrupted", "已中断"],
  ]) {
    const html = get(state);
    assert.ok(html.includes("read") || html.includes("exec_command") || html.includes("edit"), `${state}: 工具名`);
    assert.ok(html.includes("src/foo.ts") || html.includes("npm test") || html.includes("a.ts"), `${state}: 人话摘要`);
    assert.ok(html.includes(label), `${state}: 状态文案「${label}」`);
  }
  // 1b) 展开态（detailed）：结果统计 + 复制 + 错误码 + 参数
  assert.ok(get("done-open").includes("结果 · 3 行 / 1 KB"), "done-open: 结果行数/KB");
  assert.ok(get("done-open").includes("复制"), "done-open: 复制按钮");
  assert.ok(get("done-open").includes("参数"), "done-open: 参数区");
  assert.ok(get("error-open").includes("E_TEST"), "error-open: 错误码");
  assert.ok(get("error-open").includes("exit 1"), "error-open: 错误原因");

  // 2) diff 渲染（edit + diff 结果）
  assert.ok(get("diff").includes("edit"), "diff: 工具名");
  assert.ok(get("diff").includes("-old"), "diff: diff 内容");
  assert.ok(get("diff").includes("+new"), "diff: diff 内容");

  // 3) 审批按钮（P1-C）
  const approval = get("approval");
  assert.ok(approval.includes("允许"), "approval: 允许按钮");
  assert.ok(approval.includes("拒绝"), "approval: 拒绝按钮");
  assert.ok(approval.includes("secret.txt"), "approval: 审批理由");

  // 4) 分组 + 实时标题 + 页脚
  const exec = get("execblock");
  assert.ok(exec.includes("正在读取 b.ts"), "execblock: 实时标题（最后 running 工具）");
  assert.ok(exec.includes("toolGroupCount"), "execblock: 工具数徽标");
  assert.ok(exec.includes("思考执行 · 共用时"), "execblock: 一级头行");
  assert.ok(exec.includes("输入 123 tok"), "execblock: 页脚输入");
  assert.ok(exec.includes("输出 45 tok"), "execblock: 页脚输出");

  // 4b) 已完成轮：一级默认收起（只留头行）→ 无组体、无页脚
  const doneHtml = get("execblock-completed");
  assert.ok(doneHtml.includes("execHead"), "execblock-completed: 一级头行");
  assert.ok(!doneHtml.includes("execHeadOpen"), "execblock-completed: 一级收起");
  assert.ok(!doneHtml.includes("toolGroup"), "execblock-completed: 组区收起");
  assert.ok(!doneHtml.includes("turnFooter"), "execblock-completed: 无 usage 时页脚不渲染");

  // 4c) ToolGroup 单独渲染：组摘要 + 收起/展开
  assert.ok(get("toolgroup-collapsed").includes("读取 3 次"), "toolgroup: 组摘要（类别变化不拆组）");
  assert.ok(!get("toolgroup-collapsed").includes("toolGroupBody"), "toolgroup: standard 收起无组体");
  assert.ok(get("toolgroup-open").includes("toolGroupBody"), "toolgroup: detailed 组展开");
  assert.ok(get("toolgroup-open").includes("read"), "toolgroup: 组内工具卡片渲染");

  // 5) compact：空渲染
  assert.ok(get("compact-empty").trim() === "", "compact: 过程区不渲染");

    writeFileSync(REPORT, `✅ smoke-chat-render 全部通过（${results.length} 个渲染场景：4 状态头行 + 展开态结果/参数/错误码 + diff + 审批 + 分组/实时标题/页脚 + compact）`);
  } catch (err) {
    writeFileSync(REPORT, `❌ smoke-chat-render 失败：${err?.message ?? String(err)}`);
    throw err;
  }
}

main()
  .then(() => {
    process.exitCode = 0;
  })
  .catch((err) => {
    // Windows PowerShell 会包装 node 的 stderr：失败原因落到 report 文件，便于读取。
    try {
      mkdirSync(path.dirname(REPORT), { recursive: true });
      writeFileSync(REPORT, `❌ smoke-chat-render 异常：${err?.message ?? String(err)}`);
    } catch {
      /* 报告写盘失败不掩盖原错误 */
    }
    process.exitCode = 1;
  });
