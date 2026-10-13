import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import shell from "../styles/layout.module.scss";
import chat from "../styles/chat.module.scss";
import Composer from "../components/chat/Composer";
import ChatHistory from "../components/chat/ChatHistory";
import ChainLog from "../components/chat/ChainLog";
import { ChatDropZone } from "../components/chat/ChatDropZone";
import { ComposerAttachments } from "../components/chat/ComposerAttachments";
import { useChatSession } from "../components/chat/useChatSession";
import { encodeQuote, type QuoteRef } from "../components/chat/quoteCodec";
import SessionTitleBar from "../components/chat/SessionTitleBar";
import { useChatAttachments } from "../hooks/useChatAttachments";
import { useMessageSelection, type SelectionMode } from "../components/chat/message-selection/useMessageSelection";
import MessageSelectionBar from "../components/chat/message-selection/MessageSelectionBar";
import PermissionAskBar from "../components/chat/PermissionAskBar";
import { toast } from "../data/toastStore";
import { useModelChainEnabled } from "../data/modelChainStore";
import { refreshSessionList } from "../data/sessionListStore";
import { createRpcClient } from "../dsh/client.ts";
import type { MessageMetaRow } from "dasep-common";
import { errorFields, uiLogger } from "../dsh/log";

const log = uiLogger("dasep-ui.chat-view");

/** 引用条的预览文案：压掉换行（横条只有一行），超长交给 CSS 省略号。 */
function quotePreview(q: QuoteRef): string {
  const one = q.text.replace(/\s+/g, " ").trim();
  return (q.seq === null ? "" : "上文第 " + q.seq + " 条 · ") + one;
}

/** 聊天页面：顶部 tab（聊天 | 调用链）；聊天视图为历史 + Composer，调用链视图为模型调用记录 */
export default function Chat({
  sessionId,
  onOpenSettings,
  onSessionChange,
}: {
  sessionId: string | null;
  onOpenSettings: (page?: string) => void;
  /**
   * 当前会话变化上报（消息级「新会话中继续」fork / 会话内新建等 Chat 内部切换）：
   * App 用它同步 `session`，使侧栏高亮（currentSessionId）与右侧一致。
   */
  onSessionChange?: (sessionId: string | null) => void;
}) {
  const [text, setText] = useState("");
  const [quote, setQuote] = useState<QuoteRef | null>(null);
  // 引用条「定位」请求：token 自增一次触发 ChatHistory 滚到被引用的原消息。
  const [quoteJump, setQuoteJump] = useState<
    { seq: number | null; messageId: string | null; token: number } | undefined
  >();
  // 顶部视图切换：聊天 | 调用链
  const [view, setView] = useState<"chat" | "chain">("chat");
  // 进入聊天视图计数：作为 ChatHistory key 一部分，每次切回聊天都重挂并定位到底。
  const [enterTick, setEnterTick] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // 聊天发送前的附件暂存（拖拽/选择进来）；全部状态与上传逻辑收敛在 hook 内。
  const attachments = useChatAttachments();
  // 附件横条实测高度（由 ComposerAttachments.onHeight 上报）：横条悬浮、不占输入框高度，
  // 故把它下发给页面根（--attach-rail-h），让下方「回到底部」按钮同步上移，不被横条压住。
  const [railH, setRailH] = useState(0);
  const hasAttach = attachments.items.length > 0;
  const session = useChatSession(sessionId, {
    attachmentParts: attachments.serialize,
    onAttachmentsConsumed: attachments.clear,
  });
  // 本会话执行结束（working 落回 false）→ 延迟刷新一次侧栏会话列表，作用有两个：
  //  ① 让侧栏「正在执行」转圈及时收掉（不必等下一次轮询 / 窗口 focus）；
  //  ② 把本会话的**已读水位**推进到最终 updatedAt —— 否则「跑完刚看完就切走」会因水位
  //     停在轮次中途而被误标成未读（绿点）。延迟 500ms 是等 DSH 把 updatedAt 落盘。
  const sessionWorking = session.working;
  const activeSessionId = session.sessionId;
  useEffect(() => {
    if (sessionWorking || !activeSessionId) return;
    const t = window.setTimeout(() => void refreshSessionList(), 500);
    return () => window.clearTimeout(t);
  }, [sessionWorking, activeSessionId]);
  // 当前会话变化 → 上报 App（消息级 fork/会话内新建只改内部 activeId，
  // App 的 session 不同步则侧栏高亮停留原会话）。去重：仅值变化时上报。
  const reportedSessionRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!onSessionChange) return;
    if (reportedSessionRef.current === session.sessionId) return;
    reportedSessionRef.current = session.sessionId;
    onSessionChange(session.sessionId);
  }, [session.sessionId, onSessionChange]);
  // 消息元数据刷新计数：批量收藏/取消收藏落库后自增一次，让会话级元数据缓存重读（回显收藏态）。
  const [metaEpoch, setMetaEpoch] = useState(0);
  const rpc = useMemo(() => createRpcClient(), []);

  // 当前会话**全部**消息元数据缓存（dasep_message_meta，键 = DSH MessageId）：
  // 打开会话 / metaEpoch 变化时一次性整批拉取。供消息级回显（MessageRow 按 messageId 查）、
  // 多选收藏/取消收藏的模式过滤（按 favorite 判定）、以及后续「会话内消息列表/收藏列表」展示。
  // 页面切走（本组件卸载）即整体清理，不跨会话复用。
  const [metaRows, setMetaRows] = useState<ReadonlyMap<string, MessageMetaRow> | null>(null);
  // 写操作（收藏/标签/点赞/上下文/清摘要）落库成功后回调：合并进缓存，保持单条数据新鲜。
  const onMetaRowUpdated = useCallback((row: MessageMetaRow) => {
    setMetaRows((prev) => {
      if (!prev) return prev;
      const cur = prev.get(row.message_id);
      if (cur && cur.version === row.version) return prev;
      const next = new Map(prev);
      next.set(row.message_id, row);
      return next;
    });
  }, []);
  useEffect(() => {
    const sid = session.sessionId;
    if (!sid) {
      setMetaRows(null);
      return;
    }
    let alive = true;
    rpc
      .listMessageMetaBySession(sid)
      .then((rows) => {
        if (!alive) return;
        setMetaRows(new Map(rows.map((r) => [r.message_id, r])));
      })
      .catch((err: unknown) => {
        log.warn("读取会话消息元数据失败", {
          op: "read",
          where: "pages/Chat.tsx#metaRows",
          fields: errorFields(err, { sessionId: sid }),
        });
      });
    return () => {
      alive = false;
    };
  }, [rpc, session.sessionId, metaEpoch]);

  // 多选配对资格：favorite 模式只允许未收藏消息参与、unfavorite 只允许已收藏消息参与
  // （checkbox 过滤与连带配对过滤共用同一判定 → 「未收藏的没有 checkbox，反之亦然」）。
  const pairEligible = useCallback(
    (id: string, mode: SelectionMode): boolean => {
      if (mode !== "favorite" && mode !== "unfavorite") return true;
      // 缓存未就绪（首拉中/失败）：保守放行，避免入口消息被过滤成空选（批量动作本身幂等）。
      if (!metaRows) return true;
      const m = session.messages.find((x) => x.id === id);
      const faved = m?.messageId ? (metaRows.get(m.messageId)?.favorite === 1) : false;
      return mode === "favorite" ? !faved : faved;
    },
    [session.messages, metaRows],
  );
  // 消息多选（收藏/删除批量动作）：选中状态提到本层，便于多选时隐藏输入框、底部钉动作条。
  const selection = useMessageSelection(session.messages, { pairEligible });
  // 模型调用链开关（默认关闭）：关闭时不显示「调用链」tab。
  const chainEnabled = useModelChainEnabled();

  // 会话错误 → 居中上方提示层（5 秒自动消失）。去重：同一条错误只弹一次。
  const lastErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (session.error && session.error !== lastErrorRef.current) {
      toast(session.error, { kind: "error" });
    }
    lastErrorRef.current = session.error;
  }, [session.error]);

  const pickQuick = (value: string) => {
    setText(value);
    inputRef.current?.focus();
  };

  // 引用回复：把该条消息作为下一条提问的引用上下文 —— 先在上边框的引用条里展示，
  // 发送时由 encodeQuote 编码成 <quote> 文本块随正文一起提交（DSH 只接受 text 片，
  // 且被引用内容已在会话历史里 → 只带定位 + 有界摘录，见 components/chat/quoteCodec.ts）。
  // useCallback 稳定引用：消息组件 React.memo 靠它避免流式时全量重渲染。
  const onQuote = useCallback((q: QuoteRef) => {
    setQuote(q);
    inputRef.current?.focus();
  }, []);

  /**
   * 重新生成：把该轮的用户提问原样重新提交一次。
   *
   * DSH 的 `session/prompt` 只能**追加**（没有「替换 / 删除某条回复」的接口），
   * 所以做法是「软替换」：由 ChatHistory 先把旧轮（提问 + 旧回复）标记为隐藏，
   * 再把同一提问重新提交，新回复追加在末尾——旧轮被隐藏后，视觉上就是原地替换。
   *
   * 返回 submit 结果：false = 未能提交（此时调用方**不要**隐藏旧轮，避免「点了变成空白」）。
   */
  const onRegenerate = async (value: string): Promise<boolean> => {
    const trimmed = value.trim();
    if (!trimmed) return false;
    log.info("重新生成回复", {
      op: "regenerate",
      where: "pages/Chat.tsx#regenerate",
      fields: { sessionId: session.sessionId, chars: trimmed.length },
    });
    return session.submit(trimmed);
  };

  // 稳定回调（消息组件 memo 依赖）：方法本身是 useCallback，按引用取依赖即可。
  const handleLoadChain = useCallback(() => {
    void session.loadChain();
  }, [session.loadChain]);
  const handleNewSession = useCallback((opts?: { fromSeq?: number; atSeq?: number }) => {
    void session.createNewSession(opts);
  }, [session.createNewSession]);

  const switchView = (next: "chat" | "chain") => {
    setView(next);
    if (next === "chat") setEnterTick((t) => t + 1);
    log.info(next === "chat" ? "切换到聊天视图" : "切换到调用链视图", {
      op: "switch",
      where: "pages/Chat.tsx#switchView",
      fields: { view: next, sessionId: session.sessionId },
    });
  };

  /**
   * 批量收藏 / 批量取消收藏：把当前多选集合里**已落库**的消息整体写成
   * dasep_message_meta.favorite = favorite（true=收藏，false=取消收藏）。
   *
   * 未定稿的乐观条目（`rpc:*` / `stream:*`，messageId 为 null）无处可写，跳过；
   * 一条都没得写时提示并退出多选。写入完成后自增 metaEpoch，让历史区重读元数据回显收藏态
   * （并刷新会话级元数据缓存 metaRows）。
   */
  const bulkFavorite = useCallback(
    (favorite: boolean) => {
      const sid = session.sessionId;
      const ids = selection.selectedIds;
      const targets = session.messages
        .filter((m) => ids.has(m.id) && m.messageId)
        .map((m) => m.messageId as string);
      const verb = favorite ? "收藏" : "取消收藏";
      log.info(`批量${verb}对话`, {
        op: favorite ? "favorite" : "unfavorite",
        where: "pages/Chat.tsx#bulkFavorite",
        fields: { sessionId: sid, count: selection.count, targets: targets.length },
      });
      if (!sid || targets.length === 0) {
        toast(favorite ? "这些消息还没落库，暂时无法收藏" : "这些消息还没落库，暂时无法取消收藏", { kind: "error" });
        selection.clear();
        return;
      }
      void Promise.all(targets.map((mid) => rpc.setMessageFavorite(sid, mid, favorite)))
        .then(() => {
          setMetaEpoch((e) => e + 1);
          toast(`已${verb} ${targets.length} 条对话`, { kind: "success" });
        })
        .catch((err: unknown) => {
          log.warn(`批量${verb}失败`, {
            op: favorite ? "favorite" : "unfavorite",
            where: "pages/Chat.tsx#bulkFavorite",
            fields: errorFields(err, { sessionId: sid, targets: targets.length }),
          });
          toast(`${verb}失败，请重试`, { kind: "error" });
        });
      selection.clear();
    },
    [rpc, selection, session.messages, session.sessionId],
  );

  return (
    <ChatDropZone
      className={`${shell.page} ${chat.page}`}
      // 两个信息下发给页面根：横条实测高度（布局变量）与「是否有附件」（供 CSS 连体样式）。
      style={{ "--attach-rail-h": `${railH}px` } as CSSProperties}
      dataAttach={hasAttach}
      onAddFiles={attachments.addFiles}
    >
      <SessionTitleBar sessionId={session.sessionId} />
      {chainEnabled && (
        <div className={chat.tabs}>
          <button
            className={view === "chat" ? `${chat.tab} ${chat.tabActive}` : chat.tab}
            onClick={() => switchView("chat")}
          >
            聊天
          </button>
          <button
            className={view === "chain" ? `${chat.tab} ${chat.tabActive}` : chat.tab}
            onClick={() => switchView("chain")}
          >
            调用链
          </button>
        </div>
      )}
      {chainEnabled && view === "chain" ? (
        <ChainLog chain={session.chain} />
      ) : (
        <ChatHistory
          key={`${session.sessionId ?? "new"}-${enterTick}`}
          messages={session.messages}
          chain={session.chain}
          streaming={session.streaming}
          working={session.working}
          stopped={session.stopped}
          onLoadChain={handleLoadChain}
          sessionId={session.sessionId}
          status={session.status}
          error={session.error}
          retryableText={session.retryableText}
          hasMore={session.hasMore}
          loadingMore={session.loadingMore}
          onLoadMore={() => {
            void session.loadMore();
          }}
          onRetryOpen={() => session.retryOpen()}
          onRetryLastMessage={() => {
            void session.retryLastMessage();
          }}
          // onDelete={(id) => session.removeMessage(id)} // 暂时禁用删除
          onQuote={onQuote}
          jumpTo={quoteJump}
          // 消费制：跳转触发一次后立刻清掉，避免切会话重挂时用旧 token 再跳一次
          //（旧会话的 seq 在新会话里必然找不到 → 弹「不在当前视图里」假报错）。
          onJumpConsumed={() => setQuoteJump(undefined)}
          onNewSession={handleNewSession}
          selection={selection}
          metaEpoch={metaEpoch}
          metaRows={metaRows}
          onMetaRowUpdated={onMetaRowUpdated}
          onRegenerate={onRegenerate}
        />
      )}
      {!selection.active && (
        // 输入框区域：定位容器。待发送附件栏「悬浮」在其上沿之外（不占输入框高度、
        // 盖在引用条之上），故附件栏是 .composerWrap 的绝对定位子节点，而非塞进 .composer 内。
        <div className={chat.composerWrap}>
          <ComposerAttachments
            items={attachments.items}
            onRemove={attachments.remove}
            onHeight={setRailH}
          />
          <Composer
            text={text}
            onText={setText}
            inputRef={inputRef}
            onPickQuick={pickQuick}
            hideQuickbar
            onOpenSettings={onOpenSettings}
            sessionId={session.sessionId}
            busy={session.streaming || session.working}
            onStop={session.cancel}
            onSend={(t) => {
              const body = t.trim();
              if (!body) return;
              // 引用块与正文一起提交；发完即清引用，否则引用条会残留到下一次提问。
              const payload = quote ? encodeQuote(quote, body) : body;
              setQuote(null);
              log.info(quote ? "发送（带引用）" : "发送", {
                op: "send",
                where: "pages/Chat.tsx#send",
                fields: {
                  sessionId: session.sessionId,
                  quoteSeq: quote?.seq ?? null,
                  chars: payload.length,
                },
              });
              void session.submit(payload);
            }}
            quote={
              quote
                ? {
                    text: quotePreview(quote),
                    onClose: () => setQuote(null),
                    // 点引用条 → 定位回被引用的原消息（不取消引用）。
                    onJump:
                      quote.seq === null
                        ? undefined
                        : () => {
                            log.info("引用条定位", {
                              op: "quote",
                              where: "pages/Chat.tsx#quoteJump",
                              fields: { sessionId: session.sessionId, seq: quote.seq },
                            });
                            setQuoteJump({
                              seq: quote.seq,
                              messageId: quote.messageId,
                              token: Date.now(),
                            });
                          },
                  }
                : undefined
            }
            onAddFiles={attachments.addFiles}
          />
        </div>
      )}
      {!selection.active && (
        // 只读档授权弹出层：输入框正下方、免责声明上方（独立条，不写入消息列表、不污染上下文）。
        <PermissionAskBar rpc={rpc} sessionId={session.sessionId} />
      )}
      {!selection.active && <div className={chat.disclaimer}>内容由 AI 生成，请核实重要信息</div>}
      {selection.active && (
        <MessageSelectionBar
          count={selection.count}
          onClose={selection.clear}
          actions={[
            ...(selection.mode === "favorite"
              ? [
                  {
                    key: "favorite",
                    label: "收藏对话",
                    icon: "bookmark",
                    favorite: true,
                    onClick: () => bulkFavorite(true),
                  },
                ]
              : []),
            ...(selection.mode === "unfavorite"
              ? [
                  {
                    key: "unfavorite",
                    label: "取消收藏",
                    icon: "bookmark",
                    onClick: () => bulkFavorite(false),
                  },
                ]
              : []),
            /* 暂时禁用删除入口（删除功能整体下线）
            ...(selection.mode === "delete"
              ? [
                  {
                    key: "delete",
                    label: "删除对话",
                    icon: "trash",
                    danger: true,
                    onClick: () => {
                      log.info("批量删除（暂未实现）", { op: "delete", where: "pages/Chat.tsx", fields: { count: selection.count } });
                      selection.clear();
                    },
                  },
                ]
              : []),
            */
          ]}
        />
      )}
    </ChatDropZone>
  );
}
