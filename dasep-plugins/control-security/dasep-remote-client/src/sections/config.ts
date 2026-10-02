/** 远端管控面客户端契约（§3.1.1：契约独立于装配入口）。 */

/** cordis.yml 中声明的全部配置项 */
export interface RemoteClientConfig {
  /** 官方 SaaS 或客户自研管控面地址（默认 空） */
  endpoint?: string
  /** poll=HTTP 轮询；ws=长连接（默认 poll） */
  connect_mode?: string
  /** 轮询周期（connect_mode=poll）（默认 30000） */
  poll_interval_ms?: number
  /** 单次请求超时（默认 10000） */
  request_timeout_ms?: number
  /** 断线退避上限（默认 300000） */
  max_backoff_ms?: number
  /** 远程指令签名校验与重放防护（默认 true） */
  verify_command_signature?: boolean
}
