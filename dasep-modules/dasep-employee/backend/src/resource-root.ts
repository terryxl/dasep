/**
 * 资源根目录解析（2026-11-01）—— 数字员工**文件类数据**的唯一基座。
 *
 * ## 为什么需要这个文件
 * 此前 `~/.dasep` 被**硬编码**在三处：员工长期记忆（`employee-state-store.stateRootDir`）、
 * 默认工作空间（`workspace-defaults.workspacesRoot`）、以及注释里的各种说明。用户要求能
 * 把「数字员工的全部文件」整体挪到一个自选目录（如 `D:\dasep-res`），结构不变、默认不变、
 * 历史数据不迁移 —— 于是把「根从哪来」收敛到这一个函数，上面三处只调它，不再各自拼路径。
 *
 * ## 布局（`<root>` 默认 = `~/.dasep`，自定义时整棵子树跟着走）
 * ```
 * <root>/employee/employees/<employeeId>/SELF.md   个人长期记忆（跨团队）
 * <root>/employee/teams/<teamId>/TEAM.md           团队长期记忆
 * <root>/employee/teams/<teamId>/<employeeId>.md   成员在本团队的记忆
 * <root>/workspaces/team-<slug>/…                  团队根（含 tasks/ 与 shared/）
 * <root>/workspaces/employee-<uuid>/               员工单聊工作目录
 * ```
 * **不在范围内**（刻意不动，见 `EmployeeStorageSettings` 注释）：`~/.dasep/storage/dasep.db`
 * （应用业务库，与其他模块共用）、`~/.dasep/dsh`（DSH profile / session）。
 *
 * ## 失效与缓存
 * 真源是 config.yml 的 `employeeModule.storage.resourceRoot`（`employee-settings-store` 每次
 * 现读文件、不缓存）。路径计算在会话创建、状态 md 读写、产物扫描里被**高频**调用，每次都去
 * 读 + 解析一遍 YAML 太浪费 —— 这里加一层 **2 秒 TTL** 缓存：改设置后最多 2 秒生效，
 * 不需要重启 DSH；`invalidateResourceRootCache()` 供写入方（设置页保存后 / RPC）立即失效。
 *
 * ## 失败口径（fail-open）
 * 配置读不出 / 配了个相对路径 / 盘符语法不合法 → **一律回落默认 `~/.dasep`**。宁可数据落在
 * 默认位置（用户找得到），也不要因为一个脏设置让所有员工会话建不出工作目录。
 */
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { getEmployeeModuleSettings } from './employee-settings-store.ts'
import { getDefaultLogger } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee.resource-root')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/resource-root.ts' }

/** 缓存有效期：改设置 → 最多这么久后所有路径计算按新根走。 */
const CACHE_TTL_MS = 2000

let cachedAt = 0
let cachedRoot = ''

/** 默认资源根：`~/.dasep`（与 DSH profile / storage 同根，便于整体备份）。 */
export function defaultResourceRoot(): string {
    return join(homedir(), '.dasep')
}

/** 让下一次 `resourceRootDir()` 重新读配置（设置保存后调用，避免 2 秒窗口）。 */
export function invalidateResourceRootCache(): void {
    cachedAt = 0
    cachedRoot = ''
}

/**
 * 生效的资源根目录（绝对路径）。
 *
 * 空配置 / 非绝对路径 → `~/.dasep`。**不建目录**（调用方 `ensureDir` 自己决定要不要建）。
 */
export function resourceRootDir(): string {
    const now = Date.now()
    if (cachedRoot !== '' && now - cachedAt < CACHE_TTL_MS) return cachedRoot
    let root = defaultResourceRoot()
    try {
        const configured = (getEmployeeModuleSettings().storage?.resourceRoot ?? '').trim()
        if (configured !== '' && isAbsolute(configured)) root = configured
    } catch (err) {
        // 配置读失败：用默认根（下面的缓存会记住默认值，2 秒后重试读配置）。
        log().warn('资源根配置读取失败，回落默认 ~/.dasep（2 秒后重试）', { where: `${WHERE.file}#resourceRootDir`, fields: { error: String(err) } })
    }
    cachedRoot = root
    cachedAt = now
    return root
}

/** 员工状态 md 根：`<root>/employee`。 */
export function employeeStateRoot(): string {
    return join(resourceRootDir(), 'employee')
}

/** 默认工作空间根：`<root>/workspaces`。 */
export function employeeWorkspacesRoot(): string {
    return join(resourceRootDir(), 'workspaces')
}
