/**
 * 配置（core 侧的唯一配置面）。
 *
 * ★ 为什么配置在 core 里而不是读文件：
 *  - 落盘位置是主程序的 `~/.dasep/dasep-desktop/config.yml`，读它要 YAML 库、
 *    还要知道键名规范 —— 这些都是**部署知识**，属于宿主，不属于 core（I10）。
 *  - 所以 core 只声明一个强类型的 `ForgeConfig` + 白名单钳制，宿主负责"从哪读、怎么热更"。
 *  - 设置页（设置 · 契约生成）写的是同一个顶层键 `openapiForge`，宿主按 mtime 热读。
 *
 * 钳制的意义：设置页可能写进 `attributionWindowMs: 0` 或字符串，而这个值直接决定
 * 覆盖报告把"访问过但没请求"算成缺口 —— 脏值会让缺口统计静默失真，宁可回落到默认。
 */
export interface ForgeConfig {
  /** 单个候选地址的探测超时（毫秒）。 */
  probeTimeoutMs: number
  /** 页面归属窗口（毫秒）：请求时间落在某次页面访问后多久内，算作该页产生的请求。 */
  attributionWindowMs: number
  /**
   * 是否保留浏览器登录态（profile 目录持久化）。
   * 默认 **false**：每次录制用临时 profile，结束即删 —— 本技能不替用户保存登录信息。
   */
  keepLogin: boolean
  /** 重录时是否追加进同一语料目录（true = 多次录制合并，便于补覆盖）。 */
  mergeCorpus: boolean
  /** 是否允许 LLM 改写描述（false = 只用规则生成；模型不可用时本来就回退规则）。 */
  llmEnhance: boolean
  /**
   * 录制时是否自动登录（默认 false：由用户自己登录）。
   * 开启后录制会从「设置 · 业务系统」的加密凭据取账号密码填表并点登录；
   * 匹配依据仍是 systemId → system_code → 同 origin，绝不跨系统试密码。
   */
  autoLogin: boolean
  /** 录制时是否自动遍历页面（默认 false：由用户自己点）。 */
  autoCrawl: boolean
  /**
   * 工作目录（**绝对路径**）：`openapi-forge/` 产物（build / coverage / draft / corpus）
   * 全部写在这下面。空字符串 = 用进程当前目录（进程 cwd 不可控时务必显式配）。
   */
  workspaceDir: string
}

export const DEFAULT_CONFIG: ForgeConfig = {
  probeTimeoutMs: 8_000,
  // 60s：慢系统"点完等一会儿才发请求"很常见，窗口给小了会把真实请求算成缺口
  attributionWindowMs: 60_000,
  keepLogin: false,
  mergeCorpus: true,
  llmEnhance: true,
  autoLogin: false,
  autoCrawl: false,
  workspaceDir: '',
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function asBool(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}

/**
 * 用外部补丁覆盖配置（白名单字段 + 范围钳制，未知键丢弃）。
 * 返回真正生效的配置，便于宿主/设置页核对"写进去的和读出来的一致"。
 */
export function applyForgeConfig(patch: unknown): ForgeConfig {
  const src = (typeof patch === 'object' && patch !== null ? patch : {}) as Record<string, unknown>
  cfg = {
    probeTimeoutMs: clampInt(src.probeTimeoutMs, 2_000, 30_000, DEFAULT_CONFIG.probeTimeoutMs),
    attributionWindowMs: clampInt(src.attributionWindowMs, 1_000, 600_000, DEFAULT_CONFIG.attributionWindowMs),
    keepLogin: asBool(src.keepLogin, DEFAULT_CONFIG.keepLogin),
    mergeCorpus: asBool(src.mergeCorpus, DEFAULT_CONFIG.mergeCorpus),
    llmEnhance: asBool(src.llmEnhance, DEFAULT_CONFIG.llmEnhance),
    autoLogin: asBool(src.autoLogin, DEFAULT_CONFIG.autoLogin),
    autoCrawl: asBool(src.autoCrawl, DEFAULT_CONFIG.autoCrawl),
    workspaceDir: typeof src.workspaceDir === 'string' ? src.workspaceDir.trim() : DEFAULT_CONFIG.workspaceDir,
  }
  return cfg
}

let cfg: ForgeConfig = { ...DEFAULT_CONFIG }

/** 当前生效配置（只读快照）。 */
export function getForgeConfig(): ForgeConfig {
  return cfg
}

/** 回到默认（测试/卸载宿主时用）。 */
export function resetForgeConfig(): void {
  cfg = { ...DEFAULT_CONFIG }
}
