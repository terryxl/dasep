/**
 * kb-qa 技能工具：企业知识库检索 / 权限过滤（只读）。
 * 真实后端：检索接 dasep-doc-engine 知识库检索接入点（env DASEP_KB_SEARCH_CMD / 未来 rag-bridge）；
 * 权限过滤复用 data/permission-snapshot（fetchUserPermissionSnapshot）。
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { textOutput, READ_TIMEOUT_MS, type OfficeToolDefinition, type OfficeToolExec } from './types.ts'
import { fetchUserPermissionSnapshot } from '../../data/permission-snapshot.ts'

const execFileAsync = promisify(execFile)

function needString(args: unknown, key: string, label: string): string {
  const v = (args as Record<string, unknown>)?.[key]
  if (typeof v !== 'string' || v.length === 0) throw new Error(`缺少 ${label}（${key}）`)
  return v
}
function needStringArray(args: unknown, key: string, label: string): string[] {
  const v = (args as Record<string, unknown>)?.[key]
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === 'string')) throw new Error(`缺少 ${label}（${key}）`)
  return v as string[]
}
function assertNotAborted(exec: OfficeToolExec | undefined): void {
  if (exec?.signal?.aborted) throw new Error('任务已取消')
}

export const tools: OfficeToolDefinition[] = [
  {
    name: 'kb_search',
    description: '检索企业私有知识库（制度 / SOP / 历史项目 FAQ），返回带原文引用的答案。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        topK: { type: 'number', default: 5 },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const query = needString(args, 'query', '查询')
      const topK = Number((args as Record<string, unknown>)?.topK) || 5
      // 接入点：dasep-doc-engine 提供知识库检索。当前用 env DASEP_KB_SEARCH_CMD 桥接
      // （占位符 {query} / {topK}），未来换 rag-bridge + store-vector 时只改这里。
      const cmd = process.env.DASEP_KB_SEARCH_CMD
      if (!cmd) {
        throw new Error('企业知识库未接入：dasep-doc-engine 检索服务尚未就绪。可先设置 DASEP_KB_SEARCH_CMD（占位符 {query}/{topK}）接入检索命令')
      }
      const parts = cmd.split(/\s+/).map((p) => p.replace(/\{query\}/g, query).replace(/\{topK\}/g, String(topK)))
      const { stdout } = await execFileAsync(parts[0], parts.slice(1), { timeout: READ_TIMEOUT_MS })
      return { ok: true, message: `知识库检索完成（topK=${topK}）`, data: { query, result: stdout } }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
  {
    name: 'kb_filter_by_permission',
    description: '按当前用户权限过滤可见文档（复用 permission-snapshot 授权清单）。',
    parameters: {
      type: 'object',
      properties: {
        docs: { type: 'array', items: { type: 'string' }, description: '候选文档标识' },
      },
      required: ['docs'],
      additionalProperties: false,
    },
    output: textOutput(),
    execute: async (args, exec) => {
      assertNotAborted(exec)
      const docs = needStringArray(args, 'docs', '候选文档')
      const snapshot = fetchUserPermissionSnapshot()
      const roles = snapshot.scope.roles ?? []
      const grants = snapshot.assets as ReadonlyArray<{ allow?: boolean; kind?: string }>
      // 本实现以「任一 allow 授权」作为可读信号（mock 层；接云端 RBAC 时按文档 ACL 精确判定）。
      const canReadAny = grants.length === 0 || grants.some((g) => g.allow === true || g.kind === 'allow')
      const visible = canReadAny ? docs : []
      return {
        ok: true,
        message: `权限过滤完成：${visible.length}/${docs.length} 篇可见`,
        data: { roles, visible, filtered: docs.filter((d) => !visible.includes(d)) },
      }
    },
    timeoutMs: READ_TIMEOUT_MS,
  },
]
