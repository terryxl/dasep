/**
 * useChatSession —— 聊天页的唯一数据源（DSH 实时会话流）。
 *
 * 替代旧的聊天 mock 数据：把消息来源换成 DSH 后端真实数据流：
 *  - `follow`：开屏 snapshot（历史 + cursor + 投影 + 进行中的 assistant 流基线），
 *    随后是有序持久事件（user/message、assistant/message、turn/…）与 assistant 流块帧；
 *  - `page`：按 cursor 向前翻更早的历史（beforeSeq 为排他上界）；
 *  - `prompt`：提交用户消息（带 requestId 做乐观对账）；`cancel` 取消当前运行。
 *
 * 视图模型只保留 UI 能渲染的两种气泡（用户 / AI）：
 *  - user/message 仅渲染 source.kind==='user' 的消息（注入上下文 / compact-checkpoint 折叠前缀不渲染）；
 *  - assistant/message 仅取 content 里的 text 块 join('\n')（reasoning 本轮不展示）；
 *  - turn/step/tool/system/developer 等事件全部忽略。
 *
 * 消息 id 命名空间：定稿 `m:${seq}`、乐观 `rpc:${requestId}`、流式 `stream:${attemptId}`。
 * DSH 聊天契约没有删除端点，removeMessage 只是本地视图过滤（removedIds Set）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type DshFollowFrame, type DshJsonValue, type DshPromptContentPart, getDefaultLogger, resolveWorkDirValue, SKILL_CANCEL_COMMANDS } from '@dasep-ai/common';
import { createRpcClient, type RpcClient } from "../../services/client.ts";
import { forkSessionWithTitle } from "../../services/forkSession.ts";
import { autoTitleFromFirstQuestion } from "../../store/sessionTitleAuto";
import { MANUAL_STOP_REASON } from "../../store/abortReasonStore";
import { errorFields } from "../../services/log.ts"
import { refreshSessionList } from "../../store/sessionListStore";
import { describeModelError, friendlyModelError } from "../../services/modelProfile";
import { COMPACT_WHILE_BUSY_HINT, COMPACT_WHILE_BUSY_MS, isCompactionRequest } from "../../services/compactionGuard.ts";
import { describeRpcError } from "../../services/rpcMessages.ts";
import { getModelSelection } from "../../store/modelStore";
import { collectChainEnabled } from "../../store/thinkingChainStore";
import { acquireSlot, releaseSlot, startLeaseRenewal } from "../../store/gateAdmission";
import { activePermissionOf, pushPermissionMode, syncPermissionToSession } from "../../hooks/useSessionPermission";
import { getFollowupMode, type FollowupMode } from "../../store/followupModeStore";
import { syncChatModeToSession } from "../../hooks/useSessionChatMode";
import {
  adoptSessionProjections,
  conversationKey,
  refreshSessionProjections,
  sessionStateOf,
  useSessionStateLease,
  type SessionScope,
} from "../../store/sessionStateStore.ts";
import { useWorkspace, syncWorkspaceToSession, toast } from '@dasep-ai/component'
import type { ProjectionEvent } from "./projection/chatProjection";
import { useChatProjection } from "./projection/useChatProjection";
import { isToolNotFoundResult, ToolNotFoundCounter, USER_BANNER_TEXT } from "../../lib/toolNotFound";
import { hasFormReference } from "../../lib/formRefDetect";

const log = getDefaultLogger("dasep-ui.chat-session");
const client: RpcClient = createRpcClient();

/**
 * 把「本轮为什么中断」写进会话元数据（`sessionMeta/recordAbortReason`）。
 *
 * 2026-11-18 起**不再用 localStorage**：那是按 origin 隔离的（1420 dev / 18818 DSH /
 * Tauri 壳各一份），网页版读不到桌面版记的原因，用户实报「桌面正常、网页只有『回复中断』」。
 * 落 `dasep_session_meta.extra.abortReasons` 后随会话数据走，跨端 / 刷新 / 换机一致。
 *
 * 只写**实际观测到的事实**（超时、看门狗、turn/end 报错原文、用户点了停止）；
 * 写失败只记 warn，不影响主链路 —— 展示层拿不到原因时保持中性「回复中断」，不补推测。
 */
function persistAbortReason(sessionId: string | null, reason: string, turnSeq?: number | null): void {
  if (!sessionId || reason === "") return;
  const atMs = Date.now();
  void client
    .recordAbortReason(sessionId, {
      reason,
      atMs,
      ...(typeof turnSeq === "number" && Number.isFinite(turnSeq) ? { turnSeq } : {}),
    })
    .catch((e: unknown) => {
      log.warn("中断原因落库失败", {
        op: "abort-reason-record",
        where: "useChatSession.ts#persistAbortReason",
        fields: errorFields(e, { sessionId }),
      });
    });
}

/**
 * 把「本轮消息是否引用了全域数映表单」下发到 DSH 进程内镜像（`sessionMeta/setFormRef`）。
 *
 * 为什么必须在 `prompt()` 之前 await：业务表四工具（`dasep_table_*`）与提示词里的
 * `dasep:business-forms` 说明段共用这个开关，而 wire 工具清单在请求装配时就被定死 ——
 * 晚一步这一轮就按上一轮的状态走（引用表单却没工具 / 没引用却带四个工具）。
 *
 * 失败只记 warn、不阻断发送（`false`/残留都只是「少给工具」，不会误伤其它能力）。
 */
async function syncFormRefToSession(sid: string, text: string): Promise<void> {
  const active = hasFormReference(text);
  try {
    await client.setSessionFormRef(sid, active);
    log.debug("业务表单引用状态已下发", {
      op: "apply",
      where: "useChatSession.ts#syncFormRefToSession",
      fields: { sessionId: sid, active },
    });
  } catch (error: unknown) {
    log.warn("业务表单引用状态下发失败（本轮业务表工具可能沿用上一轮）", {
      op: "apply",
      where: "useChatSession.ts#syncFormRefToSession",
      fields: errorFields(error, { sessionId: sid, active }),
    });
  }
}

/**
 * 把「用户手动启用技能」写进 DSH 进程内镜像（`sessionMeta/setSkillRef`）。
 *
 * ★ **每轮仍要下发，但后端不再清空**（2026-11-18 用户选定「粘性激活」口径）：
 *   - 本轮文本首段是 `/<skill-id>` → 追加激活，本轮 `when` 准入立即生效；
 *   - 普通文本（「继续」「再录一遍」）→ 后端保持上一次的激活，技能工具继续留在 wire；
 *   - 只有 `/关闭技能` 这类关闭命令才清空（见 {@link SKILL_CANCEL_COMMANDS}）。
 *   旧实现是每轮先 reset，导致录制到一半下一轮没敲 `/` 就「停不下来」（16:20 实机事故）。
 *
 * 与 syncFormRefToSession 同款时序：必须在 `prompt()` 之前 await。`when` 准入条件在本轮
 * `tools.resolve` 阶段实时读这份镜像；失败只 warn、不阻断发送（多给/少给都不误伤其它能力）。
 */
async function syncSkillRefToSession(sid: string, text: string): Promise<void> {
  try {
    await client.setSessionSkillRef(sid, text);
    log.debug("技能引用状态已下发（本轮重置）", {
      op: "apply",
      where: "useChatSession.ts#syncSkillRefToSession",
      fields: { sessionId: sid },
    });
  } catch (error: unknown) {
    log.warn("技能引用状态下发失败（本轮技能工具可能沿用上一轮）", {
      op: "apply",
      where: "useChatSession.ts#syncSkillRefToSession",
      fields: errorFields(error, { sessionId: sid }),
    });
  }
}

/** 发起聊天后等待模型首次回复的超时（ms）：超时未收到任何 assistant 帧/事件 → 前端兜底提示，
 * 避免模型配置异常 / 网络不可用时界面静默无反应。 */
const MODEL_RESPONSE_TIMEOUT_MS = 30_000;

/**
 * 本轮「链路静默」看门狗（ms）：working 期间**完全没有帧**超过该时长 → 判定链路卡死。
 *
 * 为什么还需要它：{@link MODEL_RESPONSE_TIMEOUT_MS} 只覆盖「发出提问 → 首个回复帧」这一段，
 * 首帧一到就被清掉。此后若模型中途挂住（上游 provider 断流不再出帧 / 工具调用卡死 /
 * TCP 半开收不到帧），原先没有任何兜底 —— working 永远是 true，执行块永久停在
 * 「思考执行 · 共用时 N」扫描态且 Composer 卡在停止按钮，只能切会话解冻。
 *
 * 2026-11-19 实测把 90s 抬到 270s：长上下文（40k+ input）下 GLM 一类 provider 的
 * 「零帧静默」经常 90–150s，90s 一刀切会把还在正常思考的回合连续误杀
 * （`session-e69daab1` 那轮 silentMs=94084 被停，事后它其实还在推进）。
 * 真卡死的代价只是用户多等 4 分钟；误杀的代价是整轮白跑 + 上下文重新热一遍。
 */
const TURN_IDLE_TIMEOUT_MS = 270_000;

/**
 * 有未回收的工具调用时的静默阈值（ms）：显著放宽。
 *
 * 工具执行期间（长命令 / 构建 / 测试）和「等用户审批」都可能长时间不出帧，
 * 那属于正常等待而非链路卡死，用放大的阈值避免误杀。
 */
const TURN_TOOL_IDLE_TIMEOUT_MS = 15 * 60_000;

/**
 * provider 自带工具（`opencode:bash` 这类「命名空间:方法」）在执行时的静默阈值（ms）。
 *
 * 为什么单独一档：这类工具由**上游 provider 自己执行**，不产生 DSH 的 `tool/call` /
 * `tool/result` 帧 → `pendingToolsRef` 恒为 0，于是它跑一个递归全盘扫描时，界面上看
 * 就是「90 秒一个字节都没有」→ 被看门狗误杀（2026-11-15 15:48 那轮实测：最后一条
 * `approval/decided` 后 94 秒被停，而 provider 当时正在跑仓库级 `Get-ChildItem -Recurse`）。
 * 正信号只能取「本轮出现过 provider 工具的审批」（说明执行权在上游手里）→ 抬到 5 分钟，
 * 既不会让真卡死无限等待，也不会把上游合法长任务一刀切在 270 秒。
 */
const TURN_PROVIDER_TOOL_IDLE_TIMEOUT_MS = 5 * 60_000;

/** 看门狗巡检间隔（ms）。后台标签页定时器会被浏览器节流，回到前台时会立即补检一次。 */
const IDLE_CHECK_INTERVAL_MS = 5_000;

/** 断流自动重连上限次数（对齐 vendor resync 语义）：超过上限转入错误态，交用户手动「重试打开」。 */
const RECONNECT_MAX_ATTEMPTS = 3;

/**
 * 切会话开流的防抖窗口（ms）。
 *
 * 实测（2026-11-16 app.log）：一天 59 次 `已打开实时流` 里 **22 次**没等到 `follow 首帧 snapshot`
 * 就被下一次切换覆盖 —— 服务端那次「把磁盘上的会话日志回放物化成快照」的工作全白做，还会和
 * 用户真正在等的那一次抢磁盘。快速连点侧栏时尤其明显：点 5 下＝排 5 次物化，最后那次反而更慢。
 *
 * 防抖后连续切换只保留最后一次 open；代价只是「手停下后多等这一个窗口」，而不是每点一下都开一次流。
 */
const SESSION_OPEN_DEBOUNCE_MS = 150;

/**
 * 跨组件实例保存「已提交但尚未落库」的用户提问（2026-11-06 问题4）。
 *
 * 切页时 App 会卸载整个 Chat 组件 → useChatSession 重新挂载 → optimisticRef / working
 * 全部归零；而 DSH 在「准备上下文」阶段既没有 activeAttempt，也还没把 user/message
 * 写进会话历史，首帧快照里看不到这条提问 → 「用户问题 + 准备中」一起消失，要等后续
 * 事件帧 / 重连快照才慢慢补回来（用户实报「切几次过一会才显示」）。
 *
 * 按 sessionId 记一份模块级轻量镜像（不随组件卸载丢失）：submit 受理成功写入；
 * user/message 带同 rpcId 到达（已 claim）时移除；快照到达时只恢复**未被 claim**
 * 的气泡并复位 working；TTL 兜底防止后端轮早已结束却残留「准备中」。
 */
interface PendingSubmit {
  readonly rpcId: string;
  readonly text: string;
  readonly at: number;
}
const PENDING_SUBMIT_TTL_MS = 10 * 60_000;
const pendingSubmits = new Map<string, PendingSubmit[]>();

/** 登记一条已提交、等待落库的提问（顺手清掉过期项）。 */
function recordPendingSubmit(sid: string, item: PendingSubmit): void {
  const now = Date.now();
  const kept = (pendingSubmits.get(sid) ?? []).filter((x) => now - x.at < PENDING_SUBMIT_TTL_MS);
  kept.push(item);
  pendingSubmits.set(sid, kept);
}

/** 提问已被 claim（rpcId 对账）或本轮结束时清镜像；不传 rpcId = 整会话清空。 */
function clearPendingSubmit(sid: string, rpcId?: string): void {
  if (rpcId === undefined) {
    pendingSubmits.delete(sid);
    return;
  }
  const rest = (pendingSubmits.get(sid) ?? []).filter((x) => x.rpcId !== rpcId);
  if (rest.length === 0) pendingSubmits.delete(sid);
  else pendingSubmits.set(sid, rest);
}

/** 读取仍在 TTL 内的镜像（顺手淘汰过期项）。 */
function pendingSubmitsOf(sid: string): PendingSubmit[] {
  const now = Date.now();
  const kept = (pendingSubmits.get(sid) ?? []).filter((x) => now - x.at < PENDING_SUBMIT_TTL_MS);
  if (kept.length === 0) pendingSubmits.delete(sid);
  else pendingSubmits.set(sid, kept);
  return kept;
}

/**
 * 「本轮真的有进展」的事件类型白名单 —— 只有它们才刷新静默看门狗计时。
 *
 * 为什么必须白名单（2026-11-05 实锤，/compact 卡 166s）：
 * 原实现对**任何** event 帧都 `touchActivity()`，于是旁路事件（用户切模型产生的
 * `model/selection`、`request/header`、`request/context`、`session/title*`、
 * `permission/preset`、`sandbox/mode`…）会把 90s 静默阈值一次次续命。
 * 实测那轮压缩：上游 166s 才回 PI_AI_ERROR，期间用户在弹层里切了几次模型，
 * 4 帧 `model/selection` 把计时推后到 119.9s → 看门狗（+270s = 389s）永远晚于
 * 上游报错 → 用户看到「准备上下文…」一直转、没有任何兜底。
 *
 * 白名单只收「模型/工具/命令确实在动」的事件；新增 DSH 事件时若属于进展语义，
 * 记得加进来（漏加只会让兜底更早触发，不会卡死）。
 */
const PROGRESS_EVENT_TYPES: ReadonlySet<string> = new Set([
  "turn/start",
  "turn/end",
  "step/start",
  "step/end",
  "assistant/attempt",
  "assistant/message",
  "tool/call",
  "tool/result",
  "llm/retry",
  "command/run",
  "command/done",
  "user/message",
  "approval/policy",
  // 工具审批的「问 / 答」也是模型在推进（provider 自带工具尤其只靠这两帧可见，
  // 见 TURN_PROVIDER_TOOL_IDLE_TIMEOUT_MS 注释）。原先只收 approval/policy，
  // 导致 opencode:* 这类工具运行期完全不算进展。
  "approval/asked",
  "approval/decided",
]);

/**
 * fork / 新建会话失败的友好文案：`session/fork-unavailable` 等已知错误转稳定中文，
 * 其余原样透出（便于排查）。
 */
function forkFriendlyError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  if (raw.includes("fork-unavailable")) return "当前会话暂无可继续的对话内容，请先完成一轮对话";
  if (raw.includes("session/not-found")) return "源会话不存在或已被删除";
  return raw;
}

/** 一条渲染视图模型消息（与 ChatHistory 渲染层解耦）。 */
/** 消息内附带的文件 / 图片块（DSH message content 的 file/image 块窄化）。 */
export interface MessageAttachment {
  kind: "file" | "image";
  /** DSH 附件存储的引用键（需后端 resolve 才能取到真实文件/预览）。 */
  attachmentId: string | null;
  /** 附件展示名（file 块必带；image 块缺省时回退占位名）。 */
  name: string;
  /** 字节数；未知为 null。 */
  bytes: number | null;
  /** MIME 类型（image 块带；file 块可为 null）。 */
  mediaType: string | null;
  /** 图片宽（仅 image 块）；未知为 null。 */
  width: number | null;
  /** 图片高（仅 image 块）；未知为 null。 */
  height: number | null;
}

export interface ChatMessage {
  id: string;
  /** DSH 消息 ID（`dasep_message_meta` 的复合键之一）；乐观 `rpc:*`/流式 `stream:*` 未定稿为 null。 */
  messageId: string | null;
  role: "user" | "ai";
  text: string;
  /** 思考（reasoning）过程文本；仅 assistant 消息可有，user 恒为 null。 */
  reasoning: string | null;
  /** 消息对应的持久事件 seq；乐观 `rpc:*` / 流式 `stream:*` 未定稿为 null。 */
  seq: number | null;
  at: Date;
  /** 消息附带的文件 / 图片（content 的 file/image 块）。 */
  attachments: MessageAttachment[];
  /**
   * 打断模式（steer）的「执行中追加消息」标记（2026-11-04）。
   * true = 这条 user 消息是模型运行中追加、且当时配置为**打断**：它已在 DSH 历史里
   * （模型上下文需要），但**界面上不显示为独立气泡、也不切分轮次**——渲染层（useTurns）
   * 把它并入前一个真实轮次，其后的模型回复与前一轮回复在同一回复块里连续展示。
   * 排队模式（queue）的追加消息不带此标记（正常显示、正常切轮）。
   */
  suppressed?: boolean;
  /**
   * 流式阶段本条 assistant 输出**是否已声明 tool-call 块**（2026-11-07 中间输出分流）。
   * 真源 `assistant/message.data.stream`：中间输出（正文后还要派发工具）会在 text 块之后
   * 出现 `{type:'block-start',blockType:'tool-call'}`；最终答复全程没有。
   * true = 中间输出 → 正文归执行块内的「模型回复」行，不冒外部气泡；
   * false / undefined = 还没等到 tool-call 块（最终答复，或中间输出的头几帧）→ 正文走气泡。
   * 仅 `stream:*` 条目会写；定稿消息不带此字段。
   */
  streamHasToolCall?: boolean;
}

/** 一条已发送、正排在 DSH 队列里等待执行的追加消息（本地 FIFO 镜像；真源在 DSH inbox）。 */
export interface QueuedFollowup {
  /** 提交时使用的 requestId（= 前端追加草稿 id，见 followupDraftStore）。 */
  id: string;
  /** 已编码文本。 */
  text: string;
  /** 入队时间戳。 */
  at: number;
  /** DSH 消息 id（由 inbox 投影按 source.rpcId 反查回填；未回填前 updateQueue 不可用）。 */
  itemId?: string;
}

/** hook 返回面。 */
export interface ChatSession {
  messages: ChatMessage[];
  sessionId: string | null;
  status: "idle" | "loading" | "ready" | "error";
  error: string | null;
  /** error 的语义分类：'max-tokens'=输出被截断（非失败，全局提示用 info），其余='error'。 */
  errorKind: "error" | "max-tokens" | null;
  streaming: boolean;
  /** 当前是否有一个正在执行的轮次（提交后 → true，该轮结束 turn/end → false）。 */
  working: boolean;
  /**
   * 「已提交、受理中」：prompt 请求在途、尚未拿到 turn/start 的那几秒。
   * 渲染层应与 {@link working} 合并看待（否则这段会误显示「回复中断」，见实现处的注释）。
   */
  submitting: boolean;
  /** 最近一轮是否以「用户停止」结束（turn/end 的 reason.kind==='aborted'）；新一轮开始复位。 */
  stopped: boolean;
  /** 最近一轮是否被 host 硬停（连续调用未启用工具达上限 → host 拒绝后续工具调用，强制输出当前结论）；
   *  新一轮开始 / 轮次结束复位。供该轮显示「已停止 · 能力受限」标记（优雅收尾，不再无限转圈）。 */
  hardStopped: boolean;
  /** 模型请求限流/失败自动重试的实时状态（2026-11-05v2）：null=当前无重试；非空=正在重试中
   *  （第几次 attempt / 最大次数 max / 失败码 code / 原始报错 message）。事件源头（handleFrame）
   *  一收到 llm/retry 即时更新 → UI「准备上下文」占位立刻显示原因，不等整轮结束。 */
  retrying: { attempt: number; max: number; code: string; message?: string } | null;
  /** 当前轮因重试耗尽而最终失败的原因（绑定到本轮 user/message 的 seq，不污染历史轮）：
   *  turn/end 时若仍带着「重试中」则固化到此，供无输出轮次兜底块显示终态而非空白。 */
  retryFailure: { seq: number; attempt: number; max: number; code: string; message?: string } | null;
  /** /compact 命令行内状态分隔线（2026-11-06）。 */
  compactionStatus: "compacting" | "done" | "failed" | null;
  /** 上下文占用（2026-11-05）：最后一次模型请求的完整上下文 token 数（inputTokens + cacheReadTokens，
   *  缓存命中部分供应商单列，必须并入）。来自事件流最后一条带 usage 的 assistant/message 定稿事件；
   *  会话尚无任何带 usage 的回复时为 null（ContextMeter 据此整体不渲染）。 */
  contextTokens: number | null;
  /**
   * 会话里**实际使用过**的最后一个模型（`request/header` 投影），供模型按钮在
   * 「会话没显式选过模型 + 模型目录还没加载」时兜底显示。只读展示用，不写库、
   * 不改本轮请求模型 —— 真正的模型选择仍走 `session/selectModel`。
   */
  lastModel: { provider: string; model: string; reasoningEffort?: string } | null;
  hasMore: boolean;
  loadingMore: boolean;
  /** 会话调用链（每次模型交互 + 工具调用记录，按 seq 升序）。 */
  chain: ChainEntry[];
  /** 原始会话事件（升序 wire record，含 ignorable）：投影层（chatProjection）的唯一输入。
   *  始终收集（O(1) push；与 chain 的惰性构建不同，投影是 O(n) 纯折叠且流式帧不进这里）。
   *  引用只在 durable 事件 / snapshot / 翻页提交时换新 → useChatProjection 的 useMemo 低频重算。 */
  events: readonly ProjectionEvent[];
  /** 最近一次成功提交、等待回复中/超时未产出的用户文本；null=无可重试。 */
  retryableText: string | null;
  /** 客户端自动停止本轮的原因（30s 首帧超时 / 静默看门狗）；null=没自动停过或已复位。
   *  DSH 侧这类停止与「用户点停止」同为 `turn/end aborted`，投影 endMessage 为 null，
   *  渲染层（ChatHistory）用本字段把原因补进「回复中断」标记，仅挂在最后一轮。 */
  abortReason: string | null;
  submit(text: string, opts?: { requestId?: string; mode?: FollowupMode }): Promise<boolean>;
  /**
   * 登记一条「打断模式（steer）执行中追加消息」的 requestId（2026-11-04）。
   * 调用时机：追加草稿点「发送」、且当前配置为打断模式时，submit 之前调用。
   * 作用：DSH 落历史时该消息带 source.rpcId=requestId，前端据此打 suppressed 标记
   * （不显示为独立气泡、不切轮），并把 requestId 持久化进 localStorage（重挂载后重放仍能识别）。
   */
  registerSteerFollowup(requestId: string): void;
  cancel(): void;
  /**
   * 视图层移除**未落盘**消息（`rpc:*` / `stream:*`，messageId 为 null）。
   * 这类条目在 DSH 会话日志里没有 `user/message` 事件，host 的 surface replace
   * 无从定位，只能从本地镜像剔除；同时清掉对应的 pendingSubmit 防重挂载复活。
   * 不改 DSH 日志，已落盘消息请用 host 的 `removeMessages`。
   */
  removeLocalMessages(ids: readonly string[]): void;
  loadMore(): Promise<void>;
  /** 重试打开会话历史流（错误/断流后重新 follow）。 */
  retryOpen(): void;
  /** 重试本消息：把最近一次提交的用户文本重新 submit。 */
  retryLastMessage(): Promise<boolean>;
  /**
   * T5 并发闸门：当前提交是否在**排队等槽位**（null = 没在排队）。
   * 非空时 Composer 上方显示「排队中 · 前面还有 N 个任务在跑」+ 取消入口。
   */
  gateQueue: { position: number } | null;
  /** 取消排队（仅排队中有效）：等待被中断，`submit` 返回 false，正文由 Chat.tsx 放回输入框。 */
  cancelGate(): void;
  /**
   * 已发送、正排在 DSH 队列里等待执行的追加消息（本地 FIFO 镜像）。
   * 发送后先出现在这里（可编辑/删除/提升），被 agent claim（turn/start）后自动移除并进历史。
   */
  queuedFollowups: readonly QueuedFollowup[];
  /** 登记一条已发送的追加消息进入排队镜像（草稿点「发送」且受理成功后调用）。 */
  enqueueFollowup(entry: QueuedFollowup): void;
  /** 本地移除一条排队镜像项（updateQueue remove/steer 成功后同步，或后端 queue-item-not-found 兜底）。 */
  removeQueuedFollowup(id: string): void;
  /** 本地更新一条排队镜像项的文本（updateQueue edit 成功后同步）。 */
  updateQueuedFollowupText(id: string, text: string): void;
  /** 主动拉 DSH inbox 投影回填排队项 itemId（提交后 / 快照到达时调用；修执行中追加消息交互）。 */
  refreshQueuedFromServer(sessionId: string): Promise<void>;
  /**
   * 新建（或 fork 派生）会话并切换。
   * @param opts.atSeq - 消息级「新会话中继续」：从当前会话 fork 到该消息为止；
   *   配合 `opts.fromSeq` 只继承 `[fromSeq, atSeq]`（该轮「提问 + 回复」）；
   *   省略 opts = 顶部/侧栏的空白新会话（保持原 session/create 语义）。
   */
  createNewSession(opts?: { fromSeq?: number; atSeq?: number }): void;
  // removeMessage(id: string): void; // 暂时禁用删除
  /** 按需加载历史 chain（执行过程数据）：用户展开执行过程块时调用，snapshot 时不构建。 */
  loadChain(): void;
}

/* ── 线协议局部精确类型（传输层是 DshJsonValue，这里在 hook 内窄化） ──
 * vendor SessionWireEvent 包络形状：{ type:string, seq:number, time:number(epoch ms),
 *   data: JsonValue, ignorable?:true, surfaceOp?: 'append' | {op:'replace',startSeq,endSeq} }。
 * 传输层只把 data 当通用 JSON，这里全部经 asRecord/asStr/asNum 窄化读取。 */

/** 内部渲染条目（比 ChatMessage 多带 seq，便于按 seq 增补与排序）。 */
interface Entry {
  id: string;
  messageId: string | null;
  role: "user" | "ai";
  text: string;
  /** 思考过程文本（assistant 消息）；user 为 null。 */
  reasoning: string | null;
  at: number;
  seq: number | null;
  /** 消息附带的文件 / 图片块。 */
  attachments: MessageAttachment[];
  /** 打断模式（steer）追加标记（2026-11-04）：true = 不显示为独立气泡、不切轮（useTurns 并入前一轮）。 */
  suppressed?: boolean;
  /** 流式条目专用：本次 attempt 是否已声明 tool-call 块（= 中间输出），见 ChatMessage 同名注释。 */
  streamHasToolCall?: boolean;
}

/* 调用链事件 → 条目（含「请求底座」：系统提示 / 工具定义）的转换逻辑全部在
 * ./chain/chainEntries.ts —— 那里零 runtime import，可直接用 node 对真实会话日志冒烟
 * （.workbuddy/scratch/chain-request-smoke.mjs）。此处只做引入与类型转出，保持既有
 * 导入路径（ChainLog / ChatHistory / useTurns 都从本文件取 ChainEntry）。 */
import type { ChainEntry, CtxItem } from "./chain/chainEntries";
import { toChainWithContext } from "./chain/chainEntries";
export type { ChainEntry, ChainToolInfo } from "./chain/chainEntries";

/* ── DshJsonValue 窄化助手 ── */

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

/** ContentBlock[] → 正式展示文本：仅取 text 块按序 join '\n'（思考文本单独取，见 {@link reasoningOfContent}）。 */
function textOfContent(content: readonly DshJsonValue[]): string {
  const out: string[] = [];
  for (const block of content) {
    const b = asRecord(block);
    if (!b) continue;
    if (asStr(b.type) === "text" && typeof b.text === "string") out.push(b.text);
  }
  return out.join("\n");
}

/**
 * 清洗 intern-s1 泄漏进正文/思考的工具调用特殊 token（2026-11-06 问题2）。
 *
 * 真源实锤（session-28a7b378 seq 18）：intern-s1 把工具调用以
 *   `<|action_start|><|plugin|>` + `{"name":"glob","parameters":{...}}` + `<|action_end|>`
 * 包在 reasoning / text 块里吐出来（不是 DSH 的 tool-call 块，也没有真实结果）。
 * 展示层把它转成一段 json 代码块：token 字面量消失、调用内容照常显示（不丢信息）。
 *
 * 只认这组**精确字面 token**，不做通用尖括号清洗 —— 代码示例里的 `<dependency>`、
 * Java 泛型 `List<String>`、`<think>` 等全部原样保留。未闭合的残留 token（流式半块）
 * 单独删掉。与 chatProjection#sanitizeInternS1ActionTags 同口径（两份实现，注释互指）。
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
 * 开头是 `<ref>\n</think>\n\n以下是…`。这是模型行为，不是渲染 bug；展示层在文本入口剥掉。
 *
 * 只剥**开头**的孤立标签（反复剥直到没有为止，覆盖 `<ref>\n</think>` 组合），不碰正文中段 ——
 * 代码示例里可能出现字面 `<think>` 之类的内容；user 消息不清洗（`<quote>`/`<ref>` 是用户侧
 * 引用载体，有下游解析）。与 chatProjection 的 assistant 分支同口径（两份实现，注释互指）。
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

/** ContentBlock[] → 思考过程文本：仅取 reasoning 块按序 join '\n'。 */
function reasoningOfContent(content: readonly DshJsonValue[]): string {
  const out: string[] = [];
  for (const block of content) {
    const b = asRecord(block);
    if (!b) continue;
    if (asStr(b.type) === "reasoning" && typeof b.text === "string") out.push(b.text);
  }
  return sanitizeInternS1ActionTags(out.join("\n"));
}

/** ContentBlock[] → 消息附带的文件 / 图片块（`file` / `image` 块窄化为展示元数据）。
 * attachmentId 是 DSH 附件存储的引用键，本轮仅作展示层；取真实文件/预览待后端 resolve。 */
function attachmentsOfContent(content: readonly DshJsonValue[]): MessageAttachment[] {
  const out: MessageAttachment[] = [];
  for (const block of content) {
    const b = asRecord(block);
    if (!b) continue;
    const t = asStr(b.type);
    if (t !== "file" && t !== "image") continue;
    const att = asRecord(b.attachment);
    if (!att) continue;
    const isImage = t === "image";
    out.push({
      kind: isImage ? "image" : "file",
      attachmentId: asStr(att.attachmentId) ?? null,
      name: asStr(att.name) ?? (isImage ? "图片" : "附件"),
      bytes: asNum(att.bytes) ?? null,
      mediaType: asStr(att.mediaType) ?? null,
      width: isImage ? (asNum(att.width) ?? null) : null,
      height: isImage ? (asNum(att.height) ?? null) : null,
    });
  }
  return out;
}

/**
 * assistant 流块聚合（对齐官方 assistant.ts 的 updateChunk）：
 * 按 attemptId 维护 blocks: (string|null)[]，text-delta 拼接、reasoning 忽略、
 * block-end 定稿文本；文本 = 非空块按序 join '\n'。
 */
class StreamAggregator {
  private blocks: (string | null)[] = [];
  private reasoning: (string | null)[] = [];
  /**
   * 本次 attempt 是否已声明 tool-call 块（2026-11-07）。
   * 真源 `assistant/message.data.stream` 里，带工具调用的步骤会在 text 块之后出现
   * `{type:'block-start', blockType:'tool-call'}`（约正文开写后 0.6s），
   * 最终答复步骤全程没有；`finish.reason.kind==='tool-calls'` 与 block-end 的类型兜底。
   * 这是流式阶段唯一能区分「中间输出 / 最终答复」的真信号，不靠猜长度或时长。
   */
  private toolCall = false;

  private ensure(index: number): void {
    while (this.blocks.length <= index) this.blocks.push(null);
    while (this.reasoning.length <= index) this.reasoning.push(null);
  }

  apply(chunk: DshJsonValue): void {
    const c = asRecord(chunk);
    if (!c) return;
    const chunkType = asStr(c.type);
    // tool-call 检测必须放在 index 检查之前：finish / 部分 block-start 帧不带 index。
    if (chunkType === "block-start" && asStr(c.blockType) === "tool-call") this.toolCall = true;
    if (chunkType === "block-end") {
      const block = asRecord(c.block);
      if (block && asStr(block.type) === "tool-call") this.toolCall = true;
    }
    if (chunkType === "finish") {
      const reason = asRecord(c.reason);
      if (reason && asStr(reason.kind) === "tool-calls") this.toolCall = true;
    }
    const index = asNum(c.index);
    if (index === undefined) return;
    switch (chunkType) {
      case "block-start":
        this.ensure(index);
        this.blocks[index] = "";
        this.reasoning[index] = "";
        break;
      case "text-delta": {
        this.ensure(index);
        this.blocks[index] = (this.blocks[index] ?? "") + (asStr(c.text) ?? "");
        break;
      }
      case "reasoning-delta": {
        this.ensure(index);
        this.reasoning[index] = (this.reasoning[index] ?? "") + (asStr(c.text) ?? "");
        break;
      }
      case "block-end": {
        this.ensure(index);
        const block = asRecord(c.block);
        if (block && asStr(block.type) === "text") this.blocks[index] = asStr(block.text) ?? "";
        else this.blocks[index] = null;
        if (block && asStr(block.type) === "reasoning") this.reasoning[index] = asStr(block.text) ?? "";
        else this.reasoning[index] = null;
        break;
      }
      default:
        // usage / finish 等忽略
        break;
    }
  }

  text(): string {
    // 正式文本（text 块），不混入推理。
    return this.blocks.filter((b): b is string => b !== null && b.length > 0).join("\n");
  }

  /** 思考过程文本（reasoning 块）。 */
  reasoningText(): string {
    return this.reasoning.filter((b): b is string => b !== null && b.length > 0).join("\n");
  }

  /** 本次 attempt 是否已声明 tool-call 块（= 中间输出，正文后面还有工具调用）。 */
  hasToolCall(): boolean {
    return this.toolCall;
  }
}

/**
 * 打断模式「执行中追加消息」的 rpcId 集合（2026-11-04）。
 *
 * 为什么需要持久化：追加消息发送时带 requestId（= 前端草稿 id），DSH 落历史时
 * `user/message` 事件的 source.rpcId 与之对齐。打断模式下这条消息**不显示、不切轮**，
 * 前端必须能认出它 —— 但「打断追加」这个事实只存在于发送瞬间，重挂载（切页回来）后
 * 历史重放里没有它，所以把 rpcId 记进 localStorage，重放时仍能识别并打 suppressed 标记。
 * rpcId 是 uuid 全局唯一，跨会话无冲突；集合只增不减（上限 {@link STEER_FOLLOWUP_MAX}）。
 */
const STEER_FOLLOWUP_KEY = "dasep.steer-followup-rpcs";
const STEER_FOLLOWUP_MAX = 500;

function readSteerFollowupIds(): string[] {
  try {
    const raw = window.localStorage.getItem(STEER_FOLLOWUP_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

function writeSteerFollowupIds(ids: readonly string[]): void {
  try {
    const next = ids.length > STEER_FOLLOWUP_MAX ? ids.slice(ids.length - STEER_FOLLOWUP_MAX) : ids;
    window.localStorage.setItem(STEER_FOLLOWUP_KEY, JSON.stringify(next));
  } catch {
    // localStorage 不可用（隐私模式/配额）→ 本次会话内 ref 仍生效，仅跨挂载识别失效。
  }
}

/** WireEvent（窄化为 Record）→ 可渲染的定稿条目（不渲染的事件返回 null）。 */
function eventToEntry(
  rec: Record<string, DshJsonValue>,
  steerRpcIds?: ReadonlySet<string>,
): Entry | null {
  if (rec.ignorable === true) return null;
  const type = asStr(rec.type);
  const seq = asNum(rec.seq);
  const time = asNum(rec.time);
  if (seq === undefined || time === undefined) return null;
  const data = asRecord(rec.data);
  if (!data) return null;
  if (type === "user/message") {
    const source = asRecord(data.source);
    // 仅浏览器提交的用户消息（source.kind==='user'）渲染；注入上下文 / 折叠前缀忽略。
    if (asStr(source?.kind) !== "user") return null;
    const content = asArr(data.content) ?? [];
    const text = textOfContent(content);
    if (!text) return null;
    // 打断模式（steer）的执行中追加消息：DSH 必须写进历史（模型上下文），但界面上不显示、
    // 不切轮 —— 打 suppressed 标记，渲染层（useTurns）据此并入前一轮。
    const rpcId = asStr(source?.rpcId);
    const suppressed = rpcId !== undefined && steerRpcIds !== undefined && steerRpcIds.has(rpcId);
    if (suppressed) {
      log.info("识别打断追加消息", {
        op: "steer-suppressed",
        where: "useChatSession.ts#eventToEntry",
        fields: { rpcId, seq },
      });
    }
    // user/message 的 data 本身即 message 对象（含 id=MessageId，见 payload-validation messageValue(data)）。
    return { id: `m:${seq}`, messageId: asStr(data.id) ?? null, role: "user", text, reasoning: null, at: time, seq, attachments: attachmentsOfContent(content), suppressed };
  }
  if (type === "assistant/message") {
    const msg = asRecord(data.message);
    const content = (msg && asArr(msg.content)) ?? [];
    // 正文剥掉开头杂散的 </think>/<ref> 标签（模型把标签当正文吐，2026-11-06 问题4；
    // 见 stripStrayAssistantTags 注释）。剥完为空 → 不投影（如 seq 488 整块只有 </think>）。
    const text = stripStrayAssistantTags(textOfContent(content));
    const reasoning = reasoningOfContent(content);
    if (!text && !reasoning) return null;
    // assistant/message 的 data.message 即 message 对象，id=MessageId。
    return { id: `m:${seq}`, messageId: asStr(msg?.id) ?? null, role: "ai", text, reasoning, at: time, seq, attachments: attachmentsOfContent(content) };
  }
  return null;
}

/**
 * 收集一批 wire 事件里 `surfaceOp=replace` 的折叠区间 —— **只收「用户主动删除」载体**
 * （source.kind='dasep-message-delete'，2026-11-06 收紧）。
 *
 * 为什么加载路径必须自己收：重放（快照 / 翻页 / 缺口补拉）把历史事件整段重建成 durable
 * 列表，重放里既有被替换的原事件也有替换事件本身；不剔除的话被删消息会「切走再回来」
 * 复活（2026-11-02 用户反馈）。
 *
 * 为什么不收压缩折叠区间：压缩 replace 曾把整段历史从视图剔除，用户实报「历史消息没了」；
 * 现口径历史照常显示，压缩位置由投影层 compactions 分隔线表达（与 applyEvent / 链路缓冲
 * 同口径）。系统提示每轮重发的 replace 覆盖的是 system 节点，eventToEntry 不投影，本就无感。
 */
function collectReplaceRanges(records: readonly Record<string, DshJsonValue>[]): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = []
  for (const rec of records) {
    if (asStr(asRecord(asRecord(rec.data)?.source)?.kind) !== "dasep-message-delete") continue
    const op = asRecord(rec.surfaceOp)
    if (!op || asStr(op.op) !== "replace") continue
    const start = asNum(op.startSeq)
    const end = asNum(op.endSeq)
    if (start !== undefined && end !== undefined) ranges.push({ start, end })
  }
  return ranges
}

/** 剔除落在替换区间内的条目（seq 为 null 的流式/乐观条目不受影响）。 */
function dropReplaced(entries: Entry[], ranges: Array<{ start: number; end: number }>): Entry[] {
  if (ranges.length === 0) return entries
  return entries.filter((e) => e.seq === null || !ranges.some((r) => e.seq! >= r.start && e.seq! <= r.end))
}

/**
 * 上下文占用取数（2026-11-05，ContextMeter 数据源）：来自 assistant/message 定稿事件的
 * `data.usage`。占用 = `inputTokens + cacheReadTokens` —— 供应商把缓存命中部分单列
 * （实测：inputTokens:64 + cacheReadTokens:2487，总上下文 ≈2.5k），只看 inputTokens 会
 * 严重低估；totalTokens 还含 outputTokens（不属「已占上下文」）不用。
 * 非本类型事件 / 无 usage / 两项全空 → null（不更新）。
 */
function contextTokensOfEvent(ev: Record<string, DshJsonValue>): number | null {
  if (asStr(ev.type) !== "assistant/message") return null;
  const usage = asRecord(asRecord(ev.data)?.usage);
  if (!usage) return null;
  const input = asNum(usage.inputTokens) ?? 0;
  const cacheRead = asNum(usage.cacheReadTokens) ?? 0;
  return input + cacheRead > 0 ? input + cacheRead : null;
}

/**
 * 压缩释放的 token 数（2026-11-06 修复「压缩后上下文用量不变」）。
 * `compaction/summary` 携带 `shadowedTokenCount`（被折叠消息释放的上下文 token），
 * 即本次压缩让上下文窗口**减少**的体量。它在快照回放 / 增量路径里作为「减量」叠加到
 * contextTokens 上 —— 否则压缩在发生、且无后续 assistant/message 刷新用量时，
 * 上下文用量读数会一直停在压缩前的旧值（用户实报「压缩后上下文用量没有变化」）。
 */
function compactionReleaseOfEvent(ev: Record<string, DshJsonValue>): number | null {
  if (asStr(ev.type) !== "compaction/summary") return null;
  const n = asNum(asRecord(ev.data)?.shadowedTokenCount);
  return n != null && n > 0 ? n : null;
}

/** 可选的附件注入：把发送前的暂存附件上传并序列化为 prompt content part（由 useChatAttachments 提供）。 */
export interface ChatSessionOptions {
  /** 发送前调用：上传全部暂存附件，返回 DSH prompt content part；空列表返回 []。 */
  attachmentParts?: (sessionId: string) => Promise<readonly DshPromptContentPart[]>;
  /** 发送成功后调用：清空附件暂存。 */
  onAttachmentsConsumed?: () => void;
  /**
   * 窗口归属，决定会话状态实例落在哪个桶（`scope:sessionId`）。
   * 主任务对话 `main`（默认）/ 数字员工单聊 `dm` / 群聊 `team`。
   * ★ 共用组件靠这个参数隔离：三类窗口同时打开时不会互相覆写模型 / 模式 / 权限 / 投影。
   */
  scope?: SessionScope;
}

export function useChatSession(sessionId: string | null, opts?: ChatSessionOptions): ChatSession {
  // 附件序列化/清空回调：用 ref 持有，避免 submit 因依赖变化频繁重建。
  const attachmentPartsRef = useRef(opts?.attachmentParts);
  attachmentPartsRef.current = opts?.attachmentParts;
  const onConsumedRef = useRef(opts?.onAttachmentsConsumed);
  onConsumedRef.current = opts?.onAttachmentsConsumed;

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  /** 当前 error 的语义分类：'max-tokens'=输出被截断（非失败，全局提示用 info），其余='error'。 */
  const [errorKind, setErrorKind] = useState<"error" | "max-tokens" | null>(null);
  const [streaming, setStreaming] = useState(false);
  // 当前是否有一个正在执行的轮次（提交后 → true；该轮结束 turn/end → false）。
  // 供「思考执行」折叠块判断"执行步骤阶段（展开）/ 输出正文（折叠二级）/ 本轮结束（折叠一级）"。
  const [working, setWorking] = useState(false);
  /**
   * 「已提交、受理中」（prompt 请求在途，尚未拿到 turn/start）。
   *
   * 为什么单独一个状态：`client.prompt()` 是**一次 RPC**，真机实测要 4~5 秒才返回
   * （2026-11-20 13:30:54 发送 → 13:30:59 返回）。这段时间里 `working` 还是 false，
   * 乐观提问气泡已经上屏，`useTurns` 就把这一轮判成「已结束且无 AI 正文」→ 界面先闪
   * 「回复中断：回复被中断，请稍后重试」+「思考执行 · 共用时 0s」，等 prompt 返回才切成
   * 「正在执行」（用户截图实报「先回复中断、后正在执行」）。渲染层把「受理中」与
   * 「执行中」同看待（见 Chat.tsx 的 working 合并），这 4~5 秒就显示准备态而不是中断。
  */
  const [submitting, setSubmitting] = useState(false);
  // 最近一轮是否以「用户停止」结束：DSH 中断时 turn/end 的 reason.kind === 'aborted'。
  // 供 UI 在该轮显示「已停止」（如头行/消息尾标记）；新一轮开始即复位。
  const [stopped, setStopped] = useState(false);
  // 最近一轮是否被 host 硬停：连续调用未启用工具达上限 → host 拒绝本回合后续工具调用、
  // 强制模型输出当前结论（优雅收尾）。供 UI 在该轮显示「已停止 · 能力受限」；新一轮开始即复位。
  const [hardStopped, setHardStopped] = useState(false);
  // 实时重试状态（2026-11-05v2）：模型请求限流/失败时 DSH 按 policy 自动重试，并**实时**发来
  // llm/retry 事件。这里在事件源头部直接拦截，用独立 state 驱动 UI —— 确保「限流/出错」一旦发生
  // 就**立即**在界面输出原因（而不是干等转圈、或等整轮结束才回溯）；不依赖投影层、不随流式块
  // 挂载抖动丢失（限流重试时每次 start→abandoned 会让 aiMsg 在 null/非空间反复跳，投影层回溯会丢）。
  const [retrying, setRetrying] = useState<{
    attempt: number;
    max: number;
    code: string;
    message?: string;
  } | null>(null);
  // 本轮因重试耗尽而最终失败的原因（精确绑定到当前轮 userSeq，不污染历史轮）：ended 轮次无 AI
  // 输出时，兜底执行块据此显示「模型限流，已重试 N 次仍无回复」而非空白。
  const [retryFailure, setRetryFailure] = useState<{
    seq: number;
    attempt: number;
    max: number;
    code: string;
    message?: string;
  } | null>(null);
  // /compact 命令的行内状态（2026-11-06）：compacting → done/failed，显示在聊天流中作为分隔线。
  const [compactionStatus, setCompactionStatus] = useState<"compacting" | "done" | "failed" | null>(null);
  // retrying 的最新值（供 turn/end 闭包读取，避免 useCallback 依赖过期导致读不到最新重试信息）。
  const retryingRef = useRef<typeof retrying>(null);
  retryingRef.current = retrying;
  // 上下文占用（2026-11-05，ContextMeter 数据源）：最后一次模型请求的完整上下文 token 数。
  // 快照回放与增量事件都会经过采集点（见 contextTokensOfEvent），始终取最新一条 usage。
  const [contextTokens, setContextTokens] = useState<number | null>(null);
  // 当前活跃轮的 userSeq：user/message 到达时更新；turn/end 时把 retryFailure 绑定到它。
  const currentTurnSeqRef = useRef<number>(-1);
  // 调用链（每次模型交互 + 工具调用），随 follow 事件追加。
  const [chain, setChain] = useState<ChainEntry[]>([]);
  // 原始事件流（投影层输入）：与 chain 分离，不受「思考执行链」开关控制。
  const [events, setEvents] = useState<readonly ProjectionEvent[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // 最近一次成功提交、等待回复中/超时未产出的用户文本：供「重试本消息」条件渲染与重发。
  const [retryableText, setRetryableText] = useState<string | null>(null);
  /** 客户端「自动停止」的原因（30s 首帧超时 / 静默看门狗）。
   *  DSH 侧这类停止只会记 `turn/end reason.kind=aborted`（用户点了停止也是同一种），
   *  投影里 `endMessage` 恒为 null → 气泡上只剩「回复中断」四个字，用户不知道发生了什么
   *  （2026-11-15 实报：「回复中断」后面应该带上错误信息）。这里把**客户端真实原因**留给渲染层，
   *  由 ChatHistory 只挂在「最后一轮」上，避免污染历史轮。用户手动停止时清空 → 保持中性。 */
  const [abortReason, setAbortReason] = useState<string | null>(null);
  // ── 执行中追加：已发送、正排在 DSH 队列里等待执行的本地 FIFO 镜像 ──
  // 草稿点「发送」且受理成功 → enqueueFollowup 入队；DSH 开始处理（turn/start）→ 移出第一条；
  // itemId 由 follow 流 `agent/inbox/spliced` 事件回填（updateQueue 依赖它）。
  const [queuedFollowups, setQueuedFollowups] = useState<readonly QueuedFollowup[]>([]);
  const queuedRef = useRef<QueuedFollowup[]>([]);
  // ── T5 并发闸门（详见 store/gateAdmission.ts）──
  // 排队位次（null = 没在排队）：非空时 Composer 上方显示「排队中」条 + 取消入口。
  const [gateQueue, setGateQueue] = useState<{ position: number } | null>(null);
  /** 本会话当前持有的槽位票（空串 = 闸门关闭/未过闸）。 */
  const gateTicketRef = useRef<string>("");
  /** true = 本轮已经真的开始（prompt 受理）。用来区分「回合结束该释放」与「还没发过」。 */
  const gateArmedRef = useRef(false);
  /** 租约续期的停止函数（在飞每 30s 续一次；不续则 host 端 120s 后回收槽位）。 */
  const gateLeaseStopRef = useRef<(() => void) | null>(null);
  /** 排队等待的取消信号（用户点「取消排队」→ abort）。 */
  const gateAbortRef = useRef<AbortController | null>(null);
  // 当前真正 follow 的 sessionId（侧栏选中 / 本地新建统一收敛到这一个）。
  const [activeId, setActiveId] = useState<string | null>(sessionId);
  const activeIdRef = useRef<string | null>(activeId);
  activeIdRef.current = activeId;
  /**
   * 会话状态实例键：本窗口看哪个对话，就订阅哪个实例。
   * 主任务对话的 4 个会话级组件（ModelPicker / 模式 / 权限 / 工作空间）都算同一个 key，
   * 因此它们共享本 hook 领的这份租约与那一次加载；员工单聊/群聊 scope 不同，桶天然隔离。
   * ⚠️ 只管会话元数据 + 投影，草稿 / messages / streaming 全在本 hook 自己的 state 里，
   *    租约释放（切页面）不会动它们任何一根毫毛。
   */
  const scope: SessionScope = opts?.scope ?? "main";
  const stateKey = conversationKey(scope, activeId);
  // 员工窗口没有会话级 meta UI：只占实例不发 RPC，投影由 follow 快照回写。
  useSessionStateLease(stateKey, activeId, true, scope === "main");

  // 内部可变状态放 ref，避免高频流帧触发额外渲染；flush() 一次性推到 React。
  const durableRef = useRef<Entry[]>([]);
  const streamRef = useRef<Entry | null>(null);
  const aggRef = useRef<StreamAggregator>(new StreamAggregator());
  // 发送给模型的对话上下文（重构提示词用；关闭调用链时不维护）。
  const ctxRef = useRef<CtxItem[]>([]);
  const optimisticRef = useRef<Entry[]>([]);
  // 打断模式「执行中追加消息」的 rpcId 集合（自 localStorage 初始化，跨挂载识别重放；
  // 见模块级 STEER_FOLLOWUP_KEY 说明）。
  const steerFollowupIdsRef = useRef<Set<string>>(new Set(readSteerFollowupIds()));
  const removedRef = useRef<Set<string>>(new Set());
  const cursorRef = useRef<number>(-1);
  const pendingSeqRef = useRef<number | null>(null);
  // 最近一次已应用事件的 seq（gap 检测基准）。snapshot 帧设为快照尾 cursor，事件帧推进。
  const lastEventSeqRef = useRef<number>(-1);
  // 事件缺口自动补拉进行中标志（防并发重复补拉）。
  const repairingRef = useRef(false);
  // 最近一次成功提交的用户文本：超时后供「重试本消息」重新 submit。
  const lastUserTextRef = useRef<string | null>(null);
  const followCloseRef = useRef<(() => void) | null>(null);
  // 当前已开流的会话 id：同一会话重复触达（StrictMode 双挂载 / 无关 state 变化引发的
  // effect 重跑）不再重开流 —— 重开一次就是服务端重新物化一次。
  const followedSidRef = useRef<string | null>(null);
  // 待执行的「开流」防抖定时器（切会话时清掉上一次，保证只开最后那一次）。
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 打开世代：每次实际建立流自增。旧流回调凭世代校验丢弃迟到帧，
  // 根治「快速切换会话 / 断流重试时旧流 snapshot/事件帧污染新会话视图」（对齐 vendor openGeneration 防呆）。
  const followGenRef = useRef(0);
  // 断流自动重连：退避定时器与已尝试次数（对齐 vendor resync；超过上限转入错误态交用户重试）。
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const followAttemptRef = useRef(0);
  const createPromiseRef = useRef<Promise<string | null> | null>(null);
  const aliveRef = useRef(true);
  // 等待模型首次回复的超时状态：submit 成功后挂起，收到 assistant 帧/事件即清除；超时触发兜底提示。
  const pendingRef = useRef<{ requestId: string; timer: ReturnType<typeof setTimeout> | null; fired: boolean } | null>(null);
  // ── 「链路静默」看门狗（本轮长时间无任何帧 → 自动兜底，见 checkIdle）──────────
  // working 是 React state，看门狗定时器里需要**同步**读执行态 → 用 ref 镜像。
  const workingRef = useRef(false);
  workingRef.current = working;
  /** 最近一次**真实链路活动**（事件帧 / 流块帧，**不含** snapshot）的时间戳（epoch ms）。 */
  const lastActivityAtRef = useRef(0);
  /** 已发出但尚未回收的 tool/call 数（>0 = 工具在跑或等审批 → 用放宽阈值）。 */
  const pendingToolsRef = useRef(0);
  /**
   * 本轮是否出现过 **provider 自带工具**（`opencode:bash` 这类带命名空间的工具名）。
   * 非 0 = 上游正在自己跑工具 → 看门狗改用 {@link TURN_PROVIDER_TOOL_IDLE_TIMEOUT_MS}。
   * 轮次边界（turn/end / 新一轮 user/message）归零。
   */
  const providerToolAtRef = useRef(0);
  // auto 档 light 模式「模型调用了当前会话不可用本地工具」的连续计数：达上限 → 顶部弹 banner；
  // 成功工具调用 / 新用户轮次 → 归零（见 applyEvent）。warnedRef 保证同一连续失败串只弹一次。
  const notFoundRef = useRef(new ToolNotFoundCounter());
  const notFoundWarnedRef = useRef(false);
  /** 看门狗巡检定时器（working 期间存在）。 */
  const idleTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // snapshot 原始事件记录（延迟构建 chain 用：历史加载时不遍历构建执行过程，展开时才构建）。
  const snapshotRecordsRef = useRef<Record<string, DshJsonValue>[]>([]);
  // chain 是否已按需加载过（避免重复构建）。
  const chainLoadedRef = useRef(false);
  // ── 局部渲染支撑（P0 性能优化）────────────────────────────────────────────
  // 消息对象缓存：Entry 引用未变 → 复用上次生成的 ChatMessage。配合子组件 React.memo，
  // 模型回复流式时只有变化的那条消息对象引用变化 → 只重渲染该条（局部渲染）。
  const messageCacheRef = useRef(new Map<string, { entry: Entry; msg: ChatMessage }>());
  // chain 增量缓冲：applyEvent 只追加到 ref，flush 时与消息同帧一次性提交。
  // 避免 chain 引用每帧变化 → useTurns 依赖 chain 每帧全量重算 → 拖累整页渲染。
  const chainBufRef = useRef<ChainEntry[]>([]);
  // RAF 合并：流式高频事件帧最多每帧（~16ms）一次 React 提交，杜绝「每网络帧全量渲染」。
  const rafPendingRef = useRef(false);
  const rafIdRef = useRef<number | null>(null);
  // ── 事件流收集（投影层输入，P0-A）──────────────────────────────────────────
  // 始终收集（便宜）：buf 原地 push + 脏标志；commit 时按需排序并换新引用提交。
  const eventsBufRef = useRef<ProjectionEvent[]>([]);
  const eventsDirtyRef = useRef(false);
  const eventsNeedSortRef = useRef(false);

  /** snapshot：整窗替换事件缓冲。 */
  const resetEvents = useCallback((evs: readonly ProjectionEvent[]) => {
    eventsBufRef.current = evs.slice();
    eventsNeedSortRef.current = false;
    eventsDirtyRef.current = true;
  }, []);

  /** 增量事件：原地 push；乱序（gap 补拉后到）置排序标志，commit 时统一排。 */
  const pushEventRecord = useCallback((rec: Record<string, DshJsonValue>) => {
    const buf = eventsBufRef.current;
    const seq = asNum(rec.seq);
    const tailSeq = buf.length > 0 ? asNum(buf[buf.length - 1].seq) : undefined;
    buf.push(rec);
    if (seq !== undefined && tailSeq !== undefined && seq < tailSeq) eventsNeedSortRef.current = true;
    eventsDirtyRef.current = true;
  }, []);

  /** 翻页 / 补拉：并入头部（page 记录顺序不保证升序，排序兜底）。 */
  const mergeEventRecords = useCallback((evs: readonly ProjectionEvent[]) => {
    if (evs.length === 0) return;
    eventsBufRef.current = [...evs, ...eventsBufRef.current];
    eventsNeedSortRef.current = true;
    eventsDirtyRef.current = true;
  }, []);

  /** commit 内提交事件缓冲：脏则（必要时先排序）换新引用 setEvents。 */
  const commitEvents = useCallback(() => {
    if (!eventsDirtyRef.current) return;
    eventsDirtyRef.current = false;
    let arr = eventsBufRef.current;
    if (eventsNeedSortRef.current) {
      eventsNeedSortRef.current = false;
      arr = arr.slice().sort((a, b) => (asNum(a.seq) ?? 0) - (asNum(b.seq) ?? 0));
      eventsBufRef.current = arr;
    }
    setEvents(arr.slice());
  }, []);

  const { currentPath, defaultPath } = useWorkspace();
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;
  const defaultPathRef = useRef(defaultPath);
  defaultPathRef.current = defaultPath;

  /** Entry → 渲染用 ChatMessage（带附件；乐观/流式消息 attachments 为空数组）。 */
  const toMessage = (e: Entry): ChatMessage => ({
    id: e.id,
    messageId: e.messageId,
    role: e.role,
    text: e.text,
    reasoning: e.reasoning,
    seq: e.seq,
    at: new Date(e.at),
    attachments: e.attachments ?? [],
    // 打断模式（steer）追加标记必须透传：useTurns 凭它不切轮、并入前一轮
    // （此前丢失导致追加消息在 user/message 到达后重新显示为独立气泡 + 切新轮）。
    suppressed: e.suppressed,
    // 流式中间输出分流信号：必须透传，ChatHistory 据此把正文放进执行块而非气泡。
    streamHasToolCall: e.streamHasToolCall,
  });

  /** 把内部 ref 状态拍平为渲染用 ChatMessage[] 并提交（单帧合并，局部渲染）。 */
  const commit = useCallback(() => {
    const out: ChatMessage[] = [];
    const removed = removedRef.current;
    const cache = messageCacheRef.current;
    const durable = [...durableRef.current].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    // durable / optimistic 条目：Entry 引用未变 → 复用上次 ChatMessage（引用稳定 → memo 生效）。
    for (const e of durable) {
      if (removed.has(e.id)) continue;
      const c = cache.get(e.id);
      if (c && c.entry === e) {
        out.push(c.msg);
      } else {
        const m = toMessage(e);
        cache.set(e.id, { entry: e, msg: m });
        out.push(m);
      }
    }
    const s = streamRef.current;
    if (s && !removed.has(s.id)) {
      // 流式条目内容原地更新（text/reasoning 逐块变化）→ 每次重建，保证渲染到最新内容；
      // 它也是流式时唯一引用变化的条目 → 只有这条消息重渲染（局部渲染的核心）。
      out.push(toMessage(s));
    }
    for (const e of optimisticRef.current) {
      if (removed.has(e.id)) continue;
      const c = cache.get(e.id);
      if (c && c.entry === e) {
        out.push(c.msg);
      } else {
        const m = toMessage(e);
        cache.set(e.id, { entry: e, msg: m });
        out.push(m);
      }
    }
    // 清理缓存中已不在视图的消息（乐观定稿 / surfaceOp 折叠 / 移除等），防泄漏。
    const alive = new Set(out.map((m) => m.id));
    for (const id of [...cache.keys()]) {
      if (!alive.has(id)) cache.delete(id);
    }
    setMessages((prev) => {
      // 逐项引用全同 → 复用 prev（state 引用不变 → React 跳过本轮渲染）。
      // 无变化帧（如仅 status 波动）与历史稳定帧（消息内容未变）都不再触发全量重渲染。
      if (prev.length === out.length && prev.every((m, i) => m === out[i])) return prev;
      return out;
    });
    setChain((prev) => (prev === chainBufRef.current ? prev : chainBufRef.current));
    // 事件缓冲（投影层输入）与消息/链同帧提交。
    commitEvents();
  }, [commitEvents]);

  /** flush：RAF 合并提交（高频流帧最多每帧一次 React 提交）。 */
  const flush = useCallback(() => {
    if (rafPendingRef.current) return;
    rafPendingRef.current = true;
    rafIdRef.current = requestAnimationFrame(() => {
      rafPendingRef.current = false;
      rafIdRef.current = null;
      commit();
    });
  }, [commit]);

  /** 清除等待模型回复的挂起状态。返回 true 表示此前已超时提示过（收到回复 → 顺带清掉兜底错误）。 */
  /**
   * 清掉「等待首回复」挂起（含定时器）。返回值 = 挂起是否存在且**已 fire 过**：
   * true 仅表示「30s 超时曾经触发过」（用于迟到回复/迟到完成时清错误提示），
   * **不代表**「成功清理」—— 回复到达路径不能拿它当清除条件（2026-11-09 修复）。
   */
  const clearPending = useCallback((): boolean => {
    const p = pendingRef.current;
    if (p?.timer) clearTimeout(p.timer);
    pendingRef.current = null;
    return p?.fired === true;
  }, []);

  /**
   * 记录一次「真实链路活动」（供静默看门狗刷新计时）。
   *
   * ⚠️ 只由事件帧 / 流块帧触发，**snapshot 不算** —— 否则断流重连每次重传快照都会刷新计时，
   * 真卡死（后端已无进行中的尝试、一直重连）反而永远判不出来。
   */
  const touchActivity = useCallback(() => {
    lastActivityAtRef.current = Date.now();
  }, []);

  // openFollowStream / startFollow 依赖 handleFrame，声明后移到 handleFrame 之后（见下）。

  /** 应用一条持久事件（增量）。 */
  const applyEvent = useCallback(
    (rec: Record<string, DshJsonValue>) => {
      if (rec.ignorable === true) return;
      // 调用链收集受「思考执行链」开关控制：开启时增量收集模型交互 / 工具调用事件；
      // 关闭时直接丢弃（不构建、不追加），避免占用性能。
      const chainEntry = collectChainEnabled() ? toChainWithContext(rec, ctxRef.current) : null;
      if (chainEntry) chainBufRef.current = [...chainBufRef.current, chainEntry];
      // surfaceOp=replace：**只有用户主动删除的载体**才把被遮蔽 seq 的历史条目从链缓冲剔除
      // （重构 ctx 的移除在 toChainWithContext 内完成；本帧随后 flush() 一并提交 UI）。
      // 系统提示每轮重发 / compaction 折叠是 DSH 内部 surface 维护，链路是历史回放，
      // 不该把上一轮真实发过的条目抹掉（与 chainEntries.buildChainFromRecords 同口径）。
      const replaceOp = asRecord(rec.surfaceOp);
      const isDeleteCarrier = asStr(asRecord(asRecord(rec.data)?.source)?.kind) === "dasep-message-delete";
      if (isDeleteCarrier && replaceOp && asStr(replaceOp.op) === "replace") {
        const rStart = asNum(replaceOp.startSeq);
        const rEnd = asNum(replaceOp.endSeq);
        if (rStart !== undefined && rEnd !== undefined && chainBufRef.current.some((e) => e.seq >= rStart && e.seq <= rEnd)) {
          chainBufRef.current = chainBufRef.current.filter((e) => !(e.seq >= rStart && e.seq <= rEnd));
        }
      }
      const type = asStr(rec.type);
      const seq = asNum(rec.seq);
      // 跨实例镜像清理（问题4）：本轮结束整会话清空；提问已被 claim 则按 rpcId 撤掉。
      // 只处理增量事件帧；快照重放走 handleFrame 里的 claimedRpcIds 对账。
      if (type === "turn/end") clearPendingSubmit(activeIdRef.current ?? "");
      else if (type === "user/message") {
        const claimedRpcId = asStr(asRecord(asRecord(rec.data)?.source)?.rpcId);
        if (claimedRpcId) clearPendingSubmit(activeIdRef.current ?? "", claimedRpcId);
      }
      // compaction 事件（手动 /compact 和自动压缩都会产生）：用于聊天流显示行内分隔线。
      if (type === "compaction/start") {
        setCompactionStatus("compacting");
      } else if (type === "compaction/summary") {
        setCompactionStatus("done");
        // 注：视图不再按压缩 replace 折叠历史（2026-11-06 收紧），压缩不产生「加载更早」
        // 空间，hasMore 交给快照/翻页帧（frame.hasMore / page.hasMore）自然驱动。
      } else if (type === "compaction/end") {
        // 失败压缩只有 start/end + error、不产 summary/checkpoint（见 chatProjection 注释）。
        // 不置 failed 就会永久停在 compacting；而即时分隔线恢复后这会让用户一直看到
        // 「正在压缩上下文…」——必须在这里收口成失败态（2026-11-19）。
        const err = asStr(asRecord(rec.data)?.error);
        if (err !== undefined && err !== "") setCompactionStatus("failed");
      }
      // 工具调用计数（供静默看门狗：有未回收的 tool/call 时用放宽阈值，长命令 / 等审批不算卡死）。
      if (type === "tool/call") pendingToolsRef.current += 1;
      else if (type === "tool/result") pendingToolsRef.current = Math.max(0, pendingToolsRef.current - 1);
      // provider 自带工具的正信号：审批事件里出现「命名空间:方法」形式的工具名（`opencode:bash`），
      // 说明执行权在上游、DSH 侧看不到 tool/call/result → 标记本轮，看门狗改用 5 分钟阈值。
      if (type === "user/message") providerToolAtRef.current = 0;
      if (type === "approval/asked" || type === "approval/decided") {
        const d = asRecord(rec.data);
        const tn = asStr(d?.toolName) ?? asStr(asRecord(d?.request)?.toolName);
        if (tn !== undefined && tn.includes(":")) providerToolAtRef.current = Date.now();
      }
      // auto 档 light 模式「模型调用了当前会话不可用工具」的兜底计数：host 侧已在 tools/pre-execute
      // 拦截为合成工具结果，并在文本前缀打上 NOT_FOUND_SENTINEL。这里据此识别、**按轮累计**
      // （成功工具调用不归零——实测模型会交替「todo_write 失败 / write 成功」，成功归零导致
      // 永远到不了上限、死循环到 loop-breaker 硬顶才停），达上限 → 顶部弹 banner 提示开启
      // 「高级推理」；新轮次（user/message / turn/end）归零。
      if (type === "tool/result") {
        const tmsg = asRecord(asRecord(rec.data)?.message);
        const tcontent = asArr(tmsg?.content) ?? [];
        const ttext = tcontent
          .map((c) => asStr(asRecord(c)?.text) ?? "")
          .filter((t) => t.length > 0)
          .join("\n");
        if (isToolNotFoundResult(ttext)) {
          const reached = notFoundRef.current.hit();
          const m = ttext.match(/工具\s+(\S+?)\s+(?:不存在|未启用)/);
          log.warn("模型调用了当前会话不可用的工具（auto 档 not-found 兜底）", {
            op: "tool-not-found",
            where: "useChatSession.ts#applyEvent",
            fields: { attempted: m ? m[1] : "(unknown)", seq },
          });
          // 每轮只弹一次 banner（避免每次重试都弹）；同时标记本轮被 host 硬停
          // （host 在达上限后拒绝后续工具调用、强制模型输出当前结论）——UI 据此显示
          // 「已停止 · 能力受限」，而不是让用户看到一轮无限转圈（2026-10-16 增强）。
          if (reached && !notFoundWarnedRef.current) {
            notFoundWarnedRef.current = true;
            setHardStopped(true);
            toast(USER_BANNER_TEXT, { kind: "info" });
          }
        }
      }
      // turn/end：一个 turn（用户提问的完整处理，含最终回复）结束 → 本轮不再执行，结束 working。
      if (type === "turn/end") {
        // 轮次边界：工具计数归零（异常路径下可能有 call 未配 result，别让它长期抬高阈值）。
        pendingToolsRef.current = 0;
        providerToolAtRef.current = 0;
        // 失败尝试收尾不再立即清块（防重试闪烁，见 applyStreamFrame end 分支）→ 轮次结束时
        // 统一收尾：仍挂着**空**流式条目（无任何可见产出，如限流重试全失败）→ 清掉，
        // 交给 ChatHistory 的「无输出轮次」兜底执行块渲染；有内容的条目不动（中断定稿
        // assistant/message 事件随后到达，走 pendingSeq 常规路径）。
        const leftover = streamRef.current;
        if (leftover && leftover.text.trim() === "" && (leftover.reasoning ?? "").trim() === "") {
          streamRef.current = null;
          setStreaming(false);
        }
        // 轮次边界：not-found 计数归零（按轮累计语义，与 host 侧 turn 边界检测一致）。
        notFoundRef.current.reset();
        notFoundWarnedRef.current = false;
        setWorking(false);
        // 本轮若带着「重试中」结束（限流重试耗尽 / 最终失败），把原因绑定到当前轮 userSeq，
        // 交给 ChatHistory 兜底执行块显示终态（避免空白）；随后清掉「重试中」标记。
        if (retryingRef.current) {
          setRetryFailure({
            seq: currentTurnSeqRef.current,
            attempt: retryingRef.current.attempt,
            max: retryingRef.current.max,
            code: retryingRef.current.code,
            // 存用户可读描述（llm/retry 的 failure.message 同样是「429: {json}」形态，
            // 原样进 title 会显示 JSON —— 与 turn/end 终态同一套 describe 口径）。
            message: describeModelError(retryingRef.current.message, retryingRef.current.code),
          });
        }
        setRetrying(null);
        // ⚠️ 此处**不复位** hardStopped：其显示条件是「本轮已结束（!active）且被硬停」——
        // turn/end 后正是标记该出现的时机；复位交给新一轮开始（submit / user/message）。
        // 本轮是否为「用户手动停止」：DSH 收敛中断时把 reason 记为
        // {kind:'aborted', reason:{kind:'user'}}；正常结束/报错不是 aborted。
        const endReason = asRecord(asRecord(rec.data)?.reason);
        const rk = asStr(endReason?.kind);
        setStopped(rk === "aborted");
        // 模型调用链**报错结束**（reason.kind==='error'）：立即停止本轮（DSH 已收敛），
        // 并在页面顶部弹出全局错误提示（toast 常驻，用户手动关闭）——绝不静默。
        if (rk === "error") {
          const errInfo = asRecord(endReason?.error);
          const code = asStr(errInfo?.code);
          const rawMsg = asStr(errInfo?.message) || "模型调用失败，请重试或检查模型配置";
          // 立即停止链路：清掉超时挂起、清掉残留流式块、标记可重试。
          clearPending();
          streamRef.current = null;
          pendingSeqRef.current = null;
          setStreaming(false);
          const friendly = describeModelError(rawMsg, code);
          setError(friendly);
          setErrorKind("error");
          setRetryableText(lastUserTextRef.current);
          // 2026-11-18：错误原因同样落盘留痕。DSH 的 turn/end error 只在本次事件里带原因，
          // 刷新 / 切会话回来后投影里往往拿不到（限流轮的 `turnError` 更是 null）→
          // 气泡上又变成一句没有原因的「回复中断」。与自动停止共用同一份本地留痕。
          persistAbortReason(activeIdRef.current, friendly, currentTurnSeqRef.current);
          log.error("模型回合报错结束", {
            op: "turn-error",
            where: "useChatSession.ts#applyEvent",
            fields: { seq, code: code ?? null, message: rawMsg },
          });
          // toast 由 Chat.tsx 的 session.error effect 统一弹出（常驻，手动关闭）。
        } else if (rk === "max-tokens") {
          // 输出达到上限被截断：停止残留流式块，全局提示。
          clearPending();
          streamRef.current = null;
          pendingSeqRef.current = null;
          setStreaming(false);
          const friendly = "回复达到模型最大输出长度，已被截断。可调整模型配置或拆分为更短的问题后重试。";
          setError(friendly);
          setErrorKind("max-tokens");
          setRetryableText(lastUserTextRef.current);
          // 同上：截断原因也要在刷新后仍可见。
          persistAbortReason(activeIdRef.current, friendly, currentTurnSeqRef.current);
          log.warn("模型输出达到 max-tokens 上限", {
            op: "turn-max-tokens",
            where: "useChatSession.ts#applyEvent",
            fields: { seq },
          });
        } else if (rk === "completed") {
          // 正常完成：清掉超时挂起（如果之前超时 fired 过，顺带清掉错误提示）。
          const cleared = clearPending();
          if (cleared) {
            setError(null);
            setErrorKind(null);
            setRetryableText(null);
          }
        }
        // aborted：用户主动停止，不弹错误、不重试。
      }
      // turn/start：DSH 开始处理下一条排队消息（FIFO）→ 移出本地镜像第一条（已被 claim）。
      // 仅镜像非空时移除——普通发送（非排队）的回合此时镜像为空，不受影响。
      if (type === "turn/start") {
        // 新一轮开始：清掉上一轮残留的重试标记（无论是否排队消息触发的 turn）。
        setRetrying(null);
        setRetryFailure(null);
        if (queuedRef.current.length > 0) {
          queuedRef.current = queuedRef.current.slice(1);
          setQueuedFollowups([...queuedRef.current]);
        }
      }
      // surfaceOp=replace：**只有用户主动删除的载体**才移除视图中 seq ∈ [startSeq,endSeq] 的
      // 已渲染消息（2026-11-06 收紧口径）。压缩折叠（compact-checkpoint）不再剔视图：真机自动
      // 压缩 replace [14,492] 曾把整段历史 + 执行中轮次的 user 消息一并删掉 → 「历史消息没了 /
      // 执行块共用时 0s、无 token 用量」（用户实报）。历史照常显示，压缩位置由投影层的
      // 「✓ 上下文已压缩」分隔线表达；与链路缓冲（:866 起的 isDeleteCarrier 判据）同口径。
      if (isDeleteCarrier) {
        const op = asRecord(rec.surfaceOp);
        if (op && asStr(op.op) === "replace") {
          const start = asNum(op.startSeq);
          const end = asNum(op.endSeq);
          if (start !== undefined && end !== undefined) {
            durableRef.current = durableRef.current.filter((e) => e.seq === null || e.seq < start || e.seq > end);
          }
        }
      }
      // 乐观用户消息对账：到达的 user/message 带 rpcId → 撤掉对应乐观消息。
      if (type === "user/message") {
        // 用户新轮次 → not-found 连续计数归零（避免上一轮失败串影响本轮阈值判定）。
        notFoundRef.current.reset();
        notFoundWarnedRef.current = false;
        // 用户新轮次 → hardStopped 复位（新一轮不再显示上一轮的「已停止」标记）。
        setHardStopped(false);
        const source = asRecord(asRecord(rec.data)?.source);
        const rpcId = asStr(source?.rpcId);
        if (rpcId) {
          optimisticRef.current = optimisticRef.current.filter((e) => e.id !== `rpc:${rpcId}`);
          // 兜底移除：该消息已被 claim 并写入会话（user/message 到达），不再属于排队项。
          const qIdx = queuedRef.current.findIndex((q) => q.id === rpcId);
          if (qIdx >= 0) {
            queuedRef.current = queuedRef.current.filter((q) => q.id !== rpcId);
            setQueuedFollowups([...queuedRef.current]);
          }
        }
      }
      // agent/inbox/spliced：DSH 若带 inserted（含 source.rpcId）则回填 itemId（兜底路径）。
      // 注意：真机当前 spliced 是 claim 事件（inserted 空数组），此路径通常不触发；
      // 主回填走 inbox 投影（见 syncQueuedFromProjection）。
      if (type === "agent/inbox/spliced") {
        const spliced = asRecord(rec.data);
        const inserted = asArr(spliced?.inserted) ?? [];
        let touched = false;
        for (const m of inserted) {
          const mRec = asRecord(m);
          const src = asRecord(mRec?.source);
          const rpcId = asStr(src?.rpcId);
          const mid = asStr(mRec?.id);
          if (rpcId === undefined || mid === undefined) continue;
          const qIdx = queuedRef.current.findIndex((q) => q.id === rpcId && q.itemId === undefined);
          if (qIdx >= 0) {
            queuedRef.current[qIdx] = { ...queuedRef.current[qIdx], itemId: mid };
            touched = true;
          }
        }
        if (touched) setQueuedFollowups([...queuedRef.current]);
      }
      // assistant/message 到达：若正是流式块等待的定稿 seq → 删流式块；否则有流式块也先删。
      if (type === "assistant/message") {
        const recData = asRecord(rec.data);
        const msg = asRecord(recData?.message);
        // 收到定稿回复 = 本轮已产出结果：无条件清掉「等待首回复」挂起、错误与可重试标记。
        // （旧实现只在 30s 超时已 fire 过才清 —— clearPending 返回 fired===true，
        //  正常回复先于超时到达时 cleared=false，retryableText 自 submit 起一直残留，
        //  模块单聊每轮结束都误显示「上次发送未收到回复，可重试」，2026-11-09 用户实报。）
        clearPending();
        setError(null);
        setErrorKind(null);
        setRetryableText(null);
        {
          const msgId = asStr(msg?.id);
          // ⚠️ 正文在 `message.content` 的 text 块里，**不是** `message.text`
          //   （2026-11-20 排查教训：按 `msg.text` 记长度恒为 0，日志里看着像「空回复」，
          //    实际正文 508 字、渲染正常 —— 诊断口径必须与投影层同源）。
          const msgText = textOfContent((asArr(msg?.content)) ?? []);
          log.info("模型回复产出", {
            op: "reply",
            where: "useChatSession.ts#applyEvent",
            fields: {
              seq,
              messageId: msgId ?? null,
              textLength: msgText.length,
            },
          });
        }
        if (seq !== undefined && pendingSeqRef.current === seq) {
          pendingSeqRef.current = null;
          streamRef.current = null;
          setStreaming(false);
        } else if (streamRef.current) {
          streamRef.current = null;
          setStreaming(false);
        }
      }
      const entry = eventToEntry(rec, steerFollowupIdsRef.current);
      if (!entry) return;
      const list = durableRef.current;
      const i = list.findIndex((e) => e.seq === entry.seq);
      if (i >= 0) list[i] = entry;
      else list.push(entry);
    },
    [clearPending],
  );

  /**
   * 事件缺口自动补拉（兜底，对齐 DSH RemoteJournalStream 的 gap 修复）：
   * follow 事件 seq 跳号（理论上后端 gap-free，仅重连/异常边界可能发生）→
   * 用 page 拉回 [lastEventSeq+1, toSeq-1] 缺口的渲染事件，prepend 进 durable。
   * repairingRef 防并发重复补拉；chain/上下文不在此补（诊断链漏几条可接受）。
   */
  const repairGap = useCallback(
    async (toSeq: number) => {
      const sid = activeIdRef.current;
      if (!sid || repairingRef.current) return;
      const fromSeq = lastEventSeqRef.current + 1;
      if (fromSeq > toSeq) return;
      repairingRef.current = true;
      try {
        log.warn("检测到会话事件缺口，自动补拉", {
          op: "read",
          where: "useChatSession.ts#repairGap",
          fields: { sessionId: sid, fromSeq, toSeq },
        });
        const page = await client.page({
          address: { kind: "session", sessionId: sid },
          throughSeq: toSeq,
          beforeSeq: fromSeq,
          // 缺口补拉保持无 turnWindow（精确覆盖缺口区间）；上限提到 500 防重连大缺口截断。
          maxMessages: 500,
        });
        // 幂等兜底：缺口已被 snapshot / 事件覆盖（lastEventSeqRef 推进到 ≥ toSeq）→ 本次补拉结果过期，丢弃。
        if (lastEventSeqRef.current >= toSeq) return;
        const existing = new Set(durableRef.current.map((e) => e.seq));
        const gapEvents: ProjectionEvent[] = [];
        for (const rec of page.records) {
          const ev = asRecord(rec.event);
          if (!ev) continue;
          const entry = eventToEntry(ev, steerFollowupIdsRef.current);
          if (entry && entry.seq !== null && !existing.has(entry.seq)) {
            durableRef.current.push(entry);
            existing.add(entry.seq);
          }
          gapEvents.push(ev);
        }
        // 缺口里可能带删除/折叠的替换事件：同步剔除对应条目（与快照、翻页同口径）。
        const gapRanges = collectReplaceRanges(gapEvents);
        if (gapRanges.length > 0) durableRef.current = dropReplaced(durableRef.current, gapRanges);
        mergeEventRecords(gapEvents);
        flush();
      } catch (e) {
        log.warn("缺口自动补拉失败", {
          op: "read",
          where: "useChatSession.ts#repairGap",
          fields: errorFields(e, { sessionId: sid, fromSeq, toSeq }),
        });
      } finally {
        repairingRef.current = false;
      }
    },
    [flush, mergeEventRecords],
  );

  /** 应用一个 assistant 流块帧（start/chunk/end）。 */
  const applyStreamFrame = useCallback(
    (frame: DshJsonValue) => {
      const f = asRecord(frame);
      if (!f) return;
      const type = asStr(f.type);
      const attemptId = asStr(f.attemptId);
      if (type === "start") {
        // 新的 start 替换旧的尝试（只认当前 attemptId）。
        // 流式开始 = 模型已在产出：无条件清「等待首回复」挂起、错误与可重试标记
        //（同 assistant/message，见上方 2026-11-09 注释）。
        clearPending();
        setError(null);
        setErrorKind(null);
        setRetryableText(null);
        log.info("模型回复开始（流式）", {
          op: "reply-start",
          where: "useChatSession.ts#applyStreamFrame",
          fields: { attemptId: attemptId ?? null, textLength: 0 },
        });
        streamRef.current = attemptId
          ? { id: `stream:${attemptId}`, messageId: null, role: "ai", text: "", reasoning: "", at: Date.now(), seq: null, attachments: [] }
          : null;
        aggRef.current = new StreamAggregator();
        pendingSeqRef.current = null;
        setStreaming(streamRef.current !== null);
        return;
      }
      const s = streamRef.current;
      if (!s || !attemptId || s.id !== `stream:${attemptId}`) return;
      if (type === "chunk") {
        aggRef.current.apply(f.chunk as DshJsonValue);
        s.text = aggRef.current.text();
        s.reasoning = aggRef.current.reasoningText();
        // 中间输出 / 最终答复分流：tool-call 块一声明就置 true，且只增不减
        // （同一次 attempt 内不会从「有工具」变回「没工具」）。ChatHistory 据此决定
        // 流式正文归执行块内的「模型回复」行还是外部气泡。
        s.streamHasToolCall = aggRef.current.hasToolCall();
        s.at = Date.now();
        return;
      }
      if (type === "end") {
        const outcome = asRecord(f.outcome);
        const kind = asStr(outcome?.kind);
        if (kind === "committed" && asStr(outcome?.eventType) === "assistant/message") {
          // 等对应的 assistant/message 持久事件到达后再删流式块、渲染定稿。
          pendingSeqRef.current = asNum(outcome?.seq) ?? null;
        } else {
          // abandoned / committed + assistant/attempt = **失败尝试收尾**（429 限流重试、
          // attempt 提交失败；见 vendor agent-loop agent.ts：settle('assistant/attempt')
          // 只出现在 error/abort 分支，正常工具回合走 assistant/message 定稿）。
          // 🔥 此处**不再立即清块**（2026-11-05 用户实测：GLM 限流连续重试时，每次重试
          // start→settle 一个来回，清块会让「思考执行」头行随重试反复卸载/重挂——
          // 表现为执行块隐藏↔显示闪烁多次、最终整行消失只剩提问气泡）。
          // 保留条目：下一次重试的 start 帧会换新条目（无感替换）；轮次收尾统一清理
          // （turn/end 分支：error/max-tokens 照旧清块，aborted/completed 清**空**条目）。
          if (kind === "abandoned") {
            log.warn("模型回复未产出（attempt 提交失败，保留流式条目待重试/收尾）", {
              op: "stream-abandoned",
              where: "useChatSession.ts#applyStreamFrame",
              fields: { attemptId: attemptId ?? null },
            });
          }
        }
      }
    },
    [clearPending],
  );

  /** follow 帧分发。 */
  const handleFrame = useCallback(
    (frame: DshFollowFrame) => {
      if (frame.type === "snapshot") {
        // snapshot 幂等：已应用过不低于本 cursor 的窗口 → 过期/重复快照丢弃（防重连、异常边界竞态）。
        // 丢弃也要 flush 一次：effect 重跑（StrictMode 双挂载 / 断流重连）后 ref 里可能已有
        // 完整数据但一次都没提交过 —— 这帧快照虽然内容重复，却可能是唯一能触发提交的帧。
        if (cursorRef.current >= 0 && frame.cursor <= cursorRef.current) {
          flush();
          return;
        }
        cursorRef.current = frame.cursor;
        lastEventSeqRef.current = frame.cursor;
        setHasMore(frame.hasMore);
        // 成功收到快照 → 清掉断流/重连期间残留的错误提示（对齐 vendor 打开成功复位）。
        setError(null);
        setErrorKind(null);
        const durable: Entry[] = [];
        // 重置"发送给模型的上下文"后按序重建（增量事件会接着维护，见 applyEvent）。
        ctxRef.current = [];
        // 性能优化：snapshot 时不遍历构建 chain（执行过程数据延迟加载）。
        // 只存原始 records，等用户展开执行过程块时才构建。
        snapshotRecordsRef.current = frame.records.map((r) => asRecord(r) ?? {});
        // 投影层事件流：snapshot 整窗替换（含 ignorable，投影内部自过滤）。
        resetEvents(
          frame.records
            .map((r) => asRecord(asRecord(r)?.event))
            .filter((r): r is Record<string, DshJsonValue> => r !== null),
        );
        const snapshotEvents: Record<string, DshJsonValue>[] = [];
        // 跨实例恢复（问题4）：快照里已 claim 的提问 rpcId —— 用来把模块级镜像里
        // 「已经落库」的条目撤掉，只恢复真正还没进历史的（避免重复气泡）。
        const claimedRpcIds = new Set<string>();
        // 上下文占用：快照整窗重放，顺序扫一遍取最后一条 usage（窗口内没有则为 null）。
        let snapContextTokens: number | null = null;
        for (const recJson of frame.records) {
          const ev = asRecord(asRecord(recJson)?.event);
          if (!ev) continue;
          snapshotEvents.push(ev);
          if (asStr(ev.type) === "user/message") {
            const rpcId = asStr(asRecord(asRecord(ev.data)?.source)?.rpcId);
            if (rpcId) claimedRpcIds.add(rpcId);
          }
          const entry = eventToEntry(ev, steerFollowupIdsRef.current);
          if (entry) durable.push(entry);
          const ct = contextTokensOfEvent(ev);
          if (ct !== null) snapContextTokens = ct;
          // 压缩释放：在当前上下文占用上扣减（无后续消息刷新时，压缩即让读数下降）。
          const rel = compactionReleaseOfEvent(ev);
          if (rel !== null && snapContextTokens !== null) {
            snapContextTokens = Math.max(0, snapContextTokens - rel);
          }
        }
        setContextTokens(snapContextTokens);
        // ⚠️ 重放里既有被删除消息的**原事件**，也有替换它们的事件：必须按 surfaceOp=replace
        // 区间剔除，否则「删掉消息 → 切走 → 回来」会复活（增量路径 applyEvent 已处理，
        // 快照重放这条路原先漏了）。
        const keptEntries = dropReplaced(durable, collectReplaceRanges(snapshotEvents));
        durable.splice(0, durable.length, ...keptEntries);
        durableRef.current = durable;
        // ── 切页回来恢复乐观气泡（2026-11-06 问题4）──
        // App 切页会卸载整个 Chat 组件，新实例的 optimisticRef 归零；而「准备上下文」
        // 阶段的提问可能还没被 DSH claim 写进历史，快照里根本看不到它 → 用户问题与
        // 「准备上下文…」占位一起消失，要等后续事件帧才慢慢补回来。这里按 rpcId 对账，
        // 只恢复尚未落库的提问；已落库的从镜像里清除，避免下次快照重复恢复。
        const sidForPending = activeIdRef.current ?? "";
        const pending = pendingSubmitsOf(sidForPending);
        const unclaimed = pending.filter((p) => !claimedRpcIds.has(p.rpcId));
        for (const p of pending) {
          if (claimedRpcIds.has(p.rpcId)) clearPendingSubmit(sidForPending, p.rpcId);
        }
        if (unclaimed.length > 0) {
          const restored: Entry[] = unclaimed.map((p) => ({
            id: `rpc:${p.rpcId}`,
            messageId: null,
            role: "user",
            text: p.text,
            reasoning: null,
            at: p.at,
            seq: null,
            attachments: [],
          }));
          const ids = new Set(restored.map((r) => r.id));
          optimisticRef.current = [
            ...optimisticRef.current.filter((e) => !ids.has(e.id)),
            ...restored,
          ];
        }
        // 历史 chain 默认空（延迟加载）；当前流式轮次的 chain 由 applyEvent 增量追加。
        chainLoadedRef.current = false;
        chainBufRef.current = [];
        setChain([]);
        streamRef.current = null;
        setStreaming(false);
        // 重连 / 首屏开屏时，进行中的 assistant 流基线 → 重建为流式消息。
        const baseline = asRecord(frame.assistantStream);
        const opening = asRecord(baseline?.activeAttempt);
        const openingId = asStr(opening?.attemptId);
        if (openingId) {
          const agg = new StreamAggregator();
          for (const member of asArr(opening?.stream) ?? []) {
            const m = asRecord(member);
            if (m && m.chunk !== undefined) agg.apply(m.chunk as DshJsonValue);
          }
          const text = agg.text();
          const reasoning = agg.reasoningText();
          // ⚠️ 2026-10-16 切走再回来修复：attempt 存在**即恢复「执行中」UI**（即使尚无产出）。
          // 原条件 `text || reasoning` 在「attempt 已启动、还没任何 chunk」时（模型慢 / 上游
          // 网关无产出，如 intern-s1 29s 无帧）不重建 → 切回后回合明明还在 DSH 跑，界面却是
          // 空白、毫无进行中提示，用户误以为消息丢了。现在只要有 activeAttempt 就重建流式块
          // （空文本也渲染「思考执行 · 共用时 N」头行），streaming=true 驱动 active 轮展示。
          // 计时基准：用本轮提问时间（重建 durable 里最后一条 user 消息的 at）而不是 Date.now()
          // —— 否则切回重建后「共用时」从切回时刻重新从 0 起跳（用户反馈的归零现象）。
          const lastUserAt = [...durable].reverse().find((e) => e.role === "user")?.at;
          streamRef.current = {
            id: `stream:${openingId}`,
            messageId: null,
            role: "ai",
            text,
            reasoning,
            at: lastUserAt ?? Date.now(),
            seq: null,
            attachments: [],
          };
          aggRef.current = agg;
          setStreaming(true);
          // 2026-11-06：切走再回来时 activeAttempt 存在 → 同时复位 working=true。
          // 之前只复位 streaming，导致 useTurns 里 turn.active=false，ExecutionBlock
          // 走完成态分支 →「共用时 0s」且执行块自动折叠、内容区空白（用户实报）。
          setWorking(true);
        } else if (unclaimed.length > 0) {
          // 切页回来（2026-11-06 问题4）：快照里没有 activeAttempt，但本轮提问仍未被
          // claim 写进历史 = 还停在「准备上下文」阶段。必须复位 working，否则 useTurns
          // 产出 turn.active=false → ExecutionBlock 不显示「准备上下文…」占位、用户
          // 刚发出的问题看着像凭空消失。看门狗会按既有 270s 静默阈值兜底收敛。
          setWorking(true);
          log.info("切页重挂载：恢复未落库提问与准备中占位", {
            op: "follow",
            where: "useChatSession.ts#handleFrame",
            fields: { sessionId: activeIdRef.current ?? null, restored: unclaimed.length },
          });
        } else if (workingRef.current) {
          // 前端自认「本轮执行中」、但后端快照里没有任何进行中的尝试 → 上游那一轮已随
          // 进程 / 连接终止（turn/end 永不会再来）。这里只记诊断日志、**不**就地清执行态：
          // 开回合初期（首次 token 还没到）也可能出现同样的快照形状，就地清零会误杀正常回合。
          // 真正兜底交给静默看门狗（连续无帧 → checkIdle），它要求「确实长期没有帧」才动手。
          log.warn("重连/开屏快照显示后端无进行中的尝试（本轮可能已中断）", {
            op: "follow",
            where: "useChatSession.ts#handleFrame",
            fields: { sessionId: activeIdRef.current ?? null, silentMs: Date.now() - lastActivityAtRef.current },
          });
        }
        // ★ 2026-11-17「提问/等待操作时切到别的页面，回来显示『回复中断』」根因修复：
        //   模型调 ask_user_question / 授权问答时，DSH 侧本来就没有「进行中的尝试」
        //   （activeAttempt=null，模型进程在等用户答复）——快照形状与「回合已死」完全同形。
        //   以前重挂载后 working 恒为 false：useTurns 把该轮判成已结束 → ChatHistory 落到
        //   「回复中断：回复被中断，请稍后重试」兜底；同时看门狗/闸门续租也一起停了。
        //   现在探测一次本会话的挂起问询/授权，有 → 恢复执行态，用户回来仍看到「等待回答」
        //   并可以继续作答。没有 → 什么都不做（交给看门狗按静默阈值兜底）。
        if (openingId === undefined && !workingRef.current) {
          const sidNow = activeIdRef.current ?? "";
          if (sidNow !== "") {
            void (async () => {
              try {
                const [asks, questions] = await Promise.all([
                  client.approvalPending(sidNow),
                  client.userQuestionPending(sidNow),
                ]);
                if (!aliveRef.current) return;
                if (activeIdRef.current !== sidNow) return;
                if (asks.length === 0 && questions.length === 0) return;
                if (workingRef.current) return;
                touchActivity();
                setWorking(true);
                log.info("快照无进行中尝试，但本会话仍有挂起问询/授权 → 恢复执行态（回合在等用户答复）", {
                  op: "follow",
                  where: "useChatSession.ts#handleFrame",
                  fields: { sessionId: sidNow, approvals: asks.length, questions: questions.length },
                });
              } catch {
                // 探测失败不影响重挂载主链路；真等用户时下一拍轮询仍会把卡片拉出来。
              }
            })();
          }
        }
        setStatus("ready");
        // ★ snapshot 帧自带的投影直接回写会话状态实例（零额外请求）：
        //   权限对齐等其它组件随后读同一份，不必再各自单发 session/projections。
        adoptSessionProjections(conversationKey(scope, activeIdRef.current), frame.projections);
        // 从 inbox 投影回填排队项 itemId（修执行中追加消息交互），并借此重建本地镜像（切页回来不丢）。
        syncQueuedFromProjection(frame.projections);
        void refreshQueuedFromServer(activeIdRef.current ?? "");
        flush();
        return;
      }
      if (frame.type === "event") {
        const ev = asRecord(frame.event);
        if (ev) {
          const seq = asNum(ev.seq);
          // 事件 seq 跳号兜底（后端 gap-free，仅异常边界可能发生）→ 自动补拉缺口历史。
          if (seq !== undefined) {
            if (lastEventSeqRef.current >= 0 && seq > lastEventSeqRef.current + 1) {
              void repairGap(seq - 1);
            }
            if (seq > lastEventSeqRef.current) lastEventSeqRef.current = seq;
          }
          // 真实链路活动：刷新静默看门狗计时（snapshot 不算，见 touchActivity）。
          // ⚠️ 只认「进展事件」白名单：旁路事件（切模型 model/selection、request/header、
          //    request/context、session/title*…）不代表本轮在动，算进去会把 270s 静默兜底
          //    无限续命（/compact 卡 166s 的实锤根因，见 PROGRESS_EVENT_TYPES 注释）。
          const evType = asStr(ev.type);
          if (evType !== undefined && PROGRESS_EVENT_TYPES.has(evType)) touchActivity();
          applyEvent(ev);
          // ── 实时重试拦截（2026-11-05v2）：限流/失败自动重试原因即时上屏，不等整轮结束 ──
          // ── 上下文占用采集（2026-11-05）：最后一条带 usage 的 assistant/message 即最新上下文 ──
          const ct = contextTokensOfEvent(ev);
          if (ct !== null) setContextTokens(ct);
          // 压缩释放：立即在现有读数上扣减，使「压缩后上下文用量下降」即时可见。
          const rel = compactionReleaseOfEvent(ev);
          if (rel !== null) setContextTokens((prev) => (prev != null ? Math.max(0, prev - rel) : prev));
          if (evType === "user/message") {
            const us = asNum(ev.seq);
            if (us !== undefined) currentTurnSeqRef.current = us;
          } else if (evType === "llm/retry") {
            // DSH 自动重试（限流 RATE_LIMIT / 空响应 / 超时等）时，每条重试实时发来该事件。
            // 立即更新独立 state → UI「准备上下文」占位随即显示「模型限流，自动重试中（第 N/M 次）」，
            // 不再依赖投影层回溯、也不随 aiMsg 在 null/非空间抖动而丢失。
            const d = asRecord(ev.data);
            const retry = asNum(d?.retry);
            const max = asNum(d?.maxRetries);
            const failure = asRecord(d?.failure);
            const code = asStr(failure?.code) || "UNKNOWN";
            const message = asStr(failure?.message) || undefined;
            if (retry !== undefined) {
              setRetrying({ attempt: retry, max: max ?? retry, code, message });
            }
          }
          pushEventRecord(ev);
        }
        flush();
        return;
      }
      if (frame.type === "assistant-stream") {
        touchActivity();
        applyStreamFrame(frame.frame);
        flush();
      }
    },
    [applyEvent, applyStreamFrame, flush, repairGap, pushEventRecord, resetEvents, touchActivity],
  );

  /**
   * 清空「当前视图」：断流重连之外的**会话切换**（首开 / 换会话 / 新建）都要先走它。
   *
   * ⚠️ 必须与 `setActiveId` 在**同一次提交**里触发（见下方 prop 同步 effect）：只清 refs 不够，
   * 消息 state 也要同一批落成空 —— 否则旧会话的消息会在新会话的 key 下重挂一帧，
   * 重放 `.histIn` 淡入动画，表现为「上一个对话页先闪一下，然后才跳过去」。
   */
  const clearViewState = useCallback(() => {
    durableRef.current = [];
    streamRef.current = null;
    aggRef.current = new StreamAggregator();
    optimisticRef.current = [];
    removedRef.current = new Set();
    pendingSeqRef.current = null;
    pendingRef.current = null;
    cursorRef.current = -1;
    // 事件缓冲（投影层输入）同步清空。
    eventsBufRef.current = [];
    eventsNeedSortRef.current = false;
    eventsDirtyRef.current = true;
    setStreaming(false);
    setHasMore(false);
    setStatus("loading");
    setError(null);
    setErrorKind(null);
    // 自动停止原因随会话切换/重开一并复位（否则上一会话的中断原因会挂到新会话末轮）。
    setAbortReason(null);
    // 压缩状态随会话复位（2026-11-19）：即时分隔线恢复后，上一会话残留的
    // compacting/failed 挂到新会话会显示一条不属于它的压缩提示。
    setCompactionStatus(null);
    // 排队镜像与会话绑定：切会话/重开必须清空（DSH 侧真源仍保留，重连后不再重建本地镜像）。
    queuedRef.current = [];
    setQueuedFollowups([]);
    // 切换/重开会话必须同步清除「执行中」态：否则上一会话卡在 working 的冻结态
    // 会原样带到新会话视图（尤其「首问即失败」导致 working 未被 turn/end 清零时），
    // 表现为新会话一进来就停在「思考执行」扫描态、无法交互。
    setWorking(false);
    setStopped(false);
    setHardStopped(false);
    // 上下文用量是「会话级」数据（取自该会话最后一条 assistant/message 的 usage）。
    // 换会话 / 新建任务必须同步清零：否则新空会话沿用上一个会话的用量圆环，
    // 表现为「新建任务后上下文还是满的」，要等首条消息带回 usage 才突然跳到 0
    // （真机反馈的「卡了一会，一下子出来了」）。置 null 后 ContextMeter 按 vendor
    // 口径整体不渲染，视觉上立刻就是「空上下文」，不需要等网络帧。
    setContextTokens(null);
    // 看门狗状态同步复位：换会话后不许拿上一会话的静默时长 / 工具计数继续判。
    pendingToolsRef.current = 0;
    providerToolAtRef.current = 0;
    lastActivityAtRef.current = Date.now();
    // ⚠️ 这里必须**同步** commit，不能走 flush()（RAF 合并提交）：flush 会把「清空消息」
    // 推迟到下一帧，而 setActiveId 是立即提交的 —— 中间那一帧就是「旧会话消息 + 新会话 key」，
    // 旧消息会重挂并重放淡入动画。同步 commit 后，清空与换会话落在同一批更新里。
    commit();
  }, [commit]);

  /**
   * 「链路静默」看门狗巡检（working 期间每 {@link IDLE_CHECK_INTERVAL_MS} 一次）。
   *
   * 判据 = 「距上次**真实帧**的时长」超过阈值，按「谁在执行」分三档：
   *  - 无未回收的 DSH 工具调用、也没见过 provider 自带工具 → {@link TURN_IDLE_TIMEOUT_MS}（270s）；
   *  - 有 DSH 工具在跑（长命令 / 等审批）→ {@link TURN_TOOL_IDLE_TIMEOUT_MS}（15min）；
   *  - 本轮出现过 provider 自带工具（`opencode:*`，DSH 侧看不到 tool 帧）→
   *    {@link TURN_PROVIDER_TOOL_IDLE_TIMEOUT_MS}（5min）。
   *
   * 超阈先问一次 host「是否有挂起的审批问答」：有 = 回合正挂在**等用户**上（正常等待，
   * 只刷新计时、不兜底）；没有才判定链路卡死，然后：
   *  ① `cancel` 后端运行（别让模型在后台空转）；
   *  ② `reviveStreams()` 强断重连实时流（半开 WS 只有重建能救回，否则下一次提问照样静默卡住）；
   *  ③ 清执行态 + 报错 + 标记可重试（复用 30s 超时那一套用户可见出口）。
   */
  const checkIdle = useCallback(async () => {
    if (!workingRef.current) return;
    // 2026-11-18 实报：429 退避重试期间**链路本来就没有任何帧**（本轮静默 94s），
    // 看门狗按 270s 判「卡死」→ cancel 掉正在重试的回合 → 用户看到「回复中断」，
    // 而模型下一步要发出的问询卡片（继续/停止）根本没机会出现。
    // 重试是明确的"还在跑"状态，不属于卡死：跳过本轮判定并刷新计时。
    if (retryingRef.current !== null) {
      touchActivity();
      return;
    }
    const silentMs = Date.now() - lastActivityAtRef.current;
    // 三档阈值：DSH 工具在跑（15min）> provider 自带工具在跑（5min）> 纯静默（270s）。
    const providerTool = providerToolAtRef.current > 0;
    const timeout = pendingToolsRef.current > 0
      ? TURN_TOOL_IDLE_TIMEOUT_MS
      : providerTool
        ? TURN_PROVIDER_TOOL_IDLE_TIMEOUT_MS
        : TURN_IDLE_TIMEOUT_MS;
    if (silentMs < timeout) return;
    const sid = activeIdRef.current;
    if (sid) {
      try {
        // ★ 2026-11-17：除了「授权问答」，还要把「模型问询（ask_user_question）」算进正常等待。
        //   问询挂起时链路本来就没有帧：只查 approvalPending 会把「等用户选选项」当成卡死，
        //   270s 后自动 cancel —— 用户看到的就是「切页回来/没来得及答就回复中断」。
        const [asks, questions] = await Promise.all([
          client.approvalPending(sid),
          client.userQuestionPending(sid),
        ]);
        if (!workingRef.current) return;
        if (asks.length > 0 || questions.length > 0) {
          // 等用户在审批条 / 问询卡片上做选择：正常的「静默」，刷新计时（下一轮超时再问一次）。
          touchActivity();
          return;
        }
      } catch {
        // 审批 / 问询探测失败不阻断兜底（轻量查询，通道瞬断时下一轮再问）。
      }
    }
    if (!workingRef.current) return;
    const fields = {
      sessionId: sid ?? null,
      silentMs,
      timeout,
      pendingTools: pendingToolsRef.current,
      providerTool,
      streaming: streamRef.current !== null,
    };
    log.warn("本轮长时间无任何链路活动，判定链路卡死并自动兜底", {
      op: "idle-timeout",
      where: "useChatSession.ts#checkIdle",
      fields,
    });
    // 显式留痕：看门狗停止与用户手停**在 DSH 记录里长得一模一样**
    // （`turn/end` 只记 `aborted/user`），事后无法区分。这条 warn 是唯一的可区分证据，
    // 且必须真落 `~/.dasep/logs/<日期>/app.log`——除 logger 外再走一次 log/write RPC
    // 兜底（logger 在模块顶层绑定、早期实现可能拿到 console 兜底实例）。
    void client
      .writeLog([
        {
          level: "warn",
          scope: "dasep-ui.chat-session",
          message: "本轮长时间无任何链路活动，判定链路卡死并自动兜底",
          op: "idle-timeout",
          where: "useChatSession.ts#checkIdle",
          fields,
        },
      ])
      .catch(() => {
        /* 落盘失败不影响兜底 */
      });
    // 停掉 30s「等首回复」挂起（若还挂着），避免随后重复报错。
    clearPending();
    if (sid) {
      void client.cancel({ sessionId: sid }).catch((e: unknown) => {
        log.warn("静默兜底取消运行失败", {
          op: "cancel",
          where: "useChatSession.ts#checkIdle",
          fields: errorFields(e, { sessionId: sid }),
        });
      });
    }
    // 半开连接（休眠 / 切网 / 页面冻结）的 close 事件永不到来 → 只能主动重建。
    client.reviveStreams();
    setWorking(false);
    setStopped(false);
    setHardStopped(false);
    // 流式块不再算「进行中」（已产生的部分文本保留在视图里，不清空）。
    setStreaming(false);
    setError(`本轮已超过 ${String(Math.round(timeout / 1000))} 秒没有任何模型输出，已自动停止：可能是模型服务卡住或网络中断。可点击重试本消息`);
    setErrorKind("error");
    // 文案必须自带「看门狗」标识：DSH 的 turn/end 只记 aborted，历史里与用户手动停止
    // 完全同形，用户无法分辨「我自己停的」还是「系统兜底停的」（P0 可区分性）。
    const abortMsg = `本轮超过 ${String(Math.round(timeout / 1000))} 秒没有任何模型输出，已由「静默看门狗」自动停止（非手动停止）。模型侧未返回具体原因`;
    setAbortReason(abortMsg);
    // 落盘留痕：刷新 / 切会话回来仍能看到原因（DSH 侧只记 aborted，投影里没有 endMessage）。
    // 带 turnSeq：渲染时按轮精确取回，不按时间猜。
    persistAbortReason(sid, abortMsg, currentTurnSeqRef.current);
    setRetryableText(lastUserTextRef.current);
    touchActivity();
  }, [clearPending, touchActivity]);

  // working 期间开启巡检；本轮结束（working=false）即停。定时器在后台会被节流，回前台立刻补检。
  useEffect(() => {
    if (!working) return;
    lastActivityAtRef.current = Date.now();
    if (idleTimerRef.current === null) {
      idleTimerRef.current = setInterval(() => void checkIdle(), IDLE_CHECK_INTERVAL_MS);
    }
    return () => {
      if (idleTimerRef.current !== null) {
        clearInterval(idleTimerRef.current);
        idleTimerRef.current = null;
      }
    };
  }, [working, checkIdle]);

  /**
   * T5 闸门：本轮结束（`working` 由 true → false）即停续租并释放槽位。
   *
   * ⚠️ 必须用 `gateArmedRef` 区分「本轮真的开始过」与「还没发过消息」——
   *    否则首次渲染（working=false）就会把刚拿到的票释放掉。
   * 这条 effect 覆盖**所有**结束路径（正常 turn/end、用户停止、30s 首帧超时、
   * 270s/15min 静默看门狗强断、提交异常），所以不必在每个 setWorking(false) 处各写一次。
   */
  useEffect(() => {
    if (!gateArmedRef.current) return;
    if (working) return;
    gateArmedRef.current = false;
    gateLeaseStopRef.current?.();
    gateLeaseStopRef.current = null;
    const ticket = gateTicketRef.current;
    gateTicketRef.current = "";
    if (ticket !== "") void releaseSlot(ticket);
  }, [working]);

  /**
   * 卸载（离开聊天页 / 关窗）：只**停续租**，不主动释放。
   *
   * 为什么不释放：切走页面时 DSH 里的回合**仍在跑**，释放会低估在飞并发（给别人多放一个槽）。
   * 不释放也不会泄漏 —— 停续租后 host 端 120s 租约到期自动回收并补位（这就是用租约的原因）。
   */
  useEffect(
    () => () => {
      gateAbortRef.current?.abort();
      gateAbortRef.current = null;
      gateLeaseStopRef.current?.();
      gateLeaseStopRef.current = null;
    },
    [],
  );

  /**
   * 建立会话实时流（首开 / 断流重连共用）。
   *
   *  - `clearView` 为 true（首开 / 手动重试）：先清空视图状态再开流；
   *  - 为 false（自动重连）：保留当前视图与乐观消息，snapshot 到达时全量重建窗口，
   *    避免断流重连时界面闪白 / 丢乐观状态（对齐 vendor resync 语义）。
   *  - 断流 / 错误后自动带退避重连（上限 RECONNECT_MAX_ATTEMPTS），超过上限转入错误态。
   */
  const openFollowStream = useCallback(
    (sid: string, gen: number, clearView: boolean) => {
      if (clearView) {
        clearViewState();
      }
      const scheduleReconnect = (err?: unknown) => {
        if (gen !== followGenRef.current || !aliveRef.current) return;
        const attempt = followAttemptRef.current;
        if (attempt >= RECONNECT_MAX_ATTEMPTS) {
          setError(err === undefined ? "会话实时流已断开，请重试" : friendlyModelError(err));
          setErrorKind("error");
          setStatus("error");
          // 断流且重连耗尽：本轮若正在执行（working=true）必须主动清零，
          // 否则 ExecutionBlock 会永久停在「思考执行」扫描态、Composer 卡在停止按钮无法重试。
          setWorking(false);
          setStopped(false);
          setHardStopped(false);
          // toast 由 Chat.tsx 的 session.error effect 统一弹出（常驻，手动关闭）。
          return;
        }
        followAttemptRef.current = attempt + 1;
        reconnectTimerRef.current = setTimeout(() => {
          reconnectTimerRef.current = null;
          if (gen !== followGenRef.current || !aliveRef.current) return;
          // 重连：开新世代丢弃旧流残留帧；保留当前视图（snapshot 到达时全量重建窗口）。
          const g = ++followGenRef.current;
          openFollowStream(sid, g, false);
        }, 1000 * 2 ** attempt);
      };
      const handle = client.follow(
        {
          address: { kind: "session", sessionId: sid },
          assistantStream: true,
          // 开屏窗口对齐 DSH 官方前端（ui-conversation HISTORY_PAGE_OPTIONS）：
          // 最多 500 条消息、至少 2 轮，保证首屏覆盖绝大多数会话历史。
          maxMessages: 500,
          turnWindow: { minMessages: 50, minTurns: 2 },
        },
        {
          onFrame: (frame) => {
            if (gen !== followGenRef.current) return;
            // 诊断：确认 follow 是否连上（首帧 snapshot）与收到的事件类型
            if (frame.type === "snapshot") {
              log.info("follow 首帧 snapshot", {
                op: "follow",
                where: "useChatSession.ts#openFollowStream",
                fields: {
                  sessionId: sid,
                  cursor: frame.cursor,
                  records: frame.records.length,
                  userMessages: frame.records.filter((r) => asStr(asRecord(asRecord(r)?.event)?.type) === "user/message").length,
                  hasMore: frame.hasMore,
                  activeAttempt: asStr(asRecord(asRecord(frame.assistantStream)?.activeAttempt)?.attemptId) ?? null,
                },
              });
            } else if (frame.type === "event") {
              const ev = asRecord(frame.event);
              const t = asStr(ev?.type);
              // 日志降频：text-delta / reasoning-delta 等高频事件帧不落日志（避免日志风暴
              // 拖慢流式渲染与磁盘 I/O），只打轮次/消息边界等关键帧。
              if (t === "turn/start" || t === "turn/end" || t === "user/message" || t === "assistant/message" || t === "assistant/attempt") {
                log.debug("follow 事件帧", {
                  op: "follow",
                  where: "useChatSession.ts#openFollowStream",
                  fields: { sessionId: sid, type: t },
                });
              }
            }
            handleFrame(frame);
          },
          onEnd: () => {
            if (gen !== followGenRef.current || !aliveRef.current) return;
            log.warn("follow 流结束", { op: "follow", where: "useChatSession.ts#openFollowStream", fields: { sessionId: sid } });
            scheduleReconnect();
          },
          onError: (err) => {
            if (gen !== followGenRef.current || !aliveRef.current) return;
            log.error("会话实时流连接失败", {
              op: "follow",
              where: "useChatSession.ts#openFollowStream",
              fields: errorFields(err, { sessionId: sid }),
            });
            scheduleReconnect(err);
          },
        },
      );
      followCloseRef.current = handle.close;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [flush, handleFrame, clearViewState],
  );

  /**
   * 订阅一个 session 的实时流（开流前先关旧流、取消待执行重连、清空视图）。
   *
   * `force`：错误态「重试打开」要真的重开（那条流已经死了，但仍占着 followedSidRef）。
   */
  const startFollow = useCallback(
    (sid: string, force = false) => {
      // 同一会话已有活流 → 什么都不做。切走再切回另有 gen 校验保证，不会用到旧流帧。
      if (!force && followedSidRef.current === sid && followCloseRef.current) return;
      followCloseRef.current?.();
      followCloseRef.current = null;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      followAttemptRef.current = 0;
      followedSidRef.current = sid;
      // 新世代：丢弃旧流迟到的帧。
      const gen = ++followGenRef.current;
      openFollowStream(sid, gen, true);
    },
    [openFollowStream],
  );

  /* ── 生命周期 ── */

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      // ⚠️ 取消在途 RAF 时必须把 pending 标志一并复位：rafPendingRef 若卡在 true，
      // flush() 会永远认为「已排程」而直接 return —— 消息从此再也不提交，整页空白。
      // StrictMode 双挂载（setup → cleanup → setup）必然踩中：首个 snapshot 的 RAF
      // 被 cleanup 取消，第二个 snapshot 又被幂等守卫丢弃 → 两次都没提交成。
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      rafPendingRef.current = false;
      if (openTimerRef.current !== null) {
        clearTimeout(openTimerRef.current);
        openTimerRef.current = null;
      }
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      followCloseRef.current?.();
      followCloseRef.current = null;
      followedSidRef.current = null;
    };
  }, []);

  // 侧栏选中会话（prop sessionId）→ 采纳为 activeId（prop 优先）。
  // prop 变 null（点「新建会话」/ 删除当前会话后跳新建）同样重置为 null，交给下方
  // effect 新建真实会话；否则聊天窗口会停留在被切走前的旧会话、新建跳转失效。
  //
  // ⚠️ 换会话时必须**同时**清空视图（clearViewState 与 setActiveId 同一批）：
  // 只设 activeId 的话，这一帧 render 里 ChatHistory 的 key 已变（重挂）但 messages 还是
  // 上一个会话的 → 旧消息重挂一帧并重放淡入动画 =「上一个对话页先闪一下，然后才跳过去」。
  // 相等则不动：Chat 内部新建 / fork 已经 setActiveId 到新会话，随后 prop 追平时不能把新视图清掉。
  useEffect(() => {
    if (activeIdRef.current === sessionId) return;
    clearViewState();
    setActiveId(sessionId);
  }, [sessionId, clearViewState]);

  // 本地新建会话（幂等，单飞）。cwd 取当前工作空间指针，会话才会归到对应工作空间下。
  const createSessionOnce = useCallback(async (): Promise<string | null> => {
    if (createPromiseRef.current) return createPromiseRef.current;
    createPromiseRef.current = (async () => {
      try {
        const cwd = resolveWorkDirValue({ workDir: currentPathRef.current ?? undefined, defaultWorkspace: defaultPathRef.current ?? undefined });
        const v = await client.createSession(cwd ? { cwd } : {});
        if (!aliveRef.current) return null;
        return v.sessionId;
      } catch (e) {
        if (aliveRef.current) {
          log.error("新建会话失败", {
            op: "create",
            where: "useChatSession.ts#createSessionOnce",
            fields: errorFields(e, { cwd: currentPathRef.current ?? null }),
          });
          // 新建会话失败：先认 RPC 错误码（多进程冲突等，见 rpcMessages.ts），否则透出原文。
          setError(describeRpcError(e) ?? (e instanceof Error ? e.message : String(e)));
          setErrorKind("error");
          setStatus("error");
        }
        return null;
      } finally {
        createPromiseRef.current = null;
      }
    })();
    return createPromiseRef.current;
  }, []);

  // 把当前模型选择同步到指定会话（DSH 无模型参数，只用全局默认 agentDefaultModel，
  // 用户显式选择的模型必须经 session/selectModel 持久化到该会话上）。
  // 抽成独立函数：既在「会话就绪」effect 里补同步（选模型时会话还没建、selectModel 漏同步），
  // 也在 submit「本轮才创建会话」时**先 await 再 prompt**，避免首条消息用默认模型。
  const syncModelToSession = useCallback((sid: string): Promise<void> => {
    const sel = getModelSelection();
    if (!sel) return Promise.resolve();
    return client
      .selectModel({
        sessionId: sid,
        provider: sel.provider,
        model: sel.model,
        ...(sel.reasoningEffort === undefined ? {} : { reasoningEffort: sel.reasoningEffort }),
      })
      .then(() => {
        // 2026-11-14：这里**不写库**。用户口径是「只有输入框下面主动选模型才允许
        // `sessionMeta/setModel`」；本函数只在「本轮新建会话 + 用户在打开前选过模型」
        // 时由 submit 调用，作用是把已选模型装到 DSH 会话，落库应由 select() 负责。
        log.info("新会话已装好当前模型到 DSH", {
          op: "apply",
          where: "useChatSession.ts#syncModelToSession",
          fields: { sessionId: sid, provider: sel.provider, model: sel.model },
        });
      })
      .catch((err: unknown) =>
        log.warn("同步当前模型到会话失败", {
          op: "apply",
          where: "useChatSession.ts#syncModelToSession",
          fields: errorFields(err, { sessionId: sid, provider: sel.provider, model: sel.model }),
        }),
      );
  }, []);

  // 注：新会话窗口（无 activeId）**不再**在挂载时立即建真实会话 —— 否则点「新建会话」
  // 就会在侧栏/浮层凭空多出一个空任务（用户预期「第一次发起对话时才创建」）。现在
  // 会话完全延迟到 submit 里首次发送时创建（见 submit 的 createSessionOnce 分支）。

  // activeId 确定后开流。
  useEffect(() => {
    // 空会话（新建任务 / 尚无 activeId）没有 follow 流、也不会来 usage 事件，
    // 上下文用量在这里兜底清零：否则上一个会话的圆环会一直挂在空窗口上，
    // 直到首次发消息才被新的 usage 覆盖（真机「卡了一会，一下子出来了」）。
    if (!activeId) {
      setContextTokens(null);
      return;
    }
    // 开流放进防抖窗口：连续切会话只保留最后一次 open，避免为「点一下就切走」的会话
    // 白付一次冷会话物化（见 SESSION_OPEN_DEBOUNCE_MS 的实测数据）。
    const openTimer = setTimeout(() => {
      openTimerRef.current = null;
      if (!aliveRef.current) return;
      startFollow(activeId);
      // 新会话就绪：先记录当前使用的模型（有无显式选择都打，便于核对聊天实际生效的模型）。
      const sel = getModelSelection();
      log.info("新会话就绪，当前模型", {
        op: "session-open",
        where: "useChatSession.ts#activeId",
        fields: {
          sessionId: activeId,
          provider: sel?.provider ?? null,
          model: sel?.model ?? null,
          reasoningEffort: sel?.reasoningEffort ?? null,
        },
      });
    }, SESSION_OPEN_DEBOUNCE_MS);
    openTimerRef.current = openTimer;
    // 2026-11-14：切进已有会话**不再**自动同步模型（用户口径：只有在输入框下面主动
    // 选模型才允许设置/写库）。新会话首问的路径仍在 submit 里 await syncModelToSession，
    // 保证第一条提问用用户刚选的模型；此处只做「打开」，不产生任何模型设置请求。
    return () => {
      if (openTimerRef.current !== null) {
        clearTimeout(openTimerRef.current);
        openTimerRef.current = null;
      }
      followCloseRef.current?.();
      followCloseRef.current = null;
      followedSidRef.current = null;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
    };
  }, [activeId, startFollow, syncModelToSession]);

  /* ── 动作 ── */

  const submit = useCallback(
    async (text: string, opts?: { requestId?: string; mode?: FollowupMode }): Promise<boolean> => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      // 会话 id：命令分支内若新建会话会回填到这里，下方普通 prompt 路径复用，避免重复建会话。
      let sid: string | null = activeId;
      // ★ 执行中追加「压缩上下文」→ 直接拦截（不排队、不建乐观气泡、不占并发槽位）。
      //   压缩是整段历史重发的命令轮，本轮未结束就追加只会排在当前轮后面空等，
      //   而当前轮往往正因上下文满而濒临失败（2026-11-05 实测 166s 才报 PI_AI_ERROR）。
      //   拦截点放在 submit 内：壳 Chat 页的「执行中追加草稿条」与数字员工单聊 / 群聊的
      //   追加发送最终都汇到这里，一处即全覆盖。提示走全局 Toaster（视口居中上方，5 秒）。
      if (workingRef.current && isCompactionRequest(trimmed)) {
        toast(COMPACT_WHILE_BUSY_HINT, { kind: "info", duration: COMPACT_WHILE_BUSY_MS });
        log.info("执行中拦截压缩指令", {
          op: "compact-blocked",
          where: "useChatSession.ts#submit",
          fields: { sessionId: activeIdRef.current ?? null, mode: opts?.mode ?? getFollowupMode() },
        });
        return false;
      }
      // ★ Slash 命令拦截：先尝试把以 / 开头的输入当 DSH 命令走 commands/execute
      //   （不建乐观气泡、不占 prompt 槽位）。已知命令：/compact /goal /plan /permission
      //   等——DSH 侧 commands/list 注册的命令。execute 解析不到命令（返回空）时，
      //   说明这是技能 `/<skill-id>` 引用（如 /doc-summary）或未登记 slash，不能吞掉，
      //   交回下方普通 prompt 路径发给模型（见分支内 commandId 判定）。
      if (trimmed.startsWith("/")) {
        // ★ `/关闭技能`：粘性激活的退场口（2026-11-18）。清空本会话的技能激活集并提示，
        //   这条命令**不发给模型**（否则模型会回一句「好的」污染会话）。后端同样识别这批
        //   命令（`isSkillCancelText`），这里只是省掉一次 prompt 与噪音。
        //   会话还不存在时不必新建 —— 没有会话就没有登记，直接提示即可。
        if (SKILL_CANCEL_COMMANDS.includes(trimmed.split(/\s+/)[0] ?? trimmed)) {
          if (!sid) {
            toast("当前还没有会话，没有需要关闭的技能", { kind: "info" });
            return true;
          }
          try {
            await client.setSessionSkillRef(sid, trimmed);
            toast("已关闭本会话的技能（技能工具不再参与后续提问）", { kind: "info" });
          } catch (error: unknown) {
            toast(`关闭技能失败：${describeRpcError(error)}`, { kind: "error" });
          }
          log.info("显式关闭技能", {
            op: "slash-execute",
            where: "useChatSession.ts#submit",
            fields: { sessionId: sid, command: trimmed },
          });
          return true;
        }
        if (!sid) {
          sid = await createSessionOnce();
          if (!sid) return false;
          setActiveId(sid);
        }
        const cmdName = trimmed.split(/\s+/)[0] ?? trimmed;
        // /compact：用行内状态分隔线代替 toast（对齐参考 UI 的「—— ✓ 上下文已压缩 ——」）。
        if (cmdName === "/compact") {
          setCompactionStatus("compacting");
        }
        try {
          const resp = (await client.executeCommand(sid, trimmed)) as {
            commandId?: string;
            result?: { kind?: string; text?: string; sourceEventSeq?: number };
          } | null;
          // 落日志：记录命令名、返回 kind/text/sourceEventSeq，便于后续排查 compaction 效果。
          log.info("slash 命令已执行", {
            op: "slash-execute",
            where: "useChatSession.ts#submit",
            fields: {
              sessionId: sid,
              command: cmdName,
              commandId: resp?.commandId ?? null,
              resultKind: resp?.result?.kind ?? null,
              resultText: resp?.result?.text ?? null,
              sourceEventSeq: resp?.result?.sourceEventSeq ?? null,
            },
          });
          // 只有真正解析到注册命令（vendor commands/service 返回 commandId）才是命令轮，
          // 到此结束、不发模型。命令未解析（resp 为空 / 无 commandId）多为技能 `/<skill-id>`
          // 引用（如 /doc-summary）或未登记 slash —— 不能吞掉，交回下方普通 prompt 路径：
          // tool-skill pre-step 识别手势注入技能正文，模型据此激活对应技能。
          if (resp?.commandId === undefined) {
            log.info("slash 未命中注册命令，按普通消息发送", {
              op: "slash-execute",
              where: "useChatSession.ts#submit",
              fields: { sessionId: sid, command: cmdName },
            });
          } else {
            if (cmdName === "/compact") {
              // 不自动清除——分隔线作为永久标记保留在聊天流中。成功由 checkpoint 折叠线表达。
              // ⚠️ 不能只看 commandId 就标 done：vendor 命令返回 commandId 但执行失败时
              // result.kind='error'（真机 2026-11-19：billion-context 拒绝 dsh 原生压缩，
              // compaction/end 带 error、command/done kind=error）→ 误标 done 会让用户以为
              // 压缩成功，而投影层又没有 checkpoint，最终界面上什么标记都没有。
              if (resp?.result?.kind === "error") {
                setCompactionStatus("failed");
              } else {
                setCompactionStatus("done");
              }
            }
            return true;
          }
        } catch (err) {
          log.error("slash 命令执行失败", {
            op: "slash-execute",
            where: "useChatSession.ts#submit",
            fields: { sessionId: sid, command: trimmed, ...errorFields(err) },
          });
          if (cmdName === "/compact") {
            setCompactionStatus("failed");
          } else {
            toast(`命令执行失败：${describeRpcError(err)}`, { kind: "error" });
          }
          return false;
        }
      }
      // 是否「本会话的第一条提问」——自动标题只认第一问，之后再提问一律不触发。
      // 必须防一种竞态：打开一个**已有历史**的会话时消息还没加载完，光看「当前有没有消息」
      // 会把它误判成首问、让老会话白跑一次标题生成。所以：
      //   · 本次提交才创建会话（activeId 为空）→ 必然是首问；
      //   · 否则以 follow 的 snapshot 为权威：snapshot 已落地且窗口内一条消息都没有，才算空会话。
      // 历史未就绪时一律不触发 —— 宁可漏一次（标题先留占位名），也不要给老会话乱改名。
      // ⚠️ 这个判定必须在 prompt() 之前取值：prompt 会让 DSH 投射 turn/start，之后再用任何
      //    「本会话是否为空」的口径都会带上自己刚发出的这一轮。
      //   判据必须是**同步 ref**，不能用 messages / status 这类 React state：
      //   snapshot 到达时 `setStatus("ready")` 立即提交，而 `setMessages` 走 flush() 的 RAF
      //   合并提交 —— 两者之间存在「status 已是 ready、messages 仍为空」的一帧。窗口在后台 /
      //   最小化时 RAF 被浏览器挂起，这一帧可能一直持续到用户回来交互 → 老会话被误判成首问、
      //   白跑一次模型调用。改用 follow 的 snapshot 同步落地的 ref：snapshot 已应用（cursor>=0）
      //   且窗口内一条消息都没有（durable 为空）才算「空会话」。
      //   ⚠️ cursorRef / durableRef 都在 snapshot 分支里**同步**赋值（不经过 RAF），
      //      所以「重开一个已有一轮对话的老会话」在这里必然 durable 非空 → 绝不触发。
      if (!sid) sid = activeId;
      // ⚠️ 必须用「进入 submit 时 activeId 是否为空」判定首问，**不能用 sid === null**：
      // slash 分支（如 /openapi-forge 技能引用，未命中注册命令要交回模型）会先
      // createSessionOnce() 并把 sid 填上，走到这里 sid 已非空；若用 sid 判定，
      // 技能首问会被误判成「非首问」→ autoTitleFromFirstQuestion 永不触发 → 标题一直是占位名
      // （2026-11-19 实测：11/18 起所有 /openapi-forge 会话 user_title 全为 null）。
      // 11-13 的 5410eff3 把 activeId===null 改成 sid===null 引入此回归，这里改回。
      // activeId 是本次 submit 闭包的 prop，slash 分支的 setActiveId 不会同步改写它，判定可靠。
      const createdNow = activeId === null;
      const snapshotApplied = cursorRef.current >= 0;
      const isFirstQuestion = createdNow || (snapshotApplied && durableRef.current.length === 0);
      // ★ 每次提问前都按「输入框下面选定的档」重推一次 Node 侧 store。
      // 提示词里的 `Current permission:` 与 skill-guard 的拦截都读这个**进程级单例**，
      // 别的窗口/会话切档、DSH 重启都会让它漂移；只在建会话时推一次不够 —— 那种做法会让
      // 第二问开始又用回别的值。这里每轮推一次，口径统一成「屏幕上显示什么，就用什么」。
      // ★ 从本窗口的会话状态实例读当前档（取代旧的模块级全局 activeMode），避免串窗。
      //   createdNow 时用户手选值存在 `scope:` 这个「尚未落库的新会话实例」里，
      //   ⚠️ 必须在 createSessionOnce() 之前捕获：建完会话 sid 一变就换桶，读不到手选值了。
      const submitPermission = activePermissionOf(scope, createdNow ? null : sid);
      await pushPermissionMode(sid ?? undefined, submitPermission);
      if (!sid) {
        sid = await createSessionOnce();
        if (!sid) return false;
        // 会话模式（仅聊天 / 任务）必须先于 setActiveId 落库（DB + DSH 进程内镜像）。
        // 不落的话首条提问的工具集仍按默认档带全套工具；更糟的是 —— setActiveId 一执行，
        // useSessionChatMode 的读库 effect 就会带新 sessionId 发 getSessionMeta，与这里
        // 稍后（等模型 / 权限同步完）才执行的 syncChatModeToSession 构成竞态：读先到时会
        // 拿到尚未写 chat_mode 的行 → 归一化成任务模式，并把模块级 activeMode 一并改掉，
        // 随后 syncChatModeToSession 落的就是 task —— 正是「新会话首问后模式跳回任务」的
        // 根因（2026-10-26 实测）。先落库再 reveal 会话，读到的必然是用户选定的值。
        await syncChatModeToSession(sid, scope);
        setActiveId(sid);
        // 会话是本轮才创建的：把当前模型选择同步到它上面再 prompt。
        // 「会话就绪」effect 的补同步是 fire-and-forget，可能晚于 prompt 才到达 → 首条消息
        // 会落到 DSH 默认模型。这里先 await 同步完成，保证第一条提问就用用户选中的模型。
        await syncModelToSession(sid);
        // 权限档同理（顺序同模型：先 await 再 prompt）：DSH 新建会话时按预设档建，
        // 若本次打开选的不是那一档，必须在下发 prompt 之前落到会话上 —— 否则首条提问会
        // 按预设档执行（用户把默认设成「只读」，这一轮却拿到了写权限）。
        await syncPermissionToSession(sid, submitPermission, scope);
        // 对话级工作空间也在这里补落：首页时 select 过但会话还没建 → 落库只影响本会话。
        await syncWorkspaceToSession(sid);
      }
      // ★ 业务表单引用状态（每轮都推，不只是新会话）：本轮文本里有没有 `<mcp>` / 带 form 的
      // `<quote>` 块，决定业务表四工具与 `dasep:business-forms` 说明段进不进场。
      // 必须在 prompt() 之前完成（wire 工具在装配时定死）。
      await syncFormRefToSession(sid, trimmed);
      // ★ 技能引用状态（每轮都推）：本轮文本首段 `/<skill-id>` 决定该技能工具是否进本轮 wire。
      // 必须在 prompt() 之前完成（when 准入在本轮 resolve 准入阶段实时读镜像）。
      await syncSkillRefToSession(sid, trimmed);
      // ── T5 并发闸门：先过闸再发 ────────────────────────────────────────────
      // 超额是**排队**（不是拒绝）。这里可能挂住数十秒，直到被补位；用户点「取消排队」→
      // acquireSlot 返回 null → 本函数返回 false → Chat.tsx 把正文放回输入框。
      // ⚠️ 闸门不可用（桥未挂载 / DSH 未重启 / 网络抖动）时 acquireSlot **直接放行** ——
      //    限流是产品策略，绝不能因为它挂了就把聊天堵死。
      // ⚠️ 幂等：同一会话已持票（本轮在跑时又发一条）时后端复用原票，不会重复占位。
      gateAbortRef.current?.abort();
      const gateAbort = new AbortController();
      gateAbortRef.current = gateAbort;
      let gateTicket = "";
      try {
        const admission = await acquireSlot(sid, trimmed, {
          signal: gateAbort.signal,
          onPosition: (position) => setGateQueue({ position }),
        });
        if (admission === null) {
          log.info("用户取消排队", {
            op: "gate",
            where: "useChatSession.ts#submit",
            fields: { sessionId: sid },
          });
          return false;
        }
        gateTicket = admission.ticket;
        gateTicketRef.current = gateTicket;
      } finally {
        if (gateAbortRef.current === gateAbort) gateAbortRef.current = null;
        setGateQueue(null);
      }
      const requestId = opts?.requestId ?? crypto.randomUUID();
      log.info("发起聊天", {
        op: "send",
        where: "useChatSession.ts#submit",
        fields: { sessionId: sid, requestId, firstQuestion: isFirstQuestion, text: trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed },
      });
      // 乐观气泡：普通发送 / 排队追加都显示（等待期间用户可见这条已发出）。
      // **打断模式（steer）的执行中追加消息（带 requestId）不建乐观气泡**（2026-11-04）：
      // 它不显示为独立气泡、回复并入前一轮（suppressed 机制）；普通消息（无 requestId）
      // 无论模式都正常显示。
      const isSteerFollowup =
        opts?.requestId !== undefined && (opts?.mode ?? getFollowupMode()) === "steer";
      if (isSteerFollowup) {
        // 登记 rpcId：user/message 事件到达时凭 source.rpcId 打 suppressed（不显示、不切轮）。
        // 放在 submit 内部（而非只靠调用方 registerSteerFollowup）：主程序草稿条与
        // 数字员工单聊（ChatPanel submit({mode}) 不传 requestId 的路径由外部登记）统一兜底。
        if (!steerFollowupIdsRef.current.has(requestId)) {
          steerFollowupIdsRef.current.add(requestId);
          writeSteerFollowupIds([...steerFollowupIdsRef.current]);
        }
        log.info("打断追加已登记", {
          op: "steer-followup-registered",
          where: "useChatSession.ts#submit",
          fields: { requestId, sessionId: sid },
        });
      } else {
        const optimistic: Entry = { id: `rpc:${requestId}`, messageId: null, role: "user", text: trimmed, reasoning: null, at: Date.now(), seq: null, attachments: [] };
        optimisticRef.current = [...optimisticRef.current, optimistic];
        // 跨实例镜像（问题4）：切页会卸载整个 Chat 组件，回来时 optimisticRef 归零、
        // 而这轮提问可能还没被 DSH claim 写进历史（「准备上下文」阶段），快照里看不到。
        // 先按 sessionId 记一份，快照到达时只恢复未被 claim 的；发送失败回滚会撤掉。
        recordPendingSubmit(sid, { rpcId: requestId, text: trimmed, at: optimistic.at });
        flush();
      }
      try {
        // ★ 受理中即置位（不是等 prompt 返回才置 working，见 submitting 注释）：
        //   prompt 在途的几秒里，这一轮必须算「还在跑」，不能渲染成「回复中断」。
        setSubmitting(true);
        // 发送前把暂存附件上传并序列化为 content part（无附件则返回 []）。
        const extra: readonly DshPromptContentPart[] = attachmentPartsRef.current
          ? await attachmentPartsRef.current(sid)
          : [];
        await client.prompt({
          requestId,
          sessionId: sid,
          // 执行中追加消息模式（2026-11-04 配置化）：调用方显式传 mode（如数字员工单聊按
          // employeeModule.chat.followupMode 覆盖）优先，否则用全局配置（设置 · 通用 ·
          // 执行中追加消息，config.yml 顶层 followupMode，默认 steer=打断；queue=排到当前轮后）。
          mode: opts?.mode ?? getFollowupMode(),
          content: [{ type: "text", text: trimmed }, ...extra],
        });
        // T5：本轮已受理 —— 标记 armed（回合结束时才释放）+ 开续租（槽位靠租约保活）。
        gateArmedRef.current = true;
        if (gateLeaseStopRef.current === null) gateLeaseStopRef.current = startLeaseRenewal(gateTicket);
        // 打断模式（steer）定版为「注入续跑」（2026-11-04 晚，撤销同日的 cancel 中断方案）：
        // vendor 的 agent.steer 把消息 splice 进 next-step 队列，**当前模型调用跑完、
        // 下一个 step 边界 claim 追加消息继续同一任务** —— 与 WorkBuddy / Claude Code 等
        // agent 客户端一致：追加内容在中间步骤被吸收（长任务的下一步就插进去，不用等
        // 整个任务跑完），最终只呈现一段连续答复。曾试过受理后 session/cancel 中断当前
        // 执行（豆包式打断重答），实测会话被停后 driver 未必重启 → 「已中断」且无回复
        // （用户截图实锤），已废弃。呈现层由 useTurns 把 claim 后的输出并入同一轮（B 派）。
        // 发送成功 → 清空附件暂存（失败路径不清除，便于用户移除后重试）。
        onConsumedRef.current?.();
        // 首条提问 → 自动给会话命名：<10 字直接用提问，≥10 字借模型压成 10–15 字。
        // fire-and-forget：标题生成不阻塞也不影响聊天主链路，失败只在内部记日志。
        // 命名完成后再刷新共享会话列表 —— 否则这个刚建的会话不会进侧栏（见下）：
        // 侧栏读的是 session/list 快照，它只在窗口重新获得焦点时同步，而左上角「新建会话」
        // 这条路径（AiSidebarNav → onOpenChat 无参 → 聊天页挂载时 createSessionOnce）没有任何
        // refresh 调用，不主动刷就一直看不见。
        // ⚠️ 顺序不能反：先等标题落库，再刷新，否则刷回来的是没有标题的旧快照。
        if (isFirstQuestion) {
          void autoTitleFromFirstQuestion(sid, trimmed)
            .catch(() => undefined)
            .then(() => refreshSessionList({ force: true }))
            .catch(() => undefined);
        }
        log.info("聊天提交成功", {
          op: "send",
          where: "useChatSession.ts#submit",
          fields: { sessionId: sid, requestId, attachments: extra.length },
        });
        // 本轮开始执行：标记 working，供折叠块展示执行步骤；新一轮开始即清掉上一轮的「已停止」。
        setWorking(true);
        // 交接给 working：受理已完成，后面的「还在跑」由 turn 事件驱动。
        setSubmitting(false);
        setStopped(false);
        setHardStopped(false);
        // 记录本次成功提交的用户文本：超时后供「重试本消息」重新 submit。
        lastUserTextRef.current = trimmed;
        setRetryableText(trimmed);
        // 挂起「等待模型首次回复」的超时兜底：超时未收到任何 assistant 帧/事件 → 通用提示，
        // 避免模型配置异常 / 断网 / key 无效时界面静默无反应。这是「可重试」类错误：
        // 界面据此提供「重试本消息」入口（见返回的 lastUserText / retryLastMessage）。
        // 2026-11-18 用户实报：模型在 429 自动重试期间本来就长时间无输出，30s 首回复超时
        // 会直接把**正在重试的回合**掐掉（界面显示「回复中断：30 秒内没有任何模型输出」，
        // 而真相是限流重试中）。重试是明确的「还在跑」状态 → 顺延一个窗口，不计超时。
        const armFirstFrameTimeout = (): ReturnType<typeof setTimeout> => {
          const t = setTimeout(function onTimeout() {
            if (pendingRef.current?.requestId !== requestId) return;
            if (retryingRef.current !== null) {
              log.info("模型正在自动重试，顺延「等待首回复」超时窗口", {
                op: "timeout-defer",
                where: "useChatSession.ts#submit",
                fields: {
                  sessionId: sid,
                  requestId,
                  attempt: retryingRef.current.attempt,
                  max: retryingRef.current.max,
                  code: retryingRef.current.code,
                },
              });
              touchActivity();
              // 重新挂：句柄写回 pendingRef，保证 clearPending 仍能取消最新那个定时器。
              const next = armFirstFrameTimeout();
              if (pendingRef.current?.requestId === requestId) pendingRef.current.timer = next;
              return;
            }
            // 2026-11-21 用户实报（session-9e156452 / opencode/big-pickle）：本轮 toolCount=0，
            // 却有 4 万+ 思考字符 + 一排 Ran node / Edited —— 全是上游 provider 自己执行的工具。
            // 这类工具的审批帧（approval/asked|decided）在本文件里会按「命名空间:方法」标记
            // providerToolAtRef，但 30s 首帧超时只认 assistant/message / 流 start，于是工具跑
            // 几分钟、或停在审批条等人点时，30s 一到就被误判成「无任何输出」掐断 —— 界面报
            // 「30 秒内没有任何模型输出」，后端 cancel 又没真停住，硬拖了 12 分钟才收敛。
            // 静默看门狗已对这类请求放宽到 5 分钟（TURN_PROVIDER_TOOL_IDLE_TIMEOUT_MS），且超时前
            // 会探测 approvalPending/userQuestionPending —— 兜底交给它，这里清挂起、不 abort。
            // 真断网 / key 无效仍会在 30s 正常报错（那时没有任何 provider 工具进展标记）。
            if (providerToolAtRef.current > 0) {
              log.info("本轮有 provider 自带工具进展，首帧超时顺延给静默看门狗", {
                op: "timeout-defer",
                where: "useChatSession.ts#submit",
                fields: { sessionId: sid, requestId, providerToolAt: providerToolAtRef.current },
              });
              touchActivity();
              clearPending();
              return;
            }
            pendingRef.current!.fired = true;
            log.warn("等待模型回复超时（可能模型配置异常或网络不可用）", {
              op: "timeout",
              where: "useChatSession.ts#submit",
              fields: { sessionId: sid, requestId },
            });
            // 立即停止模型调用链路：主动 cancel 后端运行，避免模型在后台空转。
            void client.cancel({ sessionId: sid }).catch((e: unknown) => {
              log.warn("超时取消运行失败", { op: "cancel", where: "useChatSession.ts#submit-timeout", fields: errorFields(e, { sessionId: sid }) });
            });
            // 只陈述观测到的事实：30 秒内一个输出都没有；原因未从模型侧取得，不做推测。
            setError("模型未响应（30 秒内没有任何输出）。可切换模型后点「重试本消息」");
            setErrorKind("error");
            const abortMsg = "30 秒内没有任何模型输出，客户端已自动停止本轮。模型侧未返回具体原因";
            setAbortReason(abortMsg);
            persistAbortReason(sid, abortMsg, currentTurnSeqRef.current);
            // 关键：超时即「后端未在 30s 内收敛」，若只设错误而不清 working，
            // ExecutionBlock 会永久停在「思考执行」扫描态（active 持续为真），
            // Composer 也卡在停止按钮、无法发送/重试。主动清零执行态，让卡片折叠、恢复可交互。
            setWorking(false);
            setStopped(false);
            setHardStopped(false);
            // toast 由 Chat.tsx 的 session.error effect 统一弹出（常驻，手动关闭）。
          }, MODEL_RESPONSE_TIMEOUT_MS);
          return t;
        };
        const timer = armFirstFrameTimeout();
        pendingRef.current = { requestId, timer, fired: false };
        return true;
      } catch (e) {
        log.error("聊天提交失败", {
          op: "send",
          where: "useChatSession.ts#submit",
          fields: errorFields(e, { sessionId: sid, requestId }),
        });
        // 失败回滚乐观气泡（打断追加未创建气泡，跳过）；同时撤掉跨实例镜像，
        // 避免切页回来把这条**没发出去**的提问恢复成气泡（问题4）。
        if (!isSteerFollowup) {
          optimisticRef.current = optimisticRef.current.filter((x) => x.id !== `rpc:${requestId}`);
          clearPendingSubmit(sid, requestId);
        }
        // T5：提交失败且**本轮没真的开始**（没 armed）→ 立刻还槽位（否则要等 120s 租约过期）。
        // 若本轮已在跑（armed），票属于那个回合，交给回合结束的统一释放，别在这里重复释放。
        if (gateTicket !== "" && !gateArmedRef.current) {
          gateTicketRef.current = "";
          void releaseSlot(gateTicket);
        }
        // 提交失败多为终态（会话不存在 / 参数错误等）→ 稳定中文文案：先认 RPC 错误码
        // （多开 DSH 的 session/writer-held / agent-busy 等，见 rpcMessages.ts），
        // 未命中再复用模型探测的友好错误映射。
        setError(describeRpcError(e) ?? friendlyModelError(e));
        setErrorKind("error");
        // 提交没成 → 受理中结束（否则这一轮会一直挂「准备中」，用户看不到报错）。
        setSubmitting(false);
        // toast 由 Chat.tsx 的 session.error effect 统一弹出（常驻，手动关闭）。
        flush();
        return false;
      }
    },
    [activeId, createSessionOnce, flush, syncModelToSession],
  );

  const cancel = useCallback(() => {
    const sid = activeId;
    if (!sid) return;
    // 先清掉「等待首回复」超时挂起：避免后端已收敛（turn/end aborted）但 30s 超时未到时误报「模型未响应」。
    clearPending();
    // 用户主动停止 = 中性语义（气泡只显示「已停止」），清掉自动停止原因。
    setAbortReason(null);
    // 2026-11-18 用户定版：手动停止也要在历史里留下一句**事实陈述**——
    // 「你手动停止了本轮对话」。它只记录"谁做的、做了什么"（本地点击行为，不经猜测），
    // 不解释成"模型有问题"；按 turnSeq 落盘，刷新 / 切会话回来仍在。
    persistAbortReason(sid, MANUAL_STOP_REASON, currentTurnSeqRef.current);
    // 乐观清零执行态：即便后端卡死、永远不回 turn/end，点击「停止」也能立即解冻
    // （折叠执行块、Composer 恢复可发送），不必傻等 30s 超时兜底。
    setWorking(false);
    void client.cancel({ sessionId: sid }).catch((e: unknown) => {
      log.warn("取消运行失败", { op: "cancel", where: "useChatSession#cancel", fields: errorFields(e) });
    });
  }, [activeId, clearPending]);

  /** T5：取消排队（仅排队中有效）。abort 等待 → acquireSlot 返回 null → submit 返回 false。 */
  const cancelGate = useCallback(() => {
    gateAbortRef.current?.abort();
  }, []);

  /** 重试打开会话历史流：错误/断流后重新 follow（对齐 DSH openState 的 error → retry 入口）。 */
  const retryOpen = useCallback(() => {
    const sid = activeId;
    if (!sid) return;
    // force：错误态那条流已经死了，但仍占着 followedSidRef，必须真的重开。
    startFollow(sid, true);
  }, [activeId, startFollow]);

  /** 重试本消息：超时/可重试失败后，把最近一次提交的用户文本重新 submit。 */
  const retryLastMessage = useCallback(async (): Promise<boolean> => {
    const text = retryableText ?? lastUserTextRef.current;
    if (!text) return false;
    return submit(text);
  }, [retryableText, submit]);

  const loadMore = useCallback(async () => {
    const sid = activeId;
    if (!sid || loadingMore || !hasMore) return;
    const oldest = durableRef.current.reduce<number | null>(
      (min, e) => (e.seq !== null && (min === null || e.seq < min) ? e.seq : min),
      null,
    );
    setLoadingMore(true);
    try {
      const page = await client.page({
        address: { kind: "session", sessionId: sid },
        throughSeq: cursorRef.current,
        ...(oldest !== null ? { beforeSeq: oldest } : {}),
        // 翻页窗口：2026-11-14 从 500 收到 120 条/页。DSH 的 records 是区间内**全部事件**
        // 原样序列化（含工具参数/结果、reasoning delta、system 注入），500 条消息对应的一页
        // 动辄数 MB。turnWindow 保留（至少 50 消息 + 2 轮）保证切在回合边界、不截断 mid-turn；
        // vendor 的 validateHistoryWindow 要求 minMessages <= maxMessages，50 <= 120 合法。
        // ⚠️ 开屏 follow 的 500/2 窗口**刻意不改**：开屏窗口越大，越多会话 hasMore=false，
        // 根本不会发本请求；连开屏一起收窄反而会制造更多需要翻页的会话。
        maxMessages: 120,
        turnWindow: { minMessages: 50, minTurns: 2 },
      });
      const existing = new Set(durableRef.current.map((e) => e.seq));
      const pageEvents: ProjectionEvent[] = [];
      for (const rec of page.records) {
        const ev = asRecord(rec.event);
        if (!ev) continue;
        const entry = eventToEntry(ev);
        if (entry && entry.seq !== null && !existing.has(entry.seq)) {
          durableRef.current.push(entry);
          existing.add(entry.seq);
        }
        pageEvents.push(ev);
      }
      // 本页若含删除/折叠的替换事件，剔除落在区间内的条目（否则翻回历史时被删消息复活）。
      const pageRanges = collectReplaceRanges(pageEvents);
      if (pageRanges.length > 0) durableRef.current = dropReplaced(durableRef.current, pageRanges);
      mergeEventRecords(pageEvents);
      setHasMore(page.hasMore);
      flush();
    } catch (e) {
      log.warn("加载更早消息失败", {
        op: "read",
        where: "useChatSession.ts#loadMore",
        fields: errorFields(e, { sessionId: sid }),
      });
      setError(e instanceof Error ? e.message : String(e));
      setErrorKind("error");
    } finally {
      setLoadingMore(false);
    }
  }, [activeId, hasMore, loadingMore, flush, mergeEventRecords]);

  // 2026-11-14：移除「打开会话自动连续翻页直到取完」的旧逻辑（2026-11-06 定版的直接显示全部对话）。
  // 改为**分页 + 上滑到顶自动加载**（对齐 deepseek-harness 桌面版 conversation 翻页）：
  // 打开只加载 follow 快照窗口，更早历史由 ChatHistory / EmployeeChatMessages / TeamChat 的
  // onScroll 在滚到顶部时触发 onLoadMore 增量预取（loadMore 自带 beforeSeq 游标与重入保护）。
  // 跳转队列（ChatHistory tryJumpToSeq）的 onLoadMore 兜底保留，与本逻辑幂等（loadMore 有重入保护）。

  /**
   * 新建（或 fork 派生）会话并切换。
   *
   *  - `opts` 省略：空白新会话（`session/create`，顶部/侧栏「新建会话」语义，原逻辑不变）；
   *  - `opts.atSeq` 给定：消息级「新会话中继续」—— 从当前会话 fork 继承
   *    `[fromSeq, atSeq]` 区间（默认 fromSeq=0 时为到该消息为止的前缀；消息级入口传
   *    fromSeq=该轮提问 seq → 只带「提问 + 回复」），经 fork 领域模块派生标题；
   *    失败不离开当前会话。
   */
  const createNewSession = useCallback((opts?: { fromSeq?: number; atSeq?: number }) => {
    followCloseRef.current?.();
    followCloseRef.current = null;
    durableRef.current = [];
    streamRef.current = null;
    optimisticRef.current = [];
    removedRef.current = new Set();
    pendingSeqRef.current = null;
    pendingRef.current = null;
    cursorRef.current = -1;
    // 事件缓冲（投影层输入）同步清空。
    eventsBufRef.current = [];
    eventsNeedSortRef.current = false;
    eventsDirtyRef.current = true;
    setStreaming(false);
    setHasMore(false);
    setStatus("loading");
    setError(null);
    setErrorKind(null);
    flush();
    void (async () => {
      const sourceId = activeIdRef.current;
      try {
        // fork 需要源会话（菜单只在消息上出现，理论上必有；防御性兜底）。
        let nextId: string;
        if (opts && opts.atSeq !== undefined) {
          if (!sourceId) return;
          nextId = await forkSessionWithTitle(client, sourceId, opts);
        } else {
          const cwd = resolveWorkDirValue({ workDir: currentPathRef.current ?? undefined, defaultWorkspace: defaultPathRef.current ?? undefined });
          const v = await client.createSession(cwd ? { cwd } : {});
          nextId = v.sessionId;
        }
        if (!aliveRef.current) return;
        setActiveId(nextId);
        // 新会话（fork/新建）已产生 → 通知共享会话列表刷新，侧栏/浮层立即出现（否则要等窗口焦点变化才刷新）。
        // force：数据确实变了，必须绕过 §4.1 复用窗口，不能等窗口过期才显示。
        void refreshSessionList({ force: true });
      } catch (e) {
        if (aliveRef.current) {
          log.warn("新会话切换失败（fork/新建）", {
            op: "create",
            where: "useChatSession.ts#createNewSession",
            fields: errorFields(e, {
              sessionId: sourceId ?? null,
              fromSeq: opts?.fromSeq ?? null,
              atSeq: opts?.atSeq ?? null,
              cwd: currentPathRef.current ?? null,
            }),
          });
          setError(forkFriendlyError(e));
          setErrorKind("error");
        }
      }
    })();
  }, [flush]);

  /**
   * 本地移除**未落盘**的临时条目（乐观 `rpc:*` / 流式 `stream:*`，`messageId === null`）。
   *
   * 场景：提交后 DSH 在写 `user/message` 之前就报错 / 被中断（例：技能加载失败
   * `loaded skill name must be a string`），会话日志里只有 `turn/start` + `turn/end(error)`，
   * 界面却留着「用户气泡 + 思考执行 + 回复中断」这一整轮。host 的 dasep-message-delete
   * 是按 messageId 定位 surface 节点做 replace 的，对这类条目**无从下手**（surface 上压根
   * 没有消息节点），只能由视图层剔除 —— 这也是它们能被多选删除的唯一途径。
   *
   * 两件事必须一起做，否则「删了又回来」：
   *  - `removedRef`：commit 里 durable / stream / optimistic 三路条目都按它过滤；
   *  - `pendingSubmits` 跨组件实例镜像：切页重挂载时会把未 claim 的提问恢复成气泡
   *    （10 分钟 TTL），只清被删的那些 rpcId，别误伤仍在排队的提交。
   *
   * 与 host 删除的区别：不改 DSH 日志、不追加 surface replace 事件。这些条目本来就没有
   * 落盘消息，镜像清掉后刷新 / 重开会话也不会复活。
   */
  const removeLocalMessages = useCallback(
    (ids: readonly string[]) => {
      if (ids.length === 0) return;
      const sid = activeIdRef.current ?? "";
      removedRef.current = new Set([...removedRef.current, ...ids]);
      for (const id of ids) {
        if (id.startsWith("rpc:")) clearPendingSubmit(sid, id.slice(4));
      }
      log.debug("本地移除未落盘消息", {
        op: "remove",
        where: "useChatSession.ts#removeLocalMessages",
        fields: { sessionId: sid, count: ids.length },
      });
      flush();
    },
    [flush],
  );

  /**
   * 按需加载历史 chain：snapshot 时不遍历构建，用户展开执行过程块时调用。
   * 只构建一次（chainLoadedRef 守卫），之后增量事件由 applyEvent 追加。
   */
  const loadChain = useCallback(() => {
    if (chainLoadedRef.current) return;
    // 简洁模式：历史执行过程数据直接丢弃，不按需构建（省性能）。
    // 不烧 guard：运行中切回「标准/详细」模式后再调仍可构建。
    if (!collectChainEnabled()) return;
    const records = snapshotRecordsRef.current;
    // snapshot 未到（records 空）不烧 guard：否则首帧前调用一次（如手快先切链路 tab），
    // 之后所有调用都被幂等守卫早退，链路永久为空 —— 等数据到了再构建。
    if (records.length === 0) return;
    chainLoadedRef.current = true;
    ctxRef.current = [];
    const built: ChainEntry[] = [];
    // 只剔除「用户主动删除」的 replace 区间：被遮蔽 seq 的原始事件仍在日志里，链路 tab
    // 不该还显示已删消息。系统提示每轮重发（replace 覆盖上一轮同名节点）与 compaction
    // 折叠是 DSH 内部 surface 维护，历史请求真实发过、条目照常回放 —— 否则第 1 轮的
    // 「请求底座 · 系统提示」会被第 2 轮的重发区间误删（2026-11-04，与群聊 buildChainFromRecords
    // 同口径）。视图层的 collectReplaceRanges 仍按全部 replace 折叠，不受影响。
    const deleteRanges: Array<{ start: number; end: number }> = [];
    for (const recJson of records) {
      const ev = asRecord(asRecord(recJson)?.event);
      if (!ev || asStr(asRecord(asRecord(ev.data)?.source)?.kind) !== "dasep-message-delete") continue;
      const op = asRecord(ev.surfaceOp);
      if (!op || asStr(op.op) !== "replace") continue;
      const start = asNum(op.startSeq);
      const end = asNum(op.endSeq);
      if (start !== undefined && end !== undefined) deleteRanges.push({ start, end });
    }
    const inReplacedRange = (seq: number) => deleteRanges.some((r) => seq >= r.start && seq <= r.end);
    for (const recJson of records) {
      const ev = asRecord(asRecord(recJson)?.event);
      if (!ev) continue;
      const ce = toChainWithContext(ev, ctxRef.current);
      if (ce && !inReplacedRange(ce.seq)) built.push(ce);
    }
    // 统一走 chainBuf（与 flush 提交同一来源）：合并增量已追加的（当前流式轮次），去重 by seq。
    const cur = chainBufRef.current;
    const seen = new Set(built.map((b) => b.seq));
    const tail = cur.filter((p) => !seen.has(p.seq));
    chainBufRef.current = [...built, ...tail];
    setChain(chainBufRef.current);
  }, []);

  // ── 排队项 itemId 回填（修「执行中追加消息」删除/编辑/提升按钮恒灰、切页丢镜像）──
  // 真源是 DSH inbox 投影（follow 快照的 projections / session/projections 的 `inbox` 面）：
  // 每条 next-turn/next-step 消息带 `id`（= updateQueue 要的 itemId）与 `source.rpcId`（= 本端 submit 的 requestId）。
  // 事件流里拿不到该 id：agent/inbox/spliced 在真机是空 inserted 的 claim 事件，
  // user/message 在 claim 之后才带 id（那时 updateQueue 已返回 not-found）。故读投影（参考 ui-conversation 同款）。
  function getInboxFromProjections(proj: DshJsonValue | null | undefined): Record<string, DshJsonValue> | null {
    const p = asRecord(proj);
    if (!p) return null;
    const direct = asRecord(p.inbox);
    const viaValues = asRecord(asRecord(p.values)?.inbox);
    return direct ?? viaValues;
  }
  function syncQueuedFromProjection(projections: DshJsonValue | null | undefined): void {
    const inbox = getInboxFromProjections(projections);
    if (!inbox) return;
    const items: { rpcId: string; messageId: string; text: string }[] = [];
    for (const key of ["next-turn", "next-step"] as const) {
      const arr = asArr(inbox[key]);
      for (const m of arr ?? []) {
        const rec = asRecord(m);
        const src = asRecord(rec?.source);
        const rpcId = asStr(src?.rpcId);
        const messageId = asStr(rec?.id);
        if (!rpcId || !messageId) continue;
        // 打断模式（steer）的追加消息：不登记排队镜像、不恢复乐观气泡 —— 它走「并入前一轮」
        // 展示（suppressed），界面上不该出现这条消息；排队段也只管 queue 模式的追加。
        if (steerFollowupIdsRef.current.has(rpcId)) continue;
        let text = "";
        const content = asArr(rec?.content);
        const first = content && content.length > 0 ? asRecord(content[0]) : null;
        if (first && asStr(first.type) === "text") text = asStr(first.text) ?? "";
        items.push({ rpcId, messageId, text });
      }
    }
    if (items.length === 0) return;
    let changed = false;
    const next = [...queuedRef.current];
    for (const it of items) {
      const idx = next.findIndex((q) => q.id === it.rpcId);
      if (idx < 0) {
        next.push({ id: it.rpcId, itemId: it.messageId, text: it.text, at: Date.now() });
        changed = true;
      } else if (next[idx].itemId !== it.messageId) {
        next[idx] = { ...next[idx], itemId: it.messageId, text: next[idx].text || it.text };
        changed = true;
      }
      // ⚠️ 切页重挂载 / 断流重连后乐观气泡丢失：该消息已进 DSH 队列但**还没被 claim 写入
      // user/message 历史**，快照重放的历史里没有它，乐观内存（optimisticRef）又随旧实例
      // 一起没了 → 聊天里这条追加消息消失（「切走再回来消息不见了」）。这里从 inbox 投影
      // 把仍在排队的消息**恢复为乐观 user 气泡**（rpc:* 命名空间与发送时一致），
      // 直到它被 claim（user/message 到达）时按既有对账逻辑移除。
      if (!optimisticRef.current.some((e) => e.id === `rpc:${it.rpcId}`)) {
        optimisticRef.current = [
          ...optimisticRef.current,
          {
            id: `rpc:${it.rpcId}`,
            messageId: null,
            role: "user" as const,
            text: it.text,
            reasoning: null,
            at: Date.now(),
            seq: null,
            attachments: [],
          },
        ];
        changed = true;
      }
    }
    if (changed) {
      queuedRef.current = next;
      setQueuedFollowups([...next]);
      flush();
    }
    log.info("[DIAG] 排队同步：投影命中", {
      op: "sync-queue",
      where: "useChatSession.ts#syncQueuedFromProjection",
      fields: { projected: items.length, local: next.length, hasInbox: !!inbox },
    });
  }
  /**
   * 提交后 / 快照时回填排队项 itemId。
   *
   * ★ 优先读**会话状态实例里已有的投影**（进会话加载的那份 / follow 快照刚回写的那份），
   *   能回填完就零请求返回 —— 这是消除「进会话第 2 次 session/projections」的关键。
   *   只有确实还有缺 itemId 的排队项（投影滞后一瞬）才单独拉，且结果写回同一个桶，
   *   让权限对齐等其它组件共享，不再各自发一遍。最多重试 3 次；全部回填即停。
   */
  async function refreshQueuedFromServer(sid: string): Promise<void> {
    const key = conversationKey(scope, sid);
    const cached = sessionStateOf(key).projections;
    if (cached !== null) {
      syncQueuedFromProjection(cached);
      if (!queuedRef.current.some((q) => q.itemId === undefined)) return;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const proj = await refreshSessionProjections(key, sid);
      if (proj === null) return;
      syncQueuedFromProjection(proj);
      if (!queuedRef.current.some((q) => q.itemId === undefined)) return;
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  // 会话里实际用过的最后一个模型（真源 request/header → TurnProjection.model）。
  // 只用于模型按钮回显：历史会话可能从未显式选过模型（dasep_session_meta.model 为空），
  // 目录又要等用户点开才拉，没有这个兜底按钮就只能一直显示「选择模型」。
  const projection = useChatProjection(events);
  const lastModel = useMemo(() => {
    for (let i = projection.turns.length - 1; i >= 0; i--) {
      const m = projection.turns[i]?.model;
      if (m !== null && m !== undefined && m.provider !== "" && m.model !== "") {
        return { provider: m.provider, model: m.model } as const;
      }
    }
    return null;
  }, [projection]);

  return {
    messages,
    sessionId: activeId,
    status,
    error,
    errorKind,
    streaming,
    working,
    submitting,
    stopped,
    hardStopped,
    /** 模型请求限流/失败自动重试的实时状态（2026-11-05v2）：null=当前无重试；非空=正在重试中
     *  （含第几次/最大次数/失败码）。供「思考执行」占位即时显示原因，避免干等或空白。 */
    retrying,
    contextTokens,
    lastModel,
    /** 当前轮因重试耗尽而最终失败的原因（绑定到 userSeq，不污染历史轮）；供无输出轮次兜底块
     *  显示「模型限流，已重试 N 次仍无回复」。 */
    retryFailure,
    /** /compact 命令的行内状态分隔线（2026-11-06）：compacting/done/failed/null。 */
    compactionStatus,
    hasMore,
    loadingMore,
    chain,
    events,
    retryableText,
    /** 客户端自动停止（首帧超时 / 静默看门狗）的中文原因；null=没自动停过或已复位。
     *  渲染层只把它挂到最后一轮，避免历史轮被污染（见 ChatHistory 的 isLastTurn）。 */
    abortReason,
    submit,
    cancel,
    /** T5 闸门：排队位次（Composer 上方的「排队中」条）。 */
    gateQueue,
    cancelGate,
    /** 执行中追加：已发送、正排队的本地 FIFO 镜像 + 操作。 */
    queuedFollowups,
    enqueueFollowup: (entry: QueuedFollowup) => {
      if (queuedRef.current.some((q) => q.id === entry.id)) return;
      queuedRef.current = [...queuedRef.current, entry];
      setQueuedFollowups([...queuedRef.current]);
    },
    removeQueuedFollowup: (id: string) => {
      const next = queuedRef.current.filter((q) => q.id !== id);
      if (next.length === queuedRef.current.length) return;
      queuedRef.current = next;
      setQueuedFollowups([...next]);
    },
    updateQueuedFollowupText: (id: string, text: string) => {
      const i = queuedRef.current.findIndex((q) => q.id === id);
      if (i < 0) return;
      queuedRef.current[i] = { ...queuedRef.current[i], text };
      setQueuedFollowups([...queuedRef.current]);
    },
    refreshQueuedFromServer,
    /** 登记打断模式追加消息的 requestId（见接口注释）：入 ref 并持久化，供 eventToEntry 打 suppressed。 */
    registerSteerFollowup: (requestId: string) => {
      const set = steerFollowupIdsRef.current;
      if (set.has(requestId)) return;
      set.add(requestId);
      writeSteerFollowupIds([...set]);
      log.debug("登记打断模式追加消息", {
        op: "register-steer-followup",
        where: "useChatSession.ts#registerSteerFollowup",
        fields: { requestId },
      });
    },
    loadMore,
    retryOpen,
    retryLastMessage,
    createNewSession,
    /** 批量删除中「未落盘条目」的视图层剔除（见上方实现注释）。 */
    removeLocalMessages,
    loadChain,
  };
}
