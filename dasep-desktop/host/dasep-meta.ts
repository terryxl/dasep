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
 *   sessionMeta:  get | setTitle | setPinned | setChatMode | setFormRef | list | autoTitle
 *                 （setChatMode = 会话模式「仅聊天 / 任务」，落 dasep_session_meta.chat_mode；
 *                   get 会顺带把该模式喂进进程内镜像 chat-mode-store，供工具裁剪 / 拦截读）
 *                 （setFormRef = 「本轮是否引用了全域数映表单」，**只喂镜像不落库**；
 *                   业务表四工具与 `dasep:business-forms` 说明段共用这个开关）
 *   messageMeta:  get | listBySession | setTags | setFavorite | setInContext | setVote | setSummary | remove | translate | summarize
 *                 （translate = 借 DSH llm 服务做一次性翻译，不落库；summarize = 生成摘要并落库到 summary 列）
 *                 （sessionMeta/autoTitle = 首个提问 → 压成 10–15 字标题并落库到 user_title；已有标题则不覆盖）
 *
 * 与 DSH 的关系：库文件 = DSH storage-sqlite 的 path（默认 ~/.dasep/dsh/storages/sqlite/main.db）；
 * 我们只建 dasep_ 前缀表，不碰 DSH 的 units / u_* 表与 user_version（DSH openDatabase 用
 * IF NOT EXISTS 建它自己的表，外部表共存安全）。
 */
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ensureDigitalEmployeeSchema, createEmployeeSessionStore } from '../../dasep-modules/dasep-employee/backend/src/db/index.ts'
import { createAppDbAt, ensureMetaSchema, createSessionMetaStore, createMessageMetaStore, readDesktopConfig } from '@dasep-ai/storage'
import { type IEmployeeSessionStore, type EmployeeSession } from '../../dasep-modules/dasep-employee/backend/src/domain/index.ts'
import { type ISessionMetaStore, type IMessageMetaStore, getDefaultLogger, getDbRoot, logCatch, forgetSessionChatMode, forgetSessionFormRef, forgetSessionSkillRefs, normalizeChatMode, setSessionChatMode, setSessionFormRef, applySkillRefTurn, addSessionSkillRef } from '@dasep-ai/common'
import { parseSkillRefFromText } from './dasep-skill-pack-index.ts'

export const name = 'dasep-meta'

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'dasep-desktop/host/dasep-meta.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用：顶层解析会缓存住 console 兜底，且 DSH 侧无 ctx.dasepLogger）。 */
const log = () => getDefaultLogger('dasep-meta')

/** cordis inject 依赖：借 webServer 挂前缀路由 + connection 的鉴权裁决（与 dasep-config 同款）。 */
export const inject = ['webServer', 'connection']

/** 独立 prefix 的 channel。 */
const CHANNEL = 'dasep-meta'

/** 请求体上限（translate 要把消息正文整段带过来，故放宽到 256KB）。 */
const MAX_BODY = 256 * 1024

/** 入参落日志时单个字符串值的上限（正文可达 256KB，整段落盘会撑爆日志）。 */
const MAX_ARG_CHARS = 500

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

/**
 * 从库里的 `extra.skillRefs` 重建「会话级技能激活」内存镜像（宿主启动时执行一次）。
 *
 * 背景：`skill-ref-store` 的激活集是进程内 Map，进程一重启就空；而 `skillToolWhen`
 * 每轮按它判定工具准入。用户还在录制、下一轮只说「继续」时，激活一空 →
 * `openapi_record_stop` 从 wire 消失（2026-11-19 实机：三条「继续」全是 activated: []）。
 *
 * 口径：**只回填、不改数据**。行的 `extra` 解析失败或 `skillRefs` 非数组 → 跳过该行；
 * 空数组代表用户显式关闭过，跳过即可（不回填＝保持空集，与 fail-closed 一致）。
 * 整个过程不阻塞启动（`void` 调用），失败只记日志，不影响其它功能。
 */
async function hydrateSkillRefs(store: ISessionMetaStore): Promise<void> {
    try {
        const rows = await store.list()
        let sessions = 0
        let skills = 0
        for (const row of rows) {
            if (typeof row.extra !== 'string' || row.extra === '') continue
            let parsed: unknown
            try {
                parsed = JSON.parse(row.extra)
            } catch {
                continue
            }
            if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue
            const refs = (parsed as { skillRefs?: unknown }).skillRefs
            if (!Array.isArray(refs) || refs.length === 0) continue
            let added = 0
            for (const id of refs) {
                if (typeof id !== 'string' || id.trim() === '') continue
                addSessionSkillRef(row.session_id, id.trim())
                added += 1
            }
            if (added > 0) {
                sessions += 1
                skills += added
            }
        }
        if (sessions > 0) {
            log().info('技能激活集已从会话元数据回填', {
                ...WHERE,
                fn: 'hydrateSkillRefs',
                fields: { sessions, skills, scanned: rows.length },
            })
        } else {
            log().debug('技能激活集回填：库里没有待恢复的激活记录', {
                ...WHERE,
                fn: 'hydrateSkillRefs',
                fields: { scanned: rows.length },
            })
        }
    } catch (error) {
        logCatch(log(), { ...WHERE, fn: 'hydrateSkillRefs' }, error, {})
    }
}

// ---------------------------------------------------------------------------
// 员工会话标题分流（隔离落地 2026-10-29）
//
// 员工聊天复用了共享 chat-view，其 setTitle/autoTitle 原本会把标题写进 main.db 的
// dasep_session_meta —— 员工数据从此混进「新建任务」的库。分流原则：**写入口单点拦截**，
// 共享前端零改动 —— 下面两个路由函数先查 dasep.db 的员工会话映射，命中 → 标题落
// dasep_employee_session.user_title（main.db 不落行）；未命中 → 走原 main.db 路径。
// ---------------------------------------------------------------------------

/** 员工会话 DAO（dasep.db）；惰性打开一次，失败回落 null（= 全部走 main.db 原路径，行为同旧版）。 */
let employeeSessionStore: IEmployeeSessionStore | null | undefined

async function getEmployeeSessionStore(): Promise<IEmployeeSessionStore | null> {
    if (employeeSessionStore !== undefined) return employeeSessionStore
    try {
        const dbPath = join(getDbRoot(), 'dasep.db')
        mkdirSync(dirname(dbPath), { recursive: true })
        const db = createAppDbAt(dbPath)
        await db.open()
        // 与员工模块后端同款：幂等建表（dasep-meta 的 apply 可能先于员工模块跑，首启也要能落列）
        await ensureDigitalEmployeeSchema(db)
        employeeSessionStore = createEmployeeSessionStore(db)
    } catch (e) {
        logCatch(log(), { ...WHERE, fn: 'getEmployeeSessionStore' }, e, { note: '员工会话 DAO 打开失败，标题回落 main.db 路径' })
        employeeSessionStore = null
    }
    return employeeSessionStore
}

/** 查该会话是否员工会话（读映射；DAO 不可用 → false，回落原路径）。 */
async function findEmployeeSession(sessionId: string): Promise<EmployeeSession | undefined> {
    const store = await getEmployeeSessionStore()
    if (store === null) return undefined
    try {
        return await store.getBySession(sessionId)
    } catch (e) {
        logCatch(log(), { ...WHERE, fn: 'findEmployeeSession' }, e, { note: '员工会话映射查询失败，按非员工处理' })
        return undefined
    }
}

/**
 * 员工分支的「已有标题」读取：dasep.db 映射行的 user_title。
 * 语义与 main.db 侧一致：非空且非占位名才算「已有标题」。
 */
async function employeeExistingTitle(sessionId: string): Promise<string | null> {
    const row = await findEmployeeSession(sessionId)
    const t = row?.userTitle?.trim()
    if (t === undefined || t === null || t === '') return null
    return isPlaceholderTitle(sessionId, t) ? null : t
}

/** 员工分支的标题写入：落 dasep.db；失败不抛（标题丢失无害，别挡聊天主流程）。 */
async function employeeSetTitle(sessionId: string, title: string): Promise<void> {
    const store = await getEmployeeSessionStore()
    if (store === null) return
    try {
        await store.setTitleBySession(sessionId, title)
    } catch (e) {
        logCatch(log(), { ...WHERE, fn: 'employeeSetTitle' }, e, { note: '员工会话标题写入 dasep.db 失败（忽略）' })
    }
}

/**
 * 存量标题搬家（一次性、幂等）：把 main.db 里员工会话的既有 user_title 复制进
 * dasep.db 的员工会话映射。dasep 侧已有标题则跳过（不覆盖用户在 dasep 侧改过的名）。
 * main.db 的旧行只读保留、不再新增。失败静默（下次启动重试，标题丢失无害）。
 */
async function migrateEmployeeTitlesFromMain(): Promise<void> {
    const store = await getEmployeeSessionStore()
    if (store === null || sessionMeta === null) return
    try {
        for (const id of await store.listAllSessionIds()) {
            const mainTitle = (await sessionMeta.get(id))?.user_title?.trim()
            if (mainTitle === undefined || mainTitle === '') continue
            const existing = (await store.getBySession(id))?.userTitle?.trim()
            if (existing !== undefined && existing !== '') continue
            await store.setTitleBySession(id, mainTitle)
        }
    } catch (e) {
        logCatch(log(), { ...WHERE, fn: 'migrateEmployeeTitlesFromMain' }, e, { note: '员工标题存量迁移失败（下次启动重试）' })
    }
}

/**
 * 入参摘要：字符串值超过 {@link MAX_ARG_CHARS} 截断（保留原长度便于判断），其余原样。
 * 只用于日志 fields —— 不影响真实入参。
 */
function briefArgs(args: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(args)) {
        out[key] = typeof value === 'string' && value.length > MAX_ARG_CHARS
            ? `${value.slice(0, MAX_ARG_CHARS)}…(截断，原长 ${String(value.length)} 字)`
            : value
    }
    return out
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
    } catch (error) {
        // 信封不是合法 JSON = 客户端入参问题：落 error 级 + 调用栈，原文截断保留便于复现。
        logCatch(log(), { ...WHERE, fn: 'parseEnvelope' }, error, {
            channel: CHANNEL,
            raw: raw.slice(0, MAX_ARG_CHARS),
            rawLength: raw.length,
        })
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
// LLM（翻译）—— 借 DSH 的 llm 服务做一次性生成：不建会话、不污染上下文
// ---------------------------------------------------------------------------
/** `llm.stream` 的最小形态（DSH GenerateOptions → AsyncIterable<StreamChunk>）。 */
interface LlmLike {
    stream(options: {
        provider: string
        model: string
        system?: string
        messages: readonly unknown[]
        maxTokens?: number
        signal?: AbortSignal
    }): AsyncIterable<unknown>
}

/** 本插件 apply 收到的上下文（只声明用到的面，避免 import cordis / DSH 类型）。 */
interface Ctx {
    get?: (name: string, strict?: boolean) => unknown
    root?: Ctx
    llm?: unknown
    inject?: (deps: readonly string[], callback: (scoped: Ctx) => void) => unknown
    effect(fn: () => () => void, label?: string): void
    webServer: {
        register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
    }
    connection: { requestRejection(request: unknown): 401 | 403 | undefined }
}

/** llm 服务句柄（就绪后填入；未就绪时翻译直接报错）。 */
let llmStream: LlmLike['stream'] | null = null

/**
 * 宽松取 llm 服务（同 dasep-models）：ctx.get → 穿透隔离域 → root → ctx.llm。
 * 全部落空返回 undefined（不是抛错：元数据库功能不该被一个可选的模型调用拖垮）。
 */
function llmService(ctx: Ctx): LlmLike | undefined {
    const reads: (() => unknown)[] = [
        () => ctx.get?.('llm'),
        () => ctx.get?.('llm', false),
        () => ctx.root?.get?.('llm'),
        () => ctx.llm,
    ]
    for (const read of reads) {
        try {
            const value = read()
            if (value !== null && typeof value === 'object'
                && typeof (value as LlmLike).stream === 'function') {
                return value as LlmLike
            }
        } catch {
            // 该策略不可用（未 inject / 跨隔离域）—— 四条递进里的**预期失败**，静默试下一条。
            // 刻意不落日志：第 4 条 `ctx.llm` 直读必抛（ctx 是惰性代理），而前 3 条失败只返回
            // undefined、本来就不记 —— 只给最后一条记带 `error`/`stack` 的日志，会让一次正常的
            // 挂载顺序时序（llm 由 base bundle 提供）在终端与日志里呈现成「启动报错」
            // （同 dasep-models / dasep-session-delete）。
        }
    }
    return undefined
}

/**
 * 「翻译语言」的 code → 英文语言名（提示词真源）。
 *
 * 为什么不在提示词里直接写语言代码：模型对 `ja` 这类代码的把握远不如 `Japanese`，
 * 写代码偶尔会译回英文。UI 侧的另一份（中文名 + 顺序）在
 * `dasep-desktop/src/store/translateLangStore.ts#TRANSLATE_LANGS` —— **加语言必须两处一起加**，
 * 这里缺省会回落 'en'（宁可译成英文，也不要让翻译整个失败）。
 *
 * 配置真源：`~/.dasep/dasep-desktop/config.yml` 的 `translateLang`（设置 · 通用 · 翻译语言）。
 */
const TRANSLATE_LANG_NAMES: Record<string, string> = {
    en: 'English', es: 'Spanish', fr: 'French', de: 'German', ja: 'Japanese',
    ko: 'Korean', ru: 'Russian', pt: 'Portuguese', it: 'Italian', ar: 'Arabic',
    hi: 'Hindi', th: 'Thai', vi: 'Vietnamese', id: 'Indonesian', tr: 'Turkish',
    nl: 'Dutch', pl: 'Polish', uk: 'Ukrainian', fa: 'Persian', he: 'Hebrew',
}

/** 代码默认翻译语言（config.yml 缺键 / 脏值时用）：英语。 */
const DEFAULT_TRANSLATE_LANG = 'en'

/**
 * 把 config.yml 里的 `translateLang` 原始值解析成提示词用的英文语言名。
 * 缺省 / 非法 / 已下线语言 → 英语（{@link DEFAULT_TRANSLATE_LANG}）。
 *
 * 抽成纯函数（导出）是为了能脱离 DSH 直接冒烟：语言表拼错、大小写、脏值都在这层挡住。
 */
export function resolveTranslateTarget(raw: unknown): string {
    const code = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    const name = TRANSLATE_LANG_NAMES[code]
    if (name !== undefined) return name
    if (code !== '' && code !== DEFAULT_TRANSLATE_LANG) {
        // 手改 yml 写了未支持的语言：预期内降级，但要留痕（否则用户会以为设置没生效）。
        log().warn('[dasep-meta] 翻译语言取值不受支持，按英语处理', {
            ...WHERE,
            fn: 'resolveTranslateTarget',
            code,
        })
    }
    return TRANSLATE_LANG_NAMES[DEFAULT_TRANSLATE_LANG]
}

/**
 * 读当前翻译语言（英文语言名）。
 *
 * 每次翻译现读一次 config.yml：翻译是低频的人工动作，几 KB 的文件同步读完全够用；
 * 换来的是「改设置 → 下一次翻译立刻生效」，也不需要和渲染进程的 store 对时序。
 */
function currentTranslateTarget(): string {
    try {
        return resolveTranslateTarget(readDesktopConfig().translateLang)
    } catch (error) {
        // 读配置失败只是降级（回落英语），不该按业务错误记 —— 这是「读路径」上的预期兜底。
        log().warn('[dasep-meta] 读取翻译语言失败，按英语处理', {
            ...WHERE,
            fn: 'currentTranslateTarget',
            error: error instanceof Error ? error.message : String(error),
        })
    }
    return TRANSLATE_LANG_NAMES[DEFAULT_TRANSLATE_LANG]
}

/**
 * 判定源文本是不是中文（决定翻译方向）。
 *
 * **必须在宿主侧判死，不能交给模型**：日语和中文共享汉字，弱模型面对
 * 「If it is mainly Chinese…」这类条件式指令会把日语判成中文（2026-10-17 实测：
 * 日语消息被译成了设置的语言而不是中文）。字符脚本判定是确定性的：
 *
 * 优先级：假名（かな/カナ）→ 日语；谚文 → 韩语；剩下含汉字 → 中文；都没有 → 外语。
 * 已知误差：通篇汉字、无假名的日语（古文/正式文体）会被当作中文 —— 罕见，
 * 用这点误差换「方向永远由宿主决定、模型只执行」的确定性，值得。
 *
 * 导出纯函数：同 resolveTranslateTarget，方便脱离 DSH 冒烟。
 */
export function isChineseSource(text: string): boolean {
    // 假名（平假名 U+3040–309F / 片假名 U+30A0–30FF 及其扩展）：出现即日语。
    if (/[\u3040-\u30ff\u31f0-\u31ff]/.test(text)) return false
    // 谚文（Hangul 音节 + 初声组合）：出现即韩语。
    if (/[\uac00-\ud7af\u1100-\u11ff]/.test(text)) return false
    // 汉字（CJK 统一表意 + 扩展 A）：走到这里说明没有假名/谚文 → 中文。
    if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(text)) return true
    // 拉丁 / 西里尔 / 阿拉伯文等：一律按外语 → 译成中文。
    return false
}

/**
 * 翻译指令：**单向**，目标语言由宿主判定后直接给定（见 {@link isChineseSource}），
 * 模型不再做任何「源语言是什么」的判断 —— 判断权收走，模型只管译。
 * 只出译文，代码原样保留。
 */
export function buildTranslateSystem(target: string): string {
    return [
        'You are a translation engine.',
        `Translate the ENTIRE input text into ${target}.`,
        'The target language is fixed — never output in any other language.',
        'Keep Markdown structure, code blocks and inline code exactly as-is (never translate code).',
        'Output ONLY the translation — no quotes, no explanations, no extra headings.',
    ].join(' ')
}

/**
 * 消费一次流式生成，收齐 text-delta。what = 用于报错的产物名。
 *
 * opts.allowTruncated：终止原因为 `max-tokens`（推理模型把预算耗在 reasoning 上时的典型终态）
 * 但已经拿到正文时，不抛错、直接返回这份截断文本 —— 供标题这类「有总比没有好」的产物使用。
 */
async function collectText(
    stream: AsyncIterable<unknown>,
    what = '文本',
    opts: { allowTruncated?: boolean } = {},
): Promise<string> {
    let out = ''
    let reasonKind: string | undefined
    for await (const chunk of stream) {
        if (chunk === null || typeof chunk !== 'object') continue
        const c = chunk as { type?: unknown; text?: unknown; reason?: { kind?: unknown } }
        if (c.type === 'text-delta' && typeof c.text === 'string') out += c.text
        else if (c.type === 'finish') reasonKind = typeof c.reason?.kind === 'string' ? c.reason.kind : undefined
    }
    const text = out.trim()
    const truncated = reasonKind === 'max-tokens' && text !== ''
    if (reasonKind !== undefined && reasonKind !== 'stop' && !(opts.allowTruncated === true && truncated)) {
        throw new Error(`${what}失败（模型终止原因：${reasonKind}）`)
    }
    if (text === '') throw new Error(`模型没有返回${what}`)
    return text
}

/** 翻译一段文本：一次性调模型，返回译文（不落库）。 */
async function translateText(args: Record<string, unknown>): Promise<{ text: string }> {
    const text = argString(args, 'text')
    const provider = argString(args, 'provider')
    const model = argString(args, 'model')
    if (text.trim() === '') throw new Error('没有可翻译的内容')
    if (llmStream === null) throw new Error('LLM 服务尚未就绪，请稍后重试')
    // 方向宿主判死：中文 → 设置里的外语；其它任何语言（含日语/韩语）→ 简体中文。
    // 模型只拿一个单向指令，不做源语言判断（判断权收走的原因见 isChineseSource 注释）。
    const chinese = isChineseSource(text)
    const target = chinese ? currentTranslateTarget() : 'Simplified Chinese'
    // info 级（不是 debug）：debug 不落 app.log，而「译成哪门语言」是排查第一字段。
    log().info('[dasep-meta] 翻译', {
        ...WHERE,
        fn: 'translateText',
        source: chinese ? 'zh' : 'other',
        target,
        chars: text.length,
    })
    const stream = llmStream({
        provider,
        model,
        system: buildTranslateSystem(target),
        messages: [{ role: 'user', content: [{ type: 'text', text }] }],
        maxTokens: 4096,
        signal: AbortSignal.timeout(120_000),
    })
    return { text: await collectText(stream, '译文') }
}

/** 摘要指令：把一段内容压成 3 句以内的中文要点。 */
const SUMMARY_SYSTEM = [
    'You are a summarization engine.',
    'Summarize the user-provided content into at most 3 concise sentences in Simplified Chinese.',
    'Capture the key points and conclusions faithfully; do not invent facts.',
    'Output ONLY the summary — no preamble, no headings, no quotes.',
].join(' ')

/**
 * 生成一条消息的摘要：
 *  1) 先读库——summary 已有且未 force → 直接返回（省一次模型调用）；
 *  2) 否则调模型生成，落库到 dasep_message_meta.summary，返回 { text, cached:false }。
 */
async function summarizeText(args: Record<string, unknown>): Promise<{ text: string; cached: boolean }> {
    if (!messageMeta) throw new Error('消息元数据 DAO 未初始化')
    const store = messageMeta
    const sessionId = argString(args, 'sessionId')
    const messageId = argString(args, 'messageId')
    if (args.force !== true) {
        const row = await store.get(sessionId, messageId)
        const cached = typeof row?.summary === 'string' ? row.summary.trim() : ''
        if (cached !== '') return { text: cached, cached: true }
    }
    const text = argString(args, 'text')
    const provider = argString(args, 'provider')
    const model = argString(args, 'model')
    if (text.trim() === '') throw new Error('没有可摘要的内容')
    if (llmStream === null) throw new Error('LLM 服务尚未就绪，请稍后重试')
    const stream = llmStream({
        provider,
        model,
        system: SUMMARY_SYSTEM,
        messages: [{ role: 'user', content: [{ type: 'text', text }] }],
        maxTokens: 1024,
        signal: AbortSignal.timeout(120_000),
    })
    const summary = await collectText(stream, '摘要')
    await store.setSummary(sessionId, messageId, summary)
    return { text: summary, cached: false }
}

/** 标题指令：把用户的第一句提问压成 10–15 字的名词短语标题（只出标题、绝不回答问题）。 */
const TITLE_SYSTEM = [
    'You are a titling engine.',
    'Compress the user-provided question into a topic title in Simplified Chinese, 10 to 15 characters long.',
    'Use a noun phrase that captures the topic; never answer the question.',
    'Output ONLY the title on a single line — no punctuation, no quotes, no markdown, no prefixes like "标题：".',
    'Reply with the title directly; do not write out any reasoning, analysis or explanation.',
].join(' ')

/** 清洗模型返回的标题：去包裹符号与「标题：」前缀、压掉换行、去结尾标点，并按「字」限长。 */
function cleanTitle(raw: string, maxChars = 20): string {
    let t = raw.replace(/\r?\n+/g, ' ').trim()
    t = t.replace(/^(标题|题目|title)\s*[:：]\s*/i, '')
    // 去掉成对包裹符号（引号 / 书名号 / 括号）
    t = t.replace(/^["'“”‘’《〈【\[（(]+/, '').replace(/["'“”‘’》〉】\]）)]+$/, '')
    t = t.replace(/[。！？!?.,，、；;：:]+$/, '')
    t = t.replace(/\s+/g, ' ').trim()
    return [...t].slice(0, maxChars).join('')
}

/**
 * 是否是「占位显示名」—— 未命名会话的前端回退显示值（`会话 <id 短片段>` / `新会话`）。
 *
 * 占位名不是真标题：若它被落库（改名路径的历史脏数据），不能让 `autoTitle` 把它判成
 * 「已有标题」而永远走 cached 分支 —— 否则该会话的自动标题永久失效。
 * ⚠️ 规则须与前端 `dasep-desktop/src/store/sessionTitle.ts#isPlaceholderTitle` 完全一致。
 */
function isPlaceholderTitle(sessionId: string, title: string): boolean {
    const t = title.trim()
    return t === '新会话' || t === `会话 ${sessionId.slice(0, 8)}`
}

/**
 * 「首个提问 → 会话标题」：一次性调模型生成 10–15 字标题，并落库到 session_meta.user_title。
 *
 * 与「消息摘要」**共用同一条管线**（`llmStream` + `collectText` + 同一 dasep-meta RPC 通道），
 * 但工序不同：摘要提示词是「3 句以内要点」、落 message_meta.summary（按消息、带缓存）；
 * 标题提示词是「10–15 字名词短语」、落 session_meta.user_title（按会话、等同手动改名，
 * 侧栏与聊天页标题栏立刻可见）。
 *
 * 幂等：库里已有非空标题（用户改过名 / 早先已生成）→ 不调模型、不改写，直接返回 cached=true。
 * 长度分档（<10 字直接用原提问）在前端判断，能省一次模型调用就不调。
 */
async function autoTitle(args: Record<string, unknown>): Promise<{ title: string; cached: boolean }> {
    if (!sessionMeta) throw new Error('会话元数据 DAO 未初始化')
    const store = sessionMeta
    const sessionId = argString(args, 'sessionId')
    // 员工分支（隔离落地）：标题读/写全走 dasep.db 的员工会话映射，main.db 不落行。
    // 语义与 main.db 侧完全一致（幂等：已有非空标题 → cached；生成 → 写入）。
    const empRow = await findEmployeeSession(sessionId)
    if (empRow !== undefined) {
        const existing = await employeeExistingTitle(sessionId)
        if (existing !== null) return { title: existing, cached: true }
        const title = await generateTitle(args)
        await employeeSetTitle(sessionId, title)
        return { title, cached: false }
    }
    const existing = (await store.get(sessionId))?.user_title
    // 已有非空标题 → 直接 cached（不调模型、不改写）。占位显示名除外：它只是「没标题」的
    // 回退显示值，历史脏数据里可能被误落库，不能让它把自动标题永久挡在 cached 分支上。
    if (typeof existing === 'string' && existing.trim() !== '' && !isPlaceholderTitle(sessionId, existing)) {
        return { title: existing.trim(), cached: true }
    }
    const title = await generateTitle(args)
    await store.setTitle(sessionId, title)
    return { title, cached: false }
}

/** autoTitle 的标题生成段（员工/非员工共用）：调模型压成 10–15 字名词短语。 */
async function generateTitle(args: Record<string, unknown>): Promise<string> {
    const text = argString(args, 'text')
    const provider = argString(args, 'provider')
    const model = argString(args, 'model')
    if (text.trim() === '') throw new Error('没有可生成标题的内容')
    if (llmStream === null) throw new Error('LLM 服务尚未就绪，请稍后重试')
    const stream = llmStream({
        provider,
        model,
        system: TITLE_SYSTEM,
        messages: [{ role: 'user', content: [{ type: 'text', text }] }],
        // 推理模型（如 intern-s1）的 reasoning 与正文共用这份预算 —— 给小了会在思考阶段
        // 就被 max-tokens 掐断、正文一个字都没有。标题很短，给足预算只是上限、不是目标。
        maxTokens: 4096,
        signal: AbortSignal.timeout(60_000),
    })
    // 真被截断时也用已拿到的正文（cleanTitle 会再限长）——好过整条退回「前 15 字」。
    const title = cleanTitle(await collectText(stream, '标题', { allowTruncated: true }))
    if (title === '') throw new Error('模型没有返回有效的标题')
    return title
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
            case 'get': {
                const sessionId = argString(args, 'sessionId')
                const row = await s.get(sessionId)
                // 读库顺带喂进程内模式镜像（dasep-common#chat-mode-store）：前端每次进会话都会调
                // `get`，这一步保证「一进来就设置好」——工具裁剪 / 拦截在 DSH 侧无需再查库。
                const mode = normalizeChatMode(row?.chat_mode)
                setSessionChatMode(sessionId, mode)
                return row
            }
            case 'setChatMode': {
                const sessionId = argString(args, 'sessionId')
                const mode = normalizeChatMode(args.mode)
                const row = await s.setChatMode(sessionId, mode)
                // 落库 + 喂镜像，两件事必须一起（镜像不更新 = 下一轮工具集不跟着变）。
                setSessionChatMode(sessionId, mode)
                log().info('会话模式已切换', {
                    ...WHERE,
                    fn: 'sessionMeta/setChatMode',
                    fields: { sessionId, mode },
                })
                return row
            }
            // 对话级「工作空间」：落 dasep_session_meta.workspace（null=清除 → 走默认）。
            // 只影响本会话，不写 config.yml 的 defaultWorkspace。
            case 'setWorkspace': {
                const sessionId = argString(args, 'sessionId')
                const workspace = args.workspace === null ? null : argString(args, 'workspace')
                const row = await s.setWorkspace(sessionId, workspace)
                log().info('对话级工作空间已保存', {
                    ...WHERE,
                    fn: 'sessionMeta/setWorkspace',
                    fields: { sessionId, workspace: workspace ?? null },
                })
                return row
            }
            // 对话级「权限」：落 dasep_session_meta.permission（null=清除 → 走默认）。
            case 'setPermission': {
                const sessionId = argString(args, 'sessionId')
                const permission = args.permission === null ? null : argString(args, 'permission')
                const row = await s.setPermission(sessionId, permission)
                log().info('对话级权限已保存', {
                    ...WHERE,
                    fn: 'sessionMeta/setPermission',
                    fields: { sessionId, permission: permission ?? null },
                })
                return row
            }
            // 对话级「模型」：落 dasep_session_meta.model（ModelSelection JSON；null=清除 → 走默认）。
            case 'setModel': {
                const sessionId = argString(args, 'sessionId')
                const model = args.model === null ? null : argString(args, 'model')
                const row = await s.setModel(sessionId, model)
                log().info('对话级模型已保存', {
                    ...WHERE,
                    fn: 'sessionMeta/setModel',
                    fields: { sessionId, model: model ?? null },
                })
                return row
            }
            /**
             * 「本轮异常收尾原因」——落 `dasep_session_meta.extra.abortReasons`。
             *
             * 为什么落库：localStorage 在 1420 dev / 18818 DSH / Tauri 壳是三个 origin，
             * 各存一份，网页版看不到桌面版记的停止原因（2026-11-18 用户实报）。落会话元数据
             * 后桌面 / 网页 / 刷新 / 换机一致，也不需要按时间窗口去猜是哪一轮。
             */
            case 'recordAbortReason': {
                const sessionId = argString(args, 'sessionId')
                const reason = argString(args, 'reason')
                const atMs = typeof args.atMs === 'number' && Number.isFinite(args.atMs) ? args.atMs : Date.now()
                const turnSeq = typeof args.turnSeq === 'number' && Number.isFinite(args.turnSeq) ? args.turnSeq : undefined
                const row = await s.recordAbortReason(sessionId, { reason, atMs, ...(turnSeq !== undefined ? { turnSeq } : {}) })
                log().info('中断原因已落库', {
                    ...WHERE,
                    fn: 'sessionMeta/recordAbortReason',
                    fields: { sessionId, turnSeq: turnSeq ?? null, reason },
                })
                return row
            }
            /**
             * 「本轮是否引用了全域数映表单」——**只写进程内镜像、不落库**。
             *
             * 这是**每轮**的状态（不是会话持久属性）：前端在 `submit` 里按本轮真正要发的
             * 文本算一次，prompt 之前写进来；工具面（assemble 裁 wire tools）与提示面
             * （`dasep:business-forms` 说明段）都读同一份镜像。
             *
             * 不落库的理由：它是「这条消息里有没有 `<mcp>` 块」的派生值，重放历史消息即可
             * 重新算出；落库反而会引入「库里的值与本轮消息不一致」的第三真源。
             */
            case 'setFormRef': {
                const sessionId = argString(args, 'sessionId')
                const active = args.active === true
                setSessionFormRef(sessionId, active)
                log().info('业务表单引用状态已更新', {
                    ...WHERE,
                    fn: 'sessionMeta/setFormRef',
                    fields: { sessionId, active },
                })
                return { sessionId, active }
            }
            /**
             * 「用户手动启用技能」写进会话激活集（进程内镜像，不入库）。
             *
             * ★ 2026-11-18 用户选定「粘性激活」口径：**不再每轮无条件 reset**。
             *   旧行为是每条消息先清空再看本轮文本，于是「录制到一半下一轮没敲 `/`」时
             *   `openapi_record_stop` 直接从 wire 消失 —— 用户还在录却停不下来；紧接着的
             *   `openapi_build_spec` 也被准入拒绝（16:20 那次实机事故）。
             *   现在的语义：显式启用一次 → 本会话内保持，直到
             *     ① 文本命中 {@link isSkillCancelText}（`/关闭技能` 等）或 `clear: true`；
             *     ② 会话删除（`forgetSessionSkillRefs`）；③ 进程重启（内存即失）。
             *   放宽的只是「工具可见性」：每次真实调用仍走宿主逐次审批，写权限没变。
             *
             * 与 setFormRef 同款时序：前端在 `prompt()` 之前写进来，本轮 `tools.resolve`
             * 准入阶段实时读这份镜像。
             */
            case 'setSkillRef': {
                const sessionId = argString(args, 'sessionId')
                // 全部判定收在 common 的 applySkillRefTurn（粘性激活的唯一实现，可单测）：
                // 关闭命令 → 清空；本轮有 `/<skill>` → 追加；都没有 → 保持上一次激活。
                const result = applySkillRefTurn(sessionId, {
                    skillId: typeof args.skillId === 'string' ? args.skillId : '',
                    text: typeof args.text === 'string' ? args.text : '',
                    clear: args.clear === true,
                    resolveFromText: (text) => parseSkillRefFromText(text) ?? undefined,
                })
                // ★ 2026-11-19：激活集落库（`extra.skillRefs`）。此前只活在内存 Map，
                //   宿主一重启就空 —— 用户还在录、下一轮「继续」不带 `/技能` 时
                //   `openapi_record_{start,stop}` 直接从 wire 消失。落库后由
                //   {@link hydrateSkillRefs} 在启动时装载回来。
                //   写失败不阻断本轮：内存镜像已经更新，工具可见性按内存走；只在日志里喊。
                if (sessionMeta !== null) {
                    try {
                        await sessionMeta.recordSkillRefs(sessionId, result.activated)
                    } catch (error) {
                        logCatch(log(), { ...WHERE, fn: 'sessionMeta/setSkillRef#persist' }, error, {
                            sessionId,
                            activated: result.activated,
                        })
                    }
                }
                log().info('技能引用状态已更新（会话级粘性）', {
                    ...WHERE,
                    fn: 'sessionMeta/setSkillRef',
                    fields: { sessionId, skillId: result.skillId, cancel: result.cancel, activated: result.activated },
                })
                return { sessionId, ...result }
            }
            case 'setTitle': {
                const title = args.userTitle
                const sessionId = argString(args, 'sessionId')
                // 员工分支（隔离落地）：标题写 dasep.db 的员工会话映射，main.db 不落行。
                // null（清标题）对员工会话是无害 no-op；未命中映射 → 走原 main.db 路径。
                if (await findEmployeeSession(sessionId) !== undefined) {
                    if (typeof title === 'string') await employeeSetTitle(sessionId, argString({ userTitle: title }, 'userTitle'))
                    return undefined
                }
                return s.setTitle(sessionId, title === null ? null : argString({ userTitle: title }, 'userTitle'))
            }
            case 'setPinned':
                return s.setPinned(argString(args, 'sessionId'), !!args.pinned)
            case 'list':
                return s.list(args.pinnedOnly ? { pinnedOnly: !!args.pinnedOnly } : undefined)
            case 'autoTitle':
                // 首个提问 → 会话标题：与消息摘要共用 llm 管线，但落 user_title（会话级、等同手动改名）。
                return autoTitle(args)
            case 'remove':
                await s.remove(argString(args, 'sessionId'))
                // 模式镜像同步清掉（会话真删除；归档不调这里，撤销归档后模式仍在）。
                forgetSessionChatMode(argString(args, 'sessionId'))
                forgetSessionFormRef(argString(args, 'sessionId'))
                forgetSessionSkillRefs(argString(args, 'sessionId'))
                return undefined
            default:
                throw new Error(`未知会话元数据方法：${fn}`)
        }
    }

    if (storeName === 'messageMeta') {
        // 翻译不落库、与 DAO 无关：先处理（不需要 sessionId/messageId，也不该被 DAO 未就绪拖累）
        if (fn === 'translate') return translateText(args)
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
            case 'summarize':
                return summarizeText(args)
            case 'setSummary': {
                const summary = args.summary
                return m.setSummary(sessionId, argString(args, 'messageId'), summary === null ? null : argString({ summary }, 'summary'))
            }
            case 'setHidden':
                // 「重新生成」的软替换：旧轮（user + ai）视图隐藏，DSH 事件不删。
                return m.setHidden(sessionId, argString(args, 'messageId'), !!args.hidden)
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
    const c = ctx as Ctx

    // 1) 初始化元数据库 + DAO
    const dbPath = resolveDbPath()
    mkdirSync(dirname(dbPath), { recursive: true })
    const db = createAppDbAt(dbPath)
    await db.open()
    const created = await ensureMetaSchema(db)
    sessionMeta = createSessionMetaStore(db)
    messageMeta = createMessageMetaStore(db)
    log().debug(`元数据库就绪：${dbPath}（${created ? '已建表' : '表已存在，跳过'}）`, { where: `${WHERE.file}#apply()`, dbPath, created })

    // 1.5) 技能激活集回填：从 `extra.skillRefs` 重建内存镜像。
    //      不做的话，宿主每次重启都把「用户已激活的技能」清空，工具随之从 wire 消失
    //      （2026-11-19 事故：三条「继续」都写成 activated: []，模型只能拿 web_fetch 打转）。
    //      这里 await 而不是 void：`tools.resolve` 在第一轮就会读这份镜像，必须靠前完成。
    await hydrateSkillRefs(sessionMeta)

    // 存量标题搬家（一次性、幂等）：员工会话的旧标题若躺在 main.db 的 dasep_session_meta，
    // 搬进 dasep.db 的员工会话映射（dasep 侧已有标题则跳过）。此后员工会话的标题只写 dasep.db，
    // main.db 里的旧行成为只读历史（不再新增，无害保留）。
    void migrateEmployeeTitlesFromMain()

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
                        // 方法执行失败：落 error 级 + 调用栈，带上方法名 / rpcId / 入参摘要（正文已截断）。
                        logCatch(log(), { ...WHERE, fn: `apply.handler.${envelope.method}` }, error, {
                            channel: CHANNEL,
                            method: envelope.method,
                            rpcId: envelope.rpcId,
                            args: briefArgs(envelope.args),
                        })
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

    // 3) 解析 llm 服务（供「翻译」用）：先当场试（多数情况已就绪），没成就 ctx.inject 等它就绪。
    //    刻意**不**写进模块级 inject —— 那会让整个插件（含元数据库初始化）卡在等 llm。
    const adoptLlm = (scoped: Ctx): boolean => {
        const llm = llmService(scoped)
        if (llm === undefined) return false
        llmStream = llm.stream.bind(llm)
        log().debug('llm 服务就绪：翻译可用', { where: `${WHERE.file}#adoptLlm()` })
        return true
    }
    if (!adoptLlm(c) && typeof c.inject === 'function') {
        try {
            c.inject(['llm'], (scoped) => { adoptLlm(scoped) })
            log().debug('llm 尚未就绪，已排入 inject 等待（翻译在就绪后可用）', { where: `${WHERE.file}#apply()` })
        } catch (error) {
            // 排不进等待队列 = 翻译将永久不可用：落 error 级 + 调用栈。
            logCatch(log(), { ...WHERE, fn: 'apply.inject' }, error, { deps: ['llm'], channel: CHANNEL })
        }
    }
}
