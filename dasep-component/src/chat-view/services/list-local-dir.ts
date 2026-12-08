/**
 * 桌面版本地方法 `fs/listLocalDir` 的契约（类型 + 方法 key）。
 *
 * 与 `stat-local-file.ts` 同一口径：运行时常量落 `src/services/`（会被浏览器 bundle 打包），
 * host（Node）侧跨包相对引本模块，保证前后端同一个方法 key 与类型。本能力只属于 dasep-desktop。
 */

/** 本地方法 key（信封 method 剥掉 channel 前缀后的裸名，`LOCAL_METHODS` 键）。 */
export const DASEP_LOCAL_METHOD_LIST_LOCAL_DIR = 'fs/listLocalDir'

/** fs/listLocalDir 请求参数（信封 payload.args）。 */
export interface ListLocalDirArgs {
    /** 宿主绝对路径（目录）。 */
    path: string
}

/** 一条目录条目。 */
export interface LocalDirEntry {
    /** 行内展示名（不含路径段）。 */
    name: string
    /** 绝对路径。 */
    path: string
    /** 是否子目录。 */
    isDir: boolean
  /** 是否隐藏（POSIX 以点开头；Windows 隐藏属性不暴露）。 */
  hidden: boolean
  /** 直接子文件数（不含隐藏项；-1 = 目录不可读/未知）。只给 isDir 行填。 */
  childFileCount?: number
  /** 直接子文件夹数（不含隐藏项；-1 = 目录不可读/未知）。只给 isDir 行填。 */
  childDirCount?: number
}

/** fs/listLocalDir 结果（**不抛**；`ok:false` 时 `error` 带原因，`entries` 为空数组）。 */
export interface ListLocalDirResult {
    /** 列目录是否成功（路径存在且可读）。 */
    ok: boolean
    /** 回显路径。 */
    path: string
    /** 直接子项（目录在前、其余按名称排序）。 */
    entries: LocalDirEntry[]
    /** 失败原因（`ok` 为假时给出）。 */
    error?: string
}
