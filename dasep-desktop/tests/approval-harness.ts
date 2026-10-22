/**
 * 测试用审批中枢装配 —— **生产装配的镜像**，供依赖中枢判定数据的测试使用。
 *
 * 生产链：`host/dasep-approval-store.ts` `createApprovalCenter()` + `setApprovalCenter()`
 * → dasep-business `registerBusinessTools()` 把写类工具声明注册进 registry。
 *
 * 测试里没有 db / webServer / 真闸门；而 `data/table-query.ts` 只读
 * `getApprovalCenter()?.registry` 取判定数据（`businessDecisionData()`），故：
 * - `registry` 用 dasep-core 的 `createApprovalToolRegistry()` **真实件**，逐条
 *   `register(buildBusinessWriteRegistrations())`；
 * - `gate` / `store` / `methods` / `scanner` 给 **stub**（测试不碰这些）；
 * - `setApprovalCenter` 设进程级单例。node --test 每测试文件独立子进程，
 *   在该文件 import 之后、test 之前调用 `installTestApprovalCenter()` 即生效。
 */

import { createApprovalToolRegistry, setApprovalCenter } from '../../dasep-core/dist/index.js'
import type { ApprovalCenter } from '../../dasep-core/dist/index.js'
import { buildBusinessWriteRegistrations } from '../../dasep-modules/dasep-business/backend/src/approval/register.ts'

/** 装配测试用审批中枢并设为进程级单例（幂等可重放）。 */
export function installTestApprovalCenter(): void {
    const registry = createApprovalToolRegistry()
    for (const registration of buildBusinessWriteRegistrations()) {
        registry.register(registration)
    }
    setApprovalCenter({
        registry,
        gate: {} as ApprovalCenter['gate'],
        store: {} as ApprovalCenter['store'],
        methods: {} as ApprovalCenter['methods'],
        scanner: {} as ApprovalCenter['scanner'],
        dispose: () => {},
    } as unknown as ApprovalCenter)
}
