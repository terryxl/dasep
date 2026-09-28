/**
 * 数据根目录解析（dasep-common / paths）
 *
 * 这里是所有子目录路径的唯一真相来源。`overrideRoot` 状态只存在于本文件，
 * 其余 paths/*.ts 全部从 root.ts 取根——否则会出现「configureRoots 改了
 * 只有部分 getter 生效」的分裂状态。
 *
 * 目录布局（默认）：用户主目录下的 `.dasep\`
 *   Windows: C:\Users\<user>\.dasep\
 *   其他平台: $HOME/.dasep/
 *   ├─ config\   json 用户偏好
 *   ├─ storage\  sqlite 业务库等持久化数据
 *   ├─ cache\    可重建临时缓存（可安全清空）
 *   ├─ temp\     会话临时文件（每次启动可选择性清空）
 *   └─ logs\     运行/异常日志
 *
 * 选 homedir 而非 %LOCALAPPDATA%：所有数据集中在一处、用户肉眼可见可自行清理，
 * 不依赖平台特有环境变量。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { APP_DATA_NAME, DIR_NAMES, type DirName } from '../constants/index.ts'

/** 应用数据根目录：模块级可覆盖值（默认按平台推导）。 */
let overrideRoot: string | null = null

/**
 * 宿主（desktop）在「设置页修改全局数据根目录」后调用：
 * 覆盖全局 dataRoot，随后应销毁旧 storage 实例并用新路径重建。
 * 传 `{ dataRoot: null }` 恢复平台默认。
 */
export function configureRoots(overrides: { dataRoot?: string | null } = {}): void {
    overrideRoot = overrides.dataRoot ?? null
}

/** 默认数据根目录：用户主目录下的 .dasep（各平台一致）。 */
export function getDataRoot(): string {
    return overrideRoot ?? join(homedir(), APP_DATA_NAME)
}

/** 单个子目录路径。入参是键名，磁盘目录名由 DIR_NAMES 映射（如 db → storage）。 */
export function dirOf(kind: DirName): string {
    return join(getDataRoot(), DIR_NAMES[kind])
}

/**
 * 一次性创建整套目录（含数据根目录本身）。幂等。
 * 宿主启动时调用；storage 工厂在调用本函数之后再取路径创建实例。
 */
export function ensureAppDirectories(): void {
    // 必须迭代键名：dirOf() 收键，不收磁盘目录名
    for (const kind of Object.keys(DIR_NAMES) as DirName[]) {
        mkdirSync(dirOf(kind), { recursive: true })
    }
}

/** 应用数据根目录名 / 子目录名（跨模块复用） */
export { APP_DATA_NAME, DIR_NAMES, type DirName } from '../constants/index.ts'
