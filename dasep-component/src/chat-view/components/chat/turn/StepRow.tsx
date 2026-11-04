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
  const body = step.detail.replace(/^\s*\n/, "");

  // 「中间输出」直显（2026-11-04 用户定版）：不显示「中间输出」标题行/图标/折叠箭头，
  // 正文直接平铺、不缩进；排版与「模型回复」气泡正文一致 —— 同用 MarkdownText 渲染
  // （表格/列表/代码块样式相同），颜色走主文本色（.stepPlainBody，白）。
  if (step.kind === "reply") {
    return (
      <div className={chat.thinkingStep}>
        <div className={chat.stepPlainBody}>
          <MarkdownText text={body} />
        </div>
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