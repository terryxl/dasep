/**
 * dasep 路径工具（契约层）。
 * 只负责计算/创建目录，不涉及任何持久化实现；storage 层消费这些路径做真实读写。
 *
 * 目录布局（默认）：
 *   Windows: %LOCALAPPDATA%\DASEP\
 *   其他平台: $XDG_DATA_HOME/dasep 或 ~/.local/share/dasep
 *   ├─ config\  json/yaml 用户偏好
 *   ├─ db\      sqlite 业务库
 *   ├─ cache\   可重建临时缓存（可安全清空）
 *   ├─ temp\    会话临时文件（每次启动可选择性清空）
 *   └─ logs\    运行/异常日志
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { APP_DATA_NAME, DIR_NAMES } from "./constants/index.js";
/** 应用数据根目录：模块级可覆盖值（默认按平台推导）。宿主改完用户数据目录后可 configureRoots 覆盖。 */
let overrideRoot = null;
/**
 * 宿主（desktop）在「设置页修改全局数据根目录」后调用：
 * 覆盖全局 dataRoot，随后应销毁旧 storage 实例并用新路径重建。
 * 传 `{ dataRoot: null }` 恢复平台默认。
 */
export function configureRoots(overrides = {}) {
    overrideRoot = overrides.dataRoot ?? null;
}
/** 默认数据根目录：%LOCALAPPDATA%\DASEP（Windows）；XDG_DATA_HOME/dasep（其他）。 */
export function getDataRoot() {
    if (overrideRoot)
        return overrideRoot;
    const localAppData = process.env.LOCALAPPDATA;
    if (process.platform === 'win32' && localAppData) {
        return join(localAppData, APP_DATA_NAME);
    }
    const xdg = process.env.XDG_DATA_HOME;
    const base = xdg || join(homedir(), '.local', 'share');
    return join(base, 'dasep');
}
/** 单个子目录路径（db/cache/config/temp/logs）。 */
function dirOf(kind) {
    return join(getDataRoot(), DIR_NAMES[kind]);
}
export function getConfigRoot() {
    return dirOf('config');
}
export function getDbRoot() {
    return dirOf('db');
}
export function getCacheRoot() {
    return dirOf('cache');
}
export function getTempRoot() {
    return dirOf('temp');
}
export function getLogRoot() {
    return dirOf('logs');
}
/**
 * 一次性创建整套目录（含数据根目录本身）。幂等。
 * 宿主启动时调用；storage 工厂在调用本函数之后再取路径创建实例。
 */
export function ensureAppDirectories() {
    for (const kind of Object.values(DIR_NAMES)) {
        mkdirSync(dirOf(kind), { recursive: true });
    }
}
/** 应用数据根目录名（跨模块复用） */
export { APP_DATA_NAME, DIR_NAMES } from "./constants/index.js";
//# sourceMappingURL=paths.js.map