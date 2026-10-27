/**
 * dasep-asset-auth —— 资产授权态 RPC（DSH 进程侧，channel=`dasep-asset-auth`）。
 *
 * 给市场页 / 卡片用：读各 skill/connector 的授权态（granted/pending/rejected）、
 * mock 一键通过/拒审（本期替代真实审批收口）。
 *
 * 方法：
 * - `list`    → `asset-auth-store#listStates()`（市场打标「审核中/可用/不可用」）；
 * - `resolve` → `resolveAsset(assetId, 'approve'|'reject')`（mock 裁决）；
 * - `submit`   → `submitForReview(kind, name)`（安装 RPC 自装时调用，置 pending）。
 *
 * 装配与鉴权同 dasep-cloud / dasep-skill-installer（webServer 前缀 + connection 裁决）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { errText, getDefaultLogger, logCatch } from '@dasep-ai/common'
import { parseEnvelope, readBody, respond, respondError } from './task-center/http.ts'
import { listStates, resolveAsset, submitForReview, isCloudLinked } from './asset-auth-store.ts'

export const name = 'dasep-asset-auth'
export const inject = ['webServer', 'connection'] as const

const CHANNEL = 'dasep-asset-auth'
const WHERE = { file: 'dasep-desktop/host/dasep-asset-auth.ts', fn: 'apply' }
const log = () => getDefaultLogger('dasep-asset-auth')

export function apply(ctx: unknown): void {
    const c = ctx as {
        effect(fn: () => () => void, label?: string): void
        webServer: {
            register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
        }
        connection: { requestRejection(request: unknown): 401 | 403 | undefined }
    }
    const dasepConnection = c.connection

    c.effect(() => c.webServer.register({
        kind: 'prefix',
        path: `/api/${CHANNEL}`,
        handler: async (req, res) => {
            const r = req as IncomingMessage
            const s = res as ServerResponse
            const rejected = dasepConnection.requestRejection(r)
            if (rejected !== undefined) {
                s.writeHead(rejected, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
                s.end(rejected === 401 ? 'unauthorized' : 'forbidden')
                return
            }
            if (r.method !== 'POST') {
                respondError(s, '', 'METHOD_NOT_ALLOWED', 'method not allowed')
                return
            }
            const raw = await readBody(r)
            if (raw === null) {
                respondError(s, '', 'INVALID_BODY', 'invalid body')
                return
            }
            const envelope = parseEnvelope(raw)
            if (envelope === null) {
                respondError(s, '', 'MALFORMED_ENVELOPE', 'malformed envelope')
                return
            }
            const key = envelope.method.startsWith(`${CHANNEL}/`)
                ? envelope.method.slice(`${CHANNEL}/`.length)
                : envelope.method
            try {
                const args = (envelope.args ?? {}) as Record<string, unknown>
                if (key === 'list') {
                    respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: {
                        active: process.env.DASEP_ASSET_AUTH_MOCK === '1',
                        entries: listStates(),
                    } } })
                    return
                }
                if (key === 'resolve') {
                    const assetId = String(args.assetId ?? '')
                    const decision = args.decision === 'approve' ? 'approve' : 'reject'
                    const view = resolveAsset(assetId, decision)
                    if (!view) {
                        respondError(s, envelope.rpcId, 'NOT_FOUND', `未找到资产：${assetId}`)
                        return
                    }
                    respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: view } })
                    return
                }
                if (key === 'submit') {
                    const kind = args.kind === 'connector' ? 'connector' : 'skill' as 'skill' | 'connector'
                    const name = String(args.name ?? '')
                    if (!name) {
                        respondError(s, envelope.rpcId, 'INVALID_ARGS', '缺少 name')
                        return
                    }
                    respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: submitForReview(kind, name) } })
                    return
                }
                respondError(s, envelope.rpcId, 'UNKNOWN_METHOD', `未知方法：${CHANNEL}/${key}`)
            } catch (error) {
                logCatch(log(), { ...WHERE, fn: `apply.handler.${key}` }, error, { channel: CHANNEL, rpcId: envelope.rpcId })
                respondError(s, envelope.rpcId, 'DASEP_ASSET_AUTH_ERROR', errText(error).slice(0, 800))
            }
        },
    }), 'dasep-asset-auth: 资产授权态（list/resolve/submit）')
}
