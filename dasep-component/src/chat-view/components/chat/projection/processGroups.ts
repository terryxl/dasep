/**
 * processGroups —— 「过程分组」纯函数（P1-A）。
 *
 * 对齐 vendor `ui-chat/src/client/conversation-nodes/process-groups.ts` +
 * `process-activity.ts`（详见 docs/dasep/model-output-presentation-gap.zh.md §1.3/§1.4）。
 *
 * 输入是投影轮（TurnProjection.nodes），输出是 ProcessGroup[]：
 *  - **按 step 分组（2026-11-04）**：每个带正文/思考的 assistant 步骤开一个「第 N 步」组
 *    （N = DSH data.step，一次模型调用 = 一组），本次调用派发的工具跟在组内 ——
 *    「思考 → 行动」天然成对；最终回复只贡献 reasoning（正文由消息气泡表达）；
 *  - **不拆组**：工具类别变化 —— 同一步内连续 read/grep/read 属同组，组头汇总「读取 3 次」；
 *  - **推理归组**：assistant 步骤的 reasoning 作为组内 `reasoning` 成员进入本步组；
 *  - **摘要**：按工具类别计数，取前三（次数降序、同数按首次出现），如「读取 3 次、搜索 1 次」；
 *  - **同 callId 只计一次**：投影节点本身每条 tool/call 一个节点（无 preparing/start/result 三阶段
 *    重复），天然满足；
 *  - **实时标题**：未结束组（含 running 工具）给出「正在读取 foo.ts」；150ms 最短标题保留在
 *    视图层（ToolGroup），本模块只算「当前标题」。
 *
 * 纯函数约束：零 runtime import（仅 import type），可用 node --test 直接单测
 * （tests/process-groups.test.ts）。
 */

import type {
  AssistantStepNode,
  CompactionNode,
  ToolCallNode,
  TurnProjection,
} from "./chatProjection";

/** 工具类别（简化自 DSH 的 14 类，收敛到我们实际工具集）。 */
export type ToolCategory =
  | "read"
  | "search"
  | "write"
  | "edit"
  | "command"
  | "web"
  | "subagent"
  | "plan"
  | "question"
  | "other";

/** 类别 → 中文动词（组头摘要与实时标题共用）。 */
export const CATEGORY_LABEL: Record<ToolCategory, string> = {
  read: "读取",
  search: "搜索",
  write: "写入",
  edit: "编辑",
  command: "命令",
  web: "网页",
  subagent: "子任务",
  plan: "计划",
  question: "提问",
  other: "工具",
};

/** 类别 → 实时标题动词（「正在{verb} {摘要}」）。 */
const CATEGORY_VERB: Record<ToolCategory, string> = {
  read: "读取",
  search: "搜索",
  write: "写入",
  edit: "编辑",
  command: "执行命令",
  web: "访问",
  subagent: "派发子任务",
  plan: "规划",
  question: "提问",
  other: "调用",
};

/** 组内成员：工具调用 / 推理 / 中间回复 / 轮内压缩步骤。 */
export type ProcessMember =
  | { kind: "tool"; tool: ToolCallNode }
  | { kind: "reasoning"; node: AssistantStepNode }
  | { kind: "reply"; node: AssistantStepNode }
  | { kind: "compaction"; node: CompactionNode };

/** 类别计数（次数降序；同数按首次出现顺序，由构建器保证）。 */
export interface CategoryCount {
  category: ToolCategory;
  count: number;
}

export interface ProcessGroup {
  /** 稳定 key（组首成员 key）；渲染层用它保持折叠状态跨模式/跨渲染不重挂载。 */
  key: string;
  members: ProcessMember[];
  /**
   * DSH 步骤号（2026-11-04 按 step 分组）：组首是 assistant 步骤节点时 = 其 data.step
   * （≥1），渲染层组头显示「第 N 步 · 读取 1 次」；组首是工具（首个 assistant 节点之前的
   * 前置工具，罕见）时为 null，组头退回纯计数摘要。
   */
  stepNo: number | null;
  /** 活动摘要：「读取 3 次、搜索 1 次、命令 1 次」（前三）。 */
  summary: string;
  /** 类别计数（已排序）。 */
  counts: CategoryCount[];
  /** 组内工具调用总数（含 running/interrupted）。 */
  toolCount: number;
  /** 组内是否仍有 running 工具（决定「未结束组」实时标题与默认展开）。 */
  active: boolean;
  /** 实时标题（active 时）：「正在读取 foo.ts」；其余为 null。 */
  liveTitle: string | null;
}

/* ── 工具名 → 类别 ───────────────────────────────────────────────────────────────
 * 精确/前缀匹配，顺序敏感（subagent_ 前缀要小心与 read 等区分：工具名完整匹配优先，
 * 再按前缀）。归类尽力而为：认不出的落 other，绝不让展示崩。
 * ----------------------------------------------------------------------------- */

const NAME_EXACT: Record<string, ToolCategory> = {
  // read 族
  read: "read",
  read_file: "read",
  view: "read",
  cat: "read",
  glob: "read",
  grep: "read",
  find: "read",
  list: "read",
  ls: "read",
  "directory-list": "read",
  "file-search": "read",
  "code-search": "read",
  // write 族
  write: "write",
  write_file: "write",
  create: "write",
  append: "write",
  overwrite: "write",
  "create-file": "write",
  // edit 族
  edit: "edit",
  "str_replace_editor": "edit",
  "apply_patch": "edit",
  patch: "edit",
  "edit-file": "edit",
  // command 族
  exec_command: "command",
  bash: "command",
  pwsh: "command",
  powershell: "command",
  shell: "command",
  terminal: "command",
  run: "command",
  "run_code": "command",
  // web 族
  web_search: "web",
  web_fetch: "web",
  fetch: "web",
  http: "web",
  browse: "web",
  url: "web",
  // subagent 族
  subagent: "subagent",
  agent: "subagent",
  delegate: "subagent",
  spawn: "subagent",
  task: "subagent",
  // plan 族
  plan: "plan",
  "plan-apply": "plan",
  // question 族
  ask_user: "question",
  ask: "question",
  question: "question",
  prompt_user: "question",
  "ask_human": "question",
};

const NAME_PREFIX: Array<{ prefix: string; category: ToolCategory }> = [
  { prefix: "subagent_", category: "subagent" },
  { prefix: "terminal_", category: "command" },
  { prefix: "web_", category: "web" },
  { prefix: "file_", category: "read" },
  { prefix: "code_", category: "read" },
  { prefix: "read_", category: "read" },
  { prefix: "search", category: "search" },
  { prefix: "query", category: "search" },
];

/** 工具名 → 类别（归一化小写）。 */
export function toolCategory(name: string): ToolCategory {
  const n = name.trim().toLowerCase();
  if (n === "") return "other";
  const exact = NAME_EXACT[n];
  if (exact !== undefined) return exact;
  for (const { prefix, category } of NAME_PREFIX) {
    if (n.startsWith(prefix)) return category;
  }
  return "other";
}

/* ── 参数 → 人话摘要（DSH §1.5 字段优先级，160 字素簇截断在视图层做） ────────── */

const SUMMARY_FIELD_ORDER: readonly string[] = [
  "title",
  "header",
  "description",
  "objective",
  "task",
  "task_name",
  "name",
  "question",
  "questions",
  "prompt",
  "message",
  "command",
  "cmd",
  "queries",
  "query",
  "pattern",
  "url",
  "uri",
  "file_path",
  "path",
  "target",
  "action",
  "status",
];

/** 从 argsRaw（JSON 字符串）按字段优先级取第一个非空值（对象/数组 JSON.stringify）。 */
export function summarizeToolArgs(argsRaw: string): string {
  let parsed: unknown = null;
  try {
    const t = argsRaw.trim();
    if (t) parsed = JSON.parse(t);
  } catch {
    parsed = null;
  }
  if (parsed !== null && typeof parsed === "object") {
    const obj = Array.isArray(parsed) ? (parsed[0] as unknown) : parsed;
    if (obj !== null && typeof obj === "object") {
      const rec = obj as Record<string, unknown>;
      for (const field of SUMMARY_FIELD_ORDER) {
        const v = rec[field];
        if (v === undefined || v === null) continue;
        const s = typeof v === "string" ? v : safeStringify(v);
        const merged = s.replace(/\s+/g, " ").trim();
        if (merged) return merged;
      }
    }
  }
  // 非对象参数（纯文本）才回退原文；**参数是 JSON 但取不出人话字段时返回空**，
  // 绝不能把 `[{...}]` 这种结构原样塞进「思考执行 · 共用时 … · xxx」的头行
  // （2026-11-18 用户截图：头行显示了一整段 JSON）。
  if (parsed !== null) return "";
  const raw = argsRaw.trim().replace(/\s+/g, " ");
  if (raw.startsWith("{") || raw.startsWith("[")) return "";
  return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/* ── 分组构建 ─────────────────────────────────────────────────────────────────── */

function pushCount(counts: Map<ToolCategory, number>, c: ToolCategory): void {
  counts.set(c, (counts.get(c) ?? 0) + 1);
}

/** 组内最后一个 running 工具的实时标题。 */
function liveTitleOf(members: readonly ProcessMember[]): string | null {
  for (let i = members.length - 1; i >= 0; i--) {
    const m = members[i];
    if (m.kind === "tool" && m.tool.phase === "running") {
      const cat = toolCategory(m.tool.name);
      const summary = summarizeToolArgs(m.tool.argsRaw);
      const what = summary ? ` ${summary}` : "";
      return `正在${CATEGORY_VERB[cat]}${what}`;
    }
    // 中间回复 / 推理后的新工具从后往前找第一个 running 即可。
  }
  return null;
}

/** 汇总类别计数 → 文案（前三，次数降序、同数按首现）。 */
function summarizeCounts(counts: readonly CategoryCount[]): string {
  const top = counts.slice(0, 3);
  return top.map((c) => `${CATEGORY_LABEL[c.category]} ${c.count} 次`).join("、");
}

/**
 * 把一个投影轮的节点折叠成过程组。
 *
 * 规则补充：**轮内最后一条带正文且未派发工具调用的 assistant-step = 最终答复**，其正文由
 * 消息气泡表达、不进过程组（2026-11-07 用户定版：气泡已有全文，执行块里再留一行是重复）；
 * 但其 reasoning 仍作为 reasoning 成员进组（推理模型的思考挂在最终回复节点上，不能丢）；
 * 其前面的中间输出（正文 + 后跟工具）全部保留在过程区、完成后折叠成卡片。
 *
 * @param turn - 投影轮（含 nodes 与 status）。
 * @returns 过程组数组（无任何过程成员的轮返回 []）。
 */
export function groupTurn(turn: TurnProjection): ProcessGroup[] {
  const groups: ProcessGroup[] = [];
  let current: {
    members: ProcessMember[];
    counts: Map<ToolCategory, number>;
    toolCount: number;
    active: boolean;
  } | null = null;

  // 最终答复定位（2026-11-07 定版）：轮内**最后一条带正文且没有派发工具调用**的
  // assistant-step = 最终答复。它的正文由消息气泡表达、过程区不再留一行「模型回复」
  // （用户实报：气泡已有全文，执行块里再留一张卡片是重复，要求去掉）；
  // 它的 reasoning 仍独立成组保留（推理模型的思考挂在最终回复节点上，不能丢）。
  // 判据带 hasToolCalls：最后一段仍带工具调用 = 中间输出/被中断的轮，此时不做排除，
  // 避免把中间输出误当最终答复吞掉。中间输出（含其正文）全部留在过程区。
  let finalReplySeq: number | null = null;
  for (let i = turn.nodes.length - 1; i >= 0; i--) {
    const n = turn.nodes[i];
    if (n.kind === "assistant-step" && n.text.trim().length > 0) {
      if (!n.hasToolCalls) finalReplySeq = n.seq;
      break;
    }
  }

  const flush = (): void => {
    if (!current) return;
    if (current.members.length === 0) return;
    const countsArr: CategoryCount[] = [...current.counts.entries()]
      .map(([category, count]) => ({ category, count }))
      .sort((a, b) => b.count - a.count);
    const first = current.members[0];
    // 步号取组首 assistant 节点的 DSH step（组首只可能是 assistant——每个带正文/思考的
    // assistant 步骤都先 flush 再起组；组首是工具 = 前置工具组，无步号）。
    const stepNo = first.kind !== "tool" && first.node.step >= 1 ? first.node.step : null;
    groups.push({
      key: `${turn.key}:g${groups.length}:${first.kind === "tool" ? first.tool.seq : first.node.seq}`,
      members: current.members,
      stepNo,
      summary: summarizeCounts(countsArr),
      counts: countsArr,
      toolCount: current.toolCount,
      active: current.active,
      liveTitle: current.active ? liveTitleOf(current.members) : null,
    });
    current = null;
  };

  const ensureGroup = () => {
    if (!current) {
      current = { members: [], counts: new Map(), toolCount: 0, active: false };
    }
    return current;
  };

  for (const node of turn.nodes) {
    if (finalReplySeq !== null && node.kind === "assistant-step" && node.seq === finalReplySeq) {
      // 最终答复：正文交给气泡（不重复展示），但 reasoning 独立成「第 N 步」组——
      // 推理模型的思考挂在最终回复节点上，整节点跳过会把「思考过程」一起丢掉
      // （纯文本轮唯一的过程内容就是它，展开后空块即此因）。
      if (node.reasoning.trim().length > 0) {
        flush();
        const g = ensureGroup();
        g.members.push({ kind: "reasoning", node });
      }
      continue;
    }
    switch (node.kind) {
      case "user":
        // 用户消息由消息气泡表达：作为拆组边界（组边界由回复/用户消息打断），不进过程组。
        flush();
        break;
      case "assistant-step": {
        // 2026-11-04 按 step 分组：每个带正文/思考的 assistant 步骤都开新组（一次模型
        // 调用 = 一组，组号取 DSH step 号），组内跟本次调用派发的工具——「思考 → 行动」
        // 天然成对。此前只有带正文才拆组，纯思考步骤会并进上一步的工具组。
        const hasText = node.text.trim().length > 0;
        const hasReasoning = node.reasoning.trim().length > 0;
        if (!hasText && !hasReasoning) break;
        flush();
        const g = ensureGroup();
        // 2026-11-04 用户纠错：中间步骤若思考与正文兼有，两行都出——
        // 「思考过程」（reasoning）+「中间输出」（text，正文）；此前只 push reply，
        // reasoning 被丢掉（渲染层又错取 reasoning 顶替正文 → 红框表格不显示）。
        if (hasReasoning) g.members.push({ kind: "reasoning", node });
        if (hasText) g.members.push({ kind: "reply", node });
        break;
      }
      case "compaction": {
        // 自动压缩是这一轮的前置步骤：独立成组（不与随后的思考/工具混在一组），
        // 按 seq 位置自然落在执行块最前面。
        flush();
        const g = ensureGroup();
        g.members.push({ kind: "compaction", node });
        break;
      }
      case "tool-call": {
        const g = ensureGroup();
        g.members.push({ kind: "tool", tool: node });
        g.toolCount += 1;
        pushCount(g.counts, toolCategory(node.name));
        if (node.phase === "running") g.active = true;
        break;
      }
      default:
        break;
    }
  }
  flush();
  return groups;
}

/** 便捷：一组内所有工具节点（供渲染层计数 / 首行预览）。 */
export function toolsOf(group: ProcessGroup): ToolCallNode[] {
  const out: ToolCallNode[] = [];
  for (const m of group.members) {
    if (m.kind === "tool") out.push(m.tool);
  }
  return out;
}
