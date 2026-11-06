/**
 * 展示块「判别 + 解析」纯函数 —— DSH `ToolRow` 的 9 类互斥卡片在 dasep 的落地。
 *
 * DSH 侧（`ui-tool/src/client/tool/components/ToolRow.tsx:216`）展开体按优先级互斥：
 *   askQuestion → terminal → diff → read → image → search → web → details → ioCard
 *   另 `variant='code'` 走 CodeBlock。每个卡片由对应的 `*-card-model.ts` 从**结构化**
 *   tool/result content block 构造。
 *
 * dasep 侧的数据契约不同：`ToolCallNode` 只有 `argsRaw`(JSON 字符串) 与
 * `resultText`(text 块 join 后的纯文本)，没有持久化的 meta。因此这里做**文本反推**：
 * 先按工具名/类别判别卡片类型，再从 args / result 文本里解析出等价的结构化数据。
 * 解析不出来的一律回退 io 卡，绝不抛异常、绝不空白。
 *
 * 纯函数约束：仅 `import type` + 同包纯函数，`node --test` 可直接跑。
 * 与 `../row-model.ts` 的少量同义工具函数（parseArgs / looksLikeDiff / fileTargetOf）
 * 有意各自内联：row-model 会 import 本模块，反向依赖会成环。
 */
import type { ToolCallNode } from "../../../projection/chatProjection.ts";
import { activityOf } from "../activity.ts";
import { searchBaseDirOf, searchPathLines } from "../search-lines.ts";

/** 内部 not-found 哨兵（与 lib/toolNotFound.ts 同值）。 */
const NOT_FOUND_SENTINEL = "[dasep:tool-not-found]";

/** 与 DSH diff-card-model.ts#CHAT_DIFF_MAX_LINES / read/search 的聊天档一致。 */
export const CHAT_DIFF_MAX_LINES = 9;
export const CHAT_READ_MAX_LINES = 8;
export const CHAT_SEARCH_MAX_LINES = 8;

export interface ExitInfo {
  readonly code?: number;
  readonly signal?: string;
  readonly label: string;
}

export interface TerminalBlockModel {
  readonly kind: "terminal";
  readonly command: string;
  readonly cwd: string | null;
  readonly output: string;
  readonly exit: ExitInfo | null;
  readonly error: boolean;
}
export interface DiffBlockModel {
  readonly kind: "diff";
  readonly path: string | null;
  readonly lang: string;
  readonly text: string;
  /** 失败且结果不是 diff 时，DSH 会在 DiffBlock 下面补一个「输出」段。 */
  readonly errorOutput: string | null;
  readonly error: boolean;
}
export interface ReadBlockModel {
  readonly kind: "read";
  readonly path: string | null;
  readonly lang: string;
  readonly lines: readonly string[];
  readonly total: number;
}
export interface SearchMatch {
  readonly line: number;
  readonly text: string;
}
export interface SearchFile {
  readonly path: string;
  readonly matches: readonly SearchMatch[];
}
export interface SearchBlockModel {
  readonly kind: "search";
  readonly shape: "matches" | "paths";
  readonly files: readonly SearchFile[];
  readonly paths: readonly string[];
  /**
   * 搜索根目录（来自工具参数 `path` / `cwd` 等）。glob 结果常是相对路径，
   * 宿主 `readLocalFile` 要绝对路径 → 展示用 `paths` 短名，打开时用
   * `resolveSearchPath(baseDir, p)` 补全。可选字段兼容旧数据与单测构造。
   */
  readonly baseDir?: string | null;
  /** DSH search-card-model#recovery：被折叠掉的完整结果文本，供「查看全部」恢复。 */
  readonly recovery: string | null;
}
export interface WebSource {
  readonly url: string;
  readonly title: string;
  readonly snippet: string;
}
export interface WebBlockModel {
  readonly kind: "web";
  readonly mode: "search" | "fetch";
  readonly url: string | null;
  readonly status: number | null;
  readonly answer: string | null;
  readonly sources: readonly WebSource[];
  readonly body: string;
  readonly truncated: boolean;
}
export interface ImageBlockModel {
  readonly kind: "image";
  readonly path: string | null;
  /** 可直接渲染的 data:/http(s) 图片；dasep 投影层丢掉了 image content block，通常为空。 */
  readonly src: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly bytes: number | null;
  readonly note: string;
}
export interface DetailField {
  readonly label: string;
  readonly value: string;
}
export interface TodoItem {
  readonly content: string;
  readonly status: "done" | "active" | "pending";
}
export interface DetailsBlockModel {
  readonly kind: "details";
  readonly title: string | null;
  readonly fields: readonly DetailField[];
  readonly todos: readonly TodoItem[];
  readonly note: string | null;
  /** DSH ToolRow:225：展开时用它替换折叠摘要。 */
  readonly expandedSummary: string | null;
}
export interface AskQuestion {
  readonly id: string;
  readonly question: string;
  readonly options: readonly string[];
  readonly answer: string | null;
}
export interface AskBlockModel {
  readonly kind: "ask";
  readonly questions: readonly AskQuestion[];
  readonly answered: boolean;
  readonly verdict: string;
}
export interface CodeBlockModel {
  readonly kind: "code";
  readonly code: string;
  readonly lang: string;
  readonly output: string;
  readonly error: boolean;
}
export interface IoBlockModel {
  readonly kind: "io";
  readonly input: string;
  readonly output: string;
  readonly inputLabel: string;
  readonly outputLabel: string;
  readonly error: boolean;
}

export type ExecBlockModel =
  | TerminalBlockModel | DiffBlockModel | ReadBlockModel | SearchBlockModel
  | WebBlockModel | ImageBlockModel | DetailsBlockModel | AskBlockModel
  | CodeBlockModel | IoBlockModel;

/* ── 通用小工具（纯函数，单测直接覆盖） ─────────────────────────────────── */

export function parseArgs(argsRaw: string): Record<string, unknown> | null {
  try {
    const t = argsRaw.trim();
    if (!t.startsWith("{")) return null;
    const v: unknown = JSON.parse(t);
    if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
    return v as Record<string, unknown>;
  } catch {
    return null;
  }
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function stripSentinel(text: string): string {
  const i = text.indexOf(NOT_FOUND_SENTINEL);
  return i === -1 ? text : text.slice(i + NOT_FOUND_SENTINEL.length).replace(/^\s+/, "");
}

export function prettyArgs(argsRaw: string): string {
  const obj = parseArgs(argsRaw);
  if (obj === null) return argsRaw.trim();
  try { return JSON.stringify(obj, null, 2); } catch { return argsRaw.trim(); }
}

/** 半截 JSON 也能取到已到达的字符串字段前缀（流式期）。 */
function streamingField(argsRaw: string, keys: readonly string[]): string {
  for (const key of keys) {
    const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`, "i").exec(argsRaw);
    if (m !== null && m[1] !== undefined && m[1].trim() !== "") {
      return m[1].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
  return "";
}

function field(args: Record<string, unknown> | null, raw: string, keys: readonly string[]): string {
  if (args !== null) {
    for (const key of keys) {
      const v = args[key];
      if (typeof v === "string" && v.trim() !== "") return v;
    }
  }
  return streamingField(raw, keys);
}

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

export function diffFromArgs(argsRaw: string): string {
  const obj = parseArgs(argsRaw);
  if (obj === null) return "";
  for (const key of ["diff", "patch", "changes", "unified_diff"]) {
    const v = obj[key];
    if (typeof v === "string" && looksLikeDiff(v)) return v;
  }
  return "";
}

/** 文件目标：字段优先级 + `#L12` / `:12:3` / line 字段；排除 URL。 */
export function fileTargetOf(argsRaw: string): { path: string; line: number | null } | null {
  const obj = parseArgs(argsRaw);
  if (obj === null) return null;
  let raw = "";
  for (const key of ["file_path", "filePath", "path", "target_file", "targetFile", "filename", "file", "uri"]) {
    const v = obj[key];
    if (typeof v === "string" && v.trim() !== "") { raw = v.trim(); break; }
  }
  if (raw === "" || /^(?:https?:|data:)/i.test(raw)) return null;
  let line: number | null = null;
  const hash = /(?:#L|:)(\d+)(?::\d+)?\s*$/i.exec(raw);
  if (hash !== null && hash[1] !== undefined) {
    line = Number(hash[1]);
    raw = raw.slice(0, hash.index);
  } else {
    for (const key of ["line", "line_number", "lineNumber", "start_line", "startLine"]) {
      const v = obj[key];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) { line = Math.floor(v); break; }
    }
  }
  return { path: raw, line: line !== null && line > 0 ? line : null };
}

const EXT_LANG: Record<string, string> = {
  rs: "rust", ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript",
  mjs: "javascript", cjs: "javascript", py: "python", json: "json", md: "markdown",
  toml: "toml", yml: "yaml", yaml: "yaml", sh: "bash", bash: "bash", ps1: "powershell",
  css: "css", scss: "scss", html: "html", htm: "html", go: "go", java: "java",
  c: "cpp", h: "cpp", cpp: "cpp", cc: "cpp", hpp: "cpp", sql: "sql", vue: "vue",
  svelte: "svelte", xml: "xml", rb: "ruby", php: "php", swift: "swift", kt: "kotlin",
  lua: "lua", zig: "zig", dart: "dart", txt: "text",
};

/** DSH DiffBlock#languageForPath / read-card-model#meta.lang：按扩展名推语言。 */
export function languageForPath(path: string | null): string {
  if (path === null) return "";
  const clean = path.split(/[?#]/)[0] ?? "";
  const ext = clean.includes(".") ? (clean.split(".").pop() ?? "").toLowerCase() : "";
  return EXT_LANG[ext] ?? "";
}

/** DSH ReadBlock / DiffBlock / SearchBlock 的 head/tail 折叠：各取一半，中间留 hidden。 */
export function headTailCap<T>(lines: readonly T[], max: number): {
  head: readonly T[]; hidden: number; tail: readonly T[];
} {
  if (lines.length <= max) return { head: lines, hidden: 0, tail: [] };
  const headCount = Math.ceil(max / 2);
  return {
    head: lines.slice(0, headCount),
    hidden: lines.length - max,
    tail: lines.slice(-(max - headCount)),
  };
}

/* ── 各卡片解析器 ──────────────────────────────────────────────────────── */

/** DSH terminal-card-model#parseExitStatus：剥掉结果尾部的退出标记并生成胶囊文案。 */
export function parseExitStatus(text: string): { output: string; exit: ExitInfo | null } {
  let output = text;
  let exit: ExitInfo | null = null;
  const code = /\n?\[exit code:\s*(-?\d+)\]\s*$/i.exec(output);
  const signal = code === null ? /\n?\[killed by signal:\s*([^\]]+)\]\s*$/i.exec(output) : null;
  if (code !== null && code[1] !== undefined) {
    exit = { code: Number(code[1]), label: `退出码 ${code[1]}` };
    output = output.slice(0, code.index);
  } else if (signal !== null && signal[1] !== undefined) {
    exit = { signal: signal[1].trim(), label: `信号 ${signal[1].trim()}` };
    output = output.slice(0, signal.index);
  } else if (/\b(?:exit|error)\b/i.test(output) && /\[command failed\]/i.test(output)) {
    exit = { label: "未正常退出" };
  }
  return { output: output.replace(/\n+$/, ""), exit };
}

function terminalBlock(tool: ToolCallNode, args: Record<string, unknown> | null, result: string, error: boolean): TerminalBlockModel {
  const command = field(args, tool.argsRaw, ["command", "cmd", "script", "input", "code", "shell"]);
  const cwdValue = args === null ? "" : str(args["cwd"] ?? args["working_directory"] ?? args["workdir"]);
  const parsed = parseExitStatus(result);
  return {
    kind: "terminal",
    command,
    cwd: cwdValue !== "" ? cwdValue : null,
    output: parsed.output,
    exit: parsed.exit,
    error,
  };
}

function readBlockModel(path: string | null, result: string): ReadBlockModel {
  const rawLines = result.replace(/\n$/, "").split("\n");
  // 工具常自带 `  12\t内容` 或 `12: 内容` 行号；>50% 命中就剥掉，交给 CodeBlock 重新编号。
  const numbered = rawLines.filter((l) => /^\s*\d+[:\t|｜]\s?/.test(l)).length;
  const lines = numbered > rawLines.length / 2
    ? rawLines.map((l) => l.replace(/^\s*\d+[:\t|｜]\s?/, ""))
    : rawLines;
  return { kind: "read", path, lang: languageForPath(path), lines, total: lines.length };
}

const GREP_LINE = /^(.+?):(\d+)(?::\d+)?:\s?(.*)$/;

function searchBlockModel(name: string, result: string, baseDir: string | null): SearchBlockModel {
  // 2026-11-06：投影层把状态 text 块与路径 text 块 join 到了一起，
  // 「执行成功！」会被当成一个可点文件链接、计数还多 1。这里统一过滤。
  // `recovery` 仍保留原始 result（含状态行），「查看完整结果」不丢信息。
  const lines = searchPathLines(result);
  const isGlob = name === "glob" || /^find_files|list_files/.test(name);
  if (isGlob) {
    return { kind: "search", shape: "paths", files: [], paths: lines, baseDir, recovery: null };
  }
  const byPath = new Map<string, SearchMatch[]>();
  let hit = 0;
  for (const line of lines) {
    const m = GREP_LINE.exec(line);
    if (m === null || m[1] === undefined || m[2] === undefined) continue;
    const list = byPath.get(m[1]) ?? [];
    list.push({ line: Number(m[2]), text: m[3] ?? "" });
    byPath.set(m[1], list);
    hit += 1;
  }
  if (hit === 0) {
    // 解析不出 `path:line:text` → 当路径列表展示，完整原文留给 recovery。
    return { kind: "search", shape: "paths", files: [], paths: lines, baseDir, recovery: result };
  }
  return {
    kind: "search",
    shape: "matches",
    files: [...byPath.entries()].map(([path, matches]) => ({ path, matches })),
    paths: [],
    baseDir,
    recovery: hit < lines.length ? result : null,
  };
}

function webBlockModel(kindName: string, args: Record<string, unknown> | null, result: string): WebBlockModel {
  const isFetch = kindName === "webFetch" || /fetch|open|browse/.test(kindName);
  const url = field(args, "", ["url", "uri", "href"]) || null;
  let parsed: Record<string, unknown> | null = null;
  try {
    const t = result.trim();
    if (t.startsWith("{")) {
      const v: unknown = JSON.parse(t);
      if (v !== null && typeof v === "object" && !Array.isArray(v)) parsed = v as Record<string, unknown>;
    }
  } catch { /* 纯文本结果，走 markdown 解析 */ }

  const sources: WebSource[] = [];
  let answer: string | null = null;
  let body = result;
  let status: number | null = null;

  if (parsed !== null) {
    const rawSources = parsed["results"] ?? parsed["sources"] ?? parsed["organic"];
    if (Array.isArray(rawSources)) {
      for (const item of rawSources) {
        if (item === null || typeof item !== "object") continue;
        const o = item as Record<string, unknown>;
        const u = str(o["url"] ?? o["link"] ?? o["href"]);
        if (u === "" || !/^https?:\/\//i.test(u)) continue;
        sources.push({ url: u, title: str(o["title"] ?? o["name"]) || u, snippet: str(o["snippet"] ?? o["description"] ?? o["content"]) });
      }
    }
    answer = str(parsed["answer"] ?? parsed["summary"]) || null;
    const content = str(parsed["content"] ?? parsed["text"] ?? parsed["markdown"]);
    if (content !== "") body = content;
    const s = parsed["statusCode"] ?? parsed["status"];
    if (typeof s === "number") status = s;
  } else {
    const linkRe = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
    for (let m = linkRe.exec(result); m !== null; m = linkRe.exec(result)) {
      if (m[1] === undefined || m[2] === undefined) continue;
      sources.push({ url: m[2], title: m[1], snippet: "" });
    }
  }
  if (status === null) {
    const s = /\b(?:HTTP\/?[\d.]*\s+|status(?:Code)?\s*[:=]\s*)(\d{3})\b/i.exec(result);
    if (s !== null && s[1] !== undefined) status = Number(s[1]);
  }
  return {
    kind: "web",
    mode: isFetch ? "fetch" : "search",
    url,
    status,
    answer,
    sources,
    body,
    truncated: /truncated|省略|更多结果/i.test(result),
  };
}

function imageBlockModel(path: string | null, args: Record<string, unknown> | null, result: string): ImageBlockModel {
  const dataUrl = /(?:data:image\/[a-z+]+;base64,[a-z0-9+/=]+|https?:\/\/\S+\.(?:png|jpe?g|gif|webp|bmp|svg))/i.exec(result);
  const pathTag = /<path>([\s\S]*?)<\/path>/i.exec(result);
  const width = args?.["width"];
  const height = args?.["height"];
  const bytes = args?.["bytes"] ?? args?.["size"];
  return {
    kind: "image",
    path: path ?? (pathTag?.[1]?.trim() ?? null),
    src: dataUrl?.[0] ?? null,
    width: typeof width === "number" ? width : null,
    height: typeof height === "number" ? height : null,
    bytes: typeof bytes === "number" ? bytes : null,
    note: dataUrl === null
      ? "图片内容由工具结果携带，当前投影只保留文本块；点击路径可在右侧分屏查看原图。"
      : "",
  };
}

const FIELD_LABELS: Record<string, string> = {
  name: "名称", title: "标题", description: "说明", path: "路径", url: "地址",
  query: "查询", pattern: "模式", status: "状态", language: "语言", mode: "模式",
  task: "任务", prompt: "提示", objective: "目标", question: "问题", cwd: "工作目录",
  timeout: "超时", limit: "上限", sessionId: "会话", callId: "调用",
};

function fieldsOf(obj: Record<string, unknown> | null, limit: number): DetailField[] {
  if (obj === null) return [];
  const out: DetailField[] = [];
  for (const [key, value] of Object.entries(obj)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "object") continue;
    const s = String(value);
    if (s === "" || s.length > 300) continue;
    out.push({ label: FIELD_LABELS[key] ?? key, value: s });
    if (out.length >= limit) break;
  }
  return out;
}

function todosOf(args: Record<string, unknown> | null): TodoItem[] {
  const raw = args?.["todos"] ?? args?.["items"] ?? args?.["tasks"];
  if (!Array.isArray(raw)) return [];
  const out: TodoItem[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const content = str(o["content"] ?? o["text"] ?? o["title"]);
    if (content === "") continue;
    const s = str(o["status"] ?? o["state"]).toLowerCase();
    const status: TodoItem["status"] = /done|complete|完成|已/.test(s) ? "done"
      : /active|progress|running|进行/.test(s) ? "active" : "pending";
    out.push({ content, status });
  }
  return out;
}

function detailsBlockModel(
  args: Record<string, unknown> | null,
  result: string,
  title: string | null,
): DetailsBlockModel {
  const todos = todosOf(args);
  const resultObj = (() => {
    try {
      const t = result.trim();
      if (!t.startsWith("{")) return null;
      const v: unknown = JSON.parse(t);
      return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
    } catch { return null; }
  })();
  const fields = [...fieldsOf(args, 8), ...fieldsOf(resultObj, 4)].slice(0, 10);
  let expandedSummary: string | null = null;
  if (todos.length > 0) {
    const done = todos.filter((t) => t.status === "done").length;
    const active = todos.find((t) => t.status === "active");
    // DSH todo-row / plan-summary：`{done}/{total} 已完成 · 首个进行中任务`。
    expandedSummary = `${done}/${todos.length} 已完成${active ? ` · ${active.content}` : ""}`;
  }
  return {
    kind: "details",
    title,
    fields,
    todos,
    note: resultObj === null && result.trim() !== "" ? result : null,
    expandedSummary,
  };
}

function askBlockModel(args: Record<string, unknown> | null, result: string): AskBlockModel {
  const raw = args?.["questions"] ?? args?.["items"];
  const questions: AskQuestion[] = [];
  let answers: Record<string, unknown> | null = null;
  try {
    const t = result.trim();
    if (t.startsWith("{")) {
      const v: unknown = JSON.parse(t);
      if (v !== null && typeof v === "object" && !Array.isArray(v)) {
        const o = v as Record<string, unknown>;
        const a = o["answers"] ?? o;
        answers = a !== null && typeof a === "object" && !Array.isArray(a) ? a as Record<string, unknown> : null;
      }
    }
  } catch { /* 文本答案 */ }
  if (Array.isArray(raw)) {
    raw.forEach((item, i) => {
      const id = `q${i}`;
      if (typeof item === "string") {
        questions.push({ id, question: item, options: [], answer: answers?.[id] === undefined ? null : String(answers[id]) });
        return;
      }
      if (item === null || typeof item !== "object") return;
      const o = item as Record<string, unknown>;
      const q = str(o["question"] ?? o["text"] ?? o["prompt"]);
      if (q === "") return;
      const opts = Array.isArray(o["options"]) ? o["options"].map((x) => typeof x === "string" ? x : str((x as Record<string, unknown>)?.["label"])).filter(Boolean) : [];
      const answer = answers?.[id] ?? answers?.[str(o["id"])] ?? answers?.[q];
      questions.push({ id, question: q, options: opts, answer: answer === undefined ? null : String(answer) });
    });
  }
  if (questions.length === 0) {
    const single = str(args?.["question"] ?? args?.["prompt"] ?? args?.["message"]);
    if (single !== "") questions.push({ id: "q0", question: single, options: [], answer: null });
  }
  const answered = questions.some((q) => q.answer !== null) || /已回答|answered/i.test(result);
  return {
    kind: "ask",
    questions,
    answered,
    verdict: answered ? "已收到回答" : "等待你的操作",
  };
}

/**
 * 主入口：把一个工具调用映射成且仅映射成一类展示卡片。
 * 顺序严格对齐 DSH `ToolRow.tsx:216`，保证同名工具在两边落在同一种卡片上。
 */
export function blockModelOf(tool: ToolCallNode): ExecBlockModel {
  const name = tool.name.trim().toLowerCase();
  const category = activityOf(tool.name);
  const args = parseArgs(tool.argsRaw);
  const result = stripSentinel(tool.resultText);
  const error = tool.phase === "error";
  const file = fileTargetOf(tool.argsRaw);
  const path = file?.path ?? null;

  // 1. askQuestion
  if (category === "questions" || name.includes("ask_user_question") || name.includes("request_user_input")) {
    return askBlockModel(args, result);
  }
  // 2. terminal
  if (category === "commands") return terminalBlock(tool, args, result, error);
  // 3. diff
  if (category === "write" || category === "edit") {
    const diffText = looksLikeDiff(result) ? result : diffFromArgs(tool.argsRaw);
    if (diffText !== "") {
      return {
        kind: "diff",
        path,
        lang: languageForPath(path),
        text: diffText,
        errorOutput: error && !looksLikeDiff(result) && result !== "" ? result : null,
        error,
      };
    }
  }
  // 4. read
  if (category === "read" && result.trim() !== "") return readBlockModel(path, result);
  // 5. image
  if (category === "readImage") return imageBlockModel(path, args, result);
  // 6. search
  if (category === "search") return searchBlockModel(name, result, searchBaseDirOf(args, tool.argsRaw));
  // 7. web
  if (category === "webSearch" || category === "webFetch") {
    return webBlockModel(category, args, result);
  }
  // 8. code（run_code 等）
  if (category === "code") {
    return {
      kind: "code",
      code: field(args, tool.argsRaw, ["code", "script", "input", "command"]),
      lang: field(args, "", ["language", "lang"]) || "typescript",
      output: result,
      error,
    };
  }
  // 9. details（计划 / 子任务 / 上下文 / 其它结构化结果）
  if (category === "plan" || category === "subagents" || category === "context"
    || todosOf(args).length > 0) {
    return detailsBlockModel(args, result, category === "plan" ? "计划" : null);
  }
  // 10. 兜底 IO（DSH ioCard）
  const input = prettyArgs(tool.argsRaw);
  return {
    kind: "io",
    input: input === "" || input === "{}" ? "(无参数)" : input,
    output: result,
    inputLabel: "输入",
    outputLabel: error ? "错误输出" : "输出",
    error,
  };
}
