/**
 * 数据根目录子目录名（~/.dasep 布局）
 * 与 ~/.dasep/{config,storage,cache,temp,logs} 一一对应。
 * 从 index.ts 迁出——constants/index.ts 只做再导出。
 */
export declare const DIR_NAMES: {
    /** 【配置】小 json，用户偏好设置 */
    readonly config: "config";
    /** 【持久化目录】sqlite 业务库等落盘数据（会话、任务记录等） */
    readonly db: "storage";
    /** 【缓存目录】可重建临时缓存，允许程序自行清理，用户可安全清空 */
    readonly cache: "cache";
    /** 【会话临时文件】运行期临时文件，每次启动可选择性清理 */
    readonly temp: "temp";
    /** 【日志目录】运行日志、异常日志 */
    readonly logs: "logs";
};
/**
 * 目录**键**名（`dirOf()` 的入参类型）。
 * 注意取的是 `keyof` 而非值的联合——键与磁盘目录名可以不同
 * （`db` 键 → `storage` 目录），旧写法两者恰好同名才没暴露出类型错误。
 */
export type DirName = keyof typeof DIR_NAMES;
/** 全局数据根目录名（用户主目录下的 .dasep，不含子目录） */
export declare const APP_DATA_NAME = ".dasep";
//# sourceMappingURL=dir-names.d.ts.map