/**
 * dasep-cloud —— 云链接状态**只读桥**：`/api/dasep-cloud/*`（channel=`dasep-cloud`，方法 `status`）。
 *
 * ## 为什么需要一次「跨进程读文件」
 *
 * 真源在**另一个进程**：`dasep-host`（`host/bin/start-host.ts`）持有登录态
 * （`dasep-common` 的 `setSession`）与全局 HTTP 客户端（`DasepHttpClient.setGlobal`），
 * 判据收口在 `dasep-common/src/session/cloud-link.ts#getCloudLink()`。
 * 本插件跑在 **DSH 进程**，读不到那边的内存，所以由 dasep-host 周期把判定结果写成
 * 一份只读快照（`host/cloud-link.ts` → `<~>/.dasep/storage/cloud-link.json`），
 * 这里读它并**按 TTL 判新鲜度**。
 *
 * ## 三条铁律（改之前先读）
 *
 * 1. **快照不是真源**：文件里写「connected」不等于现在还连着。`now - at > TTL`
 *    ⇒ 一律判未连云（dasep-host 可能已崩 / 正在重启），**不信任陈旧内容**。
 * 2. **本桥不做任何判定**：不读 `config/app.json`（配了地址 ≠ 已登录）、不探活 SaaS
 *    （探得通 ≠ 已登录）。只搬运 + 判过期，判定逻辑一处都不复制。
 * 3. **轮询路径的日志必须限频**：前端十几秒一拍，文件不存在是常态（比如 DSH 先起、
 *    dasep-host 后起）—— 用 {@link warnThrottled} 限流，否则 app.log 会被刷爆。
 *
 * ## 返回（`status`）
 *
 * `{ state, baseUrl, merchantId?, companyName?, userName?, wsState?, at, ageMs, reason }`
 *  - `state`：`connected` / `disconnected` / `unconfigured`（词面与 dasep-common 的三态一致）；
 *  - `reason`：`ok`（新鲜）/ `missing`（文件不存在）/ `stale`（过期）/ `invalid`（坏文件），
 *    供排查用；**UI 只看 `state`**，四种「非 ok」一律显示未连云。
 *
 * 信封装配复用 `host/task-center/http.ts`（那是通用信封工具，见其文件头）。
 * 鉴权与 dasep-config 同款：我们的 `/api/dasep-cloud` 前缀比官方 `/api` 长，
 * webServer 按最长前缀匹配，官方带鉴权的路由不会命中我们 → 自己调 `requestRejection`。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { errText, getDefaultLogger, logCatch, type CloudLinkState } from '@dasep-ai/common'
import { parseEnvelope, readBody, respond, respondError } from './task-center/http.ts'

export const name = 'dasep-cloud'

/**
 * cordis `inject` 依赖名（vendor 官方注册名，不可改）：借 `webServer` 挂前缀路由、
 * 借 `connection` 做鉴权裁决（本桥不读 DSH 的数据服务）。
 */
export const inject = ['webServer', 'connection']

/** 独立 prefix 的 channel。 */
const CHANNEL = 'dasep-cloud'

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'dasep-desktop/host/dasep-cloud.ts', fn: 'apply' }

/** 进程级默认 logger（⚠️ 惰性取用：DSH 侧 `ctx.dasepLogger` 从未被 provide，直读会抛）。 */
const log = () => getDefaultLogger('dasep-cloud')

/** 快照保鲜窗口（ms）：默认 30s = 写侧周期（10s）的 3 倍，给 GC / 忙时抖动留余量。 */
const DEFAULT_TTL_MS = 30_000

/** 限频窗口（ms）：同一类失败最多这么久记一条。 */
const WARN_WINDOW_MS = 60_000

/** 最近一次告警（内容 + 时刻），用于 {@link warnThrottled} 限流。 */
let lastWarn = { at: 0, text: '' }

/**
 * 取「给日志看的」错误文本：**只要 message，不要 stack**。
 *
 * 本桥的失败全是**预期内降级**（ENOENT / JSON 语法错 / 字段不合法），
 * 带上调用栈只会把 app.log 撑长——栈顶永远指向本文件的 readFileSync，
 * 没有排查价值。真异常（readStatus 之外的）走 logCatch，那里才需要 stack。
 */
function briefError(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}

/**
 * 限频告警：**内容变了立刻记**（新问题要能看见），内容没变则 60s 内只记第一条。
 * 轮询路径专用 —— 文件不存在 / 坏掉是常态，不能一拍一条。
 */
function warnThrottled(message: string, fields: Record<string, unknown>): void {
    const now = Date.now()
    if (message === lastWarn.text && now - lastWarn.at < WARN_WINDOW_MS) return
    lastWarn = { at: now, text: message }
    log().warn(message, { where: `${WHERE.file}#readStatus()`, ...fields })
}

/** 公告板文件路径（env `DASEP_CLOUD_LINK_FILE` 可覆盖，需与写侧同一口径）。 */
function snapshotPath(): string {
    const fromEnv = process.env.DASEP_CLOUD_LINK_FILE?.trim()
    if (fromEnv) return fromEnv
    return join(homedir(), '.dasep', 'storage', 'cloud-link.json')
}

/** TTL（env `DASEP_CLOUD_LINK_TTL_MS` 可覆盖；非法值回落默认，不抛）。 */
function ttlMs(): number {
    const raw = Number(process.env.DASEP_CLOUD_LINK_TTL_MS)
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TTL_MS
}

/** 本桥返回给前端的视图（契约见 `src/services/types.ts` 的 CloudLinkStatus）。 */
interface CloudLinkView {
    state: CloudLinkState
    baseUrl: string
    merchantId?: string
    companyName?: string
    userName?: string
    wsState?: string
    /** 快照采样时刻；无文件 / 坏文件为 null。 */
    at: number | null
    /** 快照年龄（ms）；无文件为 null。 */
    ageMs: number | null
    reason: 'ok' | 'missing' | 'stale' | 'invalid'
}

/** 「未连云」视图的统一构造（少一处手抄就少一处漏字段）。 */
function disconnected(reason: CloudLinkView['reason'], extra: Partial<CloudLinkView> = {}): CloudLinkView {
    return { state: 'disconnected', baseUrl: '', at: null, ageMs: null, reason, ...extra }
}

/** 校验快照文件内容是否可用的形态（不看内容对不对，只看字段齐不齐）。 */
function isSnapshotShape(value: unknown): value is {
    state: CloudLinkState
    baseUrl: string
    at: number
} & Record<string, unknown> {
    if (value === null || typeof value !== 'object') return false
    const v = value as Record<string, unknown>
    if (v.state !== 'connected' && v.state !== 'disconnected' && v.state !== 'unconfigured') return false
    return typeof v.at === 'number' && Number.isFinite(v.at)
}

/**
 * 读快照 + 判新鲜度。**任何异常都不抛**（前端要的是「未连云」，不是 500）。
 */
function readStatus(): CloudLinkView {
    const path = snapshotPath()
    let raw: string
    try {
        raw = readFileSync(path, 'utf8')
    } catch (error) {
        // 文件不存在 = 常态（dasep-host 尚未起 / 未写过）→ 限频 warn，不当故障。
        warnThrottled('云链接快照不可读，按未连云处理', { path, error: briefError(error) })
        return disconnected('missing')
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch (error) {
        warnThrottled('云链接快照不是合法 JSON，按未连云处理', { path, error: briefError(error) })
        return disconnected('invalid')
    }
    if (!isSnapshotShape(parsed)) {
        warnThrottled('云链接快照字段不合法，按未连云处理', { path, preview: raw.slice(0, 200) })
        return disconnected('invalid')
    }
    const snapshot = parsed
    const now = Date.now()
    const ageMs = now - snapshot.at
    const carried: Partial<CloudLinkView> = {
        baseUrl: typeof snapshot.baseUrl === 'string' ? snapshot.baseUrl : '',
        ...(typeof snapshot.merchantId === 'string' ? { merchantId: snapshot.merchantId } : {}),
        ...(typeof snapshot.companyName === 'string' ? { companyName: snapshot.companyName } : {}),
        ...(typeof snapshot.userName === 'string' ? { userName: snapshot.userName } : {}),
        ...(typeof snapshot.wsState === 'string' ? { wsState: snapshot.wsState } : {}),
        at: snapshot.at,
        ageMs,
    }
    if (ageMs > ttlMs()) {
        // 写侧停了（dsh-host 可能已挂 / 正在重启）→ 一律未连云，但把原 state 留在日志里便于定位。
        warnThrottled('云链接快照已过期（写侧可能已停），按未连云处理', {
            path,
            ageMs,
            ttlMs: ttlMs(),
            lastState: snapshot.state,
        })
        return disconnected('stale', carried)
    }
    // 新鲜：原样透传写侧的判定（本桥不做二次判定）。
    return { state: snapshot.state, reason: 'ok', ...carried } as CloudLinkView
}

/** 装配：挂 `/api/dasep-cloud` 前缀路由。 */
export function apply(ctx: unknown): void {
    const c = ctx as {
        effect(fn: () => () => void, label?: string): void
        webServer: {
            register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
        }
        connection: {
            /** 鉴权裁决：403 = Host/Origin 栅栏拒绝；401 = 无有效浏览器 cookie；undefined = 放行。 */
            requestRejection(request: unknown): 401 | 403 | undefined
        }
    }
    const dasepConnection = c.connection
    log().debug(`云链接快照：${snapshotPath()}（TTL ${ttlMs()}ms）`)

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
                if (key === 'status') {
                    respond(s, { type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value: readStatus() } })
                    return
                }
                respondError(s, envelope.rpcId, 'UNKNOWN_METHOD', `未知方法：${CHANNEL}/${key}`)
            } catch (error) {
                // 走到这里说明是真异常（readStatus 自己已兜底）——落 error 级 + 调用栈。
                logCatch(log(), { ...WHERE, fn: `apply.handler.${key}` }, error, {
                    channel: CHANNEL,
                    rpcId: envelope.rpcId,
                    path: snapshotPath(),
                })
                respondError(s, envelope.rpcId, 'DASEP_CLOUD_ERROR', errText(error).slice(0, 800))
            }
        },
    }), 'dasep-cloud: /api/dasep-cloud/* 云链接状态（只读）')
}
