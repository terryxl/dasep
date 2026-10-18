/**
 * doc-write 技能工具：起草 / 改写 / 润色 / 语气 / 合规检查（workspace-write，含敏感词检查）。
 * 真实后端：draft/rewrite/polish/tone 走 LLM（llm.ts）；compliance_check 走确定性敏感词引擎。
 */
import { textOutput, WRITE_TIMEOUT_MS, type OfficeToolDefinition, type OfficeToolExec } from './types.ts'
import { generateText } from './llm.ts'

function needString(args: unknown, key: string, label: string): string {
  const v = (args as Record<string, unknown>)?.[key]
  if (typeof v !== 'string' || v.length === 0) throw new Error(`缺少 ${label}（${key}）`)
  return v
}
function assertNotAborted(exec: OfficeToolExec | undefined): void {
  if (exec?.signal?.aborted) throw new Error('任务已取消')
}

const DRAFT_TEMPLATES: Record<string, string> = {
  email: '正式商务邮件',
  notice: '内部通知',
  report: '工作汇报',
  letter: '说明函',
  proposal: '方案初稿',
}

export const tools: OfficeToolDefinition[] = [
  {
    name: 'draft_document',
    description: '按内置模板（email/notice/report/letter/proposal）起草文档。',
    parameters: {
      type: 'object',
      properties: {
        template: { type: 'string', description: '模板类型：email|notice|report|letter|proposal' },
        topic: { type: 'string', description: '主题 / 要点' },
        audience: { type: 'string', description: '受众（决定语气）' },
      },
      required: ['topic'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const topic = needString(args, 'topic', '主题')
      const tpl = (args as Record<string, unknown>)?.template as string | undefined
      const audience = (args as Record<string, unknown>)?.audience as string | undefined
      const kind = tpl && DRAFT_TEMPLATES[tpl] ? DRAFT_TEMPLATES[tpl] : '正式文档'
      const draft = await generateText({
        system: `你是企业文书撰写助手。按「${kind}」的规范起草，语言正式、结构清晰、可直接使用。受众：${audience ?? '未指定（默认正式语气）'}。只输出正文。`,
        prompt: `主题 / 要点：\n${topic}`,
        maxTokens: 1536,
      })
      return { ok: true, message: `已起草「${kind}」`, data: { template: tpl ?? 'generic', audience: audience ?? '', draft } }
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'rewrite',
    description: '改写 / 精简 / 扩写文档，统一企业文风。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        mode: { enum: ['rewrite', 'condense', 'expand'], description: '改写 / 精简 / 扩写' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const text = needString(args, 'text', '文本')
      const mode = (args as Record<string, unknown>)?.mode as string | undefined ?? 'rewrite'
      const out = await generateText({
        system: '你是企业文风编辑。按指定模式处理文本，保持信息准确、语言规范统一。只输出处理后的文本。',
        prompt: `模式：${mode === 'condense' ? '精简（保留核心，压缩 40% 以上）' : mode === 'expand' ? '扩写（补充说明、案例，丰富细节）' : '改写（优化结构与措辞，文风统一）'}\n文本：\n${text}`,
        maxTokens: 1536,
      })
      return { ok: true, message: `已完成${mode}`, data: { mode, result: out } }
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'polish',
    description: '润色语言（措辞、标点、流畅度）。',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const text = needString(args, 'text', '文本')
      const out = await generateText({
        system: '你是文字润色专家。修正错别字、标点、语病，提升流畅度与书面化，不改动原意与事实。只输出润色后文本。',
        prompt: text,
        maxTokens: 1536,
      })
      return { ok: true, message: '已完成润色', data: { result: out } }
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'tone_apply',
    description: '调整语气：对内 / 对外 / 正式 / 亲和。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        tone: { enum: ['internal', 'external', 'formal', 'friendly'] },
      },
      required: ['text', 'tone'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const text = needString(args, 'text', '文本')
      const tone = needString(args, 'tone', '语气')
      const toneDesc = {
        internal: '内部沟通：简洁直接，减少客套',
        external: '对外沟通：正式得体，注意措辞分寸',
        formal: '正式：书面化、专业、克制',
        friendly: '亲和：温和、积极、拉近距离',
      }[tone] ?? '正式'
      const out = await generateText({
        system: `你是语气调整助手。把文本调整为「${toneDesc}」的语气，保留原意与关键信息。只输出调整后文本。`,
        prompt: text,
        maxTokens: 1536,
      })
      return { ok: true, message: `已调整为「${tone}」语气`, data: { tone, result: out } }
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
  {
    name: 'compliance_check',
    description: '敏感词与合规检查，返回命中项与替换建议（确定性规则引擎，不调模型）。',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const text = needString(args, 'text', '文本')
      return { ok: true, message: `合规检查完成`, data: compliance(text) }
    },
    timeoutMs: WRITE_TIMEOUT_MS,
  },
]

/* ─────────────── 确定性合规检查（规则引擎，可单测） ─────────────── */

interface ComplianceHit { type: string; match: string; suggestion: string; count: number }

export function compliance(text: string): { hits: ComplianceHit[]; summary: string } {
  const rules: Array<{ type: string; re: RegExp; suggestion: string }> = [
    { type: '绝对化/夸大承诺', re: /\b(绝对|一定|保证|百分百|无疑|必定|最[好大强]|第一|唯一|国家级|顶级|最佳)\b/g, suggestion: '弱化为“通常/建议/尽力”等合规表达，避免绝对化承诺' },
    { type: '涉密标记', re: /(绝密|机密|内部资料|未经授权|禁止外传|仅限内部)/g, suggestion: '涉及涉密内容需确认授权范围，外发前脱敏' },
    { type: 'PII-身份证', re: /\b\d{17}[\dXx]\b/g, suggestion: '身份证号属敏感个人信息，建议打码（前6后4）' },
    { type: 'PII-手机号', re: /\b1[3-9]\d{9}\b/g, suggestion: '手机号属敏感个人信息，建议脱敏' },
    { type: 'PII-银行卡', re: /\b(?:\d[ -]?){16,19}\b/g, suggestion: '疑似银行卡号，禁止明文外发' },
  ]
  const hits: ComplianceHit[] = []
  for (const r of rules) {
    const matches = text.match(r.re)
    if (matches && matches.length > 0) {
      hits.push({ type: r.type, match: matches[0], suggestion: r.suggestion, count: matches.length })
    }
  }
  const summary = hits.length === 0 ? '未命中敏感词/合规风险' : `命中 ${hits.length} 类合规风险`
  return { hits, summary }
}
