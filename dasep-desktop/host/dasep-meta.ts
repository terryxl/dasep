/**
 * dasep-meta —— DASEP 会话/消息元数据库：初始化 + 读写 RPC（/api/dasep-meta/*）。
 *
 * 职责：
 *   1. 首次启动确保与 DSH storage-sqlite 共用的库文件存在并幂等建表（dasep_session_meta
 *      / dasep_message_meta），维持连接（IAppDb），创建会话/消息元数据 DAO。
 *   2. 暴露 /api/dasep-meta 前缀 RPC（channel=dasep-meta），把 DAO 基本方法挂成端点。
 *
 * 实现复用 dasep-storage（不直接操作 node:sqlite）：
 *   createAppDbAt → open → ensureMetaSchema → createSessionMetaStore / createMessageMetaStore。
 *
 * RPC 方法（method = `dasep-meta/<store>/<fn>`）：
 *   sessionMeta:  get | setTitle | setPinned | list
 *   messageMeta:  get | listBySession | setTags | setFavorite | setInContext | setVote | setSummary | remove
 *
 * 与 DSH 的关系：库文件 = DSH storage-sqlite 的 path（默认 ~/.dasep/dsh/storages/sqlite/main.db）；
 * 我们只建 dasep_ 前缀表，不碰 DSH 的 units / u_* 表与 user_version（DSH openDatabase 用
 * IF NOT EXISTS 建它自己的表，外部表共存安全）。
 */
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
    createAppDbAt,
    ensureMetaSchema,
    createSessionMetaStore,
    createMessageMetaStore,
} from '../../dasep-storage/dist/index.js'
import type { ISessionMetaStore, IMessageMetaStore } from '../../dasep-common/dist/index.js'

export const name = 'dasep-meta'

/** cordis inject 依赖：借 webServer 挂前缀路由 + connection 的鉴权裁决（与 dasep-config 同款）。 */
export const inject = ['webServer', 'connection']

/** 独立 prefix 的 channel。 */
const CHANNEL = 'dasep-meta'

/** 请求体上限（一个 RPC 信封足够小）。 */
const MAX_BODY = 64 * 1024

/** 与 DSH storage-sqlite 共用的库文件路径（DASEP_DSH_HOME 可覆盖）。 */
function resolveDbPath(): string {
    const home = process.env.DASEP_DSH_HOME?.trim() || join(homedir(), '.dasep', 'dsh')
    return join(home, 'storages', 'sqlite', 'main.db')
}

/** 模块级 DAO 句柄（单例，连接由 IAppDb 维持）。 */
let sessionMeta: ISessionMetaStore | null = null
let messageMeta: IMessageMetaStore | null = null

/** 取会话元数据 DAO（未初始化返回 null）。 */
export function getSessionMetaStore(): ISessionMetaStore | null {
    return sessionMeta
}

/** 取消息元数据 DAO（未初始化返回 null）。 */
export function getMessageMetaStore(): IMessageMetaStore | null {
    return messageMeta
}

// ---------------------------------------------------------------------------
// RPC 信封（与 dasep-config 同款：client-request / server-response）
// ---------------------------------------------------------------------------
interface RequestEnvelope {
    type: 'client-request'
    rpcId: string
    method: string
    args: Record<string, unknown>
}

interface ResponseEnvelope {
    type: 'server-response'
    rpcId: string
    result:
        | { ok: true; value: unknown }
        | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }
}

function readBody(req: IncomingMessage): Promise<string | null> {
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

function parseEnvelope(raw: string): RequestEnvelope | null {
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

function argString(args: Record<string, unknown>, key: string): string {
    const v = args[key]
    if (typeof v !== 'string') throw new Error(`${key} 必须是字符串`)
    return v
}

// ---------------------------------------------------------------------------
// 方法分发
// ---------------------------------------------------------------------------
async function dispatch(envelope: RequestEnvelope): Promise<unknown> {
    const key = envelope.method.startsWith(`${CHANNEL}/`) ? envelope.method.slice(`${CHANNEL}/`.length) : envelope.method
    const slash = key.indexOf('/')
    if (slash < 0) throw new Error(`未知方法：${CHANNEL}/${key}`)
    const storeName = key.slice(0, slash)
    const fn = key.slice(slash + 1)
    const args = envelope.args

    if (storeName === 'sessionMeta') {
        if (!sessionMeta) throw new Error('会话元数据 DAO 未初始化')
        const s = sessionMeta
        switch (fn) {
            case 'get':
                return s.get(argString(args, 'sessionId'))
            case 'setTitle': {
                const title = args.userTitle
                return s.setTitle(argString(args, 'sessionId'), title === null ? null : argString({ userTitle: title }, 'userTitle'))
            }
            case 'setPinned':
                return s.setPinned(argString(args, 'sessionId'), !!args.pinned)
            case 'list':
                return s.list(args.pinnedOnly ? { pinnedOnly: !!args.pinnedOnly } : undefined)
            case 'remove':
                await s.remove(argString(args, 'sessionId'))
                return undefined
            default:
                throw new Error(`未知会话元数据方法：${fn}`)
        }
    }

    if (storeName === 'messageMeta') {
        if (!messageMeta) throw new Error('消息元数据 DAO 未初始化')
        const m = messageMeta
        const sessionId = argString(args, 'sessionId')
        switch (fn) {
            case 'get':
                return m.get(sessionId, argString(args, 'messageId'))
            case 'listBySession':
                return m.listBySession(sessionId)
            case 'setTags': {
                const tags = args.tags
                if (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string')) throw new Error('tags 必须是字符串数组')
                return m.setTags(sessionId, argString(args, 'messageId'), tags as string[])
            }
            case 'setFavorite':
                return m.setFavorite(sessionId, argString(args, 'messageId'), !!args.favorite)
            case 'setInContext':
                return m.setInContext(sessionId, argString(args, 'messageId'), !!args.inContext)
            case 'setVote': {
                const vote = args.vote
                if (vote !== null && vote !== 'up' && vote !== 'down') throw new Error('vote 必须是 up / down / null')
                return m.setVote(sessionId, argString(args, 'messageId'), vote as 'up' | 'down' | null)
            }
            case 'setSummary': {
                const summary = args.summary
                return m.setSummary(sessionId, argString(args, 'messageId'), summary === null ? null : argString({ summary }, 'summary'))
            }
            case 'remove':
                await m.remove(sessionId, argString(args, 'messageId'))
                return undefined
            case 'removeBySession':
                await m.removeBySession(sessionId)
                return undefined
            default:
                throw new Error(`未知消息元数据方法：${fn}`)
        }
    }

    throw new Error(`未知 store：${storeName}`)
}

// ---------------------------------------------------------------------------
// 装配
// ---------------------------------------------------------------------------
export async function apply(ctx: unknown): Promise<void> {
    const c = ctx as {
        effect(fn: () => () => void, label?: string): void
        webServer: {
            register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
        }
        connection: { requestRejection(request: unknown): 401 | 403 | undefined }
    }

    // 1) 初始化元数据库 + DAO
    const dbPath = resolveDbPath()
    mkdirSync(dirname(dbPath), { recursive: true })
    const db = createAppDbAt(dbPath)
    await db.open()
    const created = await ensureMetaSchema(db)
    sessionMeta = createSessionMetaStore(db)
    messageMeta = createMessageMetaStore(db)
    console.log(`[dasep-meta] 元数据库就绪：${dbPath}（${created ? '已建表' : '表已存在，跳过'}）`)

    // 2) 挂 /api/dasep-meta 前缀 RPC
    const dasepConnection = c.connection
    const respond = (res: ServerResponse, envelope: ResponseEnvelope): void => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(envelope))
    }
    c.effect(
        () =>
            c.webServer.register({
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
                        respond(s, { type: 'server-response', rpcId: '', result: { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'method not allowed', details: {} } } })
                        return
                    }
                    const raw = await readBody(r)
                    if (raw === null) {
                        respond(s, { type: 'server-response', rpcId: '', result: { ok: false, error: { code: 'INVALID_BODY', message: 'invalid body', details: {} } } })
                        return
                    }
                    const envelope = parseEnvelope(raw)
                    if (envelope === null) {
                        respond(s, { type: 'server-response', rpcId: '', result: { ok: false, error: { code: 'MALFORMED_ENVELOPE', message: 'malformed envelope', details: {} } } })
                        return
                    }
                    try {
                        const value = await dispatch(envelope)
                        respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value } })
                    } catch (error) {
                        const text = error instanceof Error ? (error.stack ?? error.message) : String(error)
                        console.error(`[dasep-meta] 方法 ${envelope.method} 执行失败：${text}`)
                        respond(s, {
                            type: 'server-response',
                            rpcId: envelope.rpcId,
                            result: {
                                ok: false,
                                error: {
                                    code: 'DASEP_META_ERROR',
                                    message: (error instanceof Error ? error.message : String(error)).slice(0, 800),
                                    details: {},
                                },
                            },
                        })
                    }
                },
            }),
        'dasep-meta: /api/dasep-meta/* 会话/消息元数据读写',
    )
}
