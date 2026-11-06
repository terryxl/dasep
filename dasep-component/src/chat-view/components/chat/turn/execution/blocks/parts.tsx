/**
 * 展示块共享零件 —— 对齐 DSH `CodeToolbar` / `FoldToggle` / `ToolRow.ioCard` 的公共外形。
 *
 * 所有块都靠这几个零件拼：块头（路径 + 语言）、head/tail 折叠按钮、输入/输出两段卡。
 * 样式全部走 chat.module.scss 末尾新增的 `execBlk*` 类。
 *
 * 2026-11-05 真机反馈：复制按钮统一挪到**折叠行标题那一行靠右**，块头 / IO 卡里
 * 不再各放一个（COPY_IN_ROW_HEAD）。块头也不再 sticky 浮动。
 * 2026-11-06：复制先整体隐藏（SHOW_ROW_COPY），CopyButton 内统一收口。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import chat from "../../../../../styles/chat.module.scss";
import { ICONS } from "@dasep-ai/component";
import { copyText } from "../clipboard.ts";
import FileTarget from "../FileTarget.tsx";

/** 复制按钮与语言标签只在折叠行标题右侧出现一次，块内不再重复。 */
export const COPY_IN_ROW_HEAD = true;
export const LANG_IN_ROW_HEAD = true;
/**
 * 2026-11-06 真机反馈：复制按钮先整体隐藏（「把复制先隐藏掉吧」）。
 * 改回 true 即恢复：标题行一个、代码块头部一个，其余位置不重复。
 * 只是显示开关，不做删除，方便以后一行代码恢复。
 */
export const SHOW_ROW_COPY = false;

/** 复制钮（DSH TerminalBlock.tsx:263 / CodeToolbar）；挂在 ExecutionRow 的 head 行，当前隐藏。 */
export function CopyButton({ text, label = "复制" }: { text: string; label?: string }) {
  const [state, setState] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => {
    mounted.current = false;
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  const onClick = async (): Promise<void> => {
    const ok = await copyText(text);
    if (!mounted.current) return;
    setState(ok ? "已复制" : "复制失败");
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { if (mounted.current) setState(null); }, 1600);
  };
  // 2026-11-06 真机反馈：「把复制先隐藏掉吧」。所有调用方（折叠行标题 / 终端块头 /
  // IO 卡 / 块头）统一在这里收口，避免逐个入口漏改；SHOW_ROW_COPY 改回 true 即恢复。
  if (!SHOW_ROW_COPY) return null;
  return (
    <button
      type="button"
      className={chat.execBlkCopy}
      onClick={(e) => { e.stopPropagation(); void onClick(); }}
      title={`${label}全部内容`}
    >
      {ICONS["copy"]}
      {state ?? label}
    </button>
  );
}

/** DSH FoldToggle：「… 其余 N 行」/「收起」。 */
export function FoldToggle({
  hidden, expanded, onToggle, unit = "行",
}: { hidden: number; expanded: boolean; onToggle: () => void; unit?: string }) {
  if (hidden <= 0) return null;
  return (
    <button
      type="button"
      className={chat.execBlkFold}
      onClick={(e) => { e.stopPropagation(); onToggle(); }}
    >
      {expanded ? "收起 ↑" : `… 其余 ${hidden} ${unit}`}
    </button>
  );
}

/** 块头：文件路径（可点开右侧分屏）+ 语言标签 + 计数；复制已挪到折叠行标题。 */
export function BlockHead({
  path, line, lang, copy, extra,
}: {
  path?: string | null;
  line?: number | null;
  lang?: string;
  copy?: string;
  extra?: ReactNode;
}) {
  const showCopy = copy !== undefined && !COPY_IN_ROW_HEAD;
  const showLang = lang !== undefined && lang !== "" && !LANG_IN_ROW_HEAD;
  if (!path && !showLang && !showCopy && !extra) return null;
  return (
    <div className={chat.execBlkHead}>
      {path && <FileTarget path={path} line={line ?? null} />}
      {showLang && <span className={chat.execBlkLang}>{lang}</span>}
      {extra}
      {showCopy && <span className={chat.execBlkHeadSpacer} />}
      {showCopy && <CopyButton text={copy!} />}
    </div>
  );
}

/** DSH ioCard：输入 / 输出两段，中间一道分隔线，输出错误时标红。 */
export function IoCard({
  input, output, inputLabel = "输入", outputLabel = "输出", error = false, copy,
}: {
  input?: string | null;
  output?: string | null;
  inputLabel?: string;
  outputLabel?: string;
  error?: boolean;
  copy?: string;
}) {
  const hasInput = input !== null && input !== undefined && input !== "";
  const hasOutput = output !== null && output !== undefined && output !== "";
  if (!hasInput && !hasOutput) return null;
  return (
    <div className={chat.execBlkIoCard}>
      {copy !== undefined && !COPY_IN_ROW_HEAD && (
        <div className={chat.execBlkIoCopy}><CopyButton text={copy} /></div>
      )}
      {hasInput && (
        <div className={chat.execBlkIoSection}>
          <span className={chat.execBlkIoLabel}>{inputLabel}</span>
          <pre className={chat.execBlkIoText}>{input}</pre>
        </div>
      )}
      {hasInput && hasOutput && <span className={chat.execBlkIoDivider} aria-hidden />}
      {hasOutput && (
        <div className={chat.execBlkIoSection}>
          <span className={chat.execBlkIoLabel}>{outputLabel}</span>
          <pre className={`${chat.execBlkIoText} ${error ? chat.execBlkIoTextError : ""}`} data-error={error || undefined}>{output}</pre>
        </div>
      )}
    </div>
  );
}

/** 说明性小字（图片数据缺失、截断脚注等）。 */
export function BlockNote({ children }: { children: ReactNode }) {
  if (!children) return null;
  return <div className={chat.execBlkNote}>{children}</div>;
}
