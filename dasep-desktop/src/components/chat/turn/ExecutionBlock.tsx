/**
 * ExecutionBlock —— 一轮对话的「执行过程」折叠块。
 *
 * 位置：AI 消息正文气泡上方，把思考 + 工具调用 + 工具结果 + 临时输出包在一起。
 *
 * 折叠/展开规则：
 *  - 正在流式跑（streaming=true）：块展开，正在跑的那步展开，前面已完成的步折叠；
 *  - 跑完（streaming=false）：整个块折叠成一行「执行过程 · N 步」，用户可点开看；
 *  - 中间穿插的模型临时输出（reply 步骤）也在块内，不单独弹出。
 *
 * 思考过程（reasoning）作为第一步，与 chain 的 reply/tool/toolResult 并列。
 */
import { useEffect, useMemo, useState } from "react";
import chat from "../../../styles/chat.module.scss";
import { ICONS } from "../../icons";
import StepRow from "./StepRow";
import type { TurnStep } from "./useTurns";

interface ExecutionBlockProps {
  /** 思考过程文本（来自 ChatMessage.reasoning）。 */
  reasoning: string | null;
  /** 从 chain 过滤出的执行步骤。 */
  steps: TurnStep[];
  /** 是否正在流式输出（决定块整体展开/折叠）。 */
  streaming: boolean;
  /** 用户展开此块时触发：按需加载历史 chain（snapshot 时不构建）。 */
  onExpand?: () => void;
}

export default function ExecutionBlock({ reasoning, steps, streaming, onExpand }: ExecutionBlockProps) {
  // 块整体展开态：流式时展开，跑完后折叠成一行。用户可手动切。
  const [open, setOpen] = useState(streaming);
  useEffect(() => {
    setOpen(streaming);
  }, [streaming]);

  const handleToggle = () => {
    setOpen((o) => {
      const next = !o;
      if (next && onExpand) onExpand();
      return next;
    });
  };

  // 合并思考作为第一步
  const allSteps = useMemo(() => {
    const list: { kind: "thinking" | TurnStep["kind"]; title: string; detail: string; at: number; seq: number }[] = [];
    if (reasoning && reasoning.trim()) {
      list.push({ kind: "thinking", title: "思考过程", detail: reasoning, at: 0, seq: -1 });
    }
    for (const s of steps) {
      list.push({ kind: s.kind, title: s.title, detail: s.detail, at: s.at, seq: s.seq });
    }
    return list;
  }, [reasoning, steps]);

  if (allSteps.length === 0) return null;

  const stepCount = allSteps.length;

  return (
    <div className={chat.execBlock}>
      <div
        className={chat.execHead}
        role="button"
        tabIndex={0}
        onClick={handleToggle}
        onKeyDown={(e) => e.key === "Enter" && handleToggle()}
      >
        <span className={chat.execIcon}>{ICONS["sparkles"]}</span>
        <span className={chat.execTitle}>执行过程 · {stepCount} 步</span>
        <span className={chat.chainCaret}>{ICONS["down"]}</span>
      </div>
      {open && (
        <div className={chat.execBody}>
          {allSteps.map((s, i) =>
            s.kind === "thinking" ? (
              <div key="thinking" className={`${chat.chainRow} ${chat["chain-attempt"]}`}>
                <div className={chat.chainKind}>
                  {ICONS["sparkles"]}
                  <span>思考过程</span>
                </div>
                <ThinkingDetail text={s.detail} defaultOpen={streaming} />
              </div>
            ) : (
              <StepRow
                key={s.seq}
                step={{ seq: s.seq, at: s.at, kind: s.kind as TurnStep["kind"], title: s.title, detail: s.detail, callId: null }}
                active={streaming && i === allSteps.length - 1}
              />
            ),
          )}
        </div>
      )}
    </div>
  );
}

function ThinkingDetail({ text, defaultOpen }: { text: string; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => setOpen(defaultOpen), [defaultOpen]);
  return (
    <>
      <div
        className={chat.chainTitle}
        role="button"
        tabIndex={0}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => e.key === "Enter" && setOpen((o) => !o)}
      >
        <span className={chat.chainTitleText}>{text.slice(0, 80) || "（空）"}</span>
        <span className={chat.chainCaret}>{ICONS["down"]}</span>
      </div>
      {open && <pre className={chat.chainDetail}>{text}</pre>}
    </>
  );
}
