/**
 * 日志根目录。
 * 多 Profile 时各自独立目录，否则切 Profile 后日志混写无法归因
 * （LOG.zh.md §6.6 / L-11）。
 */
export declare function getLogRoot(profileId?: string | null): string;
//# sourceMappingURL=log.d.ts.map