import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, ReactNode, Ref } from "react";
import chat from "../../styles/chat.module.scss";
import { useAutoScrollbar, ICONS, IconCaret, IconDots, MoreMenu, type MoreMenuItem, toast, locateRequestOf, ConfirmDialog } from '@dasep-ai/component';
import { useChatTags } from "../../hooks/useChatTags";
import HistorySkeleton from "./HistorySkeleton";
// 弹层类组件懒加载：不常开、独立 chunk，避免进聊天页就全量下载（P1 性能优化）。
const TagPicker = lazy(() => import("./TagPicker"));
const MessageScrubber = lazy(() => import("./MessageScrubber"));
const SummaryDialog = lazy(() => import("./SummaryDialog"));
import { tagColorVar, type ChatTag } from "../../store/chatTags";
import type { ChatMessage, ChainEntry } from "./useChatSession";
import VirtualTurnList, { type VirtualTurnListHandle } from "./VirtualTurnList";
import { useTurns, type Turn } from "./turn/useTurns";
import { useChatProjection } from "./projection/useChatProjection";
import type { CompactionSummary, ProjectionEvent, TurnProjection } from "./projection/chatProjection";
import { isIntermediateReplySeq } from "./projection/chatProjection";
import { CompactionDivider } from "./CompactionDivider";
import { groupTurn, type ProcessGroup, type ProcessMember } from "./projection/processGroups";
import { MarkdownText } from "./markdown/MarkdownText";
import { AttachmentCard, UserAttachmentList } from "./markdown/AttachmentCard";
import { createRpcClient } from "../../services/client.ts";
import { MessageErrorBoundary } from "./MessageErrorBoundary";
import { type MessageMetaRow, getDefaultLogger, quoteDisplayLabel, splitQuotes, type QuoteInfo, type QuoteRef, splitFormRefs, stripFormRefs, formatViewRef, findSlashSpans } from '@dasep-ai/common';
import { getModelSelection } from "../../store/modelStore.ts";
import { errorFields } from "../../services/log.ts"
// 输入框 `#` 选中的业务系统表单：提交时编码成 `<mcp>` 块，这里拆出来渲染成一枚标签。
// 复制时把表单标签还原成人话 `#表单名`（与输入框草稿同语法；含空白的标题要带引号）
// `@路径` 引用行 = 「附件」形态（`@` + 可访问的文件）：展示时从正文里拆出来，
// 与上传附件同排显示（见下方的 UserAttachmentList），不再铺成正文文字。
import { splitFileRefs } from "./at-menu.model";
// 提示词引用块（`<prompt name=…>` 整块，发送时展开的形态）：user 消息渲染前折叠回
// `/名称`（原位），与技能引用统一由 findSlashSpans 扫出、画成与输入框同款的小胶囊。
import { collapsePromptRefs } from "./prompt-ref.model";
import { useProcessDisplayMode, type ProcessDisplayMode } from "../../store/thinkingChainStore";
import { useModelDisplayName } from "../../hooks/useModelCatalog";
// 外部引用卡「回到数据源头」：只要从 `<quote data>` 里能解出定位码就把卡片做成可点的
import { getSessionListSnapshot, subscribeSessionList } from "../../store/sessionListStore";
import { findAbortReasonForTurn, parseAbortReasons, type AbortReasonEntry, MANUAL_STOP_REASON } from "../../store/abortReasonStore";
import type { MessageSelection, SelectionMode } from "./message-selection/useMessageSelection";
import MessageSelectCheckbox from "./message-selection/MessageSelectCheckbox";
import ExecutionBlock from "./turn/ExecutionBlock";
// MCP UI（mock 阶段）：解耦模块薄接口。模型输出正文后附加交互面板时使用。
import { getMockUiForTool, McpUiRenderer, type MockUiDefinition } from "../mcp-ui";

const log = getDefaultLogger("dasep-ui.chat-message-meta");

/**
 * 「重新生成」确认窗（毫秒）。
 * 提交成功只代表 DSH 收下了 prompt —— turn 仍可能在**启动阶段**就抛错，
 * 此时 `user/message` 从未落盘。若旧轮在「提交成功」时就落库隐藏，新轮又不存在，
 * 就会新旧皆无 = 整会话历史空白。因此隐藏改为「等新轮真的落盘才确认」，
 * 窗口内没等到任何新消息 → 判定失败、撤销隐藏（宁可见，不可丢）。
 */
const REGEN_CONFIRM_TIMEOUT_MS = 20_000;

// 稳定空数组常量：memo 浅比较要求引用稳定，内联 [] 每次渲染都是新引用（会让子组件白重渲染）。
// 注意只读使用，绝不原地改。
/** 稳定空数组常量：过程分组 memo 浅比较要求引用稳定。 */
const EMPTY_GROUPS: ProcessGroup[] = [];

/**
 * 消息/会话元数据统一 RPC 实例（模块级单例）。
 * 禁止在组件体内 `createRpcClient()`：每次新建都会连带创建新的流客户端，
 * 且把实例放进 effect deps 会让 effect 每次渲染重跑——旧 effect 的 cleanup
 * 会把**在途请求的结果直接丢弃**（alive=false），元数据回显就会永久缺失。
 * 所有读写、整批拉取共用同一实例，effect deps 里不再出现不稳定引用。
 */
const metaRpc = createRpcClient();

/** 聊天对话历史（受控组件，数据来自 useChatSession 的 DSH 实时流）：
 *  用户消息 = 悬停后在气泡下方靠右显示 时间 + 复制；
 *  AI 消息 = 恒显，头行显示「Dasep」，气泡下方靠左显示
 *    复制/点赞/点踩/收藏/「…」更多（摘要/重新生成/引用回复/翻译/新会话中继续，图标+文字）/时间；
 *    「翻译」= 借模型生成译文（**双向**：中文 → 设置·通用·翻译语言选定的外语，其它语言 → 简体中文），
 *    操作条日期右侧出现「翻译中…」/「原文 · 译文」切换（不落库）；复制随当前显示内容复制原文或译文。
 *    「摘要」= 借模型生成要点，弹窗展示并落库到 message_meta.summary（有则秒出）。
 *    「重新生成」= 软替换最后一条回复：先提交同一提问（DSH 无替换接口 → 只能追加），
 *    提交成功后把旧轮（提问 + 旧回复）标记 hidden 并从视图隐藏 → 视觉上即原地替换。
 *    仅最后一轮可用（被替换的旧轮若不是最后一轮，新轮会落在列表末尾、位置对不上）；
 *    非最后一轮的「…」菜单里直接**不显示**这一项。
 *    「引用回复」= 把源消息编码成 <quote> 文本块，随下一条提问一起提交（DSH 只接受
 *    text 片；被引用内容已在会话历史里 → 只带定位 + 有界摘录，见 quoteCodec.ts）；
 *    展示时剥掉标签，还原成可点击跳转的引用卡。
 *    （「删除」已整体下线，代码保留在注释中）
 *    图标按钮悬浮时在其上方显示 tip。
 *  根节点带 data-selectable：全局仅此区域（与输入框）允许选中/全选；
 *  未到底部时在历史区下部居中显示「回到底部」箭头。
 *  messages 变化且用户处于近底部时自动滚到底（流式输出体验）；
 *  历史一次性取全（自动翻页），不再显示「加载更早消息」（2026-11-06 用户定版）。 */

export default function ChatHistory({
  messages,
  chain,
  events,
  streaming,
  working,
  stopped,
  hardStopped,
  // 实时重试状态（2026-11-05v2）：模型限流/失败自动重试中即时上屏，不依赖静态回溯。
  retrying,
  retryFailure,
  // /compact 的行内状态由 useChatSession 维护（2026-11-19 恢复）：即时分隔线让
  // 「正在压缩上下文…」在发出 /compact 后立刻居中可见；成功/失败各有终态。
  // 与投影层 checkpoint 分隔线（成功的压缩在所属轮位置留 ^ 上下文已压缩）并存：
  // 前者给即时反馈，后者给永久位置标记。2026-11-06 曾把即时分隔线整段删掉
  // （只留 checkpoint），失败压缩不产 checkpoint ⇒ 用户全程看不到任何反馈，
  // 即「压缩发出去什么都没有」的根因之一。
  compactionStatus,
  onLoadChain,
  sessionId,
  status,
  error,
  turnError,
  abortReason,
  hasMore,
  loadingMore,
  onLoadMore,
  onRetryOpen,
  retryableText,
  onRetryLastMessage,
  // onDelete, // 暂时禁用删除（删除功能整体下线）
  onQuote,
  onLocateReflect,
  onNewSession,
  selection,
  metaEpoch,
  metaRows,
  onMetaRowUpdated,
  onRegenerate,
  jumpTo,
  onJumpConsumed,
}: {
  messages: ChatMessage[];
  /** 会话调用链（思考 / 工具调用 / 工具结果 / 临时输出），用于内联执行过程块。 */
  chain: ChainEntry[];
  /** 会话原始事件（投影层唯一输入；useChatSession.events）。P0-A：过程展示从事件投影。 */
  events: readonly ProjectionEvent[];
  /** 是否正在流式输出（决定执行过程块展开/折叠）。 */
  streaming: boolean;
  /** 当前是否有正在执行的轮次（提交后 → true，该轮结束 turn/end → false）。 */
  working: boolean;
  /** 最近一轮是否以「用户停止」结束（turn/end 的 reason.kind==='aborted'）；供该轮显示「已停止」。 */
  stopped?: boolean;
  /** 最近一轮是否被 host 硬停（连续调用未启用工具达上限 → 强制输出当前结论）；供该轮显示「已停止 · 能力受限」。 */
  hardStopped?: boolean;
  /** 模型请求限流/失败自动重试的实时状态（2026-11-05v2）：null=当前无重试；非空=正在重试中
   *  （含第几次/最大次数/失败码）。供「思考执行」占位即时显示原因，避免干等或空白。 */
  retrying?: { attempt: number; max: number; code: string; message?: string } | null;
  /** 当前轮因重试耗尽而最终失败的原因（已绑定到 userSeq，不污染历史轮）；供无输出轮次兜底块
   *  显示「模型限流，已重试 N 次仍无回复」。 */
  retryFailure?: { seq: number; attempt: number; max: number; code: string; message?: string } | null;
  /** /compact 命令行内状态分隔线（2026-11-06）：compacting/done/failed/null。 */
  compactionStatus?: "compacting" | "done" | "failed" | null;
  /** 用户展开执行过程块时触发：按需加载历史 chain（snapshot 时不构建）。 */
  onLoadChain?: () => void;
  /** 当前会话 id（消息级元数据 dasep_message_meta 的复合键之一）。 */
  sessionId: string | null;
  /** 会话打开状态：loading / ready / error（对齐 DSH openState）。 */
  status?: "idle" | "loading" | "ready" | "error";
  /** 会话打开失败的中文错误文案。 */
  error?: string | null;
  /** 最近一轮模型调用报错的中文文案（turn/end reason.kind==='error'）；与会话打开错误
   *  区分：这个绑定在最后一条 AI 消息上，渲染在「（已中断）」后面，让错误原因**留在原地**
   *  而不是只在 5 秒 toast 里一闪而过（2026-11-06 用户反馈）。 */
  turnError?: string | null;
  /** 最近一次提交未产出回复的用户文本（超时后可重试）。 */
  retryableText?: string | null;
  /** 客户端自动停止本轮的中文原因（首帧超时 / 静默看门狗）。
   *  这类停止在 DSH 侧只记 `aborted`（与用户点停止同一种），投影 endMessage 恒为 null，
   *  气泡上原本只剩「回复中断」四个字；本字段让原因**留在气泡里**（2026-11-15 用户要求）。
   *  仅对最后一轮生效。 */
  abortReason?: string | null;
  hasMore: boolean;
  loadingMore?: boolean;
  onLoadMore: () => void;
  /** 打开历史失败后重新 follow（重试打开）。 */
  onRetryOpen?: () => void;
  /** 重试最近一次提交（超时后重发同文本）。 */
  onRetryLastMessage?: () => void;
  // onDelete: (id: string) => void; // 暂时禁用删除
  /** 引用回复：把源消息交给页面，作为下一条提问的引用上下文（含 messageId/seq/role）。 */
  onQuote?: (q: QuoteRef) => void;
  /** 外部引用卡「回到数据源头」：带 `<quote data>` 交给页面（切页 + 定位由页面负责）。 */
  onLocateReflect?: (data: Readonly<Record<string, unknown>>) => void;
  /** 新会话中继续：传区间 `{ fromSeq, atSeq }` = 从当前会话 fork 继承该区间（该轮提问+回复）；省略 = 空白新会话。 */
  onNewSession?: (opts?: { fromSeq?: number; atSeq?: number }) => void;
  /** 消息多选状态（由聊天页持有，多选时隐藏输入框、底部钉动作条）。 */
  selection: MessageSelection;
  /** 元数据刷新计数（父级批量收藏落库后自增）：值变化时各条目重读 dasep_message_meta。 */
  metaEpoch?: number;
  /**
   * 当前会话**全部**消息元数据缓存（键 = DSH MessageId，页面层持有、切走清理）：
   * 打开会话 / metaEpoch 变化时由页面整批拉取；本条按 messageId 查出 metaRow 下发。
   */
  metaRows?: ReadonlyMap<string, MessageMetaRow> | null;
  /** 本条写操作（收藏/标签/点赞/上下文/摘要）落库成功回调：父级合并进会话元数据缓存。 */
  onMetaRowUpdated?: (row: MessageMetaRow) => void;
  /** 重新生成该轮回复：把该轮的用户提问交给页面重新提交（undefined = 无可重发生成的提问）。
   *  返回 false = 提交失败 → 不隐藏旧轮（旧回复留着，让用户看到不是「点一下变空白」）。 */
  onRegenerate?: (text: string) => void | Promise<boolean>;
  /** 外部请求跳转到被引用消息（Composer 引用条点击）：token 变化时触发一次。 */
  jumpTo?: { seq: number | null; messageId?: string | null; token: number };
  /** 跳转已消费（无论成败）：父级据此清掉 jumpTo，防止切会话重挂时残留 token 误跳。 */
  onJumpConsumed?: () => void;
}) {
  // P0-2 错误边界：常驻开启，每条消息包一层，单条渲染失败只隔离该条、不拖垮整窗。
  const Boundary = MessageErrorBoundary;
  // 执行块模型徽标：投影层只有裸模型 id（如 "0"），经目录映射成显示名（如「豆包·快速」）。
  const modelLabelOf = useModelDisplayName();
  // P0-1 虚拟列表：常驻开启（turn 级虚拟化），复用既有 onScroll / 贴底 / jump 逻辑。
  const virtualHandleRef = useRef<VirtualTurnListHandle | null>(null);
  // 引用跳转需在回调里读到最新 viewItems：用 ref 兜住（viewItems 声明在下方，避免 TDZ）。
  // 列表项 = 轮次 或 压缩摘要块（union，按 seq 交错渲染）。
  const viewTurnsRef = useRef<Turn[]>([]);
  const sbRef = useAutoScrollbar<HTMLDivElement>();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [showDown, setShowDown] = useState(false);
  // 用户是否处于近底部（用于流式输出时自动跟随；回翻历史时不抢滚动）。
  const nearBottomRef = useRef(true);
  // 上滑到顶自动加载更早：用 ref 镜像可变 prop，避免 onScroll（addEventListener 注册、[] 依赖）读到过期闭包。
  const hasMoreRef = useRef(hasMore); hasMoreRef.current = hasMore;
  const loadingMoreRef = useRef(loadingMore); loadingMoreRef.current = loadingMore;
  const onLoadMoreRef = useRef(onLoadMore); onLoadMoreRef.current = onLoadMore;
  // 一次加载完成（loadingMore 翻转 false）前互斥，避免滚动事件风暴重复请求同一页。
  const loadMoreGuardRef = useRef(false);
  useEffect(() => { if (!loadingMore) loadMoreGuardRef.current = false; }, [loadingMore]);
  // 「用户真的上滑过」门禁（2026-11-14）：开屏定位、VirtualTurnList 的 prepend 锚定、
  // RO 补底、messages 跟随滚底都会**程序写 scrollTop** 并派发 scroll 事件；只判
  // scrollTop < 80 会让长会话一进页面就连锁翻页（旧「打开即全量翻完」换个路径复活）。
  // 只有用户主动滚轮/触摸/拖动后、且本次 scrollTop 确实在变小、并已接近顶部才允许预取；
  // 触发一次即消耗 armed，加载完的锚定 scroll 不能再触发下一页。
  const userScrollArmedRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  // 本次挂载是否已完成「打开会话 → 定位到底」。key 随 sessionId 变化重挂载，保证每次打开都定位。
  const didInitRef = useRef(false);
  // 初始滚动（含异步内容兜底）是否已确认完成：骨架屏必须等到它为 true 才允许淡出，
  // 否则消息还没定位到底、遮罩先消失，用户会看到「先显示前面消息、再跳到底」。
  const [initScrolled, setInitScrolled] = useState(false);
  // 会话「有没有历史」——决定要不要显示加载占位行（确实没有消息的会话一律不显示，见下）。
  // 取值来自 DSH `session/list` 的 `blank`（"folded prefix contains no turn"，实测随列表返回）：
  //   'blank'   新建窗口（无 sessionId）/ 列表标记为空 → 没有历史可等；
  //   'has'     列表确认该会话已有轮次 → 允许出现占位行；
  //   'unknown' 列表暂未收录（例如刚创建的会话，列表刷新还没回来）→ 当作没有，**宁可不出占位**。
  // 用选择器形态订阅：getSnapshot 返回字符串（按值比较），值不变不会因列表轮询白重渲染历史。
  const sessionKind = useSyncExternalStore(
    subscribeSessionList,
    useCallback(() => {
      if (!sessionId) return "blank";
      const item = getSessionListSnapshot().sessions.find((s) => s.sessionId === sessionId);
      if (!item) return "unknown";
      return item.blank ? "blank" : "has";
    }, [sessionId]),
  );
  const mayHaveHistory = sessionKind === "has";
  // 「等消息 commit」的宽限是否已耗尽（2026-11-15）：列表说「有轮次」但 follow 快照应用完
  // 仍一条消息都没有时，骨架屏原先会**永远**挂着（实报：/openapi-forge 会话打不开、一直灰条）。
  // 根因：该会话的用户文本只进过 inbox（`agent/inbox/spliced`），随后被 `removedCount` 移除，
  // 持久化里没有 `user/message` → 投影 turns 有、消息行 0，`messages.length === 0` 让
  // 「消息已渲染才开始卸载骨架」这个条件永不成立。就绪后给一段宽限，超时即认「确实是空会话」。
  const EMPTY_HISTORY_GRACE_MS = 800;
  const [emptyGaveUp, setEmptyGaveUp] = useState(false);
  useEffect(() => {
    if (status !== "ready" || messages.length > 0) {
      setEmptyGaveUp(false);
      return;
    }
    const t = setTimeout(() => setEmptyGaveUp(true), EMPTY_HISTORY_GRACE_MS);
    return () => {
      clearTimeout(t);
    };
  }, [status, messages.length]);
  const stillWaitingHistory = mayHaveHistory && !emptyGaveUp;
  // 是否渲染历史内容：载入中（非 ready/error）不渲染；有历史但消息尚未 commit 的空态也不渲染。
  const renderHistory =
    (status === "ready" || status === "error") &&
    !(status === "ready" && messages.length === 0 && stillWaitingHistory);
  // 骨架屏覆盖层是否仍在树上：就绪后**交叉淡出**（与内容淡入同时），约 0.24s 后卸载。
  // 初值：挂载时就已就绪（如从「调用链」切回聊天视图重挂）或没有历史 → 直接不显示骨架屏。
  const [skelMounted, setSkelMounted] = useState(() => mayHaveHistory && status !== "ready");
  useEffect(() => {
    // 只有「确认有历史」的会话才允许占位行出现；新建/空白/未收录 → 占位行永不出现。
    if (!mayHaveHistory) {
      setSkelMounted(false);
      return;
    }
    if (status !== "ready") {
      setSkelMounted(true);
      return;
    }
    // 就绪但宽限用尽仍然零消息 → 释放骨架屏（确实没有可等的消息）。
    if (messages.length === 0) {
      if (emptyGaveUp) setSkelMounted(false);
      return;
    }
    // 消息已渲染、且初始滚动定位（含异步内容兜底）确认完成后，才开始为卸载计时。
    // initScrolled 为 false 时保持遮罩，避免提前露出未定位的消息。
    if (!initScrolled) return;
    const t = setTimeout(() => setSkelMounted(false), 160);
    return () => {
      clearTimeout(t);
    };
  }, [mayHaveHistory, status, messages.length, initScrolled, emptyGaveUp]);
  // 正在淡出的那次渲染：必须已完成初始滚动（或已确认空会话）才开始淡出动画。
  const skelFading =
    skelMounted && status === "ready" && ((messages.length > 0 && initScrolled) || (messages.length === 0 && emptyGaveUp));
  // 真实标签配置（config.yml 的 chatTags，缺失回内置默认）；标签弹出层与已选圆点都用它。
  const tagOptions = useChatTags();
  // 消息标签汇总（键 = DSH MessageId）：MessageRow 上报，供左侧滚动指示条着色。
  const [tagsById, setTagsById] = useState<Record<string, string[]>>({});
  const onMsgTags = useCallback((mid: string, tags: string[]) => {
    setTagsById((m) => {
      const cur = m[mid];
      if (cur && cur.length === tags.length && cur.every((t, i) => t === tags[i])) return m;
      return { ...m, [mid]: tags };
    });
  }, []);

  // 只有用户主动滚动才「武装」：程序写 scrollTop 不经过这里（见 setBox 的监听注册）。
  const armUserScroll = useCallback(() => { userScrollArmedRef.current = true; }, []);
  const onScroll = useCallback(() => {
    const el = boxRef.current;
    if (!el) return;
    const prev = lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowDown(dist > 24);
    // ★ 贴底态只由「用户主动滚动」改写（2026-11-21 实报）：
    // 打开会话 / 虚拟列表测量 / RO 补底 / messages 跟随都会程序写 scrollTop 并派发 scroll，
    // 这些事件看到的是测量中间帧（内容还在长高），会把刚置好的贴底态误判成 dist > 80 ⇒
    // nearBottom=false ⇒ 后续补底全部停掉，表现就是「打开会话没滚到最底下、回到底部按钮挂着」。
    // 程序化滚底一律不改 nearBottom：它本来就该保持 true；用户翻到中间则由 armed 分支改 false。
    if (userScrollArmedRef.current) nearBottomRef.current = dist < 80;
    // 上滑到顶：分页读取更早历史。**必须用户主动上滑过**（armed）且这一帧 scrollTop
    // 确实在变小；程序写 scrollTop 不会置 armed，故开屏定位 / prepend 锚定 / RO 补底
    // 都不会触发连锁翻页。触发后消耗 armed，需再次上滑才翻下一页。
    if (el.scrollTop < 80 && el.scrollTop < prev && userScrollArmedRef.current
      && hasMoreRef.current && !loadingMoreRef.current && !loadMoreGuardRef.current) {
      userScrollArmedRef.current = false;
      loadMoreGuardRef.current = true;
      onLoadMoreRef.current();
    }
  }, []);

  /**
   * 滚动容器**自身尺寸**的观察器（2026-11-13）：输入框随内容长高到 12 行时，历史区会被
   * flex 压矮 200+px，但浏览器**不会**为此发 scroll 事件 —— 只盯 sizer（内容高度）的
   * VirtualTurnList RO 也不会触发。结果 scrollTop 停在旧位置、底部内容要更大的 scrollTop
   * 才够得着，表现为「滚动条滚不到最下面 / 回到底部按钮一直挂着」。
   * 这里在容器尺寸变化后按贴底态补底，并顺手刷新按钮与 nearBottom。
   */
  const boxResizeRoRef = useRef<ResizeObserver | null>(null);
  const setBox = useCallback(
    (el: HTMLDivElement | null) => {
      boxRef.current?.removeEventListener("scroll", onScroll);
      boxRef.current?.removeEventListener("wheel", armUserScroll);
      boxRef.current?.removeEventListener("touchmove", armUserScroll);
      boxRef.current?.removeEventListener("pointerdown", armUserScroll);
      boxResizeRoRef.current?.disconnect();
      boxResizeRoRef.current = null;
      boxRef.current = el;
      // 重挂（切会话）时清零门禁：新会话开屏的程序滚底不能被旧会话的上滑状态放过。
      userScrollArmedRef.current = false;
      lastScrollTopRef.current = el?.scrollTop ?? 0;
      if (el) {
        el.addEventListener("scroll", onScroll, { passive: true });
        // 只有用户主动滚动才会置 armed；程序写 scrollTop 只派发 scroll、不派发这些事件。
        el.addEventListener("wheel", armUserScroll, { passive: true });
        el.addEventListener("touchmove", armUserScroll, { passive: true });
        el.addEventListener("pointerdown", armUserScroll);
        onScroll();
        if (typeof ResizeObserver !== "undefined") {
          const ro = new ResizeObserver(() => {
            const node = boxRef.current;
            if (node === null) return;
            // 写 scrollTop 会触发 scroll 事件 → onScroll 会再刷新一次 showDown / nearBottom；
            // 这里仍显式重算一次，覆盖「用户翻历史、不补底但按钮该出现」的情况。
            if (nearBottomRef.current && node.scrollTop + node.clientHeight < node.scrollHeight - 1) {
              node.scrollTop = node.scrollHeight;
            }
            const dist = node.scrollHeight - node.scrollTop - node.clientHeight;
            setShowDown(dist > 24);
            // 同上：容器尺寸变化触发的是程序补底，测量中间帧不能改写贴底态。
            if (userScrollArmedRef.current) nearBottomRef.current = dist < 80;
          });
          ro.observe(el);
          boxResizeRoRef.current = ro;
        }
      }
      sbRef(el);
    },
    [onScroll, armUserScroll, sbRef],
  );

  // 把扁平 messages + chain 聚合成轮次（用户提问 → 执行过程 → AI 回复）。
  const turns = useTurns(messages, chain, streaming, working);
  // 工作步骤展示模式：简洁省略过程，标准/详细/完全展开逐级展开（见 thinkingChainStore）。
  const processMode = useProcessDisplayMode();

  /** 一次跳转尝试：目标已在 DOM 里就滚动 + 描边，返回是否命中。 */
  const tryJumpToSeq = useCallback(
    (seq: number): boolean => {
      const box = boxRef.current;
      if (!box) return false;
      // 虚拟列表：目标轮次可能不在 DOM，先 scrollToIndex 滚到该轮次，下一帧再描边。
      const idx = viewTurnsRef.current.findIndex(
        (t) => t.userMsg?.seq === seq || t.aiMsg?.seq === seq,
      );
      if (idx >= 0 && virtualHandleRef.current) {
        // 主动跳转 = 离开贴底态：显式置位，避免虚拟列表的「贴底补底」把视口抢回底部。
        nearBottomRef.current = false;
        virtualHandleRef.current.scrollToIndex(idx, { align: "center" });
        requestAnimationFrame(() => {
          const el = box.querySelector<HTMLElement>('[data-mid="m:' + seq + '"]');
          if (el) {
            el.scrollIntoView({ block: "center", behavior: "smooth" });
            el.classList.add(chat.jumpFlash);
            window.setTimeout(() => el.classList.remove(chat.jumpFlash), 1200);
          }
        });
        return true;
      }
      return false;
    },
    [sessionId, virtualHandleRef],
  );

  /** 待续跳队列：目标不在已加载窗口时先自动「加载更早消息」，加载完再试。 */
  const pendingJumpRef = useRef<{ seq: number; tries: number } | null>(null);

  /** 翻到头仍找不到：明确提示，不再静默失败（静默会让用户以为功能坏了）。 */
  const giveUpJump = useCallback(
    (_seq: number) => {
      log.warn("引用跳转失败：原消息不在当前视图", {
        op: "jump",
        where: "components/chat/ChatHistory.tsx#giveUpJump",
        fields: { sessionId, seq: _seq },
      });
      toast("被引用的原消息不在当前视图里（可能已被重新生成或清理）", { kind: "error" });
    },
    [sessionId],
  );

  /**
   * 跳转到被引用的消息（点引用卡 / 点 Composer 引用条都走这里）。
   * - 目标已加载 → 直接滚动 + 描边；
   * - 目标被「加载更早消息」挡在窗口外 → 自动翻页继续找（有限次），找到再跳；
   * - 翻到头仍没有（被「重新生成」隐藏、或不是同一会话）→ 明确提示。
   */
  const jumpToQuote = useCallback(
    (q: { seq: number | null; messageId?: string | null }) => {
      if (q.seq === null) {
        log.warn("引用跳转失败：该引用没有位置信息", {
          op: "jump",
          where: "components/chat/ChatHistory.tsx#jumpToQuote",
          fields: { sessionId },
        });
        toast("这条引用没有位置信息（可能来自较早版本），无法定位", { kind: "error" });
        return;
      }
      if (tryJumpToSeq(q.seq)) return;
      if (hasMore) {
        pendingJumpRef.current = { seq: q.seq, tries: 0 };
        onLoadMore();
        return;
      }
      giveUpJump(q.seq);
    },
    [tryJumpToSeq, hasMore, onLoadMore, giveUpJump, sessionId],
  );

  // 自动翻页续跳：消息列表变化 / 一轮加载结束后重试，最多 10 轮（防死循环）。
  useEffect(() => {
    const p = pendingJumpRef.current;
    if (!p) return;
    if (loadingMore) return; // 等这一轮加载结束
    if (tryJumpToSeq(p.seq)) {
      pendingJumpRef.current = null;
      return;
    }
    if (!hasMore || p.tries >= 10) {
      pendingJumpRef.current = null;
      giveUpJump(p.seq);
      return;
    }
    p.tries += 1;
    onLoadMore();
  }, [messages.length, loadingMore, hasMore, tryJumpToSeq, giveUpJump, onLoadMore]);

  // 外部请求跳转（Composer 引用条点击）：仅在请求 token 变化时触发一次。
  const jumpRef = useRef(jumpToQuote);
  jumpRef.current = jumpToQuote;
  // 已消费的 token 去重：StrictMode 下 effect 双跑、或父级 setState 传播前重挂，
  // 同一 token 可能到达两次 —— 只认第一次，避免重复跳转/重复报错 toast。
  const consumedTokenRef = useRef<number | null>(null);
  useEffect(() => {
    if (!jumpTo) return;
    if (consumedTokenRef.current === jumpTo.token) return;
    consumedTokenRef.current = jumpTo.token;
    jumpRef.current({ seq: jumpTo.seq, messageId: jumpTo.messageId ?? null });
    // 消费制：触发一次就通知父级清掉 jumpTo。否则切会话（key 变化重挂）时，
    // effect 会对残留的旧 token 再跳一次 —— 旧会话的 seq 在新会话里找不到，
    // 就会凭空弹「被引用的原消息不在当前视图里」。
    onJumpConsumed?.();
    // 只在 token 变化时触发；jumpToQuote 走 ref 取最新值，避免因依赖变化重复跳。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpTo?.token]);

  // ── 「重新生成」的软替换 ──────────────────────────────────────────────
  // DSH 没有「删除 / 替换历史事件」的接口（session/prompt 只能追加），所以旧轮
  // （提问 + 旧回复）只在**视图层**隐藏：落库 dasep_message_meta.hidden=1
  // （重开会话仍然不显示），渲染时过滤掉。新轮追加在末尾——旧轮本是最后一轮，
  // 隐藏后新轮正好出现在同一位置，视觉上就是「原地替换」。
  // 视图隐藏集合 = 服务端 hidden（metaRows 派生）+ 本地乐观隐藏（重生成流程标记）。
  // 拆成两个集合而不是「每会话只初始化一次」的单一集合：metaRows **每次变化都重建**
  // 服务端部分——避免首次拉取数据不完整（hidden 字段缺失 / 时序过早）时被 ref 锁死，
  // 导致重开 / 切回会话后旧轮不再被过滤（旧轮重新可见）。
  const [serverHidden, setServerHidden] = useState<ReadonlySet<string>>(() => new Set());
  const [optimisticHidden, setOptimisticHidden] = useState<ReadonlySet<string>>(() => new Set());
  // 会话级元数据缓存（metaRows，页面层持有）到达 / 刷新 → 重建服务端隐藏集合。
  useEffect(() => {
    const ids = new Set(
      [...(metaRows?.values() ?? [])].filter((r) => r.hidden === 1).map((r) => r.message_id),
    );
    setServerHidden(ids);
    // 重建日志（排障关键：隐藏过滤缺陷曾因「每会话只初始化一次、被 ref 锁死不再重建」
    // 导致重开旧轮重现；此日志用于确认每次 metaRows 变化都重建了隐藏集合）。
    log.debug("重新生成：hidden 集合重建", {
      op: "regenerate",
      where: "components/chat/ChatHistory.tsx#hiddenRebuild",
      fields: { sessionId, rows: metaRows?.size ?? 0, hiddenCount: ids.size },
    });
  }, [metaRows]); // eslint-disable-line react-hooks/exhaustive-deps
  // 切会话：清空上一会话的隐藏状态（乐观 + 服务端），新会话按新 metaRows 重建。
  useEffect(() => {
    setOptimisticHidden(new Set());
    setServerHidden(new Set());
  }, [sessionId]);

  // 渲染判定 = 服务端 hidden ∪ 乐观隐藏（落库前乐观标记也保持隐藏，不闪回）。
  const hiddenIds = useMemo<ReadonlySet<string>>(() => {
    if (optimisticHidden.size === 0) return serverHidden;
    const merged = new Set(serverHidden);
    for (const id of optimisticHidden) merged.add(id);
    return merged;
  }, [serverHidden, optimisticHidden]);

  const isHiddenTurn = useCallback(
    (t: Turn) =>
      (t.userMsg?.messageId != null && hiddenIds.has(t.userMsg.messageId)) ||
      (t.aiMsg?.messageId != null && hiddenIds.has(t.aiMsg.messageId)),
    [hiddenIds],
  );
  // 视图轮次 = 轮次去掉被隐藏的旧轮。注意 turns 必须在**完整** messages 上聚合：
  // chain 步骤按 seq 归属轮次，若提前把消息删掉，旧轮的思考/工具步骤会错算到前一轮。
  const viewTurns = turns.filter((t) => !isHiddenTurn(t));
  // 引用跳转需在回调里读到最新 viewTurns（回调闭包在用户交互时才读 ref，此刻已是最新值）。
  viewTurnsRef.current = viewTurns;

  // 轮次稳定 key（user 消息 id 优先；欢迎语等无 user 的轮用 ai 消息 id）。
  const turnIdOf = (t: Turn): string => t.userMsg?.id ?? t.aiMsg?.id ?? "";
  /** 末轮 key：`abortReason`（客户端自动停止原因）只允许挂在最后一轮。
   *  历史轮的 aborted 都是「用户手动停止」，不能被当前这一次超时原因污染。 */
  const lastViewTurnId = viewTurns.length > 0 ? turnIdOf(viewTurns[viewTurns.length - 1]!) : "";
  /** 「本轮为什么中断」的记录 —— 来源是**会话元数据**（`dasep_session_meta.extra.abortReasons`），
   *  不是 localStorage：localStorage 按 origin 隔离（1420 dev / 18818 / Tauri 壳各一份），
   *  网页版读不到桌面版记的原因（2026-11-18 用户实报「桌面正常、网页只有『回复中断』」）。
   *  内存态 `abortReason` 仍优先给末轮用（刚发生、还没落库回来时也能立刻显示）。 */
  const [abortReasonEntries, setAbortReasonEntries] = useState<readonly AbortReasonEntry[]>([]);
  useEffect(() => {
    if (!sessionId) {
      setAbortReasonEntries([]);
      return;
    }
    let alive = true;
    // 落库发生在每轮异常收尾时；这里按「会话切换 / 轮次推进 / 新原因出现」重读一次即可。
    metaRpc
      .listSessionMeta()
      .then((rows) => {
        if (!alive) return;
        const row = rows.find((r) => r.session_id === sessionId);
        const entries = parseAbortReasons(row?.extra ?? null);
        setAbortReasonEntries(entries);
        log.info("读取中断原因记录（会话元数据）", {
          op: "abort-reason-read",
          where: "ChatHistory.tsx#abortReasonEntries",
          fields: {
            sessionId,
            count: entries.length,
            entries: entries.map((e) => ({
              atMs: e.atMs,
              at: new Date(e.atMs).toISOString(),
              turnSeq: e.turnSeq ?? null,
            })),
          },
        });
      })
      .catch((err: unknown) => {
        if (!alive) return;
        log.warn("读取中断原因记录失败", {
          op: "abort-reason-read",
          where: "ChatHistory.tsx#abortReasonEntries",
          fields: errorFields(err, { sessionId }),
        });
        setAbortReasonEntries([]);
      });
    return () => {
      alive = false;
    };
    // abortReason 变化 = 刚有一轮被客户端停下（落库后需要重读才能看到同轮之外的历史轮）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, turns.length, abortReason]);
  // AI 气泡可见性（2026-11-05 灰空泡修复）：失败尝试的流式条目为防闪烁不再立即清除
  // （见 useChatSession#applyStreamFrame end 分支），可能只有 reasoning 甚至全空 ——
  // 正文为空且无附件的 aiMsg 不渲染气泡（否则是一块灰色空泡，用户实报），让位给
  // 兜底执行块 + 终态说明；其 reasoning 内容仍由执行块/投影层展示。
  // 2026-11-07：流式条目（stream:*）在思考阶段 text 仍为空，旧判据会把整轮判成
  // 「无 AI 消息」→ 走下方兜底执行块（groups 只有 groupTurn(pt)，没有实时叠加），
  // 于是思考阶段看不到任何过程行，等正文出现才一次性切到 MessageRow 把历史组全铺开
  // —— 真机反馈「一次出来多个、中间没有动态」的起点。流式条目一律可见，让整轮
  // 从第一帧起就走同一套 MessageRow + 实时叠加的执行块。
  const aiMsgVisible = (m: ChatMessage | null | undefined): m is ChatMessage =>
    m != null && (
      m.id.startsWith("stream:") ||
      m.text.trim() !== "" ||
      (m.attachments?.length ?? 0) > 0
    );

  // ── 投影层接入（P0-A）：过程展示（思考 / 工具卡片 / 分组摘要）改由事件投影驱动，
  //    不再依赖 useTurns 的「messages + chain 靠 seq 对齐」。
  const projection = useChatProjection(events);
  // user 消息 seq → 投影轮（轮次配对锚点：消息层的轮边界仍由 messages 表达）。
  // 投影轮对象引用稳定（projectChat 复用签名）→ MessageRow 内部按 projectTurn 引用
  // 惰性计算 groups/usage/interrupted，流式期间历史轮 memo 不失效。
  const projByUserSeq = useMemo(() => {
    const m = new Map<number, TurnProjection>();
    for (const pt of projection.turns) {
      for (const n of pt.nodes) {
        if (n.kind === "user" && n.seq > 0) m.set(n.seq, pt);
      }
    }
    return m;
  }, [projection]);
  // 兜底索引：assistant-step 节点 seq → 轮。2026-11-06 问题1：压缩把执行中轮次的 user 消息
  // 折走后，useTurns 会产出 userMsg=null 的孤儿 ai 轮，只按 user 节点建索引会让
  // projectTurnOf 落空 → 执行块「共用时 0s、无 token 用量、无模型名」。
  const projByAiSeq = useMemo(() => {
    const m = new Map<number, TurnProjection>();
    for (const pt of projection.turns) {
      for (const n of pt.nodes) {
        if (n.kind === "assistant-step" && n.seq > 0) m.set(n.seq, pt);
      }
    }
    return m;
  }, [projection]);
  const projectTurnOf = (t: Turn): TurnProjection | undefined => {
    if (t.userMsg?.seq != null) return projByUserSeq.get(t.userMsg.seq);
    if (t.aiMsg?.seq != null) return projByAiSeq.get(t.aiMsg.seq);
    return undefined;
  };

  // ── 时间线里的压缩分隔线（2026-11-07 修订：只给手动 /compact）──
  // 每次成功压缩各留一条，但显示位置按来源严格分流：
  //  - 模型推理时自动压缩（`origin="auto"`）→ 投影层已投成该轮的 compaction 节点，
  //    只在模型执行块里显示成一步，这里**一律跳过**，与工作步骤展示模式无关；
  //    简洁模式不展开执行块时它随执行块一起隐藏，也绝不回落到对话时间线。
  //  - 轮外手动 /compact（`origin="manual"`）→ 按 checkpoint.seq 与可见轮交错，挂在
  //    「压缩之后的第一个可见轮」之前；若之后没有可见轮（压缩发生在会话末尾、后续轮
  //    被压缩折叠）→ 落到列表末尾，紧跟最后一条可见消息，即命令执行的位置。
  // ⚠️ 分流只认 `origin`，不认 `turn`：窗口截断时自动压缩的 turn 会是 null，
  //    用 turn 判定会把它误画成分隔线（真机截图里对话页多出来的那一条）。
  const compactionsByTurn = useMemo(() => {
    const map = new Map<string, CompactionSummary[]>();
    const trailing: CompactionSummary[] = [];
    // 轮内 AI 回复的 seq 也可能晚于压缩点；只取 userMsg.seq 会把分隔线挂到
    // 已经开始的那一轮之前（2026-11-07 修）。无 seq 的欢迎语轮沿用旧兜底。
    const turnMaxSeq = (t: Turn): number => {
      const u = t.userMsg?.seq;
      const a = t.aiMsg?.seq;
      if (u == null && a == null) return Number.MAX_SAFE_INTEGER;
      return Math.max(u ?? 0, a ?? 0);
    };
    for (const c of projection.compactions) {
      if (c.origin === "auto") continue;
      const anchor = viewTurns.find((t) => turnMaxSeq(t) > c.seq);
      const id = anchor ? turnIdOf(anchor) : "";
      if (id === "") trailing.push(c);
      else {
        const list = map.get(id);
        if (list) list.push(c);
        else map.set(id, [c]);
      }
    }
    return { map, trailing };
  }, [projection, viewTurns]);

  // 限流/失败自动重试提示（2026-11-05v2）：**优先用 useChatSession 实时拦截的 retrying 状态**，
  // 一收到 llm/retry 事件立即上屏；不再依赖历史 events 回溯（限流重试时 aiMsg 抖动会让回溯丢失，
  // 且 useMemo([events]) 重算时机不可控）。仅服务于「当前活跃轮」的占位显示——
  // ExecutionBlock 的 showPreparing 仅在 active 且无内容时为 true，历史轮 active=false 不会误显示。
  const preparingHint = useMemo<string | null>(() => {
    if (!retrying) return null;
    const progress = `（第 ${retrying.attempt}/${retrying.max} 次）`;
    return retrying.code === "RATE_LIMIT"
      ? `模型限流，自动重试中${progress}`
      : `模型请求失败（${retrying.code}），自动重试中${progress}`;
  }, [retrying]);

  // P1-3：不再做「整轮收起」——老轮的思考/工具链由 ExecutionBlock 按轮默认折叠（只留一行标题），
  // 超长**正文**改由 MessageRow 的「展开全文」按条截断渲染（答案始终可见，同时省 DOM）。

  // 渲染单个轮次（user + ai 消息）。虚拟列表模式与非虚拟模式共用。
  const renderTurn = (turn: Turn, _ti: number) => {
    const id = turnIdOf(turn);
    // 「客户端自动停止」原因：优先内存态（只给末轮），其次本地留痕（按该轮 endAt 就近匹配，
    // 刷新后仍能还原）。用户手动停止两条都没有 → 保持中性「回复中断」。
    const turnPt = projectTurnOf(turn);
    const turnAbortReason =
      (id === lastViewTurnId ? abortReason ?? null : null) ??
      // 2026-11-18 用户硬要求：**只在确实异常收尾、且原因真的存过**的轮上显示原因。
      // 判据一：轮状态 ∈ {error, interrupted, aborted}（正常 completed 不取留痕任何内容）；
      //   投影缺失（turnPt === undefined，早期消息 / 重连后投影未覆盖）同样视为"可能是异常轮"，
      //   但此时**只认按 userSeq 精确命中的留痕**——命中不了就是 null，不靠时间猜。
      // 判据二：按该轮 userSeq 精确命中留痕；旧留痕（无 turnSeq）才退回 60s 时间匹配。
      // 都没有 → null，界面保持中性「回复中断」，绝不用推测补位。
      (turnPt === undefined ||
      turnPt.status === "error" ||
      turnPt.status === "interrupted" ||
      turnPt.status === "aborted"
        ? findAbortReasonForTurn(
            abortReasonEntries,
            turn.userMsg?.seq ?? null,
            // 时间基准：投影轮结束时间 → AI 消息落库时间 → **提问气泡自身时间**。
            // 最后一个兜底是 2026-11-18 补的：本轮若连 assistant 条目都没产生（30s 首回复超时
            // 那种，aiMsg 为 undefined），前两项都取不到 → 时间匹配永远失败，原因丢失，
            // 只剩「回复中断」。提问气泡 at 就是本轮起点，异常收尾距它必然在此前的窗口内。
            turnPt?.endAt ?? turn.aiMsg?.at?.getTime() ?? turn.userMsg?.at?.getTime() ?? null,
          )
        : null);
    const turnCompactions = compactionsByTurn.map.get(id);
    return (
            <Boundary key={id} label={id}>
            <div className={chat.turn}>
              {/* 轮外压缩（手动 /compact）：分隔线挂在「压缩发生之后的第一个轮」之前。
                  2026-11-06 修正：原先挂在执行块之后、AI 回复之前 → 压缩点被推到整轮末尾，
                  看起来像「跑到最下面」。轮内自动压缩不在这里，见执行块里的 compaction 行。 */}
              {turnCompactions && turnCompactions.length > 0 && (
                <>
                  {turnCompactions.map((c) => (
                    <div key={`comp:${c.seq}`} className={chat.compactionDivider}>
                      <span className={chat.compactionLine} />
                      <span className={chat.compactionIcon}>✓</span>
                      <span className={chat.compactionText}>上下文已压缩</span>
                      <span className={chat.compactionLine} />
                    </div>
                  ))}
                </>
              )}
              {turn.userMsg && (
                <MessageRow
                  msg={turn.userMsg}
                  sessionId={sessionId}
                  metaEpoch={metaEpoch}
                  metaRow={metaRows?.get(turn.userMsg.messageId ?? "") ?? null}
                  onMetaRowUpdated={onMetaRowUpdated}
                  tagOptions={tagOptions}
                  onQuote={onQuote}
                  onJumpQuote={jumpToQuote}
                  onLocateReflect={onLocateReflect}
                  onNewSession={onNewSession}
                  forkFromSeq={turn.userMsg.seq}
                  // onDelete={onDelete} // 暂时禁用删除
                  onTagsChange={onMsgTags}
                  selectionActive={selection.active}
                  selectionMode={selection.mode}
                  selected={selection.isSelected(turn.userMsg.id)}
                  onToggleSelect={getToggleCb(turn.userMsg!.id)}
                  onRequestSelect={getRequestSelectCb(turn.userMsg!.id)}
                />
              )}
              {/* 无 AI 消息轮次的兜底执行块（2026-11-05）：「思考执行」块原本挂在 AI
                  MessageRow 里，本轮没有产生任何 assistant 条目（限流重试全失败后用户停止 /
                  提交即报错 / 首个尝试帧未到）时 aiMsg=null → 整块连同虚线凭空消失，
                  只剩提问气泡（用户实报「那一行就没了」）。这里补一个独立执行块 + 终态说明，
                  保证「思考执行」是每轮的固定信息位（与 ExecutionBlock alwaysShow 同语义）。
                  首个流式条目出现后 aiMsg 非空 → 本块让位给 MessageRow 内的常规执行块。 */}
              {turn.userMsg && !aiMsgVisible(turn.aiMsg) && (() => {
                const pt: TurnProjection | undefined = projectTurnOf(turn);
                const ended = typeof pt?.startAt === "number" && typeof pt?.endAt === "number";
                // 本轮是否因限流重试耗尽而最终失败（精确绑定到当前轮 userSeq，不污染历史轮）。
                const retryFailed =
                  !turn.active && retryFailure != null && turn.userMsg?.seq === retryFailure.seq;
                return (
                  <>
                    {/* 「提交即失败 / 回复中断」这类轮次没有 AI 正文，走的是本兜底块而不是
                        MessageRow —— 过去因此没有 checkbox，多选删除时完全选不中。
                        勾选它 = 勾选本轮的 user 消息（含前端乐观条目 rpc:*，未落盘），
                        由 Chat.tsx#bulkDelete 分流到本地剔除；只在 delete 模式显示，
                        收藏类动作需要 messageId 落库，这里不具备。 */}
                    {selection.active && selection.mode === "delete" && (
                      <div className={chat.heSelect} style={{ gap: 8, paddingBottom: 2 }}>
                        <MessageSelectCheckbox
                          checked={selection.isSelected(turn.userMsg!.id)}
                          onToggle={() => getToggleCb(turn.userMsg!.id)?.()}
                        />
                        <span style={{ fontSize: 12, color: "var(--text-3)" }}>
                          选中本轮（未生成回复）
                        </span>
                      </div>
                    )}
                    <ExecutionBlock
                      groups={pt && processMode !== "compact" ? groupTurn(pt) : EMPTY_GROUPS}
                      finalAnswer={false}
                      active={turn.active}
                      totalMs={ended ? (pt!.endAt as number) - (pt!.startAt as number) : undefined}
                      startTs={turn.userMsg!.at.getTime()}
                      alwaysShow
                      onExpand={onLoadChain}
                      mode={processMode}
                      usage={pt?.usage ?? null}
                      modelName={modelLabelOf(pt?.model)}
                      // 仅活跃轮（重试进行中）显示实时提示；ended 后由下方终态说明接管。
                      preparingHint={turn.active ? preparingHint : null}
                    />
                    {retryFailed && (
                      <div
                        className={chat.noReplyTip}
                        aria-label="回复失败"
                        title={retryFailure.message ?? ""}
                      >
                        {ICONS["stop"]}
                        回复失败：
                        {retryFailure.code === "RATE_LIMIT"
                          ? `模型限流（429），已自动重试 ${retryFailure.attempt}/${retryFailure.max} 次仍无回复`
                          : `已自动重试 ${retryFailure.attempt}/${retryFailure.max} 次仍失败${retryFailure.message ? `：${retryFailure.message}` : ""}。可稍后重试或更换模型`}
                        {retryableText && onRetryLastMessage && (
                          <button
                            type="button"
                            className={chat.noReplyRetry}
                            onClick={() => onRetryLastMessage()}
                          >
                            重试
                          </button>
                        )}
                      </div>
                    )}
                    {/* 2026-11-06 用户定版：
                        - aborted（用户手动停止）→ 灰色中性「（回复中断）」，不加原因
                        - interrupted（流被切断）→ 红色「回复中断：原因」，无原因给通用提示
                        - error（模型报错）→ 红色「回复失败：原因」，无原因给通用提示 */}
                    {!turn.active && !retryFailed && pt !== undefined && pt.status === "aborted" && (
                      turnAbortReason ? (
                        // 客户端自动停止（首帧超时 / 静默看门狗）或用户手动停止：DSH 只记
                        // aborted(user)，原因来自 turnAbortReason，必须写在气泡上而不是只闪
                        // 一下 toast。手动停止是**事实陈述**，用中性灰；只有系统侧的异常
                        // 原因才标红。
                        <div
                          className={
                            turnAbortReason === MANUAL_STOP_REASON
                              ? chat.noReplyTip
                              : `${chat.noReplyTip} ${chat.noReplyTipError}`
                          }
                          aria-label="回复中断"
                          title={turnAbortReason}
                        >
                          {ICONS["stop"]}回复中断：{turnAbortReason}
                        </div>
                      ) : (
                        <div
                          className={chat.noReplyTip}
                          aria-label="回复中断"
                          title="用户已停止本轮回复"
                        >
                          {ICONS["stop"]}回复中断
                        </div>
                      )
                    )}
                    {!turn.active && !retryFailed && pt !== undefined && pt.status === "interrupted" && (
                      <div
                        className={`${chat.noReplyTip} ${chat.noReplyTipError}`}
                        aria-label="回复中断"
                        title={pt.endMessage ?? "回复被中断，请稍后重试"}
                      >
                        {ICONS["stop"]}回复中断：{pt.endMessage ?? "回复被中断，请稍后重试"}
                      </div>
                    )}
                    {!turn.active && !retryFailed && pt?.status === "error" && (
                      <div
                        className={`${chat.noReplyTip} ${chat.noReplyTipError}`}
                        aria-label="回复失败"
                        title={pt.endMessage ?? "发生未知错误，请稍后重试"}
                      >
                        {ICONS["stop"]}回复失败：{pt.endMessage ?? "发生未知错误，请稍后重试"}
                      </div>
                    )}
                    {/* 无 AI 正文 + 非主动停止/错误/中断：归为中断，不留空白。
                        2026-11-15：这类轮常见于**乐观提问还没拿到 seq**（pt 匹配不到投影轮）时
                        本轮就已经报错（例：技能加载抛 `loaded skill name must be a string`，
                        turn/end reason=error，0 秒结束）——此时 turnError 是唯一的原因来源，
                        必须上屏，否则用户只看到「回复中断」完全不知道发生了什么。 */}
                    {!turn.active && !retryFailed && pt?.status !== "aborted" && pt?.status !== "interrupted" && pt?.status !== "error" && (() => {
                      // 原因优先级：客户端中断原因 → turn/end 报错文案 → **投影里的 endMessage**
                      // （2026-11-18 补：限流轮 turnError 常为 null，endMessage 才是唯一带原因的那份，
                      //  只认 turnError 会让「回复中断」四个字孤零零上屏，用户不知道发生了什么）
                      const reason = turnAbortReason ?? turnError ?? pt?.endMessage ?? null;
                      return (
                        <div
                          className={reason ? `${chat.noReplyTip} ${chat.noReplyTipError}` : chat.noReplyTip}
                          aria-label="回复中断"
                          title={reason ?? "模型未输出最终回复，请稍后重试"}
                        >
                          {ICONS["stop"]}回复中断：{reason ?? "回复被中断，请稍后重试"}
                        </div>
                      );
                    })()}
                    {/* 「中断 / 失败」轮的操作行（2026-11-15 用户要求「下面一排按钮也显示出来」）：
                        正常回复的操作行长在 MessageRow 里，这类轮没有 assistant 消息 ⇒ 走不到
                        MessageRow，整排按钮凭空消失。这里用 NoReplyActionRow 复刻同一排，
                        元数据挂在合成 key 上（详见组件注释）；只在轮次结束后出现，与 AI 行一致。 */}
                    {!turn.active && (() => {
                      const noReplyMetaId = `no-reply:${turn.userMsg!.messageId ?? turn.userMsg!.id}`;
                      // 「复制」= 复制本轮终态说明（与上方 tip 同文案；没有 AI 正文可复制）。
                      const noReplyCopyText = retryFailed
                        ? `回复失败：${retryFailure!.code === "RATE_LIMIT"
                            ? `模型限流（429），已自动重试 ${retryFailure!.attempt}/${retryFailure!.max} 次仍无回复，请稍后重试或更换模型`
                            : `已自动重试 ${retryFailure!.attempt}/${retryFailure!.max} 次仍失败${retryFailure!.message ? `：${retryFailure!.message}` : ""}`}`
                        : pt?.status === "aborted"
                          ? (turnAbortReason ? `回复中断：${turnAbortReason}` : "回复中断")
                          : pt?.status === "interrupted"
                            ? `回复中断：${pt.endMessage ?? "回复被中断，请稍后重试"}`
                            : pt?.status === "error"
                              ? `回复失败：${pt.endMessage ?? "发生未知错误，请稍后重试"}`
                              : `回复中断：${turnAbortReason ?? turnError ?? "回复被中断，请稍后重试"}`;
                      return (
                        <NoReplyActionRow
                          sessionId={sessionId}
                          metaId={noReplyMetaId}
                          metaRow={metaRows?.get(noReplyMetaId) ?? null}
                          metaEpoch={metaEpoch}
                          onMetaRowUpdated={onMetaRowUpdated}
                          tagOptions={tagOptions}
                          copyText={noReplyCopyText}
                          quoteRef={{
                            messageId: turn.userMsg!.messageId ?? null,
                            seq: turn.userMsg!.seq ?? null,
                            role: "user",
                            // 表单 / 提示词编码块不该进引用摘录（与 AI 行 stripFormRefs 同口径）。
                            text: stripFormRefs(turn.userMsg!.text ?? ""),
                          }}
                          time={pt?.endAt ? new Date(pt.endAt) : turn.userMsg!.at}
                          canRegenerate={turn === turns[turns.length - 1] && onRegenerate !== undefined}
                          onRegenerate={getRegenCb(turn)}
                          onQuote={onQuote}
                          selectionActive={selection.active}
                        />
                      );
                    })()}
                  </>
                );
              })()}
              {/* 压缩分隔线已移到本轮最前面（见上方 turnCompactions 渲染）。 */}
              {aiMsgVisible(turn.aiMsg) && (
                <MessageRow
                  msg={turn.aiMsg}
                  sessionId={sessionId}
                  metaEpoch={metaEpoch}
                  metaRow={metaRows?.get(turn.aiMsg.messageId ?? "") ?? null}
                  onMetaRowUpdated={onMetaRowUpdated}
                  tagOptions={tagOptions}
                  onQuote={onQuote}
                  onJumpQuote={jumpToQuote}
                  onLocateReflect={onLocateReflect}
                  onNewSession={onNewSession}
                  forkFromSeq={turn.userMsg?.seq ?? null}
                  // onDelete={onDelete} // 暂时禁用删除
                  onTagsChange={onMsgTags}
                  selectionActive={selection.active}
                  selectionMode={selection.mode}
                  selected={selection.isSelected(turn.aiMsg.id)}
                  onToggleSelect={getToggleCb(turn.aiMsg!.id)}
                  onRequestSelect={getRequestSelectCb(turn.aiMsg!.id)}
                  // P0-A/P0-B：过程展示由事件投影派生（工具卡片 / 分组摘要），取代 chain 的 TurnStep。
                  // 传投影轮引用（稳定）→ MessageRow 内部惰性计算 groups/usage/interrupted，memo 有效。
                  projectTurn={projectTurnOf(turn)}
                  processMode={processMode}
                  finalAnswer={turn.finalAnswer}
                  active={turn.active}
                  preparingHint={preparingHint}
                  stopped={stopped === true && turn === turns[turns.length - 1]}
                  hardStopped={hardStopped === true && turn === turns[turns.length - 1]}
                  turnError={turnError && turn === turns[turns.length - 1] ? turnError : undefined}
                  abortReason={turnAbortReason}
                  totalMs={
                    turn.userMsg && turn.aiMsg
                      ? turn.aiMsg.at.getTime() - turn.userMsg.at.getTime()
                      : (() => {
                          const p = projectTurnOf(turn);
                          return p?.startAt && p?.endAt ? p.endAt - p.startAt : undefined;
                        })()
                  }
                  startTs={turn.userMsg?.at.getTime() ?? projectTurnOf(turn)?.startAt ?? undefined}
                  // 纯文本轮（无工具/无中间输出）也强制显示「思考执行」头行；欢迎语轮（无用户提问）不显示。
                  alwaysShow={turn.userMsg != null}
                  onLoadChain={onLoadChain}
                  // 只允许最后一轮重新生成：软替换靠「隐藏旧轮 + 新轮落在末尾」成立，
                  // 中间轮被替换时新轮位置对不上（会跑到列表底部）。
                  canRegenerate={turn === turns[turns.length - 1]}
                  onRegenerate={getRegenCb(turn)}
                  // 打断模式补充回复（2026-11-04）：交给 MessageRow 在操作行**之前**渲染 ——
                  // 操作行（复制/点赞/时间）因此落在整块回复的最底部，不再卡在两段输出中间。
                  extraMsgs={turn.extraAiMsgs.length > 0 ? turn.extraAiMsgs : undefined}
                  extrasLive={streaming}
                />
              )}
            </div>
            </Boundary>
    );
  };

  /** 本地乐观隐藏集合的增删（不落库）。 */
  const markHidden = useCallback((ids: string[], on: boolean) => {
    if (ids.length === 0) return;
    setOptimisticHidden((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);

  /** 落库：hidden=1 + 移出模型上下文。 */
  const persistHidden = useCallback(
    (ids: string[]) => {
      if (!sessionId || ids.length === 0) return;
      for (const id of ids) {
        metaRpc.setMessageHidden(sessionId, id, true).catch((err: unknown) => {
          log.warn("隐藏旧轮落库失败", {
            op: "regenerate",
            where: "components/chat/ChatHistory.tsx#persistHidden",
            fields: errorFields(err, { sessionId, messageId: id }),
          });
        });
        // 移出模型上下文：否则重发同一提问后，模型会同时看到「被废弃的回答」和「新回答」。
        metaRpc.setMessageInContext(sessionId, id, false).catch((err: unknown) => {
          log.warn("旧轮移出模型上下文失败", {
            op: "regenerate",
            where: "components/chat/ChatHistory.tsx#persistHidden",
            fields: errorFields(err, { sessionId, messageId: id }),
          });
        });
      }
    },
    [sessionId],
  );

  // ── 「重新生成」确认窗 ───────────────────────────────────────────────
  // 提交成功 ≠ 新轮存在（见 REGEN_CONFIRM_TIMEOUT_MS 注释）。所以这里不再「提交成功就落库」，
  // 而是：本地先隐藏（视觉立即让位）→ 等新轮真的落盘 → 才落库确认；超时未落盘 → 撤销本地隐藏。
  // 判定基线是「已定稿（有 messageId）的消息数」——乐观气泡 / 流式条目不计。
  const persistedCount = useMemo(
    () => messages.reduce((n, m) => n + (m.messageId ? 1 : 0), 0),
    [messages],
  );
  // 回调（定时器 / await 之后）要读**最新**值 → 一律走 ref，不吃闭包里的旧快照。
  const persistedCountRef = useRef(0);
  persistedCountRef.current = persistedCount;
  const liveRef = useRef({ working, status });
  liveRef.current = { working, status };
  const regenPendingRef = useRef<{ ids: string[]; baseline: number; timer: number } | null>(null);
  const abandonRegenRef = useRef<() => void>(() => {});

  /** 确认窗到期仍未落盘 → 撤销本地隐藏，旧轮原样回来。 */
  const abandonRegen = useCallback(() => {
    const p = regenPendingRef.current;
    if (!p) return;
    // 仍在执行：prompt 是 queue 模式，可能只是排在前一轮后面 → 再给一个窗口，别误判。
    if (liveRef.current.working) {
      p.timer = window.setTimeout(() => abandonRegenRef.current(), REGEN_CONFIRM_TIMEOUT_MS);
      return;
    }
    regenPendingRef.current = null;
    markHidden(p.ids, false);
  }, [markHidden, sessionId]);
  abandonRegenRef.current = abandonRegen;

  // 新轮真的落盘（出现新的、已定稿的消息）→ 确认隐藏旧轮并落库。
  useEffect(() => {
    const p = regenPendingRef.current;
    if (!p || persistedCount <= p.baseline) return;
    window.clearTimeout(p.timer);
    regenPendingRef.current = null;
    persistHidden(p.ids);
  }, [persistedCount, persistHidden]);

  // 切会话 / 卸载：停表并丢弃在途确认（此时旧轮仍可见 —— 宁可见不可丢）。
  useEffect(
    () => () => {
      const p = regenPendingRef.current;
      if (p) window.clearTimeout(p.timer);
      regenPendingRef.current = null;
    },
    [sessionId],
  );

  /**
   * 重新生成一轮 = 软替换：
   *  1) **先本地隐藏**旧轮（立即让位，不必等 RPC，避免旧回复和新气泡同屏一闪）；
   *  2) 再提交同一提问；
   *  3) 提交失败（返回 false）→ 撤销本地隐藏，旧回复原样回来；
   *  4) 提交成功 ≠ 新轮存在 —— **不立刻落库**，交给确认窗：新轮落盘才确认隐藏，
   *     确认窗内没等到 → 视为失败，撤销隐藏（否则旧轮永久隐藏、新轮不存在 = 历史空白）。
   */
  const regenTurn = useCallback(
    async (t: Turn) => {
      if (!onRegenerate || !t.userMsg) return;
      // 本轮已定稿的消息 id（user + ai）；乐观 / 流式条目（messageId=null）不计。
      const ids = [t.userMsg.messageId, t.aiMsg?.messageId].filter(
        (x): x is string => typeof x === "string" && x !== "",
      );
      // 没有可隐藏的定稿消息（整轮都是流式条目）→ 没什么可替换的，直接重发。
      if (ids.length === 0) {
        await onRegenerate(t.userMsg.text);
        return;
      }
      // 基线取**提交前**的落盘条数：提交期间 follow 帧可能先到，不能等 await 之后再取。
      const baseline = persistedCountRef.current;
      markHidden(ids, true);
      const ok = await onRegenerate(t.userMsg.text);
      if (ok === false) {
        markHidden(ids, false);
        return;
      }
      // 提交期间新轮已落盘 → 直接确认，不必等窗口。
      if (persistedCountRef.current > baseline) {
        persistHidden(ids);
        return;
      }
      // 否则挂确认窗：窗口内出现新消息 → 上方的 effect 落库确认；超时 → abandonRegen 撤销。
      const prev = regenPendingRef.current;
      if (prev) window.clearTimeout(prev.timer);
      regenPendingRef.current = {
        ids,
        baseline,
        timer: window.setTimeout(() => abandonRegenRef.current(), REGEN_CONFIRM_TIMEOUT_MS),
      };
    },
    [onRegenerate, markHidden, persistHidden],
  );

  // ── 消息级交互回调稳定化（配合 MessageRow React.memo 局部渲染）──────────────
  // 每个 turn 的 onRegenerate / onToggleSelect / onRequestSelect 若写成内联箭头，
  // 每次渲染都会是新引用 → memo 失效、流式时全量重渲染。这里按消息 id 缓存稳定
  // 回调；selection 的 toggle/enterWith 随选中态变化（依赖 selected），用 ref 取最新。
  const regenCbRef = useRef(new Map<string, () => void>());
  const getRegenCb = useCallback(
    (t: Turn): (() => void) | undefined => {
      const key = t.userMsg?.id ?? t.aiMsg?.id ?? "";
      if (!key) return undefined;
      let cb = regenCbRef.current.get(key);
      if (!cb) {
        cb = () => {
          void regenTurn(t);
        };
        regenCbRef.current.set(key, cb);
      }
      return cb;
    },
    [regenTurn],
  );
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const toggleCbRef = useRef(new Map<string, () => void>());
  const getToggleCb = useCallback((id: string): (() => void) | undefined => {
    if (!id) return undefined;
    let cb = toggleCbRef.current.get(id);
    if (!cb) {
      cb = () => {
        selectionRef.current.toggle(id);
      };
      toggleCbRef.current.set(id, cb);
    }
    return cb;
  }, []);
  const requestSelectCbRef = useRef(new Map<string, (mode: "favorite" | "unfavorite" | "delete") => void>());
  const getRequestSelectCb = useCallback(
    (id: string): ((mode: "favorite" | "unfavorite" | "delete") => void) | undefined => {
      if (!id) return undefined;
      let cb = requestSelectCbRef.current.get(id);
      if (!cb) {
        cb = (mode) => {
          selectionRef.current.enterWith(id, mode);
        };
        requestSelectCbRef.current.set(id, cb);
      }
      return cb;
    },
    [],
  );

  // 消息变化（新消息 / 流式输出）且用户在近底部 → 滚到底；加载更早则保持当前位置。
  useEffect(() => {
    const el = boxRef.current;
    if (!el || !nearBottomRef.current) return;
    el.scrollTo({ top: el.scrollHeight });
  }, [messages]);

  // 打开会话：强制定位到最底部（不受 nearBottom 限制）。
  // useLayoutEffect：在浏览器**绘制前**同步滚到底 → 用户看到的第一帧就是底部，
  // 不会出现「先看到顶部旧消息、再跳到底」的闪烁；配合 loading 期骨架屏闸门（下方 JSX）。
  // ⚠️ 虚拟列表下 frame 0 只能到「估算底部」（见 VirtualTurnList 的 stickToBottomRef 说明）：
  //   `scrollTop = scrollHeight` 用的是 estimateSize × count 的估算总高，真实高度更高的内容
  //   测量完成后实际底部更靠下 —— 故这里保持 nearBottomRef = true，由虚拟列表的 RO 持续补底。
  useLayoutEffect(() => {
    if (status !== "ready" || messages.length === 0) return;
    if (!didInitRef.current) {
      const el0 = boxRef.current;
      if (!el0) return; // 容器未挂上：不消费初始化标记，等下一轮 deps 变化重试
      didInitRef.current = true;
      nearBottomRef.current = true; // 贴底：后续流式消息 / 内容撑高继续自动跟随（setBox 首帧可能误判为不贴底）
      el0.scrollTop = el0.scrollHeight; // 同步定位：首帧即底部
    } else if (initScrolled) {
      return; // 已放行，不必再排定时器
    }
    // 骨架屏快速放行：首帧位置已正确（绘制前同步定位），160ms 后即允许遮罩消失；
    // 后续异步内容（图片等）撑高高度时由 messages 跟随 effect / 虚拟列表 RO 补底，遮罩不必继续挡。
    // ⚠️ 必须**每轮重排**：历史消息是分批 commit 的，160ms 窗口内本 effect 常会重跑，
    //    cleanup 会清掉上一轮定时器 —— 若不重排，didInitRef 短路后定时器永久丢失 →
    //    initScrolled 永远 false → 骨架屏卡死（表现：打开历史会话一直「加载中」，
    //    切去别的 tab 再切回来（重挂）才恢复）。
    const done = window.setTimeout(() => setInitScrolled(true), 160);
    // 少量兜底滚动（不阻塞遮罩消失）。
    const tail = window.setTimeout(() => {
      const el = boxRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }, 180);
    return () => {
      clearTimeout(done);
      clearTimeout(tail);
    };
  }, [status, messages.length, initScrolled]);

  const toBottom = () => {
    const el = boxRef.current;
    // 同步到底，不用 smooth：虚拟列表的 scrollHeight 是估算值，平滑滚动途中测量更新会把
    // 目标位置继续往下推，容易出现「点了还是没到最下面」。落定后由容器 RO 持续补底。
    if (el) el.scrollTop = el.scrollHeight;
    // 点「回到底部」= 重新回到贴底态：此后内容撑高继续自动补底。
    nearBottomRef.current = true;
    setShowDown(false);
  };

  return (
    <div className={chat.zone}>
      {/* 「加载更早消息」按钮已移除（2026-11-06 用户定版）：历史由 useChatSession 自动连续翻页取全，
          不再需要手动入口；onLoadMore 仅保留给跳转队列（目标在窗口外时自动翻页找）兜底。 */}
      {renderHistory ? (
        <>
        <VirtualTurnList
          items={viewTurns}
          renderItem={renderTurn}
          getItemKey={(t) => turnIdOf(t)}
          className={chat.history}
          dataSelectable
          onScrollElementReady={setBox}
          stickToBottomRef={nearBottomRef}
          exposeHandle={(h) => {
            virtualHandleRef.current = h;
          }}
          footer={
            <>
              {/* /compact 即时状态（2026-11-19 恢复）：发出命令后立刻居中显示
                  「正在压缩上下文…」，失败切「✕ 压缩失败」。成功（done）不在这里显示 ——
                  成功压缩必产 checkpoint，由下方投影层的永久分隔线负责，避免同处两行重复。 */}
              {(compactionStatus === "compacting" || compactionStatus === "failed") && (
                <CompactionDivider status={compactionStatus} />
              )}
              {/* 手动 /compact 发生在最后一个可见轮之后（会话末尾压缩、后续轮已被折叠）：
                  追加到列表底部，紧跟最后一条可见消息 = 命令执行的位置；自动压缩不在这里。 */}
              {compactionsByTurn.trailing.map((c) => (
                <div key={`comp:${c.seq}`} className={chat.compactionDivider}>
                  <span className={chat.compactionLine} />
                  <span className={chat.compactionIcon}>✓</span>
                  <span className={chat.compactionText}>上下文已压缩</span>
                  <span className={chat.compactionLine} />
                </div>
              ))}
              {status === "error" && (
                <div className={chat.histState}>
                  <span>{error ?? "加载失败"}</span>
                  {onRetryOpen && (
                    <button onClick={onRetryOpen}>重试</button>
                  )}
                </div>
              )}
              {/* {status === "ready" && messages.length === 0 && !mayHaveHistory && (
                <div className={chat.histState}>暂无消息，开始你的第一句对话吧</div>
              )} */}
            </>
          }
        />
        </>
      ) : null}
      {skelMounted && status !== "error" && mayHaveHistory && (
        <div className={`${chat.skelOverlay} ${skelFading ? chat.skelOverlayOut : ""}`} aria-hidden="true">
          <HistorySkeleton rows={2} />
        </div>
      )}
      <Suspense fallback={null}>
        <MessageScrubber
          messages={messages}
          tagsById={tagsById}
          tagOptions={tagOptions}
          containerRef={boxRef}
        />
      </Suspense>
      {showDown && messages.length > 0 && (
        <button className={chat.downBtn} title="回到底部" onClick={toBottom}>
          <IconCaret />
        </button>
      )}
    </div>
  );
}

const MessageRow = memo(function MessageRow({
  msg,
  sessionId,
  tagOptions,
  onQuote,
  onJumpQuote,
  onLocateReflect,
  onNewSession,
  forkFromSeq,
  onTagsChange,
  metaRow,
  onMetaRowUpdated,
  selectionActive,
  selectionMode,
  selected,
  onToggleSelect,
  onRequestSelect,
  projectTurn,
  processMode,
  finalAnswer,
  active,
  preparingHint,
  stopped,
  hardStopped,
  turnError,
  abortReason,
  totalMs,
  startTs,
  alwaysShow,
  onLoadChain,
  metaEpoch,
  canRegenerate,
  onRegenerate,
  extraMsgs,
  extrasLive,
}: {
  msg: ChatMessage;
  sessionId: string | null;
  tagOptions: readonly ChatTag[];
  /** 引用回复：把本条作为引用上下文交给页面（含 messageId/seq/role）。 */
  onQuote?: (q: QuoteRef) => void;
  /** 点引用卡：跳转并高亮被引用的原消息（滚动容器在父级）。 */
  onJumpQuote?: (q: QuoteInfo) => void;
  /** 外部引用卡（没有原消息可跳）：带着 `<quote data>` 回数据源头定位（详情页在聊天页之外）。 */
  onLocateReflect?: (data: Readonly<Record<string, unknown>>) => void;
  /** 新会话中继续：传区间 `{ fromSeq, atSeq }` = 从当前会话 fork 继承该区间（该轮提问+回复）；省略 = 空白新会话。 */
  onNewSession?: (opts?: { fromSeq?: number; atSeq?: number }) => void;
  /** 消息级 fork 的继承区间起点（事件 seq）：user 消息 = 自身；ai 消息 = 该轮提问的 seq。 */
  forkFromSeq?: number | null;
  // onDelete: (id: string) => void; // 暂时禁用删除
  /** 标签变更上报（键=DSH MessageId）：ChatHistory 汇总后供左侧滚动指示条着色。 */
  onTagsChange?: (messageId: string, tags: string[]) => void;
  /** 是否处于多选模式（显示 checkbox）。 */
  selectionActive?: boolean;
  /** 多选动作模式：checkbox 按模式过滤（favorite 只勾未收藏；unfavorite 只勾已收藏）。 */
  selectionMode?: SelectionMode;
  /** 本条是否选中。 */
  selected?: boolean;
  /** 切换本条选中。 */
  onToggleSelect?: () => void;
  /** 点单条动作入口：进入多选并选中本条（收藏/取消收藏/删除）。 */
  onRequestSelect?: (mode: "favorite" | "unfavorite" | "delete") => void;
  /** 本轮的投影轮（P0-A：事件投影的结果；引用稳定 → 内部惰性计算，memo 有效）。
   *  undefined = 消息轮没有对应投影轮（欢迎语 / 配对失败）→ 过程区不渲染。 */
  projectTurn?: TurnProjection | null;
  /** 展示模式（P1-B）。 */
  processMode?: ProcessDisplayMode;
  /** 模型是否正在输出最终答案（非思考/工具阶段；仅 AI 消息传入）。 */
  finalAnswer?: boolean;
  /** 该轮是否正在执行（当前活跃轮次；仅 AI 消息传入）。 */
  active?: boolean;
  /** 「准备上下文」占位附注（限流/失败自动重试进度，2026-11-05）：仅过渡占位阶段显示。 */
  preparingHint?: string | null;
  /** 该轮是否以「用户停止」结束（仅 AI 消息传入）——操作行显示「已停止」标记。 */
  stopped?: boolean;
  /** 该轮是否被 host 硬停（连续调用未启用工具达上限，仅 AI 消息传入）——操作行显示「已停止 · 能力受限」标记。 */
  hardStopped?: boolean;
  /** 最近一轮模型调用报错的中文文案（仅最后一条 AI 消息传入）——渲染在「（已中断）」后面，
   *  让错误原因留在消息原地，而不是只在 5 秒 toast 里闪过（2026-11-06）。 */
  turnError?: string;
  /** 客户端自动停止本轮的原因（首帧超时 / 静默看门狗，仅最后一轮传入）。
   *  DSH 侧 `aborted` 不区分「用户点停止」和「客户端超时取消」，投影 endMessage 为 null，
   *  这里把真实原因补进「回复中断」标记（2026-11-15）。 */
  abortReason?: string | null;
  /** 本轮思考+执行共用时（ms）：由外层按「AI 回复时间 - 用户提问时间」传入。 */
  totalMs?: number;
  /** 本轮开始时间（ms 时间戳，= 该轮用户消息 at）：视图切换重挂载时计时不归零。 */
  startTs?: number;
  /** 无过程内容也强制显示「思考执行」头行（纯文本轮只渲染标题+虚线）：该轮有真实用户提问时为 true。 */
  alwaysShow?: boolean;
  /** 展开执行过程块时触发：按需加载历史 chain。 */
  onLoadChain?: () => void;
  /** 元数据刷新计数：父级批量收藏落库后自增，触发本条目重读元数据回显收藏态。 */
  metaEpoch?: number;
  /** 本条消息的元数据（会话级整批拉取后按 messageId 查出下发；null = 尚未拉取/无记录）。 */
  metaRow?: MessageMetaRow | null;
  /** 本条写操作（收藏/标签/点赞/上下文/摘要）落库成功回调：父级合并进会话整批元数据。 */
  onMetaRowUpdated?: (row: MessageMetaRow) => void;
  /** 重新生成（undefined = 本轮取不到提问文本 / 页面未接）。 */
  onRegenerate?: () => void;
  /** 是否允许重新生成：仅**最后一轮**为 true（软替换要求新轮落在列表末尾）。
   *  为 false 时「…」菜单里**不显示**「重新生成」这一项（不置灰）。 */
  canRegenerate?: boolean;
  /** 打断（steer）模式追加消息的补充回复（2026-11-04）：在同一轮块内、操作行**之前**
   *  连续渲染为纯正文气泡（不带「思考执行」头行/操作行/附件卡）——这样操作行落在
   *  整块回复最底部，而追加的问题气泡本身不显示（见 useTurns 的 suppressed 合并）。 */
  extraMsgs?: readonly ChatMessage[];
  /** 补充回复是否处于流式输出中（输出中不截断，与主回复口径一致）。 */
  extrasLive?: boolean;
}) {
  // 流式条目（未定稿）id 为 stream:*：回复未完成时不显示操作按钮。
  const isStreaming = msg.id.startsWith("stream:");
  // ── P0-A/P1-A/P1-D/P2-C：按投影轮引用惰性派生过程展示数据（引用稳定 → memo 有效）。
  const pt = projectTurn ?? null;
  // 执行块模型徽标：裸 id → 目录显示名（与 ChatHistory 同源钩子，目录模块级缓存共享）。
  const modelLabelOf = useModelDisplayName();
  // 最终答复节点 seq（2026-11-07）：轮内最后一条带正文、且未派发工具调用的
  // assistant-step。定稿后即使轮还没关（active=true，assistant/message → turn/end
  // 的空窗）也立刻显示气泡，正文不会「打完就消失」；中间输出（hasToolCalls=true）
  // 定稿时该值为 null → 气泡保持隐藏，由过程区那行 reply 接管，不冒到气泡又撤回。
  // 与 groupTurn 的 finalReplySeq 判据严格同源（同一份 pt.nodes）。
  const finalReplySeq = useMemo<number | null>(() => {
    if (!pt) return null;
    for (let i = pt.nodes.length - 1; i >= 0; i--) {
      const n = pt.nodes[i];
      if (n.kind === "assistant-step" && n.text.trim().length > 0) {
        return n.hasToolCalls ? null : n.seq;
      }
    }
    return null;
  }, [pt]);
  const isFinalReply = msg.seq !== null && finalReplySeq !== null && msg.seq === finalReplySeq;
  // ── 流式阶段「中间输出 / 最终答复」分流（2026-11-07 四次定版）──
  // 真源 c266dddd：中间输出在 text 块开写约 0.5s 后会紧跟着声明 tool-call 块
  // （finish.reason.kind='tool-calls'），最终答复全程没有。StreamAggregator 把该信号
  // 逐帧透传到 stream:* 条目的 streamHasToolCall 上，这是流式期唯一可靠的区分依据
  // （不靠猜正文长度 / 输出时长 / 是不是最后一步）。
  // 用户实报「模型中间输出的时候全部块都折叠了，与最终输出的效果一样」：旧口径把
  // 「正文一开写」无条件当最终答复 → 中间输出也被折叠 + 冒外部气泡，定稿后又跳回执行块。
  // 现在：
  //  - streamingIntermediate（已见 tool-call）= 中间输出 → 执行块保持展开，正文作为
  //    执行块内实时的「模型回复」行逐字显示（与思考行并列），气泡隐藏；定稿后由
  //    groupTurn 的持久 reply 行原地接管，全程不换容器。
  //  - 其余流式正文（尚未见 tool-call）= 最终答复 → 执行块折成头行、正文在气泡逐字输出，
  //    定稿后 isFinalReply 接棒，气泡原地不动（零挪动）。
  // ⚠️ 协议固有限制：中间输出 text 块开写 → tool-call 块声明之间（真源实测 306~3685ms）
  //    信号还没到，这段仍按最终答复呈现；tool-call 一到立即切回执行块内。相较旧版
  //    「整段中间输出全程被当最终答复、定稿后才跳回」，已收敛到开头一段且执行块不再塌掉。
  const streamingIntermediate = isStreaming && msg.streamHasToolCall === true;
  const streamingFinal = isStreaming && msg.text.trim().length > 0 && !streamingIntermediate;
  // 折叠观察窗（2026-11-07）：真源 session-c266dddd 全量回放 26 个 assistant 步骤，
  // 中间输出的 tool-call 块相对 text 块开写延迟 306~3685ms（11 个带正文的步骤，
  // 9 个 ≤1092ms，2 个 1807/3685ms）——正文第一帧根本拿不到这个信号。
  // 空窗里 streamingFinal 暂为 true，若立刻折叠，中间输出开头仍会呈现
  // 「全部块折叠 + 外部气泡」的最终答复皮肤（用户实报）。因此把折叠延后 1200ms：
  // 期间 tool-call 一声明 → streamingFinal 转 false、定时器清掉、foldReady 复位 →
  // 执行块展开；最终答复 1.2s 后照常折成头行（用户要求的「开始输出正文就折叠」）。
  // 只延迟**折叠**，不延迟正文：气泡从第一帧逐字显示，最终答复零挪动。
  // ⚠️ 慢模型（信号 >1.2s）仍会短暂折叠后展开；这是流式协议固有限制，
  //    要彻底消除只能改成「所有正文先在执行块内、确认最终答复后再升气泡」，
  //    代价是最终答复开头几秒留在执行块里（与「执行中不进执行块」冲突）。
  const [foldReady, setFoldReady] = useState(false);
  useEffect(() => {
    if (!streamingFinal) {
      setFoldReady(false);
      return;
    }
    const timer = window.setTimeout(() => setFoldReady(true), 1200);
    return () => window.clearTimeout(timer);
  }, [streamingFinal, msg.id]);
  const answerActive = isFinalReply || (streamingFinal && foldReady);
  // ── 中间输出不得冒成「最终答复」气泡（2026-11-17 用户实报）──
  // 实况：模型先说一段「录制已启动，浏览器已打开 …」，紧接着调 `ask_user_question`
  // （期间轮次看起来没在跑），轮结束后这段中间输出被 `!active` 强行推进气泡、加粗显示成
  // 答复，而真正的呈现位置应是执行块里的「模型回复」行（用户给的对照截图 2）。
  // 判据：该条消息的 seq 在投影里对应的 assistant-step 明确带工具调用 = 中间输出。
  const isIntermediateReply = useMemo<boolean>(() => isIntermediateReplySeq(pt, msg.seq), [pt, msg.seq]);
  // 本轮**没有**最终答复（最后一条带正文的步骤带工具调用 / 只在等用户操作）→ 执行块
  // 轮结束后也必须保持展开，否则中间输出被折叠吞掉、又不许进气泡 = 正文凭空消失。
  const noFinalReply = useMemo<boolean>(() => {
    if (!pt) return false;
    const hasText = pt.nodes.some(
      (n) => n.kind === "assistant-step" && n.text.trim().length > 0,
    );
    return hasText && finalReplySeq === null;
  }, [pt, finalReplySeq]);
  const showBubble = isFinalReply || streamingFinal || (!active && !isIntermediateReply);
  // 过程分组：基于投影轮（持久事件）。流式推理实时叠加：
  // 推理模型的「思考过程」在 assistant/message 持久事件（通常工具调用完成时）到达前不进投影，
  // 若不做叠加，提问后模型一开始思考时「思考执行」块里看不到思考内容，要等工具调用完才一起出现。
  // 因此把 stream 条目持有的实时 reasoning 手动注入。
  // 2026-11-06 真机反馈「表头上的正在执行总是上一次的，不是当前次的」：旧判据是
  // 「base 里存在任意 reasoning 成员就不叠加」——第一轮思考落库后，之后每一步的流式思考
  // 全被丢弃，头行 liveReasoningDetail 只能取到上一段。改成只与**最后一段已落库思考**
  // 比对：内容相同（落库后流式帧还没清）才跳过以免双份，不同就叠加当前实时段落。
  // 2026-11-07 四次定版：**只有流式中间输出才叠加进过程区**（作为实时的「模型回复」行，
  // 与思考行并列、最后一行展开逐字显示）；最终答复的流式正文仍由气泡承载、过程区不留副本
  // （避免同文双份，也避免「先在执行块里、定稿后再挪到气泡」的换容器观感）。
  // 流式中间输出正文；最终答复恒为空串（作为 useMemo 依赖，最终答复逐字增长时过程组
  // 不重算、执行块引用稳定 —— 延续 2026-11-07 二次定版的性能口径）。
  // 必须在 useMemo 外定义：依赖数组位于 render 作用域，取不到回调内的局部变量。
  const liveReplyText = streamingIntermediate ? msg.text : "";
  const processGroups = useMemo<ProcessGroup[]>(() => {
    const base = pt && processMode !== "compact" ? groupTurn(pt) : EMPTY_GROUPS;
    let lastReasoning = "";
    let lastReply = "";
    for (let gi = base.length - 1; gi >= 0; gi--) {
      const members = base[gi]?.members ?? [];
      for (let mi = members.length - 1; mi >= 0; mi--) {
        const m = members[mi];
        if (lastReasoning === "" && m?.kind === "reasoning") lastReasoning = m.node.reasoning;
        if (lastReply === "" && m?.kind === "reply") lastReply = m.node.text;
      }
      if (lastReasoning !== "" && lastReply !== "") break;
    }
    const live = msg.reasoning ?? "";
    // 检查当前是否有正在运行的工具：有则不注入实时 reasoning（工具才是 active 行）。
    let hasRunningTool = false;
    for (const g of base) {
      for (const m of g.members) {
        if (m.kind === "tool" && m.tool.phase === "running") { hasRunningTool = true; break; }
      }
      if (hasRunningTool) break;
    }
    // 2026-11-06：去掉 isStreaming 前置条件——思考结束到 tool/call 事件到达之间，
    // isStreaming 已变 false，但 reasoning 还没被投影落库，此时若不注入会导致
    // reasoning 持久节点和 tool/call 在同一帧同时出现（用户反馈「一下子两个一起显示」）。
    // 只要 live 内容非空、没有 running 工具、且与最后一段已落库思考不同就叠加。
    const extraMembers: ProcessMember[] = [];
    if (live !== "" && !hasRunningTool && live !== lastReasoning) {
      extraMembers.push({
        kind: "reasoning",
        node: {
          kind: "assistant-step",
          key: "stream-reasoning",
          seq: -1,
          at: msg.at.getTime(),
          turn: pt?.turn ?? 0,
          step: 0,
          text: "",
          reasoning: live,
          hasToolCalls: false,
          interrupted: false,
          usage: null,
        },
      });
    }
    // 流式中间输出：作为「模型回复」行插在思考行之后，由 ExecutionBody 的 live 逐字展开。
    // 定稿瞬间持久 assistant-step 可能已进 pt、而 stream:* 条目还没删 —— 与最后一条
    // 已落库 reply 行同文则不叠加，避免那一帧出现双份。
    // ⚠️ 必须用 trim() 判空：intern-s2 等 reasoning 模型在正文真正吐出前，会先吐一个
    // 只含空白的 text 块（`\n\n`）占位（真源 session-a40e89db seq92/105，text 块仅 `\n\n`，
    // 正文在 reasoning 里）。`liveReplyText !== ""` 会把这个空白块当有效正文注入，过程区
    // 于是渲染出一条空的「模型回复」行（用户 2026-11-19 实报「回复的时候什么都不显示」）。
    // trim 后为空 → 不注入，等真正正文帧到达再出行，与思考块的展开样式一致。
    if (liveReplyText.trim() !== "" && !hasRunningTool && liveReplyText !== lastReply) {
      extraMembers.push({
        kind: "reply",
        node: {
          kind: "assistant-step",
          key: "stream-reply",
          seq: -1,
          at: msg.at.getTime(),
          turn: pt?.turn ?? 0,
          step: 0,
          text: liveReplyText,
          reasoning: "",
          hasToolCalls: true,
          interrupted: false,
          usage: null,
        },
      });
    }
    if (extraMembers.length === 0) return base;
    const groups = base.slice();
    if (groups.length > 0) {
      const last = groups.length - 1;
      groups[last] = { ...groups[last], members: [...groups[last].members, ...extraMembers] };
    } else {
      groups.push({
        key: "stream-live",
        members: extraMembers,
        stepNo: null,
        summary: "",
        counts: [],
        toolCount: 0,
        active: true,
        liveTitle: extraMembers.some((m) => m.kind === "reply") ? "正在输出…" : "正在思考…",
      });
    }
    return groups;
    // 依赖含 liveReplyText（仅中间输出非空）：中间输出逐字增长才重算过程组；
    // 最终答复走气泡时该值恒空 → 执行块引用稳定，流式帧只重渲染气泡。
  }, [pt, processMode, msg.reasoning, msg.at, liveReplyText]);
  // 轮次 token 用量：直接取投影层轮次对象上的**累计** usage（口径与单测见 chatProjection
  // `TurnProjection.usage`：本轮每次模型调用各计一份，不取末步）。早期实现取「最后一步的
  // usage」= 末次调用用量，一轮内每次工具调用都会带全量上下文再请求一次 ⇒ 大幅低报
  // （实测同一轮 3 次调用 9.8k/10.2k/10.7k：末步 10.7k vs 累计 30.7k）。
  const usage = pt ? pt.usage : null;
  // MCP UI（mock 阶段）：本轮执行过命中 mock 注册表的工具时，在模型输出正文后附加交互面板。
  // 依赖 processGroups（已惰性派生，含工具调用），工具名命中即渲染。user 消息的 processGroups 恒空。
  const mockUiDef = useMemo<MockUiDefinition | null>(() => {
    for (const g of processGroups ?? EMPTY_GROUPS) {
      for (const m of g.members) {
        if (m.kind === "tool") {
          const hit = getMockUiForTool(m.tool.name);
          if (hit) return hit;
        }
      }
    }
    return null;
  }, [processGroups]);
  const interruptedBody = useMemo<boolean>(() => {
    if (!pt) return false;
    if (pt.status === "aborted" || pt.status === "interrupted") return true;
    return pt.nodes.some((n) => n.kind === "assistant-step" && n.interrupted);
  }, [pt]);
  const [copied, setCopied] = useState(false);
  const [vote, setVote] = useState<"up" | "down" | null>(null);
  const [faved, setFaved] = useState(false);
  // 多选 checkbox 是否对本条显示：进入多选且**模式匹配**——
  // favorite（批量收藏）只给未收藏消息显示；unfavorite（批量取消收藏）只给已收藏消息显示；
  // delete 模式对全部消息显示（暂未启用）。
  const showCheckbox = selectionActive
    ? selectionMode === "favorite"
      ? !faved
      : selectionMode === "unfavorite"
        ? faved
        : true
    : false;
  // 标签：已选 tag id 集合 + 弹出层开关 + 触发按钮（作为弹出层定位锚点）
  const [tags, setTags] = useState<string[]>([]);
  const [tagOpen, setTagOpen] = useState(false);
  const tagBtnRef = useRef<HTMLButtonElement | null>(null);
  // 是否在模型上下文中。**默认 = 未加入**：dasep_message_meta 只有「设置过」的消息才有行，
  // 没有行说明用户从未设置过这条消息 ⇒ 不能默认当成「已加入」。
  const [inContext, setInContext] = useState(false);
  // 「模型上下文」开关按钮的可见性：功能暂缓 —— 请求侧「移出上下文」的过滤尚未落地
  // （调研见 docs/dasep/context-exclusion.zh.md），先隐藏 UI。恢复时把下面这行改 true 即可。
  const CONTEXT_TOGGLE_VISIBLE: boolean = false;
  // 翻译：译文（null = 未翻译）+ 进行中 + 是否显示译文（false = 原文）
  const [translation, setTranslation] = useState<string | null>(null);
  const [transLoading, setTransLoading] = useState(false);
  const [showTrans, setShowTrans] = useState(false);
  // 摘要：正文（null = 尚无）+ 生成中 + 是否读库缓存 + 弹窗开关
  const [summary, setSummary] = useState<string | null>(null);
  const [sumLoading, setSumLoading] = useState(false);
  const [sumCached, setSumCached] = useState(false);
  const [sumOpen, setSumOpen] = useState(false);
  // 菜单「重新生成」二次确认（会覆盖当前回复，先弹确认框）。
  const [confirmRegen, setConfirmRegen] = useState(false);
  // 「…」菜单：anchor 作为开关（非 null = 展开），定位由 MoreMenu 内部按 anchor=wrapRef 自动计算
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  const wrapRef = useRef<HTMLSpanElement | null>(null);

  // 消息级元数据键（DSH MessageId 定稿后才有；乐观 rpc:* / 流式 stream:* 为 null → 暂不读写）。
  const metaKey =
    sessionId && msg.messageId ? `${sessionId}\u0000${msg.messageId}` : null;
  // 初始化键 = epoch + metaKey + metaRow 就绪态：整批元数据尚未下发（metaRow=null）时不初始化；
  // metaEpoch 变化（批量收藏落库重拉）→ 新 key → 从最新 metaRow 重新初始化回显。
  const metaInitKey = metaRow && metaKey ? `${metaEpoch ?? 0}:${metaKey}` : null;
  // 同一初始化键只从 meta 初始化一次：避免重渲染覆盖用户已改状态（乐观更新与回显互不打架）。
  const metaInitRef = useRef<Set<string>>(new Set());

  // metaRow 就绪 / messageId 定稿 / epoch 变化时，初始化本条标签/收藏/上下文/点赞/摘要。
  // 数据来自父级 listBySession 整批下发的同步 props（无在途请求，不存在结果被 cleanup 丢弃的问题）。
  useEffect(() => {
    if (!metaInitKey || metaInitRef.current.has(metaInitKey)) return;
    metaInitRef.current.add(metaInitKey);
    const row = metaRow;
    const tids = Array.isArray(row?.tags) ? row.tags.filter((t): t is string => typeof t === "string") : [];
    setTags(tids);
    if (msg.messageId) onTagsChange?.(msg.messageId, tids);
    setFaved(row?.favorite === 1);
    // 只有显式落库 in_context=1 才算「已加入」；无记录 / in_context=0 一律未选中。
    setInContext(row?.in_context === 1);
    // 点赞 / 点踩回显（落库在 liked / disliked 两列，互斥）。
    setVote(row?.liked ? "up" : row?.disliked ? "down" : null);
    // 摘要回显（落库在 summary 列）。
    setSummary(typeof row?.summary === "string" ? row.summary : null);
  }, [metaInitKey, metaRow, msg.messageId, onTagsChange]);

  // 点击弹层外 / Esc 关闭「…」菜单（菜单 Portal 到 body，不在 wrapRef 子树里，需按标记单独判）
  useEffect(() => {
    if (!anchor) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (wrapRef.current?.contains(t)) return;
      if (t instanceof Element && t.closest("[data-more-menu]")) return;
      setAnchor(null);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAnchor(null);
    };
    document.addEventListener("click", onDoc);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("click", onDoc);
      document.removeEventListener("keydown", onEsc);
    };
  }, [anchor]);

  // ── 选中正文文字 → 弹出「复制 / 追问」工具条（追问走现有引用回复链路，text = 选中片段）──
  const [selBar, setSelBar] = useState<{ x: number; y: number; text: string } | null>(null);
  const selBarRef = useRef<HTMLDivElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  // 关闭：点工具条外 / Esc（工具条绝对定位相对消息行，随内容滚动自动跟随，故不监听滚动关闭）
  useEffect(() => {
    if (!selBar) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (selBarRef.current?.contains(t)) return;
      setSelBar(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelBar(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [selBar]);

  // 气泡内鼠标抬起：若产生有效选区（且锚点落在本条气泡内），在其上方弹出工具条
  // mouseup 是拖动选择的终点，此时 selection 已建立 —— 同步读取最可靠，
  // 也避免 setTimeout 里 currentTarget 被 React 置 null、或选区被后续事件清空。
  const onBubbleMouseUp = (e: React.MouseEvent<HTMLDivElement>) => {
    const bubble = e.currentTarget;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) { setSelBar(null); return; }
    const text = sel.toString().trim();
    if (!text) { setSelBar(null); return; }
    const anchor = sel.anchorNode;
    if (!(anchor instanceof Node) || !bubble.contains(anchor)) { setSelBar(null); return; }
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) { setSelBar(null); return; }
    // 转成相对消息行的坐标：工具条 absolute 定位在行内，随内容滚动自动跟随，不依赖视口/缩放。
    const row = rowRef.current;
    if (!row) { setSelBar(null); return; }
    const rowRect = row.getBoundingClientRect();
    setSelBar({ x: rect.left - rowRect.left + rect.width / 2, y: rect.top - rowRect.top, text });
  };

  const selToolbar: ReactNode = selBar ? (
    <div
      ref={selBarRef}
      className={chat.selBar}
      style={{ left: selBar.x, top: selBar.y }}
      role="toolbar"
      aria-label="选中文字操作"
    >
      <button
        type="button"
        onClick={() => {
          const t = selBar.text;
          setSelBar(null);
          navigator.clipboard?.writeText(t).catch(() => {});
        }}
      >
        {ICONS["copy"]}复制
      </button>
      <button
        type="button"
        onClick={() => {
          const q: QuoteRef = {
            messageId: msg.messageId,
            seq: msg.seq,
            role: msg.role === "user" ? "user" : "ai",
            text: selBar.text,
          };
          setSelBar(null);
          onQuote?.(q);
        }}
      >
        {ICONS["reply"]}追问
      </button>
    </div>
  ) : null;

  const copy = () => {
    // 复制「当前显示的那一份」——看译文时复制译文，看原文时复制原文。
    const showingTrans = showTrans && translation !== null ? "translation" : "original";
    // 原文取「剥离引用块后的正文」：引用卡是单独渲染的，复制不该带上编码标签。
    // 但**表单标签不能整个丢**（它也是单独渲染的）：先还原成人话 `#表单名` 前置
    // （与输入框草稿同形态），否则带标签的提问复制出来只剩正文，引用关系就没了。
    const raw = showingTrans === "translation" && translation !== null ? translation : parsed.body;
    // 表单标签还原 `#表单名`、提示词块折叠回 `/名称`：复制出来是可读人话，不带编码标签。
    const body = collapsePromptRefs(stripFormRefs(raw));
    const tokens = formRef.refs.map((r) => formatViewRef(r.title));
    const text = tokens.length > 0 ? `${tokens.join(" ")} ${body}` : body;
    navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      },
      () => {},
    );
  };

  // 点赞 / 点踩（互斥，再点同侧即取消）：乐观更新本地状态，同时落盘 dasep_message_meta。
  const onVote = (v: "up" | "down") => {
    const next = vote === v ? null : v;
    setVote(next);
    if (metaKey) {
      metaRpc.setMessageVote(sessionId!, msg.messageId!, next)
        .then((row) => onMetaRowUpdated?.(row))
        .catch((err: unknown) => {
          log.warn("保存点赞/点踩失败", {
            op: "vote",
            where: "components/chat/ChatHistory.tsx#onVote",
            fields: errorFields(err, { sessionId, messageId: msg.messageId }),
          });
        });
    }
  };

  // 标签多选：点已选则取消，未选则加入（按 tag id）；持久化到 dasep_message_meta.tags。
  const toggleTag = (id: string) => {
    const next = tags.includes(id) ? tags.filter((x) => x !== id) : [...tags, id];
    setTags(next);
    if (msg.messageId) onTagsChange?.(msg.messageId, next);
    if (metaKey) {
      metaRpc
        .setMessageTags(sessionId!, msg.messageId!, next)
        .then((row) => onMetaRowUpdated?.(row))
        .catch((err: unknown) => {
          log.warn("保存消息标签失败", {
            op: "update",
            where: "components/chat/ChatHistory.tsx#toggleTag",
            fields: errorFields(err, { sessionId, messageId: msg.messageId }),
          });
        });
    }
  };


  // 模型上下文开关：样式与「模型回复」下方那颗完全一致（纯图标按钮，不做背景变色）——
  // 未加入 = 普通链条（点击即加入）；已加入 = 链条加一条斜线（点击即移出）。
  // 持久化到 dasep_message_meta.in_context。
  const toggleContext = () => {
    const next = !inContext;
    setInContext(next);
    if (metaKey) {
      metaRpc
        .setMessageInContext(sessionId!, msg.messageId!, next)
        .then((row) => onMetaRowUpdated?.(row))
        .catch((err: unknown) => {
          log.warn("保存模型上下文失败", { op: "update", where: "components/chat/ChatHistory.tsx#toggleContext", fields: errorFields(err, { sessionId, messageId: msg.messageId }) });
        });
    }
  };

  // 翻译：借 host 的 llm 服务一次性生成译文（不落库），正文上方切换「原文 / 译文」。
  const doTranslate = () => {
    const sel = getModelSelection();
    const mid = msg.messageId ?? "";
    if (sel === null) {
      log.warn("翻译失败：尚未选择模型", { op: "translate", where: "components/chat/ChatHistory.tsx#translate", fields: { sessionId, messageId: mid } });
      return;
    }
    // 已有译文：直接切到译文视图，不重复调用模型。
    if (translation !== null) {
      setShowTrans(true);
      return;
    }
    if (transLoading) return;
    if (!sessionId || mid === "") {
      log.warn("翻译失败：消息尚未定稿", { op: "translate", where: "components/chat/ChatHistory.tsx#translate", fields: { sessionId, messageId: mid } });
      return;
    }
    const src = parsed.body.slice(0, 20000);
    setTransLoading(true);
    setShowTrans(true);
    metaRpc
      .translateMessage(sessionId, mid, src, sel.provider, sel.model)
      .then((res) => setTranslation(res.text))
      .catch((err: unknown) => {
        setShowTrans(false);
        log.warn("翻译失败", { op: "translate", where: "components/chat/ChatHistory.tsx#translate", fields: errorFields(err, { sessionId, messageId: mid }) });
      })
      .finally(() => setTransLoading(false));
  };

  // 摘要：点菜单弹出弹窗。内存已有 → 直接显示；否则调 RPC（host 侧先读库，有则秒回）。
  const doSummarize = (force: boolean) => {
    const sel = getModelSelection();
    const mid = msg.messageId ?? "";
    setSumOpen(true);
    // 非强制生成、且内存里已有摘要 → 直接展示，不再请求。
    if (!force && summary !== null && summary.trim() !== "") {
      setSumCached(true);
      return;
    }
    if (sel === null) {
      log.warn("摘要失败：尚未选择模型", { op: "summarize", where: "components/chat/ChatHistory.tsx#summarize", fields: { sessionId, messageId: mid } });
      setSumOpen(false);
      return;
    }
    if (!sessionId || mid === "") {
      log.warn("摘要失败：消息尚未定稿", { op: "summarize", where: "components/chat/ChatHistory.tsx#summarize", fields: { sessionId, messageId: mid } });
      setSumOpen(false);
      return;
    }
    const src = parsed.body.slice(0, 20000);
    setSumLoading(true);
    metaRpc
      .summarizeMessage(sessionId, mid, src, sel.provider, sel.model, force)
      .then((res) => {
        setSummary(res.text);
        setSumCached(res.cached);
      })
      .catch((err: unknown) => {
        setSumOpen(false);
        log.warn("摘要失败", { op: "summarize", where: "components/chat/ChatHistory.tsx#summarize", fields: errorFields(err, { sessionId, messageId: mid }) });
      })
      .finally(() => setSumLoading(false));
  };

  // 清空摘要：本地状态置空 + 落库置空（写 null）。
  // 「重新生成」会换一份新回复，旧摘要不再对应新内容 → 直接清掉；
  // 清库是必须的：否则用户下次点「摘要」时 host 先从库里读到旧摘要秒回，等于没清。
  // 这里不主动重新生成，等用户再点「摘要」时才调模型（host 读库为空 → 走生成）。
  const clearSummary = () => {
    const mid = msg.messageId ?? "";
    setSummary(null);
    setSumCached(false);
    setSumOpen(false);
    if (!sessionId || mid === "") return;
    metaRpc.setMessageSummary(sessionId, mid, null)
      .then((row) => onMetaRowUpdated?.(row))
      .catch((err: unknown) => {
      log.warn("清空摘要落库失败", {
        op: "summarize",
        where: "components/chat/ChatHistory.tsx#clearSummary",
        fields: errorFields(err, { sessionId, messageId: mid }),
      });
    });
  };

  const iconBtn = (key: string, tip: string, onClick: () => void, on = false) => (
    <button
      key={key}
      className={on ? `${chat.act} ${chat.on}` : chat.act}
      data-tip={tip}
      aria-label={tip}
      onClick={onClick}
    >
      {ICONS[key]}
    </button>
  );

  // 标签入口：未选时是图标按钮；选中后图标隐去，改为一排小圆徽章
  // （图标 + 标签设置色 + 外圈小圆），头像式堆叠，点开 TagPicker 管理全部
  const tagButton = (ref: Ref<HTMLButtonElement>) => (
    <button
      ref={ref}
      className={tags.length ? `${chat.act} ${chat.tagStack}` : chat.act}
      data-tip="标签"
      aria-label="标签"
      onClick={() => setTagOpen((o) => !o)}
    >
      {tags.length === 0
        ? ICONS["tag"]
        : tags.map((id) => {
            const t = tagOptions.find((o) => o.id === id);
            return (
              <span
                key={id}
                className={chat.dot}
                style={{ "--c": `var(${tagColorVar(t?.color ?? "gray-2")})` } as CSSProperties}
              >
                {ICONS[t?.icon ?? "tag"]}
              </span>
            );
          })}
    </button>
  );

  // 引用回复：引用关系编码在消息文本里（DSH 只接受 text 片，见 quoteCodec），
  // 渲染前把它拆出来单独成卡，正文保持原样。
  const parsed = useMemo(() => splitQuotes(msg.text), [msg.text]);

  /**
   * 「复制元数据」（2026-11-07）：把本条回复在 DSH / 存储 / 视图里的定位信息一次性
   * 打包成 JSON 写进剪贴板，便于排查「这条回复属于哪个会话 / 哪一轮 / 哪个模型」。
   * 只带标识与统计量，**不带正文全文**（正文另有「复制」按钮，别把两者混在一起）。
   */
  const copyMetadata = async () => {
    // 「点击才取」（2026-11-14 用户口径）：本条回复的 dasep_message_meta 行**只在此刻现取**，
    // 不用页面打开时整批预取的 metaRows（那份是给收藏/隐藏/标签/点赞回显用的，属于「提前取」）。
    // 这样复制元数据是纯按需动作：不点不发请求、不提前拉、也不与任何进会话回显链路合并。
    // 取失败/无 messageId 时退化为 null，其余投影字段（都来自当前视图内存）照常复制。
    let freshMeta: MessageMetaRow | null = null;
    if (sessionId && msg.messageId) {
      try {
        freshMeta = (await metaRpc.getMessageMeta(sessionId, msg.messageId)) ?? null;
      } catch {
        freshMeta = null;
      }
    }
    const atMs = msg.at.getTime();
    const hasTime = Number.isFinite(atMs);
    const payload = {
      // ── 定位真源：会话 + 消息 + 事件坐标 ──
      sessionId,
      messageId: msg.messageId,
      viewId: msg.id,
      seq: msg.seq,
      role: msg.role,
      at: hasTime ? new Date(atMs).toISOString() : null,
      atEpochMs: hasTime ? atMs : null,
      // ── 所属轮次（事件投影，欢迎语 / 配对失败时为 null）──
      turn: pt?.turn ?? null,
      turnKey: pt?.key ?? null,
      turnStatus: pt?.status ?? null,
      turnStartSeq: pt?.startSeq ?? null,
      turnEndSeq: pt?.endSeq ?? null,
      turnStartAt: pt?.startAt ?? null,
      turnEndAt: pt?.endAt ?? null,
      endMessage: pt?.endMessage ?? null,
      toolCount: pt?.toolCount ?? null,
      nodeCount: pt?.nodes.length ?? null,
      // ── 模型 / token 用量 / 耗时 ──
      model: pt?.model ?? null,
      usage: usage ?? null,
      durationMs: totalMs ?? null,
      // ── 内容体量（只给长度，不给全文）──
      textChars: msg.text.length,
      reasoningChars: msg.reasoning?.length ?? null,
      quoteCount: parsed.quotes.length,
      attachments: msg.attachments.map((a) => ({
        kind: a.kind,
        attachmentId: a.attachmentId,
        name: a.name,
        bytes: a.bytes,
        mediaType: a.mediaType,
        width: a.width,
        height: a.height,
      })),
      // ── dasep_message_meta 行：收藏 / 标签 / 点赞 / 摘要等本地状态（点击时现取，无记录 = null）──
      meta: freshMeta
        ? {
            sessionId: freshMeta.session_id,
            messageId: freshMeta.message_id,
            tags: freshMeta.tags,
            favorite: freshMeta.favorite === 1,
            inContext: freshMeta.in_context === 1,
            liked: freshMeta.liked === 1,
            disliked: freshMeta.disliked === 1,
            hidden: freshMeta.hidden === 1,
            summary: freshMeta.summary,
            version: freshMeta.version,
            createdAt: freshMeta.created_at,
            updatedAt: freshMeta.updated_at,
          }
        : null,
      // ── 当前视图态（排查「界面上为什么长这样」）──
      view: {
        processMode: processMode ?? "standard",
        isStreaming,
        active: active ?? false,
        finalAnswer: finalAnswer ?? false,
        stopped: stopped ?? false,
        hardStopped: hardStopped ?? false,
        turnError: turnError ?? null,
        vote,
        favorite: faved,
        inContext,
        tags,
        selectionActive: selectionActive ?? false,
        showingTranslation: showTrans && translation !== null,
        forkFromSeq: forkFromSeq ?? null,
      },
    };
    const text = JSON.stringify(payload, null, 2);
    let ok = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch {
      // webview 下 clipboard API 可能不可用 → 走下面的降级路径。
    }
    if (!ok) {
      // 与 markdown/MarkdownText.tsx#copyText 同款降级：隐藏 textarea + execCommand。
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        ta.remove();
      } catch {
        ok = false;
      }
    }
    if (ok) toast("已复制本条回复的元数据（JSON）", { kind: "success" });
    else toast("复制元数据失败", { kind: "error" });
  };
  // 表单引用（输入框 `#` 选中 → `<mcp>` 块）：同样从正文里拆出来，正文只留用户自己写的文字。
  // 与引用块是两件事：`<quote>` 是「引用了哪段内容」，`<mcp>` 是「这次提问针对哪张表单」。
  const formRef = useMemo(() => splitFormRefs(parsed.body), [parsed.body]);
  // 用户提问里的 `@路径` 引用行（`@` + 可访问的文件）= 附件形态：拆出来交给下方附件排渲染，
  // 正文只留用户自己写的内容（正文本身仍不做任何路径转化，见 MarkdownText 的 linkFiles）。
  // 只作用于提问侧；模型回复侧原样（引用语法是提问侧产物）。
  // 顺序：quote → mcp → **提示词块折叠回 /名称** → `@路径` → 技能/提示词 `/名称` 统一拆成胶囊。
  const promptBody = useMemo(
    () => (msg.role === "user" ? collapsePromptRefs(formRef.body) : formRef.body),
    [msg.role, formRef.body],
  );
  const userRefs = useMemo(
    () => (msg.role === "user" ? splitFileRefs(promptBody) : null),
    [msg.role, promptBody],
  );
  const slashRefs = useMemo(() => {
    const body = userRefs?.body ?? promptBody ?? formRef.body;
    // 技能引用与提示词引用都是 `/kebab-name` 语法：统一扫出来，画成与输入框同款小胶囊。
    const spans = findSlashSpans(body);
    if (spans.length === 0) return { refs: [] as readonly string[], body };
    const names: string[] = [];
    let rest = "";
    let cursor = 0;
    for (const s of spans) {
      names.push(body.slice(s.start + 1, s.end));
      rest += body.slice(cursor, s.start);
      cursor = s.end;
    }
    rest += body.slice(cursor);
    return { refs: names, body: rest.replace(/[ \t]{2,}/g, " ").trim() };
  }, [userRefs, promptBody, formRef.body]);
  // 正文渲染（P1-3）：超长正文按条截断 + 「展开全文」；流式 / 执行中不截断，避免切掉正在输出的尾部。
  // linkFiles：用户提问正文**不把本地路径转文档卡片**（保持原样文字，见 MarkdownText 注释）。
  const renderText = (text: string, linkFiles = true): ReactNode =>
    text ? <BodyWithMore text={text} live={isStreaming || !!active} linkFiles={linkFiles} /> : null;
  // 多条引用（输入框引用条可同时挂「模型回复」与全域数映行，混合）：每条按自己的属性
  // 独立算抬头与落点 —— 有 seq 跳原消息；外部引用带定位码回全域数映；都没有 → 静态卡。
  const quoteCardOf = (q: QuoteInfo, key: number): ReactNode => {
    // 外部引用可不可以「回到数据源头」：`<quote data>` 里至少得有一段能定位的码
    // （system / form / businessId 任一）。老消息 / 手写标签可能只带了摘录 —— 那就没有落点，
    // 卡片不装成可点的（见下方渲染分支）。
    const locate = q.seq === null ? locateRequestOf(q.data) : null;
    // 外部引用（全域数映「引用提问」带过来的选中行）**不在本会话历史里**，
    // 没有 seq 可跳、也没有「你的提问 / 模型回复」之分 —— 抬头直接用来源名。
    // 历史引用抬头只区分「你的提问 / 模型回复」，不带「上文第 N 条」（用户 2026-10-18：去掉）。
    const title =
      q.from === "external"
        ? // 外部引用：src 里存的是紧凑写法「全域数映·用友 ERP·凭证管理」，展示时拉开展示
          "引用 · " + quoteDisplayLabel(q.sourceLabel ?? "外部数据")
        : "引用 · " + (q.role === "user" ? "你的提问" : "模型回复");
    const body = (
      <>
        <span className={chat.quoteCardHead}>
          {ICONS["reply"]}
          {title}
        </span>
        <span className={chat.quoteCardBody}>{q.excerpt}</span>
        {q.truncated && (
          <span className={chat.quoteCardMore}>
            {q.from === "external" ? "引用内容较长，此处仅保留首尾摘要" : "原消息较长，此处仅保留首尾摘要"}
          </span>
        )}
      </>
    );
    if (q.seq !== null) {
      return (
        <button
          key={key}
          className={chat.quoteCard}
          data-tip="跳转到被引用的消息"
          aria-label="跳转到被引用的消息"
          onClick={() => onJumpQuote?.(q)}
        >
          {body}
        </button>
      );
    }
    if (locate !== null) {
      // 外部引用且带得回定位码 → 点它回「全域数映」并打开那张表的**列表页**
      // （只定位到表单，不预选引用时的那些行 —— 用户明确「回到列表就行」）。
      // 会话里没有「原消息」，所以走的不是 jumpToQuote 那套 seq 定位。
      return (
        <button
          key={key}
          className={chat.quoteCard}
          data-tip="回到业务系统定位"
          aria-label="回到业务系统定位"
          onClick={() => onLocateReflect?.(q.data ?? {})}
        >
          {body}
        </button>
      );
    }
    // 外部引用但没有定位码（老消息）：静态卡片，不伪装成可点按钮
    // （之前点它会弹「没有位置信息」的错误提示，那是给「有位置但找不到」准备的）。
    return <div key={key} className={`${chat.quoteCard} ${chat.quoteCardStatic}`}>{body}</div>;
  };

  if (msg.role === "user") {
    return (
      <div ref={rowRef} className={chat.me} data-mid={msg.id}>
        <div className={chat.col}>
          {/* 引用卡（可多条混排：模型回复引用 + 全域数映引用各自独立成卡） */}
          {parsed.quotes.map((q, i) => quoteCardOf(q, i))}
          {/* 这次提问针对的业务系统表单（输入框 `#` 选中）：与输入框里同一副样子，一枚标签。 */}
          {formRef.refs.length > 0 && (
            <div className={chat.formRefRow}>
              {formRef.refs.map((ref, i) => (
                <span
                  key={`${ref.title ?? ""}-${i}`}
                  className={chat.formRefChip}
                  data-tip={ref.sourceLabel !== null ? quoteDisplayLabel(ref.sourceLabel) : undefined}
                >
                  {ICONS["db"]}
                  {ref.title}
                </span>
              ))}
            </div>
          )}
          {/* 技能 / 提示词引用（与输入框同款小胶囊：`/名称`，发送后仍可辨识引用关系）。 */}
          {slashRefs.refs.length > 0 && (
            <div className={chat.formRefRow}>
              {slashRefs.refs.map((name, i) => (
                <span key={`slash-${name}-${i}`} className={chat.slashChip}>
                  /{name}
                </span>
              ))}
            </div>
          )}
          {/* 正文为空 = 用户只发了引用（「看下这个文件」）：不留一个空气泡。 */}
          {userRefs !== null && slashRefs.body.trim() !== "" && (
            <div className={chat.bubble} onMouseUp={onBubbleMouseUp}>{renderText(slashRefs.body, false)}</div>
          )}
          <UserAttachmentList attachments={msg.attachments} refs={userRefs?.refs} />
          <div className={`${chat.meta} ${chat.meMeta}`}>
            <span className={chat.time}>{fmtTime(msg.at)}</span>
            {!selectionActive && (
              <>
                <button
                  className={chat.act}
                  data-tip={copied ? "已复制" : "复制"}
                  aria-label="复制"
                  onClick={copy}
                >
                  {ICONS["copy"]}
                </button>
                {CONTEXT_TOGGLE_VISIBLE && (
                  <button
                    className={chat.act}
                    data-tip={inContext ? "从模型上下文中移除" : "加入模型上下文"}
                    aria-label={inContext ? "从模型上下文中移除" : "加入模型上下文"}
                    onClick={toggleContext}
                  >
                    {ICONS[inContext ? "linkoff" : "link"]}
                  </button>
                )}
                {tagButton(tagBtnRef)}
                <button
                  className={chat.act}
                  data-tip="删除"
                  aria-label="删除"
                  style={{ marginLeft: "auto" }}
                  onClick={() => onRequestSelect?.("delete")}
                >
                  {ICONS["trash"]}
                </button>
              </>
            )}
          </div>
          {showCheckbox && (
            <div className={chat.meSelect}>
              <MessageSelectCheckbox checked={!!selected} onToggle={() => onToggleSelect?.()} />
            </div>
          )}
          {tagOpen && (
            <TagPicker
              anchor={tagBtnRef.current}
              options={tagOptions}
              value={tags}
              onChange={toggleTag}
              onClose={() => setTagOpen(false)}
            />
          )}
        </div>
        {selToolbar}
      </div>
    );
  }

  // 「重新生成」只在**最后一轮**出现：软替换要求被替换的旧轮正好是最后一轮
  // （新轮追加到末尾即原位置）。非最后一轮 / 取不到本轮提问文本时**整项不显示**。
  const canRegen = canRegenerate !== false && onRegenerate !== undefined;
  const regenItem: MoreMenuItem = {
    key: "regenerate",
    label: "重新生成",
    icon: ICONS["refresh"],
    onClick: () => {
      setAnchor(null);
      setConfirmRegen(true);
    },
  };

  const menuItems: MoreMenuItem[] = [
    {
      key: "summarize",
      label: "摘要",
      icon: ICONS["summary"],
      onClick: () => {
        setAnchor(null);
        doSummarize(false);
      },
    },
    ...(canRegen ? [regenItem] : []),
    {
      key: "quote",
      label: "引用回复",
      icon: ICONS["reply"],
      onClick: () => {
        setAnchor(null);
        // 只交出正文：本条若自己也是引用回复，嵌套引用没有意义（引用块只是定位线索）；
        // 表单引用块（`<mcp>`）同理，别把它当正文塞进引用的摘录里。
        onQuote?.({
          messageId: msg.messageId,
          seq: msg.seq,
          role: msg.role === "user" ? "user" : "ai",
          text: stripFormRefs(parsed.body),
        });
      },
    },
    {
      key: "translate",
      label: "翻译",
      icon: ICONS["translate"],
      onClick: () => {
        setAnchor(null);
        doTranslate();
      },
    },
    {
      key: "newSession",
      label: "新会话中继续",
      icon: ICONS["chat"],
      // 未落库（seq=null）消息无法指定切分点；消息级语义只带「该轮提问 + 回复」，
      // 提问 seq（forkFromSeq）缺失时同样禁用。
      disabled: msg.seq === null || forkFromSeq == null,
      tip: msg.seq === null || forkFromSeq == null ? "消息尚未保存，暂无法在新会话中继续" : undefined,
      onClick: () => {
        setAnchor(null);
        onNewSession?.({ fromSeq: forkFromSeq ?? undefined, atSeq: msg.seq ?? undefined });
      },
    },
    {
      key: "copyMetadata",
      label: "复制元数据",
      icon: ICONS["info"],
      tip: "复制会话ID、消息ID、轮次、模型、token 用量等诊断信息（JSON）",
      onClick: () => {
        setAnchor(null);
        void copyMetadata();
      },
    },
    {
      key: "delete",
      label: "删除",
      icon: ICONS["trash"],
      danger: true,
      onClick: () => {
        setAnchor(null);
        onRequestSelect?.("delete");
      },
    },
  ];

  return (
    <div ref={rowRef} className={chat.he} data-mid={msg.id}>
      {showCheckbox && (
        <div className={chat.heSelect}>
          <MessageSelectCheckbox checked={!!selected} onToggle={() => onToggleSelect?.()} />
        </div>
      )}
      <div className={chat.col}>
        <ExecutionBlock
          groups={processGroups ?? EMPTY_GROUPS}
          finalAnswer={finalAnswer ?? false}
          active={active ?? false}
          answerActive={answerActive}
          preparingHint={preparingHint}
          totalMs={totalMs}
          startTs={startTs}
          alwaysShow={alwaysShow ?? false}
          onExpand={onLoadChain}
          mode={processMode ?? "standard"}
          usage={usage}
          modelName={modelLabelOf(pt?.model)}
          keepOpen={
            noFinalReply &&
            // 2026-11-18 用户反馈「只有这个会话的思考执行默认展开了」：异常收尾的轮
            // （报错 / 中断 / 主动停止）不该靠展开块去承载说明——它们下方有专门的终态行，
            // 过程块应和其它轮一样默认折叠，否则失败的轮次看起来最"重"。
            pt?.status !== "error" &&
            pt?.status !== "interrupted" &&
            pt?.status !== "aborted"
          }
        />
        {/* 2026-11-07 四次定版：只有「最终答复」的流式正文进气泡（streamingFinal），
            执行块折成头行；中间输出（已声明 tool-call 块）不进气泡，正文作为执行块内
            实时的「模型回复」行逐字显示，与思考行并列。最终答复定稿后 isFinalReply 接棒、
            气泡原地不动（执行中不进执行块、执行完也不挪）；中间输出定稿后由 groupTurn 的
            持久 reply 行原地接管。执行块与 MessageRow 全程稳定挂载，不卸载/重建。 */}
        {showBubble && (
          <div className={chat.bubble} onMouseUp={onBubbleMouseUp}>{renderText(showTrans && translation !== null ? translation : parsed.body)}</div>
        )}
        {/* MCP UI（mock 阶段）：本轮命中 mock 注册表 → 在模型输出正文后附加交互面板（含悬停放大弹出）。
            仅 AI 消息渲染（user 消息的 processGroups 恒空，此处不命中）。 */}
        {mockUiDef && (
          <div style={{ marginTop: 10 }}>
            <McpUiRenderer
              toolName={mockUiDef.toolName}
              html={mockUiDef.html}
              toolInput={mockUiDef.toolInput}
              defaultExpanded={mockUiDef.defaultExpanded}
            />
          </div>
        )}
        {/* P1-D：中断语义完整化——正文「说到一半」明确标记。
            2026-11-06 用户定版：
            - 用户手动停止（aborted）→ 灰色中性「（回复中断）」，不加原因、不加冒号
            - 系统中断/报错 → 红色「回复中断：{原因}」，无原因时给通用「回复被中断，请稍后重试」
            错误原因来源：turnError（实时内存态）→ pt.endMessage（事件投影持久化）。 */}
        {interruptedBody && (() => {
          const isAborted = pt?.status === "aborted";
          const inlineError = turnError ?? pt?.endMessage ?? null;
          // 自动停止（超时/看门狗）与手动停止在事件流里都是 aborted：用 abortReason 区分，
          // 有原因就走「红色 + 原因」，没原因才是用户自己点停止的中性样式。
          const autoStopReason = isAborted ? abortReason ?? null : null;
          if (autoStopReason) {
            // 手动停止是事实陈述（灰），系统侧异常原因才标红。
            const manual = autoStopReason === MANUAL_STOP_REASON;
            return (
              <div
                className={
                  manual
                    ? chat.interruptedBody
                    : `${chat.interruptedBody} ${chat.interruptedBodyError}`
                }
                aria-label="回复中断"
                title={autoStopReason}
              >
                {ICONS["stop"]}
                <span>回复中断：{autoStopReason}</span>
              </div>
            );
          }
          if (isAborted) {
            return (
              <div
                className={chat.interruptedBody}
                aria-label="回复中断"
                title="用户已停止本轮回复"
              >
                {ICONS["stop"]}
                <span>回复中断</span>
              </div>
            );
          }
          const suffix = inlineError ?? "回复被中断，请稍后重试";
          return (
            <div
              className={`${chat.interruptedBody} ${chat.interruptedBodyError}`}
              aria-label="回复中断"
              title={suffix}
            >
              {ICONS["stop"]}
              <span>回复中断：{suffix}</span>
            </div>
          );
        })()}
        {/* 2026-11-18 补：本轮**报错收尾**（turn/end reason=error，典型是模型 429 重试耗尽）
            但气泡里已经有过程/思考文本 → 上面的 interruptedBody 判据（aborted / interrupted /
            半截正文）不成立，终态说明整块消失，用户只看到工具调用行后就断了。这里给 error
            轮补同一款说明行，原因取 turnError → 投影 endMessage → 本地留痕，必有其一。
            2026-11-18 用户定版：**只写真实来源里的原因原文，不追加任何建议/承诺**
            （"换模型""进度还在，不必重做"这类都属于未经证实的断言，一律不写）。 */}
        {!interruptedBody && !active && (pt?.status === "error" || (pt === undefined && turnError != null)) && (() => {
          const reason = turnError ?? pt?.endMessage ?? abortReason ?? null;
          return (
            <div
              className={`${chat.interruptedBody} ${chat.interruptedBodyError}`}
              aria-label="回复失败"
              title={reason ?? "发生未知错误，请稍后重试"}
            >
              {ICONS["stop"]}
              <span>回复失败：{reason ?? "发生未知错误，请稍后重试"}</span>
            </div>
          );
        })()}
        <AttachmentCard attachments={msg.attachments} />
        {/* 打断模式补充回复：纯正文气泡，渲染在操作行之前 → 操作行落在整块回复最底部。 */}
        {(extraMsgs ?? []).map((m) => (
          <div key={m.id} className={chat.bubble} data-extra-ai={m.id}>
            <BodyWithMore text={m.text} live={extrasLive === true} linkFiles />
          </div>
        ))}
        <div className={chat.meta}>
          {/* 日期 + 操作按钮整组：仅在本轮「执行结束」后显示（active=false 且非流式）。
              执行中（思考/工具/流式阶段）一律隐藏，避免打断「思考执行」头行的呈现。 */}
          {!active && !isStreaming && (
            <>
              {/* 本轮被用户停止：操作行最左侧一枚静态「已停止」标记（复用停止图标）。 */}
              {stopped && (
                <span className={chat.stoppedTag} aria-label="已停止" title="本轮已被停止">
                  {ICONS["stop"]}已停止
                </span>
              )}
              {/* 本轮被 host 硬停（连续调用未启用工具达上限，已强制模型输出当前结论）：
                  显示「已停止 · 能力受限」，与用户停止互斥（stopped 优先）。优雅收尾的一部分——
                  用户看到明确结束标记 + 模型给出的半成品结论，而不是一轮无限转圈。 */}
              {!stopped && hardStopped && (
                <span
                  className={chat.stoppedTag}
                  aria-label="已停止"
                  title="多次尝试调用当前会话未启用的工具，本轮已停止；以上为模型基于已获取信息给出的结论"
                >
                  {ICONS["stop"]}已停止 · 能力受限
                </span>
              )}
              {!selectionActive && (
                <>
                  {tagButton(tagBtnRef)}
                  {CONTEXT_TOGGLE_VISIBLE && (
                    <button
                      className={chat.act}
                      data-tip={inContext ? "从模型上下文中移除" : "加入模型上下文"}
                      aria-label={inContext ? "从模型上下文中移除" : "加入模型上下文"}
                      onClick={toggleContext}
                    >
                      {ICONS[inContext ? "linkoff" : "link"]}
                    </button>
                  )}
                  {iconBtn("copy", copied ? "已复制" : "复制", copy)}
                  {iconBtn("like", vote === "up" ? "取消点赞" : "点赞", () => onVote("up"), vote === "up")}
                  {iconBtn(
                    "dislike",
                    vote === "down" ? "取消点踩" : "点踩",
                    () => onVote("down"),
                    vote === "down",
                  )}
                  {iconBtn(
                    "bookmark",
                    faved ? "取消收藏" : "收藏",
                    () => onRequestSelect?.(faved ? "unfavorite" : "favorite"),
                    faved,
                  )}
                  <span className={chat.moreWrap} ref={wrapRef}>
                    <button
                      className={chat.act}
                      data-tip="更多操作"
                      aria-label="更多操作"
                      onClick={() => {
                        // 不 stopPropagation：让点击冒泡到 document，使其它消息已展开的
                        // 「…」菜单被其 onDoc 收起（同一时刻只留一个菜单）。本条的 onDoc
                        // 因 target 落在 wrapRef 内而自动跳过，不会误关自己。
                        anchor ? setAnchor(null) : setAnchor({ x: 0, y: 0 });
                      }}
                    >
                      <IconDots />
                    </button>
                    {anchor && (
                      <MoreMenu
                        items={menuItems}
                        anchor={wrapRef.current}
                        align="left"
                      />
                    )}
                  </span>
                </>
              )}
              <span className={chat.time}>{fmtTime(msg.at)}</span>
              {/* 翻译状态：进行中显示「翻译中…」；完成后在日期右侧给出「原文 / 译文」切换。 */}
              {transLoading ? (
                <span className={chat.transHint}>翻译中…</span>
              ) : translation !== null ? (
                <span className={chat.transBar} data-tip="译文为临时生成，离开本聊天页面后将丢失">
                  <button
                    type="button"
                    className={!showTrans ? `${chat.transTab} ${chat.transTabOn}` : chat.transTab}
                    onClick={() => setShowTrans(false)}
                  >
                    原文
                  </button>
                  <button
                    type="button"
                    className={showTrans ? `${chat.transTab} ${chat.transTabOn}` : chat.transTab}
                    onClick={() => setShowTrans(true)}
                  >
                    译文
                  </button>
                </span>
              ) : null}
            </>
          )}
        </div>
        {tagOpen && (
          <Suspense fallback={null}>
            <TagPicker
              anchor={tagBtnRef.current}
              options={tagOptions}
              value={tags}
              onChange={toggleTag}
              onClose={() => setTagOpen(false)}
            />
          </Suspense>
        )}
        {sumOpen && (
          <Suspense fallback={null}>
            <SummaryDialog
              loading={sumLoading}
              text={summary}
              cached={sumCached}
              onRegenerate={() => doSummarize(true)}
              onClose={() => setSumOpen(false)}
            />
          </Suspense>
        )}
        {confirmRegen && (
          <ConfirmDialog
            title="重新生成"
            description="将重新发送这条提问，由模型重新生成回复；当前这条回复会被新回复替换（原回复不再显示）。确定继续？"
            confirmText="重新生成"
            danger
            onConfirm={() => {
              setConfirmRegen(false);
              // 重新生成 = 换一份新回复，旧摘要随之作废：先置空（含清库），下次点「摘要」再生成。
              clearSummary();
              onRegenerate?.();
            }}
            onCancel={() => setConfirmRegen(false)}
          />
        )}
      </div>
      {selToolbar}
    </div>
  );
});

const fmtTime = (d: Date) =>
  `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes(),
  ).padStart(2, "0")}`;

/**
 * 「回复中断 / 回复失败」轮的操作行（2026-11-15 用户要求：正常回复下面那一排按钮也要显示出来）。
 *
 * 这类轮次只有 turn/start + turn/end(error|aborted)，**没有 assistant 消息 ⇒ 没有真实 DSH
 * messageId**，所以走不到 MessageRow、常规操作行整排消失。这里复刻同一排按钮，元数据用
 * 合成 key `no-reply:<本轮提问 messageId>` 落在 dasep_message_meta：host 侧 `argString`
 * 只要求非空字符串、不校验消息存在，因此点赞 / 点踩 / 收藏 / 标签都是真落库、刷新可回显，
 * 不是点一下就没的假按钮；前缀保证不会和提问消息自己的 meta 行互相覆盖。
 *
 * 已知边界：合成 key 不在 session.messages 里 ⇒ 批量收藏 / 取消收藏不会带上这一行（单条可用）。
 * 不提供「摘要 / 翻译 / 复制元数据」：前两者需要 AI 正文，后者的 messageId/seq 语义不成立。
 */
interface NoReplyActionRowProps {
  sessionId: string | null;
  /** 元数据的合成 key（不是 DSH MessageId，仅用于 dasep_message_meta 落库与回显）。 */
  metaId: string;
  metaRow: MessageMetaRow | null;
  metaEpoch?: number;
  onMetaRowUpdated?: (row: MessageMetaRow) => void;
  tagOptions?: ChatTag[];
  /** 「复制」按钮的内容：本轮终态说明（回复中断：…/回复失败：…）。 */
  copyText: string;
  /** 「引用回复」引用的是本轮提问（没有 AI 正文可引用）。 */
  quoteRef: QuoteRef;
  time: Date;
  canRegenerate: boolean;
  onRegenerate?: () => void;
  onQuote?: (q: QuoteRef) => void;
  selectionActive: boolean;
}
/** 稳定空数组：NoReplyActionRow 是 memo 组件，内联 [] 会破坏浅比较。 */
const NO_REPLY_EMPTY_TAGS: ChatTag[] = [];
const NoReplyActionRow = memo(function NoReplyActionRow({
  sessionId,
  metaId,
  metaRow,
  metaEpoch,
  onMetaRowUpdated,
  tagOptions = NO_REPLY_EMPTY_TAGS,
  copyText,
  quoteRef,
  time,
  canRegenerate,
  onRegenerate,
  onQuote,
  selectionActive,
}: NoReplyActionRowProps) {
  const [copied, setCopied] = useState(false);
  const [vote, setVote] = useState<"up" | "down" | null>(null);
  const [faved, setFaved] = useState(false);
  const [tags, setTags] = useState<string[]>([]);
  const [tagOpen, setTagOpen] = useState(false);
  const tagBtnRef = useRef<HTMLButtonElement | null>(null);
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  const wrapRef = useRef<HTMLSpanElement | null>(null);

  // 与 MessageRow 同口径：metaRow 就绪 / epoch 变化时从库里回显一次，之后用户的乐观更新不被覆盖。
  const initKey = metaRow && metaId ? `${metaEpoch ?? 0}:${metaId}` : null;
  const initRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!initKey || initRef.current.has(initKey)) return;
    initRef.current.add(initKey);
    const row = metaRow;
    setTags(Array.isArray(row?.tags) ? row!.tags.filter((x): x is string => typeof x === "string") : []);
    setFaved(row?.favorite === 1);
    setVote(row?.liked ? "up" : row?.disliked ? "down" : null);
  }, [initKey, metaRow, metaId]);

  // 点弹层外 / Esc 关闭「…」菜单（菜单 Portal 到 body，不在 wrapRef 子树里）。
  useEffect(() => {
    if (!anchor) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (wrapRef.current?.contains(t)) return;
      if (t instanceof Element && t.closest("[data-more-menu]")) return;
      setAnchor(null);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAnchor(null);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onEsc);
    };
  }, [anchor]);

  const canPersist = sessionId !== null && metaId !== "";
  const write = (p: Promise<MessageMetaRow>, op: string) => {
    p.then((row) => onMetaRowUpdated?.(row)).catch((err: unknown) => {
      log.warn("保存中断轮消息元数据失败", {
        op,
        where: "components/chat/ChatHistory.tsx#NoReplyActionRow",
        fields: errorFields(err, { sessionId, messageId: metaId }),
      });
    });
  };

  const copy = () => {
    navigator.clipboard?.writeText(copyText).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      },
      () => {},
    );
  };
  const onVote = (v: "up" | "down") => {
    const next = vote === v ? null : v;
    setVote(next);
    if (canPersist) write(metaRpc.setMessageVote(sessionId!, metaId, next), "vote");
  };
  const toggleFav = () => {
    const next = !faved;
    setFaved(next);
    // 单条直接落库：批量收藏以 session.messages 的 messageId 为准，合成 key 不参与。
    if (canPersist) write(metaRpc.setMessageFavorite(sessionId!, metaId, next), "favorite");
  };
  const toggleTag = (id: string) => {
    const next = tags.includes(id) ? tags.filter((x) => x !== id) : [...tags, id];
    setTags(next);
    if (canPersist) write(metaRpc.setMessageTags(sessionId!, metaId, next), "tags");
  };
  const copyDiagnostics = () => {
    const payload = {
      sessionId,
      messageId: metaId,
      synthetic: true,
      kind: "no-reply",
      status: copyText,
      at: time.toISOString(),
    };
    navigator.clipboard?.writeText(JSON.stringify(payload, null, 2)).then(
      () => toast("已复制本轮诊断信息（JSON）", { kind: "success" }),
      () => {},
    );
  };

  const iconBtn = (key: string, tip: string, onClick: () => void, on = false) => (
    <button
      key={key}
      className={on ? `${chat.act} ${chat.on}` : chat.act}
      data-tip={tip}
      aria-label={tip}
      onClick={onClick}
    >
      {ICONS[key]}
    </button>
  );
  const tagButton = (
    <button
      ref={tagBtnRef}
      className={tags.length ? `${chat.act} ${chat.tagStack}` : chat.act}
      data-tip="标签"
      aria-label="标签"
      onClick={() => setTagOpen((o) => !o)}
    >
      {tags.length === 0
        ? ICONS["tag"]
        : tags.map((id) => {
            const t = tagOptions.find((o) => o.id === id);
            return (
              <span
                key={id}
                className={chat.dot}
                style={{ "--c": `var(${tagColorVar(t?.color ?? "gray-2")})` } as CSSProperties}
              >
                {ICONS[t?.icon ?? "tag"]}
              </span>
            );
          })}
    </button>
  );

  const menuItems: MoreMenuItem[] = [
    ...(canRegenerate && onRegenerate
      ? [{
          key: "regenerate",
          label: "重新生成",
          icon: ICONS["refresh"],
          onClick: () => {
            setAnchor(null);
            onRegenerate();
          },
        }]
      : []),
    {
      key: "quote",
      label: "引用回复",
      icon: ICONS["reply"],
      onClick: () => {
        setAnchor(null);
        onQuote?.(quoteRef);
      },
    },
    {
      key: "copyDiagnostics",
      label: "复制诊断信息",
      icon: ICONS["info"],
      tip: "复制会话ID、本轮标识与中断原因（JSON）",
      onClick: () => {
        setAnchor(null);
        void copyDiagnostics();
      },
    },
  ];

  return (
    <div className={chat.meta}>
      {!selectionActive && (
        <>
          {/* 按钮排与正常 AI 回复**完全一致**（标签/复制/点赞/点踩/收藏/…/时间），
              不在最前面另加图标；「重新生成」照常放在「…」菜单里，且同样仅最后一轮可用。 */}
          {tagButton}
          {iconBtn("copy", copied ? "已复制" : "复制", copy)}
          {iconBtn("like", vote === "up" ? "取消点赞" : "点赞", () => onVote("up"), vote === "up")}
          {iconBtn("dislike", vote === "down" ? "取消点踩" : "点踩", () => onVote("down"), vote === "down")}
          {iconBtn("bookmark", faved ? "取消收藏" : "收藏", toggleFav, faved)}
          <span className={chat.moreWrap} ref={wrapRef}>
            <button
              className={chat.act}
              data-tip="更多操作"
              aria-label="更多操作"
              onClick={() => (anchor ? setAnchor(null) : setAnchor({ x: 0, y: 0 }))}
            >
              <IconDots />
            </button>
            {anchor && <MoreMenu items={menuItems} anchor={wrapRef.current} align="left" />}
          </span>
        </>
      )}
      <span className={chat.time}>{fmtTime(time)}</span>
      {tagOpen && (
        <Suspense fallback={null}>
          <TagPicker
            anchor={tagBtnRef.current}
            options={tagOptions}
            value={tags}
            onChange={toggleTag}
            onClose={() => setTagOpen(false)}
          />
        </Suspense>
      )}
    </div>
  );
});

/** 单条正文「展开全文」阈值：超过则默认只渲染前 N 字（省 DOM），点击展开全文。 */
const BODY_MORE_CHARS = 2400;

/** 在 ≤limit 处按最近的换行截断（避免把一行/一段 Markdown 从中间劈开）；找不到合适换行则硬截。 */
function cutAtLine(text: string, limit: number): string {
  const head = text.slice(0, limit);
  const nl = head.lastIndexOf("\n");
  return nl > limit * 0.5 ? head.slice(0, nl) : head;
}

/**
 * 正文渲染（P1-3）：超长正文默认**截断渲染** + 「展开全文 / 收起」按钮。
 * - `live`（流式/执行中）时不截断：避免正在输出的长回复被切掉尾部、或展开态来回跳。
 * - 截断只发生在历史（已定稿）消息上，与 `ExecutionBlock` 的老轮折叠互补（后者折思考/工具链）。
 */
function BodyWithMore({ text, live, linkFiles = true }: { text: string; live?: boolean; linkFiles?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > BODY_MORE_CHARS;
  const cut = long && !live && !expanded;
  return (
    <>
      <MarkdownText text={cut ? cutAtLine(text, BODY_MORE_CHARS) : text} linkFiles={linkFiles} />
      {long && !live && (
        <button
          type="button"
          className={chat.bodyMore}
          onClick={() => setExpanded((v) => !v)}
          title={expanded ? "收起" : "展开全文"}
        >
          {expanded ? "收起 ↑" : `展开全文（共 ${text.length} 字）↓`}
        </button>
      )}
    </>
  );
}
