/**
 * 云链接状态（Cloud link）—— 「这一端连上 SaaS 管控面了吗」的**唯一判据**。
 *
 * ## 为什么要收口
 *
 * 这个判断原先散在好几处、各判各的：
 *  - `dasep-plugins/control-security/dasep-remote-client` 的 6 个 `install*Sdk`
 *    各自看 `DasepHttpClient.getGlobal()`（你会在启动日志里看到 6 条
 *    「无可用 HTTP 客户端（未登录 / 未创建），跳过 XX SDK 装配」）；
 *  - 业务插件看 `ctx.dasepModelSdk` / `ctx.dasepAuthorizationSdk` 在不在；
 *  - UI 侧曾经干脆没得看，写死一颗「已连接」胶囊。
 * 一个事实四个判据，迟早给出四个答案。这里收成**一个纯派生函数**：
 * 只读 {@link isLoggedIn}（`getSession()`）与 {@link DasepHttpClient.getGlobal()}，
 * **不持有任何新状态、不落盘**。
 *
 * ## 为什么不做成「全局状态表 / 状态机」
 *
 * 因为它是**进程内易失的运行时状态**：重启即失，登录态天生如此。
 * `session.ts` 里的 {@link LoginSession} 就是那处「统一存储」（该文件头写着
 * 「登录成功后写进这里一次，之后所有需要身份的地方都从这里读」），
 * 再落一张表就是第二处真源，必然漂移。所以本模块**只有读，没有写**——
 * 状态的产生点仍然是 `host/login.ts`（`setSession` + `DasepHttpClient.setGlobal`）
 * 与 `host/logout.ts`。
 *
 * ## 为什么是三态而不是布尔
 *
 * `unconfigured`（没配 `saas.baseUrl`：本地单机，本来就不连云）与 `disconnected`
 * （配了地址、但没登录 / 客户端没建）是**两件事**。UI 上都显示「未连云」，
 * 但排查时混在一起最费时间——前者永远不该连上，后者是「该连没连」。
 *
 * ⚠️ **别拿 `ctx.dasepNetwork.isOnline()` 顶替本状态**：那是「网络通不通」，
 * 它把「未配 baseUrl 的单机」也判成 `online`（见 dasep-core `NetworkMonitor.detect`）。
 * 网络在线只是链路级前置条件，不等于「连上了 SaaS」。
 */
import { DasepHttpClient } from '../http/dasep-client.ts'
import { getSession } from './session.ts'

/** 云链接三态。 */
export type CloudLinkState =
    /** 未配置管控面地址（`saas.baseUrl` 为空）：本地单机，本来就不连云。 */
    | 'unconfigured'
    /** 配了地址，但登录态 / 全局 HTTP 客户端还没就位 = 「该连没连」。 */
    | 'disconnected'
    /** 已登录且全局 HTTP 客户端已建 = 云能力可用。 */
    | 'connected'

/**
 * 一次判定结果（快照）。
 *
 * 跨进程传递时它就是「**本进程截至 `at` 时刻的自述**」——读侧必须按 TTL 判新鲜度，
 * 见 `host/cloud-link.ts`（写侧）与 `dasep-desktop/host/dasep-cloud.ts`（读侧）。
 */
export interface CloudLinkSnapshot {
    state: CloudLinkState
    /** 本次判定用的管控面地址（空串 = 未配置）。 */
    baseUrl: string
    /** 进程内登录态是否已写（`getSession()` 非空）。 */
    loggedIn: boolean
    /**
     * 全局 HTTP 客户端是否已建（`DasepHttpClient.getGlobal()` 非空）。
     * **这是各云端 SDK 能否装配的实际闸门**——启动日志那 6 条 WARN 看的就是它。
     */
    clientReady: boolean
    /** 云端 WebSocket 状态（可选：由宿主采集后补，未装配 / 单机时不填）。 */
    wsState?: string
    /** 以下三个是展示用身份（已登录时才有；单机不填）。 */
    merchantId?: string
    companyName?: string
    userName?: string
    /** 采样时刻（epoch ms）。跨进程公告板靠它判新鲜度，**每次采样都要刷新**。 */
    at: number
}

/**
 * 判定当前云链接状态。
 *
 * @param baseUrl 管控面地址（`config/app.json` 的 `saas.baseUrl`）。由调用方传入——
 *   `dasep-common` 不读配置文件（那是 dasep-storage 的活），也便于测试注入。
 */
export function getCloudLink(baseUrl?: string): CloudLinkSnapshot {
    const url = (baseUrl ?? '').trim()
    const session = getSession()
    const clientReady = DasepHttpClient.getGlobal() !== undefined
    const loggedIn = session !== undefined
    // 地址都没有 = 单机，压根不该连云；地址有了才谈「连上没连上」。
    // connected 同时要求登录态与客户端：两者本应成对写入（login.ts 先 setSession 再 setGlobal），
    // 任一缺失都说明登录没走完，不能报「已连云」。
    const state: CloudLinkState =
        url === '' ? 'unconfigured' : loggedIn && clientReady ? 'connected' : 'disconnected'
    const snapshot: CloudLinkSnapshot = { state, baseUrl: url, loggedIn, clientReady, at: Date.now() }
    if (session) {
        snapshot.merchantId = session.merchantId
        if (session.companyName) snapshot.companyName = session.companyName
        if (session.name) snapshot.userName = session.name
    }
    return snapshot
}

/** 是否「已连云」（UI 青色态的判据；其余三态一律灰）。 */
export function isCloudLinked(snapshot: CloudLinkSnapshot | undefined): boolean {
    return snapshot?.state === 'connected'
}

/** 三态 → 中文说明（日志 / tooltip / 诊断共用一套词面，别各写各的）。 */
export function describeCloudLinkState(state: CloudLinkState): string {
    if (state === 'connected') return '已连云'
    if (state === 'unconfigured') return '未配置管控面（本地单机）'
    return '未连云（未登录 / 客户端未建）'
}
