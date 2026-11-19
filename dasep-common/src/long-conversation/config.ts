/**
 * 统一长会话 · 默认配置 schema（P0-1 骨架）。
 *
 * 单一真源：**类型 + 代码级默认值 + 逐字段清洗 + 声明式 schema 全部在本文件**。
 * 两端各自独立持久化但共用同一形状（同构）：
 *   - 主程序 → config.yml 顶层 `longConversation` 键（dasep-desktop
 *     store/longConversationSettingsStore.ts，默认长期记忆**关**）；
 *   - 数字员工 → config.yml `employeeModule.longConversation` 键（dasep-employee
 *     backend/src/domain/employee-settings.ts，默认长期记忆**开**）。
 * 读取方一律「配置值优先、缺失/非法回落默认」（与 employee-settings.ts 同口径，绝不抛错）。
 *
 * 默认值依据（调研结论，只读参考不改 vendor）：
 *   - compactionThresholdRatio 0.8 / retainRatio 0.16 —— DSH compaction-basic 阈值
 *     （vendor/deepseek-harness/packages/compaction/compaction-basic/src/config.ts:20,23）；
 *   - headroomTokens 2048 / maxTokens 4096 / retainTokens 0 —— 2026-11-06 方案 B：
 *     vendor 默认 headroomTokens=65536、maxTokens 跟随它，32K 窗口下
 *     `resolveCompactSpec` 的压力预算 `W − 输出预留 − headroom` 恒为负 → 压缩永不触发。
 *     这三个参数由 scripts/dev-all.js 注入 DSH **profile patch 顶层**的
 *     compaction-basic（不再走没激活的 preset，也不再有写死的 modelPolicies）；
 *     retainTokens=0 表示用比例 retainRatio，>0 时 DSH 侧盖掉比例（二者互斥，见
 *     vendor config.ts:125-127），故界面必须允许填 0；
 *   - dialog.feedTruncateChars 400 —— 对齐现状 teamChatSend 群聊投喂硬截断（employee-rpc.ts:1619-1620）；
 *   - summary.maxChars 1200 —— 摘要段上限（防「摘要的摘要」无限膨胀）；
 *   - memory.sectionCharBudget 4000 —— 对齐 dasep STATE_SECTION_CHAR_BUDGET
 *     （employee-state-store.ts:212）；memory.enabled 默认 true 对齐
 *     `dasep_employee.long_term_memory` 默认 1（主程序侧覆盖为 false）。
 */

import type { IPluginConfigSchema } from '../config/config.types.ts'

/** 统一长会话配置（两套独立持久化但共用同一形状；字段全部可选由 parse 归一）。 */
export interface LongConversationConfig {
  /** 对话流水层（DSH 侧滑动窗口 / 压缩；消费方 = IDialogFlowPort.compact 与 P0-2 接线）。 */
  readonly dialog: {
    readonly slidingWindow: {
      /** 上下文占用达到该比例即触发压缩（0~1，默认 0.8）。 */
      readonly compactionThresholdRatio: number
      /** 压缩时保留的最近原文尾部比例（0~1，默认 0.16；retainTokens>0 时被盖掉）。 */
      readonly retainRatio: number
      /**
       * 压缩预留余量 token（默认 2048）。DSH 默认 65536，小窗口模型下压力预算恒负、
       * 自动压缩永不触发。阈值实际取 `min(窗口×ratio, 窗口−输出预留−headroomTokens)`。
       */
      readonly headroomTokens: number
      /** 摘要 LLM 请求的输出上限 token（默认 4096；DSH 默认 = headroomTokens）。 */
      readonly maxTokens: number
      /**
       * 压缩后保留尾部的**绝对** token 数（默认 0 = 不用绝对值，交给 retainRatio）。
       * >0 时 DSH 侧会盖掉 retainRatio，且必须小于触发阈值 token 数。
       */
      readonly retainTokens: number
    }
    /** 群聊投喂单条消息字数上限（P0-3 接线；默认 400 = 现状 teamChatSend 硬截断行为）。 */
    readonly feedTruncateChars: number
    /**
     * 群聊聊天室单条消息入库字数上限（P1-1 参数化；默认 2000 = 现状
     * `dasep_chat_message.content` 约束）。员工侧 chat-store.send 与回复回写截断消费；
     * 主程序侧无对应链路（同构占位不消费）。
     */
    readonly chatMessageMaxChars: number
  }
  /** 历史摘要（P0-2 接线；默认开 —— DSH compaction 本就自带 LLM 摘要，此开关是统一控制位）。 */
  readonly summary: {
    readonly enabled: boolean
    /** 单段摘要字数上限（默认 1200）。 */
    readonly maxChars: number
    /**
     * 长消息摘要兜底（P0-3b；默认关 = 现状硬截断行为）。开启后：单条群聊消息超过
     * dialog.feedTruncateChars 时，由摘要 LLM 提炼要点替代硬截断投喂；LLM 失败回落硬截断。
     */
    readonly longMessageFallback: boolean
  }
  /** 长期记忆（记忆层总开关；默认开 = 数字员工现状；主程序默认关，见桌面 store）。 */
  readonly memory: {
    readonly enabled: boolean
    /** 单作用域注入字符预算（默认 4000，对齐 STATE_SECTION_CHAR_BUDGET）。 */
    readonly sectionCharBudget: number
    /**
     * 历史检索注入（P1-2 接线；默认关 = 不注入检索段，行为等价现状全量注入）。
     * 开启后：会话初始装配时用 FTS5 检索相关历史消息，拼成「检索记忆段」作为
     * 状态 md 段的补充注入；关闭后该段不出现，会话行为与 P1-2 前完全一致。
     */
    readonly retrieval: {
      /** 总开关（默认关 = 等价现状）。 */
      readonly enabled: boolean
      /** 检索返回条数（1~20，默认 5）。 */
      readonly topK: number
      /** 检索段字符预算（200~4000，默认 1200；超预算截断标注）。 */
      readonly charBudget: number
    }
  }
}

/** 建默认配置时的稀疏覆盖（只覆盖要改的字段，其余落默认）。 */
export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K]
}

/** 默认值常量（与 DSH compaction-basic 阈值对齐，vendor config.ts:20,23 只读参考）。 */
export const LONG_CONVERSATION_DEFAULT_COMPACTION_THRESHOLD_RATIO = 0.8
export const LONG_CONVERSATION_DEFAULT_RETAIN_RATIO = 0.16
/** 2026-11-06 方案 B：小窗口(32K)模型必须显式调小余量，否则压缩永不触发。
 *  2026-11-19：maxTokens 16384 → 4096。intern-s2 的 contextWindow 只有 32768，
 *  摘要请求 = 历史 + maxTokens 必须装得下：16384 时（实测 14:42 的 /compact）
 *  27k 历史 + 16k 输出直接越过窗口，provider 按 max-tokens 截断，DSH 侧
 *  `summarizer.ts#finishError` 判 `max-tokens` 即 fail-closed（会话日志原文
 *  `summarization truncated at the token cap (incomplete checkpoint)`）。
 *  4096 下阈值 = min(0.8×32768, 32768−4096−2048) = 26214，26k+4k 装得下。 */
export const LONG_CONVERSATION_DEFAULT_HEADROOM_TOKENS = 2048
export const LONG_CONVERSATION_DEFAULT_MAX_TOKENS = 4096
export const LONG_CONVERSATION_DEFAULT_RETAIN_TOKENS = 0
export const LONG_CONVERSATION_DEFAULT_FEED_TRUNCATE_CHARS = 400
/** 群聊聊天室单条消息入库上限（P1-1 参数化；默认 2000 = 现状 dasep_chat_message.content 约束）。 */
export const LONG_CONVERSATION_DEFAULT_CHAT_MESSAGE_MAX_CHARS = 2000
export const LONG_CONVERSATION_DEFAULT_SUMMARY_MAX_CHARS = 1200
export const LONG_CONVERSATION_DEFAULT_SECTION_CHAR_BUDGET = 4000
/** P1-2 检索注入：默认关（等价现状），topK 5，段预算 1200。 */
export const LONG_CONVERSATION_DEFAULT_RETRIEVAL_ENABLED = false
export const LONG_CONVERSATION_DEFAULT_RETRIEVAL_TOPK = 5
export const LONG_CONVERSATION_DEFAULT_RETRIEVAL_CHAR_BUDGET = 1200

/**
 * 建一份默认配置。两端用它 + 各自覆盖构造自己的默认值：
 *   createDefaultLongConversationConfig()                              = 员工侧（长期记忆开）
 *   createDefaultLongConversationConfig({ memory: { enabled: false } }) = 主程序侧
 */
export function createDefaultLongConversationConfig(
  overrides?: DeepPartial<LongConversationConfig>,
): LongConversationConfig {
  return {
    dialog: {
      slidingWindow: {
        compactionThresholdRatio:
          overrides?.dialog?.slidingWindow?.compactionThresholdRatio ??
          LONG_CONVERSATION_DEFAULT_COMPACTION_THRESHOLD_RATIO,
        retainRatio:
          overrides?.dialog?.slidingWindow?.retainRatio ?? LONG_CONVERSATION_DEFAULT_RETAIN_RATIO,
        headroomTokens:
          overrides?.dialog?.slidingWindow?.headroomTokens ?? LONG_CONVERSATION_DEFAULT_HEADROOM_TOKENS,
        maxTokens:
          overrides?.dialog?.slidingWindow?.maxTokens ?? LONG_CONVERSATION_DEFAULT_MAX_TOKENS,
        retainTokens:
          overrides?.dialog?.slidingWindow?.retainTokens ?? LONG_CONVERSATION_DEFAULT_RETAIN_TOKENS,
      },
      feedTruncateChars:
        overrides?.dialog?.feedTruncateChars ?? LONG_CONVERSATION_DEFAULT_FEED_TRUNCATE_CHARS,
      chatMessageMaxChars:
        overrides?.dialog?.chatMessageMaxChars ?? LONG_CONVERSATION_DEFAULT_CHAT_MESSAGE_MAX_CHARS,
    },
    summary: {
      enabled: overrides?.summary?.enabled ?? true,
      maxChars: overrides?.summary?.maxChars ?? LONG_CONVERSATION_DEFAULT_SUMMARY_MAX_CHARS,
      longMessageFallback: overrides?.summary?.longMessageFallback ?? false,
    },
    memory: {
      enabled: overrides?.memory?.enabled ?? true,
      sectionCharBudget:
        overrides?.memory?.sectionCharBudget ?? LONG_CONVERSATION_DEFAULT_SECTION_CHAR_BUDGET,
      retrieval: {
        enabled: overrides?.memory?.retrieval?.enabled ?? LONG_CONVERSATION_DEFAULT_RETRIEVAL_ENABLED,
        topK: overrides?.memory?.retrieval?.topK ?? LONG_CONVERSATION_DEFAULT_RETRIEVAL_TOPK,
        charBudget:
          overrides?.memory?.retrieval?.charBudget ?? LONG_CONVERSATION_DEFAULT_RETRIEVAL_CHAR_BUDGET,
      },
    },
  }
}

/** 小数清洗（比例类）：保留原精度，clamp 到 [min,max]；非有限数回落默认。 */
function toRatio(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'number' ? v : Number.NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/** 整数清洗：取整后 clamp 到 [min,max]；NaN/Infinity 回落默认。 */
function toIntIn(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'number' ? Math.round(v) : Number.NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/**
 * 任意来源的配置值（config.yml 读出的 / RPC 传回的 / undefined）→ 类型化生效配置。
 * 逐字段清洗：缺失或非法字段回落默认（默认值优先取自调用方传入的 defaults ——
 * 两端各传各的默认，保证「主程序关 / 员工开」互不覆盖），部分配置不拖垮整组。
 */
export function parseLongConversationConfig(
  raw: unknown,
  defaults: LongConversationConfig = createDefaultLongConversationConfig(),
): LongConversationConfig {
  const obj = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const dialog =
    obj.dialog !== null && typeof obj.dialog === 'object' ? (obj.dialog as Record<string, unknown>) : {}
  const slidingWindow =
    dialog.slidingWindow !== null && typeof dialog.slidingWindow === 'object'
      ? (dialog.slidingWindow as Record<string, unknown>)
      : {}
  const summary =
    obj.summary !== null && typeof obj.summary === 'object' ? (obj.summary as Record<string, unknown>) : {}
  const memory =
    obj.memory !== null && typeof obj.memory === 'object' ? (obj.memory as Record<string, unknown>) : {}
  const retrieval =
    memory.retrieval !== null && typeof memory.retrieval === 'object'
      ? (memory.retrieval as Record<string, unknown>)
      : {}
  return {
    dialog: {
      slidingWindow: {
        compactionThresholdRatio: toRatio(
          slidingWindow.compactionThresholdRatio,
          defaults.dialog.slidingWindow.compactionThresholdRatio,
          0.5,
          0.95,
        ),
        retainRatio: toRatio(
          slidingWindow.retainRatio,
          defaults.dialog.slidingWindow.retainRatio,
          0.05,
          0.5,
        ),
        headroomTokens: toIntIn(
          slidingWindow.headroomTokens,
          defaults.dialog.slidingWindow.headroomTokens,
          0,
          16384,
        ),
        maxTokens: toIntIn(
          slidingWindow.maxTokens,
          defaults.dialog.slidingWindow.maxTokens,
          512,
          32768,
        ),
        retainTokens: toIntIn(
          slidingWindow.retainTokens,
          defaults.dialog.slidingWindow.retainTokens,
          0,
          16384,
        ),
      },
      feedTruncateChars: toIntIn(dialog.feedTruncateChars, defaults.dialog.feedTruncateChars, 100, 4000),
      chatMessageMaxChars: toIntIn(
        dialog.chatMessageMaxChars,
        defaults.dialog.chatMessageMaxChars,
        200,
        8000,
      ),
    },
    summary: {
      enabled: typeof summary.enabled === 'boolean' ? summary.enabled : defaults.summary.enabled,
      maxChars: toIntIn(summary.maxChars, defaults.summary.maxChars, 200, 8000),
      longMessageFallback:
        typeof summary.longMessageFallback === 'boolean'
          ? summary.longMessageFallback
          : defaults.summary.longMessageFallback,
    },
    memory: {
      enabled: typeof memory.enabled === 'boolean' ? memory.enabled : defaults.memory.enabled,
      sectionCharBudget: toIntIn(memory.sectionCharBudget, defaults.memory.sectionCharBudget, 500, 16000),
      retrieval: {
        enabled: typeof retrieval.enabled === 'boolean' ? retrieval.enabled : defaults.memory.retrieval.enabled,
        topK: toIntIn(retrieval.topK, defaults.memory.retrieval.topK, 1, 20),
        charBudget: toIntIn(retrieval.charBudget, defaults.memory.retrieval.charBudget, 200, 4000),
      },
    },
  }
}

/**
 * 声明式字段 schema（复用公共配置体系 IConfigFieldSchema，供未来的通用表单渲染 /
 * 校验使用；扁平 key 与 cordis.yml config.<key> 一一对应）。
 */
export const LONG_CONVERSATION_CONFIG_SCHEMA: IPluginConfigSchema = {
  'dialog.slidingWindow.compactionThresholdRatio': {
    type: 'number',
    default: LONG_CONVERSATION_DEFAULT_COMPACTION_THRESHOLD_RATIO,
    description: '上下文占用达到该比例即触发压缩（0.5~0.95，默认 0.8，对齐 DSH compaction-basic）。',
  },
  'dialog.slidingWindow.retainRatio': {
    type: 'number',
    default: LONG_CONVERSATION_DEFAULT_RETAIN_RATIO,
    description: '压缩时保留的最近原文尾部比例（0.05~0.5，默认 0.16；填了「保留尾部 token 数」后本项不生效）。',
  },
  'dialog.slidingWindow.headroomTokens': {
    type: 'number',
    default: LONG_CONVERSATION_DEFAULT_HEADROOM_TOKENS,
    description: '压缩预留余量 token（0~16384，默认 2048）。DSH 默认 65536，32K 窗口下会让自动压缩永不触发，必须调小。',
  },
  'dialog.slidingWindow.maxTokens': {
    type: 'number',
    default: LONG_CONVERSATION_DEFAULT_MAX_TOKENS,
    description: '摘要 LLM 请求的输出上限 token（512~32768，默认 4096；DSH 默认跟随 headroomTokens）。须保证「历史 + 本值」不超过模型 contextWindow，否则摘要会被 max-tokens 截断。',
  },
  'dialog.slidingWindow.retainTokens': {
    type: 'number',
    default: LONG_CONVERSATION_DEFAULT_RETAIN_TOKENS,
    description: '压缩后保留尾部的绝对 token 数（0~16384，默认 0 = 用上面的比例）。>0 时盖掉比例，且必须小于触发阈值。',
  },
  'dialog.feedTruncateChars': {
    type: 'number',
    default: LONG_CONVERSATION_DEFAULT_FEED_TRUNCATE_CHARS,
    description: '群聊投喂单条消息字数上限（100~4000，默认 400，对齐现状 teamChatSend 硬截断）。',
  },
  'dialog.chatMessageMaxChars': {
    type: 'number',
    default: LONG_CONVERSATION_DEFAULT_CHAT_MESSAGE_MAX_CHARS,
    description: '群聊聊天室单条消息入库字数上限（200~8000，默认 2000，对齐现状 dasep_chat_message.content 约束）。',
  },
  'summary.enabled': {
    type: 'boolean',
    default: true,
    description: '历史摘要总开关（P0-2 接线；默认开）。',
  },
  'summary.maxChars': {
    type: 'number',
    default: LONG_CONVERSATION_DEFAULT_SUMMARY_MAX_CHARS,
    description: '单段摘要字数上限（200~8000，默认 1200）。',
  },
  'summary.longMessageFallback': {
    type: 'boolean',
    default: false,
    description: '长消息摘要兜底：单条消息超 feedTruncateChars 时由 LLM 提炼要点替代硬截断（默认关 = 现状；LLM 失败回落硬截断）。',
  },
  'memory.enabled': {
    type: 'boolean',
    default: true,
    description: '长期记忆总开关（主程序侧默认关）。',
  },
  'memory.sectionCharBudget': {
    type: 'number',
    default: LONG_CONVERSATION_DEFAULT_SECTION_CHAR_BUDGET,
    description: '单作用域注入字符预算（500~16000，默认 4000，对齐 STATE_SECTION_CHAR_BUDGET）。',
  },
  'memory.retrieval.enabled': {
    type: 'boolean',
    default: LONG_CONVERSATION_DEFAULT_RETRIEVAL_ENABLED,
    description: '历史检索注入（P1-2）：开启后会话装配时用 FTS5 检索相关历史消息注入「检索记忆段」；默认关 = 等价现状全量注入。',
  },
  'memory.retrieval.topK': {
    type: 'number',
    default: LONG_CONVERSATION_DEFAULT_RETRIEVAL_TOPK,
    description: '检索注入返回条数（1~20，默认 5）。',
  },
  'memory.retrieval.charBudget': {
    type: 'number',
    default: LONG_CONVERSATION_DEFAULT_RETRIEVAL_CHAR_BUDGET,
    description: '检索记忆段字符预算（200~4000，默认 1200；超预算截断标注）。',
  },
}
