/**
 * 执行块「折叠行摘要」纯函数 —— 对齐 DSH 最新桌面版的整条摘要链路。
 *
 * DSH 真源（`deepseek-harness-master`）：
 *  - `ui-tool/.../models/tool-call-model.ts#toolRowModel`：
 *    `argumentSummary`（文件类优先 `file_path` 的 cwd 相对路径；其余取 `description`）、
 *    `patchSummary`（apply_patch 的文件头列表，move 用 ` → `，多文件用 `, `）、
 *    `deriveSummary`（按 variant 的 SUMMARY_KEYS 兜底）、
 *    `summary = [generic ? toolName : '', base].join(' · ')`、
 *    `errorSummary = state==='error' ? firstLine(output) : null`。
 *  - `ui-tool/.../components/ToolRow.tsx:225-234`：
 *    `normalSummary = terminal.description ?? (open ? details.expandedSummary : summary)`、
 *    `failureLine = error && !exitLabel ? errorSummary ?? normalSummary : null`、
 *    `settledWithCue = error|stopped` 时隐藏 suffix 与 diff 统计、
 *    `exitLabel` 退出码胶囊（有它时命令失败仍保留命令描述）。
 *  - `ui-tool/.../toolviews/todo-row.tsx#summarize` + `plan-summary.ts`：
 *    计划行摘要 `{done}/{total} 已完成 · 首个 in_progress 内容`，并行任务 `+N`。
 *  - `ui-tool/.../toolviews/ask-question-row.tsx:251-340`：
 *    等待回答 / 已取消 / 已中断 / `{answered}/{total} 已回答` / 已结束。
 *  - `ui-conversation/src/client/locales.ts`：`todo.completed`、`ask.*`、`terminal.exitCode`。
 *
 * 纯函数约束：只依赖同包纯函数 + `import type`，可直接 `node --test`。
 * 与 DSH 的数据差异：dasep 只有 `argsRaw` JSON 字符串 + `resultText` 纯文本，
 * 没有结构化 ToolArgs / cwd / home / transcript，因此路径缩写、补丁头解析、
 * 计划进度、提问状态都在这里做文本反推；解析不出来一律回退，不抛异常。
 */
import type { ToolCallNode } from "../../projection/chatProjection.ts";
import { summarizeToolArgs } from "../../projection/processGroups.ts";
import type { ActivityKind } from "./activity.ts";
import { shortDisplayPath } from "./path.ts";
import { isLikelyPathLine, isSearchStatusLine } from "./search-lines.ts";
import type { ExecBlockModel } from "./blocks/block-model.ts";

/** 与 lib/toolNotFound.ts#NOT_FOUND_SENTINEL 同值（纯函数层不引运行时依赖）。 */
const SENTINEL = "[dasep:tool-not-found]";
/** DSH tool-call-model.ts:149/152。 */
const FILE_TARGET_SEPARATOR = ", ";
const FILE_TARGET_MOVE = " → ";

/**
 * 与 `activity.normalizeDetail` 同样的「一行化 + 160 字素截断」，但**不去 `**`**。
 * normalizeDetail 是给思考文本去 Markdown 粗体用的；工具参数里的 glob 通配串
 * 开头的双星号是真实内容，吃掉会把「查找文件」的命令显示错。
 */
function normalizeSummary(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat === "") return "";
  const chars = Array.from(flat);
  if (chars.length <= 160) return flat;
  return `${chars.slice(0, 159).join("").trimEnd()}…`;
}

function firstLine(text: string): string {
  const newline = text.indexOf("\n");
  return (newline === -1 ? text : text.slice(0, newline)).trim();
}

function stripSentinel(text: string): string {
  const idx = text.indexOf(SENTINEL);
  if (idx === -1) return text;
  return text.slice(idx + SENTINEL.length).replace(/^\s+/, "");
}

function parseArgs(argsRaw: string): Record<string, unknown> | null {
  try {
    const t = argsRaw.trim();
    if (!t.startsWith("{")) return null;
    const value: unknown = JSON.parse(t);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 半截 JSON 的字段前缀（流式期间参数尚未闭合，DSH ToolArgs 天然支持）。 */
function streamingPick(argsRaw: string, keys: readonly string[]): string | null {
  for (const key of keys) {
    const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`, "i").exec(argsRaw);
    if (m === null || m[1] === undefined) continue;
    const raw = m[1].trim();
    if (raw === "") continue;
    try {
      return JSON.parse(`"${m[1]}"`) as string;
    } catch {
      return m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
  return null;
}

/** 按字段优先级取第一个非空字符串的首行（DSH pickString + firstLine）。 */
function pick(
  args: Record<string, unknown> | null,
  argsRaw: string,
  keys: readonly string[],
): string | null {
  if (args !== null) {
    for (const key of keys) {
      const v = args[key];
      if (typeof v === "string" && v.trim() !== "") return firstLine(v);
      if (Array.isArray(v)) {
        const joined = v.filter((x): x is string => typeof x === "string" && x.trim() !== "")
          .map(firstLine).filter((x) => x !== "").join(FILE_TARGET_SEPARATOR);
        if (joined !== "") return joined;
      }
      if (v !== null && typeof v === "object" && !Array.isArray(v)) {
        try {
          const s = JSON.stringify(v);
          if (s !== "{}") return firstLine(s);
        } catch { /* 环形结构不会发生（来自 JSON.parse） */ }
      }
    }
  }
  return streamingPick(argsRaw, keys);
}

/**
 * DSH abbreviateHomePath(relativizeToCwd(path, cwd), home) 的轻量文本版。
 * Windows 盘符绝对路径保留原生反斜杠，层级过深时压中段（避免撑破行宽）。
 */
function displayPath(path: string): string {
  return shortDisplayPath(firstLine(path));
}

/**
 * DSH tool-call-model.ts#patchSummary：从补丁头里读出目标文件列表。
 * 支持 `*** Add/Update/Delete File: X` + `*** Move to: Y`，以及 unified diff 的 `+++ b/X`。
 */
export function patchSummaryOf(argsRaw: string): string | null {
  const args = parseArgs(argsRaw);
  let text = "";
  if (args !== null) {
    for (const key of ["input", "patch", "diff", "changes", "unified_diff"]) {
      const v = args[key];
      if (typeof v === "string" && v.trim() !== "") { text = v; break; }
    }
  }
  if (text === "") text = streamingPick(argsRaw, ["input", "patch"]) ?? "";
  if (text === "" || !/\*\*\*\s*(?:Add|Update|Delete|Move)|^---\s|^diff --git/m.test(text)) return null;

  const targets: string[] = [];
  let moveTo: string | null = null;
  for (const line of text.split("\n")) {
    const op = /^\*\*\*\s*(?:Add|Update|Delete)\s+File:\s*(.+?)\s*$/.exec(line);
    if (op !== null && op[1] !== undefined) {
      const p = op[1];
      if (p !== "" && !targets.includes(p)) targets.push(p);
      continue;
    }
    const move = /^\*\*\*\s*Move to:\s*(.+?)\s*$/.exec(line);
    if (move !== null && move[1] !== undefined) moveTo = move[1];
  }
  if (targets.length === 0) {
    for (const line of text.split("\n")) {
      const plus = /^\+\+\+\s+(?:b\/)?(.+?)\s*$/.exec(line);
      if (plus === null || plus[1] === undefined) continue;
      const p = plus[1];
      if (p !== "/dev/null" && !targets.includes(p)) targets.push(p);
    }
  }
  if (targets.length === 0) return null;
  if (moveTo !== null && targets.length > 0) {
    targets[targets.length - 1] = `${targets[targets.length - 1]}${FILE_TARGET_MOVE}${moveTo}`;
  }
  return targets.map(displayPath).join(FILE_TARGET_SEPARATOR);
}

export interface PlanProgress {
  /** `{done}/{total} 已完成` + 首个进行中任务名。 */
  readonly text: string;
  /** 并行进行中的其余任务数，折叠行尾显示 `+N`。 */
  readonly extra: number;
}

/** DSH plan-summary.ts#planSummary + todo-row.tsx#summarize。 */
export function planProgressOf(argsRaw: string): PlanProgress | null {
  const args = parseArgs(argsRaw);
  if (args === null) return null;
  const raw = args["todos"] ?? args["items"] ?? args["tasks"];
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const done = raw.filter((t) => {
    const s = (t as Record<string, unknown> | null)?.["status"];
    return s === "completed" || s === "done" || s === "complete";
  }).length;
  const active = raw.filter((t) => {
    const s = (t as Record<string, unknown> | null)?.["status"];
    return s === "in_progress" || s === "active" || s === "doing" || s === "running";
  });
  const first = active[0] as Record<string, unknown> | undefined;
  const named = typeof first?.["content"] === "string" && first["content"].trim() !== ""
    ? firstLine(first["content"] as string)
    : null;
  return {
    text: named === null ? `${done}/${raw.length} 已完成` : `${done}/${raw.length} 已完成 · ${named}`,
    extra: named === null ? 0 : Math.max(0, active.length - 1),
  };
}

/** 退出码胶囊：DSH terminalExitLabel 只在失败时给，成功 `[exit code: 0]` 不显示。 */
export function exitBadgeOf(block: ExecBlockModel | undefined): string | null {
  if (block === undefined || block.kind !== "terminal" || block.exit === null) return null;
  const { code, signal, label } = block.exit;
  if (code !== undefined && code === 0 && signal === undefined) return null;
  return label;
}

/** DSH errorSummary：结果首行；dasep 额外兼容 resultCode / resultReason。 */
function errorSummaryOf(tool: ToolCallNode): string | null {
  const line = firstLine(stripSentinel(tool.resultText).trim());
  if (line !== "") return line;
  const code = [tool.resultCode, tool.resultReason]
    .filter((s) => s !== null && s !== "").join(" · ");
  return code === "" ? null : code;
}

function askSummary(
  tool: ToolCallNode,
  args: Record<string, unknown> | null,
  argsRaw: string,
  block: ExecBlockModel | undefined,
): string | null {
  if (block?.kind === "ask") {
    const result = stripSentinel(tool.resultText);
    const answered = block.questions.filter((q) => q.answer !== null && q.answer.trim() !== "").length;
    if (tool.phase === "running") return "等待回答";
    if (/取消|cancel/i.test(result)) return "已取消";
    if (/中断|abort|ASK_ABORTED/i.test(result)) return "已中断";
    if (answered > 0) return `${answered}/${block.questions.length} 已回答`;
    if (tool.phase === "error" || tool.phase === "interrupted") return "已中断";
    return "已结束";
  }
  if (tool.phase === "running") return "等待回答";
  if (tool.phase === "interrupted") return "已中断";
  return pick(args, argsRaw, ["question", "questions", "title", "prompt"]) ?? "等待回答";
}

/** DSH argumentSummary / deriveSummary / SUMMARY_KEYS 的正常态摘要。 */
function baseSummary(
  tool: ToolCallNode,
  kind: ActivityKind,
  args: Record<string, unknown> | null,
  block: ExecBlockModel | undefined,
): string {
  const argsRaw = tool.argsRaw;
  const name = tool.name.trim().toLowerCase();

  // 1. apply_patch / edit 的补丁头：文件列表优先于一切（DSH patchSummary）。
  if (kind === "edit" || kind === "write" || name === "apply_patch" || name.includes("patch")) {
    const patch = patchSummaryOf(argsRaw);
    if (patch !== null && patch !== "") return patch;
  }
  // 2. 提问：状态语义本身就是摘要（ask.*），不参与下方错误首行覆盖。
  if (kind === "questions" || name.includes("ask_user_question") || name.includes("request_user_input")) {
    return askSummary(tool, args, argsRaw, block) ?? "";
  }
  // 3. 计划：{done}/{total} 已完成 · 首个进行中任务（DSH todo-row）。
  if (kind === "plan" || name.includes("todo")) {
    const plan = planProgressOf(argsRaw);
    if (plan !== null) return plan.text;
  }
  // 4. 文件类：DSH FILE_PATH_VARIANTS 明确优先 file_path，不取 description。
  if (kind === "read" || kind === "readImage" || kind === "write" || kind === "edit") {
    const path = pick(args, argsRaw, ["file_path", "filePath", "path", "target_file", "targetFile", "filename", "file"]);
    if (path !== null) return displayPath(path);
  }
  // 5. 命令 / 代码：折叠行要放上**实际执行的命令**。参数里常同时带 description
  //    （「Build standalone ShellExecute probe」这类人话），这里命令原文优先，
  //    description 只在没有命令字段时兜底 —— 与头行「正在运行命令 · <命令>」同口径。
  if (kind === "commands" || kind === "code") {
    const desc = pick(args, argsRaw, [
      "command", "cmd", "script", "input", "code", "shell", "description", "title",
    ]);
    if (desc !== null) return desc;
  }
  // 6. 搜索 / 查找文件：必须把实际执行的命令（pattern / 路径 / 关键词）放上，
  //    不能只剩「查找文件」这个动词。DSH deriveSummary 的 search 分支同理，
  //    这里额外覆盖 dasep 侧常见的参数别名。
  if (kind === "search") {
    const s = pick(args, argsRaw, [
      "queries", "pattern", "query", "glob", "file_pattern", "include", "regex",
      "search", "command", "cmd", "description", "path", "directory", "target", "name",
    ]);
    if (s !== null) return s;
    const flat = normalizeSummary(summarizeToolArgs(argsRaw));
    if (flat !== "") return flat;
  }
  // 7. 网页：fetch 给 URL（DSH 把它做成可点链接），search 给关键词。
  if (kind === "webFetch" || kind === "webSearch") {
    const s = kind === "webFetch"
      ? pick(args, argsRaw, ["url", "uri", "href", "description"])
      : pick(args, argsRaw, ["queries", "query", "q", "description"]);
    if (s !== null) return s;
  }
  // 8. 子任务 / 上下文 / 通用：description → prompt → 其它语义字段。
  if (kind === "subagents" || kind === "context" || kind === "tools") {
    const s = pick(args, argsRaw, ["description", "objective", "task", "task_name", "name", "prompt", "title", "message"]);
    if (s !== null) return kind === "tools" ? `${tool.name.trim()} · ${s}` : s;
  }
  // 9. 兜底：投影层通用摘要（字段优先级 + 200 字截断），再兜底工具名。
  const generic = normalizeSummary(summarizeToolArgs(argsRaw));
  if (generic !== "") {
    return kind === "tools" && !generic.startsWith(`${tool.name.trim()} · `)
      ? `${tool.name.trim()} · ${generic}` : generic;
  }
  return kind === "tools" ? tool.name.trim() : "";
}

function fallbackSummary(tool: ToolCallNode, phase: string): string {
  if (phase === "running") return "等待工具返回…";
  if (phase === "error") return "工具执行失败（未提供错误详情）";
  if (phase === "interrupted") return "本轮中断，未收到工具结果";
  return tool.name.trim() !== "" ? tool.name.trim() : "无参数";
}

/**
 * 工具结果里的状态文本 / 截断说明不是文件，取「第一个文件」与计数时都要跳过。
 * 判据统一来自 `search-lines.ts`（block-model 过滤路径行用的是同一份），
 * 真机样本：`执行成功！` 开头、`Showing N of M paths. Full sorted result
 * stored at ... to search within it` 结尾，中间才是路径。
 */
function firstResultPath(lines: readonly string[]): string | null {
  for (const raw of lines) {
    if (isLikelyPathLine(raw)) return raw.trim();
  }
  return null;
}

/**
 * 搜索结果概览（真机反馈 2026-11-06）：折叠行在 pattern 后面直接给出
 * 「多少个路径 / 多少个文件 · 多少处命中」+ 第一个文件路径，不展开也能判断
 * 这次查找有没有命中、命中在哪。计数口径与展开体 SearchBlock 块头一致
 * （两边都排除状态行，避免「20 个路径」而实际只有 19 个文件）。
 */
export function searchTailOf(block: ExecBlockModel | undefined): string {
  if (block === undefined || block.kind !== "search") return "";
  if (block.shape === "paths") {
    const paths = block.paths.filter((p) => !isSearchStatusLine(p));
    if (paths.length === 0) return "";
    const first = firstResultPath(paths);
    return first === null
      ? `${paths.length} 个路径`
      : `${paths.length} 个路径 · ${displayPath(first)}`;
  }
  const files = block.files.filter((f) => !isSearchStatusLine(f.path));
  if (files.length === 0) return "";
  const hits = files.reduce((n, f) => n + f.matches.length, 0);
  const first = firstResultPath(files.map((f) => f.path));
  return first === null
    ? `${files.length} 个文件 · ${hits} 处命中`
    : `${files.length} 个文件 · ${hits} 处命中 · ${displayPath(first)}`;
}

/**
 * 折叠行最终摘要。对齐 DSH ToolRow.tsx:225-229：
 *  - 失败且没有退出码胶囊 → 显示结果首行（错误原因），而不是参数；
 *  - 命令失败但有退出码胶囊 → 保留命令描述；
 *  - 审批挂起不是失败，保留参数摘要（状态胶囊 + 展开横幅说明单号）；
 *  - 提问行自己带状态语义，不被错误首行覆盖。
 *  - 查找文件 / 搜索行：pattern 后面再接结果概览（数量 + 第一个文件路径）。
 */
export function collapsedSummaryOf(
  tool: ToolCallNode,
  kind: ActivityKind,
  block: ExecBlockModel | undefined,
  approval: string | null,
): string {
  const args = parseArgs(tool.argsRaw);
  const base = baseSummary(tool, kind, args, block);
  const isAsk = kind === "questions" || tool.name.toLowerCase().includes("ask_user_question");

  let summary = base;
  if (isAsk) {
    summary = base;
  } else if (tool.phase === "interrupted") {
    summary = "本轮中断，未收到工具结果";
  } else if (tool.phase === "error" && approval === null && exitBadgeOf(block) === null) {
    summary = errorSummaryOf(tool) ?? base;
  }
  if (summary === "") summary = fallbackSummary(tool, tool.phase);
  const head = normalizeSummary(summary);
  // DSH settledWithCue：失败 / 中断 / 审批挂起不带结果统计。
  if (kind === "search" && tool.phase !== "error" && tool.phase !== "interrupted" && approval === null) {
    const tail = searchTailOf(block);
    if (tail !== "") return `${head} · ${tail}`;
  }
  return head;
}
