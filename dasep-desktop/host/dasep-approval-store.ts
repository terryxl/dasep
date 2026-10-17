/**
 * dasep-approval-store —— 业务审核单存储（DSH 进程侧装配，cordis 插件）。
 *
 * 职责：与 `dasep-meta` 同款，打开与 DSH storage-sqlite 共用的库文件（`~/.dasep/dsh/
 * storages/sqlite/main.db`，`DASEP_DSH_HOME` 可覆盖），幂等建 `dasep_approval_task` 表，
 * 创建并持有 `IApprovalTaskStore` 单例 —— **不挂 RPC**（查询/回应的入口走 dasep-tools
 * 通道 `approval/ticket-list`，前端统一 `src/services/client.ts`）。
 *
 * 谁读这个单例：
 * - `dasep-tools`（DSH 进程）→ `createDasepToolsController` 的 `approval/ticket-list`；
 * - 闸门（guards.ts 业务 HITL 分支）建单 / C3d 短路放行。
 *
 * 与 `dasep-meta` 的关系：**各自 open 同一个库文件**（SQLite WAL 支持多连接，
 * 只建 `dasep_` 前缀表，不碰 DSH 的 units / u_* 表与 user_version）。
 *
 * ⚠️ 装配顺序：本插件必须在 `dasep-tools` **之前**激活（`scripts/dev-all.js` 的
 * `DASEP_HOST_PLUGINS` 数组顺序即 profile insert 顺序）；即便如此，`dasep-tools` 仍
 * **惰性取用**（`getApprovalTaskStore()` 每次调用时读，未就绪返回 null 并报「未初始化」）——
 * async apply 不保证先完成，不能假设时序。
 */
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import {
    createAppDbAt,
    ensureApprovalTaskSchema,
    createApprovalTaskStore,
} from '../../dasep-storage/dist/index.js'
import type { IApprovalTaskStore } from 'dasep-common'
import { getDefaultLogger } from 'dasep-common'

export const name = 'dasep-approval-store'

/** 日志定位（LogWhere 同款：仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-desktop/host/dasep-approval-store.ts', fn: 'apply' }

/** 进程级默认 logger（惰性取用，同 dasep-meta）。 */
const log = () => getDefaultLogger('dasep-approval-store')

/** 与 DSH storage-sqlite 共用的库文件路径（与 dasep-meta 同规则，DASEP_DSH_HOME 可覆盖）。 */
function resolveDbPath(): string {
    const home = process.env.DASEP_DSH_HOME?.trim() || join(homedir(), '.dasep', 'dsh')
    return join(home, 'storages', 'sqlite', 'main.db')
}

/** 模块级 DAO 单例（连接由 IAppDb 维持；未初始化返回 null）。 */
let approvalTaskStore: IApprovalTaskStore | null = null

/** 取业务审核单 DAO（未初始化返回 null —— 调用方惰性处理，不抛）。 */
export function getApprovalTaskStore(): IApprovalTaskStore | null {
    return approvalTaskStore
}

/** 装配：打开库 → 幂等建表 → 创建 DAO 单例。 */
export async function apply(): Promise<void> {
    const dbPath = resolveDbPath()
    mkdirSync(dirname(dbPath), { recursive: true })
    const db = createAppDbAt(dbPath)
    await db.open()
    const created = await ensureApprovalTaskSchema(db)
    approvalTaskStore = createApprovalTaskStore(db)
    log().debug(`审批单库就绪：${dbPath}（${created ? '已建表' : '表已存在，跳过'}）`, {
        where: `${WHERE.file}#apply()`,
        dbPath,
        created,
    })
}
