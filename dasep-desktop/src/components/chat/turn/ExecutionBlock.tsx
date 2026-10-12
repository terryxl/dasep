/**
 * ExecutionBlock —— 一轮对话的「思考执行」折叠块。
 *
 * 位置：AI 消息正文气泡上方，把思考 + 工具调用 + 工具结果 + 临时输出包在一起。
 *
 * 三级折叠（当前流式轮次）：
 *  - 一级 = 块标题（execHead 展开态 / 折叠态）；
 *  - 二级 = 内容区（execBody，各步骤行：思考过程 / 工具调用 / 模型中间输出）；
 *  - 三级 = 单个步骤的展开内容（stepDetail）。
 *
 * 折叠规则（由 active「该轮正在执行」+ finalAnswer「是否输出最终答案」驱动）：
 *  - 思考执行阶段（active 且 !finalAnswer）：一级展开（头行 + 向下箭头）+ 二级（步骤区）展开 + 当前步（最后一步）展开；
 *      每个三级输出完成时，其所属二级（该步骤）自动折叠（仅留步骤标题），下一步开始即展开；
 *  - 最终答案开始输出（active 且 finalAnswer）：折叠一级（头行收起为单行、步骤区隐藏），把空间让给正文气泡；
 *  - 本轮输出完成 / 历史（!active）：折叠一级（标题收起为一行，点击可展开）。
 *
 * 注意：
 *  - 不能用 streaming 驱动折叠——streaming 在思考（reasoning）流式阶段即为 true，会导致思考阶段整块被收起、每步也不显示；
 *  - finalAnswer 仅在「最终正文开始输出」且本轮没有任何工具调用步骤时为 true：有工具调用的轮次在流式阶段无法区分
 *    「中间输出」与「最终答案」（两者都是正在输出文本，只有后面跟不跟工具才不同，流式当时无法预判），故这类轮次整轮保持展开，
 *    仅在本轮结束（active=false）时才折叠一级，避免模型中间步骤的输出把整块误收起。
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
  /** 模型是否正在输出最终答案（非思考/工具阶段）：决定折叠一级（整块收起）。 */
  finalAnswer: boolean;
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

export default function ExecutionBlock({ reasoning, extraReasonings = [], steps, finalAnswer, active, totalMs, onExpand }: ExecutionBlockProps) {
  // 一级：块标题展开态（箭头方向 + execHeadOpen 样式）。
  const [open, setOpen] = useState(false);
  // 二级：内容区（execBody）是否显示。
  const [bodyOpen, setBodyOpen] = useState(false);

  // 思考中（active 且 !finalAnswer）：本地 1s 节流计时，避免「已用时」跟着流式 aiMsg.at 每个 token 抖动重算。
  const thinking = active && !finalAnswer;
  const [liveMs, setLiveMs] = useState<number | undefined>(undefined);
  const startRef = useRef<number | null>(null);
  useEffect(() => {
    if (thinking) {
      if (startRef.current === null) startRef.current = Date.now();
      setLiveMs(Date.now() - startRef.current);
      const id = setInterval(() => {
        if (startRef.current !== null) setLiveMs(Date.now() - startRef.current);
      }, 1000);
      return () => clearInterval(id);
    }
    startRef.current = null;
    setLiveMs(undefined);
  }, [thinking]);

  // 自动折叠（由 active「该轮正在执行」+ finalAnswer「已开始输出最终正文」驱动）：
  //  - 本轮结束 / 历史（!active）：折叠一级（标题收起为一行，点击可展开）；
  //  - 最终答案开始输出（active 且 finalAnswer，仅「无工具」轮次触发）：折叠一级（整块收起为一行），把空间让给正文气泡；
  //      有工具调用的轮次 finalAnswer 恒为 false，整轮保持展开，仅在本轮结束（active=false）才折叠，
  //      避免模型中间步骤的输出把整块误收起（见 useTurns 的 finalAnswer 计算）；
  //  - 思考 / 工具执行阶段（active 且 !finalAnswer）：一级展开（头行 + 向下箭头）+ 二级（步骤区）展开 + 当前步（最后一步）展开。
  useEffect(() => {
    if (!active) {
      setOpen(false);
      setBodyOpen(false);
      return;
    }
    if (finalAnswer) {
      setOpen(false);
      setBodyOpen(false);
      return;
    }
    setOpen(true);
    setBodyOpen(true);
  }, [active, finalAnswer]);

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

  // 执行中（active）即便还没有任何步骤/思考，也要先亮出「思考执行」头行 + 虚线；
  // 历史/已完成轮次若完全没有内容，则不渲染（避免空标题）。
  if (allSteps.length === 0 && !active) return null;

  // 思考中优先用本地节流计时（平稳跳动，每 1s 更新一次）；其余阶段用 totalMs / 步骤时间戳跨度；
  // 二者皆无（异常）给 0s。避免流式期间 aiMsg.at 每 token 刷新导致「已用时」高频抖动。
  const shownMs = thinking && typeof liveMs === "number" ? liveMs : ms;
  const durMs = shownMs ?? 0;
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
        <span className={`${chat.execIcon} ${thinking ? chat.execIconLive : ""}`}>{ICONS["activity"]}</span>
        <span className={chat.execTitle}>{headTitle}</span>
        {thinking && (
          <span className={chat.execDots} aria-hidden>
            <i /><i /><i />
          </span>
        )}
        <span className={`${chat.chainCaret} ${open ? chat.caretOpen : ""}`}>{ICONS["down"]}</span>
      </div>
      {bodyOpen && (
        <div className={chat.execBody}>
          {allSteps.map((s, i) => (
            <StepRow
              key={s.seq}
              step={{ seq: s.seq, at: s.at, kind: s.kind, title: s.title, detail: s.detail, callId: null }}
              active={active && !finalAnswer && i === allSteps.length - 1}
            />
          ))}
        </div>
      )}
    </div>
  );
}
