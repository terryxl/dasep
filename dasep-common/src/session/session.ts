/**
 * 登录态的**运行时持有者**——「统一存储」的那一处。
 *
 * 进程内单例：登录成功写入一次，之后 {@link getSession} 随处可读。
 * 登出清空。要换身份必须重新登录，不存在「改某个 store 的字段」这种旁路。
 *
 * ## 为什么是模块级单例，而不是 `ctx.session` 注入
 *
 * 因为 `dasep-storage` 里的向量实现**不应该**依赖 cordis 上下文：
 * 那是宿主能力（本地单机没有 DSH）。让它 import cordis 就等于把向量库
 * 绑死在某个宿主上，连单测都得先造一个假 ctx。
 *
 * 折中：**运行时用单例，类型上不用**——`dasep-common` 只声明
 * {@link LoginSession} 与这组读写函数，宿主（`dasep-remote-client`）在
 * 登录回调里调 {@link setSession}。将来若要支持多账号并存，
 * 换成 AsyncLocalStorage 即可，调用点签名不用改。
 *
 * ⚠️ 单例意味着**同一进程同时只有一个身份**。这与产品形态一致：
 * 一个 DSH 实例 = 一台机器 = 一个登录用户。
 */

import { validateIdentity, type LoginSession } from '../types/session.types.ts'

let current: LoginSession | undefined

/**
 * 读取当前登录态。未登录返回 `undefined`（单机版就是这样）。
 *
 * 返回的是**副本**：调用方改它不会影响全局，避免「有人在别处偷偷改商户 id」。
 */
export function getSession(): LoginSession | undefined {
    return current ? { ...current } : undefined
}

/** 登录成功后写入。**校验不通过直接抛错**，不写半份进去。 */
export function setSession(session: LoginSession): void {
    const bad = validateIdentity(session)
    if (bad) throw new Error(`[session] 登录信息非法：${bad}`)
    if (!session.serviceToken?.trim()) {
        throw new Error('[session] 缺少 serviceToken（没有令牌就没有身份可言）')
    }
    current = { ...session }
}

/** 登出。幂等。 */
export function clearSession(): void {
    current = undefined
}

/** 是否已登录。 */
export function isLoggedIn(): boolean {
    return current !== undefined
}
