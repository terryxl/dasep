import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import type { ReactNode, RefObject } from "react";
import QuickChips from "./QuickChips";
// 弹层 / 扩展类组件懒加载：独立 chunk，首屏不进主包（P1 性能优化）。
const ComposerPlus = lazy(() => import("./ComposerPlus"));
const ModelPicker = lazy(() => import("./ModelPicker"));
const ContextMeter = lazy(() => import("./ContextMeter"));
const WorkspaceFlow = lazy(() => import("@dasep-ai/component").then((m) => ({ default: m.WorkspaceFlow })));
const PermissionPicker = lazy(() => import("./PermissionPicker"));
const SlashMenu = lazy(() => import("./SlashMenu"));
const AtMenu = lazy(() => import("./AtMenu"));
const HashMenu = lazy(() => import("./HashMenu"));
import type { SandboxMode } from "./PermissionPicker";
import { detectSlashTrigger, filterSlashGroups } from "./slash-menu.model";
import {
  absolutePath,
  activeAtToken,
  baseNameOf,
  formatFileMention,
  mentionPath,
  removeToken,
  replaceToken,
  type ActiveAtToken,
  type AtCandidate,
} from "./at-menu.model";
// `#` 检索业务系统表单：触发识别与引用文本（数据源见 hooks/useBusinessForms）
import { activeHashToken, formatViewRef, type ActiveHashToken, findFormRefSpans, findSlashSpans, type LocatedView } from '@dasep-ai/common';
import { getDefaultLogger, sanitizeValue } from '@dasep-ai/common'
const log = getDefaultLogger("dasep-ui.composer")
// 已选中的 `#表单名` → 输入框里的标签底色（发送时同一份区间交给 pages/Chat 编码成 `<mcp>`）
// 提示词引用：`/名称` 与技能同款胶囊（镜像层上色），发送时展开成模板正文（见 prompt-ref.model.ts）
import { registerPromptRefs, findPromptRefSpans, expandPromptRefs } from './prompt-ref.model';
import type { SlashItem } from "../../hooks/useSlashCommands";
import { useComposerPaste } from "../../hooks/useComposerPaste";
import { useFileReferences } from "../../hooks/useFileReferences";
import { useBusinessForms } from "../../hooks/useBusinessForms";
import { useSessionPermission, PERMISSION_LABELS } from "../../hooks/useSessionPermission";
import { useSessionChatMode } from "../../hooks/useSessionChatMode";
import type { SessionScope } from "../../store/sessionStateStore.ts";
import { useWorkspace, ICONS } from '@dasep-ai/component'
import { useSlashCommands } from "../../hooks/useSlashCommands";
import {
  useFoldedPastes,
  scanMarkers,
  markerOfSlot,
  hitPasteSlotAt,
  syncPasteCaret,
  PASTE_BUBBLE_INSET,
} from "../../../components/PasteFold";
import paste from "../../../components/PasteFold.module.scss";
import home from "../../styles/home.module.scss";
import { useAutoResizeTextarea } from "../../../hooks/useAutoResizeTextarea.ts";

/** 输入框里一枚还活着的 slash 触发符（`/` 或 `、`）+ 当前高亮项。 */
interface SlashState {
  /** 触发符在输入框里的下标。 */
  start: number;
  /** 触发符之后、光标之前的文本——弹层按它过滤。 */
  query: string;
  /** 高亮项在过滤后拍平行里的下标。 */
  index: number;
}

/** 输入框里一枚还活着的 `@` token + 当前高亮项。 */
interface AtState extends ActiveAtToken {
  /** 高亮项在候选里的下标。 */
  index: number;
  /** 这份候选是不是「下钻」得来的（只有下钻才显示面包屑）。 */
  drilled: boolean;
}

/** 输入框里一枚还活着的 `#` token + 当前高亮项（`#` 没有下钻，故没有 drilled）。 */
interface HashState extends ActiveHashToken {
  /** 高亮项在候选里的下标。 */
  index: number;
}

/** 聊天窗口：textarea 输入 + 底部工具条（+号 / 工作空间 / 权限 / 模型选择）+ 右下角圆形发送键 */
export default function Composer({
  text,
  onText,
  inputRef,
  onPickQuick,
  hideQuickbar = false,
  quote,
  followups,
  queued,
  onOpenSettings,
  sessionId,
  conversationScope = "main",
  onSend,
  onAddFiles,
  onAddFileRef,
  busy = false,
  onStop,
  askBar,
  onLocateView,
  contextTokens,
  lastModel = null,
}: {
  text: string;
  onText: (v: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onPickQuick: (v: string) => void;
  hideQuickbar?: boolean;
  /** 引用回复上下文条：附着在聊天窗口上边框；点条目可定位回被引用的原消息。 */
  quote?: readonly { key: string; text: string; onClose: () => void; onJump?: () => void }[];
  /**
   * 执行中追加草稿条：与引用回复条同一范式附着在输入框上边框（执行中输入的追加问题
   * 先入队成待发草稿，确认后由 Chat 页走 `submit` 排队发送）。每条带 发送 / 编辑 / 关闭。
   */
  followups?: readonly {
    id: string;
    text: string;
    status: 'draft' | 'sending' | 'error';
    onSend: () => void;
    onEdit: () => void;
    onClose: () => void;
  }[];
  /**
   * 已排队段：草稿点「发送」后已进入 DSH 队列、等待执行的追加消息（与草稿条同范式）。
   * 每条带位次徽标 + 编辑（updateQueue edit）/ 删除（updateQueue remove）/ 提升（updateQueue
   * steer，仅 agent running 可用）；编辑中态由 Chat 页驱动（回填输入框 → 回车确认）。
   */
  queued?: readonly {
    id: string;
    text: string;
    itemId?: string;
    /** 编辑中：输入框已回填该条文本，等待回车确认（updateQueue edit）。 */
    editing: boolean;
    /** 是否可提升打断：agent 正在运行时才可。 */
    canSteer: boolean;
    onEdit: () => void;
    onEditCancel: () => void;
    onRemove: () => void;
    onSteer: () => void;
  }[];
  /** 打开设置弹窗并定位到指定页（如模型选择器「配置自定义模型」→ model 页）。 */
  onOpenSettings: (page?: string) => void;
  /** 当前真实会话 id：透传给模型选择器，使 selectModel 同步到该会话（缺省 = 首页，不绑定会话）。 */
  sessionId?: string | null;
  /**
   * 窗口归属（主任务对话 / 员工单聊 / 群聊）。本组件在三类窗口中可能被复用，
   * 它决定会话级状态（模型 / 模式 / 权限 / 工作空间）读哪个实例；默认 main。
   */
  conversationScope?: SessionScope;
  /** 提交一条消息（聊天页传入；缺省时维持原行为——只清空不提交，首页不受影响）。 */
  onSend?: (text: string) => void;
  /** 「+」弹层「上传文件或图片」选好文件后回调（交给聊天页暂存为待发送附件）。 */
  onAddFiles?: (files: File[]) => void;
  /**
   * 输入框 `@` 引用工作区文件后的回调：把该文件投进聊天页的**待发送附件横条**
   * （与 `onAddFiles` 同一条链路、同一张 chip），发送时由聊天页把 `path` 原样作为
   * `@路径` 写进提示词。
   * 缺省（如首页那份 Composer）= 没有附件通路 → 退回官方形态，把路径当文本写进草稿。
   */
  onAddFileRef?: (ref: { path: string; name: string }) => void;
  /** 生成中：发送键切换为「停止」。为 true 时按钮不置灰、点击走 onStop。 */
  busy?: boolean;
  /** 点击「停止」：中断当前模型输出。 */
  onStop?: () => void;
  /** 输入框盒内顶部插槽（首行）：只读档授权提示条等「附着在输入框上方、与之连体」的横条。 */
  askBar?: ReactNode;
  /** `#` 弹层行尾「数据引用」图标：跳全域数映对应表单页（缺省 = 首页那份 Composer 不出图标）。 */
  onLocateView?: (hit: LocatedView) => void;
  /** 上下文占用（2026-11-05，ContextMeter 数据源）：会话事件流最后一条 assistant/message 的
   *  inputTokens + cacheReadTokens；null = 尚无可显示用量（圆环整体不渲染）。 */
  contextTokens?: number | null;
  /**
   * 本会话上一轮实际使用的模型（`useChatSession#lastModel`）。历史会话没有显式选过模型时，
   * 模型按钮据此在目录加载前就能显示名字，不必等用户点开下拉。
   */
  lastModel?: { provider: string; model: string } | null;
}) {
  const [wsOpen, setWsOpen] = useState(false);
  const [permOpen, setPermOpen] = useState(false);
  const [slash, setSlash] = useState<SlashState | null>(null);
  // 输入框里打 `@`：引用工作区文件（候选来自 DSH 的 fileReferences，见 useFileReferences）
  const [at, setAt] = useState<AtState | null>(null);
  /** 「上一步是下钻」标志：下钻插入后由 onSelect → syncAt 消费一次，用来保住面包屑。 */
  const atDrillRef = useRef(false);
  /** 刚由「选定」写入的文本 + 光标：紧跟着那一次 sync 要跳过，否则菜单会自己又弹回来。 */
  const atInsertedRef = useRef<{ text: string; caret: number } | null>(null);
  /**
   * 输入框里打 `#`：检索业务系统表单（= 连接器 / MCP 入口，即「全域数映」左树的叶子）。
   * 数据来源与左树**共用同一个方法**，见 hooks/useBusinessForms。
   */
  const [hash, setHash] = useState<HashState | null>(null);
  /** 与 atInsertedRef 同理：选定 `#` 写入后那一次 sync 要跳过。 */
  const hashInsertedRef = useRef<{ text: string; caret: number } | null>(null);
  /**
   * 待落的光标位置。**必须等受控 value 更新之后**再 `setSelectionRange`：
   * 插入瞬间 textarea 的 value 还是旧文本，这时设光标会被浏览器夹回旧长度，
   * 下钻（要靠新光标位重算 `@` token）就会退回上一层。
   */
  const pendingCaretRef = useRef<number | null>(null);
  useEffect(() => {
    const caret = pendingCaretRef.current;
    if (caret === null) return;
    pendingCaretRef.current = null;
    const el = inputRef.current;
    if (el === null) return;
    el.focus();
    el.setSelectionRange(caret, caret);
  }, [text, inputRef]);
  const wsBtnRef = useRef<HTMLDivElement>(null);
  const permBtnRef = useRef<HTMLDivElement>(null);
  /**
   * 草稿里**已登记**的 `#表单名` 区间：输入框据它给整段上底色，让「#凭证管理」看起来
   * 是一枚标签而不是一串普通文字（发送时同一份区间在 `pages/Chat` 被编码成 `<mcp>` 块）。
   *
   * ⚠️ 只画**底色**（镜像层文字透明），草稿本身仍是纯文本 —— textarea 的光标 / 撤销 /
   * 输入法一概不受影响。前提是镜像层与 textarea 逐像素同排版（见 home.module.scss#.c-mirror）。
   */
  const refSpans = useMemo(() => findFormRefSpans(text), [text]);
  /** slash 命令区间（/doc-write 这类）：镜像层给它画与 `#表单名` 同款胶囊底。 */
  const slashSpans = useMemo(() => findSlashSpans(text), [text]);
  /** 提示词引用区间（/name 同款语法）：只认已登记（选中过）的，发送前展开成正文。 */
  const promptSpans = useMemo(() => findPromptRefSpans(text), [text]);
  // 粘贴折叠 v5（内联）：长粘贴不进 textarea，正文里只落一段 nbsp 占位串，
  // 镜像层在占位处画气泡 —— 气泡与已输入文字同行（用户口径）。folds 需在 refMarks 之前。
  const folds = useFoldedPastes();
  /** 正文里的全部占位区间（镜像渲染 + 点击/悬停命中检测共用）。 */
  const pasteSpans = useMemo(() => scanMarkers(text), [text, folds.items]);
  /** slot → 气泡预览文本（首行截断 40 字）。 */
  const pastePreview = useCallback(
    (slot: number): string => {
      const hit = folds.items.find((it) => it.slot === slot);
      if (hit === undefined) return "";
      const first = hit.text.split("\n", 1)[0] ?? "";
      return first.length > 40 ? `${first.slice(0, 40)}…` : first;
    },
    [folds.items],
  );
  /**
   * 镜像层的内容：普通文本原样，已登记的 `#表单名` / slash 命令包一层标签底色。
   *
   * 镜像层**文字透明**，只负责画底色 —— 真正被看见的字仍由 textarea 渲染，所以这里
   * 一个字符都不能多也不能少（末尾补一个零宽字符，免得结尾换行在块级容器里被吞掉，
   * 导致最后一行的高度与 textarea 差一行）。
   */
  const refMarks = useMemo(() => {
    // 四类区间合并（表单引用 .c-ref、slash 命令与提示词引用 .c-slash、粘贴占位 .paste-mark），
    // 按起点排序、互不重叠（占位是 nbsp 串，不会与触发符 token 重叠）。
    const marks = [
      ...refSpans.map((s) => ({ start: s.start, end: s.end, cls: home.cRef, slot: -1 })),
      ...slashSpans.map((s) => ({ start: s.start, end: s.end, cls: home.cSlash, slot: -1 })),
      ...promptSpans.map((s) => ({ start: s.start, end: s.end, cls: home.cSlash, slot: -1 })),
      ...pasteSpans.map((s) => ({ start: s.start, end: s.end, cls: paste.pasteMark, slot: s.id })),
    ].sort((a, b) => a.start - b.start);
    if (marks.length === 0) return text === "" ? null : [text];
    const out: (string | ReactNode)[] = [];
    let cursor = 0;
    for (const m of marks) {
      if (m.start < cursor) continue; // 重叠跳过（表单引用优先）
      if (m.start > cursor) out.push(text.slice(cursor, m.start));
      if (m.slot >= 0) {
        // 粘贴占位：span 里只有 nbsp（layout 中性、随镜像透明），气泡视觉是绝对定位
        // 子元素（不占排版空间 ⇒ 与 textarea 逐像素对齐不被破坏），预览文字可见。
        out.push(
          <span key={m.start} className={m.cls} data-paste-slot={m.slot}>
            {text.slice(m.start, m.end)}
            <span className={paste.pasteBubble}>
              <span className={paste.pastePreview}>{pastePreview(m.slot)}</span>
            </span>
          </span>,
        );
      } else {
        out.push(
          <span key={m.start} className={m.cls}>
            {text.slice(m.start, m.end)}
          </span>,
        );
      }
      cursor = m.end;
    }
    if (cursor < text.length) out.push(text.slice(cursor));
    out.push("\u200b");
    return out;
  }, [text, refSpans, slashSpans, promptSpans, pasteSpans, pastePreview]);
  const mirrorRef = useRef<HTMLDivElement>(null);
  /**
   * 输入框随内容长高：2 行起（空态与刚输入 1 行文本同高，不跳变）、
   * 最多 12 行，超过 12 行才出现竖滚动条。
   * `--sb`（滚动条宽度，供镜像层让位）也由这个 hook 一并维护 —— 必须在高度/overflow
   * 写完之后量，否则拿到的是上一帧的滚动条状态，标签底色会错一行。
   */
  useAutoResizeTextarea(inputRef, text);
  const { mode: permMode, setMode: setPermMode } = useSessionPermission(sessionId, conversationScope);
  // 会话模式（仅聊天 / 任务）：仅聊天时工具条上的授权档位换成不可点的「仅聊天」。
  const { mode: chatMode, setMode: setChatMode } = useSessionChatMode(sessionId, conversationScope);
  const chatOnly = chatMode === "chat";
  const { wsName, wsLabel } = useWorkspace(sessionId, conversationScope);
  // 弹层左边缘要对齐「聊天窗口」（即 .composer 本身），拿它的 rect 定位
  const composerRef = useRef<HTMLDivElement>(null);
  // 粘贴图片/文件 → 待发送附件：实现全在 hook 里，本组件只交出容器 ref 与回调
  // （与拖拽 ChatDropZone、`+` 选择 ComposerPlus 三条路汇入同一个 attachments.addFiles）。
  useComposerPaste({ root: composerRef, onAddFiles });
  /** onPaste 接管：把占位串插到光标处（受控组件：onText 落值 + rAF 摆光标）。 */
  const insertPasteMarker = useCallback(
    (marker: string) => {
      const el = inputRef.current;
      if (el === null) {
        onText(text + marker);
        return;
      }
      const start = el.selectionStart ?? text.length;
      const end = el.selectionEnd ?? start;
      onText(text.slice(0, start) + marker + text.slice(end));
      requestAnimationFrame(() => {
        el.focus();
        const caret = start + marker.length;
        el.setSelectionRange(caret, caret);
        // 粘贴后光标正落在占位串末尾：把竖线 caret 藏掉，别让它画在气泡里面
        syncPasteCaret(el, [{ start, end: caret }]);
      });
    },
    [text, onText],
  );
  /** 点击占位气泡：原位展开全文（占位串被替换），光标落在展开文本末尾。
   *  命中判定用**鼠标坐标**在镜像层气泡矩形里找（hitPasteSlotAt）：只有点在气泡本体上
   *  才展开；点在气泡后面的字 / 空白处（旧版按 caret 内含判定会误中，且点气泡右缘
   *  反而因 caret==end 不展开、竖线光标留在气泡里）都不会展开。
   *  展开后恢复 caret 颜色（占位期间可能被 syncPasteCaret 藏掉）。 */
  const expandPasteAt = useCallback(
    (el: HTMLTextAreaElement, slot: number | null) => {
      if (slot === null) return;
      const hit = pasteSpans.find((s) => s.id === slot);
      if (hit === undefined) return;
      const insert = folds.expandSlot(hit.id);
      if (insert === null) return;
      onText(text.slice(0, hit.start) + insert + text.slice(hit.end));
      requestAnimationFrame(() => {
        el.focus();
        const c = hit.start + insert.length;
        el.setSelectionRange(c, c);
        el.style.caretColor = "";
      });
    },
    [pasteSpans, folds, text, onText],
  );
  /** 悬停 ✕ 的定位态：坐标相对 .c-text-stack（left = 气泡左端内侧，避开圆角边框）。 */
  const [pasteDel, setPasteDel] = useState<{ slot: number; x: number; y: number } | null>(null);
  const pasteDelTimer = useRef<number | null>(null);
  /** textarea mousemove：命中占位气泡 → 定位 ✕（矩形取自镜像层的 data-paste-slot span）；
   *  同时把 textarea 光标切成小手（气泡是可点击的 —— mirror 层 pointer-events:none，
   *  cursor 只能借 textarea 本体切）。命中范围与气泡一致（占位 span 左右各内缩）。 */
  const onPasteHover = useCallback((e: ReactMouseEvent<HTMLTextAreaElement>) => {
    const stack = e.currentTarget.parentElement;
    const mirror =
      stack !== null && stack !== undefined
        ? stack.querySelector<HTMLElement>('[data-paste-mirror="1"]')
        : null;
    if (stack === null || stack === undefined || mirror === null || mirror === undefined) {
      e.currentTarget.style.cursor = "";
      setPasteDel(null);
      return;
    }
    const stackRect = stack.getBoundingClientRect();
    let next: { slot: number; x: number; y: number } | null = null;
    mirror.querySelectorAll<HTMLElement>("[data-paste-slot]").forEach((span) => {
      const r = span.getBoundingClientRect();
      if (
        e.clientX >= r.left + PASTE_BUBBLE_INSET - 2 &&
        e.clientX <= r.right - PASTE_BUBBLE_INSET + 2 &&
        e.clientY >= r.top - 2 &&
        e.clientY <= r.bottom + 2
      ) {
        next = {
          slot: Number(span.dataset.pasteSlot),
          x: r.left - stackRect.left + PASTE_BUBBLE_INSET + 2,
          y: r.top - stackRect.top + r.height / 2,
        };
      }
    });
    e.currentTarget.style.cursor = next !== null ? "pointer" : "";
    setPasteDel(next);
  }, []);
  /** ✕ 点击：删正文里的占位串 + 删条目。 */
  const removePasteAt = useCallback(
    (slot: number) => {
      const marker = markerOfSlot(slot);
      const at = text.indexOf(marker);
      if (at >= 0) onText(text.slice(0, at) + text.slice(at + marker.length));
      folds.removeSlot(slot);
      setPasteDel(null);
    },
    [text, onText, folds],
  );
  // slash 目录只在菜单真的打开时才去拉（active = slash !== null）
  const { groups: slashGroups, status: slashStatus, error: slashError, reload: slashReload } = useSlashCommands(
    slash !== null,
  );
  // memo 住：悬停换高亮会重渲染，别因此重新过滤 / 换掉 groups 引用（会让列表重滚）
  const slashModel = useMemo(() => filterSlashGroups(slashGroups, slash?.query ?? ""), [slashGroups, slash?.query]);
  const slashItems = slashModel.items;
  // `@` 候选：同样只在弹层打开时才去拉（active = at !== null），query 跟着 token 走。
  // `root` = 这批候选所属的工作区根（绝对路径）：文件选定后要拼成绝对路径再交给模型。
  const {
    items: atItems,
    root: atRoot,
    status: atStatus,
    error: atError,
    reload: atReload,
  } = useFileReferences(at !== null, sessionId, at?.query ?? "");
  // `#` 候选：同样只在弹层打开时才去拉（active = hash !== null）；数据源由 hook 动态加载
  const {
    items: hashItems,
    status: hashStatus,
    error: hashError,
    reload: hashReload,
  } = useBusinessForms(hash !== null, hash?.query ?? "");
  // 供 window 上的 Esc 监听判断「菜单开着」——菜单开着时 Esc 归菜单，别顺手把放大窗也收了
  const menuOpen = slash !== null || at !== null || hash !== null;
  const menuOpenRef = useRef(false);
  menuOpenRef.current = menuOpen;
  // 输入法组字中：此时不能判定触发符、也不能抢 Enter/方向键（否则会把「确认候选词」
  // 当成「选中命令」）。中文下 `、` 常常是组字产物，这条是必需的。
  const composingRef = useRef(false);

  /**
   * 同步触发符状态。光标移动（点选、方向键）也会调，所以当「触发符位置 + query」
   * 都没变时保留原有高亮下标，免得按一下 ↑ 就被重置回第一行。
   */
  const syncSlash = (draft: string, caret: number) => {
    const hit = detectSlashTrigger(draft, caret);
    // 三个触发符弹层互斥：这一处命中了就把另两个收掉（同一光标只可能属于一个 token）
    if (hit !== null) {
      setAt(null);
      setHash(null);
    }
    setSlash((prev) => {
      if (hit === null) return null;
      if (prev !== null && prev.start === hit.start && prev.query === hit.query) return prev;
      return { ...hit, index: 0 };
    });
  };

  /** 选中一条：把触发符起的那段换成目标文本（菜单随之收起）。
   *  - 提示词：登记正文 + 落下 `/名称 ` 引用（与技能同款胶囊，发送时展开成模板正文块）；
   *  - 技能/命令：替换为 `/name ` 引用，发送时由 DSH input-gate 分发注入。
   */
  const pickSlash = (item: SlashItem | undefined) => {
    const el = inputRef.current;
    if (item === undefined || slash === null || el === null) return;
    const caret = el.selectionStart ?? text.length;
    const isPrompt = item.kind === 'prompt' && item.content !== undefined && item.content !== '';
    if (isPrompt) {
      // 登记 name → 正文：发送时 expandPromptRefs 会把 `/名称` 展开成 `<prompt>` 块。
      registerPromptRefs([{ name: item.name, content: item.content! }]);
    }
    const inserted = `/${item.name} `;
    onText(text.slice(0, slash.start) + inserted + text.slice(caret));
    setSlash(null);
    // 受控组件：等 value 落定后由上面的 effect 放光标（在这里直接放会被夹回旧长度）
    pendingCaretRef.current = slash.start + inserted.length;
  };

  /**
   * 从「+ · 技能」子浮层点选技能：把 `/技能名 ` 引用插到光标处（与 `pickSlash` 同款语义，
   * 发送时由 DSH input-gate 分发注入技能）。光标落点交给 pendingCaretRef 的 effect 摆位。
   */
  const insertSkillRef = useCallback(
    (name: string) => {
      const el = inputRef.current;
      const caret = el?.selectionStart ?? text.length;
      const end = el?.selectionEnd ?? caret;
      const inserted = `/${name} `;
      onText(text.slice(0, caret) + inserted + text.slice(end));
      pendingCaretRef.current = caret + inserted.length;
    },
    [text, onText],
  );

  /**
   * 从「+ · 提示词」子浮层点选提示词：登记 name → 正文，并把 `/名称 ` 引用插到光标处。
   * 与 pickSlash 的提示词分支同语义——不登记正文的话发送时 expandPromptRefs 不会展开成块。
   */
  const insertPromptRef = useCallback(
    (name: string, content: string) => {
      registerPromptRefs([{ name, content }]);
      const el = inputRef.current;
      const caret = el?.selectionStart ?? text.length;
      const end = el?.selectionEnd ?? caret;
      const inserted = `/${name} `;
      onText(text.slice(0, caret) + inserted + text.slice(end));
      pendingCaretRef.current = caret + inserted.length;
    },
    [text, onText],
  );

  /** 从「+ · 业务系统」子浮层点选表单：把 `#"表单名" ` 引用插进输入框（与 `#` 弹层 pickHash 同款语义）。
   *  引用文本由 ComposerPlus 用 formatViewRef 组装好；formRefs 登记表由 useBusinessForms 的 loader 灌入。 */
  const insertFormRef = useCallback(
    (refText: string) => {
      const el = inputRef.current;
      const caret = el?.selectionStart ?? text.length;
      const end = el?.selectionEnd ?? caret;
      const inserted = `${refText} `;
      onText(text.slice(0, caret) + inserted + text.slice(end));
      pendingCaretRef.current = caret + inserted.length;
    },
    [text, onText],
  );

  /**
   * 同步 `@` token 状态。光标移动（点选 / 方向键）也会调，所以「token 区间 + query」
   * 都没变时保留原有高亮下标，免得按一下 ↑ 就被重置回第一行（与 {@link syncSlash} 同理）。
   */
  const syncAt = (draft: string, caret: number) => {
    // 刚由「选定」写进去的那一次：菜单是我们主动收的，别让它跟着自己又弹回来
    const inserted = atInsertedRef.current;
    if (inserted !== null && inserted.text === draft && inserted.caret === caret) {
      atInsertedRef.current = null;
      return;
    }
    const hit = activeAtToken(draft, caret);
    // 与另两个弹层互斥：这一处命中了就把 `/`、`#` 那两个收掉
    if (hit !== null) {
      setSlash(null);
      setHash(null);
    }
    const drilled = atDrillRef.current;
    atDrillRef.current = false;
    setAt((prev) => {
      if (hit === null) return null;
      if (prev !== null && prev.start === hit.start && prev.query === hit.query) return prev;
      // 同一个 token 往下钻（位置不变、路径变深）时留住面包屑；手敲路径一律不带
      const keepDrilled = drilled || (prev !== null && prev.start === hit.start ? prev.drilled : false);
      return { ...hit, index: 0, drilled: keepDrilled };
    });
  };

  /**
   * 同步 `#` token 状态（检索业务系统表单）。
   *
   * 比 `@` 简单：**没有下钻、没有引号、没有面包屑** —— 表单是平的，只有「选中」一个动作。
   * 光标移动时同样保留原有高亮下标（同 {@link syncAt} 的理由）。
   */
  const syncHash = (draft: string, caret: number) => {
    // 刚由「选定」写进去的那一次：菜单是我们主动收的，别让它跟着自己又弹回来
    const inserted = hashInsertedRef.current;
    if (inserted !== null && inserted.text === draft && inserted.caret === caret) {
      hashInsertedRef.current = null;
      return;
    }
    const hit = activeHashToken(draft, caret);
    // 与另两个弹层互斥：这一处命中了就把 `/`、`@` 那两个收掉
    if (hit !== null) {
      setSlash(null);
      setAt(null);
    }
    setHash((prev) => {
      if (hit === null) return null;
      if (prev !== null && prev.start === hit.start && prev.query === hit.query) return prev;
      return { ...hit, index: 0 };
    });
  };

  /** 一次同步三个触发符弹层（`/` 命令技能、`@` 引用文件、`#` 业务系统表单）—— 输入/组字结束/光标移动都走它。 */
  const syncMenus = (draft: string, caret: number) => {
    syncAt(draft, caret);
    syncSlash(draft, caret);
    syncHash(draft, caret);
  };

  /**
   * 选中一枚 `@` 候选。
   * @param candidate - 选中的文件 / 目录。
   * @param action - `select` 写入 mention 并收起菜单；`drill` 只把草稿里的路径写深一层，
   *   菜单留在原地继续列出子目录（行尾箭头 / Tab 走这个）。
   */
  const pickAt = (candidate: AtCandidate, action: "select" | "drill") => {
    if (at === null) return;
    const token: ActiveAtToken = { start: at.start, end: at.end, query: at.query, quoted: at.quoted };
    // 文件统一走**绝对路径**：交给模型的路径要自带位置信息（工作区根 + 候选相对路径）。
    // 目录保持相对形态 —— 下钻要靠草稿里的 `@dir/` token 一层层走，路径不是最终产物。
    const path = candidate.kind === "file" ? absolutePath(candidate.path, atRoot) : candidate.path;
    // **文件**：草稿里不落路径（一长串绝对路径挤在正文里没法看），改投进「待发送附件」
    // 横条 —— 与拖拽 / `+` 选进来的文件同一根横条、同一张 chip、同一个 ✕。
    // 它**不上传**（宿主机上本来就有这个文件），发送时把路径原样作为 `@路径` 写进提示词，
    // 模型据此自己用 read 工具去读。
    if (action === "select" && candidate.kind === "file" && onAddFileRef !== undefined) {
      const removed = removeToken(text, token);
      onText(removed.text);
      onAddFileRef({ path, name: baseNameOf(candidate.path) });
      pendingCaretRef.current = removed.caret;
      atInsertedRef.current = removed;
      setAt(null);
      return;
    }
    // 没有附件通路（如首页那份 Composer）→ 退回官方形态：把路径当文本写进草稿
    const mention = formatFileMention({ ...candidate, path }, at.quoted);
    // 路径含引号 / 控制字符时无法安全落进草稿，宁可什么都不做
    if (mention === undefined) return;
    const next = replaceToken(text, token, mention);
    onText(next.text);
    pendingCaretRef.current = next.caret;
    if (action === "drill") {
      // 下钻：菜单不关，**直接按新路径更新 token**——别指望 onSelect 重算：受控 value 落定
      // 前后光标都对不上（见 pendingCaretRef）。之后 onSelect 若真重算一次，结果与此一致。
      atDrillRef.current = true;
      setAt({ ...token, end: next.caret, ...mentionPath(mention), index: 0, drilled: true });
    } else {
      // 选定：把这次写入记下来，紧跟着的那次 sync 要跳过（否则菜单跟着自己又弹回来）
      atInsertedRef.current = next;
      setAt(null);
    }
  };

  /** 点面包屑回退：把该层的 mention 写回草稿，菜单保持打开（= 从那一层重新列）。 */
  const applyAtCrumb = (mention: string) => {
    if (at === null) return;
    const token: ActiveAtToken = { start: at.start, end: at.end, query: at.query, quoted: at.quoted };
    const next = replaceToken(text, token, mention);
    onText(next.text);
    pendingCaretRef.current = next.caret;
    atDrillRef.current = true;
    setAt({ ...token, end: next.caret, ...mentionPath(mention), index: 0, drilled: true });
  };

  /**
   * 选中一份表单：把 `#检索词` 换成 `#表单名 `（名字后带一个空格，方便接着写）。
   *
   * ⚠️ 只写**表单名**，不写系统 / 模块路径 —— 归属已经在弹层里显示给用户看过了，
   * 写进正文的应该是人话（`#凭证管理`），而不是一串 id 或路径。
   * 表单名含空白时写成 `#"…"`（见 `formatViewRef`），免得 token 被空格截断后又弹一次层。
   */
  const pickHash = (hit: LocatedView | undefined) => {
    if (hit === undefined || hash === null) return;
    const inserted = `${formatViewRef(hit.view.title)} `;
    const token: ActiveAtToken = { start: hash.start, end: hash.end, query: hash.query, quoted: false };
    const next = replaceToken(text, token, inserted);
    onText(next.text);
    setHash(null);
    // 受控组件：等 value 落定后由上面的 effect 放光标（在这里直接放会被夹回旧长度）
    pendingCaretRef.current = next.caret;
    // 记下这次写入：紧跟着的那次 sync 要跳过，否则菜单跟着自己又弹回来
    hashInsertedRef.current = next;
  };

  // Esc：关闭工作空间 / 权限浮层。slash 菜单开着时不抢——那一层由输入框自己收
  // （用 ref 读，避免把 slash 放进依赖导致监听反复重挂）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !menuOpenRef.current) {
        setWsOpen(false);
        setPermOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const clear = () => {
    onText("");
    inputRef.current?.focus();
  };

  return (
    <Suspense fallback={null}>
      <>
      <div className={home.composer} ref={composerRef}>
        {askBar}
        {/* 引用条：一条 = 原样式整行；多条 = 同一行平分宽度，每格独立跳转 + 独立 ✕。 */}
        {quote !== undefined && quote.length > 0 && (
          <div className={home.quoteBar}>
            {quote.map((it) => (
              <div key={it.key} className={home.quoteItem}>
                {/* 整格可点：定位回被引用的原消息（不取消引用）；✕ 只负责移除这一条。 */}
                <button
                  type="button"
                  className={home.quoteJump}
                  onClick={() => it.onJump?.()}
                  disabled={!it.onJump}
                  title={it.onJump ? "定位到被引用的原消息" : undefined}
                >
                  <span className={home.quoteText}>{it.text}</span>
                </button>
                <button
                  className={home.quoteClose}
                  aria-label="取消引用"
                  title="取消引用"
                  onClick={it.onClose}
                >
                  {ICONS["close"]}
                </button>
              </div>
            ))}
          </div>
        )}
        {!hideQuickbar && (
          <div className={home.quickbar}>
            <QuickChips onPick={onPickQuick} />
          </div>
        )}
        {/* 执行中追加草稿条：与引用回复条同范式，一格一条；右侧 发送/编辑/关闭 三操作。 */}
        {followups !== undefined && followups.length > 0 && (
          <div className={home.followupBar}>
            {followups.map((it) => (
              <div key={it.id} className={home.followupItem}>
                <span className={home.quoteText} title={it.text}>
                  {it.status === "error" ? `[发送失败] ${it.text}` : it.text}
                </span>
                <span className={home.followupOps}>
                  <button
                    type="button"
                    className={home.followupOp}
                    aria-label="发送这条追加消息"
                    title={it.status === "sending" ? "发送中…" : "发送"}
                    onClick={it.onSend}
                    disabled={it.status === "sending"}
                  >
                    {ICONS["send"]}
                  </button>
                  <button
                    type="button"
                    className={home.followupOp}
                    aria-label="编辑这条追加消息"
                    title="编辑"
                    onClick={it.onEdit}
                    disabled={it.status === "sending"}
                  >
                    {ICONS["pencil"]}
                  </button>
                  <button
                    type="button"
                    className={home.followupOp}
                    aria-label="取消这条追加消息"
                    title="取消"
                    onClick={it.onClose}
                  >
                    {ICONS["close"]}
                  </button>
                </span>
              </div>
            ))}
          </div>
        )}
        {/* 已排队段：草稿发送后已进入 DSH 队列的消息；位次徽标 + 编辑/删除/提升（提升仅运行中可用）。
            编辑中态：输入框已回填，回车确认走 updateQueue edit（见 Chat 页 onSend）。 */}
        {queued !== undefined && queued.length > 0 && (
          <div className={home.queuedBar}>
            {queued.map((it, idx) => (
              <div key={it.id} className={it.editing ? `${home.queuedItem} ${home.queuedItemEditing}` : home.queuedItem}>
                <span className={home.queuedBadge} title={it.itemId ? "已入 DSH 队列，按序执行" : "等待入队确认"}>
                  {idx + 1}
                </span>
                <span className={home.quoteText} title={it.text}>
                  {it.editing ? `编辑中 · 回车确认：${it.text}` : it.text}
                </span>
                <span className={home.followupOps}>
                  {it.editing ? (
                    <button
                      type="button"
                      className={home.followupOp}
                      aria-label="取消编辑"
                      title="取消编辑"
                      onClick={it.onEditCancel}
                    >
                      {ICONS["close"]}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className={home.followupOp}
                        aria-label="编辑这条已排队消息"
                        title="编辑（保留排队位次）"
                        onClick={it.onEdit}
                        disabled={it.itemId === undefined}
                      >
                        {ICONS["pencil"]}
                      </button>
                      <button
                        type="button"
                        className={home.followupOp}
                        aria-label="删除这条已排队消息"
                        title="删除"
                        onClick={it.onRemove}
                        disabled={it.itemId === undefined}
                      >
                        {ICONS["trash"]}
                      </button>
                      <button
                        type="button"
                        className={home.followupOp}
                        aria-label="提升为立即执行"
                        title={it.canSteer ? "打断当前执行，立即处理这条" : "仅执行中可提升"}
                        onClick={it.onSteer}
                        disabled={!it.canSteer || it.itemId === undefined}
                      >
                        {ICONS["bolt"]}
                      </button>
                    </>
                  )}
                </span>
              </div>
            ))}
          </div>
        )}
        <div className={home.cArea}>
          {/* 包一层 c-text-stack：镜像层的定位基准（无内边距、只包镜像+textarea+悬停 ✕）。 */}
          <div className={home.cTextStack}>
            {/* 标签底色镜像层：它的内容盒就是 textarea 的盒子（c-text-stack 无内边距，
                镜像层 absolute inset 0），所以四边各让开 padding 即可逐像素对齐。
                文字透明 ⇒ 只画 `#表单名` 的 chips 底色与粘贴占位气泡，字仍由下面那个
                textarea 画（编辑语义完全不变）。 */}
            <div className={home.cMirror} ref={mirrorRef} aria-hidden="true" data-paste-mirror="1">
              {refMarks}
            </div>
            <textarea
            className={home.cInput}
            id="cInput"
            rows={1}
            ref={inputRef}
            value={text}
            placeholder="我们一起工作吧！  # 引用业务系统表单，/ 调用指令与技能，@ 引用工作空间下文件"
            onPaste={(e) => {
              // 长文本粘贴 → 折叠成占位气泡（正文只落 nbsp 占位串，不插原文）；
              // 短文本/文件粘贴走默认行为
              const marker = folds.intercept(e);
              if (marker !== null) insertPasteMarker(marker);
            }}
            onClick={(e) => {
              // 点击占位气泡（按鼠标坐标命中气泡矩形）→ 原位展开全文；
              // 点气泡以外的位置只同步 caret 显隐，绝不展开
              const el = e.currentTarget;
              const mirror = el.parentElement?.querySelector<HTMLElement>('[data-paste-mirror="1"]') ?? null;
              const slot = hitPasteSlotAt(mirror, e.clientX, e.clientY);
              if (slot !== null) expandPasteAt(el, slot);
              else syncPasteCaret(el, pasteSpans);
            }}
            onMouseMove={onPasteHover}
            onMouseLeave={() => {
              // 移出 textarea 后 ✕ 稍候自清（立刻清会与「移向 ✕」打架：✕ 盖在
              // textarea 上层，移过去瞬间 textarea 会先收 mouseleave）
              if (pasteDelTimer.current !== null) window.clearTimeout(pasteDelTimer.current);
              pasteDelTimer.current = window.setTimeout(() => setPasteDel(null), 400);
            }}
            onChange={(e) => {
              // 一开始打字就无条件恢复竖线光标（打字时光标必然移出占位串内部）
              e.currentTarget.style.caretColor = "";
              onText(e.target.value);
              // 组字中间态不算数，等 compositionend 再判定
              if (composingRef.current) return;
              syncMenus(e.target.value, e.target.selectionStart ?? e.target.value.length);
            }}
            // 组字结束：此时 value 已经是落定后的文本，这里才是 `、` 真正的判定点
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              composingRef.current = false;
              syncMenus(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length);
            }}
            // 光标移动（点选 / 方向键）也要重新判定触发符：可能已滑出 token
            onSelect={(e) => {
              if (composingRef.current) return;
              const el = e.currentTarget;
              syncMenus(el.value, el.selectionStart ?? el.value.length);
              // 光标停在占位气泡里时藏掉竖线 caret（气泡是一整块，不该露光标）
              syncPasteCaret(el, pasteSpans);
            }}
            onKeyDown={(e) => {
              // 组字中一律让给输入法
              if (e.nativeEvent.isComposing) return;
              // 菜单开着时 Esc 只收菜单（含「没有匹配」的空态），不动放大窗
              if (e.key === "Escape") {
                if (hash !== null) {
                  e.preventDefault();
                  setHash(null);
                  return;
                }
                if (at !== null) {
                  e.preventDefault();
                  setAt(null);
                  return;
                }
                if (slash !== null) {
                  e.preventDefault();
                  setSlash(null);
                  return;
                }
              }
              // `#` 弹层打开且有候选：上下移动 / Enter 选定（焦点始终在 textarea；`#` 没有下钻）
              if (hash !== null && hashItems.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setHash((s) => (s === null ? s : { ...s, index: (s.index + 1) % hashItems.length }));
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setHash((s) =>
                    s === null ? s : { ...s, index: (s.index - 1 + hashItems.length) % hashItems.length },
                  );
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  pickHash(hashItems[hash.index] ?? hashItems[0]);
                  return;
                }
              }
              // `@` 弹层打开且有候选：上下移动 / Enter 选定 / Tab 下钻（焦点始终在 textarea）
              if (at !== null && atItems.length > 0) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setAt((s) => (s === null ? s : { ...s, index: (s.index + 1) % atItems.length }));
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setAt((s) =>
                    s === null ? s : { ...s, index: (s.index - 1 + atItems.length) % atItems.length },
                  );
                  return;
                }
                const active = atItems[at.index] ?? atItems[0];
                if (e.key === "Tab" && !e.shiftKey && active !== undefined && active.kind === "directory") {
                  e.preventDefault();
                  pickAt(active, "drill");
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey && active !== undefined) {
                  e.preventDefault();
                  pickAt(active, "select");
                  return;
                }
              }
              // slash 菜单打开且有候选时接管上下/确认键（焦点始终在 textarea，所以键在这里处理）
              if (slash !== null && slashItems.length > 0) {
                if (e.key === "ArrowDown" || (e.key === "Tab" && !e.shiftKey)) {
                  e.preventDefault();
                  setSlash((s) =>
                    s === null ? s : { ...s, index: (s.index + 1) % slashItems.length },
                  );
                  return;
                }
                if (e.key === "ArrowUp" || (e.key === "Tab" && e.shiftKey)) {
                  e.preventDefault();
                  setSlash((s) =>
                    s === null
                      ? s
                      : { ...s, index: (s.index - 1 + slashItems.length) % slashItems.length },
                  );
                  return;
                }
                if (e.key === "Enter") {
                  e.preventDefault();
                  pickSlash(slashItems[slash.index] ?? slashItems[0]);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey && (text.trim() || !folds.isEmpty)) {
                e.preventDefault();
                log.info("用户回车发送消息", { op: "send", where: "components/chat/Composer.tsx#onKeyDown", fields: { textLen: text.trim().length, preview: sanitizeValue(text.trim().slice(0, 120)) } });
                if (onSend) onSend(folds.compose(expandPromptRefs(text)));
                folds.clear();
                clear();
              }
            }}
            // 内滚动时镜像层跟着滚，否则超过三行后标签底色会停在原处
            onScroll={(e) => {
              const mirror = mirrorRef.current;
              if (mirror !== null) mirror.scrollTop = e.currentTarget.scrollTop;
            }}
          />
            {/* 悬停占位气泡时的 ✕（盖在 textarea 上层；left +3px 右移避开气泡边框） */}
            {pasteDel !== null && (
              <button
                type="button"
                className={paste.pasteDel}
                style={{ left: pasteDel.x, top: pasteDel.y }}
                aria-label="删除这条粘贴内容"
                title="删除"
                onClick={() => removePasteAt(pasteDel.slot)}
                onMouseEnter={() => {
                  if (pasteDelTimer.current !== null) {
                    window.clearTimeout(pasteDelTimer.current);
                    pasteDelTimer.current = null;
                  }
                }}
                onMouseLeave={() => setPasteDel(null)}
              >
                {ICONS["x"]}
              </button>
            )}
          </div>
        </div>
        {/* ⚠ 懒加载项一律「就地」包自己的 Suspense 边界（本仓其余懒加载都这么写）。
            只靠最外层那个大边界的话，React 回退时是给**整棵子树**加 display:none，
            表现就是首次点开任一弹层时「整张聊天卡片先隐藏再显示」（chunk 只有第一次要等）。
            fallback 一律 null：弹层/扩展项没加载完时本来就什么都不该显示。 */}
        <div className={home.cTools}>
          <Suspense fallback={null}>
            <ComposerPlus
              onPickFiles={onAddFiles}
              chatMode={chatMode}
              onChatModeChange={(m) => void setChatMode(m)}
              sessionId={sessionId ?? undefined}
              onInsertSkill={insertSkillRef}
              onInsertPrompt={insertPromptRef}
              onInsertForm={insertFormRef}
              onLocateView={onLocateView}
            />
          </Suspense>
          <div className={`${home.tool} ${home.wsTool}`} id="wsTool" ref={wsBtnRef} title={`点击选择工作空间 · 当前：${wsName}`} onClick={() => setWsOpen((v) => !v)}>
            <span className={home.wsIc}>{ICONS["folder"]}</span>
            <span className={home.wsLabel}>{wsLabel}</span>
          </div>
          <Suspense fallback={null}>
            <WorkspaceFlow anchor={wsBtnRef.current} open={wsOpen} onOpenChange={setWsOpen} sessionId={sessionId} conversationScope={conversationScope} />
          </Suspense>
          {/* 仅聊天：授权档位没有意义（一个工具都不带），此处只显示结果、不可点。
              切回「任务模式」后恢复成三选一浮层，默认仍是「工作目录写入」。 */}
          {chatOnly ? (
            <div
              className={`${home.tool} ${home.wsTool}`}
              title="仅聊天模式：不调用任何工具，也没有授权确认。点左上「+ → 模式」可切回任务模式。"
              style={{ padding: "0 14px", cursor: "default" }}
            >
              <span className={home.wsIc}>{ICONS["shield"]}</span>
              <span className={home.wsLabel} style={{ fontWeight: 600 }}>
                仅聊天
              </span>
            </div>
          ) : (
            <div
              className={`${home.tool} ${home.wsTool}`}
              ref={permBtnRef}
              title="本会话权限范围：只读 / 工作目录写入 / 完全访问"
              style={{ padding: "0 10px" }}
              onClick={() => setPermOpen((v) => !v)}
              onPointerEnter={() => void import("./PermissionPicker").catch(() => {})}
            >
              <span className={home.wsIc}>{ICONS["shield"]}</span>
              <span className={home.wsLabel} style={{ fontWeight: 600 }}>
                {/* 短名与设置页「默认操作权限」共用一份（PERMISSION_LABELS），别再各写一遍三元 */}
                {PERMISSION_LABELS[permMode] ?? "权限"}
              </span>
            </div>
          )}
          {/* 上下文用量小圆环（2026-11-05）：放模型选择左侧；无可显示数据时整体不渲染。 */}
          <Suspense fallback={null}>
            <ContextMeter usedTokens={contextTokens ?? null} />
          </Suspense>
          <Suspense fallback={null}>
            <ModelPicker onOpenSettings={onOpenSettings} sessionId={sessionId} scope={conversationScope} fallbackModel={lastModel} />
          </Suspense>
          {/* 发送键：工具条最右下角（模型选择器右侧），圆形包裹。
              生成中：输入框为空 → 显示「停止」并走 onStop 中断输出；
              一旦用户又输入了内容 → 切回「发送」（点击走 onSend 提交追加消息）。
              非生成中：始终「发送」，无内容时置灰。 */}
          {(() => {
            const hasInput = text.trim().length > 0 || !folds.isEmpty
            const showStop = busy === true && !hasInput
            return (
              <button
                className={showStop ? `${home.sendBtn} ${home.stop}` : home.sendBtn}
                disabled={!busy && !hasInput}
                aria-label={showStop ? "停止生成" : "发送"}
                title={showStop ? "停止生成" : "发送"}
                onClick={() => {
                  if (showStop) {
                    onStop?.();
                    return;
                  }
                  if (!hasInput) return;
                  if (onSend) onSend(folds.compose(expandPromptRefs(text)));
                  folds.clear();
                  clear();
                }}
              >
                {showStop ? ICONS["stop"] : ICONS["send"]}
              </button>
            )
          })()}
        </div>
      </div>
      {/* 权限档位三选一浮层（独立 portal 组件，定位在权限按钮正上方）。
          仅聊天时不渲染：那一刻按钮已换成不可点的「仅聊天」，留着浮层只会误导。 */}
      {permOpen && !chatOnly && (
        <Suspense fallback={null}>
          <PermissionPicker
            anchor={permBtnRef.current}
            current={permMode}
            onClose={() => setPermOpen(false)}
            onSelect={(m: SandboxMode) => {
              // 选完不自动关层：让用户看到选中态已切过来，可再改/手动点外部或 Esc 关。
              void setPermMode(m)
            }}
          />
        </Suspense>
      )}
      {/* 输入框里打了 `/` 或 `、`：在聊天窗口左上方弹出 DSH 命令/技能目录。
          数据来自 useSlashCommands（commands/list + skills/list），过滤与键盘由本组件驱动。 */}
      {slash !== null && (
        <Suspense fallback={null}>
          <SlashMenu
            anchor={composerRef.current}
            groups={slashModel.groups}
            activeIndex={slash.index}
            status={slashStatus}
            error={slashError}
            onPick={pickSlash}
            onHover={(index) =>
              // 同下标返回原对象：鼠标在行内移动时不必重渲染
              setSlash((s) => (s === null || s.index === index ? s : { ...s, index }))
            }
            onReload={slashReload}
          />
        </Suspense>
      )}
      {/* 输入框里打了 `#`：在聊天窗口左上方弹出「业务系统表单」（= 连接器 / MCP 的入口）。
          检索方法与「全域数映」左树**共用同一个**（data/reflect.ts#searchViews，见 useBusinessForms），
          外壳与 `@` 共用 MentionPanel，行渲染由 HashMenu 自己负责。 */}
      {hash !== null && (
        <Suspense fallback={null}>
          <HashMenu
            anchor={composerRef.current}
            items={hashItems}
            activeIndex={hash.index}
            status={hashStatus}
            error={hashError}
            onPick={pickHash}
            onLocateView={onLocateView}
            onHover={(index) => setHash((s) => (s === null || s.index === index ? s : { ...s, index }))}
            onReload={hashReload}
          />
        </Suspense>
      )}
      {/* 输入框里打了 `@`：在聊天窗口左上方弹出「引用工作区文件」。
          候选来自 DSH 的 fileReferences/list（见 useFileReferences），行渲染与插入由本组件驱动。 */}
      {at !== null && (
        <Suspense fallback={null}>
          <AtMenu
            anchor={composerRef.current}
            items={atItems}
            activeIndex={at.index}
            status={atStatus}
            error={atError}
            drilled={at.drilled}
            query={at.query}
            quoted={at.quoted}
            onPick={(candidate) => pickAt(candidate, "select")}
            onDrill={(candidate) => pickAt(candidate, "drill")}
            onCrumb={applyAtCrumb}
            onHover={(index) => setAt((s) => (s === null || s.index === index ? s : { ...s, index }))}
            onReload={atReload}
          />
        </Suspense>
      )}
      </>
      </Suspense>
  );
}