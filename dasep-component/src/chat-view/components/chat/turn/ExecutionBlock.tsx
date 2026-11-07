/**
 * ExecutionBlock —— 一轮对话的「思考执行」折叠块（薄壳）。
 *
 * 位置：AI 消息正文气泡上方，把思考 + 工具调用 + 中间输出包在一起。
 * 本文件只负责：头行文案 / 计时 / 三级折叠 / 按需加载 chain。
 * **展开后的内容全部交给 `./execution/ExecutionBody`**（独立组件目录），
 * 与 Chat.tsx / ChatHistory.tsx 完全解耦。
 *
 * 头行两种形态（2026-11-05 用户定版）：
 *  - 完成态 / 历史：**「思考执行 · 共用时 X · 共消耗 ( 输入 … tok , 输出 … tok )」原样不变**；
 *  - 执行中（active 且 !finalAnswer）：
 *    「思考执行 · 共用时 X · 正在运行命令 · 当前命令摘要」
 *    其中耗时与命令都动态刷新；活动文案来自 DSH `process-activity.ts` +
 *    `ChatGroupSeat#ProcessGroupHeader`，150ms 最短停留由 useLiveActivity 负责。
 *
 * 折叠规则（2026-11-07 对齐 DSH `ChatNodeSeat#liveProcess`，只认轮次是否关闭）：
 *  - turn 执行中（active=true）→ 一级展开 + 内容区展开，过程节点逐个追加；
 *  - turn 结束（active=false）→ 折叠一级（标题收起为一行，点击可展开）。
 * 不再用 finalAnswer 中途折叠：流式阶段它会被中间输出误判，导致整块来回闪。
 * `finalAnswer` 仍只用于头行文案（最终答复阶段不显示「正在运行命令」）。
 *
 * 注意：不能用 streaming 驱动折叠——streaming 在思考（reasoning）流式阶段即为 true。
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import chat from "../../../styles/chat.module.scss";
import { ICONS } from "@dasep-ai/component";
import StepRow from "./StepRow";
import type { ProcessGroup, ProcessMember } from "../projection/processGroups";
import type { ProjectionUsage } from "../projection/chatProjection";
import type { ProcessDisplayMode } from "../../../store/thinkingChainStore";
import ExecutionBody from "./execution/ExecutionBody.tsx";
import ExecutionRow from "./execution/ExecutionRow.tsx";
import { buildRowModel } from "./execution/row-model.ts";
import { liveActivityOf } from "./execution/activity.ts";
import { useLiveActivity } from "./execution/useLiveActivity.ts";

interface ExecutionBlockProps {
  /** 过程分组：工具 / 推理 / 中间回复，按组渲染。 */
  groups: ProcessGroup[];
  /** 模型是否正在输出最终答案（非思考/工具阶段）：决定折叠一级（整块收起）。 */
  finalAnswer: boolean;
  /** 该轮是否正在执行（当前活跃轮次）。 */
  active: boolean;
  /** 本轮思考+执行共用时（ms）；缺省回退组成员时间戳跨度。 */
  totalMs?: number;
  /** 本轮开始时间（ms 时间戳）：视图切换导致重挂载时计时不归零。 */
  startTs?: number;
  /** 无过程内容（纯文本回复）也强制渲染头行 + 虚线。 */
  alwaysShow?: boolean;
  /** 用户展开此块时触发：按需加载历史 chain。 */
  onExpand?: () => void;
  /** 展示模式：决定行/卡片的默认展开密度。 */
  mode: ProcessDisplayMode;
  /** 本轮 token 用量（完成态头行「共消耗」）。 */
  usage?: ProjectionUsage | null;
  /** 本轮实际使用的模型名（来自投影层 TurnProjection.model）；无数据时不渲染徽标。 */
  modelName?: string | null;
  /** 「准备上下文」占位附注（模型限流/失败自动重试进度）。 */
  preparingHint?: string | null;
}

/** 耗时格式化（分秒）：<60s → `Xs`；否则 `XmYs`。 */
function fmtDur(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m${s}s`;
}

/** token 数量格式化 —— 统一以 k 为单位（与任务审计页同一口径）。 */
function fmtTokens(n: number): string {
  const k = n / 1000;
  return `${k < 10 ? k.toFixed(2) : k.toFixed(1)}k`;
}

function ExecutionBlock({
  groups,
  finalAnswer,
  active,
  totalMs,
  startTs,
  alwaysShow,
  onExpand,
  mode,
  usage,
  modelName,
  preparingHint,
}: ExecutionBlockProps) {
  // 一级：块标题展开态；二级：内容区是否显示。
  const [open, setOpen] = useState(active);
  const [bodyOpen, setBodyOpen] = useState(active);

  // 思考中（active 且 !finalAnswer）：本地 1s 节流计时，避免「已用时」跟着每个 token 抖。
  const thinking = active && !finalAnswer;
  const [liveMs, setLiveMs] = useState<number | undefined>(undefined);
  const startRef = useRef<number | null>(typeof startTs === "number" ? startTs : null);
  useEffect(() => {
    if (thinking) {
      if (startRef.current === null) startRef.current = Date.now();
      setLiveMs(Date.now() - startRef.current);
      const id = setInterval(() => {
        if (startRef.current !== null) setLiveMs(Date.now() - startRef.current);
      }, 1000);
      return () => clearInterval(id);
    }
    startRef.current = typeof startTs === "number" ? startTs : null;
    setLiveMs(undefined);
  }, [thinking, startTs]);

  // 自动折叠（2026-11-07 照搬 DSH `ChatNodeSeat#liveProcess` / `ChatGroupSeat`）：
  // 轮次执行中（turn 未关闭）过程区**始终展开**，只有 turn/end（active 落 false）才收起。
  // 旧实现额外用 finalAnswer 在「正文开始输出」时折叠整块，但流式阶段 finalAnswer 会因
  // 「最后一步还不是 tool」误判 —— 中间输出一到就折叠、下一步工具一来又展开，配上气泡
  // 正文同步撤回，就是真机反馈的「正文展示完就没有 / 一次出来多个、中间没有动态」。
  // DSH 的判据是 turn.status==='open'（closed 才折），与单步正文无关，这里对齐它。
  useEffect(() => {
    if (!active) {
      setOpen(false);
      setBodyOpen(false);
      return;
    }
    setOpen(true);
    setBodyOpen(true);
  }, [active]);

  // 展开时自动触发 chain 加载。
  const expandFiredRef = useRef(false);
  useEffect(() => {
    if (bodyOpen && onExpand && !expandFiredRef.current) {
      expandFiredRef.current = true;
      onExpand();
    }
  }, [bodyOpen, onExpand]);

  const handleToggle = () => {
    // 2026-11-06：头行标题已允许选中复制；拖选文字时 mouseup 仍落在 execHead 上，
    // 不能顺手把整块折叠/展开（否则「想复制标题，一点就收起」）。
    if (typeof window !== "undefined" && (window.getSelection?.()?.toString() ?? "") !== "") return;
    const next = !open;
    setOpen(next);
    setBodyOpen(next);
  };

  // 耗时：优先上层 totalMs；缺省回退组成员时间戳跨度。
  const ms = useMemo(() => {
    if (typeof totalMs === "number" && Number.isFinite(totalMs)) return totalMs;
    const ts: number[] = [];
    for (const g of groups) {
      for (const m of g.members) {
        if (m.kind === "tool") ts.push(m.tool.at);
        else ts.push(m.node.at);
      }
    }
    if (ts.length < 2) return undefined;
    return Math.max(...ts) - Math.min(...ts);
  }, [totalMs, groups]);

  // 执行中的头行动态活动：从过程组里取最新 running 工具 / 最新思考段落。
  const desiredActivity = useMemo(() => liveActivityOf(groups, thinking), [groups, thinking]);
  const liveActivity = useLiveActivity(desiredActivity, thinking);

  // 执行中即便还没有任何组/思考，也要先亮出「思考执行」头行 + 虚线；
  // 历史轮：有内容正常渲染；无内容但 alwaysShow 也渲染；欢迎语等无主轮不渲染。
  const hasContent = groups.length > 0;
  if (!hasContent && !active && !alwaysShow) return null;

  const shownMs = thinking && typeof liveMs === "number" ? liveMs : ms;
  const durMs = shownMs ?? 0;

  let headTitle: string;
  if (thinking) {
    // 用户定版：执行中 = 「思考执行 · 共用时 <时间>」+ 当前正在执行的命令。
    // detail 都取最新值，时间由上方 1s 节流计时驱动。
    const detail = liveActivity?.detail ?? "";
    headTitle = detail !== ""
      ? `思考执行 · 共用时 ${fmtDur(durMs)} · ${detail}`
      : `思考执行 · 共用时 ${fmtDur(durMs)} `;
  } else {
    // 完成态：与改动前逐字一致（包括 usage 拼接里的空格），不碰现有观感。
    const titleParts: string[] = [`思考执行 · 共用时 ${fmtDur(durMs)}`];
    const usageParts: string[] = [];
    if (usage?.inputTokens != null || usage?.outputTokens != null) usageParts.push(` 共消耗 ( `);
    if (usage?.inputTokens != null) usageParts.push(`输入 ${fmtTokens(usage.inputTokens)} tok`);
    if (usage?.inputTokens != null && usage?.outputTokens != null) usageParts.push(` , `);
    if (usage?.outputTokens != null) usageParts.push(`输出 ${fmtTokens(usage.outputTokens)} tok`);
    if (usage?.inputTokens != null || usage?.outputTokens != null) usageParts.push(` )`);
    titleParts.push(usageParts.join(""));
    headTitle = titleParts.join("  ·  ");
  }

  const showPreparing = thinking && !hasContent;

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
        {/* 执行中：「共用时 + 当前命令」整段手电筒扫描高光；进入最终答案或本轮结束即停。 */}
        <span
          className={`${chat.execTitle} ${thinking ? chat.execTitleScan : ""} ${thinking ? chat.execTitleLive : ""}`}
          title={thinking ? headTitle : undefined}
        >
          {headTitle}
        </span>
        {/* 本轮实际使用的模型（2026-11-06）：紧跟标题左侧显示，不再推到最右。 */}
        {modelName !== null && modelName !== undefined && modelName !== "" && (
          <span className={chat.execHeadModel} title={`本轮模型：${modelName}`}>
            {modelName}
          </span>
        )}
      </div>
      {bodyOpen && (
        <ExecutionBody
          groups={groups}
          // 逐行推进（当前行展开 / 已完成行折叠）贯穿整个轮次，而不是只覆盖
          // 「思考阶段」：DSH 的过程节点在 turn 未关闭期间持续追加，最终答复的
          // 流式正文同样是其中一行。用 active 而非 thinking 才不会中途断流。
          live={active}
          mode={mode}
          showPreparing={showPreparing}
          preparingHint={preparingHint}
        />
      )}
    </div>
  );
}

/**
 * @deprecated 兼容旧调用方（scripts/smoke-chat-render.mjs 等）的「单个过程组」渲染。
 * 新执行块统一走 ExecutionBody（所有组一次拍平 + 限高滚动），保留本导出只为避免
 * 删掉一个公共命名导出造成隐性破坏；实现已改用 DSH 对齐的 ExecutionRow。
 */
export function ToolGroup({
  group,
  mode,
  lastMemberActive,
}: {
  group: ProcessGroup;
  mode: ProcessDisplayMode;
  lastMemberActive: boolean;
}) {
  return (
    <div className={chat.toolGroupBody}>
      {group.members.map((m: ProcessMember, i) => {
        const active = lastMemberActive && i === group.members.length - 1;
        if (m.kind === "reply") {
          return (
            <StepRow
              key={`n:${m.node.key}:reply`}
              step={{
                seq: m.node.seq,
                at: m.node.at,
                kind: "reply",
                title: "中间输出",
                detail: m.node.text || m.node.reasoning,
                callId: null,
              }}
              active={false}
              mode={mode}
            />
          );
        }
        return (
          <ExecutionRow
            key={m.kind === "tool" ? `t:${m.tool.key}` : `n:${m.node.key}:thinking`}
            model={buildRowModel(m, active)}
            mode={mode}
            active={active}
          />
        );
      })}
    </div>
  );
}

export default memo(ExecutionBlock);
