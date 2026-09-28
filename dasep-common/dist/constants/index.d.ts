/**
 * dasep 数据根目录下的固定子目录名。
 * 与 %LOCALAPPDATA%\DASEP 布局一一对应：config/db/cache/temp/logs。
 */
export declare const DIR_NAMES: {
    /** 【配置】小 json/yaml，用户偏好设置 */
    readonly config: "config";
    /** 【核心业务数据库】sqlite 文件（会话、任务记录等业务持久数据） */
    readonly db: "db";
    /** 【缓存目录】可重建临时缓存，允许程序自行清理，用户可安全清空 */
    readonly cache: "cache";
    /** 【会话临时文件】运行期临时文件，每次启动可选择性清空 */
    readonly temp: "temp";
    /** 【日志目录】运行日志、异常日志 */
    readonly logs: "logs";
};
export type DirName = (typeof DIR_NAMES)[keyof typeof DIR_NAMES];
/** 全局数据根目录名（应用级，不含子目录） */
export declare const APP_DATA_NAME = "DASEP";
//# sourceMappingURL=index.d.ts.map