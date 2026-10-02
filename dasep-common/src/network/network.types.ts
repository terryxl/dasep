/**
 * 网络统一检测契约（dasep-common，零依赖）。
 *
 * 由 `dasep-core/network/NetworkMonitor` 实现、宿主装配挂 `ctx.dasepNetwork`。
 * 单一权威状态 `online / offline`（OS 网卡 + 云端探测聚合判定）；断网时网络请求
 * 经 {@link DasepNetworkMonitor.isOnline} 闸门短路；状态变化发进程内事件 +
 * 上抛 UI（`kind: network.offline / network.online`）。
 */

/** 网络状态。 */
export type NetworkStatus = 'online' | 'offline'

/** 网络统一检测：判定 online/offline，状态变化可订阅。 */
export interface DasepNetworkMonitor {
    /** 当前状态（初始 online——探测前不误判断网）。 */
    readonly status: NetworkStatus
    /** 是否在线（网络闸门用：offline 时请求发起前短路）。 */
    isOnline(): boolean
    /**
     * 订阅状态变化（online↔offline 切换时触发一次）。返回注销函数。
     * @param cb 收到新状态。
     */
    on(event: 'change', cb: (status: NetworkStatus) => void): () => void
    /** 启动探测（幂等）。 */
    start(): void
    /** 停止探测并清理（宿主退出）。 */
    stop(): void
}

/** 进程内网络事件名（host 订阅状态变化后 emit；各模块订阅做恢复 / 降级）。 */
export const NETWORK_ONLINE_EVENT = 'dasep/network/online'
export const NETWORK_OFFLINE_EVENT = 'dasep/network/offline'
