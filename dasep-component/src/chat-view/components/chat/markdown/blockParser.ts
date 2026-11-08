/**
 * MarkdownText 的块级（block）解析器 —— 纯函数、零依赖、无 JSX。
 *
 * 单独成文件的原因：node --test 只能跑纯 TS（.tsx 里的 JSX 剥离不了），
 * 抽出来后 tests/markdown-block-parser.test.ts 可以直接对 parseBlocks 断言。
 *
 * 表格识别口径 = GFM（GitHub Flavored Markdown）：
 * - 表头 / 分隔行 / 数据行的**首尾管道符可选**（`a | b` 与 `| a | b |` 等价）；
 * - 分隔行每格须匹配 `:?-+:?`（支持 `:---` 左对齐 / `:--:` 居中 / `---:` 右对齐）；
 * - 分隔行列数必须与表头一致，否则不算表格（防把普通段落误吞）。
 * 之前旧实现要求行以 `|` 开头且以 `|` 结尾，模型输出的
 * `凭证编号 | 凭证类别 | ...`（省略首尾管道的合法 GFM 表）会被当成段落渲染，
 * 等宽对齐在比例字体下全部散架 —— 这就是 2026-10-18「表格可读性差」的根因。
 */

export type ListItem = { text: string; num?: number; children: Block[] };

export type Block =
  | { t: "heading"; level: number; text: string }
  | { t: "paragraph"; text: string }
  | { t: "list"; ordered: boolean; items: ListItem[] }
  | { t: "quote"; lines: string[] }
  | { t: "code"; lang: string; code: string }
  | { t: "table"; header: string[]; rows: string[][] }
  | { t: "math"; source: string }
  | { t: "hr" };

export function parseRow(s: string): string[] {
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

/**
 * 判断一行是否为 GFM 表格分隔行；是则返回归一化后的单元格数组（如 ["---", ":--:"]）。
 * 要求：含 `|`、含 `-`、去掉首尾管道后每格都是 `:?-+:?`。
 */
export function isDelimiterRow(line: string): string[] | null {
  const t = line.trim();
  if (!t.includes("|") || !t.includes("-")) return null;
  const cells = t
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
  if (!cells.every((c) => /^:?-+:?$/.test(c))) return null;
  return cells;
}

/**
 * 表格起点判定（GFM 口径）：表头行含 `|`，且下一行是与表头**列数一致**的分隔行。
 * 返回表头单元格；不成立返回 null。
 */
export function tableHeaderAt(headerLine: string, delimiterLine: string | undefined): string[] | null {
  const t = headerLine.trim();
  if (t === "" || !t.includes("|")) return null;
  if (delimiterLine === undefined) return null;
  const delim = isDelimiterRow(delimiterLine);
  if (delim === null) return null;
  // 分隔行自身也含 |，若把它当表头会套娃 —— 分隔行不含非 `-:|` 字符，表头必然含正文，天然区分。
  const header = parseRow(t);
  return delim.length === header.length ? header : null;
}

/** 数据行判定（GFM：行内含 `|` 即为表行，首尾管道可选）。 */
function isTableRow(line: string): boolean {
  return line.includes("|");
}

export function parseBlocks(text: string): Block[] {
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
      // 2026-11-08：空代码块不渲染。模型常在回复末尾多吐一个孤立的 ```（或把「思考」
      // 写成空围栏），旧逻辑照样产出 code 块 → 群里冒出只有行号 1 的空 code 卡片；
      // 未闭合的孤立围栏同样会走到这里（buf 为空），一并吞掉。
      // 有内容的代码块（含带语言标记的）原样保留，不影响正常使用。
      const code = buf.join("\n");
      if (code.trim() !== "") out.push({ t: "code", lang, code });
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
    const header = tableHeaderAt(t, i + 1 < lines.length ? lines[i + 1] : undefined);
    if (header !== null) {
      flush();
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && isTableRow(lines[i])) {
        rows.push(parseRow(lines[i]));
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
