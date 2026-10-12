import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import md from "./markdown.module.scss";

/** 基础语法着色：字符串 / 注释 / 关键字 / 数字 / 函数名，语言无关的通用规则。
 * 逐行切分成 React span（不经 innerHTML，避免注入）。 */
function highlightLine(line: string, _lang: string): ReactNode[] {
  const out: ReactNode[] = [];
  // 用正则把一行切成 关键字/字符串/注释/数字/普通 片段
  const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)|(["'`])(?:\\.|(?!\2)[^\\])*\2|\b(?:const|let|var|function|return|if|else|for|while|do|switch|case|break|continue|new|class|extends|import|export|from|async|await|try|catch|finally|throw|typeof|instanceof|in|of|def|class|elif|import|from|None|True|False|public|private|protected|static|void|int|string|bool|null|undefined|this|interface|type|enum|declare|readonly)\b|\b\d+(?:\.\d+)?\b|([A-Za-z_$][\w$]*)(?=\s*\()/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) out.push(<span key={k++}>{line.slice(last, m.index)}</span>);
    if (m[1] !== undefined) out.push(<span key={k++} className={md.tokComment}>{m[1]}</span>);
    else if (m[2] !== undefined) out.push(<span key={k++} className={md.tokString}>{m[0]}</span>);
    else if (m[3] !== undefined) out.push(<span key={k++} className={md.tokFunc}>{m[0]}</span>);
    else if (/^\d/.test(m[0])) out.push(<span key={k++} className={md.tokNum}>{m[0]}</span>);
    else out.push(<span key={k++} className={md.tokKw}>{m[0]}</span>);
    last = m.index + m[0].length;
  }
  if (last < line.length) out.push(<span key={k++}>{line.slice(last)}</span>);
  return out;
}

/** diff 代码块行首着色：+绿 / -红 / @@ 块头高亮。 */
function diffLine(line: string): ReactNode {
  if (line.startsWith("+")) return <span className={md.diffAdd}>{line}</span>;
  if (line.startsWith("-")) return <span className={md.diffDel}>{line}</span>;
  if (line.startsWith("@@")) return <span className={md.diffHunk}>{line}</span>;
  return line;
}

/** 代码块：语言标签 + 换行切换 + 复制(带确认态) + 行号 + 基础着色；lang=diff 时行首着色。 */
export function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(true);
  const [showLines, setShowLines] = useState(true);
  const trimmed = code.replace(/\n$/, "");
  const lines = useMemo(() => trimmed.split("\n"), [trimmed]);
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
    <div className={md.codeBlock} data-lang={lang || undefined}>
      <div className={md.codeHead}>
        <span className={md.codeLang}>{lang || "code"}</span>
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
      <pre className={wrapped ? md.codePre : `${md.codePre} ${md.codeNoWrap}`}>
        <code>
          {lines.map((ln, i) => (
            <span key={i} className={md.codeLine}>
              {showLines && <span className={md.codeGutter}>{i + 1}</span>}
              <span className={md.codeSrc}>{lang === "diff" ? diffLine(ln) : highlightLine(ln, lang)}</span>
            </span>
          ))}
        </code>
      </pre>
    </div>
  );
}
