/**
 * SlashMenu 的纯逻辑：触发符识别 + 候选过滤排序。
 *
 * 单独一个模块（不含 React / DOM），因为这两块是「用户看得见的行为」的判定核心
 * ——边界规则错一点，菜单就会在该弹的时候不弹、或在不该弹的时候弹；而且它们
 * 可以在 Node 里直接单测（`.workbuddy/verify-slash-menu.mjs`）。
 * 组件（SlashMenu.tsx）与输入框（Composer.tsx）都从这里取。
 *
 * 规则与 DSH 官方对齐（只读参考 vendor）：
 * - 触发识别 → packages/client/ui-input-trigger/src/core/detect.ts 的 `detectTrigger`
 *   （向左扫到第一个空白为止；`/` 的词边界 + URL 豁免）。
 * - 过滤排序 → packages/client/ui-skill 的注释所述「忽略大小写的有序子序列，前缀优先」。
 *
 * @module components/chat/slash-menu.model
 */

import type { SlashGroup, SlashItem } from '../../hooks/useSlashCommands.ts'

/** 本输入框识别的触发符：`/`（DSH 原生）与中文顿号 `、`（顺手支持）。 */
export const SLASH_TRIGGERS: readonly string[] = ['/', '、']

const WORD_CHAR = /[\p{L}\p{N}_]/u
const WHITESPACE = /\s/u

/** 词边界规则：触发符只在草稿开头、空白之后、或标点之后生效。 */
function boundaryOk(draft: string, index: number, char: string): boolean {
  if (index === 0) return true
  const prev = draft.charAt(index - 1)
  if (WHITESPACE.test(prev)) return true
  if (WORD_CHAR.test(prev)) return false
  // `//` 的第二个斜杠、以及 `https:/…` 这种 scheme 分隔符：都不算触发
  if (char === '/') {
    if (prev === '/') return false
    if (prev === ':' && index >= 2 && !WHITESPACE.test(draft.charAt(index - 2))) return false
  }
  return true
}

/** 光标处命中的触发符。 */
export interface SlashTrigger {
  /** 触发符在草稿里的下标。 */
  readonly start: number
  /** 触发符之后、光标之前的文本（菜单用它过滤）。 */
  readonly query: string
}

/**
 * 从光标向左扫，找还活着的触发符。
 * @param draft - 输入框全文。
 * @param caret - 光标位置（`selectionStart`）。
 * @returns 命中则给出触发符下标与 query；否则 null（撞到空白也算没命中）。
 */
export function detectSlashTrigger(draft: string, caret: number): SlashTrigger | null {
  for (let i = caret - 1; i >= 0; i--) {
    const ch = draft.charAt(i)
    if (WHITESPACE.test(ch)) return null
    if (!SLASH_TRIGGERS.includes(ch)) continue
    if (!boundaryOk(draft, i, ch)) continue
    return { start: i, query: draft.slice(i + 1, caret) }
  }
  return null
}

/**
 * 名称匹配打分：越小越靠前，`-1` = 不匹配。
 * 空 query 全部命中（0）。前缀 → 0，包含 → 1，有序子序列 → 2。
 * @param name - 命令/技能名（不含前导斜杠）。
 * @param query - 触发符之后已输入的文本。
 */
export function slashMatchScore(name: string, query: string): number {
  if (query === '') return 0
  const n = name.toLowerCase()
  const q = query.toLowerCase()
  if (n.startsWith(q)) return 0
  if (n.includes(q)) return 1
  let i = 0
  for (const ch of n) {
    if (ch === q[i]) i += 1
    if (i === q.length) return 2
  }
  return -1
}

/** 过滤结果：分节后的行 + 拍平的行（键盘上下键的顺序就是后者）。 */
export interface SlashFiltered {
  readonly groups: readonly SlashGroup[]
  /** 拍平后的候选（顺序 = 界面上从上到下）。 */
  readonly items: readonly SlashItem[]
}

/** 一行的综合匹配分：英文名和中文显示名都算，取最好成绩（-1 = 都不匹配）。 */
function itemScore(item: SlashItem, query: string): number {
  const s1 = slashMatchScore(item.name, query)
  const s2 = item.label ? slashMatchScore(item.label, query) : -1
  if (s1 < 0) return s2
  if (s2 < 0) return s1
  return Math.min(s1, s2)
}

/**
 * 按 query 过滤并排序：组内按分数、同分按名字；组顺序保持「技能 → 命令」。
 * 空组直接丢掉，因此界面上不会出现空标题。
 * @param groups - 全量分组（来自 `useSlashCommands`）。
 * @param query - 触发符之后的文本。
 */
export function filterSlashGroups(groups: readonly SlashGroup[], query: string): SlashFiltered {
  const q = query.trim()
  const kept: SlashGroup[] = []
  for (const group of groups) {
    const hits = group.items
      .map((item) => ({ item, score: itemScore(item, q) }))
      .filter((row) => row.score >= 0)
      .sort((a, b) => a.score - b.score || (a.item.name < b.item.name ? -1 : a.item.name > b.item.name ? 1 : 0))
      .map((row) => row.item)
    if (hits.length > 0) kept.push({ kind: group.kind, title: group.title, items: hits })
  }
  return { groups: kept, items: kept.flatMap((group) => group.items) }
}
