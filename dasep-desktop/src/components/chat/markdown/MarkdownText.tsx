import { useMemo } from "react";
import type { ReactNode } from "react";
import { CodeBlock } from "./CodeBlock";
import { ImageBlock } from "./ImageBlock";
import { FileLink } from "./FileLink";
import { MathBlock } from "./MathBlock";
import { JsonTree, tryParseJson } from "./JsonTree";
import md from "./markdown.module.scss";

/* ============ 行内（inline）解析 ============ */

// 非全局正则：每次 exec 取首个匹配；嵌套靠递归。末尾一项 = 行内数学 `$...$`。
const INLINE_RE =
  /(`+)([^`]+)\1|!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)|\[([^\]]+)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*|_([^_\n]+)_|(\$)([^$ \n][^$\n]*?)\$/;

/** 协议白名单：仅 http/https（mailto 也放行，图片除外由调用方区分）。 */
function sanitizeUrl(url: string): string {
  try {
    const p = new URL(url).protocol;
    return p === "http:" || p === "https:" ? url : "";
  } catch {
    return "";
  }
}

function inlineParse(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let rest = text;
  let key = 0;
  while (rest.length > 0) {
    const m = INLINE_RE.exec(rest);
    if (!m) {
      out.push(rest);
      break;
    }
    if (m.index > 0) out.push(rest.slice(0, m.index));
    const [full, , code, alt, imgUrl, ltext, linkUrl, bold, strike, ital, ital2, , math] = m;
    const sUrl = imgUrl !== undefined ? sanitizeUrl(imgUrl) : linkUrl !== undefined ? sanitizeUrl(linkUrl) : "";
    if (code !== undefined) {
      out.push(<code key={key++} className={md.inlineCode}>{code}</code>);
    } else if (imgUrl !== undefined) {
      out.push(sUrl ? <ImageBlock key={key++} src={sUrl} alt={alt ?? ""} /> : (alt || "图片"));
    } else if (linkUrl !== undefined) {
      // 外链（http/https/mailto）→ 新窗口；其余（本地/相对路径）→ 本地文件链接（FileLink，点击打开）。
      out.push(
        /^(https?:|mailto:)/i.test(linkUrl)
          ? (
              <a key={key++} className={md.link} href={linkUrl} target="_blank" rel="noreferrer">
                {inlineParse(ltext)}
              </a>
            )
          : <FileLink key={key++} href={linkUrl} />,
      );
    } else if (bold !== undefined) {
      out.push(<strong key={key++}>{inlineParse(bold)}</strong>);
    } else if (strike !== undefined) {
      out.push(<del key={key++}>{inlineParse(strike)}</del>);
    } else if (math !== undefined) {
      out.push(<MathBlock key={key++} source={math} display={false} />);
    } else {
      out.push(<em key={key++}>{inlineParse(ital ?? ital2)}</em>);
    }
    rest = rest.slice(m.index + full.length);
  }
  return out;
}

/* ============ 块级（block）解析 ============ */

type Block =
  | { t: "heading"; level: number; text: string }
  | { t: "paragraph"; text: string }
  | { t: "list"; ordered: boolean; items: string[] }
  | { t: "quote"; lines: string[] }
  | { t: "code"; lang: string; code: string }
  | { t: "table"; header: string[]; rows: string[][] }
  | { t: "math"; source: string }
  | { t: "hr" };

function parseRow(s: string): string[] {
  return s
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((x) => x.trim());
}

function parseBlocks(text: string): Block[] {
  const lines = text.split("\n");
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length > 0) {
      out.push({ t: "paragraph", text: para.join("\n") });
      para = [];
    }
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const t = line.trim();
    if (t === "") {
      flush();
      i++;
      continue;
    }
    const fence = /^```(\w*)\s*$/.exec(t);
    if (fence) {
      flush();
      const lang = fence[1];
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        buf.push(lines[i]);
        i++;
      }
      i++; // 跳过闭合围栏
      out.push({ t: "code", lang, code: buf.join("\n") });
      continue;
    }
    const mathFence = /^\$\$\s*$/.exec(t);
    if (mathFence) {
      flush();
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^\$\$\s*$/.test(lines[i].trim())) {
        buf.push(lines[i]);
        i++;
      }
      i++; // 跳过闭合 $$
      out.push({ t: "math", source: buf.join("\n") });
      continue;
    }
    const h = /^(#{1,6})\s+(.+)$/.exec(t);
    if (h) {
      flush();
      out.push({ t: "heading", level: h[1].length, text: h[2] });
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) {
      flush();
      out.push({ t: "hr" });
      i++;
      continue;
    }
    if (t.startsWith(">")) {
      flush();
      const q: string[] = [];
      while (i < lines.length && lines[i].trimStart().startsWith(">")) {
        q.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      out.push({ t: "quote", lines: q });
      continue;
    }
    if (/^\|.*\|$/.test(t) && i + 1 < lines.length && /^\|[\s:\-|]+\|$/.test(lines[i + 1].trim()) && lines[i + 1].includes("-")) {
      flush();
      const header = parseRow(t);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && /^\|.*\|$/.test(lines[i].trim())) {
        rows.push(parseRow(lines[i].trim()));
        i++;
      }
      out.push({ t: "table", header, rows });
      continue;
    }
    const u = /^[-*+]\s+(.+)$/.exec(t);
    const o = /^\d+[.)]\s+(.+)$/.exec(t);
    if (u || o) {
      flush();
      const ordered = Boolean(o);
      const items: string[] = [];
      while (i < lines.length) {
        const tt = lines[i].trim();
        if (ordered) {
          const mm = /^\d+[.)]\s+(.+)$/.exec(tt);
          if (!mm) break;
          items.push(mm[1]);
        } else {
          const mm = /^[-*+]\s+(.+)$/.exec(tt);
          if (!mm) break;
          items.push(mm[1]);
        }
        i++;
      }
      out.push({ t: "list", ordered, items });
      continue;
    }
    para.push(line);
    i++;
  }
  flush();
  return out;
}

/* ============ 渲染 ============ */

function renderBlocks(bs: Block[]): ReactNode[] {
  return bs.map((b, idx) => {
    switch (b.t) {
      case "heading": {
        const cls = b.level === 1 ? md.h1 : b.level === 2 ? md.h2 : b.level === 3 ? md.h3 : md.h;
        return <div key={idx} className={cls}>{inlineParse(b.text)}</div>;
      }
      case "paragraph":
        return (
          <p key={idx} className={md.para}>
            {inlineParse(b.text)}
          </p>
        );
      case "list": {
        const items = b.items.map((it, j) => {
          const tm = /^\[([ xX])\]\s+(.+)$/.exec(it);
          if (tm) {
            return (
              <li key={j} className={md.taskItem}>
                <input type="checkbox" checked={tm[1] !== " "} readOnly className={md.taskCheck} />
                <span className={md.taskText}>{inlineParse(tm[2])}</span>
              </li>
            );
          }
          return (
            <li key={j} className={md.li}>
              {inlineParse(it)}
            </li>
          );
        });
        return b.ordered ? (
          <ol key={idx} className={md.list}>{items}</ol>
        ) : (
          <ul key={idx} className={md.list}>{items}</ul>
        );
      }
      case "quote":
        return (
          <blockquote key={idx} className={md.quote}>
            {b.lines.map((l, j) => (
              <div key={j} className={md.quoteLine}>{inlineParse(l)}</div>
            ))}
          </blockquote>
        );
      case "code": {
        if ((b.lang === "json" || b.lang === "jsonc") && tryParseJson(b.code) !== null) {
          return <JsonTree key={idx} value={tryParseJson(b.code)} />;
        }
        return <CodeBlock key={idx} code={b.code} lang={b.lang} />;
      }
      case "math":
        return <MathBlock key={idx} source={b.source} display />;
      case "table":
        return (
          <div key={idx} className={md.tableWrap}>
            <table className={md.table}>
              <thead>
                <tr>{b.header.map((c, j) => <th key={j} className={md.th}>{inlineParse(c)}</th>)}</tr>
              </thead>
              <tbody>
                {b.rows.map((r, i2) => (
                  <tr key={i2}>
                    {r.map((c, j) => <td key={j} className={md.td}>{inlineParse(c)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "hr":
        return <hr key={idx} className={md.hr} />;
    }
  });
}

/** 对外主组件：将 assistant/user 消息文本渲染为 GFM 子集。 */
export function MarkdownText({ text }: { text: string }) {
  const node = useMemo(() => {
    const bs = parseBlocks(text);
    return <div className={md.markdown}>{renderBlocks(bs)}</div>;
  }, [text]);
  return node;
}
