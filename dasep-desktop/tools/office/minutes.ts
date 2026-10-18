/**
 * meeting-minutes 技能工具：音频转写 / 结构化纪要 / 会后邮件草稿（只读；转写走 byted-mediakit-audio 接入点）。
 * 真实后端：转写走 meditakit 转写接入点（env DASEP_MEDIAKIT_TRANSCRIBE_CMD 指定 CLI）；
 * 纪要结构化 / 邮件草稿走 LLM（llm.ts）。
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { textOutput, READ_TIMEOUT_MS, type OfficeToolDefinition, type OfficeToolExec } from './types.ts'
import { generateText } from './llm.ts'

const execFileAsync = promisify(execFile)

function needString(args: unknown, key: string, label: string): string {
  const v = (args as Record<string, unknown>)?.[key]
  if (typeof v !== 'string' || v.length === 0) throw new Error(`缺少 ${label}（${key}）`)
  return v
}
function assertNotAborted(exec: OfficeToolExec | undefined): void {
  if (exec?.signal?.aborted) throw new Error('任务已取消')
}

export const tools: OfficeToolDefinition[] = [
  {
    name: 'transcribe_audio',
    description: '音频转写为文本（走 byted-mediakit-audio 转写接入点）。',
    parameters: {
      type: 'object',
      properties: { audio: { type: 'string', description: '音频路径 / URL' } },
      required: ['audio'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const audio = needString(args, 'audio', '音频路径')
      const cmd = process.env.DASEP_MEDIAKIT_TRANSCRIBE_CMD
      if (!cmd) {
        throw new Error('转写后端未接入：请在环境变量 DASEP_MEDIAKIT_TRANSCRIBE_CMD 配置 byted-mediakit-audio 转写命令（占位符 {audio} 替换为音频路径）')
      }
      if (audio.startsWith('http')) throw new Error('暂不支持远程音频 URL，请先下载为本地文件')
      if (!existsSync(audio)) throw new Error(`音频不存在：${audio}`)
      const parts = cmd.split(/\s+/).map((p) => p.replace(/\{audio\}/g, audio))
      const { stdout } = await execFileAsync(parts[0], parts.slice(1), { timeout: READ_TIMEOUT_MS })
      return { ok: true, message: `转写完成（${stdout.length} 字符）`, data: { transcript: stdout } }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
  {
    name: 'minutes_structure',
    description: '把转写 / 文本结构化为核心结论、待办、责任人、截止时间。',
    parameters: {
      type: 'object',
      properties: { transcript: { type: 'string' } },
      required: ['transcript'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const transcript = needString(args, 'transcript', '转写文本')
      const out = await generateText({
        system: [
          '你是会议纪要助手。把会议转写结构化为：',
          '1) 核心结论（分条）；2) 待办事项（每条：任务 / 责任人 / 截止时间）；',
          '只依据转写内容，缺失的责任人或时间标“未明确”。',
        ].join(' '),
        prompt: transcript.slice(0, 20000),
        maxTokens: 1536,
      })
      return { ok: true, message: `纪要结构化完成`, data: { minutes: out } }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
  {
    name: 'email_draft',
    description: '根据结构化纪要生成会后邮件草稿。',
    parameters: {
      type: 'object',
      properties: { minutes: { type: 'string', description: '结构化纪要' } },
      required: ['minutes'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const minutes = needString(args, 'minutes', '纪要')
      const out = await generateText({
        system: '你是行政助手。根据会议纪要起草一封给参会人的会后邮件：开头致意、概述结论、列出待办与责任人、截止时间、结尾。语言正式。只输出邮件正文（含主题行）。',
        prompt: minutes,
        maxTokens: 1536,
      })
      return { ok: true, message: `会后邮件草稿已生成`, data: { draft: out } }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
]
