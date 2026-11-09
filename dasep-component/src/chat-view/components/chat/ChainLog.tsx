import { useEffect, useState, type ReactNode } from "react";
import chat from "../../styles/chat.module.scss";
import { ICONS } from "@dasep-ai/component"
import { summarizeTurnTokens, formatTurnTokenSummary, getDefaultLogger, sanitizeValue } from "@dasep-ai/common";
const log = getDefaultLogger("dasep-ui.chain-log")
import type { ChainEntry } from "./useChatSession";

/**
 * 各聚合类型对应的标签文案、图标与样式类。
 *
 * 样式类名经 {@link chainAccentCls} 走 camelCase 访问：vite 配的是
 * `localsConvention: "camelCaseOnly"`，scss 里的 `.chain-request` 唯一导出键是
 * `chainRequest` —— 直接用 `chat["chain-request"]` 恒为 undefined（旧代码就踩了这个坑，
 * 所以左侧色条一直没生效）。
 */
const KIND: Record<ChainEntry["kind"], { label: string; icon: ReactNode; cls: string }> = {
  prompt: { label: "提问", icon: ICONS["user"], cls: "prompt" },
  inject: { label: "上下文注入", icon: ICONS["context"], cls: "inject" },
  request: { label: "请求底座", icon: ICONS["layers"], cls: "request" },
  attempt: { label: "模型调用", icon: ICONS["sparkles"], cls: "attempt" },
  reply: { label: "模型回复", icon: ICONS["chat"], cls: "reply" },
  tool: { label: "工具调用", icon: ICONS["bolt"], cls: "tool" },
  toolResult: { label: "工具结果", icon: ICONS["check"], cls: "toolResult" },
};

/**
 * 类型尾缀 → 左侧色条导出键（`toolResult` → `chainAccentToolResult`）。
 *
 * 色条类名带 `Accent` 段是刻意的：`.chain-prompt` 会与既有的 `.chainPrompt`
 * （提示词 pre 块）撞同一个 camelCase 导出键，互相覆盖。
 */
const chainAccentCls = (cls: string): string =>
  chat[`chainAccent${cls.charAt(0).toUpperCase()}${cls.slice(1)}`] ?? "";

const fmtClock = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(
    d.getSeconds(),
  ).padStart(2, "0")}`;
};

/** 命令执行结果（command/done 按 commandId 配对给 command/run 展开区）。 */
interface CommandDone {
  kind: string;
  text: string;
}

/** 单条调用链记录：时间 + 类型标签 + 标题，工具清单 / 提示词 / 详情可展开。 */
function ChainRow({ entry, commandDone, intermediate }: { entry: ChainEntry; commandDone?: CommandDone; intermediate?: boolean }) {
  const [open, setOpen] = useState(false);
  const meta = KIND[entry.kind];
  // reply 条目区分中间/最终（2026-11-04，与聊天页「中间输出」口径一致）：同轮内后面还有
  // 模型回复的 = 中间输出（调工具前打的正文）；每轮最后一条保持「模型回复」= 最终答复。
  const label = entry.kind === "reply" && intermediate === true ? "中间输出" : meta.label;
  const hasDetail = entry.detail.length > 0;
  const tools = entry.tools ?? [];
  const hasTools = tools.length > 0;
  const expandable = hasDetail || hasTools || Boolean(entry.prompt);
  return (
    <div className={`${chat.chainRow} ${chainAccentCls(meta.cls)}`}>
      <div className={chat.chainTime}>{fmtClock(entry.at)}</div>
      <div className={chat.chainKind}>
        {meta.icon}
        <span>{label}</span>
      </div>
      <div
        className={chat.chainTitle}
        title={entry.title}
        onClick={() => {
          if (expandable) {
            log.info("展开/收起调用链明细", { op: "toggle-chain-row", where: "components/chat/ChainLog.tsx#ChainRow", fields: { kind: entry.kind, title: sanitizeValue(entry.title) } });
            setOpen((o) => !o);
          }
        }}
        role={expandable ? "button" : undefined}
        tabIndex={expandable ? 0 : undefined}
        onKeyDown={expandable ? (e) => e.key === "Enter" && setOpen((o) => !o) : undefined}
      >
        <span className={chat.chainTitleText}>{entry.title}</span>
        {/* 归属人徽标（2026-11-04）：群聊推理链路平铺合并后区分这条是谁的会话产出。
            放在标题单元格里（title 列 1fr 弹性）而非独立网格项 —— 否则会掉到第二行。 */}
        {entry.actor !== undefined && entry.actor !== "" && (
          <span className={chat.chainActor} title={entry.actor}>
            {entry.actor}
          </span>
        )}
        {expandable && <span className={chat.chainCaret}>{ICONS["down"]}</span>}
      </div>
      {open && (
        <>
          {hasTools && (
            <>
              <div className={chat.chainToolsTitle}>
                本次请求携带的工具定义（{tools.length} 个，按体积降序）
              </div>
              <div className={chat.chainTools}>
                {tools.map((t) => (
                  <div key={t.name} className={chat.chainToolRow}>
                    <span className={chat.chainToolName}>{t.name}</span>
                    <span className={chat.chainToolNum}>{t.chars} 字</span>
                    <span className={chat.chainToolNum}>≈{t.tokens} tok</span>
                  </div>
                ))}
              </div>
            </>
          )}
          {entry.prompt && (
            <>
              <div className={chat.chainPromptTitle}>发送给模型的提示词</div>
              <pre className={chat.chainPrompt}>{entry.prompt}</pre>
            </>
          )}
          {/* 命令执行结果（2026-11-04）：command/run 展开区并进同 commandId 的 command/done 输出。 */}
          {entry.type === "command/run" && commandDone !== undefined && (
            <>
              <div className={chat.chainPromptTitle}>
                执行结果（{commandDone.kind === "success" ? "成功" : commandDone.kind === "error" ? "失败" : commandDone.kind}）
              </div>
              <pre className={chat.chainDetail}>{commandDone.text === "" ? "（无输出文本）" : commandDone.text}</pre>
            </>
          )}
          {hasDetail && <pre className={chat.chainDetail}>{entry.detail}</pre>}
        </>
      )}
    </div>
  );
}

/**
 * 折叠连续重复的同一命令（2026-11-04）：同标题（同命令同参数）、同归属人的 `command/run`
 * 连续出现 ≥2 次时，整块（含其间配对的 done）合成一条「命令 · /xxx（连续重复 ×N，已折叠）」。
 *
 * 背景：权限档纠偏缺陷（读错投影字段 → 每次面板重挂载都补发一条 `/permission`，已修复）
 * 在历史会话日志里堆积了几十对 run+done；会话日志不可变，只能在**显示层**折叠。
 * 单次命令（含用户真实切档）原样保留，done 配对展开不受影响。
 */
function collapseRepeatedCommands(entries: readonly ChainEntry[]): ChainEntry[] {
  const out: ChainEntry[] = [];
  let i = 0;
  while (i < entries.length) {
    const head = entries[i];
    if (head.type !== "command/run") {
      out.push(head);
      i++;
      continue;
    }
    // 向后吃掉「同标题 run → 紧随其 done」交替块（actor 相同才算同一归属）。
    const sameOwner = (a: ChainEntry, b: ChainEntry) => (a.actor ?? "") === (b.actor ?? "");
    let j = i;
    let runs = 0;
    let lastAt = head.at;
    let expectDone = false;
    while (j < entries.length) {
      const x = entries[j];
      if (!expectDone && x.type === "command/run" && x.title === head.title && sameOwner(head, x)) {
        runs++;
        lastAt = x.at;
        expectDone = true;
        j++;
        continue;
      }
      if (expectDone && x.type === "command/done" && sameOwner(head, x)) {
        lastAt = x.at;
        expectDone = false;
        j++;
        continue;
      }
      break;
    }
    if (runs >= 2) {
      out.push({
        ...head,
        title: `${head.title}（连续重复 ×${runs}，已折叠）`,
        detail: `同一命令在 ${fmtClock(head.at)}–${fmtClock(lastAt)} 连续执行 ${runs} 次。\n历史遗留：权限档纠偏缺陷（已修复）曾每次面板重挂载都重发一次；会话日志不可变，此处折叠展示。`,
      });
    } else {
      out.push(...entries.slice(i, j));
    }
    i = j;
  }
  return out;
}

/** 模型调用链面板：展示会话内每次模型交互 / 工具调用记录（数据来自 useChatSession.chain）。 */
export default function ChainLog({ chain, embedded = false, defaultOpenTurn = 'none' }: {
  chain: readonly ChainEntry[]
  /**
   * 嵌入模式（2026-11-08 群聊推理链路）：根容器不再 `flex:1 + 限高 + 自带滚动条`，
   * 高度由内容撑开，统一交给外层滚动。默认 false —— 主程序 / 单聊仍按原样自己滚。
   */
  embedded?: boolean
  /**
   * 轮次默认展开策略：'none' 全折叠（默认，主程序口径）| 'last' 展开最后一轮 | 'all' 全部展开。
   * 群聊推理链路传 'last'：进 tab 直接看到最新一轮的「提问/请求底座/模型回复/模型调用」明细，
   * 不用先点一下（用户实报「没有模型调用链路」多半就是全折叠只剩一条轮次头）。
   */
  defaultOpenTurn?: 'none' | 'last' | 'all'
}) {
  useEffect(() => {
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (chain.length === 0) {
    return <div className={`${chat.chainEmpty}${embedded ? ` ${chat.chainEmbedded}` : ''}`}>暂无模型调用记录</div>;
  }

  // 先折叠连续重复命令（历史 /permission 垃圾），再做轮次切分。
  const view = collapseRepeatedCommands(chain);

  // 按「提问(prompt)」切分轮次：一次完整问答 = 一个 prompt 到下一个 prompt 之前。
  // 判据用「本轮已有提问」而不是 cur.length > 0 —— 一轮里提问之前还有系统提示 / 注入
  // 上下文 / 请求底座（seq 都小于提问），按长度判会把底座单独切成一轮。
  // 2026-11-04 补第二判据（群聊平铺后用户实报「模型回复完了后面怎么还有一堆」）：
  // 群里 @ 员工的投喂走任务/意图注入（inject，不是 prompt），下一轮不会以提问开头 ——
  // 若只在 prompt 处切轮，下一个人的整轮（注入→底座→调用→回复）会被并进上一轮的
  // 轮次里。所以「模型回复之后出现的上下文注入」同样是新轮起点。
  const turns: ChainEntry[][] = [];
  let cur: ChainEntry[] = [];
  for (const e of view) {
    const boundary =
      (e.kind === "prompt" && cur.some((x) => x.kind === "prompt")) ||
      (e.kind === "inject" && cur.some((x) => x.kind === "reply"));
    if (boundary) {
      turns.push(cur);
      cur = [];
    }
    cur.push(e);
  }
  if (cur.length > 0) turns.push(cur);

  // command/done 按 commandId(callId) 配对给 command/run（2026-11-04 用户反馈命令条目太空）：
  // 展开命令行时直接看到「执行结果」段。map 每次渲染重建，实时流（applyEvent）后到的
  // done 事件下一帧就能配对上。
  const cmdResults = new Map<string, CommandDone>();
  for (const e of chain) {
    if (e.type === "command/done" && e.callId !== null && e.commandResult !== undefined) {
      cmdResults.set(e.callId, e.commandResult);
    }
  }

  return (
    <div className={`${chat.chain}${embedded ? ` ${chat.chainEmbedded}` : ''}`} data-selectable>
      {turns.map((turn, i) => (
        <TurnGroup
          key={i}
          index={i}
          turn={turn}
          cmdResults={cmdResults}
          defaultOpen={defaultOpenTurn === 'all' || (defaultOpenTurn === 'last' && i === turns.length - 1)}
        />
      ))}
    </div>
  );
}

/**
 * 单轮问答分组（2026-11-04 用户反馈）：整条「第 N 轮问答 · 输入X / 输出Y tok」标题行
 * 可点击折叠/展开该轮全部明细，带旋转箭头指示状态。主程序 / 单聊默认全部折叠
 * （链路动辄几十条记录，默认摊开会把轮次汇总淹没；折叠后标题行含 token 汇总仍常驻）；
 * 群聊嵌入模式可传 defaultOpen 让最后一轮直接展开，进 tab 就看得见调用明细。
 */
function TurnGroup({ index, turn, cmdResults, defaultOpen }: { index: number; turn: readonly ChainEntry[]; cmdResults: Map<string, CommandDone>; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  // 每轮汇总输入/输出 token（dasep-common 公共函数）；无数据则省略统计片段。
  const summaryText = formatTurnTokenSummary(summarizeTurnTokens(turn));
  return (
    <div className={chat.chainTurn}>
      <div
        className={chat.chainTurnHead}
        role="button"
        tabIndex={0}
        title={open ? "点击收起本轮明细" : "点击展开本轮明细"}
        onClick={() => {
          log.info("折叠/展开轮次", { op: "toggle-chain-turn", where: "components/chat/ChainLog.tsx#TurnGroup", fields: { turn: index + 1 } });
          setOpen((o) => !o);
        }}
        onKeyDown={(e) => e.key === "Enter" && setOpen((o) => !o)}
      >
        <span className={chat.chainTurnCaret} data-open={open ? "true" : undefined}>{ICONS["down"]}</span>
        <span>{`第 ${index + 1} 轮问答${summaryText ? ` · ${summaryText}` : ""}`}</span>
      </div>
      {open &&
        turn.map((e) => {
          // 同轮最后一条 reply = 最终答复（保持「模型回复」），其余 reply = 中间输出。
          let lastReplySeq: number | null = null;
          for (let k = turn.length - 1; k >= 0; k--) {
            if (turn[k].kind === "reply") {
              lastReplySeq = turn[k].seq;
              break;
            }
          }
          return (
            <ChainRow
              key={e.seq}
              entry={e}
              commandDone={e.type === "command/run" && e.callId !== null ? cmdResults.get(e.callId) : undefined}
              intermediate={e.kind === "reply" && e.seq !== lastReplySeq}
            />
          );
        })}
    </div>
  );
}
