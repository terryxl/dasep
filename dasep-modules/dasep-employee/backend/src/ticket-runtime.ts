/**
 * 工单运行时的 tick 接缝（第 9 步）。
 *
 * ## 为什么要有这个文件
 *
 * 看门狗必须挂在 supervisor 的 **60 秒 tick** 上（方案 §8：禁止新开独立定时器，多定时器必竞态）。
 * 但工单引擎的单例装配属于第 10 步 —— 在那之前没有任何东西可以让它 tick。
 *
 * 于是这里放一个**显式空位**：`index.ts` 的 tick 每轮调 `runTicketTick()`，
 * 没人注册时就返回 `false`（零开销、零副作用）。第 10 步装配完运行时调一次
 * `registerTicketTick(() => runtime.tick())` 就活了，不需要再动 tick 的结构。
 *
 * ## 为什么是模块级单例而不是 ctx 服务
 *
 * tick 闭包在 `apply()` 里，运行时在装配阶段才建；两者都是**进程内单例**，
 * 而工单层又必须「装配失败不拖垮数字员工模块」（fail-open）。用模块级持有者比
 * 往 cordis 里塞一个可选服务简单得多 —— 后者要么强制 inject（缺了就起不来），
 * 要么走可选注入（晚到、时序微妙，第 9 条记忆里踩过）。
 *
 * 它不存任何业务状态：只有「有没有人注册」这一个布尔。丢了最多是这一轮不巡检。
 */

/** 一轮工单巡检。允许返回任意结果（调用方不看，只关心有没有抛错）。 */
export type TicketTick = () => unknown

let ticker: TicketTick | undefined

/**
 * 注册（或清除）工单巡检入口。
 *
 * 传 `undefined` = 摘除（模块卸载、或运行时装配失败后回退）。
 */
export function registerTicketTick(next: TicketTick | undefined): void {
    ticker = next
}

/** 是否已有工单运行时在跑（面板/诊断用）。 */
export function ticketTickRegistered(): boolean {
    return ticker !== undefined
}

/**
 * 跑一轮工单巡检。
 *
 * @returns `false` = 没有工单运行时（本轮空转，不算失败）；`true` = 跑过一轮。
 * @throws 巡检内部的异常原样抛出 —— 由调用方（supervisor tick）决定怎么记日志，
 *         这一层不吞异常，否则「看门狗天天抛错」会完全无声。
 */
export function runTicketTick(): boolean {
    if (ticker === undefined) return false
    ticker()
    return true
}
