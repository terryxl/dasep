/**
 * 审批「通过后自动执行」的**场景数据**（测试数据的唯一来源）。
 *
 * 单测（`tests/effect-runner.test.ts`）与冒烟脚本都读这里，不在各处散写魔法值：
 * 一个场景 = 「单据长什么样」+「期望执行了吗 / 期望标记消费了吗」。
 *
 * ⚠️ 这里只是**数据**，不含断言逻辑；断言在测试里按场景逐条比对。
 * 正式逻辑在 `dasep-common/src/permission-approval/effect-runner.ts`。
 *
 * 科目余额表是真实样本：它的 `update` 在能力目录里（写类 ⇒ 需审批），`delete` 不在
 * （⇒ 授权直接拒，永远走不到 runner）。故这里只覆盖 update；delete 只测工具名解析。
 */

/** 场景用的表坐标（与 `data/permission-catalog.ts` 的 `toolId` 同源）。 */
export const APPROVAL_SCENARIO_TABLE = 'yonyou-prod.subject-balance'

/** 场景用的主键值（科目余额表 fixture 里真实存在的一行）。 */
export const APPROVAL_SCENARIO_ROW_ID = '1001'

/** 一个「审批通过后是否执行」的场景。 */
export interface WriteApprovalScenario {
    /** 场景名（用例标题直接用）。 */
    readonly name: string
    /** 被拦的物理工具名 = 授权 assetId（三段码 `<connectorId>.<entity>.<capability>`）。 */
    readonly toolName: string
    /** 建单时落的**完整入参**（执行依据）；`undefined` = 模拟旧版本单据（没存 args）。 */
    readonly args?: Record<string, unknown>
    /** 单据状态（裁决结果）。 */
    readonly status: 'pending' | 'approved' | 'rejected'
    /** 是否已消费过（`consumedAt` 有值）。 */
    readonly consumed?: boolean
    /** 期望：执行器被调用了几次。 */
    readonly expectExecuteCalls: number
    /** 期望：执行完成后是否被标记消费。 */
    readonly expectConsumed: boolean
    /** 期望：结果是否 `ok`（`false` = 需要人看原因的失败）。 */
    readonly expectOk: boolean
}

/** 全部场景（顺序即用例顺序）。 */
export const WRITE_APPROVAL_SCENARIOS: readonly WriteApprovalScenario[] = [
    {
        name: '通过 → 自动执行改级次',
        toolName: `${APPROVAL_SCENARIO_TABLE}.update`,
        args: { table: APPROVAL_SCENARIO_TABLE, id: APPROVAL_SCENARIO_ROW_ID, patch: { level: 2 } },
        status: 'approved',
        expectExecuteCalls: 1,
        expectConsumed: true,
        expectOk: true,
    },
    {
        name: '通过但已消费 → 不再执行（一单一次）',
        toolName: `${APPROVAL_SCENARIO_TABLE}.update`,
        args: { table: APPROVAL_SCENARIO_TABLE, id: APPROVAL_SCENARIO_ROW_ID, patch: { level: 2 } },
        status: 'approved',
        consumed: true,
        expectExecuteCalls: 0,
        expectConsumed: false,
        expectOk: true,
    },
    {
        name: '驳回 → 不执行',
        toolName: `${APPROVAL_SCENARIO_TABLE}.update`,
        args: { table: APPROVAL_SCENARIO_TABLE, id: APPROVAL_SCENARIO_ROW_ID, patch: { level: 2 } },
        status: 'rejected',
        expectExecuteCalls: 0,
        expectConsumed: false,
        expectOk: true,
    },
    {
        name: '还在待审 → 不执行（不是失败）',
        toolName: `${APPROVAL_SCENARIO_TABLE}.update`,
        args: { table: APPROVAL_SCENARIO_TABLE, id: APPROVAL_SCENARIO_ROW_ID, patch: { level: 2 } },
        status: 'pending',
        expectExecuteCalls: 0,
        expectConsumed: false,
        expectOk: false,
    },
    {
        name: '旧单据没有完整入参 → 无法自动执行（要人看原因）',
        toolName: `${APPROVAL_SCENARIO_TABLE}.update`,
        status: 'approved',
        expectExecuteCalls: 0,
        expectConsumed: false,
        expectOk: false,
    },
    {
        name: '不是写操作（导出）→ 不在本地执行',
        toolName: `${APPROVAL_SCENARIO_TABLE}.export`,
        args: { table: APPROVAL_SCENARIO_TABLE, id: APPROVAL_SCENARIO_ROW_ID },
        status: 'approved',
        expectExecuteCalls: 0,
        expectConsumed: false,
        expectOk: false,
    },
]
