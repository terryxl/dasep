/**
 * 网络统一检测实现（dasep-core / network）——`ctx.dasepNetwork` 的宿主实现。
 *
 * 判定 `online / offline`（单一权威状态）：**OS 网卡 + 云端探测**聚合——
 *  - OS 层：`os.networkInterfaces()` 存在非环回、非 down 的活动网卡（无网卡 = 离线）；
 *  - 云端探测：周期对 `baseUrl` 发轻量探活（GET `/health`，短超时）。
 *
 * 判定规则（保守、不因单次抖动误判断网）：
 *  - **OS 无活动网卡 → 离线**（最明确的断网信号，立即判）；
 *  - 有网卡 + 配置了云端 → 云端探测**连续失败**（默认 2 次）才判离线；
 *    失败未达阈值保持原状态（避免单次网络抖动把状态打翻）；
 *  - 有网卡 + 未配置云端（单机无云）→ 在线（本地能力可用）。
 *
 * 状态变化 `change` 事件由 host 订阅：上抛 UI（`network.offline / network.online`）
 * 并 emit `dasep/network/online|offline`（各模块订阅恢复 / 降级）。网络闸门
 * `isOnline()` 供 `DasepHttpClient.networkGuard` 注入（离线短路，不发起请求）。
 */
import os from 'node:os'
import type { DasepNetworkMonitor, NetworkStatus } from '@dasep-ai/common'

export interface NetworkMonitorOptions {
    /** 云端 baseUrl（探测目标）；未提供则只做 OS 网卡判定。 */
    baseUrl?: string
    /** 云端探测间隔（ms），默认 15_000。 */
    probeIntervalMs?: number
    /** 云端探测超时（ms），默认 3_000。 */
    probeTimeoutMs?: number
    /** 云端探测连续失败多少次判离线，默认 2。 */
    offlineAfter?: number
}

type ChangeListener = (status: NetworkStatus) => void

export class NetworkMonitor implements DasepNetworkMonitor {
    private readonly baseUrl?: string
    private readonly probeIntervalMs: number
    private readonly probeTimeoutMs: number
    private readonly offlineAfter: number
    private _status: NetworkStatus = 'online'
    private readonly listeners = new Set<ChangeListener>()
    private timer?: ReturnType<typeof setInterval>
    private cloudFailures = 0
    /** 防异步重入：上一轮 evaluate 未结束（探测未完成）时跳过本轮，避免并发探测 / 计数竞争。 */
    private probing = false

    constructor(options: NetworkMonitorOptions = {}) {
        this.baseUrl = options.baseUrl
        this.probeIntervalMs = options.probeIntervalMs ?? 15_000
        this.probeTimeoutMs = options.probeTimeoutMs ?? 3_000
        this.offlineAfter = options.offlineAfter ?? 2
    }

    get status(): NetworkStatus {
        return this._status
    }

    isOnline(): boolean {
        return this._status === 'online'
    }

    on(event: 'change', cb: ChangeListener): () => void {
        if (event !== 'change') return () => {}
        this.listeners.add(cb)
        return () => this.listeners.delete(cb)
    }

    start(): void {
        if (this.timer) return
        void this.evaluate() // 立即判一次
        // 常驻周期探测：`probing` 守卫保证上一轮未结束则跳过本轮（不并发）。
        // 单次探测受 probeTimeoutMs 约束（≤3s），远小于默认间隔 15s；stop() 才清 timer。
        this.timer = setInterval(() => {
            if (this.probing) return // 上一轮还在探测，跳过（防重入）
            void this.evaluate()
        }, this.probeIntervalMs)
    }

    stop(): void {
        if (this.timer) clearInterval(this.timer)
        this.timer = undefined
    }

    /** 判定并派发状态变化（仅切换时触发一次 change）。 */
    private async evaluate(): Promise<void> {
        if (this.probing) return
        this.probing = true
        try {
            const status = await this.detect()
            if (status === this._status) return
            this._status = status
            for (const cb of [...this.listeners]) cb(status)
        } finally {
            this.probing = false
        }
    }

    /** 探测：OS 无网卡 → 离线；有网卡 → 云端连续失败达阈值才离线。 */
    private async detect(): Promise<NetworkStatus> {
        if (!this.hasActiveInterface()) {
            this.cloudFailures = 0
            return 'offline'
        }
        // 无云端探测目标（单机）：在线
        if (!this.baseUrl) {
            this.cloudFailures = 0
            return 'online'
        }
        // 云端探测：成功清零失败计数 → 在线；失败累积，达阈值 → 离线
        const ok = await this.probeCloud()
        if (ok) {
            this.cloudFailures = 0
            return 'online'
        }
        this.cloudFailures += 1
        if (this.cloudFailures >= this.offlineAfter) return 'offline'
        return this._status // 失败未达阈值：保持原状态，不因单次抖动误判
    }

    /** 云端轻量探活（GET /health，短超时）。 */
    private async probeCloud(): Promise<boolean> {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), this.probeTimeoutMs)
        try {
            const res = await fetch(`${this.baseUrl!.replace(/\/+$/, '')}/health`, {
                method: 'GET',
                signal: controller.signal,
            })
            return res.ok
        } catch {
            return false
        } finally {
            clearTimeout(timer)
        }
    }

    private hasActiveInterface(): boolean {
        const ifaces = os.networkInterfaces()
        for (const name of Object.keys(ifaces)) {
            for (const info of ifaces[name] ?? []) {
                if (!info) continue
                if (info.internal) continue // 跳过环回
                if (!info.address) continue
                return true
            }
        }
        return false
    }
}

/** 工厂（推荐入口，返回契约接口便于注入）。 */
export function createNetworkMonitor(options: NetworkMonitorOptions = {}): DasepNetworkMonitor {
    return new NetworkMonitor(options)
}
