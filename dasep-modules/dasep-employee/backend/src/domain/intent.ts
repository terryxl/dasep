/**
 * 意图分类（2026-11-09）：把「这句话要不要走模型」抽成一处纯函数判定，群聊与数字员工单聊共用。
 *
 * 三类：
 *  - greeting（问候 / 寒暄 / 附和 / 纯确认）：直接给通用回复，**不进模型**；
 *  - task（像派活 / 有动作语义）：走业务执行链（建任务 / 投喂管家 / 唤醒员工）；
 *  - unknown（其余）：回落到模型（或后续轻量模型层再细分）。
 *
 * 当前用代码规则判定（`isAcknowledgement` + `looksLikeTask`）；未来可在 `defaultIntentClassifier`
 * 处替换为一层轻量模型，而不动任何调用方 —— 接口（`IntentClassifier`）已为此预留。
 *
 * ⚠️ 本文件刻意零依赖 ticket-core（只依赖 `@dasep-ai/common` 与 `./team-router.ts`），
 *    因此能进 domain barrel 供**前端**单聊直接复用；`isAcknowledgement` 原先在 ticket-assessor
 *    里因被 ticket-core 牵连无法进 barrel，已迁移到此处。
 */
import { normalizeForMatch } from '@dasep-ai/common'
import { looksLikeTask } from './team-router.ts'

/** 意图类别。 */
export type IntentClass = 'greeting' | 'task' | 'unknown'

/** 分类结果（reason / confidence 便于调试，未来模型层对齐同一结构）。 */
export interface IntentResult {
  intent: IntentClass
  /** 命中依据（规则名 / 模型 verdict），便于排查与未来模型层对齐。 */
  reason?: string
  /** 置信度 0..1；规则层恒为 1。 */
  confidence?: number
}

/** 意图分类器接口：规则层与未来的轻量模型层都实现它。 */
export interface IntentClassifier {
  classify(text: string): IntentResult
}

// ── 寒暄 / 确认词表（规范化后精确匹配；与工单判噪共用同一份口径）─────────────────
const ACKNOWLEDGEMENTS: ReadonlySet<string> = new Set([
  '收到',
  '收到了',
  '收到啦',
  '好的',
  '好',
  '好滴',
  '好哒',
  '好嘞',
  '行',
  '可以',
  '没问题',
  '没问题的',
  'ok',
  'okay',
  'o k',
  'okk',
  '嗯',
  '嗯嗯',
  '嗯嗯嗯',
  '哦',
  '哦哦',
  '哦哦哦',
  '噢',
  '噢噢',
  '呃',
  '哎',
  '唉',
  '了解',
  '了解了',
  '明白',
  '明白了',
  '知道了',
  '知晓',
  '懂了',
  '懂啦',
  '谢谢',
  '多谢',
  '感谢',
  '谢了',
  'thx',
  'thanks',
  'thank you',
  '辛苦了',
  '辛苦',
  '辛苦啦',
  '麻烦了',
  '麻烦你了',
  '麻烦啦',
  '在吗',
  '在不在',
  '在么',
  '在不在呀',
  '你好',
  '您好',
  '你好呀',
  '您好呀',
  'hi',
  'hello',
  'hey',
  'hi~',
  'hello~',
  '嗨',
  '嗨呀',
  '早上好',
  '早',
  '早安',
  '下午好',
  '晚上好',
  '晚安',
  '拜拜',
  '拜',
  '再见',
  '再会',
  '回见',
  '1',
  '2',
  '3',
  '0',
  '666',
  'hhh',
  '哈哈',
  '哈哈哈',
  '嘿嘿',
  '嘻嘻',
]);

/** 寒暄词按长度降序（贪婪切分要长词优先，否则「没问题」会被切成「没」+ 剩余）。 */
const ACK_BY_LENGTH: readonly string[] = [...ACKNOWLEDGEMENTS].sort((a, b) => b.length - a.length)

/**
 * 是否纯确认 / 寒暄。
 *
 * 不能只做「整串精确匹配」：群里更常见的是「收到，谢谢」「好的没问题」这类**组合**。
 * 所以按词表贪婪切分（长词优先），能**切完**才算寒暄 —— 只要剩下一段不是寒暄词，
 * 就不当噪声（"好，帮我查一下 3 号线" 里有 '好'，但它显然是件事）。
 */
export function isAcknowledgement(text: string): boolean {
  const normalized = normalizeForMatch(text)
  if (normalized === '') return false
  let index = 0
  while (index < normalized.length) {
    const hit = ACK_BY_LENGTH.find((word) => normalized.startsWith(word, index))
    if (hit === undefined) return false
    index += hit.length
  }
  return true
}

/** 问候类通用回复（不进模型）。后续可做成可配置话术 / 按语言细分。 */
export const GREETING_REPLY = '在的，有什么我可以帮你的吗？'

/** 规则版分类器（当前默认）。 */
export const ruleBasedIntentClassifier: IntentClassifier = {
  classify(text: string): IntentResult {
    if (isAcknowledgement(text)) return { intent: 'greeting', reason: 'acknowledgement', confidence: 1 }
    if (looksLikeTask(text)) return { intent: 'task', reason: 'task-verb', confidence: 1 }
    return { intent: 'unknown', reason: 'no-rule-hit', confidence: 1 }
  },
}

/** 当前生效的分类器（未来接轻量模型层时只改这一处绑定）。 */
export const defaultIntentClassifier: IntentClassifier = ruleBasedIntentClassifier

/** 便捷函数：用默认分类器判一句话的意图。 */
export function classifyIntent(text: string): IntentResult {
  return defaultIntentClassifier.classify(text)
}
