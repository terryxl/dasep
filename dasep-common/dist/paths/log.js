/** 日志目录（消费方：log/file-log-store.ts、log/factory.ts） */
import { join } from 'node:path';
import { DIR_NAMES } from "../constants/index.js";
import { dirOf, getDataRoot } from "./root.js";
/**
 * 日志根目录。
 * 多 Profile 时各自独立目录，否则切 Profile 后日志混写无法归因
 * （LOG.zh.md §6.6 / L-11）。
 */
export function getLogRoot(profileId) {
    if (profileId) {
        return join(getDataRoot(), 'profiles', profileId, DIR_NAMES.logs);
    }
    return dirOf('logs');
}
//# sourceMappingURL=log.js.map