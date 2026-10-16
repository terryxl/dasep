/**
 * ToolCard —— 单个工具调用卡片（P0-B / P0-C）。
 *
 * 取代链日志里的纯文本行：每个工具调用是一张卡片 ——
 *  - 头部：类别图标 + 工具名 + **人话摘要**（按字段优先级从参数取，160 字素簇截断）
 *    + 状态（running / done / error / interrupted）；
 *  - 展开：参数（JSON 树）+ 结果（默认收起、错误默认展开、限高 + 「展开全部」+ 复制）；
 *  - 写操作类（write / edit）：结果若为 diff 文本 → 复用 ```diff 着色渲染；
 *  - 失败红 / 中断灰 +「已中断」（不再永远转圈）；
 *  - P1-C：命中 pending 审批（同工具名）时，卡片内渲染「允许 / 拒绝」按钮（输入框上方
 *    的 PermissionAskBar 保留为兜底，防止卡片不在视口）。
 *
 * 展示模式（P1-B）：
 *  - standard：卡片折叠（仅头行），可点击展开；
 *  - detailed / verbose：默认展开参数与结果；verbose 恒展开、不提供收起。
 *  模式只决定**初始**状态：用户手动切换后不随模式重置（key 稳定不重挂载 → useDisclosure
 *  语义，对齐 DSH G10）。
 *
 * memo 说明：投影节点引用稳定（chatProjection 复用签名）→ 流式期间只有变化的卡片重渲染。
 */
import { memo, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import chat from "../../../styles/chat.module.scss";
import { ICONS } from "../../icons";
import type { ToolCallNode } from "../projection/chatProjection";
import { summarizeToolArgs, toolCategory, type ToolCategory } from "../projection/processGroups";
import { JsonTree, tryParseJson } from "../markdown/JsonTree";
import { MarkdownText } from "../markdown/MarkdownText";
import type { ProcessDisplayMode } from "../../../store/thinkingChainStore";
import { usePendingFocusCallId, clearFocusTool } from "../../../store/toolFocusStore";
import { useAskByCallId, respondApproval } from "../../../store/approvalPendingStore";
import { stripSentinel } from "../../../lib/toolNotFound";

/** 摘要截断上限（字素簇；末尾「…」计入上限，对齐 DSH 160）。 */
const SUMMARY_MAX_CLUSTERS = 160;

/** 结果限高阈值：超过 N 行或 N KB → 内部滚动 + 「展开全部」。 */
const RESULT_MAX_LINES = 40;
const RESULT_MAX_KB = 4;

/* ── 类别 → 图标 / 颜色（类名在 scss 里按工具名走 keyed slot） ── */
const CATEGORY_ICON: Record<ToolCategory, ReactNode> = {
  read: ICONS["filetext"],
  search: ICONS["search"],
  write: ICONS["pencil"],
  edit: ICONS["sliders"],
  command: ICONS["bolt"],
  web: ICONS["link"],
  subagent: ICONS["chat"],
  plan: ICONS["layers"],
  question: ICONS["bulb"],
  other: ICONS["activity"],
};

const PHASE_META: Record<
  ToolCallNode["phase"],
  { label: string; icon: ReactNode; cls: string; live: boolean }
> = {
  running: { label: "运行中", icon: ICONS["activity"], cls: "running", live: true },
  done: { label: "已完成", icon: ICONS["check"], cls: "done", live: false },
  error: { label: "失败", icon: ICONS["alert"], cls: "error", live: false },
  interrupted: { label: "已中断", icon: ICONS["stop"], cls: "interrupted", live: false },
};

/** 截断到 N 字素簇（码点近似；末尾 … 计入）。 */
function truncateClusters(text: string, max: number): string {
  const clusters = Array.from(text);
  if (clusters.length <= max) return text;
  return clusters.slice(0, max - 1).join("") + "…";
}

/** 人话摘要：按字段优先级取 + 空白合并 + 160 字素簇截断。 */
export function toolSummary(argsRaw: string): string {
  const s = summarizeToolArgs(argsRaw);
  return truncateClusters(s, SUMMARY_MAX_CLUSTERS);
}

/** 结果是否像 diff 文本（写类工具的结果）：首行含 diff 标记或以 ---/+++ 开头。 */
function looksLikeDiff(text: string): boolean {
  const t = text.trimStart();
  if (!t) return false;
  const lines = t.split("\n").filter((l) => l.trim() !== "");
  if (lines.length === 0) return false;
  const first = lines[0].trim();
  if (/^diff\b/.test(first) || first.startsWith("---") || first.startsWith("+++")) return true;
  // 大部分行以 +/- 开头（且非列表/引用）
  if (lines.length >= 3) {
    const marked = lines.filter((l) => /^[+-]/.test(l.trimStart())).length;
    return marked / lines.length > 0.5;
  }
  return false;
}

export interface ToolCardProps {
  /** 投影工具节点（引用稳定 → memo 有效）。 */
  tool: ToolCallNode;
  /** 展示模式（决定初始展开态；verbose 恒展开）。 */
  mode: ProcessDisplayMode;
  /** 是否正在执行这一步（true=展开；false=已完成，默认折叠）。 */
  active?: boolean;
}

function ToolCard({ tool, mode, active = false }: ToolCardProps) {
  // C / 审批锚回工具卡：本卡片 callId 命中 pending 审批时，直接在卡片内渲染允许/禁止按钮。
  const approvalAsk = useAskByCallId(tool.callId);
  const [approvalAnswering, setApprovalAnswering] = useState(false);
  const onApprove = async (allow: boolean) => {
    if (!approvalAsk || approvalAnswering) return;
    setApprovalAnswering(true);
    try {
      await respondApproval(approvalAsk.id, allow);
    } finally {
      setApprovalAnswering(false);
    }
  };
  const cat = toolCategory(tool.name);
  const phase = PHASE_META[tool.phase];
  const summary = toolSummary(tool.argsRaw);
  // auto 档 not-found 兜底结果带哨兵前缀（内部标记），展示时剥离，避免把内部标记暴露给普通用户。
  const toolResultText = stripSentinel(tool.resultText);
  // 初始展开：verbose 恒展开；正在执行（active）展开；已完成默认折叠。
  const [open, setOpen] = useState(mode === "verbose" || active);
  // verbose 恒展开；active 变化时同步（执行中展开，完成后折叠）。
  useEffect(() => {
    if (mode === "verbose") {
      setOpen(true);
    } else {
      setOpen(active);
    }
  }, [mode, active]);

  // 结果统计（行数 / KB）。
  const resultLines = toolResultText ? toolResultText.split("\n").length : 0;
  const resultKB = toolResultText ? Math.ceil(toolResultText.length / 1024) : 0;
  const resultBig = resultLines > RESULT_MAX_LINES || resultKB > RESULT_MAX_KB;
  const [resultExpanded, setResultExpanded] = useState(false);
  // 错误结果默认展开（用户必须看到失败原因）。
  useEffect(() => {
    if (tool.resultIsError || tool.phase === "interrupted") setResultExpanded(true);
  }, [tool.resultIsError, tool.phase]);
  const [copied, setCopied] = useState(false);

  // 参数 JSON 树：可解析 → 树；否则 pre 原文。
  const argValue = tryParseJson(tool.argsRaw);
  // 写类工具 + 结果像 diff → diff 渲染（复用 MarkdownText 的 ```diff 着色）。
  const isWriteEdit = cat === "write" || cat === "edit";
  const showDiff = isWriteEdit && looksLikeDiff(toolResultText);

  const copyResult = () => {
    if (!toolResultText) return;
    navigator.clipboard?.writeText(toolResultText).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      },
      () => {},
    );
  };

  const toggle = () => {
    if (mode === "verbose") return; // verbose 不支持收起
    setOpen((o) => !o);
  };

  const getCLs = (top: string, cls: string) => {
    const clsKey = top + cls.charAt(0).toUpperCase() + cls.slice(1);
    return clsKey;
  }

  // T13 / 点任务行→定位 ToolCard：本卡片 callId 命中一次性焦点请求时，滚动进视口 + 高亮 2.5s。
  const rootRef = useRef<HTMLDivElement>(null);
  const focusCallId = usePendingFocusCallId();
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (focusCallId === null || focusCallId !== tool.callId) return;
    const el = rootRef.current;
    if (el === null) return;
    // 等一帧确保刚切换的会话已完成布局，再平滑滚动到卡片中部。
    const raf = requestAnimationFrame(() => {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    setFocused(true);
    const t = window.setTimeout(() => {
      setFocused(false);
      clearFocusTool();
    }, 2500);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(t);
    };
  }, [focusCallId, tool.callId]);

  return (
    <div
      ref={rootRef}
      className={`${chat.toolCard} ${chat[getCLs("toolCard", phase.cls)]}${focused ? ` ${chat.toolCardFocused}` : ""}`}
      data-tool-callid={tool.callId}
    >
      <div
        className={chat.toolCardHead}
        role="button"
        tabIndex={0}
        onClick={toggle}
        onKeyDown={(e) => e.key === "Enter" && toggle()}
        title={summary || tool.name}
      >
        <span className={`${chat.toolCardIcon} ${phase.live ? chat.toolCardIconLive : ""}`}>
          {CATEGORY_ICON[cat]}
        </span>
        <span className={chat.toolCardLabel}>工具执行</span>
        <span className={chat.toolCardName} title={tool.name}>
          {tool.name}
        </span>
        {summary && <span className={chat.toolCardSummary}>{summary}</span>}
        <span className={`${chat.toolCardPhase} ${chat[getCLs("toolCardPhase", phase.cls)]}`}>
          {phase.icon}
          {phase.label}
        </span>
        {mode !== "verbose" && (
          <span className={`${chat.toolCardCaret} ${open ? chat.caretOpen : ""}`}>
            {ICONS["down"]}
          </span>
        )}
      </div>

      {open && (
        <div className={chat.toolCardBody}>
          {/* 参数：JSON 树 / pre 原文 */}
          <div className={chat.toolCardSection}>
            <div className={chat.toolCardSectionTitle}>参数</div>
            {argValue !== null ? (
              <JsonTree value={argValue} />
            ) : (
              <pre className={chat.toolCardPre}>{tool.argsRaw || "(无参数)"}</pre>
            )}
          </div>

          {/* 结果：有结果才渲染；运行中显示等待态 */}
          {tool.phase === "running" ? (
            <div className={`${chat.toolCardResult} ${chat.toolCardResultWaiting}`}>
              <span className={chat.toolCardIconLive}>{ICONS["activity"]}</span>
              等待工具返回…
            </div>
          ) : (
            toolResultText !== "" && (
              <div className={`${chat.toolCardResult} ${chat[getCLs("toolCardResult", phase.cls)]}`}>
                <div className={chat.toolCardResultHead}>
                  <span className={chat.toolCardSectionTitle}>
                    结果 · {resultLines} 行 / {resultKB} KB
                  </span>
                  <button
                    type="button"
                    className={chat.toolCardCopy}
                    onClick={(e) => {
                      e.stopPropagation();
                      copyResult();
                    }}
                    title="复制整个结果"
                  >
                    {ICONS["copy"]}
                    {copied ? "已复制" : "复制"}
                  </button>
                  {resultBig && (
                    <button
                      type="button"
                      className={chat.toolCardExpandAll}
                      onClick={(e) => {
                        e.stopPropagation();
                        setResultExpanded((v) => !v);
                      }}
                    >
                      {resultExpanded ? "收起 ↑" : "展开全部 ↓"}
                    </button>
                  )}
                </div>
                <div className={resultBig && !resultExpanded ? chat.toolCardResultScroll : undefined}>
                  {showDiff ? (
                    <MarkdownText text={"```diff\n" + toolResultText + "\n```"} />
                  ) : (
                    <pre className={chat.toolCardPre}>{toolResultText}</pre>
                  )}
                </div>
                {tool.resultIsError && tool.resultCode && (
                  <div className={chat.toolCardErrorCode}>
                    {tool.resultCode}
                    {tool.resultReason ? ` · ${tool.resultReason}` : ""}
                  </div>
                )}
              </div>
            )
          )}

          {/* C / 审批锚回工具卡：本卡片 callId 命中 pending 审批时，直接在这里渲染允许/禁止按钮；
              输入框上方的 PermissionAskBar 仅兜底「无 callId 无法锚定」的 ask。 */}
          {approvalAsk && (
            <div className={chat.toolCardSection}>
              <div className={chat.toolCardSectionTitle}>
                需要授权 · {approvalAsk.toolName}
                {approvalAsk.escalation && (
                  <span className={chat.permissionAskEscalation}>提权到完全访问</span>
                )}
              </div>
              <div className={chat.permissionAskReason}>
                {approvalAsk.displayReason?.zh ?? approvalAsk.reason}
              </div>
              {approvalAsk.escalation && (
                <div className={chat.permissionAskEscalationHint}>
                  ⚠️ 这不是普通「授权写入」，而是把沙箱临时提升到「完全访问」，仅本次生效
                </div>
              )}
              <div className={chat.permissionAskActions}>
                <button
                  type="button"
                  className={chat.permissionAskAllow}
                  disabled={approvalAnswering}
                  onClick={(e) => {
                    e.stopPropagation();
                    void onApprove(true);
                  }}
                >
                  {approvalAsk.escalation
                    ? "提权·仅本次允许"
                    : approvalAsk.scope === "turn"
                      ? "本回合允许"
                      : "仅本次允许"}
                </button>
                <button
                  type="button"
                  className={chat.permissionAskDeny}
                  disabled={approvalAnswering}
                  onClick={(e) => {
                    e.stopPropagation();
                    void onApprove(false);
                  }}
                >
                  禁止操作
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default memo(ToolCard);
