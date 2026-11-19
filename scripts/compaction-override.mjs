/**
 * compaction-basic 顶层装配配置（dev-all 生成 profile patch 时调用；零 dasep 运行时依赖）。
 *
 * 背景（2026-11-06 实测，方案 B）：官方 web-app overlay 把 compaction 三件套在顶层
 * `disabled: true`，理由是把「读取 tokenMeter 的压缩后端」搬进 agent-preset 作用域。
 * 但 dasep 自建 preset 长期 `pending (waiting for service: agentPresets)`、从未激活
 * → 压缩插件一次都没实例化。修法：不动 preset，改在 profile patch **顶层**用
 * id-targeted 覆盖把三件套重新启用（disabled:false + config）。
 *
 * 为什么是覆盖、不是 insert：base bundle 的 `- insert:` 里本来就有这三条同名条目；
 * `applyEntryPatches`（vendor/.../boot/app-boot/lib/index.js:61-109）对无 id 的
 * `- insert:` 是 `data.push(...insert)` 追加 → 同 id 重复；而顶层 `- id:` 覆盖是
 * `target[key] = value` 就地改 base 那条，最稳。装配链顺序见同文件 :465-475：
 * 空数组 → 各 bundle patch → profile 自己的 patch → launcher，故 profile 覆盖最后生效。
 *
 * host plane 能否收到 agent 事件：能。`api/session-controller` 的
 * `ArchivedSessionGate`（顶层 insert 插件内 `ctx.plugin()`）同样用
 * `ctx.on('agent/pre-step')` 且无 `global:true`，注释明写 "Host context"。
 * compaction-basic 的 `inject = ['llm','tokenMeter','sessions']` 也都在顶层。
 *
 * 参数语义（vendor/.../compaction-basic/src/config.ts）：
 *   thresholdRatio  触发比例；thresholdTokens = min(W×ratio, W−输出预留−headroomTokens)
 *   headroomTokens  压缩预留余量，vendor 默认 65536 → 32K 窗口下压力预算恒负
 *                   （`resolveCompactSpec` 抛 TargetPressureConfigError 后跳过），必须调小
 *   maxTokens       摘要 LLM 请求的输出上限（summarizer.ts:158），默认 = headroomTokens
 *   retainRatio     压缩后保留尾部比例（retainTokens 未设时生效）
 *   retainTokens    压缩后保留尾部绝对 token 数；>0 时**盖掉** retainRatio
 *                   （config.ts:125-127）→ 故二者二选一注入，避免设置页出现「假开关」
 *
 * ⚠️ 生效时机：dev-all / `--ensure-dsh-env` 生成 patch 时快照一次；改设置后需重跑
 * 并**重启 DSH**（插件从 disabled → enabled 涉及实例化，HMR 不保证）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { load } from 'js-yaml'

/** 与 dasep-common `long-conversation/config.ts` 的默认值保持一致（单一真源在那边，此处是脚本侧镜像）。 */
export const COMPACTION_DEFAULTS = Object.freeze({
  thresholdRatio: 0.8,
  retainRatio: 0.16,
  headroomTokens: 2048,
  /** 2026-11-19：16384 → 4096。摘要请求 = 历史 + maxTokens，必须装进模型 contextWindow
   *  （intern-s2 只有 32768）；16384 下 27k 历史会越过窗口被 max-tokens 截断，DSH fail-closed
   *  （会话日志：summarization truncated at the token cap）。 */
  maxTokens: 4096,
  /** 0 = 不用绝对值，交给 retainRatio（避免和比例开关互斥）。 */
  retainTokens: 0,
  /**
   * 摘要专用模型（与会话模型解耦）。2026-11-19：会话默认 intern-s2(32K) 做摘要会
   * 一直吐到撞 token cap；200K 的 GLM-4.7-Flash 专门做摘要，会话模型不变。
   * vendor config.ts 校验二者必须同时为空或同时非空，故成对给出。
   */
  summarizationProvider: 'zhipu',
  summarizationModel: 'GLM-4.7-Flash',
})

/** 这三条 id 归 dev-all 托管：readUnmanagedRows 必须跳过旧 patch 残留，否则会盖回旧值。 */
export const COMPACTION_MANAGED_IDS = Object.freeze([
  'compaction-basic',
  'command-compact',
  'tool-result-pruner',
])

/**
 * buildCompactionOverrideRows 生成的 4 行说明注释（单一真源）。
 *
 * 2026-11-11：dev-all 的 readUnmanagedRows 会把「顶格 - 行之后的注释」吸附进上一个块
 * 并原样写回，buildCordisPatch 末尾又追加一次本注释 ⇒ 每跑一次 ensure-dsh-env 净增一份
 * （实测 415 字节/份，profile patch 被污染成 64K / 110 份重复注释）。dev-all 用这份常量
 * 精确剔除历史残留；改注释只改这里，两边不会漂移。
 */
export const COMPACTION_OVERRIDE_COMMENT_LINES = Object.freeze([
  '# ── 压缩三件套：顶层装配（2026-11-06 方案 B）──',
  '# 官方 web-app overlay 把这三条顶层 disabled:true（本意搬进 preset），但 dasep preset',
  '# 从未激活 → 压缩从未跑过。这里用 id-targeted 覆盖就地改 base 条目（不是 insert，避免重复 id）。',
  '# config 全部来自「设置 · 通用 · 长会话」；改设置后重跑 dev-all + 重启 DSH 才生效。',
])

const clamp = (v, fallback, min, max) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback

/**
 * 从主程序 `config.yml` 文本读 5 个参数（纯函数；缺失 / 非法 / YAML 解析失败一律回落默认）。
 * @param {string} cfgText - config.yml 全文；空串等价文件不存在。
 */
export function readCompactionSettings(cfgText) {
  let sw
  try {
    sw = load(cfgText)?.longConversation?.dialog?.slidingWindow
  } catch {
    sw = undefined
  }
  if (sw === undefined || sw === null || typeof sw !== 'object') sw = {}
  return {
    thresholdRatio: clamp(sw.compactionThresholdRatio, COMPACTION_DEFAULTS.thresholdRatio, 0.5, 0.95),
    retainRatio: clamp(sw.retainRatio, COMPACTION_DEFAULTS.retainRatio, 0.05, 0.5),
    headroomTokens: Math.round(clamp(sw.headroomTokens, COMPACTION_DEFAULTS.headroomTokens, 0, 16384)),
    maxTokens: Math.round(clamp(sw.maxTokens, COMPACTION_DEFAULTS.maxTokens, 512, 32768)),
    retainTokens: Math.round(clamp(sw.retainTokens, COMPACTION_DEFAULTS.retainTokens, 0, 16384)),
    summarizationProvider: typeof sw.summarizationProvider === 'string' && sw.summarizationProvider.length > 0
      ? sw.summarizationProvider : COMPACTION_DEFAULTS.summarizationProvider,
    summarizationModel: typeof sw.summarizationModel === 'string' && sw.summarizationModel.length > 0
      ? sw.summarizationModel : COMPACTION_DEFAULTS.summarizationModel,
  }
}

/** 便捷入口：直接读盘（dev-all 用）；文件不存在时返回全默认。 */
export function readCompactionSettingsFile(cfgPath) {
  return readCompactionSettings(existsSync(cfgPath) ? readFileSync(cfgPath, 'utf8') : '')
}

/**
 * 生成 profile patch 顶层的三条 id-targeted 覆盖行（不含尾换行）。
 * 不写 `name`：base 条目已有 name，写了反而触发 applyEntryPatches 的 name mismatch 检查。
 * @param {ReturnType<typeof readCompactionSettings>} [settings]
 */
export function buildCompactionOverrideRows(settings = COMPACTION_DEFAULTS) {
  const s = { ...COMPACTION_DEFAULTS, ...settings }
  const retention = s.retainTokens > 0
    ? `    retainTokens: ${s.retainTokens}`
    : `    retainRatio: ${s.retainRatio}`
  return [
    ...COMPACTION_OVERRIDE_COMMENT_LINES,
    '- id: compaction-basic',
    '  disabled: false',
    '  config:',
    `    thresholdRatio: ${s.thresholdRatio}`,
    `    headroomTokens: ${s.headroomTokens}`,
    `    maxTokens: ${s.maxTokens}`,
    retention,
    `    summarizationProvider: ${s.summarizationProvider}`,
    `    summarizationModel: ${s.summarizationModel}`,
    '- id: command-compact',
    '  disabled: false',
    '- id: tool-result-pruner',
    '  disabled: false',
    '  config:',
    '    thresholdChars: 8192',
    '    headChars: 4096',
    '    tailChars: 1024',
  ].join('\n')
}
