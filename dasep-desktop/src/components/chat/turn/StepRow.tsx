/**
 * StepRow —— 执行过程里的单步行（工具调用 / 工具结果 / 临时输出）。
 *
 * 行为：
 *  - 正在跑的那一步默认展开；
 *  - 跑完后折叠成一行（图标 + 标签 + 标题 + 箭头）；
 *  - 用户点标题可手动展开/折叠。
 *
 * 独立布局，不依赖 chainRow grid（避免与外层 execBody 样式冲突）。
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

  return (
    <div className={chat.stepRow}>
      <div className={chat.stepKind}>
        <span className={chat.stepIcon}>{meta.icon}</span>
        <span>{meta.label}</span>
      </div>
      {hasDetail ? (
        <div
          className={chat.stepTitle}
          role="button"
          tabIndex={0}
          onClick={() => setOpen((o) => !o)}
          onKeyDown={(e) => e.key === "Enter" && setOpen((o) => !o)}
        >
          <span className={chat.stepTitleText}>{step.title}</span>
          <span className={`${chat.chainCaret} ${open ? chat.caretOpen : ""}`}>{ICONS["down"]}</span>
        </div>
      ) : (
        <div className={chat.stepTitle}>
          <span className={chat.stepTitleText}>{step.title}</span>
        </div>
      )}
      {open && hasDetail && (
        <pre className={chat.stepDetail}>{step.detail}</pre>
      )}
    </div>
  );
}
