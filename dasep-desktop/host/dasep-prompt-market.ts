/**
 * dasep-prompt-market —— 提示词创建/管理桥（DSH 进程侧，cordis 插件）。
 *
 * 职责：打开**应用业务库**（`~/.dasep/storage/dasep.db`，与 dasep_skill / dasep_approval_task
 * 同库，`getDbRoot()` 随「全局数据根目录」移动），建 `dasep_prompt` 表 + 提示词管理 DAO，
 * 并挂 RPC channel `dasep-prompts`：
 *
 * - `create`：校验名称（kebab-case，与 DSH 技能名同规则）/ 描述 / 正文非空 → 重名拒绝 →
 *   写库（state=approved，P0 免审直接可用；state/scope 预留商户审核流）。
 * - `list`：查 DB 全量提示词，供市场页提示词 tab 展示 / 检索 / 查重。
 * - `remove`：按 name 删除（记录不存在返回 false）。
 *
 * 提示词是**纯文本模板、无执行层**：DB 即唯一真相源，不落盘文件（区别于技能——
 * 技能需落盘技能根供 DSH watch 执行）。故 P0 不做内置 seed：历史 p-* 市场样例仅含
 * 描述无模板正文，不编造正文入库；正文由用户创建时提供。
 *
 * ⚠️ 装配：本插件必须与 DSH 同进程（webServer / connection），挂法与 dasep-meta 同款。
 * 创建动作由宿主进程执行，**不经过模型工具权限矩阵**（区别于聊天窗口模型自主安装）。
 */
import { mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { IncomingMessage, ServerResponse } from 'node:http'
import {
  getDbRoot,
  getDefaultLogger,
  logCatch,
  type IPromptStore,
  type PromptRecord,
  type IAppDb,
  type PromptScope,
  type PromptState,
} from '@dasep-ai/common'
import { createAppDbAt, ensurePromptSchema, createPromptStore } from '@dasep-ai/storage'
import { isValidSkillName } from '../src/lib/skill-package.ts'

export const name = 'dasep-prompt-market'

/** 注入 DSH 服务：webServer（挂路由）+ connection（鉴权裁决）—— 与 dasep-meta 同款。 */
export const inject = ['webServer', 'connection']

const WHERE = { file: 'dasep-desktop/host/dasep-prompt-market.ts', fn: 'apply' }
const log = () => getDefaultLogger('dasep-prompt-market')

/** RPC channel（前端 createDshRpc().call('dasep-prompts/…')）。 */
const CHANNEL = 'dasep-prompts'

/** HTTP body 上限（提示词创建表单小报文，16MB 富余）。 */
const MAX_BODY = 16 * 1024 * 1024

/** 创建/更新入参的必填字段。 */
const REQUIRED_FIELDS = ['name', 'description', 'content'] as const

/** 结构化错误（前端可按 code 区分展示）。 */
export class PromptStoreError extends Error {
    constructor(
        readonly code: string,
        message: string,
    ) {
        super(message)
        this.name = 'PromptStoreError'
    }
}

// ---------------------------------------------------------------------------
// 路径解析
// ---------------------------------------------------------------------------

/** 应用业务库路径：`~/.dasep/storage/dasep.db`（getDbRoot()，与 dasep_skill 同库）。 */
function resolveDbPath(): string {
    return join(getDbRoot(), 'dasep.db')
}

// ---------------------------------------------------------------------------
// RPC 信封（与 dasep-meta / dasep-skill-installer 同款）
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
    result: { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }
}

function readBody(req: IncomingMessage): Promise<string | null> {
    return new Promise((resolvePromise) => {
        let size = 0
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > MAX_BODY) {
                req.destroy()
                resolvePromise(null)
                return
            }
            chunks.push(chunk)
        })
        req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')))
        req.on('error', () => resolvePromise(null))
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

function argOptionalString(args: Record<string, unknown>, key: string): string | undefined {
    const v = args[key]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'string') throw new Error(`${key} 必须是字符串`)
    return v
}

/** 可选字符串数组（tags）。 */
function argOptionalStringArray(args: Record<string, unknown>, key: string): string[] | undefined {
    const v = args[key]
    if (v === undefined || v === null) return undefined
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`${key} 必须是字符串数组`)
    return v as string[]
}

function argBoolean(args: Record<string, unknown>, key: string): boolean {
    const v = args[key]
    if (typeof v !== 'boolean') throw new Error(`${key} 必须是布尔值`)
    return v
}

// ---------------------------------------------------------------------------
// 模块级 DAO 单例（连接由 IAppDb 维持）
// ---------------------------------------------------------------------------

let promptStore: IPromptStore | null = null

/** 取提示词管理 DAO（未初始化返回 null —— 调用方惰性处理，不抛）。 */
export function getPromptStore(): IPromptStore | null {
    return promptStore
}

// ---------------------------------------------------------------------------
// RPC 分发
// ---------------------------------------------------------------------------

/** 创建 / 更新一条提示词：必填校验 + kebab-case + 重名拒绝 + 写库。 */
async function createPrompt(args: Record<string, unknown>): Promise<PromptRecord> {
    const store = promptStore
    if (store === null) throw new Error('[store_unavailable] 提示词存储未就绪')

    const input: { name: string; description: string; content: string } = { name: '', description: '', content: '' }
    for (const f of REQUIRED_FIELDS) {
        const v = argString(args, f).trim()
        if (v === '') throw new PromptStoreError('missing-fields', `「${f}」不能为空`)
        input[f] = v
    }
    if (!isValidSkillName(input.name)) {
        throw new PromptStoreError('invalid-name', `提示词名必须为 kebab-case（小写字母/数字/连字符）：${input.name}`)
    }

    const existing = await store.getByName(input.name)
    if (existing !== undefined) {
        // 同名：update=true（详情「编辑」提交）→ 覆盖更新；否则拒绝（创建路径重名）。
        // 编辑只改 description/content 等，name 不可变（它是主键 / `/` 引用键）。
        if (args.update !== true) {
            throw new PromptStoreError('duplicate-name', `提示词名 ${input.name} 已存在`)
        }
    }

    const scope = argOptionalString(args, 'scope')
    if (scope !== undefined && !(['user', 'project', 'merchant'] as PromptScope[]).includes(scope as PromptScope)) {
        throw new PromptStoreError('invalid-scope', `scope 非法：${scope}`)
    }
    const state = argOptionalString(args, 'state')
    if (state !== undefined && !(['pending', 'approved', 'denied'] as PromptState[]).includes(state as PromptState)) {
        throw new PromptStoreError('invalid-state', `state 非法：${state}`)
    }

    const rec = await store.upsert({
        name: input.name,
        description: input.description,
        content: input.content,
        category: argOptionalString(args, 'category'),
        tags: argOptionalStringArray(args, 'tags'),
        version: argOptionalString(args, 'version') ?? '1.0.0',
        source: 'user',
        scope: (scope as PromptScope | undefined) ?? 'user',
        state: (state as PromptState | undefined) ?? 'approved',
        installedBy: argOptionalString(args, 'installedBy'),
    })
    log().info(`提示词已创建：${rec.name}（state=${rec.state}）`)
    return rec
}

async function dispatch(envelope: RequestEnvelope): Promise<unknown> {
    const key = envelope.method.startsWith(`${CHANNEL}/`) ? envelope.method.slice(`${CHANNEL}/`.length) : envelope.method
    if (key === 'create') return await createPrompt(envelope.args)
    if (key === 'list') {
        const store = promptStore
        if (store === null) throw new Error('[store_unavailable] 提示词存储未就绪')
        return await store.list()
    }
    if (key === 'remove') {
        const store = promptStore
        if (store === null) throw new Error('[store_unavailable] 提示词存储未就绪')
        const name = argString(envelope.args, 'name')
        return await store.remove(name)
    }
    if (key === 'setEnabled') {
        const store = promptStore
        if (store === null) throw new Error('[store_unavailable] 提示词存储未就绪')
        const name = argString(envelope.args, 'name')
        const enabled = argBoolean(envelope.args, 'enabled')
        const rec = await store.getByName(name)
        if (rec === undefined) throw new PromptStoreError('not-found', `提示词不存在：${name}`)
        const next = await store.upsert({ ...rec, enabled })
        log().info(`提示词启用状态已更新：${name} → ${enabled ? '启用' : '禁用'}（/ 目录可见性变化）`)
        return next
    }
    throw new Error(`未知方法：${CHANNEL}/${key}`)
}

// ---------------------------------------------------------------------------
// 插件装配
// ---------------------------------------------------------------------------

/** 装配：开库 → 建表 + DAO → 挂 RPC。 */
export async function apply(ctx: unknown): Promise<void> {
    const c = ctx as {
        webServer?: {
            register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
        }
        connection?: { requestRejection(request: unknown): 401 | 403 | undefined }
    }
    try {
        const dbPath = resolveDbPath()
        mkdirSync(dirname(dbPath), { recursive: true })
        const db = createAppDbAt(dbPath)
        await db.open()
        const created = await ensurePromptSchema(db)
        promptStore = createPromptStore(db)
        log().info(`提示词存储就绪：${dbPath}（${created ? '已建表' : '表已存在'}；channel=${CHANNEL}）`)

        const webServer = c.webServer
        const connection = c.connection
        if (webServer === undefined) {
            log().warn('webServer 不可用，提示词 RPC 未挂载（不影响 DSH 其他能力）', { where: `${WHERE.file}#apply` })
            return
        }
        webServer.register({
            kind: 'prefix',
            path: `/api/${CHANNEL}`,
            handler: async (req: unknown, res: unknown) => {
                const r = req as IncomingMessage
                const s = res as ServerResponse
                if (connection !== undefined) {
                    const rejected = connection.requestRejection(r)
                    if (rejected !== undefined) {
                        s.statusCode = rejected
                        s.end()
                        return
                    }
                }
                const raw = await readBody(r)
                if (raw === null) {
                    s.statusCode = 400
                    s.end()
                    return
                }
                const envelope = parseEnvelope(raw)
                if (envelope === null) {
                    s.statusCode = 400
                    s.end()
                    return
                }
                let result: ResponseEnvelope['result']
                try {
                    result = { ok: true, value: await dispatch(envelope) }
                } catch (error) {
                    const code = error instanceof PromptStoreError ? error.code : 'rpc'
                    result = {
                        ok: false,
                        error: {
                            code,
                            message: error instanceof Error ? error.message : String(error),
                            details: {},
                        },
                    }
                    logCatch(log(), { ...WHERE, fn: `apply.handler.${envelope.method}` }, error, {
                        channel: CHANNEL,
                        code,
                    })
                }
                const body = JSON.stringify({ type: 'server-response', rpcId: envelope.rpcId, result } satisfies ResponseEnvelope)
                s.setHeader('Content-Type', 'application/json; charset=utf-8')
                s.end(body)
            },
        })
        log().debug('提示词创建/管理 RPC 已挂载', { where: `${WHERE.file}#apply`, channel: CHANNEL })
    } catch (error) {
        logCatch(log(), WHERE, error, { channel: CHANNEL })
    }
}
