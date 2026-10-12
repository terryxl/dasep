/**
 * StepRow —— 执行过程里的单步行（思考 / 工具调用 / 工具结果 / 临时输出）。
 *
 * 行为：
 *  - 正在跑的那一步默认展开（用户能看到输出）；
 *  - 跑完后自动折叠成一行（图标 + 标签 + 标题 + 箭头）；
 *  - 用户点标题可手动展开/折叠。
 *
 * 样式复用现有 chat module.scss（chat.thinking / chat.thinkingBody 等），不改视觉。
 */
import { useState, type ReactNode } from "react";
import chat from "../../../styles/chat.module.scss";
import { ICONS } from "../../icons";
import type { TurnStep } from "./useTurns";

const KIND_META: Record<TurnStep["kind"], { label: string; icon: ReactNode }> = {
  reply: { label: "模型回复", icon: ICONS["chat"] },
  tool: { label: "工具调用", icon: ICONS["bolt"] },
  toolResult: { label: "工具结果", icon: ICONS["check"] },
};

export default function StepRow({
  step,
  active,
}: {
  step: TurnStep;
  /** 是否正在执行这一步（true=默认展开；false=已完成，默认折叠）。 */
  active: boolean;
}) {
  const [open, setOpen] = useState(active);
  const meta = KIND_META[step.kind];
  const hasDetail = step.detail.length > 0;

  const chainCls =
    step.kind === "toolResult"
      ? chat["chain-toolResult"]
      : step.kind === "tool"
        ? chat["chain-tool"]
        : chat["chain-reply"];

  return (
    <div className={`${chat.chainRow} ${chainCls}`}>
      <div className={chat.chainKind}>
        {meta.icon}
        <span>{meta.label}</span>
      </div>
      {hasDetail ? (
        <div
          className={chat.chainTitle}
          role="button"
          tabIndex={0}
          onClick={() => setOpen((o) => !o)}
          onKeyDown={(e) => e.key === "Enter" && setOpen((o) => !o)}
        >
          <span className={chat.chainTitleText}>{step.title}</span>
          <span className={chat.chainCaret}>{ICONS["down"]}</span>
        </div>
      ) : (
        <div className={chat.chainTitle}>
          <span className={chat.chainTitleText}>{step.title}</span>
        </div>
      )}
      {open && hasDetail && (
        <pre className={chat.chainDetail}>{step.detail}</pre>
      )}
    </div>
  );
}
