/**
 * ExecutionBlock —— 一轮对话的「思考执行」折叠块。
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
import { useEffect, useMemo, useRef, useState } from "react";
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
  /** 本轮思考+执行共用时（ms）；由上层按消息时间差传入，缺省回退 steps 时间戳跨度。 */
  totalMs?: number;
  /** 用户展开此块时触发：按需加载历史 chain（snapshot 时不构建）。 */
  onExpand?: () => void;
}

/** 耗时格式化（分秒）：<60s → `Xs`；否则 `XmYs`。 */
function fmtDur(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m${s}s`;
}

export default function ExecutionBlock({ reasoning, steps, streaming, totalMs, onExpand }: ExecutionBlockProps) {
  // 块整体展开态：流式时展开，跑完后折叠成一行。用户可手动切。
  const [open, setOpen] = useState(streaming);
  useEffect(() => {
    setOpen(streaming);
  }, [streaming]);
  // 思考过程单独展开态。
  const [thinkingOpen, setThinkingOpen] = useState(streaming);
  useEffect(() => {
    setThinkingOpen(streaming);
  }, [streaming]);

  // 展开时自动触发 chain 加载（无论是流式默认展开还是用户点击展开）。
  // 用 ref 守卫避免 onExpand 函数引用变化导致重复触发。
  const expandFiredRef = useRef(false);
  useEffect(() => {
    if (open && onExpand && !expandFiredRef.current) {
      expandFiredRef.current = true;
      onExpand();
    }
  }, [open, onExpand]);

  const handleToggle = () => {
    setOpen((o) => !o);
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

  // 思考 + 执行共用时：优先用上层按消息时间差传入的 totalMs（历史消息也可靠），
  // 缺省回退到执行步骤时间戳跨度（epoch ms）。
  const ms = useMemo(() => {
    if (typeof totalMs === "number" && Number.isFinite(totalMs)) return totalMs;
    const ts = steps.map((s) => s.at).filter((n) => typeof n === "number" && Number.isFinite(n));
    if (ts.length < 2) return undefined;
    return Math.max(...ts) - Math.min(...ts);
  }, [totalMs, steps]);

  if (allSteps.length === 0) return null;

  // 真实共用时：优先上层 totalMs（消息时间差），回退步骤时间戳跨度；二者皆无（异常）给 0s，不显示省略号。
  const durMs = ms ?? 0;
  const headTitle = `思考执行 · 共用时 ${fmtDur(durMs)}`;

  return (
    <div className={chat.execBlock}>
      <div
        className={`${chat.execHead} ${open ? chat.execHeadOpen : ""}`}
        role="button"
        tabIndex={0}
        onClick={handleToggle}
        onKeyDown={(e) => e.key === "Enter" && handleToggle()}
      >
        <span className={chat.execIcon}>{ICONS["activity"]}</span>
        <span className={chat.execTitle}>{headTitle}</span>
        <span className={`${chat.chainCaret} ${open ? chat.caretOpen : ""}`}>{ICONS["down"]}</span>
      </div>
      {open && (
        <div className={chat.execBody}>
          {allSteps.map((s, i) =>
            s.kind === "thinking" ? (
              <div key="thinking" className={chat.thinkingStep}>
                <div
                  className={chat.thinkingHead}
                  role="button"
                  tabIndex={0}
                  onClick={() => setThinkingOpen((o) => !o)}
                  onKeyDown={(e) => e.key === "Enter" && setThinkingOpen((o) => !o)}
                >
                  <span className={chat.execIcon}>{ICONS["sparkles"]}</span>
                  <span>思考过程</span>
                  <span className={`${chat.chainCaret} ${thinkingOpen ? chat.caretOpen : ""}`}>{ICONS["down"]}</span>
                </div>
                {thinkingOpen && (
                  <pre className={`${chat.chainDetail} ${chat.thinkingDetail}`}>{s.detail.replace(/^\s*\n/, "")}</pre>
                )}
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
