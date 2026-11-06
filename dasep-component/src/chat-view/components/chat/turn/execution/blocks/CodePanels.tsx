/**
 * Diff / Read / Code 三种「代码类」展示块。
 *
 * 对齐 DSH：
 *  - `ui-primitives/src/DiffBlock.tsx`：文件路径头 + 语言标签（图1 的 rust）、
 *    CHAT_DIFF_MAX_LINES=9 的 head/tail 折叠（各取一半，中间「… 其余 N 行」）、
 *    复制按钮、失败时下方补「输出」段。
 *  - `ui-primitives/src/ReadBlock.tsx`：带行号代码行、CHAT_READ_MAX_LINES=8 折叠、
 *    「显示 X of M」、复制 / 换行工具钮。
 *  - `ToolRow.tsx:414` variant='code'：CodeBlock(shiki) + 输出段。
 *
 * dasep 已有 `markdown/CodeBlock.tsx`（语言标签 / 行号 / 换行 / 复制 / shiki 高亮 /
 * `lang=diff` 逐行着色），**直接复用**它做底座 —— 既对齐 DSH 的信息密度，又保持
 * dasep 现有样式不变，不引入第二套代码块 UI。
 *
 * `defaultWrapped`：执行块里的长路径 / 长 diff 行默认换行。CodeBlock 全局默认是
 * `white-space: pre` + `overflow-x: auto`，不换行会把整个执行块宽度撑破、出现横向
 * 滚动条；这里只改执行块内的初始态，用户仍可点头部按钮切回不换行。
 */
import { useState } from "react";
import chat from "../../../../../styles/chat.module.scss";
import { CodeBlock } from "../../../markdown/CodeBlock";
import {
  CHAT_DIFF_MAX_LINES, CHAT_READ_MAX_LINES, headTailCap,
  type DiffBlockModel, type ReadBlockModel, type CodeBlockModel,
} from "./block-model.ts";
import { BlockHead, FoldToggle, IoCard, BlockNote } from "./parts.tsx";

export function DiffBlockView({ model }: { model: DiffBlockModel }) {
  const [expanded, setExpanded] = useState(false);
  const lines = model.text.replace(/\n$/, "").split("\n");
  const cap = headTailCap(lines, CHAT_DIFF_MAX_LINES);
  const shown = expanded
    ? lines.join("\n")
    : [...cap.head, ...(cap.hidden > 0 ? [`⋯ 折叠 ${cap.hidden} 行`] : []), ...cap.tail].join("\n");

  return (
    <div className={chat.execBlk}>
      <BlockHead path={model.path} lang={model.lang || "diff"} copy={model.text} />
      <div className={chat.execBlkCode}>
        <CodeBlock code={shown} lang="diff" defaultWrapped noScroll scrollOpen={expanded} />
      </div>
      <FoldToggle hidden={cap.hidden} expanded={expanded} onToggle={() => setExpanded((v) => !v)} />
      {model.errorOutput !== null && (
        <IoCard output={model.errorOutput} outputLabel="输出" error copy={model.errorOutput} />
      )}
    </div>
  );
}

export function ReadBlockView({ model }: { model: ReadBlockModel }) {
  const [expanded, setExpanded] = useState(false);
  const cap = headTailCap(model.lines, CHAT_READ_MAX_LINES);
  const shownLines = expanded
    ? model.lines
    : [...cap.head, ...(cap.hidden > 0 ? [`⋯ 折叠 ${cap.hidden} 行`] : []), ...cap.tail];
  const raw = model.lines.join("\n");

  return (
    <div className={chat.execBlk}>
      <BlockHead
        path={model.path}
        lang={model.lang || "text"}
        copy={raw}
        extra={cap.hidden > 0 && (
          <span className={chat.execBlkCount}>显示 {Math.min(model.total, CHAT_READ_MAX_LINES)} of {model.total}</span>
        )}
      />
      <div className={chat.execBlkCode}>
        <CodeBlock code={shownLines.join("\n")} lang={model.lang || "text"} defaultWrapped noScroll scrollOpen={expanded} />
      </div>
      <FoldToggle hidden={cap.hidden} expanded={expanded} onToggle={() => setExpanded((v) => !v)} />
    </div>
  );
}

export function CodeBlockView({ model }: { model: CodeBlockModel }) {
  return (
    <div className={chat.execBlk}>
      <BlockHead lang={model.lang} copy={model.code} />
      {model.code !== "" && (
        <div className={chat.execBlkCode}>
          <CodeBlock code={model.code} lang={model.lang} defaultWrapped noScroll scrollOpen />
        </div>
      )}
      <IoCard output={model.output} outputLabel="输出" error={model.error} copy={model.code} />
      {model.code === "" && model.output === "" && <BlockNote>（无内容）</BlockNote>}
    </div>
  );
}
