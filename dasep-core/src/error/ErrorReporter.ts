/**
 * 运行时错误收口（dasep-core / error）——`ErrorReporter`。
 *
 * host 装配后作为 `ILogger` 的 `onError` 钩子注入（hostLogger + 每个插件的
 * `createPluginLogger`），在**唯一收口点**（`logger.error(...)`）做两件事：
 *
 * 1. **分级上抛 UI**（限频去重 + 脱敏）：`kind:'system.error'`（channel system）；
 *    同一 scope+message 在 {@link UI_DEDUP_MS} 内只抛一次；`fields.ui === false` 可
 *    显式抑制（后台可恢复错误不上抛，只记日志 + 上云）。
 * 2. **批量上报云端**（落盘缓冲 + 去重）：错误先落 `~/.dasep/log/error.json`
 *   （`IErrorBufferStore`，storage 实现），**满 {@link DEFAULT_MAX_BATCH} 条或距上次
 *   ≥ {@link DEFAULT_UPLOAD_INTERVAL_MS} 触发一次批量上传**（`DasepLogUploadSdk.uploadErrors`，
 *   一次 POST）；**上传成功后清空缓冲**；失败保留等下次触发。断网时自然积压在缓冲，
 *   联网后（订阅 onOnline）或下次触发补发。
 *
 * 脱敏（`sanitizeErrorText` / `sanitizeFields`）在**收口处统一做**：token / DEK / 模型明文
 * Key / requestMacKey / mac 签名 / 敏感路径绝不上 UI、绝不出本机。上报自身失败只记内部日志
 * （不过 onError 递归），不阻塞、不重抛。
 */
import type {
    DasepErrorReporter,
    DasepLogUploadSdk,
    ErrorReportDto,
    IErrorBufferStore,
    ILogger,
    ILoggerErrorEvent,
    RequestIdentity,
    UiMessageDto,
} from 'dasep-common'
import {
    UI_KIND,
    UI_CHANNELS,
    sanitizeErrorText,
    sanitizeFields,
    DEFAULT_MAX_BATCH,
    DEFAULT_UPLOAD_INTERVAL_MS,
} from 'dasep-common'

export interface ErrorReporterOptions {
    /** 上抛 UI（host 接 `ctx.dasepUi.push`；未装配判空跳过）。 */
    pushUi?: (dto: UiMessageDto) => void
    /** 取云端上报 SDK（host 接 `() => ctx.dasepLogSdk`；未装配返回 undefined）。 */
    getSdk?: () => DasepLogUploadSdk | undefined
    /** 取当前登录身份（host 接登录态）；无身份 → 不落盘不上报（无租户归属），只本地上抛。 */
    getIdentity?: () => RequestIdentity | undefined
    /** 是否在线（host 接 `ctx.dasepNetwork.isOnline`）；未装配默认在线。 */
    isOnline?: () => boolean
    /** 订阅联网（host 接 `ctx.dasepNetwork.on('change')`，联网时触发一次批量上传补发）。 */
    onOnline?: (cb: () => void) => () => void
    /** 上报 / 内部错误用 logger（host 传宿主 logger；**不递归**自身 onError）。 */
    logger?: ILogger
    /** 客户端版本（上报 `clientVersion`）。 */
    clientVersion?: string
    /** 错误缓冲存储（storage 实现，落盘 error.json）。 */
    store: IErrorBufferStore
    /** 云端上报开关（读 app.json `errorReport.enabled`；false → 只上抛 UI，不落盘不上传）。 */
    uploadEnabled?: boolean
    /**
     * 动态云端上报开关（**优先于 uploadEnabled**）：每次上报前调用。
     * host 装配为 `() => getMerchantGlobalConfig()?.errorUploadEnabled ?? (本地配置 ?? true)`——
     * 商户全局配置（云端下发）管控错误日志上传，默认上传 true。
     */
    isUploadEnabled?: () => boolean
    /** 满 N 条触发批量上传（默认 10）。 */
    maxBatch?: number
    /** 距上次上传 ≥ N ms 触发（默认 5 分钟）。 */
    intervalMs?: number
}

/** 同一 error 上抛 UI 的限频窗口（ms）。 */
export const UI_DEDUP_MS = 10_000

export class ErrorReporter implements DasepErrorReporter {
    private readonly opts: ErrorReporterOptions
    private readonly store: IErrorBufferStore
    readonly uploadEnabled: boolean
    readonly maxBatch: number
    readonly intervalMs: number
    /** UI 上抛去重：scope|message → lastTs。 */
    private lastUi = new Map<string, number>()
    /** 上次批量上传时刻。 */
    private lastUploadAt = 0
    /** 是否正在上传（防并发）。 */
    private uploading = false
    private timer?: ReturnType<typeof setInterval>
    private unsubOnline?: () => void

    constructor(opts: ErrorReporterOptions) {
        this.opts = opts
        this.store = opts.store
        this.uploadEnabled = opts.uploadEnabled ?? true
        this.maxBatch = opts.maxBatch ?? DEFAULT_MAX_BATCH
        this.intervalMs = opts.intervalMs ?? DEFAULT_UPLOAD_INTERVAL_MS
        // 联网：触发一次批量上传补发断网积压
        this.unsubOnline = this.opts.onOnline?.(() => void this.upload())
    }

    /** 上报开关（动态回调优先，回落静态 uploadEnabled，默认 true=上传）。 */
    private uploadAllowed(): boolean {
        return this.opts.isUploadEnabled?.() ?? this.uploadEnabled
    }

    /** 启动定时器（间隔到期检查上传）。host 装配后调用。 */
    start(): void {
        if (this.timer || !this.uploadAllowed()) return
        this.timer = setInterval(() => {
            if (this.uploading) return
            void this.maybeUpload('interval')
        }, this.intervalMs)
    }

    /** 停止定时器 + 注销联网订阅（宿主退出）。 */
    stop(): void {
        if (this.timer) clearInterval(this.timer)
        this.timer = undefined
        this.unsubOnline?.()
        this.unsubOnline = undefined
    }

    /** 作为 `ILogger.onError` 使用：收口所有 error 级日志。 */
    handleError(event: ILoggerErrorEvent): void {
        try {
            const message = sanitizeErrorText(event.message)
            const fields = sanitizeFields(event.fields)
            const suppressUi = fields && fields.ui === false

            // 1) 分级上抛 UI（限频去重 + 脱敏）；fields.ui === false → 抑制（后台可恢复错误）
            if (!suppressUi) this.pushUiLimited(event.scope, message)

            // 2) 批量上报云端：先落盘缓冲，满条/到期触发批量上传
            if (!this.uploadAllowed()) return
            const id = this.opts.getIdentity?.()
            if (!id) return // 未登录 / 无身份 → 不落盘（无租户归属），只本地上抛
            const dto: ErrorReportDto = {
                merchantId: id.merchantId,
                departmentId: id.departmentId,
                userId: id.userId,
                ts: Date.now(),
                scope: event.scope,
                source: event.source,
                message,
                ...(fields ? { fields } : {}),
                ...(this.opts.clientVersion ? { clientVersion: this.opts.clientVersion } : {}),
            }
            void this.store.append(dto).then(() => {
                if (this.uploading) return
                void this.maybeUpload('count')
            })
        } catch (err) {
            // 收口自身异常：只记内部日志（不递归），不影响日志写入链路
            this.opts.logger?.warn(`[error-reporter] 处理 error 失败：${(err as Error)?.message ?? String(err)}`)
        }
    }

    /** 批量上传缓冲（幂等防并发）。联网补发 / 外部显式调用。 */
    async upload(): Promise<void> {
        if (this.uploading) return
        if (!this.uploadAllowed()) return
        this.uploading = true
        try {
            let dtos = await this.store.list()
            if (dtos.length === 0) return
            // 上传前去重（缓冲 append 已去重，此处兜底），并裁剪
            dtos = this.dedupe(dtos)
            const sdk = this.opts.getSdk?.()
            if (!sdk) return // SDK 未装配（本地单机）：保留缓冲，不上传
            if (this.opts.isOnline?.() === false) return // 断网：保留缓冲，等联网补发
            await sdk.uploadErrors(dtos)
            await this.store.clear() // 上传成功 → 清空缓冲
            this.lastUploadAt = Date.now()
            this.opts.logger?.info(`[error-reporter] 批量上报错误成功（${dtos.length} 条），缓冲已清空`)
        } catch (err) {
            // 上传失败：保留缓冲，等下次触发 / 联网补发。不重抛、不递归。
            this.opts.logger?.warn(`[error-reporter] 批量上报错误失败，保留缓冲：${(err as Error)?.message ?? String(err)}`)
        } finally {
            this.uploading = false
        }
    }

    /** 契约别名（DasepErrorReporter.flush）：联网 / 外部显式补发缓冲。 */
    async flush(): Promise<void> {
        return this.upload()
    }

    private maybeUpload(reason: 'count' | 'interval'): void {
        void (async () => {
            if (this.uploading) return
            const count = await this.store.count()
            if (count === 0) return
            const sinceLast = Date.now() - this.lastUploadAt
            if (reason === 'count' && count >= this.maxBatch) {
                void this.upload()
            } else if (reason === 'interval' && sinceLast >= this.intervalMs) {
                void this.upload()
            }
        })()
    }

    /** 去重（scope|message 保留最新一条）。 */
    private dedupe(dtos: ErrorReportDto[]): ErrorReportDto[] {
        const seen = new Map<string, ErrorReportDto>()
        for (const dto of dtos) seen.set(`${dto.scope}|${dto.message}`, dto)
        return [...seen.values()]
    }

    private pushUiLimited(scope: string, message: string): void {
        if (!this.opts.pushUi) return
        const key = `${scope}|${message}`
        const now = Date.now()
        const last = this.lastUi.get(key)
        if (last !== undefined && now - last < UI_DEDUP_MS) return // 限频去重
        this.lastUi.set(key, now)
        if (this.lastUi.size > 500) this.pruneUi()
        this.opts.pushUi({
            kind: UI_KIND.SYSTEM_ERROR,
            level: 'error',
            title: '内部错误',
            message,
            channel: UI_CHANNELS.system,
            data: { scope },
        })
    }

    private pruneUi(): void {
        const now = Date.now()
        for (const [k, t] of this.lastUi) if (now - t > UI_DEDUP_MS * 10) this.lastUi.delete(k)
    }
}
