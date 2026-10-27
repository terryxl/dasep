/**
 * 资产授权清单相关云端 API 的 wire 报文（DTO）。
 *
 * 约定与 `model-config.dto.ts` 同：**所有与云端 SaaS 往返的报文一律放
 * `dasep-common/src/dtos/`**。这里是「拉取当前用户授权 skill / connector / prompt
 * / agent-pack 清单」的线上报文。
 *
 * 口径见 `docs/dasep/plugin.zh.md §4 第 8 项`（rbac 授权判定唯一 owner）、
 * `docs/dasep/dasep-api.zh.md`。
 */

import type {
    AssetOrigin,
    AuthorizedAssetKind,
    DataScope,
    FieldPolicy,
    InstallState,
    SubjectRef,
} from '../permission-approval/authorization.types.ts'
import type { PermissionScope, RevisionStamp } from '../permission-approval/permission-scope.types.ts'

/**
 * `GET /api/v1/authorization/assets` 响应中的单条授权资产。
 *
 * 与领域层 `AuthorizationEntry` **同构**（wire 即领域形态，§6.0 原则 3：**不发明第二套字段名**）。
 * ⚠️ 两份定义要一起改 —— 改这里时同步 `permission-approval/authorization.types.ts` 的 `AuthorizationEntry`。
 */
export interface AuthorizedAssetDto {
    // ── 既有字段（一个都不改，旧报文可原样解析）────────────────────────────
    /** 稳定标识（安装 id / 资产 id） */
    assetId: string
    kind: AuthorizedAssetKind
    /** 展示名 */
    name: string
    /** 授权时间（云端下发） */
    grantedAt?: string
    /** 临时授权到期时间（ISO 8601）；缺省 = 永久 */
    expiresAt?: string
    /** 连接器 action 白名单；缺省 = 全部 action 可用 */
    actions?: readonly string[]
    /** agent-pack 内部资产 id 展开 */
    includes?: readonly string[]

    // ── §6.2 新增 ────────────────────────────────────────────────────────
    /** 这条来自哪一层（UI 解释「为什么我能用」） */
    subject?: SubjectRef
    /** 允许 / 拒绝；缺省 `'allow'`（兼容旧报文）。★ `deny` 有优先级、`mandatory` 不可解 */
    effect?: 'allow' | 'deny'
    /** 上层标记，**下层不可解**（§2.2 规则 2） */
    mandatory?: boolean
    /** ★ 行级：数据范围标签（§4.3；仅业务系统类有意义） */
    dataScope?: DataScope
    /** ★ 列级：表单字段可见性（§6.3.4） */
    fieldPolicy?: FieldPolicy
    /** 来源（§4.4） */
    origin?: AssetOrigin
    /** 安装态（冗余一份便于 UI；**真源不在此表** §3.2 G6） */
    installState?: InstallState
    /** 高危（写 / 导出 / 凭据）—— 决定 UI 配色与默认动作 */
    highRisk?: boolean
}

/**
 * `GET /api/v1/authorization/assets` 响应（整包）。
 *
 * 按**当前用户**拉取，故头部带商户 / 部门 / 用户三 id（**与 `DasepHttpClient` 的 scope
 * 头一致**，云端可直接落库）；`revision` 是幂等依据，未变整包丢弃。
 *
 * ★ 头部改为复用共用信封 `PermissionScope` + `RevisionStamp`（§6.1）——
 * **扁平展开**（不是嵌 `scope` 字段），既有 `merchantId` / `departmentId` / `userId` /
 * `revision` / `fetchedAt` **字段名与位置都不变** ⇒ 完全向后兼容；
 * 新增的 `departmentPath` / `roles` / `teamIds` / `policyRevision` 全部可选。
 *
 * ## 用户级「免审核」开关（2026-10-27）
 *
 * 这两个是**用户级**的总开关（不是单资产条目）：已连云登录后，决定该用户**自装**
 * 技能 / 连接器时要不要发起审核：
 * - `true` ⇒ **免审核**：自装直接 granted、直接可用、`/` 斜杠目录直接出，不建审核单；
 * - 缺省 / `false` ⇒ **需审核**：自装即建 pending 单，未通过前不可用、不进 `/`。
 *
 * ⚠️ 仅在「已连云」语义下有意义。未连云（单机）时不看这两个字段，维持现状自由使用。
 * 提示词（prompt）本期不接审核，故无 `promptsApprovalExempt` 字段。
 */
export interface AuthorizedAssetsDto extends PermissionScope, RevisionStamp {
    assets: readonly AuthorizedAssetDto[]
    /** 用户级：自装技能是否免审核（true=免审直接用；缺省/false=需审核）。 */
    skillsApprovalExempt?: boolean
    /** 用户级：自装连接器是否免审核（true=免审直接用；缺省/false=需审核）。 */
    connectorsApprovalExempt?: boolean
}
