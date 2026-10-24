/**
 * WorkerPool —— 进程内线程池（dasep-core / process）。
 *
 * 把「纯 CPU」任务（如文档解析 + 切片）丢到 worker_threads 线程池执行，**不占主事件循环**，
 * 供长驻服务子进程（如知识库摄取）内使用。
 *
 * 协议（与 worker 入口约定）：
 *   - 主线程 → worker：`{ id, payload }`
 *   - worker → 主线程：`{ id, ok: true, result }` | `{ id, ok: false, error }`
 *
 * 实现：固定 `size` 个 Worker；每个 Worker 同时只跑一个 in-flight 任务，其余任务排队；
 * worker 空闲回池、message 到达后重新派发。error / exit 时丢弃该 worker 的 in-flight 任务
 * 并重建 worker（不阻塞其余）。
 */
import { Worker, type WorkerOptions } from 'node:worker_threads'
import { getDefaultLogger, type ILogger } from '@dasep-ai/common'

export interface WorkerPoolOptions {
    /** worker 入口（**编译后 .js 绝对路径**，如 <module>/backend/dist/ingest-worker.js）。 */
    entry: string
    /** 并发线程数（默认 2）。 */
    size?: number
    /** 透传 worker_threads WorkerOptions（execArgv 等）。 */
    workerOptions?: Omit<WorkerOptions, 'eval'>
    /** 日志器；缺省进程级默认。 */
    logger?: ILogger
}

interface QueuedTask {
    id: number
    payload: unknown
    /** 可选任务超时（ms）：超时未回 → terminate 该 worker 并重建（兜底卡死）。 */
    timeoutMs?: number
    resolve: (value: unknown) => void
    reject: (error: Error) => void
}

interface PendingTask {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
    worker: Worker
    timer?: NodeJS.Timeout
}

export class WorkerPool {
    private readonly entry: string
    private readonly size: number
    private readonly workerOptions: WorkerOptions | undefined
    private readonly logger: ILogger

    private readonly workers: Worker[] = []
    private readonly idle: Worker[] = []
    private readonly queue: QueuedTask[] = []
    private readonly pending = new Map<number, PendingTask>()
    private seq = 0
    private closed = false

    constructor(options: WorkerPoolOptions) {
        this.entry = options.entry
        this.size = Math.max(1, options.size ?? 2)
        this.workerOptions = options.workerOptions
        this.logger = options.logger ?? getDefaultLogger('dasep-worker-pool')
        for (let i = 0; i < this.size; i++) this.spawn()
    }

    /** 投递一个任务到 worker 池；所有 worker 忙则排队。返回 Promise<T>。
     *  `timeoutMs` 传入时给该任务设超时：超时未完成 → terminate 其 worker（触发重建，
     *  该卡死任务被 reject），兜底 worker 卡死。 */
    run<T>(payload: unknown, timeoutMs?: number): Promise<T> {
        if (this.closed) return Promise.reject(new Error('[WorkerPool] 已关闭'))
        return new Promise<T>((resolve, reject) => {
            this.queue.push({
                id: ++this.seq,
                payload,
                timeoutMs: timeoutMs && timeoutMs > 0 ? timeoutMs : undefined,
                resolve: resolve as (v: unknown) => void,
                reject,
            })
            this.pump()
        })
    }

    /** 当前在飞任务数（排队的 + 正在跑的）。 */
    get inflight(): number {
        return this.queue.length + this.pending.size
    }

    private spawn(): void {
        const worker = new Worker(this.entry, this.workerOptions)
        worker.on('message', (m: unknown) => this.onMessage(worker, m))
        worker.on('error', (e) => this.onWorkerError(worker, e))
        worker.on('exit', (code) => this.onWorkerExit(worker, code))
        this.workers.push(worker)
        this.idle.push(worker)
        this.logger.debug(`[WorkerPool] worker 就绪：${this.entry}（pool=${this.workers.length}/${this.size}）`)
    }

    private pump(): void {
        while (this.queue.length > 0 && this.idle.length > 0) {
            const worker = this.idle.pop() as Worker
            const task = this.queue.shift() as QueuedTask
            this.pending.set(task.id, { resolve: task.resolve, reject: task.reject, worker })
            try {
                worker.postMessage({ id: task.id, payload: task.payload })
                if (task.timeoutMs) {
                    const timer = setTimeout(() => this.onTaskTimeout(worker, task.id), task.timeoutMs)
                    const p = this.pending.get(task.id)
                    if (p) p.timer = timer
                }
            } catch (e) {
                this.pending.delete(task.id)
                task.reject(new Error(`[WorkerPool] 投递失败：${String(e)}`))
                this.idle.push(worker)
            }
        }
    }

    private onMessage(worker: Worker, m: unknown): void {
        const msg = m as { id?: number; ok?: boolean; result?: unknown; error?: string }
        const id = typeof msg?.id === 'number' ? msg.id : undefined
        const p = id !== undefined ? this.pending.get(id) : undefined
        if (p && id !== undefined) {
            if (p.timer) clearTimeout(p.timer)
            this.pending.delete(id)
            if (msg.ok) p.resolve(msg.result)
            else p.reject(new Error(msg.error ?? '[WorkerPool] worker 返回错误'))
        } else {
            this.logger.warn(`[WorkerPool] 收到未知任务消息 id=${String(id)}`)
        }
        this.idle.push(worker)
        this.pump()
    }

    /** 任务超时：终止卡死 worker（触发 exit → dropWorker reject 卡死任务 + 重建 worker）。 */
    private onTaskTimeout(worker: Worker, id: number): void {
        const p = this.pending.get(id)
        if (!p || p.worker !== worker) return
        this.logger.warn(`[WorkerPool] 任务超时，终止卡死 worker（id=${id}）`)
        void worker.terminate()
    }

    private onWorkerError(worker: Worker, e: Error): void {
        this.logger.warn(`[WorkerPool] worker error：${String(e)}`)
        this.dropWorker(worker)
        if (!this.closed) this.spawn()
    }

    private onWorkerExit(worker: Worker, code: number): void {
        this.logger.warn(`[WorkerPool] worker exit（code=${code}）`)
        this.dropWorker(worker)
        if (!this.closed) this.spawn()
    }

    /** 移除 worker：把 idle 中的该 worker 剔除；其在飞的 pending 任务 reject 并重排队（若未执行）。 */
    private dropWorker(worker: Worker): void {
        const i = this.idle.indexOf(worker)
        if (i >= 0) this.idle.splice(i, 1)
        const j = this.workers.indexOf(worker)
        if (j >= 0) this.workers.splice(j, 1)
        // 在飞任务（该 worker 收到的）reject；排队任务保留等待重建后的 worker
        for (const [id, p] of [...this.pending]) {
            if (p.worker === worker) {
                if (p.timer) clearTimeout(p.timer)
                this.pending.delete(id)
                p.reject(new Error(`[WorkerPool] worker 中断，任务取消 id=${id}`))
            }
        }
    }

    /** 终止全部 worker 并关闭池。 */
    async close(): Promise<void> {
        this.closed = true
        for (const [, p] of [...this.pending]) {
            if (p.timer) clearTimeout(p.timer)
            p.reject(new Error('[WorkerPool] 已关闭'))
        }
        this.pending.clear()
        this.queue.length = 0
        await Promise.allSettled(this.workers.map((w) => w.terminate()))
        this.workers.length = 0
        this.idle.length = 0
    }
}
