import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import QuickChips from "./QuickChips";
import ComposerPlus from "./ComposerPlus";
import ModelPicker from "./ModelPicker";
import WorkspacePicker from "./WorkspacePicker";
import DirectoryBrowser from "./DirectoryBrowser";
import CreateProjectDialog from "./CreateProjectDialog";
import Overlay from "./Overlay";
import { ICONS, IconCollapse, IconExpand } from "./icons";
import { useWorkspace } from "../hooks/useWorkspace";
import home from "../styles/home.module.scss";
import shell from "../styles/layout.module.scss";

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
  const wsBtnRef = useRef<HTMLDivElement>(null);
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

  // Esc：收起放大 / 关闭工作空间浮层
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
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
      <div className={max ? `${home.composer} ${home.max}` : home.composer}>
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
            onChange={(e) => onText(e.target.value)}
            onKeyDown={(e) => {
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