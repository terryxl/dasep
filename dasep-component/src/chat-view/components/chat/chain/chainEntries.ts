/**
 * chainEntries —— 「会话事件 → 调用链条目」纯转换层（零 runtime import）。
 *
 * 职责：把 DSH 会话事件（follow snapshot records / 增量 durable 事件）转成「调用链」tab 的
 * 展示条目，并维护「发送给模型的上下文」重构（每次模型调用前的 prompt 快照）。
 *
 * 为什么独立成模块：这段逻辑要能拿**真实会话日志**冒烟（`node` 直接跑，见
 * `.workbuddy/scratch/chain-request-smoke.mjs`）。留在 `useChatSession.ts` 里做不到 ——
 * 那个文件带 react / store / services 的 runtime import，node 加载不了。本模块只允许
 * `import type`，与 `projection/chatProjection.ts` 同一约束。
 *
 * 口径要点（「请求底座」可见化）：
 *  - `request/header` = 本次请求携带的**完整工具定义** + provider 配置。agent-loop 在
 *    「工具集 / 配置变化」或另起请求序列时落一条；模型每被调用一次，这份 schema 就随
 *    全量上下文重发一遍 —— 它是「一轮为什么几万 token」的主因，必须能在调用链里看到。
 *  - `system/message` = 系统提示全文，同样是每次请求的固定底座（第二大头）。
 *  - `user/message` 分两类：`source.kind === "user"` 才是用户提问；其余（runtime-context
 *    快照、折叠前缀等）是平台注入的上下文，标 `inject`，不参与轮次切分。
 */
import type { DshJsonValue } from "@dasep-ai/common";

/** 一次请求携带的单个工具定义体积（用于调用链面板展示「固定底座」构成）。 */
export interface ChainToolInfo {
  /** 工具名（wire 上即 header.tools[i].name）。 */
  name: string;
  /** 该工具定义序列化后的字符数。 */
  chars: number;
  /** 字符数折算的估算 token（≈，见 CHARS_PER_TOKEN）。 */
  tokens: number;
}

/** 调用链单条记录（供「调用链」tab 展示每次模型交互 / 工具调用 / 请求底座）。 */
export interface ChainEntry {
  /**
   * 聚合类型：
   *  - prompt=用户提问；inject=注入上下文（runtime-context 快照等非用户来源的 user/message）；
   *  - request=请求底座（system/message 系统提示、request/header 工具定义 + provider 配置）；
   *  - attempt=模型调用（失败/重试/取消）；reply=模型回复产出；tool=工具调用；toolResult=工具结果。
   */
  kind: "prompt" | "inject" | "request" | "attempt" | "reply" | "tool" | "toolResult";
  type: string;
  seq: number;
  at: number;
  title: string;
  detail: string;
  /**
   * 条目归属人（2026-11-04，可选）：群聊推理链路把**多个成员会话**的条目平铺合并成一条
   * 时间线（不按人分组），ChainLog 在标题前渲染这个员工名徽标区分归属。单聊链路不设置。
   */
  actor?: string;
  /** 工具调用 id（tool/call 与 tool/result 配对用；command/run 与 command/done 也用它配对）。 */
  callId: string | null;
  /**
   * 仅 `command/done`（2026-11-04）：结果类别与输出文本。ChainLog 渲染层按 callId 把它
   * 配对进对应 command/run 条目的展开区（「执行结果」段）—— 命令条目不再是干巴巴一行。
   */
  commandResult?: { kind: string; text: string };
  /** 该次模型调用发送给模型的对话上下文（从会话事件重构的"提示词"）。 */
  prompt?: string;
  /**
   * 仅 `request/header`：本次请求携带的工具定义清单，按字符数降序。
   * 每次模型调用都会把整份工具定义重发一遍，这就是每轮「固定底座」的大头（实测 24 个 ≈ 5.4k tok）。
   */
  tools?: ChainToolInfo[];
  /**
   * 本条的 token 消耗尾缀（k 单位，ChainLog 统一渲染在标题后）。
   *  - 模型回复（reply）：优先 `data.usage` 真实上报（`in X · out Y tok`），缺 usage 回退字符估算；
   *  - 其余条目：按本条内容字符数折算估算（CHARS_PER_TOKEN，非计费口径）。
   *  request（系统提示/工具定义）与 inject 的估算**历史就拼在 title 里**，不再重复给 tokens
   *  （tests/chain-entries.test.ts 锁了那两个 title 格式）。
   */
  tokens?: string;
  /**
   * 结构化数值 token（供「第 N 轮问答」标题汇总用，dasep-common `summarizeTurnTokens` 消费）：
   *  - prompt / inject / request：字符估算的输入 token（≈，CHARS_PER_TOKEN）；
   *  - reply 有真实 usage：usage.inputTokens（真值，非估算）；无 usage：null。
   */
  inputTokens?: number | null;
  /**
   * 结构化数值输出 token：
   *  - reply 有真实 usage：usage.outputTokens（真值）；无 usage：按回复文本字符估算（≈）；
   *  - 非 reply：undefined。
   */
  outputTokens?: number | null;
}

/** 发送给模型的上下文条目（重构的"提示词"）。 */
export interface CtxItem {
  role: string;
  text: string;
  /** 该条目来源事件的 seq（2026-11-04）：surfaceOp=replace 时据此把被遮蔽条目移出重构。 */
  seq?: number;
}

/**
 * 字符 → token 的估算比（英文 JSON）。
 *
 * 来源：本机实测校准，不是通用常数。单轮「你好」请求（工具定义 19444 字符 + 系统提示
 * 3051 + 运行时上下文 1276 + 正文 2）上报 inputTokens=6559，反解出 ≈3.6 字符/token
 * （比常见的 4:1 略差）。只用于调用链面板给量级，**不是计费口径** —— 真实用量一律以
 * `assistant/message.data.usage` 上报值为准。
 */
const CHARS_PER_TOKEN = 3.6;

/** 字符数 → 估算 token（≈）。 */
function estimateTokens(chars: number): number {
  return Math.round(chars / CHARS_PER_TOKEN);
}

/**
 * token 数量格式化 —— **统一以 k 为单位**（与任务审计页同一口径）：
 * < 10k 给两位小数（0.85k），≥ 10k 给一位（121.7k）。
 */
function fmtTok(n: number): string {
  const k = n / 1000;
  return `${k < 10 ? k.toFixed(2) : k.toFixed(1)}k`;
}

/**
 * 窄化 `assistant/message.data.usage`（DSH TokenUsage：inputTokens/outputTokens 可空）。
 * 两项都缺 → null（调用方回退字符估算）。
 */
function usageOf(data: Record<string, DshJsonValue> | null): { in: number; out: number } | null {
  const u = asRecord(data?.usage);
  if (!u) return null;
  const inputTokens = asNum(u.inputTokens) ?? 0;
  const outputTokens = asNum(u.outputTokens) ?? 0;
  if (u.inputTokens === undefined && u.outputTokens === undefined) return null;
  return { in: inputTokens, out: outputTokens };
}

/** 真实 usage → 尾缀（`in 6.56k · out 0.10k tok`）；缺 usage 时按文本长度回退估算。 */
function tokSuffix(
  data: Record<string, DshJsonValue> | null,
  fallbackChars: number,
): string {
  const u = usageOf(data);
  if (u) {
    const parts: string[] = [];
    if (u.in > 0 || u.out === 0) parts.push(`in ${fmtTok(u.in)}`);
    if (u.out > 0) parts.push(`out ${fmtTok(u.out)}`);
    if (parts.length > 0) return `${parts.join(" · ")} tok`;
  }
  return `≈ ${fmtTok(estimateTokens(fallbackChars))} tok`;
}

/** JSON 值的序列化字符数（工具定义体积口径；序列化失败按 0 计）。 */
function jsonChars(v: DshJsonValue): number {
  try {
    return JSON.stringify(v)?.length ?? 0;
  } catch {
    return 0;
  }
}

/**
 * 内置命令的「一句话说明」（command/run 展开区显示；查不到就不给说明行）。
 * 命令名以 DSH `interaction/commands` 注册表 + dasep 常用为准，新增命令补表即可。
 */
const COMMAND_BRIEF: Record<string, string> = {
  permission: "切换会话权限档（permission preset，如 workspace-write）",
  plan: "进入 / 退出计划模式（plan mode）",
  compact: "手动压缩上下文（compaction）",
  model: "切换对话模型",
  goal: "设置 / 更新会话目标",
};

/* ── 窄化助手（与 useChatSession.ts 内同名助手语义一致；那边服务于消息/DOM 层，此处只服务
 *    chain 转换，保持本模块零 runtime import 故不跨文件引用） ── */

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

/** ContentBlock[] → 正式展示文本：仅取 text 块按序 join '\n'。 */
function textOfContent(content: readonly DshJsonValue[]): string {
  const out: string[] = [];
  for (const block of content) {
    const b = asRecord(block);
    if (!b) continue;
    if (asStr(b.type) === "text" && typeof b.text === "string") out.push(b.text);
  }
  return out.join("\n");
}

/** WireEvent → 调用链记录（不关心的事件返回 null）。 */
export function toChainEntry(rec: Record<string, DshJsonValue>): ChainEntry | null {
  const type = asStr(rec.type);
  // 会话头（type=session）是日志 header、无 seq；给它一个不与实际事件冲突的负值占位。
  const seq = asNum(rec.seq) ?? (type === "session" ? -1 : undefined);
  const time = asNum(rec.time) ?? Date.now();
  const data = asRecord(rec.data);
  if (!type || seq === undefined) return null;
  switch (type) {
    case "user/message": {
      const content = asArr(data?.content) ?? [];
      const text = textOfContent(content);
      if (!text) return null;
      const source = asRecord(data?.source);
      const sourceKind = asStr(source?.kind);
      // 非 user 来源（runtime-context 快照、折叠前缀等）不是用户提问：标「上下文注入」，
      // 不参与「提问」标签与轮次切分，但仍然会真的发给模型（提示词重构里照样计入）。
      if (sourceKind !== "user") {
        const sections = asArr(source?.sections) ?? [];
        const names = sections
          .map((sec) => asStr(asRecord(sec)?.name))
          .filter((n): n is string => n !== undefined);
        const label = names.length > 0 ? names.join("、") : (sourceKind ?? "未命名");
        return {
          kind: "inject",
          type,
          seq,
          at: time,
          title: `注入上下文 · ${label} · ${text.length} 字 ≈ ${fmtTok(estimateTokens(text.length))} tok`,
          detail: text,
          callId: null,
          inputTokens: estimateTokens(text.length),
        };
      }
      return { kind: "prompt", type, seq, at: time, title: text, detail: text, callId: null, tokens: `≈ ${fmtTok(estimateTokens(text.length))} tok`, inputTokens: estimateTokens(text.length) };
    }
    case "system/message": {
      // 系统提示：每次请求都整份重发（底座第二大头，实测 3051 字符 ≈ 848 tok）。
      const msg = asRecord(data?.message) ?? data;
      const content = (msg && asArr(msg.content)) ?? [];
      const text = textOfContent(content);
      if (!text) return null;
      return {
        kind: "request",
        type,
        seq,
        at: time,
        title: `请求底座 · 系统提示 · ${text.length} 字 ≈ ${fmtTok(estimateTokens(text.length))} tok`,
        detail: text,
        callId: null,
        inputTokens: estimateTokens(text.length),
      };
    }
    case "request/header": {
      // 请求头：agent-loop 在每次「工具集/配置变化」或开新序列时落的一条快照，含 provider
      // 配置 + **完整工具定义**。它是最能说明「一次请求到底带了什么」的事件 —— 每轮里模型
      // 每被调用一次，这整份工具 schema 就随全量上下文重发一遍。
      const header = asRecord(data?.header) ?? {};
      const cfg = asRecord(header.config) ?? {};
      const rawTools = asArr(header.tools) ?? [];
      const tools: ChainToolInfo[] = rawTools
        .map((t) => {
          const rec = asRecord(t);
          const chars = jsonChars(t);
          return { name: asStr(rec?.name) ?? "(未命名)", chars, tokens: estimateTokens(chars) };
        })
        .sort((a, b) => b.chars - a.chars);
      const toolChars = tools.reduce((sum, t) => sum + t.chars, 0);
      const provider = asStr(cfg.provider);
      const model = asStr(cfg.model);
      const reason = asStr(data?.reason);
      const series = data?.startsSeries === true;
      const detail = [
        `provider / model：${provider ?? "-"} / ${model ?? "-"}`,
        `事件原因：${reason ?? "-"}${series ? "（另起请求序列 → 前缀缓存起点，不复用上一序列）" : ""}`,
        "沿用：工具集与 provider 配置不变时不再落新事件 —— 该 header 在此后各轮沿用，且每轮模型调用都会重发这份定义（不会因为「没有新事件」就少付）。",        `工具定义：${tools.length} 个 · ${toolChars} 字符 ≈ ${estimateTokens(toolChars)} tok`,
        "",
        ...tools.map((t) => `${t.name} — ${t.chars} 字 ≈ ${t.tokens} tok`),
      ].join("\n");
      return {
        kind: "request",
        type,
        seq,
        at: time,
        title: `请求底座 · 工具 ${tools.length} 个 · 定义 ≈ ${fmtTok(estimateTokens(toolChars))} tok`,
        detail,
        callId: null,
        tools,
        inputTokens: estimateTokens(toolChars),
      };
    }
    case "assistant/attempt": {
      const msg = asRecord(data?.message);
      const content = (msg && asArr(msg.content)) ?? [];
      // attempt = 调用起点；正常轮次后面会跟 assistant/message（模型回复）。这条没有文本
      // 且后续没有回复时，多半是被中止 / SLA 超时 / 失败重试 —— 明写出来，别让用户以为链路缺数据。
      return {
        kind: "attempt", type, seq, at: time,
        title: "模型调用",
        detail: textOfContent(content) || "（本次调用起点无正文；若本轮没有后续「模型回复」，说明该次调用未产出回复 —— 通常是被中止 / 超时回收 / 失败重试）",
        callId: null,
      };
    }
    case "assistant/message": {
      const msg = asRecord(data?.message);
      const content = (msg && asArr(msg.content)) ?? [];
      const text = textOfContent(content);
      // reply：优先真实 usage（data.usage.inputTokens/outputTokens），缺 usage 回退字符估算。
      // tokSuffix 同时渲染尾缀字符串（`in X · out Y tok` / `≈ X tok`）与结构化数值。
      const u = usageOf(data);
      const estimatedOut = estimateTokens(text.length);
      const tokens = tokSuffix(data, text.length);
      return {
        kind: "reply",
        type,
        seq,
        at: time,
        title: "模型回复",
        detail: text,
        callId: null,
        tokens,
        inputTokens: u ? u.in : null,
        outputTokens: u ? u.out : estimatedOut,
      };
    }
    case "tool/call": {
      const name = asStr(data?.name) ?? "工具";
      const args = asRecord(data?.arguments) ?? (typeof data?.arguments === "string" ? { raw: data.arguments } : null);
      let detail = "";
      try {
        detail = args ? JSON.stringify(args) : "";
      } catch {
        detail = "";
      }
      return { kind: "tool", type, seq, at: time, title: name, detail, callId: asStr(data?.callId) ?? null };
    }
    case "tool/result": {
      const msg = asRecord(data?.message);
      const content = (msg && asArr(msg.content)) ?? [];
      const text = textOfContent(content);
      return { kind: "toolResult", type, seq, at: time, title: "工具结果", detail: text || "(空结果)", callId: asStr(data?.callId) ?? null };
    }
    /* ── 2026-11-04 补齐：DSH 会话日志里其余全部持久事件 ─────────────────────
     * 用户要求「重新调研 DSH 调用链路，除了提问 / 请求底座 / 模型回复还有别的吗，有的全都加上」。
     * 真实日志（14 份会话 / 1022 条事件）里共 26 种 type，原先只映射 7 种，其余 19 种在
     * 链路上完全不可见：session / permission/preset / sandbox/mode / approval/policy /
     * model/selection / agent/inbox/spliced / turn|step start|end / request/context /
     * developer/message / command/run|done / session/title* / session/end-seed。
     * 口径：全部复用既有 7 种 kind（ChainLog 的 KIND 表零改动）；**不设 inputTokens** ——
     * 否则 summarizeTurnTokens 会把配置/边界事件当成输入 token 计进「第 N 轮问答」汇总。
     * 单聊与群聊共用本函数，两边一起补齐、保持完全同源。
     */
    case "request/context": {
      const provider = asStr(data?.provider) ?? "-";
      const model = asStr(data?.model) ?? "-";
      const win = asNum(data?.contextWindow);
      return {
        kind: "request", type, seq, at: time, callId: null,
        title: `请求底座 · 上下文窗口 · ${provider} / ${model}${win === undefined ? "" : ` · ${win} tok`}`,
        detail: [`provider / model：${provider} / ${model}`, ...(win === undefined ? [] : [`上下文窗口：${win} tok`])].join("\n"),
      };
    }
    case "developer/message": {
      const msg = asRecord(data?.message) ?? {};
      const blocks = asArr(msg.content) ?? [];
      const names = blocks.map((b) => asStr(asRecord(b)?.toolName)).filter((n): n is string => n !== undefined);
      return {
        kind: "request", type, seq, at: time, callId: null,
        title: `请求底座 · 工具注册变更 · ${names.length} 项`,
        detail: names.length > 0 ? names.join("\n") : "（无工具名）",
      };
    }
    case "model/selection":
      // 2026-11-04 用户反馈：链路里的「模型选择 · provider / model」条目全是噪音
      //（每轮都重复、不含任何有用信息），整类事件不再产出链路条目。
      return null;
    case "permission/preset":
    case "sandbox/mode":
    case "approval/policy": {
      const label = type === "permission/preset" ? "权限档" : type === "sandbox/mode" ? "沙箱模式" : "审批策略";
      const value = asStr(data?.preset) ?? asStr(data?.mode) ?? asStr(data?.policy) ?? "-";
      return {
        kind: "request", type, seq, at: time, callId: null,
        title: `会话配置 · ${label} ${value}`,
        detail: `${label}：${value}`,
      };
    }
    case "session/title": {
      const titleText = asStr(data?.title) ?? "";
      return {
        kind: "request", type, seq, at: time, callId: null,
        title: `会话标题 · ${titleText || "(空)"}`,
        detail: `标题：${titleText}\n来源：${asStr(asRecord(data?.source)?.kind) ?? "-"}`,
      };
    }
    case "session/title-llm-request": {
      const route = asRecord(data?.route) ?? {};
      return {
        kind: "request", type, seq, at: time, callId: null,
        title: `会话标题 · 模型请求 · ${asStr(route.provider) ?? "-"} / ${asStr(route.model) ?? "-"}`,
        detail: [`route：${asStr(route.provider) ?? "-"} / ${asStr(route.model) ?? "-"}`, "", "标题提示词：", asStr(data?.system) ?? ""].join("\n"),
      };
    }
    case "command/run": {
      const name = asStr(data?.name) ?? "命令";
      const args = asStr(data?.args) ?? "";
      // commandId 同时承担「与 command/done 配对」的职责：ChainLog 渲染层按 callId
      // 把同 id 的执行结果并进本条展开区（2026-11-04 用户反馈：命令条目太空）。
      const commandId = asStr(data?.commandId) ?? null;
      const sourceKind = asStr(asRecord(data?.source)?.kind) ?? "-";
      const sourceLabel = sourceKind === "user" ? "用户输入" : sourceKind === "agent" ? "Agent 触发" : sourceKind;
      const brief = COMMAND_BRIEF[name];
      return {
        kind: "tool", type, seq, at: time, callId: commandId,
        title: `命令 · /${name}${args}`,
        detail: [
          `命令：/${name}${args}`,
          ...(brief === undefined ? [] : [`说明：${brief}`]),
          `触发来源：${sourceLabel}`,
          `commandId：${commandId ?? "-"}`,
        ].join("\n"),
      };
    }
    case "command/done": {
      const doneKind = asStr(data?.kind) ?? "-";
      const label = doneKind === "success" ? "成功" : doneKind === "error" ? "失败" : doneKind;
      const text = asStr(data?.text) ?? "";
      return {
        kind: "toolResult", type, seq, at: time, callId: asStr(data?.commandId) ?? null,
        title: `命令结果 · ${label}`,
        detail: [...(text === "" ? [] : [text]), `commandId：${asStr(data?.commandId) ?? "-"}`, `结果：${label}`].join("\n"),
        commandResult: { kind: doneKind, text },
      };
    }
    case "agent/inbox/spliced": {
      // 2026-11-04：不产出条目。inbox splice 是**排队簿记**（消息入队 / 被 claim 取走），
      // 不进模型上下文 —— 真正进上下文的载体是 claim 后的 user/message（映射为「提问」，
      // 自带新轮切分）。此前映射成「注入上下文」条目有两个实害：① 每次追加/交付都多一条
      // 「拼入 · 0 条」噪音；② inject 在回复之后出现会触发 ChainLog 切轮 —— 一条追加消息
      // 的「入队 + 取走」凭空多切出两轮（用户实报「怎么出现了三条」）。
      return null;
    }
    case "turn/start":
    case "turn/end":
    case "step/start":
    case "step/end": {
      const t = asNum(data?.turn);
      const s = asNum(data?.step);
      const phase = type.endsWith("start") ? "开始" : "结束";
      const label = type.startsWith("turn") ? "回合" : "步骤";
      return {
        kind: "attempt", type, seq, at: time, callId: null,
        title: `${label}${phase}${t === undefined ? "" : ` · turn ${t}`}${s === undefined ? "" : ` · step ${s}`}`,
        detail: `${type}${t === undefined ? "" : ` turn=${t}`}${s === undefined ? "" : ` step=${s}`}`,
      };
    }
    case "session": {
      // 会话头是唯一字段全在顶层（无 data）的事件。
      const cwd = asStr(rec.cwd) ?? "-";
      const ver = asNum(rec.version);
      return {
        kind: "request", type, seq, at: asNum(rec.createdAt) ?? time, callId: null,
        title: `会话创建 · v${ver ?? "-"} · ${cwd}`,
        detail: `id：${asStr(rec.id) ?? "-"}\ncwd：${cwd}\nversion：${ver ?? "-"}`,
      };
    }
    case "session/end-seed":
      // 基础设施噪音（2026-11-04 用户反馈「很多条会话种子事件结束」）：它只标记初始
      // 种子写完，无任何内容；且群聊链路按会话平铺合并后每个成员会话都会贡献一条，
      // 越合并越多。整类不进链路。
      return null;
    default:
      return null;
  }
}

/** 上下文 → 可读的"提示词"文本。 */
function formatCtx(ctx: readonly CtxItem[]): string {
  return ctx.map((c) => `【${c.role}】\n${c.text}`).join("\n\n");
}

/**
 * 把一条事件转成调用链记录，并维护"发送给模型的对话上下文"：
 *  - user/message（source.kind=user）→ 追加用户消息；非 user 来源 → 追加注入上下文；
 *  - system/message → 追加系统提示；request/header → 追加工具定义一行摘要；
 *  - assistant/attempt|assistant/message → 把调用前的上下文快照作为该调用的 prompt（提示词），成功回复再追加模型消息；
 *  - tool/call → 追加工具调用（含参数）；tool/result → 追加工具结果。
 * 重构口径：系统提示与注入上下文都有对应事件（system/message、user/message.source），可如实计入；
 * 唯一缺的是工具 schema 全文（只在 request/header 里，体积太大），此处以一行摘要代替。
 *
 * @param rec - 一条 wire 事件 record。
 * @param ctx - 可变上下文累加器（跨事件保持，调用方负责在快照 / 断流重置时清空）。
 * @returns 调用链条目；不关心的事件返回 null。
 */
export function toChainWithContext(rec: Record<string, DshJsonValue>, ctx: CtxItem[]): ChainEntry | null {
  // surfaceOp=replace（消息删除 / compaction 折叠）：把被替换区间 [startSeq,endSeq] 的
  // 已累积条目从重构里移除。重构口径必须对齐 deriveMessages()（被遮蔽节点已不进模型
  // 上下文），否则「删了消息但面板里上下文还在」的假象会误导排查（2026-11-04 用户实报）。
  // ⚠️ 必须在载体检查**之前**：删除载体自带 surfaceOp，先 return 就永远清不到。
  const op = asRecord(rec.surfaceOp);
  if (op && asStr(op.op) === "replace") {
    const start = asNum(op.startSeq);
    const end = asNum(op.endSeq);
    if (start !== undefined && end !== undefined) {
      for (let i = ctx.length - 1; i >= 0; i--) {
        const s = ctx[i]!.seq;
        if (s !== undefined && s >= start && s <= end) ctx.splice(i, 1);
      }
    }
    // ⚠️ DSH 每轮会用 surfaceOp=replace 重发系统提示（system/message 覆盖上一轮同名
    // surface 节点，真实日志实测：seq=7 append → seq=21 replace startSeq=endSeq=7）。
    // 它不是删除标记，内容真实、每轮都要计入「请求底座」；必须继续产出条目、把新内容
    // 重新加回 ctx。只有删除载体 / compaction 折叠载体才整条跳过（2026-11-04 修：
    // 此前一概 return null，导致链路里永远看不到「请求底座 · 系统提示」）。
    const msg = asRecord(asRecord(rec.data)?.message) ?? asRecord(rec.data);
    const content = (msg && asArr(msg.content)) ?? [];
    if (asStr(rec.type) !== "system/message" || textOfContent(content) === "") return null;
    // 落到下方 toChainEntry → 产出 request 条目，并由 system/message 分支 push 回 ctx。
  }
  // 消息删除载体（2026-11-04）：零宽空格 user/message（source.kind='dasep-message-delete'）
  // 是删除操作的内部标记，既不该出现在调用链条目里，也不该被当成一条「上下文注入」
  // 渲染成空白【上下文】行 —— 直接整条跳过。
  if (asStr(asRecord(asRecord(rec.data)?.source)?.kind) === "dasep-message-delete") return null;
  const entry = toChainEntry(rec);
  if (!entry) return null;
  const seq = asNum(rec.seq) ?? undefined;
  if (entry.type === "user/message") {
    // 注入上下文与用户提问都真的发给模型，都要进重构，只是角色不同。
    if (entry.kind === "inject") {
      ctx.push({ role: "上下文", text: entry.detail, seq });
    } else {
      ctx.push({ role: "用户", text: entry.title, seq });
    }
  } else if (entry.type === "system/message") {
    ctx.push({ role: "系统", text: entry.detail, seq });
  } else if (entry.type === "request/header") {
    // 工具定义只放一行摘要进重构：整份 schema（约 2 万字）会随每次模型调用重复一遍，
    // 全量塞进「提示词」会把面板冲爆；逐工具体积见该条目自己的清单。
    const toolCount = entry.tools?.length ?? 0;
    const toolChars = (entry.tools ?? []).reduce((sum, t) => sum + t.chars, 0);
    ctx.push({
      role: "工具定义",
      text: `共 ${toolCount} 个 · ${toolChars} 字符 ≈ ${estimateTokens(toolChars)} tok（明细见「请求底座 · 工具」条目）`,
    });
  } else if (entry.type === "assistant/attempt" || entry.type === "assistant/message") {
    entry.prompt = formatCtx(ctx);
    if (entry.type === "assistant/message") ctx.push({ role: "模型", text: entry.title, seq });
  } else if (entry.type === "tool/call") {
    ctx.push({ role: "工具调用", text: `${entry.title}${entry.detail ? `\n${entry.detail}` : ""}` });
  } else if (entry.type === "tool/result") {
    ctx.push({ role: "工具结果", text: entry.detail });
  }
  return entry;
}

/**
 * 从 DSH 会话历史事件一次性构造**完整**调用链（2026-11-04，群聊链路对齐单聊）。
 *
 * 数据源：`session/follow` 开屏 snapshot.records 或 `session/page` 返回的 records
 * （两者形状一致：`{type:'event', seq, event}`，事件体在 `event` 字段）。与
 * `useChatSession#loadChain` 完全同口径：逐事件 `toChainWithContext` 回放，7 类条目
 * （提问 / 上下文注入 / 请求底座·系统提示 / 请求底座·工具 / 模型调用 / 模型回复 /
 * 工具调用·结果）全部产出，并同步维护「发送给模型的上下文」重构（每次模型调用前的
 * prompt 快照）。`surfaceOp=replace` 区间内的已删条目同样剔除。
 *
 * 抽成共享纯函数的原因：群聊消息落 SQLite、没有 useChatSession 的 follow 实例，过去
 * 只能拿「会话消息镜像」拼出光秃秃的提问行；直接回放 DSH 事件后历史轮次也能补齐
 * 全部条目，不需要等新轮次写镜像，也不需要改后端。
 *
 * @param records - 会话事件记录（wire 原始对象数组，非事件体本身）
 * @returns 按事件序排好的调用链条目
 */
export function buildChainFromRecords(records: readonly DshJsonValue[]): ChainEntry[] {
  const events: Record<string, DshJsonValue>[] = [];
  for (const r of records) {
    const ev = asRecord(asRecord(r)?.event ?? undefined);
    if (ev !== null) events.push(ev);
  }
  const ranges: Array<{ start: number; end: number }> = [];
  for (const ev of events) {
    const op = asRecord(ev.surfaceOp);
    if (!op || asStr(op.op) !== "replace") continue;
    // 只有「消息删除载体」的 replace 才代表用户主动抹掉内容（不该再出现在链路里）。
    // 系统提示每轮重发（replace 覆盖上一轮同名节点）与 compaction 折叠都是 DSH 内部
    // surface 维护，历史请求真实发过，条目照常回放 —— 否则第 1 轮的「请求底座·系统提示」
    // 会被第 2 轮的重发区间误删（2026-11-04 真实日志实测）。
    if (asStr(asRecord(asRecord(ev.data)?.source)?.kind) !== "dasep-message-delete") continue;
    const start = asNum(op.startSeq);
    const end = asNum(op.endSeq);
    if (start !== undefined && end !== undefined) ranges.push({ start, end });
  }
  const ctx: CtxItem[] = [];
  const out: ChainEntry[] = [];
  for (const ev of events) {
    const ce = toChainWithContext(ev, ctx);
    if (ce === null) continue;
    // 落在删除/折叠区间内的原始事件仍在日志里（append-only），条目层面必须剔除，
    // 否则「删了消息但链路里还在」（与单聊 loadChain 的 inReplacedRange 同口径）。
    if (ranges.some((r) => ce.seq >= r.start && ce.seq <= r.end)) continue;
    out.push(ce);
  }
  return out;
}
