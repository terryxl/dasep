/**
 * 「当前执行活动」纯函数 —— 驱动「思考执行」头行执行中的动态文案。
 *
 * 逻辑完全对齐 DSH 最新桌面版（deepseek-harness-master）：
 *  - `ui-chat/src/client/conversation-nodes/process-activity.ts`
 *    activity(name) 十四类映射；按 time 取**最新** running 工具；按字段优先级取 detail；
 *    160 字素截断；无 running 工具时回退到最新 reasoning 段落。
 *  - `ui-chat/src/client/chat/ChatGroupSeat.tsx#ProcessGroupHeader`
 *    label = 正在运行命令 / 正在读取文件 …；preparing → 准备运行命令；
 *    `label · detail` 拼成一行；150ms 最短停留交给 useLiveActivity。
 *  - `ui-chat/src/client/chat/locale.ts`（message.stepProcess.* 中文文案）
 *
 * 与 DSH 的差异（有意为之）：DSH 的 ToolArgs 是流式结构化视图，dasep 投影层只有
 * `ToolCallNode.argsRaw` 字符串。流式期间它常是**半截 JSON**，因此这里额外做
 * `streamingField` 容错：按同样的字段优先级用正则取出已到达的字符串前缀，
 * 让「正在运行命令 · xxx」在命令参数还在吐字时就能跟着更新。
 *
 * 纯函数约束：仅 `import type` + 同包纯函数（processGroups 本身零 runtime import），
 * 可用 `node --test` 直接跑。
 */
import {
  summarizeToolArgs,
  toolCategory,
  type ProcessGroup,
  type ToolCategory,
} from "../../projection/processGroups.ts";
import type { ToolCallNode } from "../../projection/chatProjection.ts";

/** DSH 的活动类别（process-activity.ts#activity 的 14 类 + 准备态语义）。 */
export type ActivityKind =
  | "thinking"
  | "read"
  | "readImage"
  | "search"
  | "write"
  | "edit"
  | "commands"
  | "code"
  | "webSearch"
  | "webFetch"
  | "subagents"
  | "plan"
  | "questions"
  | "tools"
  | "context";

export interface LiveActivity {
  readonly kind: ActivityKind;
  /** 头行上显示的活动状态词，如「正在运行命令」。 */
  readonly label: string;
  /** 当前正在执行的内容（命令 / 路径 / 思考段落），已截断为一行。 */
  readonly detail: string;
  /** 参数尚未到达 → DSH 的 preparing 语义（「准备运行命令」）。 */
  readonly preparing: boolean;
}

/** 进行中文案：对齐 DSH `message.stepProcess.<kind>`。 */
export const ACTIVITY_RUNNING: Record<ActivityKind, string> = {
  thinking: "正在分析请求",
  read: "正在读取文件",
  readImage: "正在读取图片",
  search: "正在搜索代码",
  write: "正在写入文件",
  edit: "正在编辑文件",
  commands: "正在运行命令",
  code: "正在运行代码",
  webSearch: "正在搜索网页",
  webFetch: "正在访问网页",
  subagents: "正在协调子智能体",
  plan: "正在更新计划",
  questions: "等待你的操作",
  tools: "正在调用工具",
  context: "正在注入上下文",
};

/** 准备态文案：对齐 DSH `message.stepProcess.prepare.<kind>`。 */
export const ACTIVITY_PREPARE: Record<ActivityKind, string> = {
  thinking: "准备分析请求",
  read: "准备读取文件",
  readImage: "准备读取图片",
  search: "准备搜索代码",
  write: "准备写入文件",
  edit: "准备编辑文件",
  commands: "准备运行命令",
  code: "准备运行代码",
  webSearch: "准备搜索网页",
  webFetch: "准备访问网页",
  subagents: "准备协调子智能体",
  plan: "准备更新计划",
  questions: "准备提问",
  tools: "准备调用工具",
  context: "准备注入上下文",
};

/** 已完成摘要用词：对齐 DSH `message.stepProcess.done.<kind>` / `step-process.ts#processTitle`。 */
export const ACTIVITY_DONE: Record<ActivityKind, string> = {
  thinking: "已完成分析",
  read: "已读取文件",
  readImage: "已读取图片",
  search: "已搜索代码",
  write: "已写入文件",
  edit: "修改了文件",
  commands: "执行了命令",
  code: "运行了代码",
  webSearch: "已搜索网页",
  webFetch: "已访问网页",
  subagents: "已协调子智能体",
  plan: "更新了计划",
  questions: "向用户提出了问题",
  tools: "已调用工具",
  context: "已注入上下文",
};

/** DSH `LIVE_TOOL_DETAIL_MAX_CHARS`（160 字素簇；与 ToolCard 的截断口径一致）。 */
export const DETAIL_MAX_CHARS = 160;

/**
 * 工具名 → 活动类别。直接对齐 DSH `process-activity.ts#activity` 的判定顺序；
 * 认不出的落回 dasep `toolCategory` 的粗分类，最后兜底 tools。
 */
export function activityOf(name: string): ActivityKind {
  const n = name.trim().toLowerCase();
  if (n === "") return "tools";
  if (n === "read") return "read";
  if (n === "read_image" || n === "view_image" || n.startsWith("read_image")) return "readImage";
  if (n === "grep" || n === "glob" || n.endsWith("_inspect")) return "search";
  if (n === "write") return "write";
  if (n === "edit" || n === "apply_patch") return "edit";
  if (
    ["bash", "pwsh", "powershell", "exec_command", "write_stdin", "shell", "terminal", "run"].includes(n) ||
    n.startsWith("terminal_")
  ) {
    return "commands";
  }
  if (n === "run_code") return "code";
  if (n === "web_search") return "webSearch";
  if (n === "web_fetch") return "webFetch";
  if (n === "subagent" || n.startsWith("subagent_")) return "subagents";
  if (["todo_write", "create_goal", "update_goal", "get_goal"].includes(n)) return "plan";
  if (n === "ask_user_question" || n === "request_user_input") return "questions";
  const coarse: ToolCategory = toolCategory(n);
  switch (coarse) {
    case "read": return "read";
    case "search": return "search";
    case "write": return "write";
    case "edit": return "edit";
    case "command": return "commands";
    case "web": return "webFetch";
    case "subagent": return "subagents";
    case "plan": return "plan";
    case "question": return "questions";
    default: return "tools";
  }
}

/**
 * 一行化 + 去 Markdown 粗体 + 160 字素簇截断。
 * 对齐 DSH `normalizeLiveToolText` / `ReasoningRow` 的 `replaceAll('**','')`；
 * 用 Array.from（码点近似）与现有 ToolCard#truncateClusters 保持同一口径。
 */
export function normalizeDetail(text: string): string {
  const flat = text.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
  if (flat === "") return "";
  const chars = Array.from(flat);
  if (chars.length <= DETAIL_MAX_CHARS) return flat;
  return `${chars.slice(0, DETAIL_MAX_CHARS - 1).join("").trimEnd()}…`;
}

/** DSH `LIVE_TOOL_DETAIL_KEYS` 与 processGroups.SUMMARY_FIELD_ORDER 同一份优先级。 */
export const DETAIL_KEYS: readonly string[] = [
  "title", "header", "description", "objective", "task", "task_name", "name", "question", "questions",
  "prompt", "message", "command", "cmd", "queries", "query", "pattern", "url", "uri",
  "file_path", "path", "target", "action", "status",
];

/** 半截 JSON 的字段前缀（流式期间 argsRaw 尚未闭合）：取第一个已出现字段的值前缀。 */
function streamingField(argsRaw: string, keys: readonly string[] = DETAIL_KEYS): string {
  for (const key of keys) {
    const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`, "i");
    const m = re.exec(argsRaw);
    if (m === null || m[1] === undefined) continue;
    try {
      // 把已到达的转义片段还原成可读文本（结尾可能是半个转义，容错丢弃）。
      const value = JSON.parse(`"${m[1].replace(/\\+$/, "")}"`) as string;
      if (value.trim() !== "") return value;
    } catch {
      const value = m[1].replace(/\\n/g, " ").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      if (value.trim() !== "") return value;
    }
  }
  return "";
}

function isCompleteJson(argsRaw: string): boolean {
  const t = argsRaw.trim();
  // 数组参数同样算「完整 JSON」（问题卡片这类工具的 args 是 `[{...}]`）
  if (!t.startsWith("{") && !t.startsWith("[")) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}

/** 命令类工具在头行 / 折叠行要显示的是「命令」本身，不是人话 description。 */
export const COMMAND_KEYS: readonly string[] = ["command", "cmd", "script", "input", "code", "shell"];

function commandField(argsRaw: string): string {
  if (isCompleteJson(argsRaw)) {
    try {
      const obj = JSON.parse(argsRaw.trim()) as Record<string, unknown>;
      for (const key of COMMAND_KEYS) {
        const v = obj[key];
        if (typeof v === "string" && v.trim() !== "") return v;
      }
    } catch { /* 落到半截 JSON 前缀 */ }
  }
  return streamingField(argsRaw, COMMAND_KEYS);
}

/**
 * 当前工具的一行详情：命令类优先取命令原文（头行「正在运行命令 · <命令>」），
 * 其余完整参数走 `summarizeToolArgs` 的字段优先级，半截参数（流式）走
 * `streamingField` 前缀，最后才回退到原始文本。
 */
export function liveToolDetail(argsRaw: string, kind?: ActivityKind): string {
  if (kind === "commands" || kind === "code") {
    const cmd = normalizeDetail(commandField(argsRaw));
    if (cmd !== "") return cmd;
  }
  if (isCompleteJson(argsRaw)) {
    const full = normalizeDetail(summarizeToolArgs(argsRaw));
    if (full !== "") return full;
  }
  const partial = normalizeDetail(streamingField(argsRaw));
  if (partial !== "") return partial;
  const fallback = normalizeDetail(summarizeToolArgs(argsRaw));
  return looksLikeJson(fallback) ? "" : fallback;
}

/**
 * 头行的 detail 是一句人话，不是数据。
 *
 * 2026-11-18 用户截图：头行变成「思考执行 · 共用时 37s · [{"header":"下一步操作",…}]」——
 * 半截 JSON 的兜底路径把参数原文整段拼了上去。凡是像 JSON 的一律不显示，
 * 让头行回到干净的「思考执行 · 共用时 X」。
 */
function looksLikeJson(text: string): boolean {
  const t = text.trim();
  if (t === "") return false;
  if (t.startsWith("{") || t.startsWith("[")) return true;
  return /"[^"]{1,40}"\s*:/.test(t);
}

/** 按空行分段、从后往前找第一个非空段（对齐 DSH `liveReasoningDetail`）。 */
function latestParagraph(reasoning: string): string {
  const paragraphs = reasoning.split(/\r?\n[\t ]*\r?\n/);
  for (let pi = paragraphs.length - 1; pi >= 0; pi--) {
    const detail = normalizeDetail(paragraphs[pi] ?? "");
    if (detail !== "") return detail;
  }
  return "";
}

/**
 * 无 running 工具时的回退详情：优先取**当前流式思考**（ChatHistory 注入的
 * `stream-reasoning`），它才代表「这一次」；已落库的历史段落只作回退。
 * 2026-11-06 真机反馈「表头上的正在执行总是上一次的」——叠加判据放宽后，
 * 这里也必须保证实时段落不会被后面的历史 reasoning 挤掉。
 */
export function liveReasoningDetail(groups: readonly ProcessGroup[]): string {
  for (let gi = groups.length - 1; gi >= 0; gi--) {
    const members = groups[gi]?.members ?? [];
    for (let mi = members.length - 1; mi >= 0; mi--) {
      const member = members[mi];
      if (member === undefined || member.kind !== "reasoning" || member.node.key !== "stream-reasoning") continue;
      const detail = latestParagraph(member.node.reasoning);
      if (detail !== "") return detail;
    }
  }
  for (let gi = groups.length - 1; gi >= 0; gi--) {
    const members = groups[gi]?.members ?? [];
    for (let mi = members.length - 1; mi >= 0; mi--) {
      const member = members[mi];
      if (member === undefined || member.kind !== "reasoning") continue;
      const detail = latestParagraph(member.node.reasoning);
      if (detail !== "") return detail;
    }
  }
  return "";
}

/**
 * 头行执行中的内容。`active=false`（本轮已结束 / 历史轮）返回 null → 头行恢复
 * 「思考执行 · 共用时 … · 共消耗 (…)」原位不动。
 */
export function liveActivityOf(groups: readonly ProcessGroup[], active: boolean): LiveActivity | null {
  if (!active) return null;

  // 1. 最新 running 工具（DSH 用 time，这里用事件 at；>= 保证并列时取靠后的）。
  let running: ToolCallNode | null = null;
  let runningAt = -Infinity;
  for (const group of groups) {
    for (const member of group.members) {
      if (member.kind !== "tool" || member.tool.phase !== "running") continue;
      if (member.tool.at >= runningAt) {
        running = member.tool;
        runningAt = member.tool.at;
      }
    }
  }
  if (running !== null) {
    const kind = activityOf(running.name);
    const detail = liveToolDetail(running.argsRaw, kind);
    // 投影层没有 DSH 的 preparing 阶段：参数还没吐出任何可读字段即视为准备态。
    const preparing = detail === "";
    return {
      kind,
      label: preparing ? ACTIVITY_PREPARE[kind] : ACTIVITY_RUNNING[kind],
      detail,
      preparing,
    };
  }

  // 2. 没有 running 工具 → 正在思考（取最新 reasoning 段落）。
  const think = liveReasoningDetail(groups);
  if (think !== "") {
    return { kind: "thinking", label: ACTIVITY_RUNNING.thinking, detail: think, preparing: false };
  }

  // 3. 首帧 / 空档：保持 dasep 原有「准备上下文」语义，不伪造命令。
  const hasTool = groups.some((g) => g.members.some((m) => m.kind === "tool"));
  return {
    kind: "thinking",
    label: hasTool ? ACTIVITY_RUNNING.tools : "准备上下文",
    detail: "",
    preparing: true,
  };
}

/**
 * 已完成过程的类别摘要（对齐 DSH `step-process.ts#processTitle`）：
 * 按类别计数降序取前三，拼成「执行了命令，已读取文件并已搜索代码」。
 * 目前不渲染组头（2026-11-04 定版去掉组标题），保留供后续组头/无障碍摘要使用。
 */
export function doneActivityTitle(groups: readonly ProcessGroup[]): string {
  const counts = new Map<ActivityKind, number>();
  for (const group of groups) {
    for (const member of group.members) {
      if (member.kind !== "tool") continue;
      const kind = activityOf(member.tool.name);
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  if (ranked.length === 0) return ACTIVITY_DONE.thinking;
  return ranked.map(([kind]) => ACTIVITY_DONE[kind]).join("，");
}
