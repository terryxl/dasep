/**
 * FileTarget —— 执行块里「文件类工具」的目标路径打开入口。
 *
 * 对齐 DSH `ui-tool/.../ToolRow.tsx#FileTargetLink`（onOpenFile 注入）：读取 / 搜索 /
 * 写入 / 编辑的行与详情里，路径是可点的，点了在应用内打开文件。
 *
 * dasep 的落地方式（与模型回复侧 FileLink 完全同一套语义）：
 *  1. 先问聊天页挂的 `__dasepOpenFileInSplit({path,line})` 钩子 → 右侧分屏接管；
 *  2. 钩子不存在 / 返回 false / 抛错（模块前端等场景）→ 回退系统默认应用
 *     （`openLocalFile`，内部已 catch，不会把异常冒泡成 React 错误）。
 *
 * 2026-11-06 真机反馈：glob / grep 返回的是**相对路径**，宿主 `readLocalFile` 直接
 * `existsSync(path)`，传相对路径必然「文件不存在」。因此新增可选 `openPath`：
 * 显示仍用 `path` 的短名（用户熟悉的文件名），只有「打开」动作走 `openPath`
 * （由 `resolveSearchPath(baseDir, path)` 补全成绝对路径）。不传时行为与以前一致。
 *
 * 为什么独立成组件：执行块目录与 Chat.tsx / ChatHistory.tsx 解耦，钩子是全局约定而非
 * props 逐层透传，避免为了一个打开动作改动对话页面的 props 契约。
 * 事件里才访问 window —— SSR / 冒烟渲染不会出现 ReferenceError。
 */
import { memo, useEffect, useRef, useState, type MouseEvent, type KeyboardEvent } from "react";
import chat from "../../../../styles/chat.module.scss";
import { ICONS } from "@dasep-ai/component";
import { openLocalFile } from "../../markdown/fileActions.ts";
import { shortDisplayPath } from "./path.ts";

interface SplitHookWindow {
  __dasepOpenFileInSplit?: (req: { path: string; line?: number }) => boolean;
}

/** 钩子是否接管成功；任何异常都吞掉，让调用方安全回退。 */
function trySplit(path: string, line: number | null): boolean {
  if (typeof window === "undefined") return false;
  const hook = (window as unknown as SplitHookWindow).__dasepOpenFileInSplit;
  if (typeof hook !== "function") return false;
  try {
    return hook({ path, line: line ?? undefined }) === true;
  } catch {
    return false;
  }
}

export interface FileTargetProps {
  readonly path: string;
  readonly line: number | null;
  /** true = 只显示图标（折叠行尾），false = 图标 + 完整路径（展开区文件段）。 */
  readonly compact?: boolean;
  /** 打开用的完整绝对路径；不传则用 `path`（相对路径时由调用方补全）。 */
  readonly openPath?: string;
}

function FileTarget({ path, line, compact = false, openPath }: FileTargetProps) {
  const [hint, setHint] = useState<string | null>(null);
  const hintTimer = useRef<number | null>(null);
  const mounted = useRef(true);
  // 显示用短路径（Windows 盘符绝对路径压中段）；打开分屏与 title 仍用完整原始路径。
  const shown = shortDisplayPath(path);
  const label = line !== null ? `${shown}:${line}` : shown;
  const target = openPath !== undefined && openPath.trim() !== "" ? openPath : path;

  useEffect(() => () => {
    mounted.current = false;
    if (hintTimer.current !== null) window.clearTimeout(hintTimer.current);
  }, []);

  const open = async (): Promise<void> => {
    let message: string;
    if (trySplit(target, line)) {
      message = "已在右侧分屏打开";
    } else {
      // 不抛：fileActions 内部 catch + 记日志；没有分屏时至少能落到系统默认应用。
      await openLocalFile(target, line ?? undefined, "chat/turn/execution/FileTarget.tsx#open");
      message = "已尝试用系统默认应用打开";
    }
    // 异步回执可能晚于组件卸载（用户点了就切会话），卸载后不再 setState / 排定时器。
    if (!mounted.current) return;
    if (hintTimer.current !== null) window.clearTimeout(hintTimer.current);
    setHint(message);
    hintTimer.current = window.setTimeout(() => setHint(null), 2000);
  };

  const onClick = (e: MouseEvent<HTMLButtonElement>): void => {
    // 折叠行头是 role=button，不阻止冒泡会顺带把整行折叠/展开掉。
    e.stopPropagation();
    void open();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>): void => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    e.stopPropagation();
    void open();
  };

  return (
    <button
      type="button"
      className={`${chat.execRowFileLink} ${compact ? chat.execRowFileLinkCompact : ""}`}
      onClick={onClick}
      onKeyDown={onKeyDown}
      title={hint ?? `打开文件：${target}${line !== null ? `:${line}` : ""}（优先右侧分屏）`}
      aria-label={`打开文件 ${label}`}
    >
      {ICONS["filetext"]}
      {!compact && <span className={chat.execRowFilePath}>{label}</span>}
    </button>
  );
}

export default memo(FileTarget);
