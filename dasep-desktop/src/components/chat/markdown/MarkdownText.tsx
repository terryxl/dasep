import { memo, useMemo } from "react";
import type { ReactNode } from "react";
import { CodeBlock } from "./CodeBlock";
import { ImageBlock } from "./ImageBlock";
import { FileLink } from "./FileLink";
import { MathBlock } from "./MathBlock";
import { JsonTree, tryParseJson } from "./JsonTree";
import md from "./markdown.module.scss";

/* ============ 行内（inline）解析 ============ */

// 非全局正则：每次 exec 取首个匹配；嵌套靠递归。末尾三项 = 行内数学 `$...$`、裸网址、裸 Windows 路径。
const INLINE_RE =
  /(`+)([^`]+)\1|!\[([^\]]*)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)|\[([^\]]+)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*|_([^_\n]+)_|(\$)([^$ \n][^$\n]*?)\$|(https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+)|([A-Za-z]:[\\/][^<>"'\n]*\.[A-Za-z0-9]{1,16})/;

/**
 * 判断一段文本是不是"裸本地文件路径"（用于把行内代码里的 `E:\xxx\yyy.md` 自动升级为 FileLink）。
 * 严格白名单：必须是纯路径字符、有文件扩展名、不以 http/mailto 开头。
 */
function looksLikeLocalPath(s: string): boolean {
  const t = s.trim();
  if (t.length === 0 || t.length > 200) return false;
  if (/^(https?:|mailto:|file:)/i.test(t)) return false;
  // 必须有扩展名（最后一段含 .），且扩展名是纯 ASCII 字母/数字、长度合理
  const lastSeg = t.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  if (!lastSeg.includes(".") || lastSeg.startsWith(".")) return false;
  const ext = lastSeg.slice(lastSeg.lastIndexOf(".") + 1);
  if (!/^[A-Za-z0-9]+$/.test(ext) || ext.length > 20) return false;
  // 不能有非法路径/句子符号（= ; { } ( ) | ? * < > " ' 等）
  if (/[=;{}()|,，。;；?*|<>"']/.test(t)) return false;
  // 开头模式：Windows 盘符 / UNC / POSIX 绝对 / 相对路径 ./ ../
  const isAbs = /^[A-Za-z]:[\\/]/.test(t) || t.startsWith("\\\\") || t.startsWith("/");
  const isRel = /^\.{1,2}[\\/]/.test(t);
  if (!isAbs && !isRel) return false;
  return true;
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
    const [full, , code, alt, imgUrl, ltext, linkUrl, bold, strike, ital, ital2, , math, bare, winPath] = m;
    if (code !== undefined) {
      // 行内代码如果是个本地文件路径（如 `E:\Project\test.md` / `./docs/x.md`），
      // 自动升级为 FileLink（能预览就卡片，不能就纯文本）；如果是网址则保留代码样式但可点击；
      // 否则保持原 code 样式。
      if (looksLikeLocalPath(code)) {
        out.push(<FileLink key={key++} href={code.trim()} />);
      } else if (/^https?:\/\//i.test(code.trim())) {
        out.push(
          <code key={key++} className={md.inlineCode}>
            <a className={md.link} href={code.trim()} target="_blank" rel="noreferrer">{code}</a>
          </code>,
        );
      } else {
        out.push(<code key={key++} className={md.inlineCode}>{code}</code>);
      }
    } else if (bare !== undefined) {
      // 裸网址（模型直接写 http(s)://... 而非 [文字](url)）：自动转链接。
      // 去掉粘在尾部的标点（中文句号/括号等很常见），标点退回普通文本。
      const trimmed = bare.replace(/[.,;:!?)\]}>）】」、，。；：！？]+$/, "");
      const tail = bare.slice(trimmed.length);
      out.push(
        <a key={key++} className={md.link} href={trimmed} target="_blank" rel="noreferrer">
          {trimmed}
        </a>,
      );
      if (tail !== "") out.push(tail);
    } else if (winPath !== undefined) {
      // 裸 Windows 路径（模型直接写 E:\xxx\y.md，无反引号/粗体）：尾部标点剥离后校验，
      // 像「E:\xxx」这种没有扩展名/含非法字符的匹配退回普通文本，不误伤。
      const trimmed = winPath.replace(/[.,;:!?)\]}>）】」、，。；：！？]+$/, "");
      const tail = winPath.slice(trimmed.length);
      if (looksLikeLocalPath(trimmed)) {
        out.push(<FileLink key={key++} href={trimmed} />);
      } else {
        out.push(winPath);
      }
      if (tail !== "") out.push(tail);
    } else if (imgUrl !== undefined) {
      // 网络图片（http/https）→ ImageBlock（带 lightbox）；
      // 其他协议 / 本地路径 → 走 FileLink（图片类型会自动升级为缩略图卡片）。
      if (/^https?:\/\//i.test(imgUrl)) {
        out.push(<ImageBlock key={key++} src={imgUrl} alt={alt ?? ""} />);
      } else {
        out.push(<FileLink key={key++} href={imgUrl} />);
      }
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
      // 粗体内容整段是本地路径（模型爱写 **E:\xxx\y.md**）→ 升级 FileLink，不套 strong。
      if (looksLikeLocalPath(bold)) {
        out.push(<FileLink key={key++} href={bold.trim()} />);
      } else {
        out.push(<strong key={key++}>{inlineParse(bold)}</strong>);
      }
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

type ListItem = { text: string; num?: number; children: Block[] };

type Block =
  | { t: "heading"; level: number; text: string }
  | { t: "paragraph"; text: string }
  | { t: "list"; ordered: boolean; items: ListItem[] }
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

/** 行首空白宽度（tab 记 4）。 */
function indentOf(line: string): number {
  let n = 0;
  for (const ch of line) {
    if (ch === " ") n += 1;
    else if (ch === "\t") n += 4;
    else break;
  }
  return n;
}

/** 识别一行是否为列表项标记；返回编号（有序）、正文起始列与正文文本。 */
function listItemMarker(line: string): { ordered: boolean; num: number | undefined; contentCol: number; text: string } | null {
  const raw = line.slice(indentOf(line));
  const m = /^([-*+]|\d+[.)])(\s+)(.*)$/.exec(raw);
  if (!m) return null;
  const ordered = /^\d/.test(m[1]);
  const ind = indentOf(line);
  return {
    ordered,
    num: ordered ? parseInt(m[1], 10) : undefined,
    contentCol: ind + m[1].length + m[2].length,
    text: m[3],
  };
}

/** 去掉一组行的公共缩进（按非空行的最小缩进）。 */
function dedentLines(lines: string[]): string {
  let min = Infinity;
  for (const l of lines) {
    if (l.trim() === "") continue;
    min = Math.min(min, indentOf(l));
  }
  if (!Number.isFinite(min)) min = 0;
  return lines.map((l) => l.slice(Math.min(indentOf(l), min))).join("\n");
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
    const first = listItemMarker(line);
    if (first) {
      flush();
      const ind0 = indentOf(line);
      const ordered = first.ordered;
      const items: ListItem[] = [];
      while (i < lines.length) {
        const mk = listItemMarker(lines[i]);
        if (!mk || mk.ordered !== ordered || indentOf(lines[i]) !== ind0) break;
        const contentCol = mk.contentCol;
        const body: string[] = [];
        i++;
        // 收集本项的缩进正文：缩进更深的内容行 / 懒续行；空行按「下一个非空行归属」决定去留。
        while (i < lines.length) {
          const ln = lines[i];
          if (ln.trim() === "") {
            let j = i + 1;
            while (j < lines.length && lines[j].trim() === "") j++;
            if (j >= lines.length) break;
            const nind = indentOf(lines[j]);
            const nIsItem = listItemMarker(lines[j]) !== null && nind === ind0;
            if (nind > ind0 || nIsItem) {
              body.push("");
              i++;
              continue;
            }
            break;
          }
          const ind = indentOf(ln);
          if (ind >= contentCol || ind > ind0) {
            body.push(ln);
            i++;
            continue;
          }
          break;
        }
        // 正文递归解析成子块（嵌套列表 / 段落 / 代码围栏…），纯空正文跳过。
        const children = body.some((l) => l.trim() !== "") ? parseBlocks(dedentLines(body)) : [];
        items.push({ text: mk.text, num: mk.num, children });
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
          const tm = /^\[([ xX])\]\s+(.+)$/.exec(it.text);
          const head = tm ? (
            <>
              <input type="checkbox" checked={tm[1] !== " "} readOnly className={md.taskCheck} />
              <span className={md.taskText}>{inlineParse(tm[2])}</span>
            </>
          ) : (
            inlineParse(it.text)
          );
          return (
            <li
              key={j}
              className={tm ? md.taskItem : md.li}
              value={b.ordered && it.num !== undefined ? it.num : undefined}
            >
              {head}
              {it.children.length > 0 && (
                <div className={md.liChildren}>{renderBlocks(it.children)}</div>
              )}
            </li>
          );
        });
        return b.ordered ? (
          <ol key={idx} className={`${md.list} ${md.listOrdered}`}>{items}</ol>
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
function MarkdownText({ text }: { text: string }) {
  const node = useMemo(() => {
    const bs = parseBlocks(text);
    return <div className={md.markdown}>{renderBlocks(bs)}</div>;
  }, [text]);
  return node;
}

const MarkdownTextMemo = memo(MarkdownText);
export { MarkdownTextMemo as MarkdownText };
