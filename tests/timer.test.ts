/**
 * 周期任务封装测试（everyInterval / onceAfter / throttled）。
 *
 * 核心断言不是「定时器会触发」，而是**「context 销毁后定时器不再跑」**——
 * 这正是复用 DSH 定时器（经 ctx.effect 自动清理）而不自己写 setInterval 的理由。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { everyInterval, onceAfter, throttled } from 'dasep-common'
import type { DasepContext } from 'dasep-common'

/**
 * 最小 DasepContext 替身：只实现被测 helper 用到的成员。
 * `withDshTimer` 决定是否模拟 DSH 提供定时器（另一条路径）。
 *
 * 模拟 cordis `ctx.effect(fn)`：立即执行 `fn()`，把它返回的 cleanup 收集起来，
 * 在 context 销毁（`fire('dispose')`）时统一执行——这正是 DSH 定时器「随 context
 * 自动清理」的机制，也是本测试要验证的行为。
 */
function makeCtx(withDshTimer: boolean): DasepContext & { fire(event: string): void } {
    const listeners = new Map<string, ((...a: any[]) => any)[]>()
    const effectCleanups: (() => any)[] = []
    const ctx: any = {
        dasepLogger: { trace() {}, debug() {}, info() {}, warn() {}, error() {}, child: () => ctx.dasepLogger, scope: 'test' },
        on(event: string, handler: (...a: any[]) => any) {
            const arr = listeners.get(event) ?? []
            arr.push(handler)
            listeners.set(event, arr)
            return () => {
                const cur = listeners.get(event) ?? []
                const i = cur.indexOf(handler)
                if (i >= 0) cur.splice(i, 1)
            }
        },
        fire(event: string) {
            for (const h of [...(listeners.get(event) ?? [])]) h()
            if (event === 'dispose') {
                // 倒序执行 effect cleanup，模拟 cordis 销毁语义
                for (let i = effectCleanups.length - 1; i >= 0; i--) effectCleanups[i]?.()
                effectCleanups.length = 0
            }
        },
    }
    if (withDshTimer) {
        // DSH 里 interval/timeout 是 `ctx.timer` 服务的成员（服务本体经 super(ctx,'timer')
        // 注册，mixin 只是转发）。契约统一 dasep 前缀，这里**只给 ctx.dasepTimer**，
        // 刻意不在 ctx 顶层平铺 —— 这样测试就能守住「实现只依赖服务、不依赖 mixin」这条约定。
        const effect = (fn: () => any) => {
            const cleanup = fn()
            if (typeof cleanup === 'function') effectCleanups.push(cleanup)
            return () => {
                const i = effectCleanups.indexOf(cleanup)
                if (i >= 0) effectCleanups.splice(i, 1)
                cleanup?.()
            }
        }
        ctx.effect = effect
        ctx.dasepTimer = {
            timeout(cb: () => void, delay: number) {
                const h = setTimeout(cb, delay)
                return effect(() => () => clearTimeout(h))
            },
            interval(cb: () => void, delay: number) {
                const h = setInterval(cb, delay)
                return effect(() => () => clearInterval(h))
            },
            throttle(fn: (...a: any[]) => void, delay: number) {
                let last = -Infinity
                let trailing: ReturnType<typeof setTimeout> | undefined
                const wrapped = (...a: any[]) => {
                    const now = Date.now()
                    const remaining = delay - (now - last)
                    if (remaining <= 0) {
                        last = now
                        fn(...a)
                    } else if (trailing === undefined) {
                        trailing = setTimeout(() => {
                            trailing = undefined
                            last = Date.now()
                            fn(...a)
                        }, remaining)
                    }
                }
                wrapped.dispose = () => {
                    if (trailing !== undefined) clearTimeout(trailing)
                }
                return wrapped
            },
            debounce(fn: (...a: any[]) => void, delay: number) {
                const wrapped = (...a: any[]) => {
                    if (trailing !== undefined) clearTimeout(trailing)
                    trailing = setTimeout(() => {
                        trailing = undefined
                        fn(...a)
                    }, delay)
                }
                wrapped.dispose = () => {
                    if (trailing !== undefined) clearTimeout(trailing)
                }
                return wrapped
            },
        }
    }
    return ctx as DasepContext & { fire(event: string): void }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

for (const withDshTimer of [false, true]) {
    const label = withDshTimer ? 'DSH 提供定时器' : '本地单机（无定时器）'

    describe(`周期任务 · ${label}`, () => {
        it('everyInterval 周期性触发', async () => {
            const ctx = makeCtx(withDshTimer)
            let n = 0
            everyInterval(ctx, 5, () => { n++ })
            await sleep(40)
            ctx.fire('dispose')
            assert.ok(n >= 2, `应至少触发 2 次，实际 ${n}`)
        })

        it('everyInterval：context 销毁后不再触发（不泄漏）', async () => {
            const ctx = makeCtx(withDshTimer)
            let n = 0
            everyInterval(ctx, 5, () => { n++ })
            await sleep(30)
            const before = n
            ctx.fire('dispose')
            await sleep(40)
            assert.equal(n, before, `dispose 后不应继续触发：before=${before} after=${n}`)
        })

        it('everyInterval：手动注销后不再触发，且重复注销安全', async () => {
            const ctx = makeCtx(withDshTimer)
            let n = 0
            const dispose = everyInterval(ctx, 5, () => { n++ })
            await sleep(20)
            dispose()
            dispose() // 幂等
            const before = n
            await sleep(30)
            assert.equal(n, before)
        })

        it('everyInterval：任务抛错不中断后续周期，且经 logger 上报', async () => {
            const ctx = makeCtx(withDshTimer)
            const errors: string[] = []
            ctx.dasepLogger.error = (m: string) => { errors.push(m) }
            let calls = 0
            everyInterval(ctx, 5, () => {
                calls++
                throw new Error('boom')
            })
            await sleep(40)
            ctx.fire('dispose')
            assert.ok(calls >= 2, `抛错后应继续跑，实际 ${calls}`)
            assert.ok(errors.length >= 1, '异常应经 ctx.dasepLogger?.error 上报')
            assert.match(errors[0], /boom/, '上报内容应含原始错误')
        })

        it('everyInterval：异常上抛宿主 reportError，并带上 kind/delayMs/原始错误', async () => {
            const ctx = makeCtx(withDshTimer)
            const seen: any[] = []
            ctx.reportError = (info) => { seen.push(info) }
            const boom = new Error('to-host')
            everyInterval(ctx, 7, () => { throw boom })
            await sleep(30)
            ctx.fire('dispose')
            assert.ok(seen.length >= 1, '异常必须上抛给宿主')
            assert.equal(seen[0].kind, 'interval')
            assert.equal(seen[0].delayMs, 7)
            // 原始错误保持原样，不被包装，宿主才能自行 instanceof 判定
            assert.equal(seen[0].cause, boom)
        })

        it('宿主 reportError 自身抛错也不逃逸（不连锁崩进程）', async () => {
            const ctx = makeCtx(withDshTimer)
            const errors: string[] = []
            ctx.dasepLogger.error = (m: string) => { errors.push(m) }
            ctx.reportError = () => { throw new Error('host-reporter-down') }
            let calls = 0
            everyInterval(ctx, 5, () => {
                calls++
                throw new Error('boom')
            })
            await sleep(30)
            ctx.fire('dispose')
            assert.ok(calls >= 2, `宿主 reporter 抛错不应中断周期，实际 ${calls}`)
            // reporter 挂了仍要留下取证痕迹
            assert.ok(errors.some(e => /boom/.test(e)), 'logger 兜底仍应记录原始错误')
        })

        it('onceAfter：异常同样上抛宿主', async () => {
            const ctx = makeCtx(withDshTimer)
            const seen: any[] = []
            ctx.reportError = (info) => { seen.push(info) }
            onceAfter(ctx, 5, () => { throw new Error('once-boom') })
            await sleep(30)
            ctx.fire('dispose')
            assert.equal(seen.length, 1)
            assert.equal(seen[0].kind, 'timeout')
        })

        it('throttled：尾沿异常上抛宿主且不逃逸', async () => {
            const ctx = makeCtx(withDshTimer)
            const seen: any[] = []
            ctx.reportError = (info) => { seen.push(info) }
            const fn = throttled(ctx, () => { throw new Error('throttle-boom') }, 10)
            fn();   // 首沿：立即执行
            fn();   // 尾沿：10ms 后在定时器里执行
            await sleep(40)
            fn.dispose()
            ctx.fire('dispose')
            assert.ok(seen.length >= 1, '节流任务异常必须上抛宿主')
            assert.equal(seen[0].kind, 'throttled')
        })

        it('throttled：走 DSH timer 服务时异常同样上抛宿主', async () => {
            if (!withDshTimer) return   // 本地回退路径由上面那条覆盖
            const ctx = makeCtx(withDshTimer)
            const seen: any[] = []
            ctx.reportError = (info) => { seen.push(info) }
            const fn = throttled(ctx, () => { throw new Error('dsh-throttle-boom') }, 10)
            fn()
            fn()
            await sleep(50)
            fn.dispose()
            ctx.fire('dispose')
            assert.ok(seen.length >= 1, 'DSH 定时器路径也必须上抛宿主')
            assert.equal(seen[0].kind, 'throttled')
        })

        it('everyInterval：异步 reject 不中断后续周期，也不产生未处理拒绝', async () => {
            const ctx = makeCtx(withDshTimer)
            const errors: string[] = []
            ctx.dasepLogger.error = (m: string) => { errors.push(m) }
            let calls = 0
            everyInterval(ctx, 5, async () => {
                calls++
                throw new Error('async-boom')
            })
            await sleep(40)
            ctx.fire('dispose')
            assert.ok(calls >= 2, `应继续跑，实际 ${calls}`)
            assert.ok(errors.some(e => /async-boom/.test(e)))
        })

        it('everyInterval：delayMs=0 归一为 1ms（避免忙等）', async () => {
            const ctx = makeCtx(withDshTimer)
            let n = 0
            everyInterval(ctx, 0, () => { n++ })
            await sleep(20)
            ctx.fire('dispose')
            assert.ok(n >= 1)
        })

        it('onceAfter 延迟触发一次', async () => {
            const ctx = makeCtx(withDshTimer)
            let n = 0
            onceAfter(ctx, 10, () => { n++ })
            await sleep(40)
            ctx.fire('dispose')
            assert.equal(n, 1)
        })

        it('onceAfter：context 先销毁则不执行（无卸载后尾巴）', async () => {
            const ctx = makeCtx(withDshTimer)
            let n = 0
            onceAfter(ctx, 20, () => { n++ })
            ctx.fire('dispose')
            await sleep(50)
            assert.equal(n, 0, 'dispose 后不应执行')
        })

        it('throttled：高频调用被节流', async () => {
            const ctx = makeCtx(withDshTimer)
            let n = 0
            const fn = throttled(ctx, () => { n++ }, 30)
            for (let i = 0; i < 10; i++) fn()
            await sleep(10)
            assert.equal(n, 1, `30ms 内 10 次调用应只执行 1 次，实际 ${n}`)
            fn.dispose()
        })
    })
}
