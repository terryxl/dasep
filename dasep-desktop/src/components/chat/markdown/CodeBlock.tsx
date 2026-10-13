import { memo, useMemo, useState } from "react";
import md from "./markdown.module.scss";
import { highlightLines } from "./highlight";

/** diff 代码块行首着色的兜底（shiki diff 失败时用）：+绿 / -红 / @@ 块头高亮。 */
function diffLine(line: string): React.ReactNode {
  if (line.startsWith("+")) return <span className={md.diffAdd}>{line}</span>;
  if (line.startsWith("-")) return <span className={md.diffDel}>{line}</span>;
  if (line.startsWith("@@")) return <span className={md.diffHunk}>{line}</span>;
  return line;
}

/** 代码块：语言标签 + 折叠 + 行号切换 + 换行切换 + 复制(带确认态) + shiki 语法高亮；lang=diff 时 diff 着色。 */
function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [showLines, setShowLines] = useState(true);
  const [collapsed, setCollapsed] = useState(false);
  const trimmed = code.replace(/\n$/, "");
  const lines = useMemo(() => trimmed.split("\n"), [trimmed]);
  // shiki 逐行 HTML；未知语言 / 失败 → undefined → 纯文本。
  const htmlLines = useMemo(
    () => highlightLines(trimmed, lang === "diff" ? "diff" : lang),
    [trimmed, lang],
  );
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(trimmed);
      setCopied(true);
      setTimeout(() => setCopied(false), 1000);
    } catch {
      /* 剪贴板不可用时静默 */
    }
  };
  return (
    <div className={md.codeBlock} data-lang={lang || undefined} data-collapsed={collapsed || undefined}>
      <div className={md.codeHead}>
        <span className={md.codeHeadLeft}>
          <button
            type="button"
            className={md.codeLangBtn}
            onClick={() => setCollapsed((v) => !v)}
            title={collapsed ? `展开 ${lang || "code"} 代码块` : `折叠 ${lang || "code"} 代码块`}
            aria-expanded={!collapsed}
          >
            <span className={md.codeLang}>{lang || "code"}</span>
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden>
              <path d="M3 1.5L7 5L3 8.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </span>
        <div className={md.codeActions}>
          <button className={md.codeBtn} title={showLines ? "隐藏行号" : "显示行号"} onClick={() => setShowLines((v) => !v)}>
            {showLines ? "行号" : "行号"}
          </button>
          <button className={md.codeBtn} title={wrapped ? "不换行" : "换行"} onClick={() => setWrapped((v) => !v)}>
            {wrapped ? "换行" : "不换行"}
          </button>
          <button className={md.codeBtn} onClick={() => void onCopy()}>
            {copied ? "已复制" : "复制"}
          </button>
        </div>
      </div>
      {collapsed ? (
        <div className={md.codeCollapsedHint}>共 {lines.length} 行代码，点击左侧箭头展开</div>
      ) : (
        <pre className={wrapped ? `${md.codePre} ${md.codeWrap}` : md.codePre}>
          <code>
            {lines.map((ln, i) => (
              <span key={i} className={md.codeLine}>
                {showLines && <span className={md.codeGutter}>{i + 1}</span>}
                <span className={md.codeSrc}>
                  {htmlLines?.[i]
                    ? <span dangerouslySetInnerHTML={{ __html: htmlLines[i] }} />
                    : lang === "diff"
                      ? diffLine(ln)
                      : ln}
                </span>
              </span>
            ))}
          </code>
        </pre>
      )}
    </div>
  );
}

const CodeBlockMemo = memo(CodeBlock);
export { CodeBlockMemo as CodeBlock };

