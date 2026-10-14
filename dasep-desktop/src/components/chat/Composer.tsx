import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import QuickChips from "./QuickChips";
// 弹层 / 扩展类组件懒加载：独立 chunk，首屏不进主包（P1 性能优化）。
const ComposerPlus = lazy(() => import("./ComposerPlus"));
const ModelPicker = lazy(() => import("./ModelPicker"));
const WorkspaceFlow = lazy(() => import("./WorkspaceFlow"));
const PermissionPicker = lazy(() => import("./PermissionPicker"));
const SlashMenu = lazy(() => import("./SlashMenu"));
import type { SandboxMode } from "./PermissionPicker";
import { detectSlashTrigger, filterSlashGroups } from "./slash-menu.model";
import type { SlashItem } from "../../hooks/useSlashCommands";
import { useComposerPaste } from "../../hooks/useComposerPaste";
import { useSessionPermission } from "../../hooks/useSessionPermission";
import { useWorkspace } from "../../hooks/useWorkspace";
import { ICONS, IconCollapse, IconExpand } from "../icons";
import { useSlashCommands } from "../../hooks/useSlashCommands";
import home from "../../styles/home.module.scss";
import shell from "../../styles/layout.module.scss";

/** 输入框里一枚还活着的 slash 触发符（`/` 或 `、`）+ 当前高亮项。 */
interface SlashState {
  /** 触发符在输入框里的下标。 */
  start: number;
  /** 触发符之后、光标之前的文本——弹层按它过滤。 */
  query: string;
  /** 高亮项在过滤后拍平行里的下标。 */
  index: number;
}

/** 聊天窗口：textarea 输入 + 右侧「放大/收起 + 发送」竖排按钮 + 工具条（+号/工作空间/快捷键提示）+ 放大遮罩 */
export default function Composer({
  text,
  onText,
  inputRef,
  onPickQuick,
  hideQuickbar = false,
  quote,
  onOpenSettings,
  sessionId,
  onSend,
  onAddFiles,
  busy = false,
  onStop,
  askBar,
}: {
  text: string;
  onText: (v: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onPickQuick: (v: string) => void;
  hideQuickbar?: boolean;
  /** 引用回复上下文条：附着在聊天窗口上边框；点条目可定位回被引用的原消息。 */
  quote?: { text: string; onClose: () => void; onJump?: () => void };
  /** 打开设置弹窗并定位到指定页（如模型选择器「配置自定义模型」→ model 页）。 */
  onOpenSettings: (page?: string) => void;
  /** 当前真实会话 id：透传给模型选择器，使 selectModel 同步到该会话（缺省 = 首页，不绑定会话）。 */
  sessionId?: string | null;
  /** 提交一条消息（聊天页传入；缺省时维持原行为——只清空不提交，首页不受影响）。 */
  onSend?: (text: string) => void;
  /** 「+」弹层「上传文件或图片」选好文件后回调（交给聊天页暂存为待发送附件）。 */
  onAddFiles?: (files: File[]) => void;
  /** 生成中：发送键切换为「停止」。为 true 时按钮不置灰、点击走 onStop。 */
  busy?: boolean;
  /** 点击「停止」：中断当前模型输出。 */
  onStop?: () => void;
  /** 输入框盒内顶部插槽（首行）：只读档授权提示条等「附着在输入框上方、与之连体」的横条。 */
  askBar?: ReactNode;
}) {
  const [max, setMax] = useState(false);
  const [wsOpen, setWsOpen] = useState(false);
  const [permOpen, setPermOpen] = useState(false);
  const [slash, setSlash] = useState<SlashState | null>(null);
  const wsBtnRef = useRef<HTMLDivElement>(null);
  const permBtnRef = useRef<HTMLDivElement>(null);
  const { mode: permMode, setMode: setPermMode } = useSessionPermission(sessionId);
  const { wsName, wsLabel } = useWorkspace();
  // 弹层左边缘要对齐「聊天窗口」（即 .composer 本身），拿它的 rect 定位
  const composerRef = useRef<HTMLDivElement>(null);
  // 粘贴图片/文件 → 待发送附件：实现全在 hook 里，本组件只交出容器 ref 与回调
  // （与拖拽 ChatDropZone、`+` 选择 ComposerPlus 三条路汇入同一个 attachments.addFiles）。
  useComposerPaste({ root: composerRef, onAddFiles });
  // slash 目录只在菜单真的打开时才去拉（active = slash !== null）
  const { groups: slashGroups, status: slashStatus, error: slashError, reload: slashReload } = useSlashCommands(
    slash !== null,
  );
  // memo 住：悬停换高亮会重渲染，别因此重新过滤 / 换掉 groups 引用（会让列表重滚）
  const slashModel = useMemo(() => filterSlashGroups(slashGroups, slash?.query ?? ""), [slashGroups, slash?.query]);
  const slashItems = slashModel.items;
  // 供 window 上的 Esc 监听判断「菜单开着」——菜单开着时 Esc 归菜单，别顺手把放大窗也收了
  const menuOpen = slash !== null;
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
    setSlash((prev) => {
      if (hit === null) return null;
      if (prev !== null && prev.start === hit.start && prev.query === hit.query) return prev;
      return { ...hit, index: 0 };
    });
  };

  /** 选中一条：把触发符起的那段换成 `/name `，光标落到名字之后（菜单随之收起）。 */
  const pickSlash = (item: SlashItem | undefined) => {
    const el = inputRef.current;
    if (item === undefined || slash === null || el === null) return;
    const caret = el.selectionStart ?? text.length;
    const inserted = `/${item.name} `;
    onText(text.slice(0, slash.start) + inserted + text.slice(caret));
    setSlash(null);
    const at = slash.start + inserted.length;
    // 受控组件下一帧才落上新值，这里等一帧再放光标
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(at, at);
    });
  };

  // Esc：收起放大 / 关闭工作空间浮层。slash 菜单开着时不抢——那一层由输入框自己收
  // （用 ref 读，避免把 slash 放进依赖导致监听反复重挂）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !menuOpenRef.current) {
        setMax(false);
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
      <div className={max ? `${home.composer} ${home.max}` : home.composer} ref={composerRef}>
        {askBar}
        {quote && (
          <div className={home.quoteBar}>
            {/* 整条可点：定位回被引用的原消息（不取消引用）；✕ 仍只负责取消。 */}
            <button
              type="button"
              className={home.quoteJump}
              onClick={() => quote.onJump?.()}
              disabled={!quote.onJump}
              title={quote.onJump ? "定位到被引用的原消息" : undefined}
            >
              <span className={home.quoteText}>{quote.text}</span>
            </button>
            <button
              className={home.quoteClose}
              aria-label="取消引用"
              title="取消引用"
              onClick={quote.onClose}
            >
              {ICONS["close"]}
            </button>
          </div>
        )}
        {!hideQuickbar && (
          <div className={home.quickbar}>
            <QuickChips onPick={onPickQuick} />
          </div>
        )}
        <div className={home.cArea}>
          <textarea
            className={home.cInput}
            id="cInput"
            rows={3}
            ref={inputRef}
            value={text}
            placeholder="描述你要执行的业务任务，如：汇总本月采购对账单…"
            onChange={(e) => {
              onText(e.target.value);
              // 组字中间态不算数，等 compositionend 再判定
              if (composingRef.current) return;
              syncSlash(e.target.value, e.target.selectionStart ?? e.target.value.length);
            }}
            // 组字结束：此时 value 已经是落定后的文本，这里才是 `、` 真正的判定点
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              composingRef.current = false;
              syncSlash(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length);
            }}
            // 光标移动（点选 / 方向键）也要重新判定触发符：可能已滑出 token
            onSelect={(e) => {
              if (composingRef.current) return;
              const el = e.currentTarget;
              syncSlash(el.value, el.selectionStart ?? el.value.length);
            }}
            onKeyDown={(e) => {
              // 组字中一律让给输入法
              if (e.nativeEvent.isComposing) return;
              // 菜单开着时 Esc 只收菜单（含「没有匹配」的空态），不动放大窗
              if (slash !== null && e.key === "Escape") {
                e.preventDefault();
                setSlash(null);
                return;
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
              if (e.key === "Enter" && !e.shiftKey && text.trim()) {
                e.preventDefault();
                if (onSend) onSend(text);
                clear();
              }
            }}
          />
          <div className={home.cSide}>
            <button
              className={home.maxBtn}
              aria-label="放大聊天窗口"
              title={max ? "收起" : "放大"}
              onClick={() => setMax((v) => !v)}
            >
              {max ? <IconCollapse /> : <IconExpand />}
            </button>
            <button
              className={busy ? `${home.sendBtn} ${home.stop}` : home.sendBtn}
              disabled={!busy && !text.trim()}
              aria-label={busy ? "停止生成" : "发送"}
              title={busy ? "停止生成" : "发送"}
              onClick={() => {
                if (busy) {
                  onStop?.();
                  return;
                }
                if (!text.trim()) return;
                if (onSend) onSend(text);
                clear();
              }}
            >
              {busy ? ICONS["stop"] : ICONS["send"]}
            </button>
          </div>
        </div>
        <div className={home.cTools}>
          <ComposerPlus onPickFiles={onAddFiles} />
          <div className={`${home.tool} ${home.wsTool}`} id="wsTool" ref={wsBtnRef} title={`点击选择工作空间 · 当前：${wsName}`} onClick={() => setWsOpen((v) => !v)}>
            <span className={home.wsIc}>{ICONS["folder"]}</span>
            <span className={home.wsLabel}>{wsLabel}</span>
          </div>
          <WorkspaceFlow anchor={wsBtnRef.current} open={wsOpen} onOpenChange={setWsOpen} />
          {/* 权限档位：三选一（只读 / 工作目录写入 / 完全访问），作用于本会话 */}
          <div
            className={`${home.tool} ${home.wsTool}`}
            ref={permBtnRef}
            title="本会话权限范围：只读 / 工作目录写入 / 完全访问"
            style={{ padding: "0 14px" }}
            onClick={() => setPermOpen((v) => !v)}
          >
            <span className={home.wsIc}>{ICONS["shield"]}</span>
            <span className={home.wsLabel} style={{ fontWeight: 600 }}>
              {permMode === "read-only"
                ? "只读"
                : permMode === "danger-full-access"
                  ? "完全控制"
                  : permMode === "workspace-write"
                    ? "可写"
                    : "权限"}
            </span>
          </div>
          <ModelPicker onOpenSettings={onOpenSettings} sessionId={sessionId} />
        </div>
      </div>
      {max && <div className={`${shell.mask} ${shell.show}`} onClick={() => setMax(false)} />}
      {/* 权限档位三选一浮层（独立 portal 组件，定位在权限按钮正上方） */}
      {permOpen && (
        <PermissionPicker
          anchor={permBtnRef.current}
          current={permMode}
          onClose={() => setPermOpen(false)}
          onSelect={(m: SandboxMode) => {
            // 选完不自动关层：让用户看到选中态已切过来，可再改/手动点外部或 Esc 关。
            void setPermMode(m)
          }}
        />
      )}
      {/* 输入框里打了 `/` 或 `、`：在聊天窗口左上方弹出 DSH 命令/技能目录。
          数据来自 useSlashCommands（commands/list + skills/list），过滤与键盘由本组件驱动。 */}
      {slash !== null && (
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
      )}
      </>
      </Suspense>
  );
}