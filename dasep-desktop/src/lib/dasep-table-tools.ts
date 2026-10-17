/**
 * 业务表工具名 —— 三个消费方（前端工具档位白名单 / 宿主注册 / **权限拦截分流**）共用的唯一真源。
 *
 * 真源在 `dasep-common/src/permission-approval/business-tools.ts`（本文件只做转发）：
 * 拦截层必须能凭工具名判断「这是业务轴工具 ⇒ 不进 `config/permission-matrix.json`、
 * 沙箱档位不参评」（判据 `isBusinessTableTool`，见 `dasep-skill-guard/src/sections/guards.ts`）。
 * 清单放业务对象模型目录，才能让沙箱轴与业务轴保持零耦合。
 *
 * 为什么单独一个文件：`data/table-query.ts` 里带着整份 mock 目录，前端引它会把它拖进
 * 聊天主包（包体纪律见 `src/lib/tool-profile.ts` 文件头）；而工具名两边都必须一致，
 * 不能各写一份字符串。本文件零副作用（只转发 4 个字符串常量）。
 *
 * 命名口径：四个工具都是**平台级通用工具**（不是某个业务的 `toolId`），所以用 `dasep_` 前缀，
 * 与连接器调用的 `<connector>.<entity>.<capability>` 区分开 —— 具体调哪张表由 `table` 参数决定，
 * 授权也由工具内部按 `${table}.list` 求值（见 `data/table-query.ts`）。
 *
 * @module lib/dasep-table-tools
 */

import {
    BUSINESS_TABLE_DELETE_TOOL,
    BUSINESS_TABLE_EXPORT_TOOL,
    BUSINESS_TABLE_LIST_TOOL,
    BUSINESS_TABLE_UPDATE_TOOL,
    BUSINESS_TABLE_TOOL_IDS,
} from 'dasep-common/business-tools'

/** 查询业务表（筛选 / 排序 / 分页）。 */
export const TABLE_LIST_TOOL = BUSINESS_TABLE_LIST_TOOL

/** 查询并直接落盘为 .xlsx（行数据不进模型上下文）。 */
export const TABLE_EXPORT_TOOL = BUSINESS_TABLE_EXPORT_TOOL

/**
 * 改一行（`patch` 只带要改的字段）。
 *
 * 判定口径与页面同一个 `toolId`（`${table}.update`）：无授权 → 直接拒；
 * 有授权但要人批（写类 = high risk）→ **建单挂起**，工具本次不执行。
 */
export const TABLE_UPDATE_TOOL = BUSINESS_TABLE_UPDATE_TOOL

/**
 * 删一行。
 *
 * ⚠️ 与 update 同一套判定，但「有没有这个能力」由**授权清单**决定：科目余额表在
 * mock 目录里没有 `delete` 条目 ⇒ 一律 `unauthorized` 直接拒（不是「先建单再拒」）。
 */
export const TABLE_DELETE_TOOL = BUSINESS_TABLE_DELETE_TOOL

/** 四个工具的集合（工具档位白名单一次性展开用）。 */
export const DATA_TOOL_IDS = BUSINESS_TABLE_TOOL_IDS
