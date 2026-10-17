/**
 * 业务表工具名 —— **前端（工具档位白名单）与宿主（注册）共用的唯一真源**。
 *
 * 为什么单独一个文件：`data/table-query.ts` 里带着整份 mock 目录，前端引它会把它拖进
 * 聊天主包（包体纪律见 `src/lib/tool-profile.ts` 文件头）；而工具名两边都必须一致，
 * 不能各写一份字符串。本文件零依赖、零副作用。
 *
 * 命名口径：两个工具都是**平台级通用工具**（不是某个业务的 `toolId`），所以用 `dasep_` 前缀，
 * 与连接器调用的 `<connector>.<entity>.<capability>` 区分开 —— 具体调哪张表由 `table` 参数决定，
 * 授权也由工具内部按 `${table}.list` 求值（见 `data/table-query.ts`）。
 *
 * @module lib/dasep-table-tools
 */

/** 查询业务表（筛选 / 排序 / 分页）。 */
export const TABLE_LIST_TOOL = 'dasep_table_list'

/** 查询并直接落盘为 .xlsx（行数据不进模型上下文）。 */
export const TABLE_EXPORT_TOOL = 'dasep_export_xlsx'

/**
 * 改一行（`patch` 只带要改的字段）。
 *
 * 判定口径与页面同一个 `toolId`（`${table}.update`）：无授权 → 直接拒；
 * 有授权但要人批（写类 = high risk）→ **建单挂起**，工具本次不执行。
 */
export const TABLE_UPDATE_TOOL = 'dasep_table_update'

/**
 * 删一行。
 *
 * ⚠️ 与 update 同一套判定，但「有没有这个能力」由**授权清单**决定：科目余额表在
 * mock 目录里没有 `delete` 条目 ⇒ 一律 `unauthorized` 直接拒（不是「先建单再拒」）。
 */
export const TABLE_DELETE_TOOL = 'dasep_table_delete'

/** 四个工具的集合（工具档位白名单一次性展开用）。 */
export const DATA_TOOL_IDS = [TABLE_LIST_TOOL, TABLE_EXPORT_TOOL, TABLE_UPDATE_TOOL, TABLE_DELETE_TOOL] as const
