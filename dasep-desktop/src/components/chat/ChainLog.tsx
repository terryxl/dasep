import { useEffect, useState, type ReactNode } from "react";
import chat from "../../styles/chat.module.scss";
import { ICONS } from "../icons";
import { uiLogger } from "../../dsh/log";
import type { ChainEntry } from "./useChatSession";

const log = uiLogger("dasep-ui.chain");

/** 各聚合类型对应的标签文案、图标与样式类。 */
const KIND: Record<ChainEntry["kind"], { label: string; icon: ReactNode; cls: string }> = {
  prompt: { label: "提问", icon: ICONS["user"], cls: "prompt" },
  attempt: { label: "模型调用", icon: ICONS["sparkles"], cls: "attempt" },
  reply: { label: "模型回复", icon: ICONS["chat"], cls: "reply" },
  tool: { label: "工具调用", icon: ICONS["bolt"], cls: "tool" },
  toolResult: { label: "工具结果", icon: ICONS["check"], cls: "toolResult" },
};

const fmtClock = (ms: number) => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(
    d.getSeconds(),
  ).padStart(2, "0")}`;
};

/** 单条调用链记录：时间 + 类型标签 + 标题，detail / 提示词可展开。 */
function ChainRow({ entry }: { entry: ChainEntry }) {
  const [open, setOpen] = useState(false);
  const meta = KIND[entry.kind];
  const hasDetail = entry.detail.length > 0;
  const expandable = hasDetail || Boolean(entry.prompt);
  return (
    <div className={`${chat.chainRow} ${chat[`chain-${meta.cls}`]}`}>
      <div className={chat.chainTime}>{fmtClock(entry.at)}</div>
      <div className={chat.chainKind}>
        {meta.icon}
        <span>{meta.label}</span>
      </div>
      <div
        className={chat.chainTitle}
        title={entry.title}
        onClick={() => expandable && setOpen((o) => !o)}
        role={expandable ? "button" : undefined}
        tabIndex={expandable ? 0 : undefined}
        onKeyDown={expandable ? (e) => e.key === "Enter" && setOpen((o) => !o) : undefined}
      >
        <span className={chat.chainTitleText}>{entry.title}</span>
        {expandable && <span className={chat.chainCaret}>{ICONS["down"]}</span>}
      </div>
      {open && (
        <>
          {entry.prompt && (
            <>
              <div className={chat.chainPromptTitle}>发送给模型的提示词</div>
              <pre className={chat.chainPrompt}>{entry.prompt}</pre>
            </>
          )}
          {hasDetail && <pre className={chat.chainDetail}>{entry.detail}</pre>}
        </>
      )}
    </div>
  );
}

/** 模型调用链面板：展示会话内每次模型交互 / 工具调用记录（数据来自 useChatSession.chain）。 */
export default function ChainLog({ chain }: { chain: readonly ChainEntry[] }) {
  useEffect(() => {
    log.info("打开调用链面板", {
      op: "open",
      where: "components/chat/ChainLog.tsx",
      fields: { count: chain.length },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (chain.length === 0) {
    return <div className={chat.chainEmpty}>暂无模型调用记录</div>;
  }

  // 按「提问(prompt)」切分轮次：一次完整问答 = 一个 prompt 到下一个 prompt 之前。
  const turns: ChainEntry[][] = [];
  let cur: ChainEntry[] = [];
  for (const e of chain) {
    if (e.kind === "prompt" && cur.length > 0) {
      turns.push(cur);
      cur = [];
    }
    cur.push(e);
  }
  if (cur.length > 0) turns.push(cur);

  return (
    <div className={chat.chain} data-selectable>
      {turns.map((turn, i) => (
        <div key={i} className={chat.chainTurn}>
          <div className={chat.chainTurnHead}>第 {i + 1} 轮问答</div>
          {turn.map((e) => (
            <ChainRow key={e.seq} entry={e} />
          ))}
        </div>
      ))}
    </div>
  );
}
