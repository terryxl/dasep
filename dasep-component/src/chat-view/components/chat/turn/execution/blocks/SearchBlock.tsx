/**
 * SearchBlock —— grep / glob 结果展开体，对齐 DSH
 * `ui-primitives/src/SearchBlock.tsx` + `models/search-card-model.ts`。
 *
 * DSH 两种 shape：
 *  - `matches`（grep）：按文件分组，文件头 + `行号: 命中内容`，命中行号可定位文件；
 *  - `paths`（glob）：每行一个路径。
 * 聊天档 `CHAT_SEARCH_MAX_LINES=8`，超出 head/tail 折叠；被截掉的完整结果文本
 * 作为 `recovery` 保留，点「查看完整结果」可恢复（DSH search-card-model#recovery）。
 *
 * dasep 只有扁平 resultText，所以这里用 `path:line:text` 正则反推分组（block-model.ts）；
 * 解析不出来的行退回路径列表，不丢内容。
 *
 * 2026-11-06 真机反馈：glob 返回相对路径，直接点会报「文件不存在」。这里给每个
 * FileTarget 传 `openPath = resolveSearchPath(model.baseDir, 相对路径)`：
 * 屏幕上仍是短文件名，打开动作才用补全后的绝对路径。
 */
import { useState } from "react";
import chat from "../../../../../styles/chat.module.scss";
import { CHAT_SEARCH_MAX_LINES, headTailCap, type SearchBlockModel, type SearchMatch } from "./block-model.ts";
import FileTarget from "../FileTarget.tsx";
import { resolveSearchPath } from "../search-lines.ts";
import { BlockHead, FoldToggle } from "./parts.tsx";

type Row =
  | { readonly type: "file"; readonly path: string }
  | { readonly type: "hit"; readonly path: string; readonly match: SearchMatch };

function toRows(files: readonly { path: string; matches: readonly SearchMatch[] }[]): Row[] {
  const out: Row[] = [];
  for (const file of files) {
    out.push({ type: "file", path: file.path });
    for (const match of file.matches) out.push({ type: "hit", path: file.path, match });
  }
  return out;
}

export default function SearchBlock({ model }: { model: SearchBlockModel }) {
  const [expanded, setExpanded] = useState(false);
  const [showRecovery, setShowRecovery] = useState(false);
  const rows = toRows(model.files);
  const source: readonly (Row | string)[] = model.shape === "matches" ? rows : model.paths;
  const cap = headTailCap<Row | string>(source, CHAT_SEARCH_MAX_LINES);
  const shown: readonly (Row | string)[] = expanded ? source : [...cap.head, ...cap.tail];
  const hitCount = model.files.reduce((n, f) => n + f.matches.length, 0);
  const raw = model.recovery ?? (model.shape === "matches"
    ? rows.map((r) => r.type === "file" ? r.path : `${r.path}:${r.match.line}: ${r.match.text}`).join("\n")
    : model.paths.join("\n"));
  const openPath = (p: string): string => resolveSearchPath(model.baseDir, p);

  return (
    <div className={chat.execBlk}>
      <BlockHead
        copy={raw}
        extra={
          <span className={chat.execBlkCount}>
            {model.shape === "matches" ? `${model.files.length} 个文件 · ${hitCount} 处命中` : `${model.paths.length} 个路径`}
          </span>
        }
      />
      <div className={chat.execBlkSearch}>
        {model.shape === "matches" ? (
          (shown as readonly Row[]).map((row, i) => row.type === "file" ? (
            <div className={chat.execBlkSearchFile} key={`f:${row.path}:${i}`}>
              <FileTarget path={row.path} openPath={openPath(row.path)} line={null} />
            </div>
          ) : (
            <div className={chat.execBlkSearchHit} key={`h:${row.path}:${row.match.line}:${i}`}>
              <FileTarget path={row.path} openPath={openPath(row.path)} line={row.match.line} compact />
              <span className={chat.execBlkSearchLineNo}>{row.match.line}:</span>
              <span className={chat.execBlkSearchText}>{row.match.text || " "}</span>
            </div>
          ))
        ) : (
          (shown as readonly string[]).map((p, i) => (
            <div className={chat.execBlkSearchPath} key={`p:${p}:${i}`}>
              <FileTarget path={p} openPath={openPath(p)} line={null} />
            </div>
          ))
        )}
      </div>
      <FoldToggle hidden={cap.hidden} expanded={expanded} onToggle={() => setExpanded((v) => !v)} />
      {model.recovery !== null && (
        <>
          <button
            type="button"
            className={chat.execBlkFold}
            onClick={(e) => { e.stopPropagation(); setShowRecovery((v) => !v); }}
          >
            {showRecovery ? "收起完整结果 ↑" : "查看完整结果 ↓"}
          </button>
          {showRecovery && <pre className={chat.execBlkRecovery}>{model.recovery}</pre>}
        </>
      )}
    </div>
  );
}
