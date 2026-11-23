/**
 * 资产授权内存仓（skill + connector，本期；prompt 不接）。
 *
 * ## 它解决什么
 *
 * 静态 mock（data/asset-auth.mock.ts）只能给一份固定白名单，无法演示「自装 → 审核中 →
 * 通过/拒审」这条链。本仓把白名单做成**进程内可变单例**：
 * - 初始从 MOCK_AUTH_ASSETS 种子载入；
 * - `submit()`：自装（企业态需审）→ 置 pending（审核中）；
 * - `resolve()`：mock 一键通过/拒审 → 翻 granted / rejected（真实场景这一步由
 *   `dasep.approval/ticket/respond` 终态收口触发，本期先本地直翻）；
 * - `snapshot()`：给 DSH 闸门 `fetchPermissionSnapshot` 消费；
 * - `listStates()`：给市场 UI 打标（granted/pending/denied）。
 *
 * ## 进程位置
 *
 * 仓是 **DSH host 进程**的模块单例（与 dasep-skill-guard / 安装 RPC 同进程）。市场 UI
 * 经 `dasep-asset-auth` RPC 读 `listStates()`；前端不直接碰本模块。
 *
 * ## 云接通后
 *
 * 真源换成云端 `AuthorizedAssetsDto` + 本地快照，本仓退化为「读云结果的内存视图」，
 * `submit/resolve` 改为上行单据。闸门 / UI 的读接口形状不变。
 */
import {
    MOCK_AUTH_ASSETS,
    MOCK_CONNECTORS,
} from '../data/asset-auth.mock.ts'
import { businessApprovalPolicy } from '@dasep-ai/common'
import type { AuthorizationEntry, InstallState } from '@dasep-ai/common'
import { listForgeAuthorizationEntries, listForgeConnectorIds, listForgeOperations } from './forge-operation-catalog.ts'

/** UI 用的资产态（市场卡片 / 详情 / 斜杠目录共用）。 */
export interface AssetAuthView {
    assetId: string
    kind: 'skill' | 'connector'
    name: string
    /** 审核态：granted=已授权可用；pending=审核中；rejected/revoked=不可用。 */
    state: Exclude<InstallState, 'discovered' | 'installed'>
    /** effect='deny' 的置灰。 */
    denied: boolean
}

type EntryMap = Map<string, AuthorizationEntry>

/** 以 name 为键建索引（name 是 skill/connector 的稳定标识）。 */
function seed(): EntryMap {
    const m: EntryMap = new Map()
    for (const a of MOCK_AUTH_ASSETS) {
        m.set(`${a.kind}:${a.name}`, { ...a })
    }
    return m
}

let entries: EntryMap = seed()

const key = (kind: 'skill' | 'connector', name: string): string => `${kind}:${name}`

/** 是否已连云（闸门开启）。未连云时仓不参与判定（闸门返回 null）。 */
let cloudLinked = false
export function setCloudLinked(v: boolean): void {
    cloudLinked = v
}
export function isCloudLinked(): boolean {
    return cloudLinked
}

/**
 * 自装提交审核（企业态 + 需审时由安装 RPC 调用）。
 * - 已存在条目：不重复建单，原样返回当前态；
 * - 新条目：置 pending（审核中），effect=allow。
 */
export function submitForReview(kind: 'skill' | 'connector', name: string): AssetAuthView {
    const k = key(kind, name)
    let e = entries.get(k)
    if (!e) {
        e = { assetId: `${kind}/${name}`, kind, name, installState: 'pending', effect: 'allow' }
        entries.set(k, e)
    } else if (e.installState === 'discovered' || e.installState === 'installed') {
        e.installState = 'pending'
    }
    return toView(e)
}

/**
 * mock 裁决通过/拒审（真实场景由审批单终态收口调用）。
 * - approve → installState='granted'；reject → installState='rejected'。
 */
export function resolveAsset(assetId: string, decision: 'approve' | 'reject'): AssetAuthView | null {
    const e = [...entries.values()].find((x) => x.assetId === assetId)
    if (!e) return null
    e.installState = decision === 'approve' ? 'granted' : 'rejected'
    e.effect = decision === 'approve' ? 'allow' : 'deny'
    return toView(e)
}

/** 全量态（市场 UI 打标用）。 */
export function listStates(): AssetAuthView[] {
    return [...entries.values()]
        .filter((e) => e.kind === 'skill' || e.kind === 'connector')
        .map(toView)
}

/** 给闸门的授权清单（仅 granted/allow 被视为可用；pending/revoked/deny 一律不可用）。 */
export function authAssetsForGate(): readonly AuthorizationEntry[] {
    return [...entries.values()]
}

/** 闸门快照（与 ApprovalGateSnapshot 同形）。 */
export function buildGateSnapshot() {
    // ★ 操作目录 + 授权条目都来自已部署的 forge 连接器清单（不是空数组）：
    //   空目录会让 `toApprovalSubject` 认不出 `openapi_…` 物理工具名（删除/修改永远"不审"）；
    //   空授权会让 fail-closed（无条目=拒绝）把 list 也一起拒掉（开闸即全锁）。
    //   每次调用都重读清单 —— 生成 / 删除工具之后立刻生效，不需要重启。
    const forgeOps = listForgeOperations()
    const forgeConnectors = listForgeConnectorIds().map((connectorId) => ({ connectorId }))
    // ★ 策略与身份同源：`config/business-approval.json`（mtime 缓存 ⇒ 用户手改即生效）。
    //   以前这里是 `MOCK_APPROVAL_POLICY + MOCK_SCOPE`（第二份策略真源，且审核人写死 role:admin）。
    const policy = businessApprovalPolicy()
    return {
        approvalPolicy: policy,
        scope: {
            merchantId: policy.merchantId,
            departmentId: policy.departmentId,
            userId: policy.userId,
        },
        operations: forgeOps,
        connectors: [...MOCK_CONNECTORS, ...forgeConnectors],
        assets: [...authAssetsForGate(), ...listForgeAuthorizationEntries()],
        /**
         * ★ **本地形态只管业务操作**。skill / connector 的授权真源在云端
         * （`AuthorizedAssetsDto`），本地没有清单；若在这里也按 fail-closed 判，
         * 所有已装技能会立刻变成"未授权"而全部不可用。
         * 闸门看到这个标记时，对非 operation 的 subject 一律放行（不建单、不拦）。
         */
        localOperationOnly: true,
    }
}

function toView(e: AuthorizationEntry): AssetAuthView {
    const st = e.installState ?? 'discovered'
    return {
        assetId: e.assetId,
        kind: e.kind === 'skill' ? 'skill' : 'connector',
        name: e.name,
        state: st === 'granted' ? 'granted' : st === 'pending' ? 'pending' : 'rejected',
        denied: e.effect === 'deny',
    }
}
