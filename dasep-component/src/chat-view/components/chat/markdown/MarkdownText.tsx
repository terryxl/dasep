import { createContext, memo, useContext, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { CodeBlock } from "./CodeBlock";
import { ImageBlock } from "./ImageBlock";
import { FileLink } from "./FileLink";
import { MathBlock } from "./MathBlock";
import { JsonTree, tryParseJson } from "./JsonTree";
// 「聊天历史文档展示模式」（设置 · 通用）：文本模式 —— 正文里所有可打开的本地路径
// 一律保持原始文字，不升级成 FileLink 文档卡片（全局渲染偏好，走 store 而不透传 prop）。
import { useChatDocDisplay } from "../../../store/docPreviewStore";
import md from "./markdown.module.scss";
// 块级解析抽成纯 TS 模块（无 JSX）—— node --test 可直接对 parseBlocks 断言。
import { parseBlocks, type Block } from "./blockParser";
import { openLocalFile } from "./fileActions";
import { getDefaultLogger } from '@dasep-ai/common'

const log = getDefaultLogger("dasep-ui.markdown-text")

/* ============ 任务链接（dasep-task://）============ */

/**
 * 任务链接回调（2026-11-04）：消息正文里的 `[标题](dasep-task://<taskId>)` 行内链接
 * 点击时经此跳转（群聊 SLA 播报的任务标题 → 任务详情页）。挂在最近的 Provider 上；
 * 没挂 Provider（单聊/壳历史等消费方）→ 渲染成普通文字，不可点也不报错。
 */
export const MarkdownTaskLinkContext = createContext<{ openTask: (taskId: string) => void } | null>(null);

/** dasep-task:// 链接锚点：有回调 → 可点链接；无回调 → 纯文字（协议不外泄）。 */
function TaskAnchor({ taskId, children }: { taskId: string; children: ReactNode }) {
  const ctx = useContext(MarkdownTaskLinkContext);
  if (ctx === null) return <>{children}</>;
  return (
    <a
      className={md.link}
      role="button"
      title="查看任务详情"
      onClick={(e) => {
        e.preventDefault();
        ctx.openTask(taskId);
      }}
    >
      {children}
    </a>
  );
}

/* ============ 文本模式下的可点文件路径 ============ */

/**
 * 「聊天历史文档展示模式 = 文本」时，正文里的本地路径**保持原样文字**（不升级成文档卡片），
 * 但把它做成**链接样式且可点**：点击在聊天页右侧分屏打开；没有分屏钩子（模块前端等）
 * 时退回系统默认程序。预览模式（默认）完全不受影响 —— 那条路径仍然渲染成 FileLink 卡片。
 */
function PlainFileLink({ href, text }: { href: string; text: string }) {
  return (
    <a
      className={md.link}
      role="button"
      title={`打开：${href}`}
      onClick={(e) => {
        e.preventDefault();
        const hook = (
          window as unknown as { __dasepOpenFileInSplit?: (r: { path: string }) => boolean }
        ).__dasepOpenFileInSplit;
        if (typeof hook === "function" && hook({ path: href }) === true) return;
        void openLocalFile(href, undefined, "chat/markdown/MarkdownText.tsx#PlainFileLink");
      }}
    >
      {text}
    </a>
  );
}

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

function inlineParse(text: string, linkFiles = true): ReactNode[] {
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
      // 模型极爱把路径写成行内代码（`E:\xxx\y.txt`），而 INLINE_RE 把反引号排在第一分支，
      // 旧实现在这里无条件 push <code> —— 于是「聊天历史文档展示模式」两个档位看起来
      // 完全一样：预览模式不出 FileLink 卡片、文本模式不出可点链接，用户会以为设置坏了。
      // 判据沿用裸路径那套严格白名单（绝对路径 + 扩展名 + 无命令符号），只有「整段行内代码
      // 就是一条本地路径」才升级；命令 / 代码片段 / 相对文件名一律保持原始 <code>。
      const trimmed = code.trim();
      if (looksLikeLocalPath(trimmed)) {
        out.push(
          linkFiles
            ? <FileLink key={key++} href={trimmed} />
            : <PlainFileLink key={key++} href={trimmed} text={code} />,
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
      // linkFiles=false（用户提问正文）时**一律不转**：裸路径保持原样文字；
      // 附件（`@路径` 引用行）在更上游就被拆走了（at-menu.model 的 splitFileRefs），
      // 不会出现在这里，也不会被转成卡片。
      const trimmed = winPath.replace(/[.,;:!?)\]}>）】」、，。；：！？]+$/, "");
      const tail = winPath.slice(trimmed.length);
      if (linkFiles && looksLikeLocalPath(trimmed)) {
        out.push(<FileLink key={key++} href={trimmed} />);
      } else if (!linkFiles && looksLikeLocalPath(trimmed)) {
        // 文本模式：排版保持原样（还是那段路径文字），但做成可点链接 → 右侧分屏打开
        out.push(<PlainFileLink key={key++} href={trimmed} text={winPath} />);
      } else {
        out.push(winPath);
      }
      if (tail !== "") out.push(tail);
    } else if (imgUrl !== undefined) {
      // 网络图片（http/https）→ ImageBlock（带 lightbox）；
      // 其他协议 / 本地路径 → 走 FileLink（图片类型会自动升级为缩略图卡片）。
      // linkFiles=false 时本地路径保持原样文字（网络图片仍渲染）。
      if (/^https?:\/\//i.test(imgUrl)) {
        out.push(<ImageBlock key={key++} src={imgUrl} alt={alt ?? ""} />);
      } else if (linkFiles) {
        out.push(<FileLink key={key++} href={imgUrl} />);
      } else {
        out.push(full);
      }
    } else if (linkUrl !== undefined) {
      // 任务内链（dasep-task://<taskId>，2026-11-04）：群聊系统播报里的任务标题 → 任务详情页。
      // 不走外链新窗口、也不是本地文件，交给 TaskAnchor（无 Provider 时退纯文字）。
      if (/^dasep-task:/i.test(linkUrl)) {
        out.push(
          <TaskAnchor key={key++} taskId={decodeURIComponent(linkUrl.slice("dasep-task://".length))}>
            {inlineParse(ltext, linkFiles)}
          </TaskAnchor>,
        );
      } else if (/^(https?:|mailto:)/i.test(linkUrl)) {
        // 外链（http/https/mailto）→ 新窗口。
        out.push(
          <a key={key++} className={md.link} href={linkUrl} target="_blank" rel="noreferrer">
            {inlineParse(ltext, linkFiles)}
          </a>,
        );
      } else if (linkFiles) {
        // 其余（本地/相对路径）→ 本地文件链接（FileLink，点击打开）。
        out.push(<FileLink key={key++} href={linkUrl} />);
      } else {
        // 文本模式：只显示链接文字（不显示原始 markdown），点击 → 右侧分屏打开文件
        out.push(<PlainFileLink key={key++} href={linkUrl} text={ltext} />);
      }
    } else if (bold !== undefined) {
      // 粗体内容整段是本地路径（模型爱写 **E:\xxx\y.md**）→ 升级 FileLink，不套 strong。
      // linkFiles=false 时保持粗体样式（不转卡片）。
      if (looksLikeLocalPath(bold)) {
        out.push(
          linkFiles
            ? <FileLink key={key++} href={bold.trim()} />
            : <strong key={key++}>{bold.trim()}</strong>,
        );
      } else {
        out.push(<strong key={key++}>{inlineParse(bold, linkFiles)}</strong>);
      }
    } else if (strike !== undefined) {
      out.push(<del key={key++}>{inlineParse(strike, linkFiles)}</del>);
    } else if (math !== undefined) {
      out.push(<MathBlock key={key++} source={math} display={false} />);
    } else {
      out.push(<em key={key++}>{inlineParse(ital ?? ital2, linkFiles)}</em>);
    }
    rest = rest.slice(m.index + full.length);
  }
  return out;
}


/* ============ 表格块（悬停复制） ============ */

/** 表格块还原成 Markdown 管道表（复制用；单元格内 | 与换行转义）。 */
function tableToMarkdown(b: Extract<Block, { t: "table" }>): string {
  const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const line = (cells: string[]) => `| ${cells.map(esc).join(" | ")} |`;
  return [
    line(b.header),
    `|${b.header.map(() => "---").join("|")}|`,
    ...b.rows.map((r) => line(b.header.map((_, i) => r[i] ?? ""))),
  ].join("\n");
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 降级：clipboard API 在部分 webview 下不可用 → 隐藏 textarea + execCommand
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

function CopyIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="5.2" y="5.2" width="8.6" height="8.6" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M11 2.8H3.8A1.3 1.3 0 0 0 2.5 4.1v7.1" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 8.5 6.5 12 13 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** 表格块：容器悬停时表头左上浮出复制图标，点击复制整张表的 Markdown。 */
function TableBlock({ b, linkFiles }: { b: Extract<Block, { t: "table" }>; linkFiles: boolean }) {
  const [copied, setCopied] = useState(false);
  const onCopy = () => {
    void copyText(tableToMarkdown(b)).then((ok) => {
      if (!ok) {
        log.warn("复制表格失败", { op: "copy", where: "chat/markdown/MarkdownText.tsx#TableBlock.onCopy", fields: { cols: b.header.length, rows: b.rows.length } });
        return;
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
      log.info("复制表格（Markdown）", { op: "copy", where: "chat/markdown/MarkdownText.tsx#TableBlock.onCopy", fields: { cols: b.header.length, rows: b.rows.length } });
    });
  };
  return (
    <div className={md.tableBox}>
      <button
        type="button"
        className={copied ? `${md.tableCopyBtn} ${md.tableCopied}` : md.tableCopyBtn}
        title="复制表格（Markdown）"
        onClick={onCopy}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </button>
      <div className={md.tableWrap}>
        <table className={md.table}>
          <thead>
            <tr>{b.header.map((c, j) => <th key={j} className={md.th}>{inlineParse(c, linkFiles)}</th>)}</tr>
          </thead>
          <tbody>
            {b.rows.map((r, i2) => (
              <tr key={i2}>
                {r.map((c, j) => <td key={j} className={md.td}>{inlineParse(c, linkFiles)}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ============ 渲染 ============ */

function renderBlocks(bs: Block[], linkFiles = true): ReactNode[] {
  return bs.map((b, idx) => {
    switch (b.t) {
      case "heading": {
        const cls = b.level === 1 ? md.h1 : b.level === 2 ? md.h2 : b.level === 3 ? md.h3 : md.h;
        return <div key={idx} className={cls}>{inlineParse(b.text, linkFiles)}</div>;
      }
      case "paragraph":
        return (
          <p key={idx} className={md.para}>
            {inlineParse(b.text, linkFiles)}
          </p>
        );
      case "list": {
        const items = b.items.map((it, j) => {
          const tm = /^\[([ xX])\]\s+(.+)$/.exec(it.text);
          const head = tm ? (
            <>
              <input type="checkbox" checked={tm[1] !== " "} readOnly className={md.taskCheck} />
              <span className={md.taskText}>{inlineParse(tm[2], linkFiles)}</span>
            </>
          ) : (
            inlineParse(it.text, linkFiles)
          );
          return (
            <li
              key={j}
              className={tm ? md.taskItem : md.li}
              value={b.ordered && it.num !== undefined ? it.num : undefined}
            >
              {head}
              {it.children.length > 0 && (
                <div className={md.liChildren}>{renderBlocks(it.children, linkFiles)}</div>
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
              <div key={j} className={md.quoteLine}>{inlineParse(l, linkFiles)}</div>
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
        return <TableBlock key={idx} b={b} linkFiles={linkFiles} />;
      case "hr":
        return <hr key={idx} className={md.hr} />;
    }
  });
}

/**
 * 对外主组件：将 assistant/user 消息文本渲染为 GFM 子集。
 *
 * `linkFiles`（默认 true）：是否把正文里的本地文件路径升级成 FileLink 文档卡片。
 * **用户提问侧传 false** —— 用户输入的正文**不做任何路径转化**：裸路径（含粗体、行内代码、
 * `[]()` 本地目标）一律保持原样文字。`@路径` 引用行（= 附件形态）更早就被 ChatHistory
 * 用 splitFileRefs 从正文里拆出去、交给消息下方的附件排（UserAttachmentList）渲染；
 * 模型回复侧保持默认 true，路径卡片（含图片预览）照旧。
 *
 * ★ 「聊天历史文档展示模式」（设置 · 通用）在这里**与**上去：只有
 * `linkFiles && mode === "preview"` 时才升级卡片。切到文本模式 —— 正文里
 * 所有可打开的路径地址（裸路径 / 粗体路径 / `![]()` 与 `[]()` 的本地目标）
 * 一律退回原始文字，也不再发任何读文件 RPC（FileLink 一挂载就会读文件）。
 * 网络图片（http/https）不受影响 —— 它不依赖这个档位，也不产生文档卡片。
 * 走 store 订阅而不是透传 prop：MarkdownText 在聊天历史里实例很多，
 * 且 ToolCard（工具结果里的 diff / 输出）也复用同一套渲染。
 */
function MarkdownTextBase({ text, linkFiles = true }: { text: string; linkFiles?: boolean }) {
  const docDisplay = useChatDocDisplay();
  const allowFiles = linkFiles && docDisplay === "preview";
  const node = useMemo(() => {
    const bs = parseBlocks(text);
    return <div className={md.markdown}>{renderBlocks(bs, allowFiles)}</div>;
  }, [text, allowFiles]);
  return node;
}

const MarkdownText = memo(MarkdownTextBase);
// ⚠️ 不能写 `export { MarkdownTextMemo as MarkdownText }` 这类**改名导出**：经 vendor-shim
// （export * 链 + Rollup manualChunks）会把导出名错误落成内部名（MarkdownTextMemo），
// 模块前端按 `MarkdownText` 取符号直接模块加载失败（2026-10-30 实测）。导出绑定必须与
// 消费方引用的名字字面一致。
export { MarkdownText, MarkdownTextBase };
