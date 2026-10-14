/**
 * ExecutionBlock —— 一轮对话的「思考执行」折叠块。
 *
 * 位置：AI 消息正文气泡上方，把思考 + 工具调用（按过程分组）+ 中间输出包在一起。
 *
 * 三级折叠（当前流式轮次）：
 *  - 一级 = 块标题（execHead 展开态 / 折叠态）；
 *  - 二级 = 内容区（execBody，各过程组）；
 *  - 三级 = 单个组展开（组头摘要行 → 组内 ToolCard / 推理行 / 回复行）。
 *
 * 折叠规则（由 active「该轮正在执行」+ finalAnswer「是否输出最终答案」驱动）：
 *  - 思考执行阶段（active 且 !finalAnswer）：一级展开 + 二级展开；
 *  - 最终答案开始输出（active 且 finalAnswer）：折叠一级（整块收起为一行），把空间让给正文气泡；
 *  - 本轮输出完成 / 历史（!active）：折叠一级（标题收起为一行，点击可展开）。
 *
 * 过程分组（P1-A）：groups 来自 processGroups.groupTurn —— 工具按类归组、组头摘要
 * 「读取 3 次、搜索 1 次」；工具类别变化不拆组；有正文的中间回复拆组；推理作为组内成员。
 *
 * 展示模式（P1-B）：
 *  - standard：组头摘要行；运行中组展开实时详情，完成后收成摘要行；
 *  - detailed：组默认展开（含推理可见）；
 *  - verbose：全部展开、不支持收起。
 *  模式只决定**初始/默认**展开态：用户手动切换后不随模式重置（ToolGroup key 稳定 →
 *  不重挂载 → 展开状态保留，对齐 DSH G10 useDisclosure 语义）。
 *
 * 轮次页脚（P2-C）：已完成轮次底部显示「耗时 Xs · 输入 N tok · 输出 M tok」（usage 来自
 * 投影层 assistant-step 的 usage）。
 *
 * 注意：
 *  - 不能用 streaming 驱动折叠——streaming 在思考（reasoning）流式阶段即为 true；
 *  - finalAnswer 由上层（useTurns）计算：无工具轮在最终正文开始输出时收起一级；
 *    有工具轮整轮保持展开，仅在本轮结束（active=false）时折叠一级。
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import chat from "../../../styles/chat.module.scss";
import { ICONS } from "../../icons";
import StepRow from "./StepRow";
import ToolCard from "./ToolCard";
import type { ProcessGroup, ProcessMember } from "../projection/processGroups";
import type { ProjectionUsage } from "../projection/chatProjection";
import type { ProcessDisplayMode } from "../../../data/thinkingChainStore";
import type { ApprovalAskView } from "dasep-common";

interface ExecutionBlockProps {
  /** 过程分组（P1-A）：工具 / 推理 / 中间回复，按组渲染。 */
  groups: ProcessGroup[];
  /** 模型是否正在输出最终答案（非思考/工具阶段）：决定折叠一级（整块收起）。 */
  finalAnswer: boolean;
  /** 该轮是否正在执行（当前活跃轮次；决定折叠一级 / 执行步骤展开）。 */
  active: boolean;
  /** 本轮思考+执行共用时（ms）；由上层按消息时间差传入，缺省回退组成员时间戳跨度。 */
  totalMs?: number;
  /** 无过程内容（纯文本回复）也强制渲染头行 + 虚线：该轮有真实用户提问时为 true（欢迎语等无主轮为 false）。 */
  alwaysShow?: boolean;
  /** 用户展开此块时触发：按需加载历史 chain（snapshot 时不构建）。 */
  onExpand?: () => void;
  /** 展示模式（P1-B）：决定组/卡片的默认展开密度。 */
  mode: ProcessDisplayMode;
  /** 本轮 token 用量（P2-C 页脚；来自投影层最后一个 assistant-step）。 */
  usage?: ProjectionUsage | null;
  /** P1-C：本轮正在等待审批的 ask（同工具名匹配卡片时显示允许/拒绝）。 */
  approvalAsk?: readonly ApprovalAskView[] | null;
  /** P1-C：回应审批。 */
  onRespondApproval?: (askId: string, allow: boolean) => void;
}

/** 耗时格式化（分秒）：<60s → `Xs`；否则 `XmYs`。 */
function fmtDur(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m${s}s`;
}

/** token 数量格式化：≥1000 → `X.Xk`；否则原样。 */
function fmtTokens(n: number): string {
  if (n < 1000) return `${n}`;
  return `${(n / 1000).toFixed(1)}k`;
}

/** 150ms 最短标题保留（防流式高频抖动）：标题变化后至少保留 150ms 才更新。 */
function useMinTitle(title: string | null, minMs = 150): string | null {
  const [shown, setShown] = useState<string | null>(title);
  const pendingRef = useRef<{ title: string | null; timer: number } | null>(null);
  useEffect(() => {
    if (title === shown) return;
    if (pendingRef.current) window.clearTimeout(pendingRef.current.timer);
    if (title !== null) {
      pendingRef.current = {
        title,
        timer: window.setTimeout(() => {
          setShown(title);
          pendingRef.current = null;
        }, minMs),
      };
    } else {
      setShown(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title]);
  return shown;
}

/** 一个过程组：组头摘要行（可折叠）+ 组内成员（ToolCard / 推理行 / 回复行）。
 *  独立导出供渲染冒烟直接测试（scripts/smoke-chat-render.mjs）。 */
export function ToolGroup({
  group,
  mode,
  approvalAsks,
  onRespondApproval,
  lastMemberActive,
}: {
  group: ProcessGroup;
  mode: ProcessDisplayMode;
  approvalAsks: ExecutionBlockProps["approvalAsk"];
  onRespondApproval: ExecutionBlockProps["onRespondApproval"];
  /** 是否最后一步正在执行（组内最后一个成员是活跃轮的最后一步 → 默认展开）。 */
  lastMemberActive: boolean;
}) {
  // 默认展开：verbose/detailed 恒展开；standard 运行中组展开；或该组是活跃轮的最后一组。
  const [open, setOpen] = useState(
    () =>
      mode === "verbose" ||
      mode === "detailed" ||
      (mode === "standard" && group.active) ||
      lastMemberActive,
  );
  const userToggledRef = useRef(false);
  useEffect(() => {
    if (mode === "verbose") {
      setOpen(true);
      return;
    }
    // standard：运行中组自动展开实时详情（用户手动折叠过则尊重用户）。
    if (mode === "standard" && group.active && !userToggledRef.current) setOpen(true);
    if (lastMemberActive && !userToggledRef.current) setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, group.active]);

  const toggle = () => {
    if (mode === "verbose") return; // verbose 不支持收起
    userToggledRef.current = true;
    setOpen((o) => !o);
  };

  // 组头摘要：实时标题（含 150ms 最短保留）优先于静态摘要。
  const live = useMinTitle(group.liveTitle);
  const headText = group.active && live ? live : group.summary;
  const headIcon = group.active ? ICONS["activity"] : ICONS["layers"];

  return (
    <div className={chat.toolGroup}>
      <div
        className={`${chat.toolGroupHead} ${open ? chat.toolGroupHeadOpen : ""}`}
        role="button"
        tabIndex={0}
        onClick={toggle}
        onKeyDown={(e) => e.key === "Enter" && toggle()}
      >
        <span className={`${chat.toolGroupIcon} ${group.active ? chat.execIconLive : ""}`}>{headIcon}</span>
        <span className={chat.toolGroupTitle}>{headText || group.summary}</span>
        <span className={chat.toolGroupCount} title="工具调用次数">
          {group.toolCount}
        </span>
        {mode !== "verbose" && (
          <span className={`${chat.chainCaret} ${open ? chat.caretOpen : ""}`}>{ICONS["down"]}</span>
        )}
      </div>
      {open && (
        <div className={chat.toolGroupBody}>
          {group.members.map((m, i) => (
            <GroupMember
              key={memberKey(m)}
              member={m}
              mode={mode}
              active={lastMemberActive && i === group.members.length - 1}
              approvalAsk={approvalAsks}
              onRespondApproval={onRespondApproval}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function memberKey(m: ProcessMember): string {
  if (m.kind === "tool") return `t:${m.tool.key}`;
  return `n:${m.node.key}`;
}

/** 组内单个成员：工具 → ToolCard；推理/回复 → StepRow。 */
const GroupMember = memo(function GroupMember({
  member,
  mode,
  active,
  approvalAsk,
  onRespondApproval,
}: {
  member: ProcessMember;
  mode: ProcessDisplayMode;
  active: boolean;
  approvalAsk: ExecutionBlockProps["approvalAsk"];
  onRespondApproval: ExecutionBlockProps["onRespondApproval"];
}) {
  if (member.kind === "tool") {
    const ask = approvalAsk?.find((a) => a.toolName === member.tool.name) ?? null;
    return (
      <ToolCard
        tool={member.tool}
        mode={mode}
        active={active}
        ask={ask}
        onRespond={onRespondApproval ? (id, allow) => onRespondApproval(id, allow) : undefined}
        showApproval={mode !== "compact"}
      />
    );
  }
  // 推理 / 中间回复：StepRow 行（标题固定「思考过程」/「模型回复」）。
  const kind = member.kind === "reasoning" ? "thinking" : "reply";
  const detail = member.node.reasoning || member.node.text;
  return (
    <StepRow
      key={member.node.key}
      step={{ seq: member.node.seq, at: member.node.at, kind, title: kind === "thinking" ? "思考过程" : "模型回复", detail, callId: null }}
      active={active}
    />
  );
});

function ExecutionBlock({
  groups,
  finalAnswer,
  active,
  totalMs,
  alwaysShow,
  onExpand,
  mode,
  usage,
  approvalAsk,
  onRespondApproval,
}: ExecutionBlockProps) {
  // 一级：块标题展开态（箭头方向 + execHeadOpen 样式）。
  // 初始展开态 = active（当前执行轮首帧即显示过程区，避免闪烁；折叠由下方 effect 接管）。
  const [open, setOpen] = useState(active);
  // 二级：内容区（execBody）是否显示。
  const [bodyOpen, setBodyOpen] = useState(active);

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
  //  - 最终答案开始输出（active 且 finalAnswer，仅「无工具」轮次触发）：折叠一级；
  //  - 思考 / 工具执行阶段（active 且 !finalAnswer）：一级展开 + 二级（组区）展开。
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

  // 执行中（active）即便还没有任何组/思考，也要先亮出「思考执行」头行 + 虚线；
  // 历史/已完成轮次若完全没有内容，则不渲染（避免空标题）。
  const hasContent = groups.length > 0;
  if (!hasContent && !active) return null;

  // 思考中优先用本地节流计时（平稳跳动，每 1s 更新一次）；其余阶段用 totalMs / 时间戳跨度。
  const shownMs = thinking && typeof liveMs === "number" ? liveMs : ms;
  const durMs = shownMs ?? 0;
  // 标题行：共用时 + 输入/输出 tokens（合并在一行，不再底部另起页脚）。
  const titleParts: string[] = [`思考执行 · 共用时 ${fmtDur(durMs)}`];

  const usageParts: string[] = []
  if (usage?.inputTokens != null || usage?.outputTokens != null) usageParts.push(` 共消耗(`);
  if (usage?.inputTokens != null) usageParts.push(`输入 ${fmtTokens(usage.inputTokens)} tok`);
  if (usage?.inputTokens != null && usage?.outputTokens != null) usageParts.push(` , `);
  if (usage?.outputTokens != null) usageParts.push(`输出 ${fmtTokens(usage.outputTokens)} tok`);
  if (usage?.inputTokens != null || usage?.outputTokens != null) usageParts.push(`)`);
  titleParts.push(usageParts.join(""))

  const headTitle = titleParts.join(" · ");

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
        {/* 执行中（思考/工具阶段）：「共用时」文字带手电筒扫描高光；进入最终答案或本轮结束即停。 */}
        <span className={`${chat.execTitle} ${thinking ? chat.execTitleScan : ""}`}>{headTitle}</span>
        <span className={`${chat.chainCaret} ${open ? chat.caretOpen : ""}`}>{ICONS["down"]}</span>
      </div>
      {bodyOpen && (
        <div className={chat.execBody}>
          {groups.map((g, i) => (
            <ToolGroup
              key={g.key}
              group={g}
              mode={mode}
              approvalAsks={approvalAsk}
              onRespondApproval={onRespondApproval}
              lastMemberActive={active && !finalAnswer && i === groups.length - 1}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export default memo(ExecutionBlock);
