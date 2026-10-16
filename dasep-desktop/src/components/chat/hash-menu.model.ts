/**
 * HashMenu 的纯逻辑：`#` 触发识别 + 写进草稿的引用文本 + 结果行的展示拆分。
 *
 * 单独一个模块（不含 React / DOM），与 `at-menu.model.ts` / `slash-menu.model.ts` 同一套理由：
 * 这几条是「用户看得见的行为」的判定核心（该不该弹、插入什么文本），错一点要么不弹、
 * 要么写坏草稿；而且可以在 Node 里直接单测。
 *
 * ## 与 `@` 的关系
 *
 * `#` 检索的对象是**业务系统的表单**（= 「全域数映」左树的叶子 = 一个连接器 / MCP 的入口），
 * 不是工作区文件 —— 所以**数据源与拿法都跟 `@` 不同**（见 `hooks/useBusinessForms.ts`），
 * 但**触发语法**刻意保持同款：`#` 必须落在行首 / 空白之后（所以「C#」这种正文不触发）。
 *
 * @module components/chat/hash-menu.model
 */

import type { LocatedView } from 'dasep-common/permission-approval'

/** 光标处还活着的 `#` token。 */
export interface ActiveHashToken {
  /** token 在**全文**里的起始下标（替换从这里开始）。 */
  readonly start: number
  /** 全文里的结束下标（= 光标处）。 */
  readonly end: number
  /** `#` 之后的检索词（交给 `searchViews()` 过滤）。 */
  readonly query: string
}

/**
 * 取光标所在行里活跃的 `#` token。
 *
 * 规则与 `@`（`activeAtToken`）逐字对齐，只换触发符：
 * - `#` 必须落在**行首或空白之后** ⇒ 正文里的 `C#`、`a#b` 不触发（邮箱那种误伤同理被挡住）；
 * - token 必须**结束在光标处**（光标滑出即失效）；
 * - **不认引号形式**（表单名短、且检索是模糊包含，不需要 `@"…"` 那套逃生语法）。
 *
 * 额外挡一个：`#` 后面紧跟 `#`（`##` / `###`）视为 markdown 标题，不弹层 —— 写作场景里
 * 第三章起手就是 `### 小节`，弹个表单列表纯属添乱。
 *
 * @param text - 输入框全文。
 * @param caret - 光标位置（`selectionStart`）。
 * @returns 命中则给出 token 的绝对区间与检索词；否则 null。
 */
export function activeHashToken(text: string, caret: number): ActiveHashToken | null {
  if (caret < 0 || caret > text.length) return null
  const lineStart = text.lastIndexOf('\n', caret - 1) + 1
  const line = text.slice(lineStart, caret)
  const hit = /(?:^|\s)(#([^\s]*))$/u.exec(line)
  if (hit === null || hit[1] === undefined || hit[2] === undefined) return null
  // `##` 起手当 markdown 标题放过去（组字/手写标题时别弹）
  if (hit[2].startsWith('#')) return null
  return { start: lineStart + line.length - hit[1].length, end: caret, query: hit[2] }
}

/**
 * 把选中的表单格式化成写进草稿的引用文本。
 *
 * 表单名可能带空白（如 `'科目余额表 '` 这类意外），带空白就写成 `#"…"` —— 与 `@` 的
 * 引号语法同形，且**保证 token 不会被空格截断**（截断了用户接着敲就会又弹一次层）。
 */
export function formatViewRef(title: string): string {
  return /\s/u.test(title) ? `#"${title}"` : `#${title}`
}

/**
 * 结果行怎么拆：**主名 = 表单**，弱化尾注 = 「**模块 · 系统**」（无模块层的系统只给系统）。
 *
 * 口径来自用户（2026-10-16）：表单是「位置」，模块与系统跟在后面 —— 所以主名放表单，
 * 尾注按「最近的父级在前」排（与 `@` 弹层「名字 + 所在目录」同一读法）。
 * 无模块层系统（飞书 / 钉钉这类）没有模块，尾注就只写系统，不留空占位。
 */
export function splitViewHit(hit: LocatedView): { name: string; path: string } {
  const name = hit.view.title
  const path = hit.module === undefined ? hit.system.instanceName : `${hit.module.name} · ${hit.system.instanceName}`
  return { name, path }
}
