import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode, Ref } from "react";
import chat from "../../styles/chat.module.scss";
import { useAutoScrollbar } from "../../hooks/useAutoScrollbar";
import { useChatTags } from "../../hooks/useChatTags";
import { ICONS, IconCaret, IconDots } from "../icons";
import MoreMenu, { type MoreMenuItem } from "../MoreMenu";
import TagPicker from "./TagPicker";
import MessageScrubber from "./MessageScrubber";
import { tagColorVar, type ChatTag } from "../../data/chatTags";
import type { ChatMessage, ChainEntry } from "./useChatSession";
import { MarkdownText } from "./markdown/MarkdownText";
import { AttachmentCard, UserAttachmentList } from "./markdown/AttachmentCard";
import { createRpcClient } from "../../dsh/client.ts";
import { getModelSelection } from "../../data/modelStore.ts";
import { errorFields, uiLogger } from "../../dsh/log.ts";
import { type MessageSelection } from "./message-selection/useMessageSelection";
import MessageSelectCheckbox from "./message-selection/MessageSelectCheckbox";
import ExecutionBlock from "./turn/ExecutionBlock";
import SummaryDialog from "./SummaryDialog";
import ConfirmDialog from "../ConfirmDialog";
import { useTurns, type TurnStep } from "./turn/useTurns";
import { useThinkingChainEnabled } from "../../data/thinkingChainStore";

const log = uiLogger("dasep-ui.chat-message-meta");

/** 聊天对话历史（受控组件，数据来自 useChatSession 的 DSH 实时流）：
 *  用户消息 = 悬停后在气泡下方靠右显示 时间 + 复制；
 *  AI 消息 = 恒显，头行显示「Dasep」，气泡下方靠左显示
 *    复制/点赞/点踩/收藏/「…」更多（摘要/重新生成/引用回复/翻译/新会话中继续/分享，图标+文字）/时间；
 *    「翻译」= 借模型生成译文，操作条日期右侧出现「翻译中…」/「原文 · 译文」切换（不落库）；复制随当前显示内容复制原文或译文。
 *    「摘要」= 借模型生成要点，弹窗展示并落库到 message_meta.summary（有则秒出）。
 *    （「删除」已整体下线，代码保留在注释中）
 *    图标按钮悬浮时在其上方显示 tip。
 *  根节点带 data-selectable：全局仅此区域（与输入框）允许选中/全选；
 *  未到底部时在历史区下部居中显示「回到底部」箭头。
 *  messages 变化且用户处于近底部时自动滚到底（流式输出体验）；
 *  hasMore 时在消息列表顶部显示「加载更早消息」。 */
export default function ChatHistory({
  messages,
  chain,
  streaming,
  working,
  stopped,
  onLoadChain,
  sessionId,
  status,
  error,
  hasMore,
  loadingMore,
  onLoadMore,
  onRetryOpen,
  // onDelete, // 暂时禁用删除（删除功能整体下线）
  onQuote,
  onNewSession,
  selection,
  metaEpoch,
}: {
  messages: ChatMessage[];
  /** 会话调用链（思考 / 工具调用 / 工具结果 / 临时输出），用于内联执行过程块。 */
  chain: ChainEntry[];
  /** 是否正在流式输出（决定执行过程块展开/折叠）。 */
  streaming: boolean;
  /** 当前是否有正在执行的轮次（提交后 → true，该轮结束 turn/end → false）。 */
  working: boolean;
  /** 最近一轮是否以「用户停止」结束（turn/end 的 reason.kind==='aborted'）；供该轮显示「已停止」。 */
  stopped?: boolean;
  /** 用户展开执行过程块时触发：按需加载历史 chain（snapshot 时不构建）。 */
  onLoadChain?: () => void;
  /** 当前会话 id（消息级元数据 dasep_message_meta 的复合键之一）。 */
  sessionId: string | null;
  /** 会话打开状态：loading / ready / error（对齐 DSH openState）。 */
  status?: "idle" | "loading" | "ready" | "error";
  /** 会话打开失败的中文错误文案。 */
  error?: string | null;
  /** 最近一次提交未产出回复的用户文本（超时后可重试）。 */
  retryableText?: string | null;
  hasMore: boolean;
  loadingMore?: boolean;
  onLoadMore: () => void;
  /** 打开历史失败后重新 follow（重试打开）。 */
  onRetryOpen?: () => void;
  /** 重试最近一次提交（超时后重发同文本）。 */
  onRetryLastMessage?: () => void;
  // onDelete: (id: string) => void; // 暂时禁用删除
  onQuote?: (text: string) => void;
  onNewSession?: () => void;
  /** 消息多选状态（由聊天页持有，多选时隐藏输入框、底部钉动作条）。 */
  selection: MessageSelection;
  /** 元数据刷新计数（父级批量收藏落库后自增）：值变化时各条目重读 dasep_message_meta。 */
  metaEpoch?: number;
}) {
  const sbRef = useAutoScrollbar<HTMLDivElement>();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [showDown, setShowDown] = useState(false);
  // 用户是否处于近底部（用于流式输出时自动跟随；回翻历史时不抢滚动）。
  const nearBottomRef = useRef(true);
  // 本次挂载是否已完成「打开会话 → 定位到底」。key 随 sessionId 变化重挂载，保证每次打开都定位。
  const didInitRef = useRef(false);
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

  const onScroll = useCallback(() => {
    const el = boxRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    setShowDown(dist > 24);
    nearBottomRef.current = dist < 80;
  }, []);

  const setBox = useCallback(
    (el: HTMLDivElement | null) => {
      boxRef.current?.removeEventListener("scroll", onScroll);
      boxRef.current = el;
      if (el) {
        el.addEventListener("scroll", onScroll, { passive: true });
        onScroll();
      }
      sbRef(el);
    },
    [onScroll, sbRef],
  );

  // 把扁平 messages + chain 聚合成轮次（用户提问 → 执行过程 → AI 回复）。
  const turns = useTurns(messages, chain, streaming, working);
  // 「思考执行链」开关：关闭时折叠块只显示最后一次思考，开启时完整展示。
  const thinkingChainEnabled = useThinkingChainEnabled();

  // 消息变化（新消息 / 流式输出）且用户在近底部 → 滚到底；加载更早则保持当前位置。
  useEffect(() => {
    const el = boxRef.current;
    if (!el || !nearBottomRef.current) return;
    el.scrollTo({ top: el.scrollHeight });
  }, [messages]);

  // 打开会话：历史就绪后强制定位到最底部（首次，不受 nearBottom 限制）。
  useEffect(() => {
    if (status !== "ready" || messages.length === 0 || didInitRef.current) return;
    didInitRef.current = true;
    const el = boxRef.current;
    if (el) {
      const go = () => el.scrollTo({ top: el.scrollHeight });
      requestAnimationFrame(go);
      setTimeout(go, 150); // 异步内容（长文本/图片）渲染后再兜底一次
    }
  }, [status, messages.length]);

  const toBottom = () => {
    const el = boxRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  return (
    <div className={chat.zone}>
      <div ref={setBox} className={chat.history} data-selectable>
        <div className={chat.msgList}>
          {hasMore && (
            <div className={chat.loadMore}>
              <button disabled={loadingMore} onClick={onLoadMore}>
                {loadingMore ? "加载中…" : "加载更早消息"}
              </button>
            </div>
          )}
          {turns.map((turn, ti) => (
            <div key={ti} className={chat.turn}>
              {turn.userMsg && (
                <MessageRow
                  msg={turn.userMsg}
                  sessionId={sessionId}
                  metaEpoch={metaEpoch}
                  tagOptions={tagOptions}
                  onQuote={onQuote}
                  onNewSession={onNewSession}
                  // onDelete={onDelete} // 暂时禁用删除
                  onTagsChange={onMsgTags}
                  selectionActive={selection.active}
                  selected={selection.isSelected(turn.userMsg.id)}
                  onToggleSelect={() => selection.toggle(turn.userMsg!.id)}
                  onRequestSelect={(mode) => selection.enterWith(turn.userMsg!.id, mode)}
                />
              )}
              {turn.aiMsg && (
                <MessageRow
                  msg={turn.aiMsg}
                  reasoning={
                    thinkingChainEnabled
                      ? (turn.reasonings[0]?.detail ?? null)
                      : (turn.reasonings[turn.reasonings.length - 1]?.detail ?? null)
                  }
                  extraReasonings={thinkingChainEnabled ? turn.reasonings.slice(1) : []}
                  sessionId={sessionId}
                  tagOptions={tagOptions}
                  onQuote={onQuote}
                  onNewSession={onNewSession}
                  // onDelete={onDelete} // 暂时禁用删除
                  onTagsChange={onMsgTags}
                  selectionActive={selection.active}
                  selected={selection.isSelected(turn.aiMsg.id)}
                  onToggleSelect={() => selection.toggle(turn.aiMsg!.id)}
                  onRequestSelect={(mode) => selection.enterWith(turn.aiMsg!.id, mode)}
                  executionSteps={thinkingChainEnabled ? turn.steps : []}
                  finalAnswer={turn.finalAnswer}
                  active={turn.active}
                  stopped={stopped === true && turn === turns[turns.length - 1]}
                  totalMs={
                    turn.userMsg && turn.aiMsg
                      ? turn.aiMsg.at.getTime() - turn.userMsg.at.getTime()
                      : undefined
                  }
                  onLoadChain={onLoadChain}
                  metaEpoch={metaEpoch}
                />
              )}
            </div>
          ))}
          {status === "loading" && messages.length === 0 && (
            <div className={chat.histState}>加载对话中…</div>
          )}
          {status === "error" && (
            <div className={chat.histState}>
              <span>{error ?? "加载失败"}</span>
              {onRetryOpen && (
                <button onClick={onRetryOpen}>重试</button>
              )}
            </div>
          )}
          {status === "ready" && messages.length === 0 && (
            <div className={chat.histState}>暂无消息，开始你的第一句对话吧</div>
          )}
        </div>
      </div>
      <MessageScrubber
        messages={messages}
        tagsById={tagsById}
        tagOptions={tagOptions}
        containerRef={boxRef}
      />
      {showDown && messages.length > 0 && (
        <button className={chat.downBtn} title="回到底部" onClick={toBottom}>
          <IconCaret />
        </button>
      )}
    </div>
  );
}

function MessageRow({
  msg,
  reasoning,
  extraReasonings,
  sessionId,
  tagOptions,
  onQuote,
  onNewSession,
  onTagsChange,
  selectionActive,
  selected,
  onToggleSelect,
  onRequestSelect,
  executionSteps,
  finalAnswer,
  active,
  stopped,
  totalMs,
  onLoadChain,
  metaEpoch,
}: {
  msg: ChatMessage;
  /** 第一次模型回复的思考过程（来自 useTurns，覆盖 msg.reasoning）。 */
  reasoning?: string | null;
  /** 其余每次模型回复的思考过程，各自一条、与「思考过程」同级。 */
  extraReasonings?: { title: string; detail: string; at: number }[];
  sessionId: string | null;
  tagOptions: readonly ChatTag[];
  onQuote?: (text: string) => void;
  onNewSession?: () => void;
  // onDelete: (id: string) => void; // 暂时禁用删除
  /** 标签变更上报（键=DSH MessageId）：ChatHistory 汇总后供左侧滚动指示条着色。 */
  onTagsChange?: (messageId: string, tags: string[]) => void;
  /** 是否处于多选模式（显示 checkbox）。 */
  selectionActive?: boolean;
  /** 本条是否选中。 */
  selected?: boolean;
  /** 切换本条选中。 */
  onToggleSelect?: () => void;
  /** 点单条动作入口：进入多选并选中本条（替代直接操作）。 */
  onRequestSelect?: (mode: "favorite" | "delete") => void;
  /** 本轮执行过程步骤（仅 AI 消息传入）。 */
  executionSteps?: TurnStep[];
  /** 模型是否正在输出最终答案（非思考/工具阶段；仅 AI 消息传入）。 */
  finalAnswer?: boolean;
  /** 该轮是否正在执行（当前活跃轮次；仅 AI 消息传入）。 */
  active?: boolean;
  /** 该轮是否以「用户停止」结束（仅 AI 消息传入）——操作行显示「已停止」标记。 */
  stopped?: boolean;
  /** 本轮思考+执行共用时（ms）：由外层按「AI 回复时间 - 用户提问时间」传入。 */
  totalMs?: number;
  /** 展开执行过程块时触发：按需加载历史 chain。 */
  onLoadChain?: () => void;
  /** 元数据刷新计数：父级批量收藏落库后自增，触发本条目重读元数据回显收藏态。 */
  metaEpoch?: number;
}) {
  // 流式条目（未定稿）id 为 stream:*：回复未完成时不显示操作按钮。
  const isStreaming = msg.id.startsWith("stream:");
  const rpc = createRpcClient();
  const [copied, setCopied] = useState(false);
  const [vote, setVote] = useState<"up" | "down" | null>(null);
  const [faved, setFaved] = useState(false);
  // 标签：已选 tag id 集合 + 弹出层开关 + 触发按钮（作为弹出层定位锚点）
  const [tags, setTags] = useState<string[]>([]);
  const [tagOpen, setTagOpen] = useState(false);
  const tagBtnRef = useRef<HTMLButtonElement | null>(null);
  // 是否在模型上下文中（默认加入；点击可移除/加入）
  const [inContext, setInContext] = useState(true);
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
  // 「…」菜单：anchor = 鼠标点击位置（菜单显示在其右下），pos = 越界修正后的最终位置
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const wrapRef = useRef<HTMLSpanElement | null>(null);

  // 消息级元数据键（DSH MessageId 定稿后才有；乐观 rpc:* / 流式 stream:* 为 null → 暂不读写）。
  const metaKey =
    sessionId && msg.messageId ? `${sessionId}\u0000${msg.messageId}` : null;
  // 初始化键 = epoch + metaKey：外部（批量收藏）落库后 metaEpoch 自增 → 各条目重读一次元数据。
  const metaInitKey = metaKey ? `${metaEpoch ?? 0}:${metaKey}` : null;
  // 同一初始化键只从 meta 初始化一次：避免流式增补 / 重渲染覆盖用户已改状态。
  const metaInitRef = useRef<Set<string>>(new Set());

  // 挂载 / messageId 定稿 / epoch 变化时，从 dasep_message_meta 拉取初始标签/收藏/上下文。
  useEffect(() => {
    if (!metaInitKey || metaInitRef.current.has(metaInitKey)) return;
    metaInitRef.current.add(metaInitKey);
    let alive = true;
    rpc
      .getMessageMeta(sessionId!, msg.messageId!)
      .then((row) => {
        if (!alive || !row) return;
        const tids = Array.isArray(row.tags) ? row.tags.filter((t): t is string => typeof t === "string") : [];
        setTags(tids);
        if (msg.messageId) onTagsChange?.(msg.messageId, tids);
        setFaved(row.favorite === 1);
        setInContext(row.in_context !== 0);
        // 点赞 / 点踩回显（落库在 liked / disliked 两列，互斥）。
        setVote(row.liked ? "up" : row.disliked ? "down" : null);
        // 摘要回显（落库在 summary 列）。
        setSummary(typeof row.summary === "string" ? row.summary : null);
      })
      .catch((err: unknown) => {
        log.warn("读取消息元数据失败", { op: "read", where: "components/chat/ChatHistory.tsx#MessageRow", fields: errorFields(err, { sessionId, messageId: msg.messageId }) });
      });
    return () => {
      alive = false;
    };
  }, [metaInitKey, rpc, sessionId, msg.messageId, onTagsChange]);

  // 点击弹层外 / Esc 关闭「…」菜单
  useEffect(() => {
    if (!anchor) return;
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setAnchor(null);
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

  // 菜单出现在鼠标右下；贴边越界时翻到鼠标的另一侧
  useEffect(() => {
    if (!anchor) {
      setPos(null);
      return;
    }
    const menu = wrapRef.current?.querySelector("[data-more-menu]");
    if (!menu) return;
    const r = menu.getBoundingClientRect();
    const gap = 10;
    let left = anchor.x + gap;
    let top = anchor.y + gap;
    if (left + r.width > window.innerWidth - 8) left = Math.max(8, anchor.x - r.width - gap);
    if (top + r.height > window.innerHeight - 8) top = Math.max(8, anchor.y - r.height - gap);
    setPos({ x: left, y: top });
  }, [anchor]);

  const copy = () => {
    // 复制「当前显示的那一份」——看译文时复制译文，看原文时复制原文。
    const showingTrans = showTrans && translation !== null ? "translation" : "original";
    const text = showingTrans === "translation" && translation !== null ? translation : msg.text;
    log.info("复制消息", {
      op: "copy",
      where: "components/chat/ChatHistory.tsx#copy",
      fields: { sessionId, messageId: msg.messageId ?? null, length: text.length, source: showingTrans },
    });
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
    log.info(next === "up" ? "点赞" : next === "down" ? "点踩" : "取消评价", {
      op: "vote",
      where: "components/chat/ChatHistory.tsx#onVote",
      fields: { sessionId, messageId: msg.messageId ?? null, vote: next },
    });
    if (metaKey) {
      rpc.setMessageVote(sessionId!, msg.messageId!, next).catch((err: unknown) => {
        log.warn("保存点赞/点踩失败", { op: "vote", where: "components/chat/ChatHistory.tsx#onVote", fields: errorFields(err, { sessionId, messageId: msg.messageId }) });
      });
    }
  };

  // 标签多选：点已选则取消，未选则加入（按 tag id）；持久化到 dasep_message_meta.tags。
  const toggleTag = (id: string) => {
    const next = tags.includes(id) ? tags.filter((x) => x !== id) : [...tags, id];
    setTags(next);
    log.info(`设置标签：${next.length ? next.join(",") : "（清空）"}`, {
      op: "update",
      where: "components/chat/ChatHistory.tsx#toggleTag",
      fields: { sessionId, messageId: msg.messageId ?? null, tags: next },
    });
    if (msg.messageId) onTagsChange?.(msg.messageId, next);
    if (metaKey) {
      rpc
        .setMessageTags(sessionId!, msg.messageId!, next)
        .catch((err: unknown) => {
          log.warn("保存消息标签失败", { op: "update", where: "components/chat/ChatHistory.tsx#toggleTag", fields: errorFields(err, { sessionId, messageId: msg.messageId }) });
        });
    }
  };


  // 模型上下文开关（link：默认加入/灰色，移除=粉色）；持久化到 dasep_message_meta.in_context。
  const toggleContext = () => {
    const next = !inContext;
    setInContext(next);
    log.info(next ? "加入模型上下文" : "从模型上下文移除", {
      op: "update",
      where: "components/chat/ChatHistory.tsx#toggleContext",
      fields: { sessionId, messageId: msg.messageId ?? null, inContext: next },
    });
    if (metaKey) {
      rpc
        .setMessageInContext(sessionId!, msg.messageId!, next)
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
    const src = msg.text.slice(0, 20000);
    log.info("翻译消息", { op: "translate", where: "components/chat/ChatHistory.tsx#translate", fields: { sessionId, messageId: mid, provider: sel.provider, model: sel.model, chars: src.length } });
    setTransLoading(true);
    setShowTrans(true);
    rpc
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
    const src = msg.text.slice(0, 20000);
    log.info("生成摘要", { op: "summarize", where: "components/chat/ChatHistory.tsx#summarize", fields: { sessionId, messageId: mid, provider: sel.provider, model: sel.model, chars: src.length, force } });
    setSumLoading(true);
    rpc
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

  if (msg.role === "user") {
    return (
      <div className={chat.me} data-mid={msg.id}>
        <div className={chat.col}>
          <div className={chat.bubble}>{renderText(msg.text)}</div>
          <UserAttachmentList attachments={msg.attachments} />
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
                <button
                  className={inContext ? chat.act : `${chat.act} ${chat.removed}`}
                  data-tip={inContext ? "从模型上下文中移除" : "加入模型上下文"}
                  aria-label={inContext ? "从模型上下文中移除" : "加入模型上下文"}
                  onClick={toggleContext}
                >
                  {ICONS[inContext ? "link" : "linkoff"]}
                </button>
                {tagButton(tagBtnRef)}
                {/* 暂时禁用删除入口（删除功能整体下线）
                <button
                  className={chat.act}
                  data-tip="删除"
                  aria-label="删除"
                  style={{ marginLeft: "auto" }}
                  onClick={() => onRequestSelect?.("delete")}
                >
                  {ICONS["trash"]}
                </button>
                */}
              </>
            )}
          </div>
          {selectionActive && (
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
      </div>
    );
  }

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
    {
      key: "regenerate",
      label: "重新生成",
      icon: ICONS["refresh"],
      onClick: () => {
        setAnchor(null);
        log.info("点击重新生成", {
          op: "regenerate",
          where: "components/chat/ChatHistory.tsx#menu",
          fields: { sessionId, messageId: msg.messageId ?? null },
        });
        setConfirmRegen(true);
      },
    },
    {
      key: "quote",
      label: "引用回复",
      icon: ICONS["reply"],
      onClick: () => {
        setAnchor(null);
        log.info("引用回复", {
          op: "quote",
          where: "components/chat/ChatHistory.tsx#menu",
          fields: { sessionId, messageId: msg.messageId ?? null },
        });
        onQuote?.(msg.text);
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
      onClick: () => {
        setAnchor(null);
        log.info("新会话中继续", {
          op: "newSession",
          where: "components/chat/ChatHistory.tsx#menu",
          fields: { sessionId, messageId: msg.messageId ?? null },
        });
        onNewSession?.();
      },
    },
    {
      key: "share",
      label: "分享",
      icon: ICONS["share"],
      onClick: () => {
        setAnchor(null);
        log.info("点击分享（暂未实现）", {
          op: "share",
          where: "components/chat/ChatHistory.tsx#menu",
          fields: { sessionId, messageId: msg.messageId ?? null },
        });
        share();
      },
    },
    /* 暂时禁用删除入口（删除功能整体下线）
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
    */
  ];

  return (
    <div className={chat.he} data-mid={msg.id}>
      {selectionActive && (
        <div className={chat.heSelect}>
          <MessageSelectCheckbox checked={!!selected} onToggle={() => onToggleSelect?.()} />
        </div>
      )}
      <div className={chat.col}>
        <ExecutionBlock
          reasoning={reasoning ?? msg.reasoning}
          extraReasonings={extraReasonings ?? []}
          steps={executionSteps ?? []}
          finalAnswer={finalAnswer ?? false}
          active={active ?? false}
          totalMs={totalMs}
          onExpand={onLoadChain}
        />
        <div className={chat.bubble}>{renderText(showTrans && translation !== null ? translation : msg.text)}</div>
        <AttachmentCard attachments={msg.attachments} />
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
              {!selectionActive && (
                <>
                  {tagButton(tagBtnRef)}
                  <button
                    className={chat.act}
                    data-tip={inContext ? "从模型上下文中移除" : "加入模型上下文"}
                    aria-label={inContext ? "从模型上下文中移除" : "加入模型上下文"}
                    onClick={toggleContext}
                  >
                    {ICONS[inContext ? "link" : "linkoff"]}
                  </button>
                  {iconBtn("copy", copied ? "已复制" : "复制", copy)}
                  {iconBtn("like", vote === "up" ? "取消点赞" : "点赞", () => onVote("up"), vote === "up")}
                  {iconBtn(
                    "dislike",
                    vote === "down" ? "取消点踩" : "点踩",
                    () => onVote("down"),
                    vote === "down",
                  )}
                  {iconBtn("bookmark", faved ? "取消收藏" : "收藏", () => onRequestSelect?.("favorite"), faved)}
                  <span className={chat.moreWrap} ref={wrapRef}>
                    <button
                      className={chat.act}
                      data-tip="更多操作"
                      aria-label="更多操作"
                      onClick={(e) =>
                        anchor ? setAnchor(null) : setAnchor({ x: e.clientX, y: e.clientY })
                      }
                    >
                      <IconDots />
                    </button>
                    {anchor && (
                      <MoreMenu
                        items={menuItems}
                        style={{
                          position: "fixed",
                          right: "auto",
                          bottom: "auto",
                          width: "max-content",
                          left: pos ? pos.x : anchor.x + 10,
                          top: pos ? pos.y : anchor.y + 10,
                        }}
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
          <TagPicker
            anchor={tagBtnRef.current}
            options={tagOptions}
            value={tags}
            onChange={toggleTag}
            onClose={() => setTagOpen(false)}
          />
        )}
        {sumOpen && (
          <SummaryDialog
            loading={sumLoading}
            text={summary}
            cached={sumCached}
            onRegenerate={() => doSummarize(true)}
            onClose={() => setSumOpen(false)}
          />
        )}
        {confirmRegen && (
          <ConfirmDialog
            title="重新生成"
            description="将重新生成这条回复，当前内容会被覆盖。确定继续？"
            confirmText="重新生成"
            danger
            onConfirm={() => {
              setConfirmRegen(false);
              regenerate();
            }}
            onCancel={() => setConfirmRegen(false)}
          />
        )}
      </div>
    </div>
  );
}

const regenerate = () => {};
const share = () => {};

const fmtTime = (d: Date) =>
  `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes(),
  ).padStart(2, "0")}`;

const renderText = (text: string): ReactNode =>
  text ? <MarkdownText text={text} /> : null;
