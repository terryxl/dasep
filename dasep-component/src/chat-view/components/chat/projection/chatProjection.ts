/**
 * chatProjection —— 「事件 → 轮次节点树」纯函数投影层（P0-A）。
 *
 * 职责：把 DSH 会话事件流（follow snapshot records / 增量事件 / page 翻页）折叠成
 * 渲染层可直接消费的轮次结构：`TurnProjection[]`，每轮含有序 `ChatNode[]`
 * （用户消息 / assistant 步骤 / 工具调用）。取代 useTurns 的「messages + chain 靠
 * user.seq 找锚点对齐」——投影只吃事件本身，turn/step 归属全部来自事件的
 * turn/start / turn/end / data.turn / data.step 字段（DSH 事件契约），无猜测。
 *
 * 设计对齐 vendor `ui-chat/src/client/conversation-nodes/`：
 *  - 轮次边界 = turn/start…turn/end（含数据字段），不再从消息序列推导；
 *  - 工具调用 = tool/call（phase:running）+ tool/result 按 callId 配对（done/error）；
 *  - 轮关闭仍无结果的工具 → 合成 interrupted（对齐 vendor tool.ts 的中断语义，
 *    UI 不再「永远转圈」）；
 *  - assistant/message 只有正文/思考非空才投影（纯 tool-call 块的步骤由 tool/call
 *    事件自己表达）；
 *  - surfaceOp=replace（compact 折叠）在投影内过滤节点区间；
 *  - 事件 append-only ⇒ 每轮一个「复用签名」（status|节点数|末事件 seq|段长|replace 代数），
 *    签名不变的轮直接复用上次对象（引用稳定 → ExecutionBlock/卡片 React.memo 生效，
 *    流式时只有活跃轮重渲染）。
 *
 * 纯函数约束：本模块**零 runtime import**（仅 `import type`），不依赖 React / dasep-common
 * 运行时 —— 可直接用 `node --test` 单测（tests/chat-projection.test.ts）。
 *
 * 已知边界（刻意不做，见 docs/dasep/model-output-presentation-gap.zh.md）：
 *  - 实时 assistant 流块（assistant-stream 瞬态帧）不进投影 —— 它们不是持久事件；
 *    流式正文/思考由 useChatSession 的 streamRef 继续负责，渲染层叠加。
 *  - tool-call-delta 的 preparing 阶段同理不进投影（P0-B 渲染层从流式块推导）。
 *  - tool/ptc-dispatch 嵌套子调用暂不投影（我们的装配当前无 PTC run_code 场景）。
 */

import type { DshJsonValue } from "@dasep-ai/common";
import { describeModelError } from "../../../services/modelProfile.ts";

/** 原始 wire 事件 record（`{type, seq, time, data, surfaceOp?, ignorable?}`），投影唯一输入。 */
export type ProjectionEvent = Record<string, DshJsonValue>;

/* ── 轮次状态（turn/end 的 reason.kind 封闭映射，未知 kind 回落 completed） ── */
export type TurnStatus =
  | "running"
  | "completed"
  | "aborted"
  | "blocked"
  | "error"
  | "max-tokens"
  | "interrupted"
  | "forked";

/** 工具调用生命周期：running（已派发未回）→ done / error（有结果）；interrupted（轮关闭仍无结果）。 */
export type ToolPhase = "running" | "done" | "error" | "interrupted";

/** assistant/message 的 token 用量（DSH TokenUsage 的可空窄化；缺项为 null）。 */
export interface ProjectionUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
}

export interface ChatNodeBase {
  /** 稳定 key（`u:<seq>` / `a:<seq>` / `tc:<seq>`）。 */
  key: string;
  /** 锚 seq：渲染定位 / 引用跳转 / 轮内排序。 */
  seq: number;
  /** 事件时间（epoch ms）。 */
  at: number;
  /** DSH 轮次号（真实轮 ≥1；窗口截断兜底桶为 0）。 */
  turn: number;
  /** DSH 步骤号（user 节点无步骤 → 0）。 */
  step: number;
}

/** 用户可见消息（source.kind==='user'；注入上下文不投影）。 */
export interface UserNode extends ChatNodeBase {
  kind: "user";
  text: string;
}

/** 一次模型产出（assistant/message）：正文 / 思考 / 是否带工具调用 / 是否被中断。 */
export interface AssistantStepNode extends ChatNodeBase {
  kind: "assistant-step";
  /** 正文（text 块 join）。 */
  text: string;
  /** 思考（reasoning 块 join）。 */
  reasoning: string;
  /** 该步骤是否还发起了工具调用（渲染层区分「中间输出」与「最终答案」用）。 */
  hasToolCalls: boolean;
  /** DSH 中断收敛标记：turn 被取消时保留已送达前缀（interrupted: true）。 */
  interrupted: boolean;
  /** 该步骤 token 用量（事件未带为 null）。 */
  usage: ProjectionUsage | null;
}

/** 一次工具调用（tool/call + 可配对的 tool/result）。 */
export interface ToolCallNode extends ChatNodeBase {
  kind: "tool-call";
  callId: string;
  name: string;
  /** 模型原始参数 JSON 字符串（未解析，原样保留）。 */
  argsRaw: string;
  phase: ToolPhase;
  /** 结果正文（text 块 join）；未回结果为空串。 */
  resultText: string;
  resultAt: number | null;
  resultIsError: boolean;
  /** 失败 code（tool/result 的 error.code）；成功为 null。 */
  resultCode: string | null;
  /** 失败 reason 原文（error.reason）；成功为 null。 */
  resultReason: string | null;
}

/**
 * 轮内自动压缩步骤（2026-11-06「压缩放进模型执行块」）。
 *
 * 自动压缩由 `agent/pre-step` 在某一轮第一个 `step/start` 之前触发，DSH 的
 * `compaction/start` 带 `data.turn`，checkpoint 的 seq 也落在该轮 turn/start…turn/end
 * 之间 —— 它本来就是这一轮的一个执行步骤，不该在时间线上另起一条分隔线。
 * 投影把它作为轮内节点按 seq 插入，`groupTurn` 让它独立成组、渲染成执行块里的一行。
 */
export interface CompactionNode extends ChatNodeBase {
  kind: "compaction";
  /** 完整压缩摘要（与顶层 compactions 里的同源数据）。 */
  compaction: CompactionSummary;
}

export type ChatNode = UserNode | AssistantStepNode | ToolCallNode | CompactionNode;

/**
 * 本轮实际使用的模型（2026-11-06「每条回复的头后面加上使用的模型名」）。
 *
 * 真源 = `request/header` 事件的 `data.header.config.{provider,model}`，即每次 LLM
 * 请求发出时的真实配置。**不能用 `model/selection`**：实测同一段事件里 intern-s1 与
 * GLM-4.7-Flash 反复交替（各 agent / 工具各自的选择广播），不是用户当前模型。
 * 一轮可能没有 header（短轮 / 被截断的历史），此时继承最近一次已知值。
 */
export interface TurnModel {
  readonly provider: string;
  readonly model: string;
}

/**
 * 一次成功压缩的可见摘要（2026-11-06 定版「在哪里压缩就显示在哪里」；
 * 2026-11-07 修订：自动压缩只进执行块，时间线一律不画分隔线）。
 *
 * DSH 事件序列：`compaction/start`（带 `turn` 或 `sourceCommandId`）→
 * `compaction/summary`（摘要文本 + 被折叠 seq 列表 + 释放 token 数）→
 * `user/message`（`surfaceOp=replace` 给出被折叠区间 + `source.kind='compact-checkpoint'`）
 * → `compaction/end`。失败压缩只有 start/end + error，**不落 checkpoint**，因此不显示。
 *
 * 两类来源（唯一真源 `compaction/start.data.turn`）：
 *  - 数字 = **模型推理时自动压缩**（`agent/pre-step`，在本轮第一个 step 之前）→ 投成该轮的
 *    `CompactionNode`，只在模型执行块里显示成一步；
 *  - null = **轮外手动 /compact 命令**（带 `sourceCommandId`）→ 时间线分隔线，挂在压缩发生处。
 * `origin` 是来源判定的持久化结果；`turn` 只是「归属轮落点」，可能因翻页/窗口截断而为 null。
 * 渲染分流只认 `origin`，不认 `turn`（否则自动压缩会在窗口截断时被误画成分隔线）。
 * 每次成功压缩各留一条，旧 checkpoint 不因后续压缩的 replace 覆盖而被剔除。
 */
export interface CompactionSummary {
  /** checkpoint 事件 seq（= 被折叠前缀之后的位置，用于与轮次按 seq 交错排列）。 */
  readonly seq: number;
  /** checkpoint 事件时间（epoch ms）。 */
  readonly time: number;
  /** 压缩摘要正文（Markdown 文本）；无则 null（只显示「已压缩」占位）。 */
  readonly summary: string | null;
  /** 被折叠的消息条数（`data.shadowedSeqs.length`）；DSH 未上报为 null。 */
  readonly shadowedItemCount: number | null;
  /** 被折叠释放的 token 数（`data.shadowedTokenCount`）；DSH 未上报为 null。 */
  readonly shadowedTokenCount: number | null;
  /** 压缩 ID（`compaction/start` / checkpoint 的 `compactionId`）；缺则为 null。 */
  readonly compactionId: string | null;
  /** 被折叠历史区间（checkpoint 自带 `surfaceOp.replace`）——「压缩位置」已落库的坐标。 */
  readonly startSeq: number | null;
  readonly endSeq: number | null;
  /**
   * 压缩来源（渲染分流的唯一判据，2026-11-07）：
   *  - `"auto"` = 模型推理时自动压缩 → 只进执行块，对话时间线不画分隔线；
   *  - `"manual"` = 轮外手动 /compact 命令 → 时间线分隔线。
   * 真源 = `compaction/start.data.turn` 是否为数字；start 事件被翻页截断时，用
   * 「checkpoint 是否落在 running 轮内」兜底（真源自动压缩正是这种形状）。
   * ⚠️ 与 `turn` 解耦：`turn` 为 null 只说明「归属轮不在本次投影窗口」，不代表是手动压缩。
   */
  readonly origin: "auto" | "manual";
  /**
   * 压缩归属轮号（真源 = `compaction/start.data.turn`）：
   *  - 数字 = **执行中自动压缩**，发生在该轮第一个 `step/start` 之前；
   *  - null = 轮外手动 /compact 命令，**或**归属轮被翻页/窗口截断（看 `origin` 区分）。
   * 实锤 session-69d39af5：seq 902 `turn:null`（手动），seq 1149 `turn:14`（自动，
   * checkpoint 1153 落在 turn/start 1143 与 turn/end 1171 之间、step/start 1155 之前）。
   * 投影据此把轮内压缩挂成执行块节点；渲染分流请用 `origin`。
   */
  readonly turn: number | null;
}

export interface TurnProjection {
  /** DSH 轮次号（真实轮 ≥1；窗口截断兜底桶为 0）。 */
  turn: number;
  /** 稳定 key：真实轮 `t:<turn>`；窗口截断兜底桶 `t:pre:<seq>`。 */
  key: string;
  status: TurnStatus;
  /** turn/start 的 seq；pre 桶为触发其创建的事件 seq。 */
  startSeq: number | null;
  /** turn/end 的 seq；进行中为 null。 */
  endSeq: number | null;
  startAt: number | null;
  endAt: number | null;
  /** error 轮的用户可读原因（message + code）；其余轮为 null。 */
  endMessage: string | null;
  /** 轮内可见节点，按 seq 升序。 */
  nodes: ChatNode[];
  /** 本轮工具调用总数（含未完成）。 */
  toolCount: number;
  /**
   * 本轮 token 用量（**累计口径**，渲染层直接消费）。
   *
   * 为什么按轮累计而不是取某一步：一次 assistant/message 的 usage 是**该次请求**的原始上报
   * （vendor llm/assembler.ts `_usage = chunk.usage`，非累计）。一轮里每发起一次工具调用，
   * 模型都会带着全量上下文再请求一次 ⇒ 每次调用各计一份输入，只取末步会大幅低报
   * （实测同一轮 3 次调用 9.8k / 10.2k / 10.7k：末步 10.7k ≠ 累计 30.7k）。
   * 对齐 vendor `ui-trajectory` 的 `addUsage`（对同一节点的每个 usage chunk 累加）。
   *
   * **在投影层累加、而不是渲染层扫可见节点**：正文与思考皆空的纯 tool-call 步骤不投影成节点
   * （由 tool/call 事件表达），但它的 usage 是真实花掉的；放在这里才不会漏。
   *
   * 本轮无任何带 usage 的步骤时为 null（调用方据此隐藏用量展示）。
   */
  usage: ProjectionUsage | null;
  /** 本轮实际使用的模型；窗口内从未见过 request/header 时为 null（渲染层不显徽标）。 */
  model: TurnModel | null;
  /**
   * 复用签名（内部机制，渲染层勿依赖）：事件 append-only ⇒ 轮内容变化必然改变签名五元组。
   * prev 中签名相同的轮直接复用旧对象，保证引用稳定。
   */
  signature: string;
}

export interface ChatProjection {
  turns: TurnProjection[];
  /** 正在执行的轮在 turns 里的下标；全部已结束为 null。 */
  runningIndex: number | null;
  /**
   * 全部成功压缩（按 seq 升序，**不去重**）。主聊天按 `origin` 分流：manual → 时间线分隔线，
   * auto → 已在对应轮的 nodes 里投成 compaction 节点（执行块里的一步），时间线一律跳过。
   * 数字员工单聊/群聊没有执行块，两类都按 seq 交错渲染成分隔线。
   */
  compactions: CompactionSummary[];
}

/* ── DshJsonValue 窄化助手（与 useChatSession 同款，模块内私有保持零依赖） ── */

function asRecord(v: DshJsonValue | undefined | null): Record<string, DshJsonValue> | null {
  if (typeof v === "object" && v !== null && !Array.isArray(v)) {
    return v as Record<string, DshJsonValue>;
  }
  return null;
}
function asStr(v: DshJsonValue | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}
function asNum(v: DshJsonValue | undefined): number | undefined {
  return typeof v === "number" ? v : undefined;
}
function asArr(v: DshJsonValue | undefined): readonly DshJsonValue[] | null {
  return Array.isArray(v) ? v : null;
}

/** ContentBlock[] → 正文文本（text 块按序 join）。 */
function textOfContent(content: readonly DshJsonValue[]): string {
  const out: string[] = [];
  for (const block of content) {
    const b = asRecord(block);
    if (!b) continue;
    if (asStr(b.type) === "text" && typeof b.text === "string") out.push(b.text);
  }
  return out.join("\n");
}

/** ContentBlock[] → 思考文本（reasoning 块按序 join）。 */
function reasoningOfContent(content: readonly DshJsonValue[]): string {
  const out: string[] = [];
  for (const block of content) {
    const b = asRecord(block);
    if (!b) continue;
    if (asStr(b.type) === "reasoning" && typeof b.text === "string") out.push(b.text);
  }
  // intern-s1 会把工具调用的特殊 token 吐进 reasoning 块（见下），展示前统一清洗。
  return sanitizeInternS1ActionTags(out.join("\n"));
}

/**
 * 清洗 intern-s1 泄漏进正文/思考的工具调用特殊 token（2026-11-06 问题2）。
 *
 * 真源实锤（session-28a7b378 seq 18）：intern-s1 把工具调用以
 *   `<|action_start|><|plugin|>` + `{"name":"glob","parameters":{...}}` + `<|action_end|>`
 * 包在 **reasoning / text 块**里吐出来（不是 DSH 的 tool-call 块，也没有真实结果）。
 * 展示层把它转成一段 json 代码块：token 字面量消失、调用内容照常显示（不丢信息）。
 *
 * 只认这组**精确字面 token**，不做通用尖括号清洗 —— 代码示例里的 `<dependency>`、
 * Java 泛型 `List<String>`、`<think>` 等全部原样保留。未闭合的残留 token（流式半块）
 * 单独删掉，避免乱码上屏。与 useChatSession#sanitizeInternS1ActionTags 同口径
 * （两份实现，注释互指）。
 */
function sanitizeInternS1ActionTags(text: string): string {
  if (text.indexOf("<|") < 0) return text;
  let s = text.replace(
    /<\|action_start\|>\s*(?:<\|plugin\|>\s*)?([\s\S]*?)\s*<\|action_end\|>/g,
    (_all: string, body: string) => {
      const trimmed = body.trim();
      return trimmed === "" ? "\n" : `\n\n\`\`\`json\n${trimmed}\n\`\`\`\n\n`;
    },
  );
  // 未闭合 / 单独泄漏的 token：删掉字面量，其余文本一字不动。
  s = s.replace(/<\|(?:action_start|action_end|plugin)\|>/g, "");
  return s;
}

/**
 * 剥掉 assistant 正文**开头**的杂散 think/ref 标签（2026-11-06 问题4）。
 *
 * 真源实锤（session-9bcb88a5 seq 488/498）：intern-s1 会把 `</think>`（有时连同 `<ref>`）
 * 当正文块吐出来 —— seq 488 的 text 块整块只有 `</think>\n\n\n`，seq 498 的 16596 字正文
 * 开头是 `<ref>\n</think>\n\n以下是…`。只剥开头（反复剥，覆盖 `<ref>\n</think>` 组合），
 * 不碰正文中段（代码示例可能出现字面标签）；user 消息不清洗（`<quote>`/`<ref>` 是用户侧
 * 引用载体）。与 useChatSession#stripStrayAssistantTags 同口径（两份实现，注释互指）。
 */
function stripStrayAssistantTags(text: string): string {
  let s = text.replace(/^[\s]+/, "");
  for (;;) {
    const next = s.replace(/^<\/?(?:think|ref)>[\s]*/i, "");
    if (next === s) break;
    s = next;
  }
  return sanitizeInternS1ActionTags(s);
}

/** ContentBlock[] 是否含 tool-call 块（assistant 步骤「中间输出」判定）。 */
function hasToolCallBlock(content: readonly DshJsonValue[]): boolean {
  for (const block of content) {
    const b = asRecord(block);
    if (b && asStr(b.type) === "tool-call") return true;
  }
  return false;
}

/** data.usage → 可空窄化（缺项 / 非对象 → null）。 */
function usageOf(v: DshJsonValue | undefined): ProjectionUsage | null {
  const u = asRecord(v);
  if (!u) return null;
  const input = asNum(u.inputTokens);
  const output = asNum(u.outputTokens);
  if (input === undefined && output === undefined) return null;
  return {
    inputTokens: input ?? null,
    outputTokens: output ?? null,
    totalTokens: asNum(u.totalTokens) ?? null,
    reasoningTokens: asNum(u.reasoningTokens) ?? null,
  };
}

/**
 * 用量累加器（内部）：把一次请求的 usage 并入本轮累计。
 * 口径与理由见 {@link TurnProjection.usage}（累计，不是取末步）。
 *
 * 各项语义不同，不做「取最大 / 取非空」混合：
 *  - inputTokens → 计费口径的输入总量（每步各计一份）；
 *  - outputTokens → 各步新生成 token 之和；
 *  - totalTokens → 各步 input+output 之和；
 *  - reasoningTokens → 各步思考 token 之和（provider 未上报时保持 0）。
 * 缺失项按 0 计（不同 provider 上报字段不齐）。
 *
 * @param acc - 此前累计值（null = 尚未有步骤上报）。
 * @param u - 本次请求的用量。
 * @returns 并入后的累计值。
 */
function addUsage(acc: ProjectionUsage | null, u: ProjectionUsage): ProjectionUsage {
  return {
    inputTokens: (acc?.inputTokens ?? 0) + (u.inputTokens ?? 0),
    outputTokens: (acc?.outputTokens ?? 0) + (u.outputTokens ?? 0),
    totalTokens: (acc?.totalTokens ?? 0) + (u.totalTokens ?? 0),
    reasoningTokens: (acc?.reasoningTokens ?? 0) + (u.reasoningTokens ?? 0),
  };
}

/** reason.kind → TurnStatus（未知回落 completed：轮已闭合是事实，语义未知按正常处理）。 */
function statusOfReason(kind: string): TurnStatus {
  switch (kind) {
    case "aborted":
    case "blocked":
    case "error":
    case "max-tokens":
    case "interrupted":
    case "forked":
      return kind;
    default:
      return "completed";
  }
}

/* ── 折叠内部构建器 ── */

interface TurnBuilder {
  turn: number;
  key: string;
  status: TurnStatus;
  startSeq: number | null;
  endSeq: number | null;
  startAt: number | null;
  endAt: number | null;
  endMessage: string | null;
  nodes: ChatNode[];
  toolCount: number;
  /** 本轮累计用量（每次 assistant/message 上报即并入；含不投影成节点的纯 tool-call 步）。 */
  usage: ProjectionUsage | null;
  /** 本轮实际使用的模型（轮首继承 lastModel，轮内 request/header 覆盖）。 */
  model: TurnModel | null;
  /** 本轮最后一个已应用事件的 seq（复用签名组分）。 */
  lastSeq: number;
  /** 本轮事件段长（从轮首事件到末事件的事件条数；gap 补拉插队会使其变化）。 */
  segLen: number;
  /** 仍在 running 的工具节点（轮关闭时收敛为 interrupted）。 */
  runningTools: Set<ToolCallNode>;
}

function makeBuilder(turn: number, key: string, startSeq: number, startAt: number): TurnBuilder {
  return {
    turn,
    key,
    status: "running",
    startSeq,
    endSeq: null,
    startAt,
    endAt: null,
    endMessage: null,
    nodes: [],
    toolCount: 0,
    usage: null,
    model: null,
    lastSeq: startSeq,
    segLen: 0,
    runningTools: new Set(),
  };
}

/** 关闭一轮：置状态 + 收敛未完成工具为 interrupted。 */
function closeTurn(b: TurnBuilder, status: TurnStatus, endMessage: string | null): void {
  b.status = status;
  b.endMessage = endMessage;
  for (const tool of b.runningTools) {
    tool.phase = "interrupted";
    tool.resultIsError = true;
    tool.resultCode = "interrupted";
  }
  b.runningTools.clear();
}

/** turn/end 的 error 原因提取（message + code → 用户可读一行）。
 *  2026-11-05：message 常是「429: {"code":"1305","message":"…"}」原始 JSON 形态，
 *  直接拼上屏就是一坨 JSON（用户实报）—— 统一走 describeModelError：内嵌 JSON 的
 *  message / 已知错误模式直接给描述，解析不出给通用文案；code 不再拼进行内（技术细节）。 */
function endMessageOf(reason: Record<string, DshJsonValue> | null): string | null {
  const err = asRecord(reason?.error);
  if (!err) return null;
  const message = asStr(err.message);
  const code = asStr(err.code);
  if (!message && !code) return null;
  return describeModelError(message, code || null);
}

/**
 * 折叠事件流为轮次投影。
 *
 * @param events - 升序事件 record 数组（同一数组追加后重投影安全：见签名机制）。
 * @param prev - 上一次投影的 turns（按 key 匹配做对象复用；缺省不复用）。
 * @returns 轮次投影（进行中轮一定位于 turns 末尾，runningIndex 指向它）。
 */
export function projectChat(
  events: readonly ProjectionEvent[],
  prev?: readonly TurnProjection[],
): ChatProjection {
  const prevByKey = new Map<string, TurnProjection>();
  for (const t of prev ?? []) prevByKey.set(t.key, t);

  const replaceRanges: Array<{ start: number; end: number }> = [];
  const builders: TurnBuilder[] = [];
  /** `compaction/start.data.turn`：轮内自动压缩 = 轮号，轮外手动 /compact = null。
   *  按 compactionId 关联随后的 checkpoint，只用于确定「挂到哪个执行轮」；
   *  来源分流（auto/manual）见 checkpoint 分支的 `origin` 判定，窗口截断不影响它。 */
  const compactionTurnById = new Map<string, number | null>();
  let current: TurnBuilder | null = null;
  /** 压缩摘要块（checkpoint 事件投影；按 seq 升序，最后随 turns 一起返回）。 */
  const compactions: CompactionSummary[] = [];
  /** 最近一次 compaction/summary 缓存（按 compactionId 关联随后的 checkpoint）。 */
  let pendingSummary:
    | { compactionId: string; summary: string | null; shadowedItemCount: number | null; shadowedTokenCount: number | null }
    | null = null;
  /** 最近一次 request/header 见到的模型；新轮首继承它（短轮常常没有 header 事件）。 */
  let lastModel: TurnModel | null = null;
  /** callId → running 工具节点（跨轮兜底查找；正常同轮配对后即移除）。 */
  const openTools = new Map<string, ToolCallNode>();
  /** 工具节点 → 所属轮构建器（tool/result 回填时推进所属轮的段长，避免全表扫描）。 */
  const nodeOwner = new Map<ToolCallNode, TurnBuilder>();

  /** 当前无轮时按需创建「窗口截断兜底桶」（快照从轮中间开始的防御路径）。 */
  const ensureCurrent = (seq: number, time: number): TurnBuilder => {
    if (current) return current;
    const b = makeBuilder(0, `t:pre:${seq}`, seq, time);
    b.model = lastModel;
    builders.push(b);
    current = b;
    return b;
  };

  for (let i = 0; i < events.length; i++) {
    const rec = events[i];
    if (!rec || rec.ignorable === true) continue;
    const type = asStr(rec.type);
    const seq = asNum(rec.seq);
    if (!type || seq === undefined) continue;
    const time = asNum(rec.time) ?? 0;
    const data = asRecord(rec.data);
    if (!data) continue;

    // surfaceOp=replace：**只记录「用户主动删除」载体**的区间（source.kind='dasep-message-delete'），
    // 折叠完统一过滤节点。压缩 checkpoint 的 replace 只是「被折叠历史」的坐标，
    // 不再折投影节点、也不用于剔除旧 checkpoint（2026-11-06 定版）：每次成功压缩
    // 都要留一条自己的痕迹，位置由 checkpoint.seq / 归属 turn 决定。
    const op = asRecord(rec.surfaceOp);
    if (op && asStr(op.op) === "replace") {
      const start = asNum(op.startSeq);
      const end = asNum(op.endSeq);
      if (start !== undefined && end !== undefined) {
        const kind = asStr(asRecord(asRecord(data.source))?.kind);
        if (kind === "dasep-message-delete") replaceRanges.push({ start, end });
      }
    }

    switch (type) {
      case "turn/start": {
        // 前一轮仍开放：真实轮（有 turn/start 无 turn/end，崩溃截断）→ 合成 interrupted；
        // 窗口截断兜底桶（turn 0，其 turn/end 在窗口之外已丢失）→ 有未完成工具才按
        // interrupted，否则按 completed（历史截断不是中断）。
        if (current && current.status === "running") {
          if (current.turn === 0) {
            closeTurn(current, current.runningTools.size > 0 ? "interrupted" : "completed", null);
          } else {
            closeTurn(current, "interrupted", null);
          }
        }
        const turnNo = asNum(data.turn) ?? builders.length + 1;
        current = makeBuilder(turnNo, `t:${turnNo}`, seq, time);
        // 新轮先继承最近一次已知模型；轮内若来了 request/header 会覆盖成当时真实配置。
        current.model = lastModel;
        builders.push(current);
        break;
      }
      case "turn/end": {
        if (!current) break; // 整轮都在更早的未加载页：忽略
        const reason = asRecord(data.reason);
        const status = statusOfReason(asStr(reason?.kind) ?? "completed");
        current.endSeq = seq;
        current.endAt = time;
        current.segLen += 1;
        current.lastSeq = seq;
        // endMessage 落盘口径（2026-11-06）：不只 error 轮才取原因。
        // 流被切断 / max-tokens 截断时，host 也可能在 reason.error 里带诊断
        // （供应商 429 / 网络 / 上下文原文）——这些原因如果只在前端 useState
        // 里一闪，刷新/翻页后「（已中断）」后面就是空的。凡是 reason.error 非空
        // 就提出来，让事件回放后还能在消息原地显示。
        const endMsg = endMessageOf(reason);
        closeTurn(current, status, endMsg);
        current = null;
        break;
      }
      case "user/message": {
        // 压缩 checkpoint：user/message + surfaceOp=replace + source.kind=compact-checkpoint。
        // 每次**成功**压缩必有一个（失败压缩只有 start/end + error，不落 checkpoint）。
        const source = asRecord(data.source);
        const op = asRecord(rec.surfaceOp);
        if (op && asStr(op.op) === "replace" && asStr(source?.kind) === "compact-checkpoint") {
          const cid = asStr(source?.compactionId) ?? null;
          const ps = cid !== null && pendingSummary?.compactionId === cid ? pendingSummary : null;
          // 来源判定（2026-11-07：与归属轮落点解耦，避免窗口截断时自动压缩回落成分隔线）。
          // 判据优先级：
          //  ① checkpoint.source.sourceCommandId 非空 = 手动 /compact 命令（最硬真源，
          //     就在 checkpoint 自身，不依赖 start 事件是否被翻页截断；真源 904 有、1153 无）；
          //  ② 否则看 compaction/start.data.turn：数字 = 自动，显式 null = 手动；
          //  ③ start 事件被截断时，用「checkpoint 落在 running 轮内」兜底（真源自动压缩形状）。
          // 注意用 has() 区分「显式 turn=null」与「没有 start 事件」。
          const openTurn = current !== null && current.status === "running" && current.turn > 0
            ? current.turn
            : null;
          const hasStart = cid !== null && compactionTurnById.has(cid);
          const declaredTurn = hasStart ? compactionTurnById.get(cid) ?? null : null;
          const hasCommandId = asStr(source?.sourceCommandId) !== undefined;
          const origin: "auto" | "manual" = hasCommandId
            ? "manual"
            : hasStart
              ? (declaredTurn !== null ? "auto" : "manual")
              : (openTurn !== null ? "auto" : "manual");
          // 归属轮落点：只有「声明轮号 == 当前 running 轮」（或 start 被截断后回落到当前轮）
          // 才记数字；窗口截断时为 null，但 origin 不变，渲染层据此仍不画时间线分隔线。
          const turn = origin === "auto" && openTurn !== null
            && (declaredTurn === null || declaredTurn === openTurn)
            ? openTurn
            : null;
          const summary: CompactionSummary = {
            seq,
            time,
            summary: ps?.summary ?? null,
            shadowedItemCount: ps?.shadowedItemCount ?? null,
            shadowedTokenCount: ps?.shadowedTokenCount ?? null,
            compactionId: cid,
            startSeq: asNum(op.startSeq) ?? null,
            endSeq: asNum(op.endSeq) ?? null,
            origin,
            turn,
          };
          compactions.push(summary);
          // 自动压缩一律留执行块里的一行步骤：归属轮在窗口内挂该轮；窗口截断时挂当前
          // 可见轮，绝不因为 turn=null 就从界面上消失、也绝不回落到时间线分隔线。
          if (origin === "auto" && current !== null) {
            const host = current;
            host.nodes.push({
              kind: "compaction",
              key: `cp:${seq}`,
              seq,
              at: time,
              turn: turn ?? host.turn,
              step: 0,
              compaction: summary,
            });
            host.segLen += 1;
            host.lastSeq = seq;
          }
          // 不投影成用户消息；手动压缩由渲染层按 seq 在压缩发生处挂分隔线。
          break;
        }
        // 注入上下文（source.kind !== 'user'）与折叠前缀不投影（与消息层口径一致）。
        if (asStr(source?.kind) !== "user") break;
        const text = textOfContent(asArr(data.content) ?? []);
        if (!text) break;
        const b = ensureCurrent(seq, time);
        b.nodes.push({ kind: "user", key: `u:${seq}`, seq, at: time, turn: b.turn, step: 0, text });
        b.segLen += 1;
        b.lastSeq = seq;
        break;
      }
      case "assistant/message": {
        const msg = asRecord(data.message);
        const content = (msg && asArr(msg.content)) ?? [];
        // 正文剥掉开头杂散的 </think>/<ref> 标签（模型把标签当正文吐，2026-11-06 问题4；
        // 见 stripStrayAssistantTags 注释）。剥完为空 → 走下方「无信息不投影」分支
        // （如 seq 488 整块只有 </think>，只剩 reasoning 时仍投影为思考步骤）。
        const text = stripStrayAssistantTags(textOfContent(content));
        const reasoning = reasoningOfContent(content);
        const usage = usageOf(data.usage);
        // 完全无信息（正文/思考皆空且无 usage）→ 不投影、不建轮（保持原语义：空步骤不是轮的开端）。
        if (!text && !reasoning && !usage) break;
        const b = ensureCurrent(seq, time);
        // 先并入用量，再判可见性：纯 tool-call 步骤不投影成节点（由 tool/call 事件表达），
        // 但它的 usage 是真实花掉的，漏掉会让本轮累计偏低（非推理模型尤其明显）。
        if (usage) b.usage = addUsage(b.usage, usage);
        // 正文与思考皆空 → 不投影（对齐 vendor blockIsVisible）。
        if (!text && !reasoning) break;
        b.nodes.push({
          kind: "assistant-step",
          key: `a:${seq}`,
          seq,
          at: time,
          turn: b.turn,
          step: asNum(data.step) ?? 0,
          text,
          reasoning,
          hasToolCalls: hasToolCallBlock(content),
          interrupted: data.interrupted === true,
          usage,
        });
        b.segLen += 1;
        b.lastSeq = seq;
        break;
      }
      case "tool/call": {
        const b = ensureCurrent(seq, time);
        const callId = asStr(data.callId) ?? `seq:${seq}`;
        const node: ToolCallNode = {
          kind: "tool-call",
          key: `tc:${seq}`,
          seq,
          at: time,
          turn: b.turn,
          step: asNum(data.step) ?? 0,
          callId,
          name: asStr(data.name) ?? "工具",
          argsRaw: typeof data.arguments === "string" ? data.arguments : "",
          phase: "running",
          resultText: "",
          resultAt: null,
          resultIsError: false,
          resultCode: null,
          resultReason: null,
        };
        b.nodes.push(node);
        b.toolCount += 1;
        b.segLen += 1;
        b.lastSeq = seq;
        b.runningTools.add(node);
        openTools.set(callId, node);
        nodeOwner.set(node, b);
        break;
      }
      case "tool/result": {
        const msg = asRecord(data.message);
        const callId = asStr(asRecord(msg?.source)?.callId) ?? asStr(msg?.toolCallId);
        const node = callId !== undefined ? openTools.get(callId) : undefined;
        // 调用在更早的未加载页（翻页边界）→ 丢弃结果；翻页加载后全量重投影自然补上。
        if (!node || !callId) break;
        node.resultText = textOfContent((msg && asArr(msg.content)) ?? []);
        node.resultAt = time;
        node.resultIsError = msg?.isError === true;
        const err = asRecord(data.error);
        node.resultCode = asStr(err?.code) ?? null;
        node.resultReason = asStr(err?.reason) ?? null;
        node.phase = node.resultIsError ? "error" : "done";
        openTools.delete(callId);
        // 推进所属轮的段长与末事件（配对事件也属于该轮的段）。
        // lastSeq 取单调 max：gap 补拉插队的结果事件 seq 可能小于已应用的末事件。
        const owner = nodeOwner.get(node);
        if (owner) {
          owner.segLen += 1;
          if (seq > owner.lastSeq) owner.lastSeq = seq;
          owner.runningTools.delete(node);
          nodeOwner.delete(node);
        }
        break;
      }
      case "compaction/start": {
        // 归属判定唯一真源：手动 /compact 带 sourceCommandId 且 turn=null（轮外命令）；
        // 自动压缩（agent/pre-step）带数字 turn（该轮第一个 step 之前）。
        const cid = asStr(data.compactionId);
        if (cid !== undefined) compactionTurnById.set(cid, asNum(data.turn) ?? null);
        break;
      }
      case "compaction/summary": {
        // 压缩摘要：缓存起来，供随后的 checkpoint（compact-checkpoint user/message）渲染成摘要块。
        // data.summary 是 text 块数组；shadowedSeqs 长度 = 被折叠条数；shadowedTokenCount = 释放 token 数。
        const s = asArr(data.summary);
        let summary: string | null = null;
        if (s !== null) {
          const text = s
            .map((b) => {
              const rb = asRecord(b);
              return rb && asStr(rb.type) === "text" ? (asStr(rb.text) ?? "") : "";
            })
            .join("")
            .trim();
          summary = text === "" ? null : text;
        }
        const shadowedSeqs = asArr(data.shadowedSeqs);
        const shadowedItemCount =
          shadowedSeqs !== null && shadowedSeqs.every((x) => typeof x === "number")
            ? shadowedSeqs.length
            : null;
        const shadowedTokenCount = asNum(data.shadowedTokenCount);
        const cid = asStr(data.compactionId);
        if (cid !== undefined) {
          pendingSummary = {
            compactionId: cid,
            summary,
            shadowedItemCount,
            shadowedTokenCount: shadowedTokenCount ?? null,
          };
        }
        break;
      }
      case "request/header": {
        // 本轮真实 LLM 请求配置。只认 header，不认 model/selection（后者是各 agent /
        // 工具各自广播的选择，实测同一段里两个模型反复交替，不能代表本轮用的模型）。
        const header = asRecord(data.header);
        const cfg = asRecord(header?.config);
        const provider = asStr(cfg?.provider);
        const model = asStr(cfg?.model);
        if (!provider || !model) break;
        const sel: TurnModel = { provider, model };
        lastModel = sel;
        // header 落在轮外（turn/end 之后 / 窗口起点之前）时只更新继承值，不凭空造轮。
        if (current !== null) {
          current.model = sel;
          current.segLen += 1;
          if (seq > current.lastSeq) current.lastSeq = seq;
        }
        break;
      }
      default:
        break; // step/*、assistant/attempt、system/*、request/*（除 header）、插件仅日志事件：不投影
    }
  }

  // surfaceOp replace 过滤：一次性剔除所有落在折叠区间内的节点。
  // 2026-11-06 收紧后 replaceRanges 只含「用户删除」区间（压缩 checkpoint 不折投影），
  // 删除必须对所有轮生效——包括最后一轮（用户删除最后一问一答 → 空轮不发射，消息消失）。
  // 仅保留 running 轮豁免：删除/折叠发生在执行中途时，进行中轮的执行态可见性优先。
  if (replaceRanges.length > 0) {
    for (let bi = 0; bi < builders.length; bi++) {
      const b = builders[bi];
      if (b.nodes.length === 0) continue;
      if (b.status === "running") continue;
      const kept = b.nodes.filter(
        (n) => !replaceRanges.some((r) => n.seq >= r.start && n.seq <= r.end),
      );
      if (kept.length !== b.nodes.length) b.nodes = kept;
    }
  }

  // 发射：无可见节点的已结束轮不发射（如整轮只有注入上下文 / 全被 compact 折叠）；
  // 进行中轮即使暂无节点也发射（ExecutionBlock 执行态头行需要）。
  const turns: TurnProjection[] = [];
  let runningIndex: number | null = null;
  const replaceEpoch = replaceRanges.length;
  for (const b of builders) {
    const alive = b.status === "running" || b.nodes.length > 0;
    if (!alive) continue;
    // 复用签名纳入累计用量：不可见的纯 tool-call 步骤**只改 usage 不改节点数/段长**，
    // 若签名不含用量，这类事件到达时会错误复用旧轮对象（用量停在旧值）。
    const usageKey = b.usage === null
      ? "-"
      : `${b.usage.inputTokens ?? 0}:${b.usage.outputTokens ?? 0}:${b.usage.totalTokens ?? 0}:${b.usage.reasoningTokens ?? 0}`;
    // 模型也进签名：新轮继承 lastModel 时节点数/段长可能完全不变，不进签名会复用
    // 旧轮对象、徽标停在旧值（与当初 usage 必须进签名同一个坑）。
    const modelKey = b.model === null ? "-" : `${b.model.provider}:${b.model.model}`;
    const signature = `${b.status}|${b.nodes.length}|${b.lastSeq}|${b.segLen}|${replaceEpoch}|${usageKey}|${modelKey}`;
    const prevTurn = prevByKey.get(b.key);
    if (
      prevTurn !== undefined &&
      prevTurn.signature === signature &&
      prevTurn.turn === b.turn &&
      prevTurn.nodes.length === b.nodes.length
    ) {
      turns.push(prevTurn);
    } else {
      turns.push({
        turn: b.turn,
        key: b.key,
        status: b.status,
        startSeq: b.startSeq,
        endSeq: b.endSeq,
        startAt: b.startAt,
        endAt: b.endAt,
        endMessage: b.endMessage,
        nodes: b.nodes,
        toolCount: b.toolCount,
        usage: b.usage,
        model: b.model,
        signature,
      });
    }
    if (b.status === "running") runningIndex = turns.length - 1;
  }

  // 2026-11-06 定版：每次成功压缩都留一条、位置各自准确 —— **不再剔除旧 checkpoint**。
  // 新压缩的 replace 区间覆盖旧 checkpoint 只是 DSH 的折叠语义（旧历史换成新摘要），
  // 不代表「那次压缩没发生」；用户口径是「在哪里压缩就显示在哪里」。
  // 轮内自动压缩已同时投成该轮的 compaction 节点（执行块里的一步），
  // 渲染层按 turn 分流，同一次压缩不会显示两遍。
  return { turns, runningIndex, compactions };
}

/**
 * 某条正文是不是**中间输出**（2026-11-18 补强）。
 *
 * 原来的判据只有 `hasToolCalls`（assistant/message 内容块里有没有 tool-call），
 * 但 DSH 插件可能把工具调用压成 markdown 文本、或把 tool-call 放到独立事件里，
 * 这时内容块里看不到工具调用，中间输出就会被当成最终答复冒成正文气泡。
 *
 * 更稳的判据是**轮内位置**：一轮里只有最后一条带正文的 assistant-step 才有资格当
 * 最终答复；它前面所有正文都必然是「边说边做」的中间输出。最后那条仍带工具调用
 * （或本轮在工具调用后结束）则整轮没有最终答复，它也按中间输出处理。
 * 这样不依赖工具事件的具体形态，纯看轮内顺序。
 */
export function isIntermediateReplySeq(turn: TurnProjection | null | undefined, seq: number | null): boolean {
  if (turn === null || turn === undefined || seq === null) return false;
  const textSteps = turn.nodes.filter(
    (n): n is AssistantStepNode => n.kind === "assistant-step" && n.text.trim().length > 0,
  );
  const idx = textSteps.findIndex((n) => n.seq === seq);
  if (idx < 0) return false;
  if (idx < textSteps.length - 1) return true;
  return textSteps[idx].hasToolCalls;
}
