/**
 * task-center/http —— 任务中心桥的 HTTP 信封装配件（与 dasep-session-delete 同款协议）。
 *
 * 从 host/dasep-session-delete.ts 提炼：client-request / server-response 信封、
 * `<channel>/<method>` 斜杠命名、POST-only、body 上限限流。独立成模块是为了
 * 后续 T5/T6（闸门 / 看门狗）在同一目录加自己的路由时直接复用，不再各抄一份。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

/** 请求体上限（一个信封足够小；防流式灌入）。 */
export const MAX_BODY = 64 * 1024

export interface RequestEnvelope {
  type: 'client-request'
  rpcId: string
  method: string
  args: Record<string, unknown>
}

export interface ResponseErrorBody {
  code: string
  message: string
  details: Record<string, unknown>
}

export interface ResponseEnvelope {
  type: 'server-response'
  rpcId: string
  result: { ok: true; value: unknown } | { ok: false; error: ResponseErrorBody }
}

/** 读取请求 body（JSON 信封；非 JSON / 超大限流返回 null）。 */
export function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY) {
        req.destroy()
        resolve(null)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => resolve(null))
  })
}

export function parseEnvelope(raw: string): RequestEnvelope | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object') return null
  const m = parsed as Record<string, unknown>
  if (m.type !== 'client-request' || typeof m.method !== 'string' || typeof m.rpcId !== 'string') return null
  const payload = m.payload === null || typeof m.payload !== 'object' ? {} : (m.payload as Record<string, unknown>)
  return {
    type: 'client-request',
    rpcId: m.rpcId,
    method: m.method,
    args: payload.args === null || typeof payload.args !== 'object' ? {} : (payload.args as Record<string, unknown>),
  }
}

/** 以 200 + 信封回写（ok:false 也走 200 —— 错误语义在信封里，与 DSH 一致）。 */
export function respond(res: ServerResponse, envelope: ResponseEnvelope): void {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(envelope))
}

/** 快捷：回一个错误信封。 */
export function respondError(
  res: ServerResponse,
  rpcId: string,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
): void {
  respond(res, { type: 'server-response', rpcId, result: { ok: false, error: { code, message, details } } })
}

/** 取一个字符串参数（缺失/类型不对抛错，调用方捕住回 INVALID_ARGUMENT）。 */
export function argString(args: Record<string, unknown>, key: string): string {
  const v = args[key]
  if (typeof v !== 'string') throw new Error(`${key} 必须是字符串`)
  return v
}

/** 取一个非负整数参数（缺失返回 undefined）。 */
export function argOffset(args: Record<string, unknown>, key: string): number | undefined {
  const v = args[key]
  if (v === undefined) return undefined
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error(`${key} 必须是非负安全整数`)
  return v
}
