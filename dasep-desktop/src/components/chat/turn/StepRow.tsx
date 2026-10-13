/**
 * StepRow —— 执行过程里的单步行（工具调用 / 工具结果 / 临时输出 / 后续思考过程）。
 *
 * 样式完全复用第一个「思考过程」的结构：
 *  - 标题行 = thinkingHead（图标 + 四字词 + 箭头），可点击展开/折叠；
 *  - 展开内容 = chainDetail + thinkingDetail（无边框、缩进）。
 */
import { memo, useEffect, useState, type ReactNode } from "react";
import chat from "../../../styles/chat.module.scss";
import { ICONS } from "../../icons";
import type { TurnStep } from "./useTurns";

const KIND_META: Record<TurnStep["kind"] | "thinking", { label: string; icon: ReactNode }> = {
  thinking: { label: "思考过程", icon: ICONS["sparkles"] },
  reply: { label: "模型回复", icon: ICONS["chat"] },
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
}: {
  step: TurnStep | { kind: "thinking"; title: string; detail: string; at: number; seq: number; callId: null };
  /** 是否正在执行这一步（true=默认展开；false=已完成，默认折叠）。 */
  active: boolean;
}) {
  const [open, setOpen] = useState(active);
  // 流式执行中：当前正在执行的一步展开，执行完（active 变 false）自动折叠、开启下一步。
  useEffect(() => {
    setOpen(active);
  }, [active]);
  const meta = KIND_META[step.kind];
  const hasDetail = step.detail.length > 0;

  // 无内容的步骤（如纯工具中转、无正文的模型回复）整行不展示。
  if (!hasDetail) return null;

  const title = TITLE_FIX[step.kind] ?? step.title;
  const body = step.detail.replace(/^\s*\n/, "");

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