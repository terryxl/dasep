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
import type { ApprovalAskView } from "dasep-common";
import { usePendingFocusCallId, clearFocusTool } from "../../../store/toolFocusStore";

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
  /** P1-C：命中本卡片的 pending 审批（同工具名）；null = 无。 */
  ask?: ApprovalAskView | null;
  /** P1-C：回应审批（allow=true 放行 / false 拒绝）。 */
  onRespond?: (askId: string, allow: boolean) => void;
  /** 是否在工具行内渲染审批按钮（默认 true；compact 不渲染）。 */
  showApproval?: boolean;
}

function ToolCard({ tool, mode, active = false, ask, onRespond, showApproval = true }: ToolCardProps) {
  const cat = toolCategory(tool.name);
  const phase = PHASE_META[tool.phase];
  const summary = toolSummary(tool.argsRaw);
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
  const resultLines = tool.resultText ? tool.resultText.split("\n").length : 0;
  const resultKB = tool.resultText ? Math.ceil(tool.resultText.length / 1024) : 0;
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
  const showDiff = isWriteEdit && looksLikeDiff(tool.resultText);

  const copyResult = () => {
    if (!tool.resultText) return;
    navigator.clipboard?.writeText(tool.resultText).then(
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

  const responding = useRef(false);
  const respond = (allow: boolean) => {
    if (!ask || responding.current) return;
    responding.current = true;
    onRespond?.(ask.id, allow);
  };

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
            tool.resultText !== "" && (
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
                    <MarkdownText text={"```diff\n" + tool.resultText + "\n```"} />
                  ) : (
                    <pre className={chat.toolCardPre}>{tool.resultText}</pre>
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

          {/* P1-C：审批按钮（同工具名的 pending ask） */}
          {showApproval && ask && tool.phase === "running" && (
            <div className={chat.toolCardApproval}>
              <span className={chat.toolCardApprovalReason}>
                {ask.displayReason?.zh ?? ask.reason}
              </span>
              <span className={chat.toolCardApprovalActions}>
                <button type="button" className={chat.toolCardAllow} onClick={() => respond(true)}>
                  允许
                </button>
                <button type="button" className={chat.toolCardDeny} onClick={() => respond(false)}>
                  拒绝
                </button>
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default memo(ToolCard);
