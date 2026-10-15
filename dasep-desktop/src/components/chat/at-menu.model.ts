/**
 * AtMenu 的纯逻辑：`@` 触发识别 + 引用文本语法 + 面包屑。
 *
 * 单独一个模块（不含 React / DOM），与 `slash-menu.model.ts` 同一套理由：这几条是
 * 「用户看得见的行为」的判定核心（该不该弹、插入什么文本、能不能回退），错一点就
 * 要么不弹要么写坏草稿；而且可以在 Node 里直接单测（`.workbuddy/scratch/at-menu-smoke.mjs`）。
 *
 * **规则逐字对齐 DSH 官方**（vendor packages/context/file-reference/src/grammar.ts），
 * 我们只是把「单行编辑器」的入参换成了「多行 textarea + 光标」：
 * - {@link activeAtToken} ← 官方 `activeAtToken`：`@` 必须落在行首/空白之后
 *   （所以邮箱里的 `@` 不触发），支持用户显式打开的 `@"…` 引号形式。
 * - {@link formatFileMention} ← 官方 `formatFileMention`：含空白的路径写成 `@"path"`；
 *   **目录**的引号形式故意不收尾（`@"dir/`）——引号开着，用户接着往下敲就是下钻。
 *
 * 路径语义（官方 FILE_REFERENCE_PROMPT 的口径）：尾斜杠 = 目录，其余 = 文件。
 *
 * @module components/chat/at-menu.model
 */

/** `@` 引用的一枚候选（= 服务端 `FileReferenceCandidate`，这里只依赖结构以免循环 import）。 */
export interface AtCandidate {
  /** 工作区相对路径（服务端给的原始形态）。 */
  readonly path: string
  readonly kind: 'file' | 'directory'
}

/** 光标处还活着的 `@` token。 */
export interface ActiveAtToken {
  /** token 在**全文**里的起始下标（替换从这里开始）。 */
  readonly start: number
  /** 全文里的结束下标（= 光标处）。 */
  readonly end: number
  /** `@`（或 `@"`）之后的路径文本——候选查询就用它。 */
  readonly query: string
  /** 用户显式打开了引号（`@"…`）。 */
  readonly quoted: boolean
}

/**
 * 取光标所在行里活跃的 `@` token。
 *
 * 与官方实现的唯一差别：官方拿的是「当前行 + 列号」，我们只有全文与光标，所以先按
 * `\n` 切出当前行，再把行内位置换算回全文下标。
 *
 * @param text - 输入框全文。
 * @param caret - 光标位置（`selectionStart`）。
 * @returns 命中则给出 token 的绝对区间与 query；否则 null。
 */
export function activeAtToken(text: string, caret: number): ActiveAtToken | null {
  if (caret < 0 || caret > text.length) return null
  const lineStart = text.lastIndexOf('\n', caret - 1) + 1
  const line = text.slice(lineStart, caret)
  // 引号形式优先：`@"…` 里可以带空格，普通形式遇空白就断
  const quoted = /(?:^|\s)(@"([^"]*))$/u.exec(line)
  if (quoted !== null && quoted[1] !== undefined && quoted[2] !== undefined) {
    return { start: lineStart + line.length - quoted[1].length, end: caret, query: quoted[2], quoted: true }
  }
  const plain = /(?:^|\s)(@([^\s]*))$/u.exec(line)
  if (plain === null || plain[1] === undefined || plain[2] === undefined) return null
  return { start: lineStart + line.length - plain[1].length, end: caret, query: plain[2], quoted: false }
}

/**
 * 把候选格式化成写进草稿的 mention 文本（官方 `formatFileMention` 的逐字复刻）。
 *
 * @param candidate - 选中的文件 / 目录。
 * @param preserveQuote - 即使路径不含空白也保留引号（= 用户本来就是从 `@"` 里选的）。
 * @returns 插入文本；路径含引号 / 控制字符等无法安全表达时返回 `undefined`。
 */
export function formatFileMention(candidate: AtCandidate, preserveQuote: boolean): string | undefined {
  const path = candidate.kind === 'directory' ? `${candidate.path}/` : candidate.path
  if (/[\u0000-\u001f\u007f-\u009f"]/u.test(path)) return undefined
  const quoted = preserveQuote || /\s/u.test(path)
  if (!quoted) return `@${path}`
  // 目录保持引号开着：用户接着敲下一层就是下钻（官方同款）
  if (candidate.kind === 'directory') return `@"${path}`
  return `@"${path}"`
}

/**
 * 用 mention 文本替换掉光标处那个 token。
 * @param text - 输入框全文。
 * @param token - {@link activeAtToken} 的结果。
 * @param mention - 要写入的文本（如 `@src/main.ts`）。
 * @returns 新全文 + 新光标位置（落在插入内容之后）。
 */
export function replaceToken(text: string, token: ActiveAtToken, mention: string): { text: string; caret: number } {
  return { text: text.slice(0, token.start) + mention + text.slice(token.end), caret: token.start + mention.length }
}

/**
 * 从写进草稿的 mention 文本反推「路径 query + 引号态」。
 *
 * 下钻 / 点面包屑后要立刻按新路径重列候选，此时不能等 `onSelect` 重算（受控输入框的
 * 光标落位在 value 更新之后），所以要能从 mention 自己还原出 query。
 * @param mention - {@link formatFileMention} 产出的文本。
 */
export function mentionPath(mention: string): { query: string; quoted: boolean } {
  if (mention.startsWith('@"')) return { query: mention.slice(2), quoted: true }
  return { query: mention.startsWith('@') ? mention.slice(1) : mention, quoted: false }
}

/** 一行候选的展示拆分：末段是名字，前面是所在目录（行里弱化显示）。 */
export function splitCandidatePath(path: string): { name: string; parent: string } {
  const slash = path.lastIndexOf('/')
  if (slash < 0) return { name: path, parent: '' }
  return { name: path.slice(slash + 1), parent: path.slice(0, slash) }
}

/** 面包屑的一节：点它就回到那一层（把它的 mention 写回草稿、菜单保持打开）。 */
export interface AtCrumb {
  readonly label: string
  /** 回退到这一层要写入的文本（如 `@`、`@src/`）。 */
  readonly mention: string
}

/**
 * 下钻后面包屑：从工作区根到**当前正在列的那一层**。
 *
 * 官方只在「下钻动作产生」时显示（自己手敲路径的人自带上下文，不需要面包屑）；本函数
 * 只负责算，是否显示由调用方按 `drilled` 决定。任何一节无法写成 mention 文本就整体
 * 返回空数组——给出一个点了会去别处的面包屑比不给更糟（官方同款判断）。
 *
 * @param query - 当前 token 的 query（路径文本）。
 * @param quoted - 该 token 是否处于引号打开态。
 */
export function atCrumbs(query: string, quoted: boolean): readonly AtCrumb[] {
  const slash = query.lastIndexOf('/')
  if (slash < 0) return []
  const segments = query.slice(0, slash).split('/').filter((segment) => segment !== '')
  const crumbs: AtCrumb[] = [{ label: '工作区根', mention: quoted ? '@"' : '@' }]
  for (const [index, segment] of segments.entries()) {
    const path = segments.slice(0, index + 1).join('/')
    const mention = formatFileMention({ path, kind: 'directory' }, quoted)
    if (mention === undefined) return []
    crumbs.push({ label: segment, mention })
  }
  return crumbs
}

/* ------------------------------------------------------------------ */
/* 绝对路径：文件被引用时要让模型知道**文件在哪台机的哪个位置**。       */
/* ------------------------------------------------------------------ */

/**
 * 判断一个路径是不是绝对路径（POSIX `/x`、Windows `C:/x`、`C:\x`、UNC `\\host\share`）。
 *
 * 只用来决定「要不要拼工作区根」，不做规范化——真正的路径解析在宿主机侧。
 */
export function isAbsolutePath(path: string): boolean {
  return /^([a-zA-Z]:[\\/]|[\\/])/u.test(path)
}

/**
 * 把候选路径拼成**绝对路径**（引用文件时写出去的那一份）。
 *
 * 为什么需要：provider 给的候选是**工作区相对路径**（官方口径「relative paths resolve
 * from the workspace root」），而我们希望交给模型的路径自带位置信息。根拿不到时原样返回
 * ——退化成官方那种相对路径，仍然是合法引用，不至于不可用。
 *
 * @param path - 候选路径（provider 给的相对形态；已是绝对路径则原样返回）。
 * @param root - 工作区根绝对路径（`null` = 未知）。
 */
export function absolutePath(path: string, root: string | null): string {
  if (root === null || root === '' || isAbsolutePath(path)) return path
  // 根的形态跟着宿主机（Windows 会话的 cwd 是 `E:\x` 这种）：先统一成分隔符再拼。
  // 不统一就会拼出 `E:\dasepWorkSpace/src/a.ts` 这种半截混排——能用，但作为交给模型的
  // 路径不够干净，且与 provider 候选本身（`/` 分隔）不一致。
  const win = /^[A-Za-z]:[\\/]/u.test(root)
  const base = (win ? root.replace(/\\/gu, '/') : root).replace(/\/+$/u, '')
  return `${base}/${path.replace(/^\/+/u, '')}`
}

/** 取路径最后一段（chip 上展示的「文件名」）。 */
export function baseNameOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, '')
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return slash < 0 ? trimmed : trimmed.slice(slash + 1)
}

/**
 * 删掉草稿里光标处那个 token（文件选定后不再往草稿写路径，改在输入框里收成 chip）。
 *
 * 接缝两侧都是空白（空格 / 制表符）时收成一份：`看一下 @a` + 光标在 `@a` 后删掉 token
 * 会留下两个空格，看着像打错了。换行不动——那是用户自己的排版。
 *
 * @returns 新全文 + 新光标（落在删除点，即 token 起点）。
 */
export function removeToken(text: string, token: ActiveAtToken): { text: string; caret: number } {
  const before = text.slice(0, token.start)
  const after = text.slice(token.end)
  const glued = /[ \t]$/u.test(before) && /^[ \t]/u.test(after) ? before + after.replace(/^[ \t]+/u, '') : before + after
  return { text: glued, caret: before.length }
}

/** 已引用文件的路径 → 提示词里的引用行（每行一条 `@路径`）。 */
export function fileRefLines(paths: readonly string[]): readonly string[] {
  // 含空白的路径按官方 grammar 写成 `@"…"`（否则 token 会被空格截断，模型只看到半截）；
  // 无法安全表达的路径退化成 `@原文` —— 宁可让模型看到一段可疑路径，也别让引用凭空消失。
  return paths.map((path) => formatFileMention({ path, kind: 'file' }, false) ?? `@${path}`)
}

/**
 * 把「已引用的工作区文件」拼到正文之前：引用行各占一行，正文另起一段。
 *
 * 正文为空时只给引用行（用户可能就想发一句「看下这几个文件」）。
 * 路径是**绝对路径**（或根未知时的相对原样），模型据此用 read 工具自己去读。
 *
 * @param paths - 引用文件的路径（`atRoot` + 候选路径 拼出来的绝对路径）。
 * @param body - 用户写的正文（已 trim）。
 */
export function composeFileRefs(paths: readonly string[], body: string): string {
  if (paths.length === 0) return body
  const lines = fileRefLines(paths).join('\n')
  return body === '' ? lines : `${lines}\n\n${body}`
}

/**
 * 整行是不是一枚**文件引用行**（`@路径` / `@"路径"`）→ 返回路径；否则 null。
 *
 * 判定刻意收紧，避免把用户正文里正常的 `@某人` 吞掉：
 * - 必须整行只有这一枚 token（前后不能有别的内容）；
 * - 路径必须带分隔符（`E:/x/a.txt`、`src/a.ts`）且末段带扩展名。
 *   引用行由 {@link fileRefLines} 用**绝对路径**写出（根未知时退化成候选的相对路径），
 *   两种形态都含分隔符 —— 所以「带分隔符 + 带扩展名」足够，不必依赖工作区根。
 */
function fileRefOfLine(line: string): string | null {
  const t = line.trim()
  if (!t.startsWith('@')) return null
  const quoted = /^@"([^"]*)"$/u.exec(t)
  const path = (quoted !== null ? quoted[1] : t.slice(1)).trim()
  if (path === '' || path.length > 400) return null
  if (!/[\\/]/u.test(path)) return null
  const last = path.replace(/[\\/]+$/u, '').split(/[\\/]/u).pop() ?? ''
  if (!/^[^\\/]*\.[A-Za-z0-9]{1,20}$/u.test(last)) return null
  return path
}

/**
 * {@link composeFileRefs} 的逆：把正文**开头连续的引用行**拆出来。
 *
 * 展示层用：用户提问里的 `@路径` 引用行是「附件」的一种形态（`@` + 可访问的文件），
 * 视觉上应该和上传附件一样收进正文**下面那一排**（见 UserAttachmentList），
 * 而不是当正文文字铺在气泡里。
 *
 * 只拆开头 —— 引用行是 composeFileRefs 顶到最前面、每条占一行的；正文里用户自己
 * 在句子中间写的 `@…` 原样保留（那是他的正文，不是引用）。
 * 找不到引用行时原样返回，调用方无需分支。
 *
 * @param text - 消息原文（可能含引用行）。
 * @returns `refs` = 引用行里的路径（按原顺序）；`body` = 去掉引用行后的正文。
 */
export function splitFileRefs(text: string): { refs: readonly string[]; body: string } {
  const lines = text.split('\n')
  const refs: string[] = []
  let i = 0
  while (i < lines.length) {
    const path = fileRefOfLine(lines[i])
    if (path === null) break
    refs.push(path)
    i++
  }
  // 一行都不是 → 不是引用形态的消息，正文原样。
  if (refs.length === 0) return { refs, body: text }
  // 引用行与正文之间的空行（composeFileRefs 写的 `\n\n`）连带收掉，别留一段空洞。
  while (i < lines.length && lines[i].trim() === '') i++
  return { refs, body: lines.slice(i).join('\n') }
}
