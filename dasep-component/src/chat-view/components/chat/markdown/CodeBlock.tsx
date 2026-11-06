import { memo, useMemo, useState, useEffect, useRef } from "react";
import md from "./markdown.module.scss";
import { requestHighlight } from "./highlightClient";
import { getDefaultLogger } from '@dasep-ai/common'

const log = getDefaultLogger("dasep-ui.markdown-code")

/** diff 代码块行首着色的兜底（shiki diff 失败时用）：+绿 / -红 / @@ 块头高亮。 */
function diffLine(line: string): React.ReactNode {
  if (line.startsWith("+")) return <span className={md.diffAdd}>{line}</span>;
  if (line.startsWith("-")) return <span className={md.diffDel}>{line}</span>;
  if (line.startsWith("@@")) return <span className={md.diffHunk}>{line}</span>;
  return line;
}

/**
 * 代码块：语言标签 + 折叠 + 行号切换 + 换行切换 + 复制(带确认态) + shiki 语法高亮；lang=diff 时 diff 着色。
 *
 * `simple`（2026-11-05 右侧分屏用）：去掉整个头部（语言折叠钮 + 行号/换行/复制三钮）、
 * 去掉外边框与背景色，行号恒显、不可折叠 —— 分屏里文件内容本身就是主体，工具钮全在横条上。
 *
 * 高亮（P1-5）：首帧直接渲染纯文本（monospace，不阻塞 paint），paint 后通过
 * `requestHighlight` 在 Web Worker 里异步算出逐行着色 HTML 再 hydrate 进来；
 * 语言未知 / Worker 不可用 → 始终保持纯文本（与优化前失败分支一致），不会整块白屏。
 *
 * `scrollToLine`（2026-11-05 分屏文件预览复用本组件时新增）：渲染完成后把第 N 行
 * 滚到可视区并短暂闪一下底色，替代旧版裸 pre 的「按行高估算滚动」。
 */
function CodeBlock({
  code,
  lang,
  scrollToLine,
  simple = false,
  defaultWrapped = false,
  noScroll = false,
  scrollOpen = false,
}: {
  code: string;
  lang: string;
  scrollToLine?: number;
  /** 简易模式：无头部/无折叠/无切换钮/无边框背景（右侧分屏专用）。 */
  simple?: boolean;
  /** 执行块展示块用：默认就换行，避免长行把整体宽度撑破产生横向滚动条。 */
  defaultWrapped?: boolean;
  /** 执行块展示块用：不自带限高/滚动，滚动统一交给外层 execScroll。 */
  noScroll?: boolean;
  /** noScroll 配套（2026-11-06 用户定版）：折叠态不限高且**不出滚动条**（overflow:hidden），
   *  外层「… 其余 N 行」展开后传 true → 恢复限高 + 内部滚动条。无折叠交互的展示块恒传 true。 */
  scrollOpen?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(defaultWrapped);
  const [showLines, setShowLines] = useState(true);
  const [collapsed, setCollapsed] = useState(false);
  const trimmed = code.replace(/\n$/, "");
  const lines = useMemo(() => trimmed.split("\n"), [trimmed]);
  // 着色 HTML：初始为 null（纯文本占位），Worker 算完后 hydrate。
  const [htmlLines, setHtmlLines] = useState<string[] | null>(null);
  const preRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    let alive = true;
    setHtmlLines(null);
    const targetLang = lang === "diff" ? "diff" : lang;
    requestHighlight(trimmed, targetLang).then((r) => {
      if (!alive) return;
      setHtmlLines(r);
      if (r === null) {
        log.info("代码高亮降级为纯文本", { op: "highlight", where: "chat/markdown/CodeBlock.tsx#useEffect", fields: { lang: targetLang, lines: lines.length } });
      } else {
        log.debug("代码高亮完成", { op: "highlight", where: "chat/markdown/CodeBlock.tsx#useEffect", fields: { lang: targetLang, lines: lines.length } });
      }
    });
    return () => {
      alive = false;
    };
  }, [trimmed, lang]);

  // scrollToLine：目标行渲染出来后滚到可视区中部偏上，并短暂闪一下底色（1.2s 后摘掉）。
  useEffect(() => {
    const line = scrollToLine;
    if (line === undefined || collapsed) return;
    const pre = preRef.current;
    if (pre === null) return;
    const target = pre.querySelectorAll(`.${md.codeLine}`)[line - 1] as HTMLElement | undefined;
    if (target === undefined) return;
    pre.scrollTop = Math.max(0, target.offsetTop - target.offsetHeight * 3);
    target.classList.add(md.codeLineHit);
    const t = window.setTimeout(() => target.classList.remove(md.codeLineHit), 1200);
    return () => window.clearTimeout(t);
  }, [scrollToLine, htmlLines, collapsed]);

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(trimmed);
      setCopied(true);
      setTimeout(() => setCopied(false), 1000);
      log.info("复制代码", { op: "copy", where: "chat/markdown/CodeBlock.tsx#onCopy", fields: { lang, lines: lines.length, chars: trimmed.length } });
    } catch (err) {
      log.error("复制代码失败", { op: "copy", where: "chat/markdown/CodeBlock.tsx#onCopy", fields: { lang, lines: lines.length, error: err instanceof Error ? err.message : String(err) } });
    }
  };
  return (
    <div
      className={[
        md.codeBlock,
        simple ? md.codeSimple : "",
        noScroll ? md.codeNoScroll : "",
        noScroll && scrollOpen ? md.codeOpen : "",
      ].filter(Boolean).join(" ")}
      data-lang={lang || undefined}
      data-collapsed={!simple && collapsed ? true : undefined}
    >
      {!simple && (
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
      )}
      {!simple && collapsed ? (
        <div className={md.codeCollapsedHint}>共 {lines.length} 行代码，点击左侧箭头展开</div>
      ) : (
        <pre
          ref={preRef}
          className={wrapped ? `${md.codePre} ${md.codeWrap}` : md.codePre}
          // 行号显隐走 data 属性 + CSS counter（::before 画行号）—— 伪元素内容
          // 不进选区/复制（2026-11-05 用户反馈：选中复制代码会带上行号）。
          data-lines={showLines || simple ? "on" : undefined}
        >
          <code>
            {lines.map((ln, i) => (
              <span key={i} className={md.codeLine}>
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
