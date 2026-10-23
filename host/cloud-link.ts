/**
 * 云链接状态公告板（跑在 **dasep-host 进程**）—— 采样 + 落盘 + 上抛 UI。
 *
 * ## 为什么需要一个「公告板」文件
 *
 * 「连上 SaaS 了吗」的真源在**本进程**：`dasep-common` 的登录态单例
 * （`setSession`）与全局 HTTP 客户端（`DasepHttpClient.setGlobal`），
 * 两者都由 `host/login.ts#loginAndInit` 写入。但有三个进程：
 *
 *   1. **dasep-host**（`host/bin/start-host.ts`）：`dasep.patch.yml` 全部插件 + 登录态 ← 真源在这
 *   2. **DSH**（`pnpm dsh --profile dasep …`，18818）：托管前端页面 + `dasep-desktop/host/*.ts` 那些桥
 *   3. 桌面壳（Tauri）
 *
 * 界面由 (2) 托管，而 (2) 的桥读不到 (1) 的内存 —— 日志可证：dasep-host 的 pid 里
 * 一条 `dasep-dsh` 都没有。所以由 (1) 周期把判定结果写成一份**只读快照**（含采样时刻 `at`），
 * 读侧 {@link file:///E:/Project/dasep/dasep-desktop/host/dasep-cloud.ts} 按 TTL 判新鲜度。
 *
 * ## 三条硬约束（改之前先读）
 *
 * 1. **文件不是真源，只是「本进程截至 `at` 时刻的自述」。** 读侧一律
 *    `now - at > TTL` ⇒ 判「未连云」（进程可能已挂），**绝不信任陈旧内容**。
 * 2. **必须周期重写**（默认 10s / 次），不能「只在状态变化时写」——否则 TTL 一到，
 *    界面会在状态毫无变化的情况下从「已连云」掉成「未连云」。
 * 3. **别让读侧改去猜**（例如读 `config/app.json` 的 `saas.baseUrl` 就报已连云）：
 *    配了地址 ≠ 已登录。判据只有一个 —— {@link getCloudLink}。
 *
 * ## 顺带上抛 UI（可选，两条路互不依赖）
 *
 * 状态**变化**时额外 `ctx.dasepUi.push()` 一条 `cloud.link`（本地 UI ws 通道，
 * `dasep-core/src/ws/UIWsServer.ts`）。该通道的**接收端还没接**（CHECKLIST §173「UI 接收端」
 * 仍是未打勾项，前端目前一行 ws 客户端都没有），现在埋好，接的时候不用回头改这里。
 * push 失败只告警：落盘那条路照走，界面走 DSH 桥那一套。
 *
 * 落盘：`<~>/.dasep/storage/cloud-link.json`（与授权快照同目录；env `DASEP_CLOUD_LINK_FILE` 可覆盖）。
 * 原子写（tmp → rename），避免读侧读到半截 JSON。
 *
 * ## 日志
 *
 * 状态变化、写入失败、读取失败都有落盘记录（变化是 info，失败按「预期内降级」记 warn）。
 * 周期重写**不**打日志 —— 10s 一条 info 会把 app.log 刷满。
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
    UI_KIND,
    describeCloudLinkState,
    errText,
    getCloudLink,
    getDefaultLogger,
    type CloudLinkSnapshot,
    type DasepContext,
    type UiMessageBridge,
} from '@dasep-ai/common'
import { createConfigService } from '../dasep-storage/src/config/factory.ts'

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名），各处按 `{ ...WHERE, fn }` 细化。 */
const WHERE = { file: 'host/cloud-link.ts' }

/** 进程级默认 logger（惰性取用：顶层解析会缓存住 console 兜底；本进程 `initDefaultLogger` 已绑定文件 sink）。 */
const log = () => getDefaultLogger('dasep-host.cloud-link')

/** 采样 / 重写周期：10s 一拍（读侧 TTL 取 30s，留 3 倍余量给 GC / 忙时抖动）。 */
const DEFAULT_INTERVAL_MS = 10_000

export interface StartCloudLinkOptions {
    /** 配置目录（读 `saas.baseUrl`）；不传按「未配置」处理（单机）。 */
    configDir?: string
    /** 采样周期（ms），默认 {@link DEFAULT_INTERVAL_MS}。 */
    intervalMs?: number
    /** 公告板文件路径；缺省 `<~>/.dasep/storage/cloud-link.json`。 */
    filePath?: string
    /** 是否注册 `ctx.dasepCloudLink` 服务（进程内消费方「统一取这里」），默认 true。 */
    provide?: boolean
}

export interface CloudLinkPublisher {
    /** 最近一次采样结果（内存快照，不读盘）。 */
    snapshot(): CloudLinkSnapshot
    /** 重读配置里的 `saas.baseUrl` 并立刻重采一拍（配置改了不必重启进程）。 */
    refresh(): Promise<void>
    /** 停止周期采样（幂等）。 */
    stop(): void
}

/** 公告板文件默认路径（`DASEP_CLOUD_LINK_FILE` 可覆盖，便于探针 / 多实例隔离）。 */
function defaultFilePath(): string {
    const fromEnv = process.env.DASEP_CLOUD_LINK_FILE?.trim()
    if (fromEnv) return fromEnv
    return join(homedir(), '.dasep', 'storage', 'cloud-link.json')
}

/** 读 `config/app.json` 的 `saas.baseUrl`；读不出按空串（= 未配置，单机）处理，不抛。 */
async function readBaseUrl(configDir?: string): Promise<string> {
    if (!configDir) return ''
    try {
        const service = createConfigService({ configDir })
        const global = await service.readGlobal<{ saas?: { baseUrl?: string } }>()
        const url = global?.saas?.baseUrl
        return typeof url === 'string' ? url.trim() : ''
    } catch (error) {
        // 配置读不出来 = 预期内降级（与 NetworkMonitor / bootstrap 同口径：不阻断启动）。
        log().warn(`读取 saas.baseUrl 失败，按「未配置管控面」处理：${errText(error)}`, {
            where: `${WHERE.file}#readBaseUrl()`,
            configDir,
        })
        return ''
    }
}

/**
 * 取云端 WebSocket 状态（可选诊断字段）。
 *
 * ⚠️ 插件把 ws 生命周期挂在**自己的子 ctx** 上（`MiniContext.plugin` 用
 * `Object.create(root)` 造子 ctx，赋值落在子对象上），所以从根 ctx 读**多半拿不到**。
 * 拿不到就不填 —— 宁可字段缺失，也不要编一个「看起来已经连上」的值。
 */
function readWsState(ctx: DasepContext): string | undefined {
    try {
        const ws = (ctx as unknown as { dasepWs?: { state?: unknown } }).dasepWs
        return ws !== undefined && typeof ws.state === 'string' ? ws.state : undefined
    } catch {
        // 真实 cordis 的 ctx 是惰性代理，未 inject 的属性读取会抛 —— 预期内，静默降级。
        return undefined
    }
}

/** 取 UI 上抛桥（bootstrap 装配在根 ctx；未装配返回 undefined）。 */
function readUiBridge(ctx: DasepContext): UiMessageBridge | undefined {
    try {
        const ui = (ctx as unknown as { dasepUi?: UiMessageBridge }).dasepUi
        return ui !== undefined && typeof ui.push === 'function' ? ui : undefined
    } catch {
        return undefined
    }
}

/** 快照是否发生「值得记一笔」的变化（周期重写不算）。 */
function changed(a: CloudLinkSnapshot, b: CloudLinkSnapshot): boolean {
    return (
        a.state !== b.state ||
        a.baseUrl !== b.baseUrl ||
        a.loggedIn !== b.loggedIn ||
        a.clientReady !== b.clientReady ||
        a.wsState !== b.wsState
    )
}

/**
 * 启动云链接状态采集：立刻采一拍，之后按 `intervalMs` 周期采样 + 重写公告板。
 *
 * 幂等性不做（宿主启动只调一次）；重复调用会起两个 timer，由宿主的 `effect` 语义保证。
 */
export function startCloudLinkPublisher(
    ctx: DasepContext,
    opts: StartCloudLinkOptions = {},
): CloudLinkPublisher {
    const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS
    const filePath = opts.filePath ?? defaultFilePath()
    const configDir = opts.configDir
    let baseUrl = ''
    let current: CloudLinkSnapshot = getCloudLink('')

    /** 采一拍（组合判定 + 可选 ws 状态）。 */
    const sample = (): CloudLinkSnapshot => {
        const snapshot = getCloudLink(baseUrl)
        const wsState = readWsState(ctx)
        if (wsState !== undefined) snapshot.wsState = wsState
        return snapshot
    }

    /** 原子写公告板；失败只告警（界面状态滞后比进程崩掉好）。 */
    const write = (snapshot: CloudLinkSnapshot): void => {
        try {
            mkdirSync(dirname(filePath), { recursive: true })
            const tmp = `${filePath}.${process.pid}.tmp`
            writeFileSync(tmp, JSON.stringify(snapshot), 'utf8')
            renameSync(tmp, filePath)
        } catch (error) {
            log().warn(`云链接公告板写入失败（界面状态可能滞后）：${errText(error)}`, {
                where: `${WHERE.file}#write()`,
                filePath,
            })
        }
    }

    /** 状态变化时才上抛 UI（周期重写不上抛，否则 UI 每秒被同一条消息刷）。 */
    const pushUi = (snapshot: CloudLinkSnapshot): void => {
        const ui = readUiBridge(ctx)
        if (ui === undefined) return
        try {
            ui.push({
                kind: UI_KIND.CLOUD_LINK,
                level: snapshot.state === 'connected' ? 'success' : 'info',
                title: describeCloudLinkState(snapshot.state),
                channel: 'system',
                data: snapshot,
                ts: snapshot.at,
            })
        } catch (error) {
            log().warn(`云链接状态上抛 UI 失败（不影响公告板）：${errText(error)}`, {
                where: `${WHERE.file}#pushUi()`,
                state: snapshot.state,
            })
        }
    }

    const tick = (): void => {
        const previous = current
        const next = sample()
        current = next
        // 无条件重写：文件里的 `at` 是读侧的保鲜依据，只在变化时写会让状态「无故过期」。
        write(next)
        if (!changed(previous, next)) return
        log().info(`云链接状态：${describeCloudLinkState(next.state)}`, {
            where: `${WHERE.file}#tick()`,
            fields: {
                from: previous.state,
                to: next.state,
                baseUrl: next.baseUrl,
                loggedIn: next.loggedIn,
                clientReady: next.clientReady,
                ...(next.wsState !== undefined ? { wsState: next.wsState } : {}),
            },
        })
        pushUi(next)
    }

    let timer: ReturnType<typeof setInterval> | undefined

    const publisher: CloudLinkPublisher = {
        snapshot: () => ({ ...current }),
        refresh: async () => {
            baseUrl = await readBaseUrl(configDir)
            tick()
        },
        stop: () => {
            if (timer === undefined) return
            clearInterval(timer)
            timer = undefined
            log().debug('云链接采集已停止', { where: `${WHERE.file}#stop()` })
        },
    }

    // 进程内消费方「统一取这里」：与 dasepMerchantConfig 同款 ctx 服务（只读 + 手动 refresh）。
    if (opts.provide !== false) {
        try {
            const c = ctx as unknown as { provide?: (name: string, service: unknown) => void }
            c.provide?.('dasepCloudLink', { get: () => publisher.snapshot(), refresh: () => publisher.refresh() })
        } catch (error) {
            log().warn(`注册 ctx.dasepCloudLink 失败（不影响公告板）：${errText(error)}`, {
                where: `${WHERE.file}#provide()`,
            })
        }
    }

    // 首次采样是异步的（要读配置），故先起 timer 再 await refresh —— 期间 tick 用空 baseUrl
    // 判定（= unconfigured，单机口径），配置读到后 refresh 立刻纠正，不会误报「已连云」。
    timer = setInterval(tick, intervalMs)
    // unref：定时器不该独自把进程吊住（start-host 靠 SIGINT/SIGTERM 的等待维持退出）。
    // 用显式断言而非 `timer.unref?.()` —— DOM lib 在场时 setInterval 返回 number，直接调会类型报错。
    ;(timer as unknown as { unref?: () => void }).unref?.()
    write(current)
    void publisher.refresh()

    log().info(`云链接采集已启动（${intervalMs}ms / 拍）`, {
        where: `${WHERE.file}#startCloudLinkPublisher()`,
        filePath,
        configDir: configDir ?? '(未指定，按单机处理)',
    })
    return publisher
}
