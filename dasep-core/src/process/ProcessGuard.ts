/**
 * 子进程守卫（dasep-core / process）——通用「拉起 + 保活 + 优雅停止」。
 *
 * 用途：一键开发环境里守护长驻子进程（DSH 托管进程、桌面壳等）：
 *  - 崩溃自动重启（带退避与次数上限），连续失败超限后放弃并广播 `giveup`；
 *  - 手动 `stop()` 后不再拉起（标记手动停止）；
 *  - stdout / stderr 按行转发（可带前缀标识），exit / restart 事件可订阅；
 *  - Windows 下经 shell 启动（pnpm 等 .cmd 包装）并在停止时按进程树清理。
 *
 * 不关心「启动什么」：命令 / 参数 / cwd / 环境都由调用方传入；
 * 端口健康检查、跳过已运行实例等策略属于调用方（见 scripts/dev-all.js）。
 *
 * 日志：可注入 dasep-common 的 {@link ILogger}（由 dasep-storage 的 FileLogStore
 * 落盘到 ~/.dasep/logs），关键事件（start / exit / restart / giveup / spawn error）
 * 与子进程输出行都会写入；未注入时回落 console（单测 / 临时脚本可用）。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { type ILogger, getDefaultLogger } from '@dasep-ai/common'

/** 剥离 ANSI 颜色转义（SGR，`\x1b[<n>m`），避免子进程 CLI（Vite / cargo / pnpm）的有色输出在落盘 / 非 TTY 查看器里显示成不可读的乱码。 */
export function stripAnsi(s: string): string {
    return s.replace(/\x1b\[[0-9;]*m/g, '')
}

export interface ProcessGuardRestartOptions {
    /** 最大自动重启次数（默认 5；0 = 不自动重启）。 */
    maxRestarts?: number
    /** 重启退避基数（ms），默认 800；第 n 次重启前等待 backoffMs * n。 */
    backoffMs?: number
}

export interface ProcessGuardOptions {
    /** 显示名（日志前缀），如 'dsh' / 'desktop'。 */
    name: string
    /** 可执行命令（pnpm / node / 绝对路径；Windows 下允许 .cmd 包装）。 */
    command: string
    /** 追加参数。 */
    args?: readonly string[]
    /** 工作目录。 */
    cwd?: string
    /** 额外环境变量（在继承环境之上覆盖）。 */
    env?: Record<string, string>
    /** 自动重启策略。 */
    restart?: ProcessGuardRestartOptions
    /** 行级输出回调（默认转发到 console，带 [name] 前缀；提供 logger 时同步写入日志）。 */
    onLine?: (stream: 'stdout' | 'stderr', line: string) => void
    /** 日志器（dasep-common 契约）；提供后事件与输出行均落盘，未提供则仅 console。 */
    logger?: ILogger
}

export interface ProcessGuardExitInfo {
    /** 退出码（被信号杀死时为 null）。 */
    code: number | null
    /** 退出信号（正常退出时为 null）。 */
    signal: NodeJS.Signals | null
    /** 本次退出前已发生的自动重启次数。 */
    restartCount: number
}

type GuardEvent = 'start' | 'exit' | 'restart' | 'giveup'
type GuardListener = (info: ProcessGuardExitInfo) => void

const WINDOWS = process.platform === 'win32'

/** 行拆分缓冲：按 \n 切，末尾残片保留到下一块。 */
function lineSplitter(emit: (line: string) => void): (chunk: Buffer | string) => void {
    let pending = ''
    return (chunk: Buffer | string): void => {
        pending += chunk.toString()
        let idx: number
        while ((idx = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, idx).replace(/\r$/, '')
            pending = pending.slice(idx + 1)
            if (line.length > 0) emit(line)
        }
    }
}

export class ProcessGuard {
    private readonly name: string
    private readonly command: string
    private readonly args: readonly string[]
    private readonly cwd: string | undefined
    private readonly env: Record<string, string>
    private readonly maxRestarts: number
    private readonly backoffMs: number
    private readonly onLine: (stream: 'stdout' | 'stderr', line: string) => void
    private readonly logger: ILogger | undefined
    private readonly listeners = new Map<GuardEvent, Set<GuardListener>>()

    private child: ChildProcess | undefined
    private running = false
    /** 手动停止标记：置位后进程退出不再重启。 */
    private manualStop = false
    private restartCount = 0
    private backoffTimer: ReturnType<typeof setTimeout> | undefined
    /** 收到 exit 后到下一次 start 之间的窗口（防竞态：stop() 在重启等待中调用）。 */
    private pendingStart = false

    constructor(options: ProcessGuardOptions) {
        this.name = options.name
        this.command = options.command
        this.args = options.args ?? []
        this.cwd = options.cwd
        this.env = options.env ?? {}
        this.maxRestarts = options.restart?.maxRestarts ?? 5
        this.backoffMs = options.restart?.backoffMs ?? 800
        this.logger = options.logger
        const fallbackLine = (stream: 'stdout' | 'stderr', line: string): void => {
            const prefix = `[${this.name}]`
            const clean = stripAnsi(line)
            const log = this.logger ?? getDefaultLogger('dasep-process-guard')
            if (stream === 'stderr') log.warn(`${prefix} ${clean}`)
            else log.info(`${prefix} ${clean}`)
        }
        this.onLine = options.onLine ?? ((stream, line) => {
            const clean = stripAnsi(line)
            fallbackLine(stream, clean)
            // 输出行同步落日志：stdout → info（DSH 的 URL/token 行在这里）；
            // stderr → warn（很多 CLI 把进度也打 stderr，标 error 会刷屏，真错误由事件日志承担）
            if (this.logger !== undefined) {
                if (stream === 'stderr') this.logger.warn(clean)
                else this.logger.info(clean)
            }
        })
    }

    /** 事件落日志（info/warn/error 按事件语义），并保留 console 可见性。
     *  error 为 Error 实例时，fields 自动带上 name/message/stack（safeStringify 序列化），
     *  保证日志文件里可定位到调用栈与出错点。 */
    private log(level: 'info' | 'warn' | 'error', message: string, error?: unknown): void {
        const prefixed = `[${this.name}] ${message}`
        const log = this.logger ?? getDefaultLogger('dasep-process-guard')
        if (level === 'error') log.error(prefixed, error !== undefined ? { error: error instanceof Error ? error : String(error) } : undefined)
        else if (level === 'warn') log.warn(prefixed, error !== undefined ? { error: error instanceof Error ? error : String(error) } : undefined)
        else log.info(prefixed, error !== undefined ? { error: error instanceof Error ? error : String(error) } : undefined)
    }

    get isRunning(): boolean {
        return this.running
    }

    get currentRestartCount(): number {
        return this.restartCount
    }

    on(event: GuardEvent, cb: GuardListener): () => void {
        let set = this.listeners.get(event)
        if (set === undefined) {
            set = new Set()
            this.listeners.set(event, set)
        }
        set.add(cb)
        return () => set.delete(cb)
    }

    private emit(event: GuardEvent, info: ProcessGuardExitInfo): void {
        const set = this.listeners.get(event)
        if (set === undefined) return
        for (const cb of set) {
            try {
                cb(info)
            } catch (error) {
                this.log('error', `${event} listener error`, error)
            }
        }
    }

    /**
     * 标记「有意停止」：置位后子进程退出不触发自动重启。
     * 供「优雅停止协议」使用 —— 主进程先调子进程 /stop 让其自行 exit(0)，
     * 若不标记，这次主动退出会被 exit 处理器误判为崩溃而自动拉起（禁用变没禁）。
     * 显式调用 start() 会自动清除本标记。
     */
    markManualStop(): void {
        this.manualStop = true
    }

    /** 启动（或重启）子进程。已在运行时空操作；显式启动会覆盖手动停止标记并重置守护周期。 */
    start(): void {
        if (this.running) return
        // 显式 start 视为重新启用：清除手动停止标记（否则强杀/优雅停止后开关永远开不起来），
        // 并重置 restartCount（否则 giveup 后重新 start，再崩一次就立刻放弃、无自动重启）。
        this.manualStop = false
        this.restartCount = 0
        this.spawnChild()
    }

    /** 内部拉起：只负责 spawn + 挂事件（自动重启走这里，不重置计数）。 */
    private spawnChild(): void {
        this.running = true
        this.pendingStart = true
        // Windows shell:true 下命令原样拼接，cmd 会从**第一个空格**截断 ——
        // 命令路径带空格（如 nvm 的 "...\Author Software\...\node.exe"）时直接
        // 「'C:\...\Author' 不是内部或外部命令」→ 静默 exit 1 → 握手必超时。
        // 故 command 必须显式加引号（args 约定不含空格，现有调用方均满足）。
        const spawnCommand = WINDOWS ? `"${this.command}"` : this.command
        const child = spawn(spawnCommand, [...this.args], {
            cwd: this.cwd,
            env: { ...process.env, ...this.env },
            shell: WINDOWS, // Windows 下 pnpm 等是 .cmd 包装，需要 shell 解析
            windowsHide: false,
        })
        this.child = child
        this.emit('start', { code: null, signal: null, restartCount: this.restartCount })
        this.log('info', `started pid=${child.pid ?? '?'} ${this.command} ${this.args.join(' ')}`)

        const onStdout = lineSplitter((line) => this.onLine('stdout', line))
        const onStderr = lineSplitter((line) => this.onLine('stderr', line))
        child.stdout?.on('data', onStdout)
        child.stderr?.on('data', onStderr)

        child.on('error', (error) => {
            // spawn 失败（命令不存在 / EACCES 等）必须落日志并可定位
            this.log('error', `spawn error: ${String(error)}`, error)
            this.running = false
            this.pendingStart = false
        })

        child.on('exit', (code, signal) => {
            // 只处理当前进程的退出（stop() 换新进程时会更新 this.child）。
            if (this.child !== child) return
            this.child = undefined
            this.running = false
            this.pendingStart = false
            const info: ProcessGuardExitInfo = { code, signal, restartCount: this.restartCount }
            this.emit('exit', info)
            if (this.manualStop) return
            if (this.restartCount >= this.maxRestarts) {
                this.log(
                    'error',
                    `exited (code=${String(code)} signal=${String(signal)}) after ` +
                    `${this.restartCount} restart(s); giving up.`,
                )
                this.emit('giveup', info)
                return
            }
            const delay = this.backoffMs * (this.restartCount + 1)
            this.restartCount += 1
            this.log(
                'warn',
                `exited (code=${String(code)} signal=${String(signal)}); ` +
                `restart #${this.restartCount}/${this.maxRestarts} in ${delay}ms`,
            )
            this.backoffTimer = setTimeout(() => {
                this.backoffTimer = undefined
                if (this.manualStop) return
                this.emit('restart', info)
                // 自动重启走 spawnChild（不重置 restartCount，保退避与上限语义）
                this.spawnChild()
            }, delay)
        })
    }

    /**
     * 停止并等待退出。手动停止后不再自动重启。
     * Windows 下直接用 taskkill /T /F 清整棵进程树（SIGTERM 只杀 shell，
     * 真实子进程会残留、端口不释放）；POSIX 走 SIGTERM → 超时 SIGKILL。
     */
    async stop(timeoutMs = 5_000): Promise<void> {
        this.manualStop = true
        if (this.backoffTimer !== undefined) {
            clearTimeout(this.backoffTimer)
            this.backoffTimer = undefined
        }
        const child = this.child
        if (child === undefined) return
        this.pendingStart = false

        if (WINDOWS && child.pid !== undefined) {
            // 同步清树：taskkill 返回后子进程树已终止（exit 事件随后触发，状态自会收敛）
            try {
                spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
            } catch (error) {
                // 清树失败不中断停止流程；进程可能已自行退出，交由 exit 事件收尾
                this.log('warn', `taskkill 清理进程树失败 pid=${String(child.pid)}`, error)
            }
            return
        }
        await new Promise<void>((resolve) => {
            const onExit = (): void => {
                child.off('exit', onExit)
                resolve()
            }
            child.once('exit', onExit)
            try {
                child.kill('SIGTERM')
            } catch (error) {
                // 进程可能已退出；交由 exit 事件或超时收尾
                this.log('warn', `SIGTERM 发送失败 pid=${String(child.pid)}`, error)
            }
            const force = setTimeout(() => {
                if (child.exitCode === null && child.signalCode === null) {
                    try {
                        child.kill('SIGKILL')
                    } catch (error) {
                        this.log('warn', `SIGKILL 发送失败 pid=${String(child.pid)}`, error)
                    }
                }
            }, timeoutMs)
            child.once('exit', () => clearTimeout(force))
        })
    }
}
