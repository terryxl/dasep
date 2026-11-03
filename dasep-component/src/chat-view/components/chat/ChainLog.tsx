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

/** 单条调用链记录：时间 + 类型标签 + 标题，工具清单 / 提示词 / 详情可展开。 */
function ChainRow({ entry }: { entry: ChainEntry }) {
  const [open, setOpen] = useState(false);
  const meta = KIND[entry.kind];
  const hasDetail = entry.detail.length > 0;
  const tools = entry.tools ?? [];
  const hasTools = tools.length > 0;
  const expandable = hasDetail || hasTools || Boolean(entry.prompt);
  return (
    <div className={`${chat.chainRow} ${chainAccentCls(meta.cls)}`}>
      <div className={chat.chainTime}>{fmtClock(entry.at)}</div>
      <div className={chat.chainKind}>
        {meta.icon}
        <span>{meta.label}</span>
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
          {hasDetail && <pre className={chat.chainDetail}>{entry.detail}</pre>}
        </>
      )}
    </div>
  );
}

/** 模型调用链面板：展示会话内每次模型交互 / 工具调用记录（数据来自 useChatSession.chain）。 */
export default function ChainLog({ chain }: { chain: readonly ChainEntry[] }) {
  useEffect(() => {
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (chain.length === 0) {
    return <div className={chat.chainEmpty}>暂无模型调用记录</div>;
  }

  // 按「提问(prompt)」切分轮次：一次完整问答 = 一个 prompt 到下一个 prompt 之前。
  // 判据用「本轮已有提问」而不是 cur.length > 0 —— 一轮里提问之前还有系统提示 / 注入
  // 上下文 / 请求底座（seq 都小于提问），按长度判会把底座单独切成一轮。
  const turns: ChainEntry[][] = [];
  let cur: ChainEntry[] = [];
  for (const e of chain) {
    if (e.kind === "prompt" && cur.some((x) => x.kind === "prompt")) {
      turns.push(cur);
      cur = [];
    }
    cur.push(e);
  }
  if (cur.length > 0) turns.push(cur);

  return (
    <div className={chat.chain} data-selectable>
      {turns.map((turn, i) => {
        // 每轮汇总输入/输出 token（dasep-common 公共函数）；无数据则省略统计片段。
        const summary = summarizeTurnTokens(turn);
        const summaryText = formatTurnTokenSummary(summary);
        return (
          <div key={i} className={chat.chainTurn}>
            <div className={chat.chainTurnHead}>
              {`第 ${i + 1} 轮问答`}
              {summaryText ? ` · ${summaryText}` : ""}
            </div>
            {turn.map((e) => (
              <ChainRow key={e.seq} entry={e} />
            ))}
          </div>
        );
      })}
    </div>
  );
}
