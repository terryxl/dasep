import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import shell from "../styles/layout.module.scss";
import chat from "../styles/chat.module.scss";
import Composer from "../components/chat/Composer";
import ChatHistory from "../components/chat/ChatHistory";
// 调用链视图懒加载：默认聊天视图用不到，独立 chunk（P1 性能优化）。
const ChainLog = lazy(() => import("../components/chat/ChainLog"));
import { ChatDropZone } from "../components/chat/ChatDropZone";
import { ComposerAttachments } from "../components/chat/ComposerAttachments";
import { useChatSession } from "../components/chat/useChatSession";
import { encodeQuote, quoteDisplayLabel, type QuoteRef } from "../components/chat/quoteCodec";
// 输入框 `#表单名` 的表单引用：提交前编码成 `<mcp>` 块（DSH 只接受 text 片，见 formRef.ts）。
import { encodeFormRefs } from "../components/chat/formRef";
// `@` 引用工作区文件：发送时把文件名 chip 对应的**绝对路径**拼成 `@路径` 交给模型
// （拼法见 composeFileRefs：含空白的路径按官方 grammar 写成 `@"…"`）。
import { composeFileRefs } from "../components/chat/at-menu.model";
// 「引用提问」跨页交接（全域数映 → 新建会话）：表单名进输入框 / 选中行进引用条。
import { consumeQuoteAsk, quoteAskLabel, quoteAskText, useQuoteAskRequest } from "../store/quoteAsk";
// 外部引用卡「回到数据源头」：登记定位载荷（换页由 App 的 onOpenReflect 负责）
import { locateRequestOf, requestReflectLocate } from "../store/reflectLocate";
// 「引用提问」落进输入框的是 `#表单名`：先把「标题 → 引用元数据」登记表预热好（与 `#` 弹层同一个 loader），
// 否则标签画不出来、发送时也不会编码成 `<mcp>`。
import { ensureFormRefs } from "../hooks/useBusinessForms";
import SessionTitleBar from "../components/chat/SessionTitleBar";
import { useChatAttachments } from "../hooks/useChatAttachments";
import { useMessageSelection, type SelectionMode } from "../components/chat/message-selection/useMessageSelection";
import MessageSelectionBar from "../components/chat/message-selection/MessageSelectionBar";
import PermissionAskBar from "../components/chat/PermissionAskBar";
import ConfirmDialog from "../components/ConfirmDialog";
import { toast } from "../store/toastStore";
import { useModelChainEnabled } from "../store/modelChainStore";
import { refreshSessionList } from "../store/sessionListStore";
import { createRpcClient } from "../services/client.ts";
import { setApprovalRpc } from "../store/approvalPendingStore";
// T10：任务中心「重跑」交接过来的待填文本（一次性通道，见 store/taskRerun.ts）。
import { consumeRerun, useRerunRequest } from "../store/taskRerun.ts";
import type { MessageMetaRow } from "dasep-common";
import { errorFields, uiLogger } from "../services/log";

const log = uiLogger("dasep-ui.chat-view");

/**
 * 引用条的预览文案：压掉换行（横条只有一行），超长交给 CSS 省略号。
 *
 * 两种来源抬头不同：本会话历史给「上文第 N 条」；外部引用（全域数映带过来的选中行）
 * 给来源名 —— 它没有 seq，写「上文」会误导。
 */
function quotePreview(q: QuoteRef): string {
  const one = q.text.replace(/\s+/g, " ").trim();
  if (q.from === "external") {
    return (q.sourceLabel ? quoteDisplayLabel(q.sourceLabel) + " · " : "") + one;
  }
  return (q.seq === null ? "" : "上文第 " + q.seq + " 条 · ") + one;
}

/** 聊天页面：顶部 tab（聊天 | 调用链）；聊天视图为历史 + Composer，调用链视图为模型调用记录 */
export default function Chat({
  sessionId,
  onOpenSettings,
  onSessionChange,
  onOpenReflect,
}: {
  sessionId: string | null;
  onOpenSettings: (page?: string) => void;
  /**
   * 当前会话变化上报（消息级「新会话中继续」fork / 会话内新建等 Chat 内部切换）：
   * App 用它同步 `session`，使侧栏高亮（currentSessionId）与右侧一致。
   */
  onSessionChange?: (sessionId: string | null) => void;
  /**
   * 切到「全域数映」页（外部引用卡「回到数据源头」用）。
   * 定位载荷不走 props —— 先登记到 `store/reflectLocate` 再调本方法（同 quoteAsk 的分工）。
   */
  onOpenReflect?: () => void;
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
  // 「批量删除」二次确认（删除不可撤销，先弹确认框）。
  const [confirmDelete, setConfirmDelete] = useState(false);
  const rpc = useMemo(() => createRpcClient(), []);
  // C / 审批锚回工具卡：把 RPC 注入共享 approvalPendingStore，供 ToolCard 卡片内「允许/禁止」按钮发起授权回应。
  useEffect(() => {
    setApprovalRpc(rpc);
  }, [rpc]);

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
        log.warn("拉取会话元数据失败", {
          op: "list",
          where: "pages/Chat.tsx#metaReload",
          fields: errorFields(err, { sessionId: session.sessionId }),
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

  // 会话错误 → 页面上方全局提示（5 秒后自动消失；用户也可点 ✕ 手动关）。去重：同一条错误只弹一次。
  // errorKind 区分提示类型：max-tokens（输出被截断，非失败）用 info 黄，其余错误用 error 红。
  const lastErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (session.error && session.error !== lastErrorRef.current) {
      toast(session.error, {
        kind: session.errorKind === "max-tokens" ? "info" : "error",
        duration: 5000,
      });
    }
    lastErrorRef.current = session.error;
  }, [session.error, session.errorKind]);

  const pickQuick = (value: string) => {
    setText(value);
    inputRef.current?.focus();
  };

  /**
   * T10：任务中心点「重跑」后把请求交接过来 —— **切到该会话 + 填进输入框 + 聚焦**。
   *
   * ⚠️ 刻意**不自动发送**：重跑会消耗 token，且可能重复副作用（T7 的幂等键在工具层，
   * job 层判不了），所以由用户过目/修改后自己回车 —— 见 store/taskRerun.ts 文件头。
   * 若交接的目标不是当前会话（App 正在切），本 effect 静默跳过，等 sessionId 到位再消费。
   */
  const pendingRerun = useRerunRequest();
  useEffect(() => {
    if (pendingRerun === null || sessionId === null) return;
    if (pendingRerun.sessionId !== sessionId) return;
    setText(pendingRerun.text);
    inputRef.current?.focus();
    consumeRerun();
  }, [pendingRerun, sessionId]);

  /**
   * 「引用提问」交接（全域数映 → 本页）：按载荷 `kind` 分流到**两个不同的落点** ——
   *  - `form`（左栏业务叶子）→ **输入框**：落 `#表单名` 一枚标签，用户接着写问题；
   *  - `records`（右栏勾选行）→ **引用条**：与消息「引用回复」同一条 UI（`quote` state），
   *    发送时由 `encodeQuote` 以 `from="external"` 编码，随正文一起提交。
   *
   * 与 T10 重跑（store/taskRerun.ts）同取舍：**只预置、不自动发送** —— 交接过来的只是
   * 「引用了什么」，提问本身还得人来写。消费一次即清，避免切页回来重复灌。
   */
  const pendingQuoteAsk = useQuoteAskRequest();
  useEffect(() => {
    if (pendingQuoteAsk === null) return;
    if (pendingQuoteAsk.kind === "form") {
      const nextText = quoteAskText(pendingQuoteAsk);
      // 先消费：下面要等登记表就绪（异步），不先清掉的话 `pendingQuoteAsk` 变 null 会重跑本 effect。
      consumeQuoteAsk();
      // 登记表就绪后再落文本：`#表单名` 要按登记表才能画成标签 / 发送时编码成 `<mcp>`。
      // 通常这里已经缓存命中（用户刚在全域数映页待过），实际是同一个 microtask 内完成；
      // 万一加载失败也照常落普通文本 —— 退化成「用户手打了一个 #」，不挡提问。
      void ensureFormRefs()
        .catch(() => undefined)
        .then(() => {
          setText(nextText);
          inputRef.current?.focus();
        });
      return;
    }
    setQuote({
      // 外部引用：没有 messageId / seq，也不属于「你的提问 / 模型回复」——
      // 抬头走 sourceLabel（见 ChatHistory 的引用卡片与 Composer 的引用条）；
      // 结构化定位（业务系统 / 类别 / 模块 / 表单 / 主键 ids）随 ref.data 编码进 <quote data>。
      messageId: null,
      seq: null,
      role: "ai",
      from: "external",
      sourceLabel: quoteAskLabel(pendingQuoteAsk),
      text: quoteAskText(pendingQuoteAsk),
      data: pendingQuoteAsk.ref.data,
    });
    inputRef.current?.focus();
    consumeQuoteAsk();
  }, [pendingQuoteAsk]);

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
    // 关键流程日志（提交重生成；失败排查用）
    log.info("重新生成回复", {
      op: "regenerate",
      where: "pages/Chat.tsx#onRegenerate",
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

  /**
   * 批量删除消息：调 host/dasep-message-delete 桥（channel=dasep-message）把当前多选
   * 集合里**已落库**的消息按官方 surface replace 协议从**模型上下文**移除
   * （compaction/prune 影子定价 + 空 system/message 替换；DSH 日志追加式保留原文）。
   *
   * 视图移除**不需要**这里动手：useChatSession#applyEvent 已原生处理 surfaceOp=replace
   * （为 compaction 折叠前缀而建），收到替换事件即把 seq∈[startSeq,endSeq] 的消息从视图
   * 移除，替换事件本身（空 system/message）不渲染气泡——重开 / 切回会话同样生效。
   *
   * 未定稿的乐观条目（`rpc:*` / `stream:*`，messageId 为 null）无处可删，跳过；
   * 一条都没得删时提示并退出多选。交互入口见 ChatHistory（单条「删除」→ 多选
   * delete 模式），本函数仅负责调 RPC + 提示。
   */
  const bulkDelete = useCallback(() => {
    const sid = session.sessionId;
    const ids = selection.selectedIds;
    const targets = session.messages
      .filter((m) => ids.has(m.id) && m.messageId)
      .map((m) => m.messageId as string);
    if (!sid || targets.length === 0) {
      toast("这些消息还没落库，暂时无法删除", { kind: "error" });
      selection.clear();
      return;
    }
    rpc
      .removeMessages(sid, targets)
      .then(({ removed, missing }) => {
        const skipped = missing.length;
        if (removed > 0) {
          toast(
            skipped > 0 ? `已删除 ${removed} 条对话（${skipped} 条已不在会话中）` : `已删除 ${removed} 条对话`,
            { kind: "success" },
          );
        } else if (skipped > 0) {
          // 全部 missing：目标本就已删除 / 不在 surface（幂等），不报错。
          toast(`这 ${skipped} 条对话已不在会话中`, { kind: "success" });
        } else {
          toast("没有可删除的对话", { kind: "error" });
        }
      })
      .catch((err: unknown) => {
        log.warn("批量删除失败", {
          op: "delete",
          where: "pages/Chat.tsx#bulkDelete",
          fields: errorFields(err, { sessionId: sid, targets: targets.length }),
        });
        const msg = err instanceof Error ? err.message : "";
        toast(
          msg && /会话未在运行中|SESSION_NOT_FOUND/.test(msg)
            ? "会话已关闭，请重新打开后再删除"
            : "删除失败，请重试",
          { kind: "error" },
        );
      });
    selection.clear();
  }, [rpc, selection, session.messages, session.sessionId]);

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
        <Suspense fallback={null}>
          <ChainLog chain={session.chain} />
        </Suspense>
      ) : (
        <ChatHistory
          key={`${session.sessionId ?? "new"}-${enterTick}`}
          messages={session.messages}
          chain={session.chain}
          events={session.events}
          streaming={session.streaming}
          working={session.working}
          stopped={session.stopped}
          hardStopped={session.hardStopped}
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
          // 外部引用卡（全域数映带过来的选中行）→ 回数据源头定位：先登记载荷再换页
          //（换页由 App 的 onOpenReflect 负责，见 store/reflectLocate.ts 的分工）
          onLocateReflect={(data) => {
            // 没有换页能力（宿主没给 onOpenReflect）就什么也别登记，免得留下一个永不过期的载荷
            if (onOpenReflect === undefined) return;
            const req = locateRequestOf(data);
            if (req === null) return;
            requestReflectLocate(req);
            onOpenReflect();
          }}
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
            askBar={
              <>
                {/* T5 并发闸门：排队中显示位次 + 取消入口（「排队」不是拒绝，空出槽位即自动发送）。 */}
                {session.gateQueue ? (
                  <div className={chat.queueBar}>
                    <span className={chat.queueSpinner} aria-hidden />
                    <span className={chat.queueText}>
                      排队中 · 前面还有 {session.gateQueue.position} 个任务在跑（全局并发已满，空出槽位即自动发送）
                    </span>
                    <button type="button" className={chat.queueCancel} onClick={session.cancelGate}>
                      取消排队
                    </button>
                  </div>
                ) : null}
                <PermissionAskBar rpc={rpc} sessionId={session.sessionId} />
              </>
            }
            onOpenSettings={onOpenSettings}
            sessionId={session.sessionId}
            busy={session.streaming || session.working}
            onStop={session.cancel}
            onSend={(t) => {
              const body = t.trim();
              if (!body) return;
              // 已引用的工作区文件（输入框 `@` 选中 → 待发送附件横条里的条目）：
              // **路径原样**写进提示词，由模型自己用 read 工具去读 —— 它们**不上传**
              // （宿主机上本来就有这个文件），所以只在正文前拼引用行。
              const refs = attachments.fileRefs();
              const withRefs = composeFileRefs(refs, body);
              // 输入框里 `#表单名` 选的业务系统表单 → `<mcp>` 块（`#` 那串从正文里摘掉）。
              // 未登记过的 `#xxx` 原样保留，不会被误当成引用。
              const withForms = encodeFormRefs(withRefs);
              // 引用块与正文一起提交；发完即清引用，否则引用条会残留到下一次提问。
              const payload = quote ? encodeQuote(quote, withForms) : withForms;
              setQuote(null);
              log.info(quote ? "发送（带引用）" : "发送", {
                op: "send",
                where: "pages/Chat.tsx#send",
                fields: {
                  sessionId: session.sessionId,
                  quoteSeq: quote?.seq ?? null,
                  refFiles: refs.length,
                  chars: payload.length,
                },
              });
              // 提交失败（含排队被用户取消）→ 把正文还给输入框：Composer 在 onSend 后已立刻清空，
              // 不还原就等于用户白打一遍（与 onRegenerate 的 false 语义一致：false = 未能提交）。
              void session.submit(payload).then((ok) => {
                if (!ok) setText(payload);
              });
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
            // 输入框 `@` 选中文件 → 投进同一根待发送附件横条（只带路径、不上传）
            onAddFileRef={(ref) => attachments.addPathRef(ref.path, ref.name)}
          />
        </div>
      )}
      {!selection.active && <div className={chat.disclaimer}>内容由 AI 生成，请核实重要信息</div>}
      {/* 选择模式下输入框区域整体隐藏（composerWrap 不渲染）→ PermissionAskBar 随之下树、
          轮询停止、store 冻结（清单 A 洞 3）。这里在选择模式独立挂一根条：轮询不断、
          新 ask 仍可见可回应；非选择模式由输入框内的条负责（同一时间只渲染一根，无双条）。 */}
      {selection.active && <PermissionAskBar rpc={rpc} sessionId={session.sessionId} />}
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
            ...(selection.mode === "delete"
              ? [
                  {
                    key: "delete",
                    label: "删除对话",
                    icon: "trash",
                    danger: true,
                    // 先弹二次确认（删除不可撤销：消息将从模型上下文移除且无法恢复）。
                    onClick: () => {
                      setConfirmDelete(true);
                    },
                  },
                ]
              : []),
          ]}
        />
      )}
      {confirmDelete && (
        <ConfirmDialog
          title="删除对话"
          description={
            <>
              确定删除选中的 <b>{selection.count}</b> 条对话吗？删除后这些消息将从
              模型上下文中移除，且<strong>无法恢复</strong>。
            </>
          }
          confirmText="删除"
          danger
          onConfirm={() => {
            setConfirmDelete(false);
            bulkDelete();
          }}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </ChatDropZone>
  );
}
