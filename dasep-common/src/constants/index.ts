/**
 * dasep 数据根目录下的固定子目录名。
 * 与 %LOCALAPPDATA%\DASEP 布局一一对应：config/db/cache/temp/logs。
 */
export const DIR_NAMES = {
    /** 【配置】小 json/yaml，用户偏好设置 */
    config: 'config',
    /** 【核心业务数据库】sqlite 文件（会话、任务记录等业务持久数据） */
    db: 'db',
    /** 【缓存目录】可重建临时缓存，允许程序自行清理，用户可安全清空 */
    cache: 'cache',
    /** 【会话临时文件】运行期临时文件，每次启动可选择性清空 */
    temp: 'temp',
    /** 【日志目录】运行日志、异常日志 */
    logs: 'logs',
} as const

export type DirName = (typeof DIR_NAMES)[keyof typeof DIR_NAMES]

/** 全局数据根目录名（应用级，不含子目录） */
export const APP_DATA_NAME = 'DASEP'
