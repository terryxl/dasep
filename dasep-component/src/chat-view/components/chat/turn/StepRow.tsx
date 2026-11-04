/**
 * StepRow —— 执行过程里的单步行（工具调用 / 工具结果 / 临时输出 / 后续思考过程）。
 *
 * 样式完全复用第一个「思考过程」的结构：
 *  - 标题行 = thinkingHead（图标 + 四字词 + 箭头），可点击展开/折叠；
 *  - 展开内容 = chainDetail + thinkingDetail（无边框、缩进）。
 */
import { memo, useEffect, useState, type ReactNode } from "react";
import chat from "../../../styles/chat.module.scss";
import { ICONS } from "@dasep-ai/component"
import { MarkdownText } from "../markdown/MarkdownText";
import type { TurnStep } from "./useTurns";
import type { ProcessDisplayMode } from "../../../store/thinkingChainStore";

const KIND_META: Record<TurnStep["kind"] | "thinking", { label: string; icon: ReactNode }> = {
  thinking: { label: "深度思考", icon: ICONS["sparkles"] },
  reply: { label: "中间输出", icon: ICONS["chat"] },
  tool: { label: "工具调用", icon: ICONS["bolt"] },
  toolResult: { label: "执行结果", icon: ICONS["check"] },
};

/** 标题固定为四字词（不附带工具名 / 重复词）。 */
const TITLE_FIX: Partial<Record<TurnStep["kind"] | "thinking", string>> = {
  tool: "工具调用",
  toolResult: "执行结果",
};

/** 中间输出精简阈值：超过就默认只显示开头，点击「展开全文」看全。 */
const REPLY_MAX_CHARS = 120;
const REPLY_MAX_LINES = 2;

/** 富内容不截断：表格 / 代码块 / 列表 / 标题 / 引用 —— 截断会把结构化内容切碎。 */
const RICH_BLOCK_RE = /(^|\n)\s*(\||```|~~~|[-*+]\s|\d{1,2}[.)]\s|#{1,6}\s|>)/m;

/** 在段落/句末边界处截断（避免切在半句）。 */
function trimAtBoundary(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const head = text.slice(0, limit);
  const cut = Math.max(
    head.lastIndexOf("。"),
    head.lastIndexOf("；"),
    head.lastIndexOf("！"),
    head.lastIndexOf("？"),
    head.lastIndexOf(". "),
    head.lastIndexOf("\n"),
  );
  const end = cut > limit * 0.5 ? cut + 1 : limit;
  return `${text.slice(0, end).trimEnd()}…`;
}

/**
 * 中间输出正文（2026-11-04 用户定版）：
 *  - **先折叠空行**：连续空行压掉（模型爱在段间留空行，视觉上「废话占了半屏」）；
 *  - **超长折叠**：纯文本 > 120 字或 > 2 行 → 只显示开头 + 「展开全文」；
 *  - **富内容放行**：含表格 / 代码块 / 列表 / 标题的段落原样显示（目录结构表格这类不能截）；
 *  - 排版同「模型回复」气泡（MarkdownText），白字、不缩进。
 */
/** 富内容（表格 / 代码块 / 列表 / 标题 / 引用）不做**截字**——会把结构化内容切碎；
 *  但改为**限高裁剪**（.stepRichClip）：默认只露出约 280px，超出点击「展开全文」。
 *  2026-11-04 用户反馈：目录结构表格这类富中间输出整张铺开照样占半屏。 */
function ReplyBody({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const flat = text.replace(/[ \t]+\n/g, "\n").replace(/\n{2,}/g, "\n").trim();
  const rich = RICH_BLOCK_RE.test(flat);
  const lineCount = flat.split("\n").length;
  // 纯文本超长 → 截字；富内容 → 不截字、只限高（2026-11-04 用户定版：不显示按钮，
  // 点击内容本身即可展开/收起）。
  const tooLongPlain = !rich && (flat.length > REPLY_MAX_CHARS || lineCount > REPLY_MAX_LINES);
  const shown = tooLongPlain && !open ? trimAtBoundary(flat, REPLY_MAX_CHARS) : flat;
  const clipped = (rich || tooLongPlain) && !open;
  return (
    <div
      className={chat.stepPlainBody}
      role={clipped ? "button" : undefined}
      tabIndex={clipped ? 0 : undefined}
      title={clipped ? "点击展开全部内容" : undefined}
      onClick={clipped ? () => setOpen(true) : undefined}
      onKeyDown={
        clipped
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") setOpen(true);
            }
          : undefined
      }
    >
      <div className={clipped ? chat.stepRichClip : undefined}>
        <MarkdownText text={shown} />
      </div>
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

  const title = TITLE_FIX[step.kind] ?? step.title;
  // 折叠空行（2026-11-04 用户反馈「每一段怎么有间距」）：思考正文段落间夹着空行，
  // <pre> 会原样渲染成大片留白。连续空行压成单个换行：仍分段，但不再空一行。
  const body = step.detail
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .replace(/^\s*\n/, "")
    .trimEnd();

  // 「中间输出」直显（2026-11-04 用户定版）：不显示「中间输出」标题行/图标/折叠箭头，
  // 正文直接平铺、不缩进；排版与「模型回复」气泡正文一致 —— 同用 MarkdownText 渲染
  // （表格/列表/代码块样式相同），颜色走主文本色（.stepPlainBody，白）。
  // 空行折叠 + 超长折叠见 ReplyBody。
  if (step.kind === "reply") {
    return (
      <div className={chat.thinkingStep}>
        <ReplyBody text={body} />
      </div>
    );
  }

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
        <span className={`${chat.chainCaret} ${open ? chat.caretOpen : ""}`}>{ICONS["down"]}</span>
      </div>
      {open && (
        <pre className={`${chat.chainDetail} ${chat.thinkingDetail}`}>{body}</pre>
      )}
    </div>
  );
}




export default memo(StepRow);