/**
 * ExecutionBlock —— 一轮对话的「思考执行」折叠块。
 *
 * 位置：AI 消息正文气泡上方，把思考 + 工具调用 + 工具结果 + 临时输出包在一起。
 *
 * 三级折叠（当前流式轮次）：
 *  - 一级 = 块标题（execHead 展开态 / 折叠态）；
 *  - 二级 = 内容区（execBody，各步骤行）；
 *  - 三级 = 单个步骤的展开内容（stepDetail）。
 *
 * 折叠规则（由 active「该轮正在执行」+ streaming「是否输出正文」驱动）：
 *  - 执行步骤阶段（active 且 !streaming）：一级展开 + 二级展开 + 当前步展开；
 *  - 模型输出正文（active 且 streaming）：折叠二级（内容收起，保留一级标题）；
 *  - 本轮输出完成 / 历史（!active）：折叠一级（标题收起为一行，点击可展开）。
 *
 * 思考过程（reasoning）作为第一步，与 chain 的 reply/tool/toolResult 并列。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import chat from "../../../styles/chat.module.scss";
import { ICONS } from "../../icons";
import StepRow from "./StepRow";
import type { TurnStep } from "./useTurns";

interface ExecutionBlockProps {
  /** 第一次模型回复的思考过程文本（来自 ChatMessage.reasoning）。 */
  reasoning: string | null;
  /** 其余每次模型回复的思考过程，各自一条、与「思考过程」同级。 */
  extraReasonings?: { title: string; detail: string; at: number }[];
  /** 从 chain 过滤出的执行步骤。 */
  steps: TurnStep[];
  /** 是否正在流式输出正文（决定折叠二级）。 */
  streaming: boolean;
  /** 该轮是否正在执行（当前活跃轮次；决定折叠一级 / 执行步骤展开）。 */
  active: boolean;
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

export default function ExecutionBlock({ reasoning, extraReasonings = [], steps, streaming, active, totalMs, onExpand }: ExecutionBlockProps) {
  // 一级：块标题展开态（箭头方向 + execHeadOpen 样式）。
  const [open, setOpen] = useState(false);
  // 二级：内容区（execBody）是否显示。
  const [bodyOpen, setBodyOpen] = useState(false);

  // 自动折叠：该轮执行中，标题保持展开；输出正文折叠二级；本轮结束 / 历史折叠一级。
  useEffect(() => {
    if (!active) {
      setOpen(false);
      setBodyOpen(false);
      return;
    }
    setOpen(true);
    setBodyOpen(!streaming);
  }, [active, streaming]);

  // 展开时自动触发 chain 加载（无论是流式默认展开还是用户点击展开）。
  // 用 ref 守卫避免 onExpand 函数引用变化导致重复触发。
  const expandFiredRef = useRef(false);
  useEffect(() => {
    if (bodyOpen && onExpand && !expandFiredRef.current) {
      expandFiredRef.current = true;
      onExpand();
    }
  }, [bodyOpen, onExpand]);

  const handleToggle = () => {
    const next = !open;
    setOpen(next);
    setBodyOpen(next);
  };

  // 合并思考作为第一步：第一次 reasoning 作为「思考过程」主条目，
  // 其余每次模型回复的 reasoning 各作为一条同级步骤，与工具调用/结果/回复按时间排序。
  const allSteps = useMemo(() => {
    const list: { kind: "thinking" | TurnStep["kind"]; title: string; detail: string; at: number; seq: number }[] = [];
    if (reasoning && reasoning.trim()) {
      list.push({ kind: "thinking", title: "思考过程", detail: reasoning, at: 0, seq: -1 });
    }
    let extraSeq = -2;
    for (const r of extraReasonings) {
      list.push({ kind: "thinking", title: r.title, detail: r.detail, at: r.at, seq: extraSeq-- });
    }
    for (const s of steps) {
      list.push({ kind: s.kind, title: s.title, detail: s.detail, at: s.at, seq: s.seq });
    }
    return list.sort((a, b) => a.at - b.at);
  }, [reasoning, extraReasonings, steps]);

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
      {bodyOpen && (
        <div className={chat.execBody}>
          {allSteps.map((s, i) => (
            <StepRow
              key={s.seq}
              step={{ seq: s.seq, at: s.at, kind: s.kind, title: s.title, detail: s.detail, callId: null }}
              active={active && !streaming && i === allSteps.length - 1}
            />
          ))}
        </div>
      )}
    </div>
  );
}
