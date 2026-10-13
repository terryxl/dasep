/**
 * 三档权限决策矩阵**契约**（`config/permission-matrix.json` 的 TS 形状）。
 *
 * 口径见 `docs/dasep/permission-model.zh.md` §1.3 与 `config/README.md`：
 * 结构刻意分两半——**分类**（toolGroups / commandClasses / protectedPaths）与
 * **策略**（`policy.<mode>`）解耦，三档共用同一份分类，改分类不必改三处。
 *
 * 本文件只有类型，没有实现（与 `permission-matrix.ts` / `permission-decision.ts` 分离）。
 */

import type { SandboxMode } from '../types/sandbox-mode-store.ts'

/**
 * 决策词表（与矩阵文件里的 `decisions` 节点同步维护；**只有这 5 个值**）：
 *
 * | 值 | 含义 |
 * |---|---|
 * | `allow` | 直接放行，不询问 |
 * | `ask` | 弹出授权条，用户批准后仅本次调用生效（allowed-once） |
 * | `deny` | 直接拒绝，不询问；模型应停止并提示用户切档 |
 * | `hide` | 从模型可见的工具清单中摘除（`restrict`），并保留硬拒兜底 |
 * | `sandbox` | 策略层不判定，交给沙箱围栏处理（围栏拒绝后由模型带成对参数提权 → 一次性审批） |
 */
export type PermissionDecisionKind = 'allow' | 'ask' | 'deny' | 'hide' | 'sandbox'

/**
 * 「默认值 + 具名键」的决策表（`tools` / `commands` 两处用）。
 * `default` 决定该表是**白名单语义**（只读档 = `deny`，fail-closed）还是**黑名单语义**（另两档 = `allow`）。
 */
export type PermissionDecisionTable = {
    readonly default: PermissionDecisionKind
    readonly [key: string]: PermissionDecisionKind
}

/** 路径类决策（只有保护路径由策略层判定；工作区内外边界归围栏，见 `enforcement.paths`）。 */
export type PermissionPathDecisions = Readonly<Record<string, PermissionDecisionKind>>

/** 单档策略。 */
export interface PermissionModePolicy {
    /** 同意轴：`never` / `on-request`（仅记录口径，审批实现在围栏与 approval 通道）。 */
    readonly approval: string
    /** 工具分组 → 决策。 */
    readonly tools: PermissionDecisionTable
    /** 命令分类 → 决策（只对 `shell` / `codeExec` 组的调用生效）。 */
    readonly commands: PermissionDecisionTable
    /** 路径类决策（消费方目前只读 `protected`）。 */
    readonly paths: PermissionPathDecisions
}

/** 命令分类表的一项：命令名精确比对 + 整串正则。 */
export interface PermissionCommandClass {
    /** 命令名（取该段首个 token，去目录与扩展名后精确比对）。 */
    readonly programs?: readonly string[]
    /** 整串正则（大小写不敏感）。 */
    readonly patterns?: readonly string[]
}

/** 命令匹配口径（随矩阵文件下发，消费方按此实现；本包实现见 `permission-decision.ts`）。 */
export interface PermissionCommandMatching {
    readonly segment?: string
    readonly precedence?: readonly string[]
    readonly fallback?: string
    readonly patternScope?: string
    readonly programScope?: string
    readonly disclaimer?: string
}

/** 决策矩阵（`config/permission-matrix.json` 的结构化形态）。 */
export interface PermissionMatrix {
    readonly version: number
    /** 部署默认档（与 preset-dasep.yml 的 `sandbox-policy.mode` 一致）。 */
    readonly defaultMode: SandboxMode
    readonly modeOrder: readonly SandboxMode[]
    /** 决策词表说明（给人看；代码不消费）。 */
    readonly decisions?: Readonly<Record<string, string>>
    /**
     * **谁负责哪一层**：`tools` / `commands` / `protectedPaths` = 策略层，`paths` = 沙箱围栏。
     * ⭐ 路径边界**不在**策略层重复判定，否则会与围栏的提权审批叠成二次审批（2026-10-13 修掉的那个 bug）。
     */
    readonly enforcement?: Readonly<Record<string, string>>
    readonly commandMatching?: PermissionCommandMatching
    /** 工具分组：组名 → 工具名清单（vendor 注册名）。 */
    readonly toolGroups: Readonly<Record<string, readonly string[]>>
    /** 命令分类：类名 → 匹配规则。 */
    readonly commandClasses: Readonly<Record<string, PermissionCommandClass>>
    /** 保护路径 glob（`~` 展开、`${workspace}` 占位、`**` 跨段）。 */
    readonly protectedPaths: readonly string[]
    /** 三档策略。 */
    readonly policy: Readonly<Record<SandboxMode, PermissionModePolicy>>
}
