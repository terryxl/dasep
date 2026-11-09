/**
 * 进程级单调时间戳（2026-11-09，B10）。
 *
 * 背景：`chat-store` / `task-board-store` 各自有一份 `lastTs + 1` 兜底的 `nextTs()`，
 * 但 `lastTs` 只在进程内累积，**启动时不读库里的最大值**。系统时间被 NTP 往回拨
 * （或用户手工改了系统时间）后重启，新行的时间戳会小于库里已有行：
 *  - 群聊 `ORDER BY created_at DESC` 取最近一页取不到它；
 *  - 前端 `after=<最后一条 id>` 的增量轮询永远跨不过这条，表现为“群聊停更”。
 *
 * 本模块在**首次取号**时读一次库内 MAX(created_at) 作种子，此后纯内存递增。
 * 首次查询失败（表还没建）时不落种子、下次再试，绝不让取号失败影响写入。
 *
 * 两份 `nextTs` 合并到这里（原 O8）。
 */
import { getDefaultLogger, type IAppDb } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee.store')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/db/ts-clock.ts' }

/** 只接受内部常量表名，杜绝把外部字符串拼进 SQL。 */
const MONOTONIC_TABLES = {
    chat: { table: 'dasep_chat_message', column: 'created_at' },
    task: { table: 'dasep_task', column: 'created_at' },
} as const

export type MonotonicTable = keyof typeof MONOTONIC_TABLES

let lastTs = 0
const seeded = new Set<MonotonicTable>()

/**
 * 取一个严格单调递增的毫秒时间戳。
 *
 * @param db - 共享 IAppDb（与业务读写同一条连接）
 * @param which - 取号用途（决定首次播种查哪张表）；chat / task **共用同一个计数器**，
 *                保证两种行落库后的时间序不会互相穿插。
 */
export async function nextMonotonicTs(db: IAppDb, which: MonotonicTable): Promise<number> {
    if (!seeded.has(which)) {
        const meta = MONOTONIC_TABLES[which]
        try {
            const rows = await db.query<{ m: number | null }>(`SELECT MAX(${meta.column}) AS m FROM ${meta.table}`)
            lastTs = Math.max(lastTs, Number(rows[0]?.m ?? 0))
            seeded.add(which)
        } catch (err) {
            // 首启 / 迁移中：表可能还没建。保持未播种，下一次调用再试。
            log().warn('时间戳种子读取失败（表可能尚未创建，按内存时钟继续）', {
                where: `${WHERE.file}#nextMonotonicTs`,
                table: meta.table,
                error: String(err),
            })
        }
    }
    // 时钟回拨：Date.now() 可能小于 lastTs，用 lastTs + 1 兜底保证新行仍排在旧行之后。
    const now = Math.max(Date.now(), lastTs + 1)
    lastTs = now
    return now
}
