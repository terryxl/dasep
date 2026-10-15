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
