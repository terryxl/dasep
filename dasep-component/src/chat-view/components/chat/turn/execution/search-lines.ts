/**
 * 搜索 / glob 结果行的「状态行 vs 路径行」判据 + 相对路径补全（纯函数，零依赖）。
 *
 * 真源（2026-11-06 真机截图 + 会话 jsonl 回放）：
 *  - DSH `tool/result` 的 content 是**两个 text 块**：`content[0]="执行成功！"`（状态），
 *    `content[1]` 才是逐行的相对路径；`meta` 里另有结构化 `shape:"paths"`、`paths[]`、`total`。
 *  - dasep 投影层 `chatProjection#textOfContent` 把多个 text 块 join 成一段纯文本，
 *    于是「执行成功！」混进结果首行：被当成路径渲染成可点链接，计数还多 1
 *    （真机显示「20 个路径」，而 meta.total 其实是 19）。
 *  - glob 返回的是相对会话根目录的路径，而宿主 `readLocalFile` 直接 `existsSync(path)`
 *    要求绝对路径 → 点开必然报「文件不存在」。根目录就在工具参数 `path` 里。
 *
 * 单一真源：`blocks/block-model.ts`（过滤 + 计数）与 `summary.ts`（折叠行概览）
 * 共用这里的判据，避免两处各写一份正则而漂移。
 */

/**
 * 整行状态文本。刻意要求「整行都是状态」（尾部只许标点/空白），避免误杀
 * `成功案例.xlsx`、`完成报告.md` 这类正常文件名。
 */
const EXACT_STATUS = /^(?:执行成功|执行失败|执行完毕|操作成功|操作失败|成功|失败|完成|OK|Done|No files|No matches|未找到|无匹配|没有匹配)[!！。.,，：:\s]*$/i;

/** DSH glob 结果被截断时的固定提示行（前缀匹配即可，它们不会是文件名）。 */
const PREFIX_STATUS = /^(?:Showing\s+\d+\s+of\s+\d+\s+paths|Full sorted result stored at|to search within it|No (?:files|matches) found)/i;

export function isSearchStatusLine(raw: string): boolean {
  const line = raw.trim();
  return line === "" || EXACT_STATUS.test(line) || PREFIX_STATUS.test(line);
}

/** 像不像一条路径：含目录分隔符，或带文件扩展名。用于挑「第一个文件」做兜底。 */
export function isLikelyPathLine(raw: string): boolean {
  const line = raw.trim();
  if (isSearchStatusLine(line)) return false;
  return /[\\/]/.test(line) || /\.[A-Za-z0-9]{1,8}\s*$/.test(line);
}

/** 搜索结果文本 → 干净的路径行（去空、去状态行）。不丢任何其它原始文本。 */
export function searchPathLines(result: string): string[] {
  return result.split("\n").map((l) => l.trim()).filter((l) => !isSearchStatusLine(l));
}

/**
 * 把搜索结果里的相对路径补成宿主绝对路径，供右侧分屏 / 系统默认应用打开。
 * 显示仍用原始短名，只有「打开」这个动作走补全后的路径。
 *
 *  - 已是 Windows 盘符 / UNC / POSIX 绝对 / `~` → 原样（盘符路径统一成反斜杠）；
 *  - 没有根目录、或不是本地文件 → 原样返回（保持既有行为，不瞎猜会话 cwd）；
 *  - 其余按根目录拼接，分隔符跟随根目录（盘符路径用反斜杠）。
 */
export function resolveSearchPath(baseDir: string | null | undefined, rawPath: string): string {
  const p = rawPath.trim().replace(/^["'`]+/g, "").replace(/["'`]+$/g, "").trim();
  if (p === "" || /^(?:https?:|data:|file:\/\/)/i.test(p)) return rawPath;
  if (/^[A-Za-z]:[\\/]/.test(p)) return p.replace(/\//g, "\\");
  if (p.startsWith("\\\\") || p.startsWith("/") || p.startsWith("~")) return p;
  const base = (baseDir ?? "").trim().replace(/^["'`]+/g, "").replace(/["'`]+$/g, "").trim();
  if (base === "" || /^(?:https?:|data:)/i.test(base)) return p;
  const win = /^[A-Za-z]:[\\/]/.test(base) || base.startsWith("\\\\") || base.includes("\\");
  const sep = win ? "\\" : "/";
  // 根目录与相对片段都归一到同一种分隔符，避免 `E:\root\src/a.ts` 混合写法
  // 在 Windows 上虽然多数 API 能认，但分屏 tab 的 key / readLocalFile 仍可能踩坑。
  const normalizedBase = win ? base.replace(/\//g, "\\") : base;
  const left = normalizedBase.replace(/[\\/]+$/, "");
  const right = p.replace(/^[\\/]+/, "");
  const tail = win ? right.replace(/\//g, "\\") : right;
  return left === "" ? p : `${left}${sep}${tail}`;
}

/** 搜索工具参数里可能表示根目录的字段（按优先级）；含通配符的是 pattern，不能当根目录。 */
const SEARCH_BASE_KEYS = [
  "path", "directory", "dir", "cwd", "workdir", "working_directory",
  "root", "base_path", "baseDir", "search_path", "target",
] as const;

/**
 * 从工具参数里取搜索根目录。真机样本 `{"path":"E:\\dasepWorkSpace","pattern":"..."}`
 * 里就是绝对路径；取不到返回 null（此时保持相对路径、不猜 cwd）。
 * 流式期间 JSON 未闭合也能靠字段前缀兜底。
 */
export function searchBaseDirOf(
  args: Record<string, unknown> | null,
  argsRaw: string,
): string | null {
  for (const key of SEARCH_BASE_KEYS) {
    const v = args === null ? undefined : args[key];
    let candidate = typeof v === "string" ? v.trim() : "";
    if (candidate === "" && argsRaw !== "") {
      const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`, "i").exec(argsRaw);
      if (m !== null && m[1] !== undefined) {
        candidate = m[1].replace(/\\\\/g, "\\").replace(/\\"/g, '"').trim();
      }
    }
    if (candidate === "" || /[*?]/.test(candidate) || /^(?:https?:|data:)/i.test(candidate)) continue;
    const clean = candidate.replace(/^["'`]+/g, "").replace(/["'`]+$/g, "").trim();
    if (clean !== "") return clean;
  }
  return null;
}
