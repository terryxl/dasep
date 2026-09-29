import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { ILogEntry, ILogger, ILogSink } from 'dasep-common'
import { handleFatalError, installGlobalErrorHandler } from '../dasep-host/errors.ts'

function makeSink(entries: ILogEntry[]): ILogSink {
    return {
        write: (e) => entries.push(e),
        writeSync: (e) => entries.push(e),
        flush: async () => {},
    }
}

function makeLogger(logs: string[]): ILogger {
    return {
        info: () => {},
        debug: () => {},
        trace: () => {},
        warn: () => {},
        error: (m: string) => void logs.push(m),
        child: () => makeLogger(logs),
        scope: 'dasep-host',
    }
}

test('handleFatalError：崩溃通道(scope=sys) + app error + onFatal + exit(1)', () => {
    const entries: ILogEntry[] = []
    const logs: string[] = []
    const sink = makeSink(entries)
    const logger = makeLogger(logs)
    let fatal: unknown
    let exitCode: number | undefined

    handleFatalError(sink, logger, new Error('boom'), {
        onFatal: (e) => void (fatal = e),
        exit: (c) => void (exitCode = c),
    })

    // 崩溃通道：scope=sys 的 entry 被写（同步）
    const crash = entries.find((e) => e.scope === 'sys')
    assert.ok(crash, 'writeCrash 应写 scope=sys 的崩溃 entry')
    assert.ok(crash!.message.includes('boom') || crash!.stack, '崩溃 entry 应含错误信息')
    // app 日志：宿主 scope 记 error
    assert.ok(logs.length > 0, '应写 app error 日志')
    assert.ok(logs[0]!.includes('未捕获致命错误'))
    // 通知桌面壳 + 退出
    assert.ok(fatal instanceof Error)
    assert.equal(exitCode, 1)
})

test('handleFatalError：非 Error（rejection 的 plain 值）转字符串', () => {
    const entries: ILogEntry[] = []
    let exitCode: number | undefined
    handleFatalError(makeSink(entries), undefined, 'just a string', { exit: (c) => void (exitCode = c) })
    assert.equal(exitCode, 1)
    const crash = entries.find((e) => e.scope === 'sys')
    assert.ok(crash, 'plain 值也应写崩溃 entry')
})

test('handleFatalError：onFatal 自身抛错不阻断退出', () => {
    const entries: ILogEntry[] = []
    let exitCode: number | undefined
    handleFatalError(makeSink(entries), undefined, new Error('x'), {
        onFatal: () => { throw new Error('shell-handler-down') },
        exit: (c) => void (exitCode = c),
    })
    assert.equal(exitCode, 1)
})

test('installGlobalErrorHandler：挂载 uncaughtException/unhandledRejection，dispose 移除', () => {
    const sink = makeSink([])
    const beforeU = process.listenerCount('uncaughtException')
    const beforeR = process.listenerCount('unhandledRejection')
    const h = installGlobalErrorHandler({ sink })
    assert.equal(process.listenerCount('uncaughtException'), beforeU + 1)
    assert.equal(process.listenerCount('unhandledRejection'), beforeR + 1)
    h.dispose()
    assert.equal(process.listenerCount('uncaughtException'), beforeU)
    assert.equal(process.listenerCount('unhandledRejection'), beforeR)
})
