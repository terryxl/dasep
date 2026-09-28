/**
 * 宿主（desktop）在「设置页修改全局数据根目录」后调用：
 * 覆盖全局 dataRoot，随后应销毁旧 storage 实例并用新路径重建。
 * 传 `{ dataRoot: null }` 恢复平台默认。
 */
export declare function configureRoots(overrides?: {
    dataRoot?: string | null;
}): void;
/** 默认数据根目录：%LOCALAPPDATA%\DASEP（Windows）；XDG_DATA_HOME/dasep（其他）。 */
export declare function getDataRoot(): string;
export declare function getConfigRoot(): string;
export declare function getDbRoot(): string;
export declare function getCacheRoot(): string;
export declare function getTempRoot(): string;
export declare function getLogRoot(): string;
/**
 * 一次性创建整套目录（含数据根目录本身）。幂等。
 * 宿主启动时调用；storage 工厂在调用本函数之后再取路径创建实例。
 */
export declare function ensureAppDirectories(): void;
/** 应用数据根目录名（跨模块复用） */
export { APP_DATA_NAME, DIR_NAMES } from './constants/index.ts';
//# sourceMappingURL=paths.d.ts.map