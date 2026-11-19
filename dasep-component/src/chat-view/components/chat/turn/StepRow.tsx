/**
 * StepRow —— 执行过程里的单步行（工具调用 / 工具结果 / 临时输出 / 后续思考过程）。
 *
 * 「模型回复」（中间输出，reply）与 思考 同款交互（2026-11-06 用户定版）：
 *  - 折叠：标题行 = [图标] 首句预览（超出省略），可点击展开；
 *  - 展开：标题只留「模型回复」（预览与正文首行重复，2026-11-06 截图反馈去掉）；
 *  - 正文走 MarkdownText；超长（如代码）默认**按行截断**只喂前 REPLY_CLIP_LINES 行（对齐
 *    DiffBody，不用 CSS 硬裁 —— 会切断代码块边框），底部「… 其余 N 行」展开、「收起 ↑」收回
 *    （小胶囊靠左，不要整行横条）；字号/字色/缩进复用 思考 的 .thinkingDetail。
 *    2026-11-08 定版：默认加高（24 行）且折叠态**不出滚动条**（正文按行截断，自然高度即所见）；
 *    点「… 其余 N 行」展开后才限高 + 内部滚动条。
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

/** 模型回复正文超出行数阈值：超过则默认按行截断 + 「其余 N 行」展开按钮（对齐 DiffBody）。
 *  2026-11-08 加高一档（12 → 24）：默认可见高度约 500px，配合 .replyMarkdown 折叠态去限高，
 *  默认不出滚动条；点「… 其余 N 行」展开后才出现内部滚动条。 */
const REPLY_CLIP_LINES = 24;

/**
 * 「模型回复」正文（2026-11-06 二次定版，对齐 DiffBody）：
 *  - 折叠：**渲染前按行截断**（只喂前 REPLY_CLIP_LINES 行给 MarkdownText），
 *    不再用 CSS overflow:hidden 硬裁 —— 硬裁会把代码块边框拦腰切断（用户截图实锤：
 *    yaml 块右框缺失、胶囊压在切口上）；行级截断让块在行边界自然收尾（未闭合围栏
 *    blockParser 会兜底成完整代码块），框架完整、「其余 N 行」胶囊在块下方；
 *  - 展开：全文 + 固定高度内部滚动（.replyExpanded，不撑高，2026-11-06 消息 D）；
 *  - 字号/字色/缩进与 思考 一致（复用 .thinkingDetail 的 13px / var(--text-3) / 22px）。
 */
function ReplyBody({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const lines = text.split("\n");
  const rest = Math.max(0, lines.length - REPLY_CLIP_LINES);
  const shown = expanded ? text : lines.slice(0, REPLY_CLIP_LINES).join("\n");
  const bodyClass = [chat.thinkingDetail, chat.replyMarkdown, expanded ? chat.replyExpanded : ""]
    .filter(Boolean)
    .join(" ");
  return (
    <div className={chat.replyWrap}>
      <div className={bodyClass}>
        <MarkdownText text={shown} />
      </div>
      {rest > 0 && (
        <button
          type="button"
          className={chat.replyMore}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? "收起 ↑" : `… 其余 ${rest} 行`}
        </button>
      )}
    </div>
  );
}

function StepRow({
  step,
  active,
  live = false,
  mode,
}: {
  step: TurnStep | { kind: "thinking"; title: string; detail: string; at: number; seq: number; callId: null };
  /** 是否正在执行这一步（live 时决定自动展开/折叠；未传 mode 时也作默认展开态）。 */
  active: boolean;
  /** 轮次是否仍在执行（2026-11-07 照搬 DSH `liveProcess`）：true 时按 active 逐步推进展开态。 */
  live?: boolean;
  /** 工作步骤展示模式：详细 / 完全展开 → 内容默认展开；标准 → 折叠（标题恒在）；未传 → 回落 active 行为。 */
  mode?: ProcessDisplayMode;
}) {
  // 展开态（2026-11-07 修订）：
  //  - 轮次执行中（live=true）→ **只展开当前行**（active），已完成行自动折叠，
  //    即「执行完一个就收起上一个、再展开下一个」的逐步动态；
  //  - 轮次结束 / 历史 → 交回「工作步骤展示」模式（详细 / 完全展开默认展开，标准折叠）；
  //  - 未传 mode（兼容 ToolGroup 旧调用）→ 回落原 active 行为。
  // 用 initOpen 作 useEffect 依赖：只在「当前行身份」切换时改展开态，流式每帧
  // active 恒 true 不会反复 setOpen，也不会覆盖用户手动点开的展开态。
  const initOpen = live
    ? active
    : mode === undefined
      ? active
      : mode === "detailed" || mode === "verbose";
  const [open, setOpen] = useState(initOpen);
  useEffect(() => {
    setOpen(initOpen);
  }, [initOpen]);
  const meta = KIND_META[step.kind];
  // 无内容的步骤（纯工具中转 / 无正文的模型回复）整行不展示。
  // trim 判空：reasoning 模型流式期会先吐 `\n\n` 空白占位块，只判 length>0 会渲染出空壳行
  // （2026-11-19 用户实报「模型回复的时候什么都不显示」）。guard 必须放在所有 hooks 之后。
  if (step.detail.trim().length === 0) return null;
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
        {step.kind === "reply" ? (
          /* 折叠：标题 = 首句预览；展开：只留「模型回复」（否则与正文第一行重复，
             2026-11-06 用户截图反馈——预览行 + 正文首行同句显示两遍）。 */
          <span className={chat.thinkingPreview}>{!open && replyPreview ? replyPreview : title}</span>
        ) : (
          <span>{title}</span>
        )}
      </div>
      {open && stepBody}
    </div>
  );
}

export default memo(StepRow);
