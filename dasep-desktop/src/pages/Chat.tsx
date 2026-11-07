import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import chat from "@dasep-ai/component/chat-view/styles/chat.module.scss";
// 链路日志组件，分包P1加载
// ChainLog 静态导入（与包根一致）。曾用 lazy(() => import(".../ChainLog.tsx"))：
// rolldown 会为该动态导入建 {default} 模块 facade，并把 facade 泄漏进组件包具名导出
// （vendor-shim 实测 ChainLog 导出的是 {default:LA} 命名空间而非函数）→ 数字员工等模块
// `import { ChainLog }` 渲染时 React #130（元素类型 object）整树崩。
// 支持`#表单标记`语法，用于注入 `<mcp>` 内容，DSH后端会解析，实现在formRefs.ts
// `@` 文件引用语法，在输入框chip展示 **`@文件名`** 提示
// 辅助函数 composeFileRefs 负责拼接引用，grammar 定义 `@"..."` 语法规则
// 引用、表单、MCP 标记会被**编码处理**后传给后端
// App 侧通过 Chat 组件接收 state，会话切换时重建引用状态
// 定位相关逻辑抽离，提供 onOpenReflect 回调
// 表单语法 `#表单标记`，会被编码，前端`#`前缀会触发loader加载表单定义
// 支持自动注入 `<mcp>` 块
// 引用跳转、外部资源定位 / 反射定位能力
// T10: 任务重跑相关逻辑，存放于 store/taskRerun.ts
// 提示词使用记录逻辑存放于 store/promptUse.ts
import {
  ChatDropZone,
  ComposerAttachments,
  useChatSession,
  composeFileRefs,
  addDraftAttachments,
  moveDraft,
  setDraftQuotes,
  setDraftText,
  updateDraftQuotes,
  useComposerDraft,
  useFollowupDrafts,
  dispatchFollowupDraft,
  ensureFormRefs,
  useChatAttachments,
  useMessageSelection,
  type SelectionMode,
  MessageSelectionBar,
  PermissionAskBar,
  useModelChainEnabled,
  refreshSessionList,
  createRpcClient,
  setApprovalRpc,
  consumeRerun,
  useRerunRequest,
  consumePromptUse,
  usePromptUseRequest,
  registerPromptRefs,
  shell,
  Composer,
  ChatHistory,
  ChainLog,
  consumeQuoteAsk,
  quoteAskLabel,
  quoteAskText,
  useQuoteAskRequest,
  locateRequestOf,
  requestReflectLocate,
  ConfirmDialog,
  toast,
  SessionTitleBar
} from "@dasep-ai/component";
import { encodeQuotes, quoteDisplayLabel, type QuoteRef, encodeFormRefs, type MessageMetaRow, getDefaultLogger } from '@dasep-ai/common';
import { errorFields } from "@dasep-ai/component/chat-view/services/log.ts"
import { COMPACT_WHILE_BUSY_HINT, COMPACT_WHILE_BUSY_MS, isCompactionRequest } from "@dasep-ai/component/chat-view/services/compactionGuard.ts"
// 执行中追加消息模式（设置 · 通用）：onSend 按模式区分打断/排队的登记与提示。
import { getFollowupMode } from "@dasep-ai/component/src/chat-view/store/followupModeStore.ts";
// 右侧分屏布局（左内容 / 右预览）
import splitCss from "../styles/chat-split.module.scss";
// 分屏目标类型：`import type` 编译期擦除，不会把懒加载 chunk 提前拉进来
import type { SplitTarget } from "../components/SplitPane.tsx";

/**
 * 右侧「分屏预览」：**独立组件 + 懒加载**（首次点分屏或点链接时才拉它的 chunk）。
 * 为什么用应用内分屏而不是系统浏览器：壳里交给系统浏览器的交接在部分 Windows 环境会
 * 「调用返回成功但浏览器没打开」（详见 src-tauri/src/desktop/open.rs 注释），
 * 分屏用 iframe 在应用内渲染，不依赖任何系统交接。
 */
const SplitPane = lazy(() => import("../components/SplitPane.tsx"));

const log = getDefaultLogger("dasep-ui.chat-view");

/** 分屏顶栏：刷新 / 在系统打开 / 打开所在目录 / 收起 —— 与标题栏按钮同尺寸的线条图标。 */
function IconRefresh() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M13.2 8a5.2 5.2 0 1 1-1.6-3.7M13.4 2.2v3.1h-3.1"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconExternal() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M9.5 2.5h4v4M13.5 2.5 7 9"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M12 9.8v2.7a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h2.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconFolder() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M1.8 5.2h4l1.1 1.6h7.3v6a1 1 0 0 1-1 1H2.8a1 1 0 0 1-1-1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconClose() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="m4 4 8 8M12 4l-8 8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 分屏开关图标（左右两栏），与标题栏里其它 24px 按钮同尺寸。 */
function IconSplit() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
      <rect
        x="1.9"
        y="2.9"
        width="12.2"
        height="10.2"
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path d="M9.7 3.4v9.2" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  );
}

/** 分屏横条的「全屏/还原」图标：四角外扩 / 内收。 */
function IconFull({ exit = false }: { exit?: boolean }) {
  return exit ? (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M6.2 2.5v3.7H2.5M9.8 13.5V9.8h3.7M2.5 9.8h3.7v3.7M13.5 6.2H9.8V2.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ) : (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M9.8 2.5h3.7v3.7M6.2 13.5H2.5V9.8M13.5 9.8v3.7H9.8M2.5 6.2V2.5h3.7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 分屏横条的「复制」图标：两层圆角矩形（copy）。 */
function IconCopy() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <rect
        x="5.4"
        y="5.4"
        width="8.2"
        height="8.2"
        rx="1.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        d="M10.6 3.2V3a1.6 1.6 0 0 0-1.6-1.6H4a1.6 1.6 0 0 0-1.6 1.6v5A1.6 1.6 0 0 0 4 9.6h.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 「已复制」确认态图标：对勾。 */
function IconCheck() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="m3.2 8.4 3.2 3.2 6.4-7.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * 引用预览，用于展示引用文本，处理换行与CSS截断
 *
 * 外部来源会带上来源标签
 * 会话内引用直接展示文本
 * 做简单文本压缩处理
 */
function quotePreview(q: QuoteRef): string {
  const one = q.text.replace(/\s+/g, " ").trim();
  if (q.from === "external") {
    return (q.sourceLabel ? quoteDisplayLabel(q.sourceLabel) + " · " : "") + one;
  }
  return one;
}

/** 最多同时携带6条引用，超出会截断 */
const MAX_QUOTES = 6;

/** 生成引用唯一key，用于判断引用+去重 */
function quoteKeyOf(q: QuoteRef): string {
  return q.from === "external"
    ? `e|${q.sourceLabel ?? ""}|${q.text}`
    : `h|${q.seq ?? q.messageId ?? ""}`;
}

/**
 * 草稿key计算：propId 为 `""` = 新建会话
 *
 * 切换会话时草稿缓存策略：
 *  - 优先读取`sessionId` prop，没有则取`session.sessionId`(activeId) 放到effect维护
 *  - Chat 新建/分支会话，activeId 更新，通过prop 回调`onSessionChange`通知上层
 *  注意：此处有潜在bug风险，需要保持key稳定
 *  key变更会触发草稿迁移，跨会话草稿复用
 */
function useDraftKey(propId: string | null, activeId: string | null): string {
  const seen = useRef<{ prop: string | null; active: string | null; key: string } | null>(null);
  const prev = seen.current;
  if (prev === null) {
    const key = propId ?? "";
    seen.current = { prop: propId, active: activeId, key };
    return key;
  }
  if (prev.prop === propId && prev.active === activeId) return prev.key;
  // prop 变更 = 外部传入会话ID切换，优先使用prop
  // 否则 Chat内部新建/分支会话，使用activeId，prop保持不变
  const key = prev.prop !== propId ? (propId ?? "") : (activeId ?? "");
  seen.current = { prop: propId, active: activeId, key };
  return key;
}

/** 聊天主tab页面 | 会话历史展示 + Composer输入框、附件面板 */
export default function Chat({
  sessionId,
  onOpenSettings,
  onSessionChange,
  onOpenReflect,
}: {
  sessionId: string | null;
  onOpenSettings: (page?: string) => void;
  /**
   * 会话切换/新建分支时通知上层 Chat页面
   * App侧维护 `session`状态(currentSessionId)，同步更新
   */
  onSessionChange?: (sessionId: string | null) => void;
  /**
   * 打开资源反射定位面板回调
   * 定位能力通过 props 注入，实现 store/reflectLocate 内部调用
   * 用于quoteAsk引用定位场景
   */
  onOpenReflect?: () => void;
}) {
  // 引用跳转标记，用于ChatHistory内定位滚动
  const [quoteJump, setQuoteJump] = useState<
    { seq: number | null; messageId: string | null; token: number } | undefined
  >();
  // 视图切换：对话视图 | 链路日志视图
  const [view, setView] = useState<"chat" | "chain">("chat");
  // ── 右侧分屏（模型回复里的网址 / 文件都在应用内打开）────────────────
  // splitOpen = 分屏是否展开。2026-11-05 v2：顶栏改「横条 + 多 tab」——
  // 每个打开过的网址/文件各占一个 tab（同 url/同路径去重、单 tab 可关），
  // 横条最左 = 收起分屏、最右 = 全屏切换；标题栏那个开关仍是重新展开的入口。
  const [splitOpen, setSplitOpen] = useState(false);
  /** 一个分屏 tab：id 稳定（React key / 激活判定），target 决定渲染内容。 */
  const [splitTabs, setSplitTabs] = useState<Array<{ id: string; target: SplitTarget }>>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  // tabsRef = splitTabs 的镜像：openSplit 需要同步读最新列表（窗口钩子一帧可能连开多个）。
  const splitTabsRef = useRef<Array<{ id: string; target: SplitTarget }>>([]);
  splitTabsRef.current = splitTabs;
  const splitTabSeq = useRef(0);
  // 全屏：分屏铺满整行（左侧对话被挤没），Esc 或再点一次退出。
  const [splitFull, setSplitFull] = useState(false);
  /** 当前激活 tab 的 target；无 tab = null（与旧 splitTarget 语义一致）。 */
  const splitTarget: SplitTarget | null =
    splitTabs.find((t) => t.id === activeTabId)?.target ?? null;

  /** tab 去重键：网址按完整 url，文件按路径（大小写不敏感，Windows 风格）。 */
  const splitTabKeyOf = useCallback((t: SplitTarget): string => {
    return t.kind === "url" ? `url:${t.url}` : `file:${t.path.toLowerCase()}`;
  }, []);

  /** 打开（或激活已有）一个分屏 tab；分屏未展开时顺带展开。 */
  const openSplitTab = useCallback(
    (target: SplitTarget) => {
      setSplitOpen(true);
      const key = splitTabKeyOf(target);
      const tabs = splitTabsRef.current;
      const exist = tabs.find((t) => splitTabKeyOf(t.target) === key);
      if (exist !== undefined) {
        // 同一文件换了行号（#L24 之类）：原地更新 target，让 SplitPane 重定位
        if (
          exist.target.kind === "file" &&
          target.kind === "file" &&
          exist.target.line !== target.line
        ) {
          const next = tabs.map((t) => (t.id === exist.id ? { ...t, target } : t));
          splitTabsRef.current = next;
          setSplitTabs(next);
        }
        setActiveTabId(exist.id);
        return;
      }
      splitTabSeq.current += 1;
      const id = `st-${splitTabSeq.current}`;
      const next = [...tabs, { id, target }];
      splitTabsRef.current = next;
      setSplitTabs(next);
      setActiveTabId(id);
    },
    [splitTabKeyOf],
  );

  /** 关闭一个 tab：关的是激活 tab 就激活邻位；全关了收起分屏并退出全屏。 */
  const closeSplitTab = useCallback(
    (id: string) => {
      const tabs = splitTabsRef.current;
      const idx = tabs.findIndex((t) => t.id === id);
      if (idx < 0) return;
      const next = tabs.filter((t) => t.id !== id);
      splitTabsRef.current = next;
      setSplitTabs(next);
      if (activeTabId === id) {
        setActiveTabId(next[Math.min(idx, next.length - 1)]?.id ?? null);
      }
      if (next.length === 0) {
        setSplitOpen(false);
        setSplitFull(false);
      }
    },
    [activeTabId],
  );

  // 全屏时按 Esc 退出（只在真全屏态挂监听）。
  useEffect(() => {
    if (!splitFull) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSplitFull(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [splitFull]);

  // 横条「复制」：复制当前 tab 的文件文本内容（SplitPane 就绪时上报）；没有文本就退回复制路径/网址。
  const splitContentRef = useRef("");
  const [paneCopied, setPaneCopied] = useState(false);
  const onPaneTextReady = useCallback((t: string | null) => {
    splitContentRef.current = t ?? "";
  }, []);
  const onPaneCopy = useCallback(async () => {
    const active = splitTabsRef.current.find((t) => t.id === activeTabId)?.target ?? null;
    const fallback = active === null ? "" : active.kind === "file" ? active.path : active.url;
    const text = splitContentRef.current !== "" ? splitContentRef.current : fallback;
    if (text === "") return;
    try {
      await navigator.clipboard.writeText(text);
      setPaneCopied(true);
      window.setTimeout(() => setPaneCopied(false), 1200);
    } catch (err: unknown) {
      // 剪贴板被拒只降级（网页 tab 也可从地址栏复制），但异常要落盘。
      log.warn("复制分屏内容失败", {
        op: "pane-copy",
        where: "pages/Chat.tsx#onPaneCopy",
        fields: errorFields(err),
      });
    }
  }, [activeTabId]);

  // 分屏宽度（px）：null = 用样式默认值（46%，上限 680）；拖拽左边框后写死像素宽度。
  const [splitWidth, setSplitWidth] = useState<number | null>(null);
  // 顶栏「刷新」递增它 → 分屏正文组件重新加载（iframe 重建 / 文件重读）。
  const [refreshToken, setRefreshToken] = useState(0);
  const rowRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startX: number; startW: number } | null>(null);

  /** 按下分隔条：记录起始宽度并捕获指针（拖动时即使移出元素也能收到 move）。 */
  const onSplitterDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const pane = e.currentTarget.nextElementSibling as HTMLElement | null;
    dragRef.current = {
      startX: e.clientX,
      startW: pane?.getBoundingClientRect().width ?? 0,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  }, []);

  /** 拖动：分屏宽度 = 起始宽度 + 鼠标向左的位移；两侧各留最小宽度。 */
  const onSplitterMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    const row = rowRef.current;
    if (d === null || row === null) return;
    const total = row.getBoundingClientRect().width;
    const minPane = 280;
    const minMain = 360;
    const next = Math.min(Math.max(d.startW + (d.startX - e.clientX), minPane), Math.max(minPane, total - minMain));
    setSplitWidth(next);
  }, []);

  /** 松开：结束拖拽并释放指针捕获。 */
  const onSplitterUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch (err: unknown) {
      // 指针已释放属正常竞争，仅留痕，不打断拖拽收尾。
      log.warn("释放指针捕获失败（指针已释放）", {
        op: "splitter-up",
        where: "pages/Chat.tsx#onSplitterUp",
        fields: errorFields(err),
      });
    }
  }, []);
  /**
   * 把「应用内打开」的两个钩子挂到 window 上，供壳里所有入口复用：
   * - `__dasepOpenInSplit(url)`：外链（desktop-behaviors 的 openExternal 先问它）
   * - `__dasepOpenFileInSplit({path,line})`：本地文件（FileLink 先问它）
   * 返回 true = 已由分屏接管，调用方不再走系统浏览器 / 系统默认程序。
   */
  useEffect(() => {
    const w = window as unknown as Record<string, unknown>;
    w.__dasepOpenInSplit = (url: string): boolean => {
      openSplitTab({ kind: "url", url });
      return true;
    };
    w.__dasepOpenFileInSplit = (req: { path: string; line?: number }): boolean => {
      if (!req || typeof req.path !== "string" || req.path === "") return false;
      openSplitTab({ kind: "file", path: req.path, line: req.line });
      return true;
    };
    return () => {
      delete w.__dasepOpenInSplit;
      delete w.__dasepOpenFileInSplit;
    };
  }, [openSplitTab]);
  // 用于刷新ChatHistory key，强制重渲染
  const [enterTick, setEnterTick] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  // 记录附件面板高度，ComposerAttachments.onHeight 回调传入
  // 通过css变量--attach-rail-h传给样式层
  const [railH, setRailH] = useState(0);
  // 草稿/引用/附件**状态隔离**核心逻辑
  // activeId 变更时，ref保持不变，useChatSession内部维护会话引用
  // 附件实例全局缓存ref
  const attachmentsRef = useRef<ReturnType<typeof useChatAttachments> | null>(null);
  const session = useChatSession(sessionId, {
    attachmentParts: (sid) => attachmentsRef.current?.serialize(sid) ?? Promise.resolve([]),
    onAttachmentsConsumed: () => attachmentsRef.current?.clear(),
  });
  /**
   * P1-1 主程序阶段 2（方案 A 写入双写）：DSH 受理成功后把用户消息镜像到 SQLite。
   * 时序纪律：只在 submit ok 后调用一次（不重复投喂）；失败 warn 不阻断（fail-open）；
   * 不改变主程序会话行为。端点 host/dasep-main-longconv（dasep.db/dasep_session_message）。
   * 重生成（onRegenerate）不补写——DSH 复用上下文重生成，不新增用户消息。
   */
  const mirrorMainMessage = useCallback(
    (text: string): void => {
      const sid = session.sessionId;
      if (!sid || !text.trim()) return;
      void fetch("/api/dasep-main-longconv", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          type: "client-request",
          rpcId: crypto.randomUUID(),
          method: "append",
          payload: { args: { sessionId: sid, role: "user", content: text } },
        }),
      }).catch((err: unknown) => {
        log.warn("主程序消息补写 SQLite 失败（fail-open，不影响会话）", {
          op: "mirror-message",
          where: "pages/Chat.tsx#mirrorMainMessage",
          fields: errorFields(err, { sessionId: sid, chars: text.length }),
        });
      });
    },
    [session.sessionId],
  );
  // 草稿管理 / 引用 / 附件全部绑定到同一个draftKey隔离
  // 草稿状态持久化在store/composerDraft
  //  · 会话切换 自动迁移草稿
  //  · 草稿回填Chat输入框，渲染引用chip
  //  · 引用增删更新草稿状态
  const draftKey = useDraftKey(sessionId, session.sessionId);
  const draft = useComposerDraft(draftKey);
  const text = draft.text;
  const quotes = draft.quotes;
  // 执行中追加草稿：输入框上方附着条（与引用回复条同范式），确认后走 submit 排队发送。
  const followups = useFollowupDrafts(draftKey);
  const setText = useCallback((v: string) => setDraftText(draftKey, v), [draftKey]);
  // 更新引用列表，支持直接传数组或者更新函数
  const setQuotes = useCallback(
    (next: readonly QuoteRef[] | ((cur: readonly QuoteRef[]) => readonly QuoteRef[])) => {
      if (typeof next === "function") updateDraftQuotes(draftKey, next);
      else setDraftQuotes(draftKey, next);
    },
    [draftKey],
  );
  const attachments = useChatAttachments(draftKey);
  attachmentsRef.current = attachments;
  const hasAttach = attachments.items.length > 0;
  // 会话id切换时**迁移草稿**，新旧会话草稿迁移
  // 当 `""` 空id（新建会话）切换为真实会话id，迁移草稿
  const prevDraftKeyRef = useRef(draftKey);
  useEffect(() => {
    const prev = prevDraftKeyRef.current;
    prevDraftKeyRef.current = draftKey;
    if (prev === "" && draftKey !== "") moveDraft("", draftKey);
  }, [draftKey]);
  // 会话（draftKey）切换：清空排队段编辑态（编辑上下文与会话绑定）。
  useEffect(() => {
    setEditingQueueId(null);
  }, [draftKey]);
  // 会话结束working 状态置为false后，延迟刷新会话列表
  //  · 会话结束后自动 focus输入框
  //  · 后端**流式输出结束**后延迟执行
  //      延时500ms，等DSH后端会话数据落库
  const sessionWorking = session.working;
  const activeSessionId = session.sessionId;
  useEffect(() => {
    if (sessionWorking || !activeSessionId) return;
    // ★ 只刷核心 `session/list`：这次补刷只为拿到刚结束回合的 updatedAt/running，
    //   元数据与墓碑 500ms 内不会变（且 sessionListStore 有 AUX_TTL_MS 兜底）。
    const t = window.setTimeout(() => {
      void refreshSessionList({ aux: false }).catch((err: unknown) => {
        log.warn("回合结束后刷新会话列表失败", {
          op: "session-list-refresh",
          where: "pages/Chat.tsx#refreshAfterTurn",
          fields: errorFields(err, { sessionId: activeSessionId }),
        });
      });
    }, 500);
    return () => window.clearTimeout(t);
  }, [sessionWorking, activeSessionId]);
  // 通知上层 App会话新建/分支/切换后activeId变更
  // App 的session状态与chat组件会话保持同步
  const reportedSessionRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!onSessionChange) return;
    if (reportedSessionRef.current === session.sessionId) return;
    reportedSessionRef.current = session.sessionId;
    onSessionChange(session.sessionId);
  }, [session.sessionId, onSessionChange]);
  // 消息元数据版本号，更新触发重加载
  const [metaEpoch, setMetaEpoch] = useState(0);
  // 删除消息确认弹窗状态
  const [confirmDelete, setConfirmDelete] = useState(false);
  // ── 执行中追加 · 排队段编辑态：编辑中的排队项 id（输入框已回填其文本；
  //    回车确认走 updateQueue edit 保留排队位次；取消/完成即清空）──
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const rpc = useMemo(() => createRpcClient(), []);
  // C / 工具审批RPC注入，ToolCard组件使用
  useEffect(() => {
    setApprovalRpc(rpc);
  }, [rpc]);

  // 消息**元数据** dasep_message_meta = DSH MessageId对应的附加信息
  // 版本号 metaEpoch 变更，重新拉取MessageRow 绑定 messageId
  // 用于收藏/取消收藏/删除消息
  // 存储消息元信息Map
  const [metaRows, setMetaRows] = useState<ReadonlyMap<string, MessageMetaRow> | null>(null);
  // 单条消息元数据更新回调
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
        log.warn("读取消息元数据失败", {
          op: "list",
          where: "pages/Chat.tsx#metaReload",
          fields: errorFields(err, { sessionId: session.sessionId }),
        });
      });
    return () => {
      alive = false;
    };
  }, [rpc, session.sessionId, metaEpoch]);

  // 批量操作收藏/取消收藏checkbox可用性判断
  // 过滤不可操作项
  const pairEligible = useCallback(
    (id: string, mode: SelectionMode): boolean => {
      if (mode !== "favorite" && mode !== "unfavorite") return true;
      // 非收藏模式全部可选
      if (!metaRows) return true;
      const m = session.messages.find((x) => x.id === id);
      const faved = m?.messageId ? (metaRows.get(m.messageId)?.favorite === 1) : false;
      return mode === "favorite" ? !faved : faved;
    },
    [session.messages, metaRows],
  );
  // 多选消息能力，批量收藏/删除
  const selection = useMessageSelection(session.messages, { pairEligible });
  // 模型链路开关，控制是否显示链路tab
  const chainEnabled = useModelChainEnabled();

  // ── 模型返回链路关键节点埋点 ───────────────────────────────────────────────
  // 只记「状态跃迁」，不追每帧流式输出；与 useChatSession.ts 内部日志互补：那边记事件帧，
  // 这边记主程序任务对话页最终呈现的态（轮次起止 / 错误 / 中断 / 压缩 / 重试 / 上下文占用）。
  // 全部走页面已有的 log（getDefaultLogger → dasep/log/write → ~/.dasep/logs），不新增日志设施。
  const chainPrevRef = useRef({
    working: false,
    streaming: false,
    stopped: false,
    hardStopped: false,
    compaction: null as string | null,
    retrying: false,
    retryFailure: false,
    gateQueue: false,
    contextTokens: null as number | null,
    status: null as string | null,
    turnAt: 0,
  });
  useEffect(() => {
    const p = chainPrevRef.current;
    const sid = session.sessionId;
    const base = { sessionId: sid, messages: session.messages.length };
    const where = "pages/Chat.tsx#chain";

    // 轮次边界：提交受理 → turn/end。耗时自页面观测到 working 跃迁起算，切页重挂载后不精确。
    if (session.working && !p.working) {
      p.turnAt = Date.now();
      log.info("模型回合开始", {
        op: "turn-start", where,
        fields: { ...base, contextTokens: session.contextTokens },
      });
    } else if (!session.working && p.working) {
      log.info("模型回合结束", {
        op: "turn-end", where,
        fields: {
          ...base,
          elapsedMs: p.turnAt > 0 ? Date.now() - p.turnAt : null,
          contextTokens: session.contextTokens,
          streaming: session.streaming,
          stopped: session.stopped,
          hardStopped: session.hardStopped,
          errorKind: session.errorKind,
          retryFailure: session.retryFailure?.code ?? null,
        },
      });
      p.turnAt = 0;
    }

    // 流式输出起止（模型首 token / 回复定稿）
    if (session.streaming !== p.streaming) {
      log.info(session.streaming ? "模型回复开始（流式）" : "模型回复结束（流式）", {
        op: session.streaming ? "stream-start" : "stream-end", where,
        fields: base,
      });
    }

    // 模型中断：用户主动停止 / host 硬停（能力受限）
    if (session.stopped && !p.stopped) {
      log.info("模型回合被用户中断", { op: "turn-aborted", where, fields: base });
    }
    if (session.hardStopped && !p.hardStopped) {
      log.warn("模型回合被硬停（能力受限）", { op: "turn-hard-stopped", where, fields: base });
    }

    // 模型上下文压缩：自动压缩与手动 /compact 都落在 compactionStatus 的跃迁上
    if (session.compactionStatus !== p.compaction) {
      if (session.compactionStatus === "compacting") {
        log.info("模型上下文压缩开始", {
          op: "compaction-start", where,
          fields: { ...base, from: p.compaction, contextTokens: session.contextTokens },
        });
      } else if (session.compactionStatus === "done") {
        log.info("模型上下文压缩完成", {
          op: "compaction-done", where,
          fields: { ...base, from: p.compaction, contextTokens: session.contextTokens },
        });
      } else if (session.compactionStatus === "failed") {
        log.error("模型上下文压缩失败", {
          op: "compaction-failed", where,
          fields: { ...base, from: p.compaction, contextTokens: session.contextTokens },
        });
      }
    }

    // 模型请求自动重试（限流 / 失败）与重试耗尽终态
    if (session.retrying !== null && !p.retrying) {
      log.warn("模型请求开始重试", {
        op: "llm-retry-start", where,
        fields: {
          ...base,
          attempt: session.retrying.attempt,
          max: session.retrying.max,
          code: session.retrying.code,
          message: session.retrying.message ?? null,
        },
      });
    }
    if (session.retryFailure !== null && !p.retryFailure) {
      log.error("模型请求重试耗尽，本轮失败", {
        op: "llm-retry-exhausted", where,
        fields: {
          ...base,
          seq: session.retryFailure.seq,
          attempt: session.retryFailure.attempt,
          max: session.retryFailure.max,
          code: session.retryFailure.code,
          message: session.retryFailure.message ?? null,
        },
      });
    }

    // 上下文占用：最后一次模型请求的完整上下文 token 数（含缓存命中）
    if (session.contextTokens !== p.contextTokens) {
      log.info("模型上下文占用更新", {
        op: "context-tokens", where,
        fields: { sessionId: sid, from: p.contextTokens, to: session.contextTokens },
      });
    }

    // 并发闸门排队
    if ((session.gateQueue !== null) !== p.gateQueue) {
      log.info(session.gateQueue !== null ? "模型请求进入并发排队" : "模型请求离开并发排队", {
        op: "gate-queue", where,
        fields: { ...base, position: session.gateQueue?.position ?? null },
      });
    }

    // 会话级错误态（follow 流断线等）
    if (session.status !== p.status && session.status === "error") {
      log.error("会话进入错误态", { op: "session-status", where, fields: { ...base, status: session.status } });
    }

    p.working = session.working;
    p.streaming = session.streaming;
    p.stopped = session.stopped;
    p.hardStopped = session.hardStopped;
    p.compaction = session.compactionStatus;
    p.retrying = session.retrying !== null;
    p.retryFailure = session.retryFailure !== null;
    p.contextTokens = session.contextTokens;
    p.gateQueue = session.gateQueue !== null;
    p.status = session.status;
  }, [session]);

  /** 用户点击「停止」：先落一条中断请求，再走 useChatSession.cancel（内部另有失败日志）。 */
  const handleStop = useCallback(() => {
    log.info("用户主动停止模型回合", {
      op: "turn-cancel",
      where: "pages/Chat.tsx#onStop",
      fields: {
        sessionId: session.sessionId,
        working: session.working,
        streaming: session.streaming,
        messages: session.messages.length,
      },
    });
    session.cancel();
  }, [session]);

  // 全局错误捕获，max-tokens 为info提示，其余为error
  const lastErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (session.error && session.error !== lastErrorRef.current) {
      const isMaxTokens = session.errorKind === "max-tokens";
      toast(session.error, {
        kind: isMaxTokens ? "info" : "error",
        duration: 5000,
      });
      // 页面层错误出口落盘：与 toast 一一对应，回看日志即知用户当时看到什么。
      const entry = {
        op: isMaxTokens ? "turn-max-tokens" : "turn-error",
        where: "pages/Chat.tsx#globalError",
        fields: {
          sessionId: session.sessionId,
          errorKind: session.errorKind,
          message: session.error,
        },
      };
      if (isMaxTokens) log.warn("模型输出达到上限（页面提示）", entry);
      else log.error("模型回合异常（页面提示）", entry);
    } else if (!session.error && lastErrorRef.current !== null) {
      log.info("模型回合错误已恢复", {
        op: "error-cleared",
        where: "pages/Chat.tsx#globalError",
        fields: { sessionId: session.sessionId },
      });
    }
    lastErrorRef.current = session.error;
  }, [session.error, session.errorKind, session.sessionId]);

  const pickQuick = (value: string) => {
    setText(value);
    inputRef.current?.focus();
  };

  /**
   * T10: 任务重跑处理，支持**回填文本+引用+附件**
   * 重跑读取**历史消息**的token上下文，T7 历史方案
   * job 重跑请求由store/taskRerun.ts维护
   * 会话切换由App侧effect监听id，同步sessionId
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
   * 提示词引用 / 模板 快捷唤起，输入框自动填充 `/模板名`
   * 提示词 name支持`/`前缀，支持展开expandPromptRefs
   * 支持 <prompt> 标签解析 `/模板`，DSH后端识别 T10特性
   * **提示词引用注入**，由 App 的 onOpenChat 传入sessionId
   * 打开Chat时sessionId可能为null
   */
  const pendingPromptUse = usePromptUseRequest();
  useEffect(() => {
    if (pendingPromptUse === null) return;
    const { name, content } = pendingPromptUse;
    if (content) registerPromptRefs([{ name, content }]);
    setText(`/${name} `);
    inputRef.current?.focus();
    consumePromptUse();
  }, [pendingPromptUse, sessionId]);

  /**
   * 引用唤起请求，区分 `kind`两种**不同来源**
   *  - `form`表单引用： **表单块**，`#表单标记`语法，注入表单定义
   *  - `records`外部资源引用： **外部引用**，更新UI引用状态
   *    调用`encodeQuote`标记`from="external"`外部来源
   *
   * T10任务重跑store/taskRerun 与**引用唤起**共享同一套引用注入逻辑
   * 支持附件、表单、历史消息三类引用
   */
  const pendingQuoteAsk = useQuoteAskRequest();
  useEffect(() => {
    if (pendingQuoteAsk === null) return;
    if (pendingQuoteAsk.kind === "form") {
      const nextText = quoteAskText(pendingQuoteAsk);
      // 先消费请求，避免重复执行pendingQuoteAsk，防止重复触发effect
      consumeQuoteAsk();
      // 加载`#表单标记` 表单定义，注入`<mcp>`
      // 预加载表单资源定义
      // 解析`#`开头表单标记
      void ensureFormRefs()
        .catch((err: unknown) => {
          log.warn("预加载表单引用失败（沿用已有定义）", {
            op: "form-refs",
            where: "pages/Chat.tsx#quoteAsk",
            fields: errorFields(err),
          });
        })
        .then(() => {
          setText(nextText);
          inputRef.current?.focus();
        });
      return;
    }
    // 附件引用唤起，**文件引用**，hostPath传递本地路径
    // fileRefs编码，输入框`@`语法展示文件引用
    if (pendingQuoteAsk.kind === "attachment") {
      const f = pendingQuoteAsk.file;
      addDraftAttachments(draftKey, [
        {
          id: crypto.randomUUID(),
          name: f.name,
          size: 0,
          mediaType: "",
          status: "staged" as const,
          hostPath: f.hostPath,
        },
      ]);
      consumeQuoteAsk();
      inputRef.current?.focus();
      return;
    }
    // 历史消息引用 messageId / seq定位历史消息
    // 引用插入ChatHistory 和 Composer输入框引用面板
    // 消息/附件/表单/外部资源 ids 全部放入 ref.data，对应 <quote data>
    const next: QuoteRef = {
      messageId: null,
      seq: null,
      role: "ai",
      from: "external",
      sourceLabel: quoteAskLabel(pendingQuoteAsk),
      text: quoteAskText(pendingQuoteAsk),
      data: pendingQuoteAsk.ref.data,
    };
    setQuotes((arr) => {
      const key = quoteKeyOf(next);
      const idx = arr.findIndex((x) => quoteKeyOf(x) === key);
      if (idx === -1) return [...arr, next].slice(-MAX_QUOTES);
      // 已存在同key引用，直接覆盖更新
      const copy = [...arr];
      copy[idx] = next;
      return copy;
    });
    inputRef.current?.focus();
    consumeQuoteAsk();
    // setQuques更新草稿引用列表
  }, [pendingQuoteAsk, setQuotes, draftKey]);

  // 手动添加引用入口
  // 调用encodeQuotes把<quote>编码，传递给DSH后端
  // 引用编码逻辑抽离到 components/chat/quoteCodec.ts
  // useCallback 包裹防止React.memo重复渲染
  const onQuote = useCallback((q: QuoteRef) => {
    setQuotes((arr) => {
      const key = quoteKeyOf(q);
      const idx = arr.findIndex((x) => quoteKeyOf(x) === key);
      if (idx === -1) return [...arr, q].slice(-MAX_QUOTES);
      const copy = [...arr];
      copy[idx] = q;
      return copy;
    });
    inputRef.current?.focus();
    // 更新引用草稿
  }, [setQuotes]);

  /**
   * 外部引用定位跳转，对接onLocateReflect回调
   * 读取`<quote data>`内定位数据
   * 打开反射定位面板，定位资源
   *
   * 返回 undefined = 上层未传入onOpenReflect，不支持定位
   */
  const jumpExternal = useCallback(
    (data: Readonly<object> | undefined): (() => void) | undefined => {
      if (onOpenReflect === undefined) return undefined;
      // QuoteRef.data为只读对象，locateRequestOf解析定位请求
      // 定位请求定义在store/quoteAsk
      const req = locateRequestOf(data as Readonly<Record<string, unknown>> | undefined);
      if (req === null) return undefined;
      return () => {
        requestReflectLocate(sessionId !== null ? { ...req, sessionId } : req);
        onOpenReflect();
      };
    },
    [onOpenReflect, sessionId],
  );

  /**
   * 重新生成回答入口
   * DSH 的`session/prompt`接口**复用上下文**重新生成消息，不新增用户消息
   * ChatHistory展示重新生成的消息+流式输出
   *
   * submit 返回 false = 提交失败，输入框保留原有文本
   */
  const onRegenerate = async (value: string): Promise<boolean> => {
    const trimmed = value.trim();
    if (!trimmed) return false;
    // 重新生成日志
    log.info("重新生成回答", {
      op: "regenerate",
      where: "pages/Chat.tsx#onRegenerate",
      fields: { sessionId: session.sessionId, chars: trimmed.length },
    });
    const ok = await session.submit(trimmed);
    if (!ok) {
      log.warn("重新生成未被受理（原文保留）", {
        op: "regenerate-rejected",
        where: "pages/Chat.tsx#onRegenerate",
        fields: { sessionId: session.sessionId, chars: trimmed.length },
      });
    }
    return ok;
  };

  // 缓存回调，memo组件使用，避免重复生成函数
  const handleLoadChain = useCallback(() => {
    void session.loadChain();
  }, [session.loadChain]);
  const handleNewSession = useCallback((opts?: { fromSeq?: number; atSeq?: number }) => {
    void session.createNewSession(opts);
  }, [session.createNewSession]);

  const switchView = (next: "chat" | "chain") => {
    setView(next);
    if (next === "chat") setEnterTick((t) => t + 1);
    // 切到「推理链路」时补建历史链：loadChain 只构建一次（幂等），从 snapshot records
    // 重建调用链。若不调用，直接切 tab 恒为空 —— 只有先展开消息里的「思考执行」块
    // （onExpand → handleLoadChain）才触发构建，链路 tab 才有数据。
    if (next === "chain") void session.loadChain();
  };

  /**
   * 批量收藏 / 取消收藏消息**元数据标记**
   * dasep_message_meta.favorite 字段：true=收藏，false=取消收藏
   *
   * 注意：`rpc:*` / `stream:*`临时消息，messageId为null无法收藏
   * 修改后更新metaEpoch，触发元数据重新加载
   * 刷新metaRows状态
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
        toast(favorite ? "未选中可收藏消息" : "未选中可取消收藏消息", { kind: "error" });
        selection.clear();
        return;
      }
      void Promise.all(targets.map((mid) => rpc.setMessageFavorite(sid, mid, favorite)))
        .then(() => {
          setMetaEpoch((e) => e + 1);
          toast(`成功${verb} ${targets.length} 条消息`, { kind: "success" });
        })
        .catch((err: unknown) => {
          log.warn(`批量${verb}失败`, {
            op: favorite ? "favorite" : "unfavorite",
            where: "pages/Chat.tsx#bulkFavorite",
            fields: errorFields(err, { sessionId: sid, targets: targets.length }),
          });
          toast(`${verb}操作失败`, { kind: "error" });
        });
      selection.clear();
    },
    [rpc, selection, session.messages, session.sessionId],
  );

  /**
   * 批量删除消息，调用 host/dasep-message-delete 接口，操作dasep-message消息表
   * 使用**软删除** surface replace 事件，前端**移除展示**
   * compaction/prune 做数据压缩 + system/message 清理由DSH后端负责
   *
   * 删除触发**消息事件** useChatSession#applyEvent surfaceOp=replace
   * compaction 压缩消息seq区间[startSeq,endSeq]，合并历史减少消息条数
   * `rpc:*` / `stream:*`临时消息，messageId为null不可删除
   * 删除成功通知ChatHistory刷新，RPC + 消息元数据刷新
   */
  const bulkDelete = useCallback(() => {
    const sid = session.sessionId;
    const ids = selection.selectedIds;
    const targets = session.messages
      .filter((m) => ids.has(m.id) && m.messageId)
      .map((m) => m.messageId as string);
    if (!sid || targets.length === 0) {
      toast("未选中待删除消息", { kind: "error" });
      selection.clear();
      return;
    }
    rpc
      .removeMessages(sid, targets)
      .then(({ removed, missing }) => {
        const skipped = missing.length;
        if (removed > 0) {
          toast(
            skipped > 0 ? `成功删除${removed}条，${skipped}条消息不存在已跳过` : `成功删除${removed}条消息`,
            { kind: "success" },
          );
        } else if (skipped > 0) {
          // missing代表消息已经被后端删除
          toast(`共${skipped}条消息不存在，已跳过`, { kind: "success" });
        } else {
          toast("没有消息被删除", { kind: "error" });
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
          msg && /不存在|SESSION_NOT_FOUND/.test(msg)
            ? "会话不存在或消息已被删除"
            : "删除消息失败",
          { kind: "error" },
        );
      });
    selection.clear();
  }, [rpc, selection, session.messages, session.sessionId]);

  return (
    <ChatDropZone
      className={`${shell.page} ${chat.page}`}
      // 附件高度通过CSS变量注入
      style={{ "--attach-rail-h": `${railH}px` } as CSSProperties}
      dataAttach={hasAttach}
      onAddFiles={attachments.addFiles}
    >
      {/* 左列与右分屏各自「顶栏 + 内容」纵向排列：
          两列的顶栏同高（35px）、底边线在同一水平线上 → 视觉上是一条贯穿整窗的分隔线。 */}
      <div className={splitCss.row} ref={rowRef}>
        <div className={splitCss.main}>
      <SessionTitleBar
        sessionId={session.sessionId}
        actions={
          <button
            type="button"
            className={
              splitOpen ? `${chat.titleEdit} ${splitCss.toggleOn}` : chat.titleEdit
            }
            aria-label={splitOpen ? "收起分屏" : "展开分屏"}
            aria-pressed={splitOpen}
            title={splitOpen ? "收起分屏" : "展开分屏"}
            onClick={() => setSplitOpen((v) => !v)}
          >
            <IconSplit />
          </button>
        }
      />
      {chainEnabled && (
        <div className={chat.tabs}>
          <button
            className={view === "chat" ? `${chat.tab} ${chat.tabActive}` : chat.tab}
            onClick={() => switchView("chat")}
          >
            对话
          </button>
          <button
            className={view === "chain" ? `${chat.tab} ${chat.tabActive}` : chat.tab}
            onClick={() => switchView("chain")}
          >
            推理链路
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
          retrying={session.retrying}
          retryFailure={session.retryFailure}
          compactionStatus={session.compactionStatus}
          onLoadChain={handleLoadChain}
          sessionId={session.sessionId}
          status={session.status}
          error={session.error}
          turnError={session.error}
          retryableText={session.retryableText}
          hasMore={session.hasMore}
          loadingMore={session.loadingMore}
          onLoadMore={() => {
            void session.loadMore();
          }}
          onRetryOpen={() => {
            log.info("重试打开会话事件流", {
              op: "retry-open",
              where: "pages/Chat.tsx#ChatHistory",
              fields: { sessionId: session.sessionId, status: session.status },
            });
            session.retryOpen();
          }}
          onRetryLastMessage={() => {
            void session
              .retryLastMessage()
              .then((ok) => {
                log.info(ok ? "重试本消息已受理" : "重试本消息未被受理", {
                  op: "retry-message",
                  where: "pages/Chat.tsx#ChatHistory",
                  fields: {
                    sessionId: session.sessionId,
                    accepted: ok,
                    retryableChars: session.retryableText?.length ?? 0,
                  },
                });
              })
              .catch((err: unknown) => {
                log.error("重试本消息链路异常", {
                  op: "retry-message",
                  where: "pages/Chat.tsx#ChatHistory",
                  fields: errorFields(err, { sessionId: session.sessionId }),
                });
              });
          }}
          // onDelete={(id) => session.removeMessage(id)} // 单条删除已废弃
          onQuote={onQuote}
          // 引用跳转定位回调，支持外部资源反射定位
          // jumpExternal 生成跳转回调，绑定引用data
          onLocateReflect={(data) => jumpExternal(data)?.()}
          jumpTo={quoteJump}
          // 跳转完成清除token标记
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
        // 输入框容器，包含附件面板和Composer输入组件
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
            contextTokens={session.contextTokens}
            onPickQuick={pickQuick}
            hideQuickbar
            onLocateView={(hit) => {
              // `#`表单标记，定位viewId资源
              // 反射定位逻辑在store/reflectLocate.ts
              if (onOpenReflect === undefined) return;
              const req = locateRequestOf({
                viewId: hit.view.viewId,
                system: hit.system.connectorId,
                ...(hit.module !== undefined ? { module: hit.module.moduleId } : {}),
              });
              if (req === null) return;
              requestReflectLocate(sessionId !== null ? { ...req, sessionId } : req);
              onOpenReflect();
            }}
            askBar={
              <>
                {/* T5 排队提示 + 权限申请栏，渲染在输入框上方*/}
                {session.gateQueue ? (
                  <div className={chat.queueBar}>
                    <span className={chat.queueSpinner} aria-hidden />
                    <span className={chat.queueText}>
                      请求排队，当前位置 {session.gateQueue.position}，等待前面任务执行完成
                    </span>
                    <button
                      type="button"
                      className={chat.queueCancel}
                      onClick={() => {
                        log.info("用户取消并发排队", {
                          op: "gate-cancel",
                          where: "pages/Chat.tsx#cancelGate",
                          fields: { sessionId: session.sessionId, position: session.gateQueue?.position ?? null },
                        });
                        session.cancelGate();
                      }}
                    >
                      取消排队
                    </button>
                  </div>
                ) : null}
                <PermissionAskBar rpc={rpc} sessionId={session.sessionId} working={session.working} />
              </>
            }
            onOpenSettings={onOpenSettings}
            sessionId={session.sessionId}
            busy={session.streaming || session.working}
            onStop={handleStop}
            onSend={(t) => {
              const body = t.trim();
              if (!body) return;
              // 读取输入框`@`附件引用，拼接引用标记
              // **文件引用编码**，与**表单标记**分开处理
              // 组合原始文本和文件引用
              const refs = attachments.fileRefs();
              const withRefs = composeFileRefs(refs, body);
              // 处理 `#表单标记` 编码，注入 `<mcp>`，`#`标记转后端识别格式
              const withForms = encodeFormRefs(withRefs);
              // 编码引用片段
              const payload = quotes.length > 0 ? encodeQuotes(quotes, withForms) : withForms;
              setQuotes([]);
              log.info(quotes.length > 0 ? "发送消息(携带引用)" : "发送消息", {
                op: "send",
                where: "pages/Chat.tsx#send",
                fields: {
                  sessionId: session.sessionId,
                  quoteCount: quotes.length,
                  refFiles: refs.length,
                  chars: payload.length,
                },
              });
              // ★ 排队项编辑确认：输入框正处于「编辑已排队消息」态 → 走 updateQueue edit
              //    （保留排队位次，不新增消息）；成功后本地镜像同步文本。
              if (editingQueueId !== null) {
                const target = session.queuedFollowups.find((q) => q.id === editingQueueId);
                if (target?.itemId && session.sessionId) {
                  const editSessionId = session.sessionId;
                  const editItemId = target.itemId;
                  const editId = editingQueueId;
                  void rpc
                    .updateQueue({
                      sessionId: editSessionId,
                      itemId: editItemId,
                      action: { kind: "edit", content: [{ type: "text", text: payload }] },
                    })
                    .then(() => {
                      session.updateQueuedFollowupText(editId, payload);
                      setEditingQueueId(null);
                      setText("");
                    })
                    .catch((err: unknown) => {
                      log.warn("编辑排队消息失败", {
                        op: "queue-edit",
                        where: "pages/Chat.tsx#queued-edit",
                        fields: errorFields(err, { sessionId: editSessionId, itemId: editItemId }),
                      });
                      if ((err as { code?: unknown })?.code === "session/queue-item-not-found") {
                        // 已被 claim 执行：本地镜像同步移除，退出编辑态。
                        session.removeQueuedFollowup(editId);
                        setEditingQueueId(null);
                        setText("");
                        toast("该消息已开始执行，无法再编辑", { kind: "error" });
                      } else {
                        setEditingQueueId(null);
                        toast("编辑失败：请重试", { kind: "error" });
                      }
                    });
                  return;
                }
                // itemId 尚未回填（极端时序）或会话缺失：退出编辑态，走普通发送（退化为新消息）。
                setEditingQueueId(null);
              }
              // ★ 执行中追加「压缩」→ 拦在最前面（2026-11-05）：不进追加草稿条、不清空输入框，
              //   视口居中上方弹 5 秒提示。理由见 services/compactionGuard.ts 头注释。
              //   submit 内部还有一层同样的闸门，覆盖数字员工单聊 / 群聊的追加发送。
              if ((session.working || session.streaming) && isCompactionRequest(body)) {
                toast(COMPACT_WHILE_BUSY_HINT, { kind: "info", duration: COMPACT_WHILE_BUSY_MS });
                log.info("执行中拦截压缩指令", {
                  op: "compact-blocked",
                  where: "pages/Chat.tsx#send",
                  fields: { sessionId: session.sessionId },
                });
                return;
              }
              // ★ 执行中追加：本轮还在跑（working / streaming）时输入的新问题**不直接发送**，
              //   先附着到输入框上方（追加草稿条，与引用回复条同范式），由用户点「发送」确认后
              //   再走 submit 排队（DSH mode:'queue'，本轮结束后自动进入下一轮处理）。
              if (session.working || session.streaming) {
                dispatchFollowupDraft(draftKey, {
                  kind: "add",
                  draft: {
                    id: crypto.randomUUID(),
                    text: payload,
                    at: Date.now(),
                    status: "draft",
                  },
                });
                setText("");
                return;
              }
              // 提交给Composer的onSend回调
              // onRegenerate返回false代表提交失败，false=保留输入框文本
              void session
                .submit(payload)
                .then((ok) => {
                  if (!ok) {
                    setText(payload);
                    log.warn("发送消息未被受理（正文已放回输入框）", {
                      op: "send-rejected",
                      where: "pages/Chat.tsx#send",
                      fields: {
                        sessionId: session.sessionId,
                        chars: payload.length,
                        gatePosition: session.gateQueue?.position ?? null,
                      },
                    });
                  } else {
                    mirrorMainMessage(payload);
                  }
                })
                .catch((err: unknown) => {
                  setText(payload);
                  log.error("发送消息链路异常", {
                    op: "send",
                    where: "pages/Chat.tsx#send",
                    fields: errorFields(err, { sessionId: session.sessionId, chars: payload.length }),
                  });
                });
            }}
            quote={quotes.map((q) => ({
              key: quoteKeyOf(q),
              text: quotePreview(q),
              onClose: () => setQuotes((arr) => arr.filter((x) => x !== q)),
              // 引用跳转逻辑，历史消息seq优先
              // 外部资源引用使用 jumpExternal
              onJump:
                q.seq !== null
                  ? () => {
                      setQuoteJump({
                        seq: q.seq,
                        messageId: q.messageId,
                        token: Date.now(),
                      });
                    }
                  : jumpExternal(q.data),
            }))}
            // 执行中追加草稿条（与引用回复条同范式）：发送=排队发送；编辑=回填输入框后移除；
            // 关闭=取消该条。发送走与正常消息完全相同的 submit 链路（mode:'queue'）。
            followups={followups.map((d) => ({
              id: d.id,
              text: d.text,
              status: d.status,
              onSend: () => {
                if (d.status === "sending") return;
                // 乐观移除：点发送立即把这条从附着条拿走（不依赖 submit 回执的早晚），
                // 结果用顶部 toast 反馈；失败再以 error 态加回来（reducer 的 settle 只对
                // 仍在列表里的条目生效，先移除后必须走 add）。
                dispatchFollowupDraft(draftKey, { kind: "remove", id: d.id });
                // 执行中追加消息模式（设置 · 通用，2026-11-04）：
                //   - 打断（steer，默认）：消息进 DSH next-step，当前步骤边界立即插入。
                //     界面不显示为独立气泡、回复并入前一轮（同一回复）→ 登记 rpcId 打 suppressed；
                //   - 排队（queue）：消息进 next-turn，本轮结束后接续。正常显示乐观气泡 + 排队段。
                const steering = getFollowupMode() === "steer";
                // 打断模式：submit 前登记 requestId（= 草稿 id）——user/message 事件到达时
                // 凭 source.rpcId 识别这条消息并打 suppressed（不显示、不切轮）。
                if (steering) session.registerSteerFollowup(d.id);
                // requestId = 草稿 id：DSH prompt 带 requestId，follow 流 `agent/inbox/spliced`
                // 的 source.rpcId 与之对齐 → 回填 itemId（排队段编辑/删除/提升依赖 updateQueue）。
                void session.submit(d.text, { requestId: d.id, mode: steering ? "steer" : "queue" }).then((ok) => {
                  if (ok) {
                    if (steering) {
                      // 打断受理成功：不登记排队镜像（打断=立即处理，不是排队）；镜像仍写 SQLite
                      // 保持侧栏/检索完整（主对话界面由 suppressed 标记不显示它）。
                      mirrorMainMessage(d.text);
                      toast("已打断当前任务，正在优先处理这条追加", { kind: "success" });
                    } else {
                      // 受理成功：登记排队镜像（本地 FIFO；itemId 由 inbox 投影回填）。
                      session.enqueueFollowup({ id: d.id, text: d.text, at: Date.now() });
                      // 主动拉 DSH inbox 投影回填 itemId（事件流拿不到，必须读投影），让删除/编辑/提升按钮可用。
                      if (session.sessionId) {
                        void session.refreshQueuedFromServer(session.sessionId).catch((err: unknown) => {
                          log.warn("回填排队项 itemId 失败", {
                            op: "queue-refresh",
                            where: "pages/Chat.tsx#followup-send",
                            fields: errorFields(err, { sessionId: session.sessionId, requestId: d.id }),
                          });
                        });
                      }
                      mirrorMainMessage(d.text);
                      toast("消息已加入执行队列，当前任务完成后将自动处理", { kind: "success" });
                    }
                  } else {
                    dispatchFollowupDraft(draftKey, {
                      kind: "add",
                      draft: {
                        id: d.id,
                        text: d.text,
                        at: Date.now(),
                        status: "error",
                        error: "发送失败：请重试或关闭该条",
                      },
                    });
                    log.warn("执行中追加消息未被受理", {
                      op: "followup-rejected",
                      where: "pages/Chat.tsx#followup-send",
                      fields: {
                        sessionId: session.sessionId,
                        requestId: d.id,
                        mode: steering ? "steer" : "queue",
                      },
                    });
                    toast("发送失败，请重试", { kind: "error" });
                  }
                })
                .catch((err: unknown) => {
                  log.error("执行中追加消息链路异常", {
                    op: "followup-send",
                    where: "pages/Chat.tsx#followup-send",
                    fields: errorFields(err, { sessionId: session.sessionId, requestId: d.id }),
                  });
                  toast("发送失败，请重试", { kind: "error" });
                });
              },
              onEdit: () => {
                if (d.status === "sending") return;
                dispatchFollowupDraft(draftKey, { kind: "remove", id: d.id });
                setText(d.text);
                inputRef.current?.focus();
              },
              onClose: () => dispatchFollowupDraft(draftKey, { kind: "remove", id: d.id }),
            }))}
            // 排队段：草稿发送后已进入 DSH 队列的消息（本地 FIFO 镜像）。
            // 编辑=updateQueue edit（保留位次，输入框回填后回车确认）；删除=updateQueue remove；
            // 提升=updateQueue steer 打断（仅执行中可用，Composer 置灰）；itemId 未回填前禁用。
            queued={session.queuedFollowups.map((q) => ({
              id: q.id,
              text: q.text,
              itemId: q.itemId,
              editing: editingQueueId === q.id,
              canSteer: session.working || session.streaming,
              onEdit: () => {
                if (!q.itemId) return;
                setEditingQueueId(q.id);
                setText(q.text);
                inputRef.current?.focus();
              },
              onEditCancel: () => setEditingQueueId(null),
              onRemove: () => {
                if (!q.itemId || !session.sessionId) return;
                const removeSessionId = session.sessionId;
                const removeItemId = q.itemId;
                const removeId = q.id;
                void rpc
                  .updateQueue({ sessionId: removeSessionId, itemId: removeItemId, action: { kind: "remove" } })
                  .then(() => {
                    session.removeQueuedFollowup(removeId);
                    if (editingQueueId === removeId) setEditingQueueId(null);
                  })
                  .catch((err: unknown) => {
                    log.warn("删除排队消息失败", {
                      op: "queue-remove",
                      where: "pages/Chat.tsx#queued-remove",
                      fields: errorFields(err, { sessionId: removeSessionId, itemId: removeItemId }),
                    });
                    if ((err as { code?: unknown })?.code === "session/queue-item-not-found") {
                      // 后端已无该项（已被 claim 执行 / 已消费）：本地镜像同步移除。
                      session.removeQueuedFollowup(removeId);
                      if (editingQueueId === removeId) setEditingQueueId(null);
                      toast("该消息已开始执行", { kind: "info" });
                    } else {
                      toast("删除失败：请重试", { kind: "error" });
                    }
                  });
              },
              onSteer: () => {
                if (!q.itemId || !session.sessionId) return;
                const steerSessionId = session.sessionId;
                const steerItemId = q.itemId;
                const steerId = q.id;
                void rpc
                  .updateQueue({ sessionId: steerSessionId, itemId: steerItemId, action: { kind: "steer" } })
                  .then(() => {
                    // steer 受理：该消息被打断为立即执行 → 移出排队镜像（随后 user/message 写入历史）。
                    session.removeQueuedFollowup(steerId);
                    if (editingQueueId === steerId) setEditingQueueId(null);
                    toast("已提升为立即执行", { kind: "info" });
                  })
                  .catch((err: unknown) => {
                    log.warn("提升排队消息失败", {
                      op: "queue-steer",
                      where: "pages/Chat.tsx#queued-steer",
                      fields: errorFields(err, { sessionId: steerSessionId, itemId: steerItemId }),
                    });
                    if ((err as { code?: unknown })?.code === "session/queue-item-not-found") {
                      session.removeQueuedFollowup(steerId);
                      if (editingQueueId === steerId) setEditingQueueId(null);
                    } else {
                      toast("提升失败：仅执行中可提升该消息", { kind: "error" });
                    }
                  });
              },
            }))}
            onAddFiles={attachments.addFiles}
            // `@`文件路径引用，添加本地路径引用
            onAddFileRef={(ref) => attachments.addPathRef(ref.path, ref.name)}
          />
        </div>
      )}
      {!selection.active && <div className={chat.disclaimer}>AI 生成内容仅供参考</div>}
        </div>
        {/* 右侧分屏：独立组件、懒加载；收起时不挂载，不占首屏体积。
            左边框是可拖拽分隔条：按住左右拖 = 调分屏宽度（全屏时隐藏）。
            顶栏是「横条」：最左收起、中间多 tab、最右全屏。 */}
        {splitOpen && (
          <>
            {!splitFull && (
              <div
                className={splitCss.splitter}
                role="separator"
                aria-orientation="vertical"
                aria-label="拖动调整分屏宽度"
                title="拖动调整分屏宽度"
                onPointerDown={onSplitterDown}
                onPointerMove={onSplitterMove}
                onPointerUp={onSplitterUp}
                onPointerCancel={onSplitterUp}
                onDoubleClick={() => setSplitWidth(null)}
              />
            )}
            <div
              className={
                splitFull ? `${splitCss.paneCol} ${splitCss.paneFull}` : splitCss.paneCol
              }
              style={
                splitFull
                  ? { width: "100%" }
                  : splitWidth === null
                    ? undefined
                    : { width: `${splitWidth}px` }
              }
            >
              {/* 分屏横条：与左侧标题栏同一行、同一高度（35px），底边线连成一条 */}
              <div className={splitCss.paneHead} data-selectable>
                {/* 多 tab：打开过的网址/文件各占一个，点击切换、✕ 单独关 */}
                <div className={splitCss.tabStrip} role="tablist" aria-label="分屏标签">
                  {splitTabs.map((t) => {
                    const name =
                      t.target.kind === "file"
                        ? (t.target.path.split(/[\\/]/).pop() ?? t.target.path)
                        : (() => {
                            try {
                              return new URL(t.target.url).host;
                            } catch {
                              return t.target.url;
                            }
                          })();
                    const active = t.id === activeTabId;
                    return (
                      <div
                        key={t.id}
                        role="tab"
                        aria-selected={active}
                        className={active ? `${splitCss.tab} ${splitCss.tabOn}` : splitCss.tab}
                        title={t.target.kind === "file" ? t.target.path : t.target.url}
                        onClick={() => setActiveTabId(t.id)}
                      >
                        <span className={splitCss.tabName}>{name}</span>
                        <button
                          type="button"
                          className={splitCss.tabClose}
                          aria-label="关闭此标签"
                          title="关闭此标签"
                          onClick={(e) => {
                            e.stopPropagation();
                            closeSplitTab(t.id);
                          }}
                        >
                          <IconClose />
                        </button>
                      </div>
                    );
                  })}
                </div>
                <div className={splitCss.paneActions}>
                  {splitTarget !== null && splitTarget.kind === "file" && (
                    <button
                      type="button"
                      className={splitCss.paneBtn}
                      title="打开所在目录"
                      aria-label="打开所在目录"
                      onClick={() => {
                        if (splitTarget !== null && splitTarget.kind === "file") {
                          const filePath = splitTarget.path;
                          void rpc.revealPath(filePath).catch((err: unknown) => {
                            log.warn("打开所在目录失败", {
                              op: "reveal-path",
                              where: "pages/Chat.tsx#splitPane",
                              fields: errorFields(err, { path: filePath }),
                            });
                          });
                        }
                      }}
                    >
                      <IconFolder />
                    </button>
                  )}
                  <button
                    type="button"
                    className={splitCss.paneBtn}
                    title="刷新"
                    aria-label="刷新"
                    disabled={splitTarget === null}
                    onClick={() => setRefreshToken((n) => n + 1)}
                  >
                    <IconRefresh />
                  </button>
                  {/* 复制：文件 tab 复制文本内容（SplitPane 就绪上报），没有内容退回复制路径/网址 */}
                  <button
                    type="button"
                    className={splitCss.paneBtn}
                    title={paneCopied ? "已复制" : "复制内容"}
                    aria-label="复制内容"
                    disabled={splitTarget === null}
                    onClick={() => void onPaneCopy()}
                  >
                    {paneCopied ? <IconCheck /> : <IconCopy />}
                  </button>
                  <button
                    type="button"
                    className={splitCss.paneBtn}
                    title={splitTarget !== null && splitTarget.kind === "file" ? "用默认应用打开" : "在系统浏览器打开"}
                    aria-label="在系统打开"
                    disabled={splitTarget === null}
                    onClick={() => {
                      if (splitTarget === null) return;
                      if (splitTarget.kind === "file") {
                        const filePath = splitTarget.path;
                        const fileLine = splitTarget.line ?? undefined;
                        void rpc.openFileAtLine(filePath, fileLine).catch((err: unknown) => {
                          log.warn("用默认应用打开文件失败", {
                            op: "open-file",
                            where: "pages/Chat.tsx#splitPane",
                            fields: errorFields(err, { path: filePath, line: fileLine ?? null }),
                          });
                        });
                        return;
                      }
                      const bridge = (
                        window as unknown as { __dasepOpenExternalSystem?: (u: string) => Promise<boolean> }
                      ).__dasepOpenExternalSystem;
                      if (typeof bridge === "function") void bridge(splitTarget.url);
                    }}
                  >
                    <IconExternal />
                  </button>
                  {/* 最右：全屏/还原（收起在横条最左；单 tab 关闭用 tab 上的 ✕） */}
                  <button
                    type="button"
                    className={splitCss.paneBtn}
                    title={splitFull ? "退出全屏（Esc）" : "全屏"}
                    aria-label={splitFull ? "退出全屏" : "全屏"}
                    onClick={() => setSplitFull((v) => !v)}
                  >
                    <IconFull exit={splitFull} />
                  </button>
                </div>
              </div>
              <Suspense fallback={<div className={splitCss.paneFallback}>分屏加载中…</div>}>
                <SplitPane target={splitTarget} refreshToken={refreshToken} onTextReady={onPaneTextReady} />
              </Suspense>
            </div>
          </>
        )}
      </div>
      {/* 权限申请栏，多选消息时置顶渲染
          多选模式 store 状态A，最多3条批量操作
          多选状态下替换底部输入区域 */}
      {selection.active && <PermissionAskBar rpc={rpc} sessionId={session.sessionId} working={session.working} />}
      {selection.active && (
        <MessageSelectionBar
          count={selection.count}
          onClose={selection.clear}
          actions={[
            ...(selection.mode === "favorite"
              ? [
                  {
                    key: "favorite",
                    label: "收藏",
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
                    label: "删除",
                    icon: "trash",
                    danger: true,
                    // 批量删除二次确认弹窗**保护**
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
          title="确认删除"
          description={
            <>
              即将删除选中<b>{selection.count}</b>条消息
              删除操作<strong>不可恢复</strong>
            </>
          }
          confirmText="确认"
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
