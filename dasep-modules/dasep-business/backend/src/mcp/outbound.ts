/**
 * **MCP 出站出口**（#17）—— 把已部署的契约能力暴露成标准 MCP 工具，并接住 `tools/call`。
 *
 * ## 定位（单出口的第三扇门）
 *
 * ```
 *                      ┌── 对话窗口（工具注册表 → skill-guard 闸门）──┐
 * 契约 → 部署清单(ops) ─┼── 全域数映页面按钮（pageWriteGate）────────┼→ 同一套「授权 → 审批 → 执行 → 审计」
 *                      └── MCP 客户端（本模块）────────────────────┘
 * ```
 *
 * 本模块**只做适配与路由**：把 MCP 的 `initialize` / `tools/list` / `tools/call` 翻译成
 * 本机已有的工具描述与执行入口，**绝不自己判权限、绝不自己造执行器**。
 *
 * ## 三条硬口径
 *
 * 1. **写操作必须有闸门**：`create/update/delete` 的 `tools/call` 没有注入 `gate` 时
 *    一律拒绝（fail-closed）。MCP 客户端是外部入口，不能借"没接审批"绕过审批。
 * 2. **审批单不等于执行**：`gate` 返回 `approve` 时只返回 `pending + taskId`（和人点按钮
 *    一样），**绝不在这里执行**；执行发生在审批通过后的 `executeLocal`/effect-runner。
 * 3. **不起子进程、不自己实现协议栈**：传输层（stdio / SSE / Streamable HTTP）由宿主决定，
 *    本模块只提供 `handle(JSON-RPC 消息)` 这个纯函数入口 —— 2026-11-19 用户明确拒绝起
 *    MCP server 子进程。
 *
 * ## 工具名
 *
 * 用部署清单里 op 的物理名（`openapi_<server>_<resource>_<verb>`，全局唯一，落盘时已定）。
 * 不另造 `mcp__` 前缀：名字一多套必然漂开，能力 id 已经是唯一的换算枢纽。
 */
import { resolveOperationRisk, type OperationVerb } from '@dasep-ai/common'
import { listDeployments, type ForgeDeployment, type StoredOp } from '@dasep-ai/storage'
import { operationVerbOf, CAPABILITY_KIND_SET, type CapabilityKind } from '../openapi-forge/capability-id.ts'
import { execForgeOp } from '../openapi-forge/call-tool.ts'

/** 一个可被 MCP 客户端看到的工具（`tools/list` 的条目）。 */
export interface McpToolDescriptor {
  readonly name: string
  readonly description: string
  /** JSON Schema（沿用契约编译出来的 parameters，不重新生成）。 */
  readonly inputSchema: Record<string, unknown>
}

/** 闸门裁决（由宿主注入，口径与对话/页面完全一致）。 */
export interface McpGateDecision {
  readonly decision: 'allow' | 'approve' | 'block'
  readonly reason?: string
  /** `approve` 时必须给：审批单 id（客户端据此去审批清单看）。 */
  readonly taskId?: string
  readonly ticketCode?: string
}

/** 闸门入参：工具描述 + 动作元信息（写类/风险在映射阶段就判好，闸门不用再猜）。 */
export interface McpGateInput extends McpToolDescriptor {
  readonly verb: string
  readonly risk: 'low' | 'medium' | 'high'
  readonly writeLike: boolean
}

export type McpGate = (input: McpGateInput, args: Record<string, unknown>) => Promise<McpGateDecision>

/** JSON-RPC 2.0 响应（通知类消息返回 `undefined`，不响应）。 */
export interface McpJsonRpcResponse {
  jsonrpc: '2.0'
  /** 错误响应的 id 允许为 null（JSON-RPC 2.0 规定：无法识别 id 时回 null）。 */
  id: string | number | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

export interface McpOutboundDeps {
  /** 工具清单（默认从本机部署清单读；测试可注入）。 */
  readonly tools?: readonly McpToolDescriptor[]
  /**
   * 写操作闸门。**写类工具没有它 = 一律拒绝**（fail-closed）。
   * 读类工具不需要闸门（与对话侧"读放行"同一口径）。
   */
  readonly gate?: McpGate
  /** 执行器（默认按名字解析本机部署并走 `execForgeOp`）。 */
  readonly execute?: (name: string, args: Record<string, unknown>) => Promise<unknown>
  /** op 元信息查询（默认读本机部署清单；测试可注入，避免碰用户目录）。 */
  readonly lookupOp?: (name: string) => StoredOp | undefined
}

/** `tools/call` 的返回内容块。 */
interface McpCallResult {
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

const WRITE_VERBS: readonly string[] = ['create', 'update', 'delete']

/** 把一条部署 op 映射成 MCP 工具描述（纯函数，无 IO）。 */
export function descriptorOfOp(op: StoredOp): McpToolDescriptor {
  return {
    name: op.name,
    description: op.description,
    inputSchema: op.parameters ?? { type: 'object', properties: {} },
  }
}

/** 从部署清单汇总工具清单（同名的后部署的覆盖前者，名字本身全局唯一）。 */
export function buildMcpToolList(deployments: readonly ForgeDeployment[]): McpToolDescriptor[] {
  const byName = new Map<string, McpToolDescriptor>()
  for (const dep of deployments) {
    for (const op of dep.ops) {
      byName.set(op.name, descriptorOfOp(op))
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/** 本机部署清单 → MCP 工具清单（线上入口；测试请用注入形式）。 */
export function listLocalMcpTools(): McpToolDescriptor[] {
  return buildMcpToolList(listDeployments())
}

/** 动作元信息：`kind` 必须落在能力词表里才敢下"写"的判断，否则按读处理（绝不声称写）。 */
function metaOfOp(op: StoredOp): { verb: string; risk: 'low' | 'medium' | 'high'; writeLike: boolean } {
  const kind = typeof op.op?.kind === 'string' ? op.op.kind : ''
  const inVocab = CAPABILITY_KIND_SET.has(kind)
  const verb = inVocab ? operationVerbOf(kind as CapabilityKind) : ''
  // 同一个 toolId 的风险必须与页面 / 对话一致：走共享解析器（部署清单里带着契约的 `x-risk-level`）。
  const risk = inVocab
    ? resolveOperationRisk({
        verb: verb === '' ? undefined : (verb as OperationVerb),
        capability: kind as CapabilityKind,
        declared: op.risk,
      })
    : 'low'
  return { verb, risk, writeLike: WRITE_VERBS.includes(verb) }
}

/** 按名字查部署里的 op（默认执行器用）。 */
function findOp(name: string): { dep: ForgeDeployment; op: StoredOp } | undefined {
  for (const dep of listDeployments()) {
    const op = dep.ops.find((o) => o.name === name)
    if (op !== undefined) return { dep, op }
  }
  return undefined
}

/** 默认执行器：解析部署 → 走与对话/页面同一个 `execForgeOp`。 */
async function defaultExecute(name: string, args: Record<string, unknown>): Promise<unknown> {
  const hit = findOp(name)
  if (hit === undefined) throw new Error(`[mcp_outbound] 找不到工具 ${name}（部署清单里没有）`)
  return execForgeOp({
    baseUrl: hit.op.op.baseUrl ?? hit.dep.baseUrl,
    op: hit.op.op,
    args,
    credRef: hit.dep.credRef,
  })
}

function textResult(text: string, isError = false): McpCallResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

/** 组装一个 MCP 出站实例（纯逻辑，无传输、无子进程）。 */
export function createMcpOutbound(deps: McpOutboundDeps = {}): {
  listTools(): McpToolDescriptor[]
  handle(message: unknown): Promise<McpJsonRpcResponse | undefined>
} {
  const tools = deps.tools ?? listLocalMcpTools()
  const byName = new Map(tools.map((t) => [t.name, t]))
  const execute = deps.execute ?? defaultExecute
  const lookupOp = deps.lookupOp ?? ((name: string) => findOp(name)?.op)

  /** 写类判定需要 op 元信息；查询不到时按工具名末段推（与闸门同一套正则）。 */
  function metaOf(tool: McpToolDescriptor): ReturnType<typeof metaOfOp> {
    const fromDeploy = lookupOp(tool.name)
    if (fromDeploy !== undefined) return metaOfOp(fromDeploy)
    const m = /([._])(create|update|delete|import|export|list|get)$/.exec(tool.name)
    const verb = m?.[2] ?? ''
    return { verb, risk: 'low', writeLike: WRITE_VERBS.includes(verb) }
  }

  async function callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    const tool = byName.get(name)
    if (tool === undefined) {
      return textResult(`[mcp_outbound] 未知工具：${name}`, true)
    }
    const meta = metaOf(tool)
    if (meta.writeLike) {
      // 写操作 fail-closed：没有闸门就不执行
      if (deps.gate === undefined) {
        return textResult(
          `[mcp_outbound] ${name} 是写操作，但未接审批闸门，已拒绝执行（MCP 入口不允许绕过审批）。`,
          true,
        )
      }
      const decision = await deps.gate({ ...tool, ...meta }, args)
      if (decision.decision === 'block') {
        return textResult(`[mcp_outbound] 已拦截：${decision.reason ?? '策略禁止'}`, true)
      }
      if (decision.decision === 'approve') {
        // 与人点页面按钮同一语义：返回 pending，不执行
        return textResult(
          `[mcp_outbound] 已提交人工审核（单号 ${decision.ticketCode ?? decision.taskId ?? '（未返回）'}），` +
            `审批通过后执行；本工具本次不直接执行。` +
            (decision.reason === undefined ? '' : `\n${decision.reason}`),
        )
      }
    }
    const value = await execute(name, args)
    return textResult(typeof value === 'string' ? value : JSON.stringify(value, null, 2))
  }

  return {
    listTools() {
      return [...tools]
    },

    async handle(message: unknown) {
      if (message === null || typeof message !== 'object' || Array.isArray(message)) {
        return { jsonrpc: '2.0', id: null, error: { code: -32600, message: '不是合法的 JSON-RPC 请求' } }
      }
      const msg = message as { id?: unknown; method?: unknown; params?: unknown }
      const method = typeof msg.method === 'string' ? msg.method : ''
      const id = msg.id
      // 通知（无 id）一律不响应：JSON-RPC 2.0 规定
      if (id === undefined || id === null) return undefined
      if (typeof id !== 'string' && typeof id !== 'number') {
        return { jsonrpc: '2.0', id: 0, error: { code: -32600, message: 'id 必须是字符串或数字' } }
      }

      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'dasep-outbound', version: '1.0.0' },
          },
        }
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools } }
      }
      if (method === 'tools/call') {
        const params = (msg.params ?? {}) as { name?: unknown; arguments?: unknown }
        const name = typeof params.name === 'string' ? params.name : ''
        if (name === '') {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'tools/call 缺少工具名' } }
        }
        const rawArgs = params.arguments
        const args = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? (rawArgs as Record<string, unknown>)
          : {}
        return { jsonrpc: '2.0', id, result: await callTool(name, args) }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的方法：${method}` } }
    },
  }
}
