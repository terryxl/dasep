/**
 * StepRow —— 执行过程里的单步行（工具调用 / 工具结果 / 临时输出 / 后续思考过程）。
 *
 * 「模型回复」（中间输出，reply）与 思考 同款交互（2026-11-06 用户定版）：
 *  - 折叠：标题行 = [图标] 模型回复 · 首句预览（超出省略），可点击展开；
 *  - 展开：标题只留「模型回复」，正文缩进、字号/字色与 思考 一致；
 *  - 正文走 MarkdownText；超长（如代码）默认限高，底部「其余 N 行 ↓」展开、「收起 ↑」收回
 *    （对齐 ExecutionRow 的 DiffBody 交互）；字号/字色/缩进复用 思考 的 .thinkingDetail。
 * 其余（思考/工具/结果）保持原 <pre> 渲染，仅本组件内部使用。
 */
import { memo, useEffect, useState, type ReactNode } from "react";
import chat from "../../../styles/chat.module.scss";
import { ICONS } from "@dasep-ai/component"
import { MarkdownText } from "../markdown/MarkdownText";
import type { TurnStep } from "./useTurns";
import type { ProcessDisplayMode } from "../../../store/thinkingChainStore";

const KIND_META: Record<TurnStep["kind"] | "thinking", { label: string; icon: ReactNode }> = {
  thinking: { label: "深度思考", icon: ICONS["sparkles"] },
  reply: { label: "模型回复", icon: ICONS["chat"] },
  tool: { label: "工具调用", icon: ICONS["bolt"] },
  toolResult: { label: "执行结果", icon: ICONS["check"] },
};

/** 标题固定为四字词（不附带工具名 / 重复词）。 */
const TITLE_FIX: Partial<Record<TurnStep["kind"] | "thinking", string>> = {
  tool: "工具调用",
  toolResult: "执行结果",
};

/** 折叠预览：取首句（到句末标点 / 换行）；超出由 CSS 省略号截断。 */
function firstSentence(text: string): string {
  const flat = text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .replace(/^\s*\n/, "")
    .trim();
  const m = flat.match(/^(.*?[。！？!?；;\n])/);
  return m ? m[1].trim() : flat;
}

/** 模型回复正文超出行数阈值：超过则默认限高 + 「其余 N 行」展开按钮（对齐 DiffBody）。 */
const REPLY_CLIP_LINES = 12;

/**
 * 「模型回复」正文（2026-11-06 用户定版）：
 *  - 限高裁剪：超过 REPLY_CLIP_LINES 行则默认只露固定高度（.replyClip），底部「其余 N 行 ↓」展开；
 *  - 展开后「收起 ↑」收回限高（固定高度 + 内部滚动条，不撑高，2026-11-06 消息 D）；
 *  - 字号/字色/缩进与 思考 一致（复用 .thinkingDetail 的 13px / var(--text-3) / 22px），
 *    通过外层 .replyMarkdown 让 MarkdownText 的哈希 .markdown 继承父级字号/字色（2026-11-06 消息 C）。
 */
function ReplyBody({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const lines = text.split("\n").length;
  const long = lines > REPLY_CLIP_LINES;
  const bodyClass = [
    chat.thinkingDetail,
    chat.replyMarkdown,
    long && !expanded ? chat.replyClip : "",
    expanded ? chat.replyExpanded : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={chat.replyWrap}>
      <div className={bodyClass}>
        <MarkdownText text={text} />
      </div>
      {long && (
        <button
          type="button"
          className={chat.replyMore}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? "收起 ↑" : `其余 ${lines - REPLY_CLIP_LINES} 行 ↓`}
        </button>
      )}
    </div>
  );
}

function StepRow({
  step,
  active,
  mode,
}: {
  step: TurnStep | { kind: "thinking"; title: string; detail: string; at: number; seq: number; callId: null };
  /** 是否正在执行这一步（仅当未传 mode 时用于决定默认展开态）。 */
  active: boolean;
  /** 工作步骤展示模式：详细 / 完全展开 → 内容默认展开；标准 → 折叠（标题恒在）；未传 → 回落 active 行为。 */
  mode?: ProcessDisplayMode;
}) {
  // 展开态由「工作步骤展示」模式决定：
  //  - 详细 / 完全展开 → 内容默认展开；
  //  - 标准 → 折叠（标题「思考过程 / 模型回复」恒显示，内容收起）；
  //  - 未传 mode（兼容旧调用）→ 回落原 active 行为（执行中展开、完成后折叠）。
  const initOpen = mode === undefined ? active : mode === "detailed" || mode === "verbose";
  const [open, setOpen] = useState(initOpen);
  useEffect(() => {
    setOpen(initOpen);
  }, [initOpen]);
  const meta = KIND_META[step.kind];
  const hasDetail = step.detail.length > 0;

  // 无内容的步骤（如纯工具中转、无正文的模型回复）整行不展示。
  if (!hasDetail) return null;

  // 「模型回复」固定标题；其余走 TITLE_FIX 或事件自带 title。
  const title = step.kind === "reply" ? "模型回复" : (TITLE_FIX[step.kind] ?? step.title);
  // 折叠空行（2026-11-04 用户反馈「每一段怎么有间距」）：思考正文段落间夹着空行，
  // <pre> 会原样渲染成大片留白。连续空行压成单个换行：仍分段，但不再空一行。
  const body = step.detail
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .replace(/^\s*\n/, "")
    .trimEnd();

  const replyPreview = step.kind === "reply" ? firstSentence(body) : "";

  // 「模型回复」正文走 ReplyBody（限高 + 其余 N 行展开）；其余（思考/工具/结果）走原 <pre>。
  const stepBody =
    step.kind === "reply" ? (
      <ReplyBody text={body} />
    ) : (
      <pre className={`${chat.chainDetail} ${chat.thinkingDetail}`}>{body}</pre>
    );

  return (
    <div className={chat.thinkingStep}>
      <div
        className={chat.thinkingHead}
        role="button"
        tabIndex={0}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => e.key === "Enter" && setOpen((o) => !o)}
      >
        <span className={chat.execIcon}>{meta.icon}</span>
        <span>{title}</span>
        {!open && replyPreview !== "" && (
          <>
            <span className={chat.thinkingSep}>·</span>
            <span className={chat.thinkingPreview}>{replyPreview}</span>
          </>
        )}
      </div>
      {open && stepBody}
    </div>
  );
}

export default memo(StepRow);
