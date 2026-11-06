/**
 * ExecutionRow —— 执行块里的一行（思考 / 读取 / 写入 / 编辑 / 运行命令 / 其他工具）。
 *
 * 信息形态对齐 DSH 最新桌面版（ui-tool/ToolRow + ui-chat/ReasoningRow）：
 *  - 折叠：`[图标] 动词 · 摘要  [1KB +11 -0]  [退出码]  [打开文件]  [状态]  [箭头]`；
 *    2026-11-06 真机反馈：复制按钮先整体隐藏（SHOW_ROW_COPY=false，见 blocks/parts.tsx），
 *    改回 true 时统一在标题行靠右出现、展开区里不重复放；
 *  - 展开：**按展示块分发**（DSH ToolRow:334-442 的 9 类互斥卡片），见
 *    `./blocks/BlockView.tsx`；思考 / 中间输出仍走通用 markdown 段；
 *  - 思考行展开后只保留「思考」二字（正文已是全文，标题不再重复摘要），
 *    展开正文不显示内部「思考」段标题；
 *  - 展开体统一去背景、缩进、字色字号与折叠行标题一致；
 *  - 异常（对齐既有 ToolCard 口径）：失败 / 中断默认展开、错误段红字、
 *    HITL 审批挂起显示琥珀「待审批」。
 */
import { memo, useEffect, useState } from "react";
import chat from "../../../../styles/chat.module.scss";
import { ICONS } from "@dasep-ai/component";
import { MarkdownText } from "../../markdown/MarkdownText";
import type { ProcessDisplayMode } from "../../../../store/thinkingChainStore";
import { CHAT_DIFF_MAX_LINES, type ExecutionRowBody, type ExecutionRowModel } from "./row-model.ts";
import FileTarget from "./FileTarget.tsx";
import BlockView from "./blocks/BlockView.tsx";
import { CopyButton, SHOW_ROW_COPY } from "./blocks/parts.tsx";

/** diff 段：复用 MarkdownText 的 ```diff 着色（与现有 ToolCard 一致），只做行数折叠。
 *  仅在没有专用展示块时（兼容路径）使用。 */
function DiffBody({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const lines = text.split("\n");
  const rest = Math.max(0, lines.length - CHAT_DIFF_MAX_LINES);
  const shown = expanded ? text : lines.slice(0, CHAT_DIFF_MAX_LINES).join("\n");
  return (
    <div className={chat.execRowDiff}>
      <MarkdownText text={`\`\`\`diff\n${shown}\n\`\`\``} />
      {rest > 0 && (
        <button type="button" className={chat.execRowMore} onClick={() => setExpanded((v) => !v)}>
          {expanded ? "收起 ↑" : `… 其余 ${rest} 行`}
        </button>
      )}
    </div>
  );
}

function BodySection({ body }: { body: ExecutionRowBody }) {
  const isError = body.kind === "error" || body.tone === "error";
  return (
    <div className={chat.execRowSection}>
      {body.label !== "" && <div className={chat.execRowSectionTitle}>{body.label}</div>}
      {body.kind === "diff" ? (
        <DiffBody text={body.text} />
      ) : body.kind === "markdown" ? (
        <div className={chat.execRowMarkdown}><MarkdownText text={body.text} /></div>
      ) : (
        <pre className={isError ? chat.execRowPreError : chat.execRowPre}>{body.text}</pre>
      )}
    </div>
  );
}

/** 专用展示块之外仍需补的异常信息（错误码 / 中断说明），不能随卡片切换丢掉。 */
function isSupplement(body: ExecutionRowBody): boolean {
  return body.kind === "error" || body.label === "状态" || body.label === "错误码";
}

export interface ExecutionRowProps {
  readonly model: ExecutionRowModel;
  readonly mode: ProcessDisplayMode;
  readonly active: boolean;
}

function ExecutionRow({ model, mode, active }: ExecutionRowProps) {
  // 失败 / 中断 / 待审批默认展开：用户必须能看到失败原因（与 ToolCard 同口径）。
  const [open, setOpen] = useState(
    mode === "verbose" || mode === "detailed" || active || model.needsAttention,
  );
  useEffect(() => {
    if (mode === "verbose" || model.needsAttention) setOpen(true);
    else if (active) setOpen(true);
    else setOpen(mode === "detailed");
  }, [mode, active, model.needsAttention]);

  const toggle = (): void => {
    if (mode === "verbose") return;
    setOpen((v) => !v);
  };

  const icon = ICONS[model.iconKey] ?? ICONS["activity"];
  const approval = model.approval !== null;
  const shownState = approval ? "approval" : model.state;
  const stateIcon = approval
    ? ICONS["shield"]
    : model.state === "done" ? ICONS["check"]
    : model.state === "error" ? ICONS["alert"]
    : model.state === "interrupted" ? ICONS["stop"]
    : model.state === "running" ? ICONS["activity"]
    : null;

  const hasBlock = model.block !== undefined;
  const supplements = model.bodies.filter(isSupplement);
  // 展开的思考行：标题只留「思考」，正文已经是全文，不再重复摘要。
  const hideSummaryWhenOpen = open && model.variant === "thinking";
  // 执行块内所有行的展开体统一走 execRowBodyPlain：去背景、缩进、
  // 字色字号与折叠行标题一致（思考 / 命令 / 查找文件全部一致）。

  return (
    <div className={chat.execRow} data-state={shownState} data-open={open || undefined}>
      <div
        className={chat.execRowHead}
        role="button"
        tabIndex={0}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggle();
          }
        }}
        title={model.summary || model.verb}
        aria-expanded={open}
      >
        <span className={`${chat.execRowIcon} ${model.running ? chat.execIconLive : ""}`}>{icon}</span>
        <span className={chat.execRowVerb}>{model.verb}</span>
        {!hideSummaryWhenOpen && (
          <>
            <span className={chat.execRowSep}>·</span>
            {/* DSH ToolRow.tsx:225：details 卡展开时用 expandedSummary 替换折叠摘要。 */}
            <span className={chat.execRowSummary}>{
              open && model.block?.kind === "details" && model.block.expandedSummary !== null
                ? model.block.expandedSummary
                : model.summary
            }</span>
          </>
        )}
        {model.suffix !== "" && <span className={chat.execRowSuffix}>{model.suffix}</span>}
        {model.exitLabel !== null && <span className={chat.execRowExitBadge}>{model.exitLabel}</span>}
        {model.filePath !== null && <FileTarget path={model.filePath} line={model.fileLine} compact />}
        {model.variant === "tool" && (
          <span className={chat.execRowPhase}>{stateIcon}{model.stateLabel}</span>
        )}
        {/* 语言标签（rust / typescript …）放标题行靠右；复制当前按 SHOW_ROW_COPY 隐藏。 */}
        {model.lang && <span className={chat.execRowHeadLang}>{model.lang}</span>}
        {SHOW_ROW_COPY && model.copyText !== "" && (
          <span className={chat.execRowHeadCopy}><CopyButton text={model.copyText} /></span>
        )}
        <span className={`${chat.chainCaret} ${open ? chat.caretOpen : ""}`}>{ICONS["down"]}</span>
      </div>

      {open && (
        <div className={`${chat.execRowBody} ${chat.execRowBodyPlain}`}>
          {approval && (
            <div className={chat.execRowApproval}>
              <span className={chat.execRowApprovalIcon}>{ICONS["shield"]}</span>
              <span>已提交审核 · 单号 <b>{model.approval}</b> · 等待审批（通过后自动执行）</span>
            </div>
          )}

          {hasBlock ? (
            <>
              <BlockView model={model.block!} />
              {supplements.map((body, i) => <BodySection key={`s:${body.label}:${i}`} body={body} />)}
            </>
          ) : (
            <>
              {model.filePath !== null && (
                <div className={chat.execRowSection}>
                  <div className={chat.execRowSectionTitle}>文件</div>
                  <FileTarget path={model.filePath} line={model.fileLine} />
                </div>
              )}
              {model.bodies.map((body, i) => <BodySection key={`${body.label}:${i}`} body={body} />)}
            </>
          )}

          {model.variant === "tool" && model.running && (
            <div className={chat.execRowWaiting}>
              <span className={chat.execIconLive}>{ICONS["activity"]}</span>
              等待工具返回…
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default memo(ExecutionRow);
