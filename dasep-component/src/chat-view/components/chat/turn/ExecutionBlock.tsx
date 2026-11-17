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
 * 折叠规则（2026-11-07 用户定版）：
 *  - 思考 / 工具执行阶段（active=true 且 answerActive=false）→ 一级展开 + 内容区展开，
 *    过程节点逐个追加、当前行展开 / 已完成行折叠；
 *  - 正文开始输出（answerActive=true）或 turn 结束（active=false）→ 收起成一行头行，
 *    内容区不渲染；即便用户手动展开，展开态的思考行也由 live=false 折回预览。
 * answerActive 不是「猜这步是不是最终答案」，只反映气泡里确实有正文在输出，
 * 且正文气泡不再撤回 → 不会重演旧 finalAnswer 判据的来回闪。
 * `finalAnswer` 仍只用于头行文案。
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
  /**
   * 正文输出阶段（2026-11-07 用户定版）：正文气泡正在逐字输出 / 最终答复已定稿。
   * 为 true 时执行块整体折叠成头行（内容区收起），且组内不再按「当前行展开」推进
   * —— 展开的大段思考折回预览，界面只留「一行执行摘要 + 正文气泡」。
   * 中间输出定稿后会回落 false（下一步工具/思考继续逐行展开），历史轮恒 false。
   */
  answerActive?: boolean;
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
  /**
   * 轮结束后仍保持展开（2026-11-17 用户定版）：
   * 该轮**没有最终答复**（正文全是中间输出 / 结尾停在等待用户操作）时，中间输出只存在于
   * 过程区的「模型回复」行；按旧规则「轮结束即收起」会把它折叠吞掉，正文凭空消失。
   */
  keepOpen?: boolean;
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
  answerActive = false,
  totalMs,
  startTs,
  alwaysShow,
  onExpand,
  mode,
  usage,
  modelName,
  preparingHint,
  keepOpen = false,
}: ExecutionBlockProps) {
  // 一级：块标题展开态；二级：内容区是否显示。
  // 初值同步带上 answerActive：正文输出阶段才挂载的组件（切会话/翻页重放）第一帧就
  // 是折叠态，不靠 effect 补一刀、避免展开→收起闪一帧。
  const startExpanded = (active && !answerActive) || keepOpen;
  const [open, setOpen] = useState(startExpanded);
  const [bodyOpen, setBodyOpen] = useState(startExpanded);

  // 思考中（active 且 !finalAnswer 且正文尚未开写）：本地 1s 节流计时，避免「已用时」
  // 跟着每个 token 抖。正文一开写就停扫描 / 停「正在运行命令」活动文案，头行回落完成态
  // （与执行块折叠同步）——答案都出来了头行还在扫会显得执行没结束。
  const thinking = active && !finalAnswer && !answerActive;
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

  // 自动折叠（2026-11-07 用户定版）：
  //  - 轮结束（active=false）→ 收起；
  //  - 正文输出阶段（answerActive=true）→ 收起：正文一开写就把整块过程折成头行，
  //    不让大段思考 / 工具内容把答案顶出屏幕（用户真机反馈「前面这个与整个执行块
  //    都应该折叠起来」）。
  //  - 其余执行中阶段 → 展开，思考 / 工具逐行推进。
  // 与旧「finalAnswer 猜判据」的区别：answerActive 不猜「这一步是不是最终答案」，
  // 只反映「气泡里确实有正文在输出」；且正文气泡不再撤回、MessageRow 不卸载，
  // 中间输出定稿后回落 false 只是把过程区重新展开，不会重演旧的闪动。
  // 用户手动点开头行后 effect 不重跑，展开态保持到下一次状态切换。
  useEffect(() => {
    if (answerActive) {
      setOpen(false);
      setBodyOpen(false);
      return;
    }
    // 轮结束但该轮没有最终答复（keepOpen）→ 保留展开：中间输出的「模型回复」行就住在这里。
    if (!active && !keepOpen) {
      setOpen(false);
      setBodyOpen(false);
      return;
    }
    setOpen(true);
    setBodyOpen(true);
  }, [active, answerActive, keepOpen]);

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
          // 逐行推进（当前行展开 / 已完成行折叠）只到正文开写为止：
          // answerActive 时关掉 live，所有行按 mode 默认折叠（standard 下思考行
          // 只露首句预览）——用户手动展开执行块时也不会有一大段思考摊开占屏。
          live={active && !answerActive}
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
