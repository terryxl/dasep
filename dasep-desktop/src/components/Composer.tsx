import { useEffect, useState } from "react";
import type { RefObject } from "react";
import QuickChips from "./QuickChips";
import ComposerPlus from "./ComposerPlus";
import { ICONS, IconCollapse, IconExpand } from "./icons";
import home from "../styles/home.module.scss";
import shell from "../styles/layout.module.scss";

/** 聊天窗口：textarea 输入 + 右侧「放大/收起 + 发送」竖排按钮 + 工具条（+号/工作空间/快捷键提示）+ 放大遮罩 */
export default function Composer({
  text,
  onText,
  inputRef,
  wsName,
  onCycleWs,
  onPickQuick,
  hideQuickbar = false,
}: {
  text: string;
  onText: (v: string) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  wsName: string;
  onCycleWs: () => void;
  onPickQuick: (v: string) => void;
  hideQuickbar?: boolean;
}) {
  const [max, setMax] = useState(false);

  // Esc：收起放大
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMax(false);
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
          <div className={`${home.tool} ${home.wsTool}`} id="wsTool" title={`点击切换工作空间 · 当前：${wsName}`} onClick={onCycleWs}>
            工作空间 <span className="caret">▾</span>
          </div>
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
            <span>
              <kbd>Enter</kbd> 发送
            </span>
          </div>
        </div>
      </div>
      {max && <div className={`${shell.mask} ${shell.show}`} onClick={() => setMax(false)} />}
    </>
  );
}