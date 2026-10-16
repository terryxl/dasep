/**
 * reasoning-effort —— Auto 推理档位的**判定纯函数**（无 IO、无副作用）。
 *
 * ## 归属（2026-10-16 用户口径）
 * 桌面端功能一律落 `dasep-desktop`，**不进 dasep-common**（那是云端 / 公共层）。
 * 本文件只放纯逻辑，host 薄壳（`host/dasep-effort-router.ts`）与前端（UI 预览/测试）
 * 均可直接 import；无 dasep-common 依赖，不存在子路径 / barrel 拖 Node-only 模块问题。
 *
 * ## 判据优先级（docs/dasep/auto-reasoning-effort.zh.md §4.1，落地成确定顺序）
 * 1. **能力需求面**（最高）：多文件 / 多附件 / 跨文档交叉、或文本出现「多文件 / 交叉校验」信号 → `max`；
 * 2. **文本长度**：很短（< ~200 token）→ 倾向 `low`（无升档信号时）；
 * 3. **关键词**：`合同 / 比对 / 验算 / 推演 / 风险审查 …` → 升档 `high`；
 *    `摘要 / 润色 / 邮件 / 改写 / 翻译 / 清单 …` → `low`；
 * 4. **兜底 `high`**（宁可保守，不猜）。
 *
 * ⚠️ 升档信号优先于长度倾向：短文本但明确要「合同比对 / 验算」不应被压成 low。
 *
 * ## 夹取责任
 * 本函数产 `low / high / max` 三档；**夹取**（落到模型支持集）不在本层——
 * host 侧拿不到模型支持清单时按 `CLAMP`（max→high）保守夹取（见 host 薄壳），
 * vendor 的 effort 降级补丁（scripts/patch-pi-ai-effort.mjs）保证「不支持 → 去 effort
 * 正常调用」，请求不会失败。
 */

/** Auto 判定产出的三档（与文档 §4.1 一致；`medium` 不产出——见文档 §二）。 */
export type AutoEffort = 'low' | 'high' | 'max'

export interface PickEffortInput {
  /** 本轮用户文本（应已剔除系统注入 / 工具结果等非用户内容，见文档 §七「文本提取」）。 */
  text: string
  /** 可选信号（前端 / host 能拿到多少传多少；缺席按 0 处理）。 */
  hints?: {
    attachmentCount?: number
    referencedFiles?: number
  }
}

export interface PickEffortResult {
  effort: AutoEffort
  /** 命中哪条判据（便于日志 / 调试 / 单测断言）。 */
  reason: string
}

/** 能力需求面关键词：命中 → max（跨文档 / 多文件交叉的信号）。 */
const KEY_UP_MAX = ['多文件', '交叉校验'] as const

/** 升档关键词：命中 → high（文档 §4.1 原集合 + 少量办公高频补充，可随产品口径调）。 */
const KEY_UP = [
  '合同', '比对', '验算', '推演', '风险审查', '审查', '对比', '分析', '方案',
  '计划', '排查', '定位', '评估', '规划', '设计', '论证', '研究',
] as const

/** 降档关键词：命中 → low（文档 §4.1 原集合 + 打招呼类，可随产品口径调）。 */
const KEY_DOWN = ['摘要', '润色', '邮件', '改写', '翻译', '清单', '总结', '回复', '你好', '您好', 'hi', 'hello'] as const

/** 短文本阈值（token 估算口径见 {@link estimateTokens}；对应文档「< ~200 token」）。 */
const SHORT_TOKEN_THRESHOLD = 200

/**
 * 粗略 token 估算（仅用于「长短」分档，不求精确）：
 * CJK 每字 ≈ 1 token；连续拉丁词每词 ≈ 1.3 token（含标点余量）。
 */
export function estimateTokens(text: string): number {
  const t = text ?? ''
  const cjk = (t.match(/[\u4e00-\u9fff]/g) ?? []).length
  const words = t
    .replace(/[\u4e00-\u9fff]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length
  return Math.ceil(cjk + words * 1.3)
}

/** 纯函数：按用户输入判定 Auto 档位。空文本 / 异常输入一律保守 `high`（不猜 low）。 */
export function pickEffort(input: PickEffortInput): PickEffortResult {
  const text = typeof input?.text === 'string' ? input.text : ''
  const hints = input?.hints
  const attachments = typeof hints?.attachmentCount === 'number' ? hints.attachmentCount : 0
  const refs = typeof hints?.referencedFiles === 'number' ? hints.referencedFiles : 0
  const t = text.trim()

  // 1. 能力需求面（最高）：多文件 / 多附件 / 跨文档交叉 → max
  const fileCount = attachments + refs
  if (fileCount >= 2 || (attachments >= 1 && refs >= 1)) {
    return {
      effort: 'max',
      reason: `能力需求面：${attachments} 附件 + ${refs} 引用文件（多文件 / 跨文档交叉）`,
    }
  }
  const hasUpMax = KEY_UP_MAX.some((k) => t.includes(k))
  if (hasUpMax) {
    return { effort: 'max', reason: `能力需求面：文本含「${KEY_UP_MAX.filter((k) => t.includes(k)).join('/')}」` }
  }
  // 空文本（无任何信号）：不猜 low，保守 high。
  if (t === '') {
    return { effort: 'high', reason: '空文本：无法判明需求强度，保守 high' }
  }

  const hasUp = KEY_UP.some((k) => t.includes(k))
  const hasDown = KEY_DOWN.some((k) => t.toLowerCase().includes(k))

  // 2. 文本长度：很短（< ~200 token）→ 倾向 low（升档信号优先于长度倾向）
  const tokens = estimateTokens(t)
  if (tokens < SHORT_TOKEN_THRESHOLD) {
    if (hasUp) {
      return {
        effort: 'high',
        reason: `短文本（~${tokens} token）但含升档关键词（${KEY_UP.filter((k) => t.includes(k)).join('/')}）`,
      }
    }
    return { effort: 'low', reason: `文本很短（~${tokens} token < ${SHORT_TOKEN_THRESHOLD}）` }
  }

  // 3. 关键词（长文本）
  if (hasUp) {
    return { effort: 'high', reason: `含升档关键词（${KEY_UP.filter((k) => t.includes(k)).join('/')}）` }
  }
  if (hasDown) {
    return { effort: 'low', reason: `含降档关键词（${KEY_DOWN.filter((k) => t.toLowerCase().includes(k)).join('/')}）` }
  }

  // 4. 兜底：宁可保守，不猜
  return { effort: 'high', reason: '兜底：无法判明需求强度，保守 high' }
}
