/**
 * 资产授权（prompt / skill / agent-pack / connector / **operation**）的契约层。
 *
 * 口径：plugin.zh.md §4 第 8 项（`dasep-rbac` 是授权判定唯一 owner）、第 14 项
 * （`dasep-skill-guard` 是 skill/连接器使用强制点）。登录 / 打开系统时主动拉取
 * **当前用户**全部授权资产清单（MAC 加密 API），每次使用 skill/连接器前做判定，
 * 不过即拦截。
 *
 * ## 存储口径（本文件只管契约与纯函数，不管 IO）
 *
 *  - **内存**：直接用现有内存存储的 `set/get`（`ctx.dasepSecrets`），整包存
 *    `AuthorizedAssetsDto`，业务每次判定先 `get` 出来。**不新建内存 store 类**。
 *  - **快照**：本地 storage 提供 `IAuthorizationSnapshotStore`（落盘兜底），云端
 *    失败时读快照 → 写内存。判定逻辑是纯函数（`createAuthorizationAccess`），
 *    不碰 IO，只在 `get` 出的数据上工作。
 *
 * ## 授权 ≠ 额度 ≠ 审核 ≠ 护栏（L-7）
 *
 * 本文件只处理「这个用户能不能用这个资产」（授权）。配额（entitlement）、审核
 * （approval，见 `approval-policy.types.ts`）、护栏（guardrail）是另外三层，
 * 四者取交集，任一不过即拦截。
 *
 * ## ★ kind 收敛为五类（§6.2 裁决，2026-10-15）
 *
 * **可授权 kind 就 5 种**：`prompt` / `skill` / `agent-pack` / `connector` / `operation`。
 * `module`（系统模块）与 `view`（表单）**降为纯目录**（`asset-catalog.types.ts`）——
 * 它们回答「这是什么、归在哪」，**不产生 `AuthorizationEntry`**。
 *
 * | 层 | 是授权对象吗 | 作用 |
 * |---|---|---|
 * | `connector` | ✅（**容器**级：整个系统可用 / 不可用） | 「这个员工完全用不了飞书」 |
 * | `operation` | ✅（**最小粒度** = 一个 MCP 工具） | **主战场** —— 逐工具授权 |
 * | `module` / `view` | ❌（分类 / 分组） | 树二级分组、批量勾选的 UI 分组、审核卡标题的一段 |
 *
 * **为什么不给 `module` / `view` 授权对象身份**（都指向「单一真源」）：
 * ① 会造出第二条表达同一件事的路（`yonyou-erp-prod.gl` 授权 ≡ 其下 operation 逐个授权），
 * 两条路并存就得再定「谁优先」，而这套规则没有任何业务场景在要它；
 * ② 「批量勾选」是 **UI 交互**，不是数据模型（勾完仍逐条 `operation` 落库）；
 * ③ 「只准用总账」照样表达得出来 —— `gl.*` 那几条置 `allow`、其余置 `deny`（`deny` 已有优先级）。
 *
 * **授权粒度是两级**：`connector` → `operation`，判定时**回落到最具体的一条**
 * （动作 → 连接器；`deny` 优先、`mandatory` 不可解）。
 * ⚠️ 这是**资产维度内的粒度回落**，与 §2.2 的**主体四层求解**是两回事，别混。
 *
 * 口径：`docs/dasep/unified-permission-rbac.zh.md` §6.2。
 */

import type { AuthorizedAssetsDto } from '../dtos/authorization.dto.ts'
import type { MaskKind } from '../schema/view.types.ts'

/**
 * 资产授权类型。★ 共 **5 种**（§6.2）。
 *
 * `module` / `view` **不在此列** —— 它们是目录（`asset-catalog.types.ts`），不是授权对象。
 * ⚠️ 与 `ApprovalSubject.kind`（被审对象）**不是同一套词表**：那个含技能 / 提示词包 /
 * 连接器 / 模型产出等语义类别，是「审什么」；这里是「授权什么」。
 */
export type AuthorizedAssetKind =
    | 'prompt' // 提示词 / 提示词包（商户自创，§4.1）
    | 'skill' // 技能（本地 / 市场 / 本地导入，§4.2）
    | 'agent-pack' // 预设技能包（= 一组 skill/prompt 的命名集合，内部资产经 includes 展开）
    | 'connector' // 连接器实例（★ 容器：整个系统可用 / 不可用，§4.5）
    | 'operation' // ★ 容器内的可授权动作 = 一个业务系统 MCP 工具（最小粒度，主战场）

/** 授权清单覆盖的全部资产类型，顺序即约定顺序。 */
export const AUTHORIZED_ASSET_KINDS: readonly AuthorizedAssetKind[] = [
    'skill',
    'connector',
    'prompt',
    'agent-pack',
    'operation',
] as const

/* ── §6.2 新增的取值类型：归属 / 来源 / 安装态 / 数据范围 / 字段策略 ─────────────── */

/**
 * 这条授权**来自哪一层**（§2.2 的四层求解顺序）。
 * 供 UI 解释「为什么我能用」（如授权台展示「来自部门：销售部」）。
 */
export interface SubjectRef {
    kind: 'merchant' | 'department' | 'team' | 'user'
    id: string
}

/** 资产来源（§4.4）。 */
export type AssetOrigin = 'official' | 'market' | 'cloud-aggregated' | 'local-import'

/** 安装态（资产维度）。⚠️ 冗余一份便于 UI，**真源不在此表**（§3.2 G6）。 */
export type InstallState = 'discovered' | 'pending' | 'granted' | 'installed' | 'revoked' | 'rejected'

/**
 * ★ **行级**数据范围（§4.3）。
 *
 * 仅业务系统类（`connector` / `operation`）有意义 —— 技能 / 提示词没有「行」。
 * 真值来自 `OperationDescriptor.defaultDataScope`（资产侧默认），
 * 本条授权可覆盖它（`AuthorizationEntry.dataScope`）。
 */
export type DataScope =
    | { readonly kind: 'all' } // 全部（无行级限制）
    | { readonly kind: 'self' } // 仅本人
    | { readonly kind: 'dept'; readonly includeSubtree?: boolean } // 本部门（可选含下级部门）
    | { readonly kind: 'named'; readonly tag: string } // 命名范围标签（如 'region:cn-east'），语义由上游解释

/**
 * ★ **列级**可见性 —— reflect 的表单字段权限的归口（与 `dataScope` 并列，§6.3.4）。
 *
 * 分工：**契约侧声明「哪些字段敏感」，授权侧定「这个人看不看得到」**。
 * 三条分别落到 `ResolvedView` 的不同位置（见 `schema/resolved.types.ts`）。
 */
export interface FieldPolicy {
    /** → `ResolvedField.readOnly` */
    readonly?: readonly string[]
    /** → `ResolvedColumn.hidden` / 表单不出现 */
    hidden?: readonly string[]
    /** → `ResolvedDetail.mask`（`MaskKind` 见 `schema/view.types.ts`） */
    masked?: Readonly<Record<string, MaskKind>>
}

/** 内存中授权清单的 set/get key（与 `ctx.dasepSecrets` 配合使用）。 */
export const AUTHORIZED_ASSETS_KEY = 'dasep.authorizedAssets'

/**
 * 内存授权条目（与云端 DTO `AuthorizedAssetDto` 同构，去掉租户字段）。
 * 不含明文机密。`expiresAt` 命中的临时授权在判定时按当前时间过滤，过期即不可用。
 */
export interface AuthorizationEntry {
    // ── 既有字段：**一个都不改**（向后兼容，旧报文可原样解析）──────────────────
    /** 稳定标识（安装 id / 资产 id）。判定按它寻址 */
    assetId: string
    kind: AuthorizedAssetKind
    /** 展示名 */
    name: string
    /** 授权时间（云端下发） */
    grantedAt?: string
    /** 临时授权到期时间（ISO 8601）；缺省 = 永久 */
    expiresAt?: string
    /** 连接器 action 白名单；缺省 = 该连接器全部 action 可用 */
    actions?: readonly string[]
    /** agent-pack 特有的内部资产 id 展开（skill/prompt）；授权 agent-pack 视同授权其内部资产 */
    includes?: readonly string[]

    // ── §6.2 新增（RB1）：归属 / 覆盖 / 范围 ──────────────────────────────────
    /** 这条来自哪一层（UI 解释「为什么我能用」） */
    subject?: SubjectRef
    /**
     * 允许 / 拒绝。缺省 `'allow'`（兼容旧报文 —— 旧清单里的条目一律是授权）。
     *
     * ⚠️ **`deny` 有优先级**：求值判定用（`deny` 压过 `allow`），
     * 且 `mandatory` 的 `deny` **下层不可解**（§2.2 规则 2）——
     * 这正是「删除订单」会得到 `block` 而不是 `ask` 的原因（它**根本到不了审批**）。
     */
    effect?: 'allow' | 'deny'
    /** 上层（merchant / department）标记，**下层不可解**（§2.2 规则 2） */
    mandatory?: boolean
    /** ★ **行级**：数据范围标签（§4.3；仅业务系统类有意义） */
    dataScope?: DataScope
    /** ★ **列级**：表单字段可见性（与 `dataScope` 并列，§6.3.4） */
    fieldPolicy?: FieldPolicy
    /** 来源（§4.4） */
    origin?: AssetOrigin
    /** 安装态（资产维度；**冗余一份便于 UI，真源不在此表** §3.2 G6） */
    installState?: InstallState
    /** 高危（写 / 导出 / 凭据）—— 决定 UI 配色与默认动作 */
    highRisk?: boolean
}

/**
 * 授权判定读面（**纯函数，不吃 IO**）。
 *
 * 在 `ctx.dasepSecrets.get(AUTHORIZED_ASSETS_KEY)` 取出的数据上构建；每次判定先取
 * 再查。清单按当前用户拉取，故判定不传 userId——清单本身就是「这个用户能用什么」。
 */
export interface AuthorizationAccess {
    /** 全部条目 */
    list(): readonly AuthorizationEntry[]
    /** 按类型过滤 */
    listByKind(kind: AuthorizedAssetKind): readonly AuthorizationEntry[]
    /** 按稳定标识寻址 */
    get(assetId: string): AuthorizationEntry | undefined
    /** 是否**直接**持有该 assetId 的授权（不含 agent-pack 展开） */
    can(assetId: string): boolean
    /** 是否可用该 assetId：直接授权，或经某个 agent-pack 的 includes 间接授权 */
    canUse(assetId: string): boolean
    /** 是否可用某类型下某个名字：按 assetId 或 name 匹配；agent-pack 的 includes 视同授权 */
    canUseBy(kind: AuthorizedAssetKind, name: string): boolean
    /** 清单版本（幂等） */
    revision(): string
    /** 条目数 */
    size(): number
}

/** 从内存取出的条目构建读面。同 assetId 重名时后出现者覆盖先出现者。 */
export function createAuthorizationAccess(
    entries: readonly AuthorizationEntry[],
    revision = '',
): AuthorizationAccess {
    const byId = new Map<string, AuthorizationEntry>()
    for (const entry of entries) byId.set(entry.assetId, entry)

    const notExpired = (e: AuthorizationEntry): boolean => {
        if (!e.expiresAt) return true
        const t = Date.parse(e.expiresAt)
        return Number.isNaN(t) || t > Date.now()
    }

    /** 某个 agent-pack 是否在 includes 里含某 assetId（展开授权）。 */
    const includedBy = (assetId: string): boolean => {
        for (const entry of byId.values()) {
            if (entry.kind === 'agent-pack' && entry.includes?.includes(assetId)) {
                if (notExpired(entry)) return true
            }
        }
        return false
    }

    const can = (assetId: string): boolean => {
        const e = byId.get(assetId)
        return e !== undefined && notExpired(e)
    }

    return {
        list: () => entries,
        listByKind: (kind) => entries.filter(e => e.kind === kind),
        get: (assetId) => byId.get(assetId),
        can,
        canUse: (assetId) => can(assetId) || includedBy(assetId),
        canUseBy: (kind, name) => {
            for (const e of byId.values()) {
                if (e.kind !== kind) continue
                if (!notExpired(e)) continue
                if (e.assetId === name || e.name === name) return true
            }
            return includedBy(name)
        },
        revision: () => revision,
        size: () => byId.size,
    }
}

/**
 * 授权清单的**本地快照**（落盘兜底）。
 *
 * 实现由 `dasep-storage` 提供；宿主装配后注入 `ctx.dasepAuthorizationSnapshot`。
 * 云端拉取成功 → `save(dto)`；云端失败 → `load()` 读快照写内存（返回 undefined 表示
 * 没有快照 / 从未成功过，调用方做显式降级提示）。快照是 A 类数据，可随时清空重建。
 */
export interface IAuthorizationSnapshotStore {
    /** 落快照（云端成功时；原子写） */
    save(dto: AuthorizedAssetsDto): void
    /** 读快照（云端失败兜底）；无快照 / 损坏返回 undefined */
    load(): AuthorizedAssetsDto | undefined
}

/**
 * 云端授权清单 SDK。
 *
 * 契约定义在 dasep-common；实现由管控面链路提供（`dasep-remote-client` 的
 * authorization 域），基于 `DasepHttpClient`，**自动带 MAC 加密签名** + scope 头
 * （merchantId / departmentId / userId）。`dasep-rbac` 的 `refreshAuthorizations`
 * 消费它：登录 / 打开系统时主动拉取。
 */
export interface DasepAuthorizationSdk {
    /** 拉取当前用户（identity scope）的全部授权资产清单 */
    fetchAuthorizedAssets(): Promise<AuthorizedAssetsDto>
}

/** 授权清单拉取结果（`refreshAuthorizations` 的返回值，供调用方做降级提示）。 */
export interface AuthorizationRefreshResult {
    /** cloud=云端拉到并装配；snapshot=云端失败走了本地快照；none=云端失败且无快照 */
    source: 'cloud' | 'snapshot' | 'none'
    /** 清单版本（cloud/snapshot 时才有） */
    revision?: string
    /** 条目数（cloud/snapshot 时才有） */
    count?: number
    /** 是否离线降级（snapshot/none 时为 true，调用方应显式提示用户） */
    degraded: boolean
    /** 云端失败原因（snapshot/none 时透传） */
    error?: unknown
}

/**
 * 授权判定服务（`dasep-rbac` 挂在 `ctx.dasepRbac`，供 skill-guard 等消费）。
 *
 * 判定读内存权威副本（`ctx.dasepSecrets` 的 `AUTHORIZED_ASSETS_KEY`），**不做 IO**。
 * `ready()` 为 false（未拉取到清单）时 `canUse` 一律 false——调用方须按降级策略
 * （fail-closed）处理，不能当作放行。
 */
export interface DasepRbacService {
    /** 判定当前用户能否用某类型下某资产（按 assetId 或 name 匹配）；未拉取清单返回 false */
    canUse(kind: AuthorizedAssetKind, name: string): boolean
    /** 是否已拉取到清单（false = 无法判定，调用方按 fail-closed 处理） */
    ready(): boolean
    /** 拉取并装配（登录 / 打开系统时调用）：云端成功 → 内存 + 快照；云端失败 → 快照兜底 */
    refresh(): Promise<AuthorizationRefreshResult>
}
