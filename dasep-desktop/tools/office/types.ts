/**
 * tools/office 共享类型与工具构造助手。
 *
 * 对齐 dasep-connector-core/tool-bridge 的契约：**不 import 任何 @deepseek-ai 运行时包**，
 * 用结构化最小声明，运行时交给 DSH `ctx.tools.register`（见 vendor core/tools register 校验：
 * 必带 name/description/parameters/output{schema,render}/execute；timeoutMs 为正有限数）。
 */
export interface JsonSchemaNode {
  type?: string
  title?: string
  description?: string
  properties?: Record<string, JsonSchemaNode>
  required?: string[]
  items?: JsonSchemaNode
  additionalProperties?: boolean | JsonSchemaNode
  enum?: unknown[]
  default?: unknown
  [key: string]: unknown
}

/** 工具执行上下文（DSH ToolRunContext 的最小面：signal / callId / agent）。 */
export interface OfficeToolExec {
  signal?: AbortSignal
  callId?: string
  agent?: unknown
}

/** 输出声明：schema + render（值 → 模型可见块，DSH 接受 text 块）。 */
export interface OfficeToolOutput {
  schema: JsonSchemaNode
  render(args: unknown, value: unknown): unknown[]
}

/** Office 工具定义（DSH ToolDefinition 的最小面）。 */
export interface OfficeToolDefinition {
  name: string
  description: string
  parameters: JsonSchemaNode
  output: OfficeToolOutput
  execute(args: unknown, exec: OfficeToolExec): Promise<unknown>
  timeoutMs?: number
}

/** 文本输出：把任意值转成 `{type:'text',text}` 块（DSH 标准形态）。 */
export function textOutput(): OfficeToolOutput {
  return {
    schema: { type: 'object', additionalProperties: true },
    render: (_args, value) => [
      { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) },
    ],
  }
}

/** 阶段 2 后端占位执行体：明确提示未实现（注册 / 权限 / 审计链路可先行验证）。 */
export function notImplemented(fn: string): (args: unknown, exec: OfficeToolExec) => Promise<unknown> {
  return async () => ({ ok: false, error: `office tool "${fn}" 后端尚未实现（阶段 2 占位，仅注册链路可用）` })
}

/** 只读工具默认超时（读文档 / 检索 / 转写调度）。 */
export const READ_TIMEOUT_MS = 60_000
/** 写文件工具默认超时（生成 docx/pptx/pdf 等）。 */
export const WRITE_TIMEOUT_MS = 120_000
