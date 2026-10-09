import { useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import QuickChips from "./QuickChips";
import ComposerPlus from "./ComposerPlus";
import ModelPicker from "./ModelPicker";
import WorkspacePicker from "./WorkspacePicker";
import DirectoryBrowser from "./DirectoryBrowser";
import CreateProjectDialog from "./CreateProjectDialog";
import SlashMenu from "./SlashMenu";
import { detectSlashTrigger, filterSlashGroups } from "./slash-menu.model";
import type { SlashItem } from "../../hooks/useSlashCommands";
import Overlay from "../Overlay";
import { ICONS, IconCollapse, IconExpand } from "../icons";
import { useWorkspace } from "../../hooks/useWorkspace";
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
}: {
  text: string;
  onText: (v: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onPickQuick: (v: string) => void;
  hideQuickbar?: boolean;
  /** 引用回复上下文条：附着在聊天窗口上边框 */
  quote?: { text: string; onClose: () => void };
}) {
  const [max, setMax] = useState(false);
  const [wsOpen, setWsOpen] = useState(false);
  const [slash, setSlash] = useState<SlashState | null>(null);
  const wsBtnRef = useRef<HTMLDivElement>(null);
  // 弹层左边缘要对齐「聊天窗口」（即 .composer 本身），拿它的 rect 定位
  const composerRef = useRef<HTMLDivElement>(null);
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

  const {
    recent,
    currentPath,
    wsName,
    wsLabel,
    selectPath,
    createOpen,
    createName,
    createPath,
    setCreateName,
    openCreate,
    closeCreate,
    submitCreate,
    browseMode,
    listing,
    busy,
    error,
    picking,
    openPath,
    closeBrowser,
    createFolder,
    confirmPath,
    pickFolder,
  } = useWorkspace();

  // Esc：收起放大 / 关闭工作空间浮层。slash 菜单开着时不抢——那一层由输入框自己收
  // （用 ref 读，避免把 slash 放进依赖导致监听反复重挂）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !menuOpenRef.current) {
        setMax(false);
        setWsOpen(false);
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
    <>
      <div className={max ? `${home.composer} ${home.max}` : home.composer} ref={composerRef}>
        {quote && (
          <div className={home.quoteBar}>
            <span className={home.quoteText}>{quote.text}</span>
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
              className={home.sendBtn}
              disabled={!text.trim()}
              aria-label="发送"
              onClick={() => text.trim() && clear()}
            >
              {ICONS["send"]}
            </button>
          </div>
        </div>
        <div className={home.cTools}>
          <ComposerPlus />
          <div
            className={`${home.tool} ${home.wsTool}`}
            id="wsTool"
            ref={wsBtnRef}
            title={`点击选择工作空间 · 当前：${wsName}`}
            onClick={() => setWsOpen((v) => !v)}
          >
            <span className={home.wsIc}>{ICONS["folder"]}</span>
            <span className={home.wsLabel}>{wsLabel}</span>
          </div>
          {wsOpen && (
            <WorkspacePicker
              anchor={wsBtnRef.current}
              items={recent}
              currentPath={currentPath}
              onClose={() => setWsOpen(false)}
              onSelect={(path) => {
                selectPath(path);
                setWsOpen(false);
              }}
              onCreateNew={() => {
                setWsOpen(false);
                openCreate();
              }}
              onCreatePick={() => {
                setWsOpen(false);
                void pickFolder("pick");
              }}
            />
          )}
          <div className={home.cHint}>
            <span className={home.guard}>
              {ICONS["shield"]}写操作进入人工审批
            </span>
            <span>
              <kbd>/</kbd> 唤起 Skill
            </span>
            <span>
              <kbd>#</kbd> 引用知识库
            </span>
            <span>
              <kbd>@</kbd> 连接器
            </span>
          </div>
          <ModelPicker />
        </div>
      </div>
      {max && <div className={`${shell.mask} ${shell.show}`} onClick={() => setMax(false)} />}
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
      {/* 创建项目弹窗（项目名称 + 本地工作目录）。目录浏览器打开时它让位，
          关闭浏览器后再回来，已填内容保留。 */}
      {createOpen && !browseMode && (
        <CreateProjectDialog
          name={createName}
          path={createPath}
          busy={busy}
          error={error}
          onName={setCreateName}
          onPickFolder={() => void pickFolder("create")}
          onSubmit={() => void submitCreate()}
          onClose={closeCreate}
        />
      )}
      {/* 系统原生文件夹选择器打开期间：窗口点击已被系统挡住，但页面本身没被压住，
          补一层蒙层与自绘弹层保持一致的观感。创建项目弹窗自带蒙层时不再叠第二层。 */}
      {picking && !createOpen && <Overlay />}
      {/* 页面内目录浏览器（自绘模态层）：只在系统原生文件夹选择器不可用时兜底——
          原生窗口由 DSH 后端另起子进程打开、与我们的窗口无属主关系，不是模态，
          点页面就会被盖住。browse 能力不开任何窗口，背景真正锁死。 */}
      {browseMode && (
        <DirectoryBrowser
          listing={listing}
          mode={browseMode}
          busy={busy}
          error={error}
          onGo={openPath}
          onCreateFolder={createFolder}
          onConfirmPath={confirmPath}
          onClose={closeBrowser}
        />
      )}
    </>
  );
}