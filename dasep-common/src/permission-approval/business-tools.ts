/**
 * 业务轴工具清单 —— **这些工具不属本地沙箱，一律不进 `config/permission-matrix.json`**。
 *
 * ## 为什么必须有这份清单（2026-10-17 用户纠正）
 *
 * 系统里有**两条正交的轴**（`permission-model.zh.md` §7，`business-approval-layout.zh.md`）：
 *
 * | | 系统轴（沙箱） | 业务轴（本文件） |
 * |---|---|---|
 * | 回答 | 这台机器能做什么（能不能写盘 / 执行命令） | 这个员工能对**哪张业务表**做什么、要不要人批 |
 * | 真源 | `config/permission-matrix.json`（本地 B 类，用户可手改） | **云端下发**（RBAC 授权清单 + 审批策略，A 类，禁止落本地文件） |
 * | 词表 | `allow / ask / deny / hide / sandbox` | `pass / approve / redact / limit / block` + `unauthorized` |
 * | 驱动 | 沙箱档位（只读 / 工作区写 / 完全访问） | 登录主体（租户 / 部门 / 用户）× 表单 × 能力 |
 *
 * 业务表工具（查询 / 导出 / 改一行 / 删一行）**曾经**被登记进矩阵的 `toolGroups`
 * （`dasepData` / `dasepExport` / `dasepDataWrite`）—— 那是错的：
 *   1. 把「销售能不能导出订单」这种**业务授权**写成了本地文件，违反「A 类不落本地文件」；
 *   2. 只读档 `hide` 把业务写工具藏起来，等于**沙箱档位替云端做了业务决策**；
 *   3. 云端下发授权后，矩阵里的 `allow` 会变成第二真源，两处一起漂。
 *
 * 现在的口径：**业务工具的判定入口只有一个** —— 工具内部按 `table` 参数求出真实 toolId
 * （`${system}.${form}.${capability}`，见 `dasep-desktop/data/table-query.ts`），
 * 拿业务快照（本地 mock / 云端同信封）走 `decideToolExecution`：
 * 无授权 → `unauthorized` 直接拒；写类高危 → `approve` 建单挂起（批后自动执行）。
 * 沙箱档位对它**完全不参评**（`dasep-skill-guard` 的 `guards.ts` 在这里分流）。
 *
 * ## 为什么清单放 `permission-approval/` 而不放 `sandbox-policy/`
 *
 * 它描述的是「**哪些工具属于业务对象模型**」，不是「哪些工具受沙箱管」。放这里，
 * `sandbox-policy` 与它零耦合（两条轴只在 `tools/pre-execute` 交汇）。
 *
 * ⚠️ 工具名是**平台级通用名**（不是某个业务的 toolId）：`dasep_table_list` 一个工具能干
 * 31 张表的查询，具体表的授权由 `table` 入参决定 —— 这也是「不能一表一工具」（上下文会爆）
 * 与「授权仍按 toolId 下发」两条约束的唯一解。
 *
 * @module permission-approval/business-tools
 */

/** 查询业务表（筛选 / 排序 / 分页）。 */
export const BUSINESS_TABLE_LIST_TOOL = 'dasep_table_list'

/** 查询并直接落盘 .xlsx（行数据不进模型上下文）。 */
export const BUSINESS_TABLE_EXPORT_TOOL = 'dasep_export_xlsx'

/** 改一行（`patch` 只带要改的字段）。写类 ⇒ 通常 `approve` 建单挂起。 */
export const BUSINESS_TABLE_UPDATE_TOOL = 'dasep_table_update'

/** 删一行。目录里没有该能力（如科目余额表无 `delete`）⇒ `unauthorized` 直接拒。 */
export const BUSINESS_TABLE_DELETE_TOOL = 'dasep_table_delete'

/**
 * 新建一行（`values` 只带要建的字段）。
 *
 * 2026-11-20 补上：平台工具一直只有 list / export / update / delete 四个动作，
 * 于是「帮我新建一条记录」在对话里**没有任何工具可调**，模型只能回「没有创建接口」——
 * 而契约里明明有 `company/add`（部署清单里也有 `..._add_create`）。
 * 新建走的是**同一条出口**：判定 → 建单 → 批后自动执行（`executeLocal` 的 create 分支）。
 */
export const BUSINESS_TABLE_CREATE_TOOL = 'dasep_table_create'

/** 五个业务表工具（顺序固定：list / export / create / update / delete）。 */
export const BUSINESS_TABLE_TOOL_IDS = [
    BUSINESS_TABLE_LIST_TOOL,
    BUSINESS_TABLE_EXPORT_TOOL,
    BUSINESS_TABLE_CREATE_TOOL,
    BUSINESS_TABLE_UPDATE_TOOL,
    BUSINESS_TABLE_DELETE_TOOL,
] as const

/** 该工具是否走**业务轴**（业务授权 + 审批），即不受沙箱档位 / 权限矩阵管辖。 */
export function isBusinessTableTool(name: string): boolean {
    return (BUSINESS_TABLE_TOOL_IDS as readonly string[]).includes(name)
}
