/**
 * 数字员工模块全局设置读取器（DSH 进程侧）。
 *
 * 真源 = `~/.dasep/dasep-desktop/config.yml` 的 `employeeModule` 键 —— 与「任务并发阀门 /
 * 默认工作空间」同一条 `dasep-config` 桥、同一个文件：设置页经 `dasep-config/set` 写
 * （storage `patchDesktopConfig` 校验 + 深合并 + 原子落盘），本读取器直接 `readDesktopConfig`
 * 读同一份，**每次调用现读文件**（不做内存缓存：巡检 tick 60s / 派单频次都很低，IO 可忽略；
 * 且免缓存就天然支持手改 yml 与设置页写入即时生效，与 host 闸门「按 mtime 热读」同口径）。
 *
 * 默认值与逐字段合并在 `./domain/employee-settings.ts`（共享层，前端表单回填用同一份）；
 * 读取失败（文件缺/损坏/桥异常）→ 整体回落代码默认，绝不抛（设置读失败不能拖垮模块）。
 */
import { readDesktopConfig } from '@dasep-ai/storage'
import { getDefaultLogger } from '@dasep-ai/common'
import {
    DEFAULT_EMPLOYEE_MODULE_SETTINGS,
    parseEmployeeModuleSettings,
    type EmployeeModuleSettings,
} from './domain/index.ts'

const log = () => getDefaultLogger('dasep-employee.settings')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/employee-settings-store.ts' }

/** 读 config.yml 的 `employeeModule` → 合并代码默认 → 类型化生效设置（不抛）。 */
export function getEmployeeModuleSettings(): EmployeeModuleSettings {
    try {
        const cfg = readDesktopConfig() as unknown as Record<string, unknown>
        return parseEmployeeModuleSettings(cfg.employeeModule)
    } catch (err) {
        log().warn('模块设置读取失败，整体回落代码默认（设置页改动可能未生效）', { where: `${WHERE.file}#getEmployeeModuleSettings`, fields: { error: String(err) } })
        return DEFAULT_EMPLOYEE_MODULE_SETTINGS
    }
}
