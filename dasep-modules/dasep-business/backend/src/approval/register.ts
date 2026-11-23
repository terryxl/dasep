/**
 * 业务写类工具 → 统一审批中枢注册（dasep-business / backend / approval）。
 *
 * 本模块把 `business-catalog.ts`（判定真源）里的**写类操作**注册进 dasep-core 的
 * 统一审批中枢（`getApprovalCenter()` 单例）：注册后，模型对这些 `toolId` 的任何调用
 * 都会先过中枢的权限门（`permissions.allowedVerbs`）+ 审批门
 * （`decideApproval(policy, subject, args, catalog)`）。
 *
 * ## 注册时序约定
 *
 * - **装配方**（host 的 `dasep-approval-store`）先 `createApprovalCenter()` + `setApprovalCenter(center)`；
 * - **本 backend** 在 `apply()` 里惰性 `getApprovalCenter()` 取中枢注册业务写类声明；
 * - 中枢未就绪（`null`）⇒ `registerBusinessTools` 记 warn 并**跳过本次注册**（不抛、不静默绕过）。
 *   注册函数**幂等可重放**（同 toolId 后注册覆盖先注册）—— 中枢就绪后装配方应再调一次
 *   `registerBusinessTools(getApprovalCenter())`。
 *
 * `gate.invoke` 只消费 `policy` + `catalog` + `permissions`；`assets` / `operations` /
 * `connectors` / `views` 是给桌面执行层（同进程）从中枢取数用的 —— 骨架期每条声明都带全量
 * 判定真源（冗余可接受，桌面聚合时按 toolId / revision 去重）。
 */
import { getDefaultLogger, BUSINESS_TABLE_TOOL_IDS } from '@dasep-ai/common'
import { businessApprovalPolicy, loadAllApprovalOverrides } from '@dasep-ai/common'
import { isSaasDeployment } from '@dasep-ai/core'
import type { ApprovalCenter, ApprovalToolRegistration } from '@dasep-ai/core'
import { BUSINESS_CATALOG, businessCatalogState, writeLikeOperations } from '../data/business-catalog.ts'

/** 日志定位（仓库相对路径 + 方法名）。 */
const WHERE = { file: 'dasep-modules/dasep-business/backend/src/approval/register.ts' }

/** 进程级默认 logger（惰性取用，与 backend/src/index.ts 同 scope）。 */
const log = () => getDefaultLogger('dasep-business-store')

/**
 * 构建业务写类工具声明 —— 遍历**真实目录**里的写类操作
 * （`op.verb === 'update' || op.verb === 'delete'`；`create` / `import` 本期不注册为审批监管工具，
 * 与桌面旧闸门的监管范围一致）。
 *
 * 目录来自 `dasep_business_system` + 已提交契约（启动期注入）；**表为空 ⇒ 返回空数组**，
 * 不再有第二份手写种子。每条声明带全量判定真源（assets / operations / connectors / views）。
 *
 * ★ 策略**不再内联手写常量**：来自唯一真源 `config/business-approval.json`
 *   （`@dasep-ai/common#businessApprovalPolicy()`；mtime 缓存 ⇒ 用户手改后下一次判定即生效）。
 */
export function buildBusinessWriteRegistrations(): ApprovalToolRegistration[] {
    const state = businessCatalogState()
    // 与授权同源：`revision` 用目录版本，策略版本由配置内容哈希补（见 business-approval-config）。
    // ★ 系统 / 表单级自定义档位只在本级生效：SaaS 形态一律以云端下发为准（不掺本地文件）。
    const overrides = isSaasDeployment() ? [] : loadAllApprovalOverrides()
    const policy = businessApprovalPolicy({
        revision: state.revision,
        ...isSaasDeployment() ? {} : { overrides },
    })
    // 关键节点：策略什么时候被重编译、带了几条自定义档位、版本戳是什么 —— 排查"改了没生效"第一眼要看这里
    log().info('业务写类审批策略已编译', {
        ...WHERE,
        fn: 'buildBusinessWriteRegistrations',
        fields: {
            mode: isSaasDeployment() ? 'saas' : 'local',
            revision: state.revision,
            policyRevision: policy.policyRevision,
            rules: policy.rules.length,
            overrides: overrides.length,
        },
    })
    return writeLikeOperations().map((op): ApprovalToolRegistration => ({
        toolId: op.toolId,
        policy,
        catalog: BUSINESS_CATALOG,
        permissions: { allowedVerbs: [op.verb], maxRisk: 'high' },
        assets: state.assets,
        operations: state.operations,
        connectors: state.connectors,
        views: state.views,
    }))
}

/**
 * 本模块在 Host 侧被监管的 toolId 全集（固定业务表工具 + 当前目录里的写类工具）。
 *
 * 目录热刷新（`catalog-refresh.ts`）后要重注册模块审批，靠它拿新的集合；
 * 集合会随新契约增长 —— 否则新工具调到 Host 侧会"找不到所属模块"而被当不监管放行。
 */
export function regulatedToolIds(): string[] {
    return [...BUSINESS_TABLE_TOOL_IDS, ...buildBusinessWriteRegistrations().map((r) => r.toolId)]
}

/**
 * 把业务写类工具声明注册进审批中枢。
 *
 * @param center 审批中枢单例（`getApprovalCenter()`）；`null` = 中枢未装配。
 *
 * 中枢为 `null` 时：记 warn 说明「`dasep-approval-store` 应先装配；本次注册跳过，
 * 函数幂等可重放，中枢就绪后应再调用一次」并直接返回 —— 不抛错、不静默绕过审批。
 */
export function registerBusinessTools(center: ApprovalCenter | null): void {
    if (center === null) {
        log().warn(
            '审批中枢未就绪（getApprovalCenter() === null）：dasep-approval-store 应先装配并 setApprovalCenter；' +
                '本次业务写类工具注册跳过。注册函数幂等可重放，中枢就绪后应再调用一次 registerBusinessTools(getApprovalCenter())。',
            { where: `${WHERE.file}#registerBusinessTools` },
        )
        return
    }
    const registrations = buildBusinessWriteRegistrations()
    for (const registration of registrations) center.registry.register(registration)
    log().debug(`业务写类工具已注册进审批中枢：${registrations.length} 条`, {
        where: `${WHERE.file}#registerBusinessTools`,
        count: registrations.length,
        toolIds: registrations.map((r) => r.toolId),
    })
}
