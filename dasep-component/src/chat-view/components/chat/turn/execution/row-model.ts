/**
 * 执行块「行模型」纯函数 —— 把投影成员折叠成一行摘要 + 可展开的分段正文。
 *
 * 对齐 DSH 最新桌面版的行语义：
 *  - `ui-conversation/src/client/locales.ts`（tool.title.* / row.input / row.output）：
 *    「读取 · 路径」「写入 · 路径 1KB +11 -0」「运行命令 · 命令描述」「思考 · 首行」。
 *  - `ui-chat/src/client/chat/ReasoningRow.tsx`：思考折叠时显示**首行**；流式时显示
 *    **最新完成段落的首行**；去掉 `**` 粗体标记；展开后是完整 Markdown。
 *  - `ui-tool/.../file-mutation-row.tsx#contentKilobytes`：写入/编辑按参数内容算 KB。
 *  - `ui-primitives/src/DiffBlock.tsx#diffTotals`：折叠行尾的 `+N -M`，展开后 diff 着色
 *    且默认只露前若干行、其余收起（CHAT_DIFF_MAX_LINES = 9）。
 *  - `ui-tool/.../toolviews/bash-sample.tsx`：命令展开 = 输入（命令原文）+ 输出两段，
 *    右上角复制。
 *  - `ui-tool/.../ToolRow.tsx#onOpenFile`：文件类工具的行/详情要把目标路径做成可点链接。
 *
 * 同时对齐 dasep 既有 ToolCard 的**异常口径**（2026-11-05 补齐）：
 *  - `resultIsError / resultCode / resultReason`：失败行必须给出可读原因，失败默认展开；
 *  - `parseApprovalHold`：HITL 审批挂起虽然 phase=error，但语义是「待审批」而非失败；
 *  - `interrupted`：轮中断且无结果时明确写「本轮中断，未收到工具结果」；
 *  - `stripSentinel`：内部 not-found 哨兵不泄漏给用户。
 *
 * 纯函数约束：只依赖同包纯函数 + `import type`，`node --test` 可直接跑。
 * 因此哨兵与审批正则在此内联常量（不 import 带 React / @dasep-ai/common 运行时依赖的模块）；
 * 常量值与 ToolCard / lib/toolNotFound 的唯一真源保持一致，由单测守护。
 */
import { summarizeToolArgs } from "../../projection/processGroups.ts";
import type { ProcessMember } from "../../projection/processGroups.ts";
import type { ToolCallNode } from "../../projection/chatProjection.ts";
import { activityOf, normalizeDetail, type ActivityKind } from "./activity.ts";
import { blockModelOf, type ExecBlockModel } from "./blocks/block-model.ts";
import { collapsedSummaryOf, exitBadgeOf, planProgressOf } from "./summary.ts";
import { normalizeToolPath } from "./path.ts";

/** 与 lib/toolNotFound.ts#NOT_FOUND_SENTINEL 同值（见文件头「纯函数约束」）。 */
const NOT_FOUND_SENTINEL = "[dasep:tool-not-found]";
/** 与 ToolCard.tsx#APPROVAL_HOLD_RE 同值（HITL 审批挂起识别）。 */
const APPROVAL_HOLD_RE = /已提交人工审核（单号 (AP-\d{8}-\d{4})）/;

/** DSH `diff-card-model.ts#CHAT_DIFF_MAX_LINES`：diff 默认只露 9 行，其余折叠。 */
export const CHAT_DIFF_MAX_LINES = 9;

export type RowState = "running" | "done" | "error" | "interrupted";

export interface ExecutionRowBody {
  readonly kind: "text" | "markdown" | "diff" | "error";
  /** 段标题：输入 / 输出 / 参数 / 结果 / 错误 / 状态 / 思考。 */
  readonly label: string;
  readonly text: string;
  /** 错误段用红色文本；结果本身即错误输出时也标红。 */
  readonly tone?: "error";
}

export interface ExecutionRowModel {
  readonly key: string;
  readonly variant: "tool" | "thinking" | "reply" | "compaction";
  /** 折叠行动词：读取 / 搜索 / 写入 / 编辑 / 运行命令 / 思考。 */
  readonly verb: string;
  /** ICONS 键（展示组件按名取图标，纯函数层不碰 React）。 */
  readonly iconKey: string;
  /** 折叠时显示的摘要（一行，已截断；保证非空）。 */
  readonly summary: string;
  /** 折叠行尾后缀：`1KB  +11 -0`（失败 / 中断时为空，DSH settledWithCue）。 */
  readonly suffix: string;
  /** 失败命令的退出码胶囊；非空时摘要保留命令描述（DSH terminalExitLabel）。 */
  readonly exitLabel: string | null;
  /** 代码类展示块的语言标签（rust / typescript …），移到折叠行标题右侧显示。 */
  readonly lang?: string | null;
  readonly state: RowState;
  readonly stateLabel: string;
  /** HITL 审批单号：非空时展示「待审批」而非红色失败。 */
  readonly approval: string | null;
  /** 可点击打开右侧分屏的目标文件（仅文件类工具）。 */
  readonly filePath: string | null;
  readonly fileLine: number | null;
  /** 失败 / 中断时需要用户一眼看到的补充信息（展示层据此默认展开）。 */
  readonly needsAttention: boolean;
  /** 展开后的分段正文（命令=输入/输出，思考=全文，其他=参数/结果/错误）。 */
  readonly bodies: readonly ExecutionRowBody[];
  /**
   * DSH 展示块（工具行才有）：由 blockModelOf 判别的 9 类互斥卡片之一。
   * 展示层优先渲染它，bodies 只保留「错误 / 状态 / 错误码」补充段；
   * 无 block 时（思考 / 中间输出）仍渲染 bodies。
   */
  readonly block?: ExecBlockModel;
  /** 「复制」按钮复制的文本。 */
  readonly copyText: string;
  /** 是否仍在跑（展示层据此决定是否默认展开、是否显示等待态）。 */
  readonly running: boolean;
}

/** DSH `tool.title.*` 中文动词（折叠行首）。 */
export function verbOf(name: string, kind: ActivityKind): string {
  const n = name.trim().toLowerCase();
  if (n === "grep") return "搜索文件内容";
  if (n === "glob") return "查找文件";
  if (n === "read_image" || n === "view_image") return "读取图片";
  if (n === "web_search") return "网页搜索";
  if (n === "web_fetch") return "网页获取";
  if (n === "run_code") return "代码";
  switch (kind) {
    case "read": return "读取";
    case "readImage": return "读取图片";
    case "search": return "搜索";
    case "write": return "写入";
    case "edit": return "编辑";
    case "commands": return "运行命令";
    case "code": return "代码";
    case "webSearch": return "网页搜索";
    case "webFetch": return "网页获取";
    case "subagents": return "子任务";
    case "plan": return "计划";
    case "questions": return "提问";
    case "context": return "上下文";
    default: return "工具调用";
  }
}

/** 类别 → 现有 ICONS 键（沿用 ToolCard 的图标表，样式不变）。 */
export function iconKeyOf(kind: ActivityKind): string {
  switch (kind) {
    case "read":
    case "readImage": return "filetext";
    case "search": return "search";
    case "write": return "pencil";
    case "edit": return "sliders";
    case "commands":
    case "code": return "bolt";
    case "webSearch":
    case "webFetch": return "link";
    case "subagents": return "chat";
    case "plan": return "layers";
    case "questions": return "bulb";
    case "thinking": return "sparkles";
    case "context": return "context";
    default: return "activity";
  }
}

const STATE_LABEL: Record<RowState, string> = {
  running: "运行中",
  done: "已完成",
  error: "失败",
  interrupted: "已中断",
};

/** 结果文本里的内部哨兵剥离（与 lib/toolNotFound.ts#stripSentinel 同语义）。 */
function stripSentinel(text: string): string {
  const idx = text.indexOf(NOT_FOUND_SENTINEL);
  if (idx === -1) return text;
  return text.slice(idx + NOT_FOUND_SENTINEL.length).replace(/^\s+/, "");
}

/**
 * HITL 审批挂起：闸门判定 approve 时工具节点是 error，但语义是「已挂起等审批」。
 * 与 ToolCard.tsx#parseApprovalHold 同正则，返回单号；null 表示普通失败。
 */
export function approvalTicketOf(resultText: string): string | null {
  if (resultText === "") return null;
  const m = APPROVAL_HOLD_RE.exec(resultText);
  return m === null ? null : (m[1] ?? null);
}

/** DSH ReasoningRow#firstLine。 */
export function firstLine(text: string): string {
  const newline = text.indexOf("\n");
  return (newline === -1 ? text : text.slice(0, newline)).trim();
}

/**
 * DSH ReasoningRow#latestCompletedParagraphFirstLine：
 * 流式时按空行分段，取**最后一个已完成段落**的首行，避免摘要跟着半个句子抖动。
 */
export function latestCompletedParagraphFirstLine(text: string): string {
  let summary = "";
  let paragraphStart = 0;
  const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
  for (;;) {
    const nextParagraph = separator.exec(text);
    const paragraphEnd = nextParagraph === null
      ? text.length
      : nextParagraph.index + nextParagraph[0].indexOf("\n");
    const newline = text.indexOf("\n", paragraphStart);
    if (newline !== -1 && newline <= paragraphEnd) {
      const candidate = text.slice(paragraphStart, newline).trim();
      if (candidate !== "") summary = candidate;
    }
    if (nextParagraph === null) return summary;
    paragraphStart = nextParagraph.index + nextParagraph[0].length;
  }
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

function prettyArgs(argsRaw: string): string {
  const obj = parseArgs(argsRaw);
  if (obj === null) return argsRaw.trim();
  try {
    return JSON.stringify(obj, null, 2);
  } catch {
    return argsRaw.trim();
  }
}

/** 命令原文：DSH TerminalBlock 的 Input 段。优先结构化字段，失败回退到人话摘要。 */
function commandTextOf(argsRaw: string, fallback: string): string {
  const obj = parseArgs(argsRaw);
  if (obj !== null) {
    for (const key of ["command", "cmd", "script", "input", "code", "shell"]) {
      const v = obj[key];
      if (typeof v === "string" && v.trim() !== "") return v;
    }
  }
  // 半截 JSON：取 command/cmd 已到达的前缀。
  for (const key of ["command", "cmd", "script", "input", "code"]) {
    const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`, "i").exec(argsRaw);
    if (m !== null && m[1] !== undefined && m[1].trim() !== "") {
      return m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
  return fallback;
}

/** 是否像 diff 文本（与 ToolCard#looksLikeDiff 同判据）。 */
export function looksLikeDiff(text: string): boolean {
  const t = text.trimStart();
  if (t === "") return false;
  const lines = t.split("\n").filter((l) => l.trim() !== "");
  if (lines.length === 0) return false;
  const first = (lines[0] ?? "").trim();
  if (/^diff\b/.test(first) || first.startsWith("---") || first.startsWith("+++")) return true;
  if (lines.length >= 3) {
    const marked = lines.filter((l) => /^[+-]/.test(l.trimStart())).length;
    return marked / lines.length > 0.5;
  }
  return false;
}

/** DSH DiffBlock#diffTotals 的文本版：统计新增/删除行。 */
export function diffTotals(text: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return { added, removed };
}

/** edit / apply_patch 的 patch 常放在**参数**里而不是结果里，也要能渲染 diff。 */
export function diffFromArgs(argsRaw: string): string {
  const obj = parseArgs(argsRaw);
  if (obj === null) return "";
  for (const key of ["diff", "patch", "changes", "unified_diff"]) {
    const v = obj[key];
    if (typeof v === "string" && looksLikeDiff(v)) return v;
  }
  return "";
}

const CONTENT_FIELDS = ["content", "file_text", "new_string", "new_str", "text", "fileText"] as const;
const KILOBYTE = 1024;

/** DSH file-mutation-row#contentKilobytes：按写入内容的字符数算 KB。 */
export function contentKilobytes(argsRaw: string): number | null {
  const obj = parseArgs(argsRaw);
  if (obj !== null) {
    let chars = 0;
    let found = false;
    for (const key of CONTENT_FIELDS) {
      const v = obj[key];
      if (typeof v === "string") {
        chars += v.length;
        found = true;
      }
    }
    return found ? Math.max(1, Math.ceil(chars / KILOBYTE)) : null;
  }
  // 半截 JSON：用已到达的内容前缀估算。
  for (const key of CONTENT_FIELDS) {
    const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`, "i").exec(argsRaw);
    if (m !== null && m[1] !== undefined && m[1].length > 0) {
      return Math.max(1, Math.ceil(m[1].length / KILOBYTE));
    }
  }
  return null;
}

/**
 * DSH ToolRow#onOpenFile 的文件目标：按字段优先级取路径，兼容 `#L12` / `:12:3` 行号。
 * 只用于文件类工具（命令的 `path` 常是 cwd，不当文件目标）；http(s) 链接不算本地文件。
 */
export function fileTargetOf(argsRaw: string): { path: string; line: number | null } | null {
  const obj = parseArgs(argsRaw);
  if (obj === null) return null;
  let raw = "";
  for (const key of ["file_path", "filePath", "path", "target_file", "targetFile", "filename", "file", "uri"]) {
    const v = obj[key];
    if (typeof v === "string" && v.trim() !== "") { raw = v.trim(); break; }
  }
  // Windows 盘符 / UNC 绝对路径、尾部行号、包裹引号统一在 path.ts 清洗；
  // 完整绝对路径交给分屏（readLocalFile 要求宿主绝对路径），不做相对化。
  const target = normalizeToolPath(raw);
  if (target === null) return null;
  let line = target.line;
  if (line === null) {
    for (const key of ["line", "line_number", "lineNumber", "start_line", "startLine"]) {
      const v = obj[key];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) { line = Math.floor(v); break; }
    }
  }
  return { path: target.path, line: line !== null && line > 0 ? line : null };
}

function stateOf(phase: string): RowState {
  switch (phase) {
    case "running": return "running";
    case "error": return "error";
    case "interrupted": return "interrupted";
    default: return "done";
  }
}

/** 失败/中断且结果为空时的可读兜底（避免展开区一片空白）。 */
export function failureDetailOf(tool: ToolCallNode): string {
  if (tool.phase === "interrupted") return "本轮中断，未收到工具结果";
  if (tool.phase !== "error") return "";
  const parts: string[] = [];
  if (tool.resultCode !== null && tool.resultCode !== "") parts.push(tool.resultCode);
  if (tool.resultReason !== null && tool.resultReason !== "") parts.push(tool.resultReason);
  if (parts.length > 0) return parts.join(" · ");
  const text = stripSentinel(tool.resultText).trim();
  return text !== "" ? text : "工具执行失败（未提供错误详情）";
}

function toolRow(member: Extract<ProcessMember, { kind: "tool" }>, running: boolean): ExecutionRowModel {
  const tool = member.tool;
  const kind = activityOf(tool.name);
  const verb = verbOf(tool.name, kind);
  const state = stateOf(tool.phase);
  const argsSummary = normalizeDetail(summarizeToolArgs(tool.argsRaw));
  const resultText = stripSentinel(tool.resultText);
  const block = blockModelOf(tool);
  const isCommand = kind === "commands" || kind === "code";
  const isMutation = kind === "write" || kind === "edit";
  const isFileTool = kind === "read" || kind === "readImage" || kind === "search" || isMutation;

  const approval = tool.phase === "error" ? approvalTicketOf(resultText) : null;
  const failureDetail = failureDetailOf(tool);
  const needsAttention = state === "error" || state === "interrupted";

  // 命令原文仍要用于展开体 / 复制；折叠摘要改由 summary.ts 按 DSH 规则重算
  //（description 优先、失败显示错误首行、补丁头、计划进度、提问状态等）。
  const commandText = isCommand ? commandTextOf(tool.argsRaw, argsSummary) : "";
  const summary = collapsedSummaryOf(tool, kind, block, approval);

  // 折叠行尾：写入/编辑 = 内容 KB + diff 统计（DSH file-mutation-row + DiffBlock）。
  // diff 既可能来自结果，也可能来自 edit/apply_patch 的参数；只有判别成 diff 卡片
  // 才给统计，避免把 read 出来的带 +/- 代码误算成改动。
  const argsDiff = diffFromArgs(tool.argsRaw);
  const diffSource = block?.kind === "diff"
    ? (looksLikeDiff(resultText) ? resultText : argsDiff)
    : "";
  const suffixParts: string[] = [];
  // DSH ToolRow.tsx:232-234：失败 / 停止（settledWithCue）时隐藏 suffix 与 diff 统计。
  if (state !== "error" && state !== "interrupted") {
    if (isMutation) {
      const kb = contentKilobytes(tool.argsRaw);
      if (kb !== null) suffixParts.push(`${kb}KB`);
    }
    // DSH todo-row.tsx：并行进行中的其余任务数 +N。
    const plan = planProgressOf(tool.argsRaw);
    if (plan !== null && plan.extra > 0) suffixParts.push(`+${plan.extra}`);
    if (diffSource !== "") {
      const { added, removed } = diffTotals(diffSource);
      if (added > 0 || removed > 0) suffixParts.push(`+${added} -${removed}`);
    }
  }

  const errorTone: "error" | undefined = state === "error" && approval === null ? "error" : undefined;
  const bodies: ExecutionRowBody[] = [];
  if (isCommand) {
    bodies.push({ kind: "text", label: "输入", text: commandText });
    if (resultText !== "") {
      bodies.push({ kind: "text", label: state === "error" ? "错误输出" : "输出", text: resultText, tone: errorTone });
    }
  } else {
    const args = prettyArgs(tool.argsRaw);
    // `{}` 也是「无参数」：prettyArgs 会原样返回，不能只判空串（对齐 ToolCard 的观感）。
    const noArgs = args === "" || args === "{}";
    bodies.push({ kind: "text", label: "参数", text: noArgs ? "(无参数)" : args });
    if (argsDiff !== "" && argsDiff !== resultText) {
      bodies.push({ kind: "diff", label: "改动", text: argsDiff });
    }
    if (resultText !== "") {
      bodies.push(
        isMutation && diffSource !== "" && looksLikeDiff(resultText)
          ? { kind: "diff", label: "结果", text: resultText, tone: errorTone }
          : { kind: "text", label: state === "error" ? "错误输出" : "结果", text: resultText, tone: errorTone },
      );
    }
  }

  // 异常补充段：结果为空时把 code / reason / 中断说明直接摆出来，不留空白展开区。
  if (state === "interrupted") {
    bodies.push({ kind: "text", label: "状态", text: failureDetail });
  } else if (state === "error" && resultText === "") {
    bodies.push({ kind: "error", label: "错误", text: failureDetail });
  } else if (state === "error" && approval === null && (tool.resultCode !== null || tool.resultReason !== null)) {
    const codeLine = [tool.resultCode, tool.resultReason].filter((s) => s !== null && s !== "").join(" · ");
    if (codeLine !== "" && !resultText.includes(codeLine)) {
      bodies.push({ kind: "error", label: "错误码", text: codeLine });
    }
  }

  const file = isFileTool ? fileTargetOf(tool.argsRaw) : null;
  // 搜索工具的 args.path 常是「搜索根目录」（真机 glob 的 E:\dasepWorkSpace），
  // 把它当单个目标文件挂到折叠行尾会得到一个点不开的目录链接。只屏蔽
  // 「恰好等于根目录」这一种；grep 指向具体文件时入口仍保留。真正的路径
  // 列表由 SearchBlock 逐条渲染，且都带补全后的绝对路径。
  const searchRoot = block?.kind === "search" ? block.baseDir ?? null : null;
  const sameAsRoot = file !== null && searchRoot !== null
    && file.path.replace(/[\\/]+$/, "").toLowerCase() === searchRoot.replace(/[\\/]+$/, "").toLowerCase();
  const singleFile = sameAsRoot ? null : file;

  return {
    key: `t:${tool.key}`,
    variant: "tool",
    verb,
    iconKey: iconKeyOf(kind),
    summary,
    suffix: suffixParts.join("  "),
    exitLabel: exitBadgeOf(block),
    lang: (block?.kind === "diff" || block?.kind === "read" || block?.kind === "code")
      ? (block.lang !== "" ? block.lang : null)
      : null,
    state,
    stateLabel: approval !== null ? "待审批" : STATE_LABEL[state],
    approval,
    filePath: singleFile?.path ?? null,
    fileLine: singleFile?.line ?? null,
    needsAttention,
    bodies,
    block,
    copyText: isCommand
      ? `${commandText}${resultText !== "" ? `\n\n${resultText}` : ""}`
      : resultText !== "" ? resultText : prettyArgs(tool.argsRaw),
    running,
  };
}

/** 正文里第一行非空文字（思考首行是空行时用，避免显示「无思考内容」）。 */
export function firstNonEmptyLine(text: string): string {
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (t !== "") return t;
  }
  return "";
}

function thinkingRow(member: Extract<ProcessMember, { kind: "reasoning" }>, running: boolean): ExecutionRowModel {
  const raw = member.node.reasoning;
  // DSH ReasoningRow：流式用最新完成段落首行，定稿用全文首行；去 ** 后截断。
  const preview = normalizeDetail(running ? latestCompletedParagraphFirstLine(raw) : firstLine(raw));
  // 永远截一行文字放上，不显示「（无思考内容）」这类空态：
  // 正文首行 → 正文任意非空行 → 本轮中间输出 → 进行中兜底。
  const oneLine = preview
    || normalizeDetail(firstNonEmptyLine(raw))
    || normalizeDetail(firstLine(member.node.text ?? ""))
    || (running ? "正在生成思考…" : "思考中…");
  return {
    key: `n:${member.node.key}:thinking`,
    variant: "thinking",
    verb: "思考",
    iconKey: iconKeyOf("thinking"),
    summary: oneLine,
    suffix: "",
    exitLabel: null,
    state: running ? "running" : "done",
    stateLabel: running ? STATE_LABEL.running : STATE_LABEL.done,
    approval: null,
    filePath: null,
    fileLine: null,
    needsAttention: false,
    bodies: [{ kind: "markdown", label: "", text: raw.trim() !== "" ? raw.trim() : oneLine }],
    copyText: raw,
    running,
  };
}

function replyRow(member: Extract<ProcessMember, { kind: "reply" }>): ExecutionRowModel {
  const text = member.node.text || member.node.reasoning;
  return {
    key: `n:${member.node.key}:reply`,
    variant: "reply",
    verb: "中间输出",
    iconKey: "chat",
    summary: normalizeDetail(firstLine(text)) || "（无内容）",
    suffix: "",
    exitLabel: null,
    state: "done",
    stateLabel: "",
    approval: null,
    filePath: null,
    fileLine: null,
    needsAttention: false,
    bodies: [{ kind: "markdown", label: "", text }],
    copyText: text,
    running: false,
  };
}

/** 轮内自动压缩步骤：一行「压缩上下文 · 已折叠 N 条 / 释放 X tokens」，展开可看压缩摘要。 */
function compactionRow(member: Extract<ProcessMember, { kind: "compaction" }>): ExecutionRowModel {
  const c = member.node.compaction;
  const bits: string[] = [];
  if (c.shadowedItemCount !== null) bits.push(`已折叠 ${c.shadowedItemCount} 条`);
  if (c.shadowedTokenCount !== null) bits.push(`释放 ${c.shadowedTokenCount.toLocaleString("en-US")} tokens`);
  const detail = bits.length > 0 ? bits.join(" · ") : "上下文已压缩";
  const text = c.summary ?? detail;
  return {
    key: `n:${member.node.key}:compaction`,
    variant: "compaction",
    verb: "压缩上下文",
    iconKey: "layers",
    summary: detail,
    suffix: "",
    exitLabel: null,
    state: "done",
    stateLabel: "",
    approval: null,
    filePath: null,
    fileLine: null,
    needsAttention: false,
    bodies: [{ kind: "markdown", label: "", text }],
    copyText: c.summary ?? "",
    running: false,
  };
}

/**
 * 折叠一个过程成员成一行的展示模型。
 * @param member - 投影组成员（工具 / 推理 / 中间回复）。
 * @param running - 该成员是否为当前活跃步骤（决定思考摘要的流式取法与默认展开）。
 */
export function buildRowModel(member: ProcessMember, running: boolean): ExecutionRowModel {
  switch (member.kind) {
    case "tool": return toolRow(member, running && member.tool.phase === "running");
    case "reasoning": return thinkingRow(member, running);
    case "reply": return replyRow(member);
    case "compaction": return compactionRow(member);
  }
}
