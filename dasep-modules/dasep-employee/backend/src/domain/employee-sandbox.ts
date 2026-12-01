/**
 * 只读沙箱判据（唯一真源，2026-12-01）。
 *
 * 背景：`read-only` 员工的 tool 白名单里 `edit / write / pwsh` 会被摘掉 —— 派给他写代码/
 * 产文件的任务注定只能回一句「接不了」，然后任务永久 in_progress（H5 实现任务实证）。
 * 这条判据原本在两个地方各写一遍字面量（`index.ts` 普通分支、`employee-collab-tools.ts`
 * 成员选项标注），改一处漏一处就会漂移：一处拦住了、另一处照样把任务派过去。
 *
 * 所以收敛到这里：任何「这人能不能承接写活」的判定都走它。
 */
export function isReadonlySandbox(
    emp: { sandboxMode?: string | null } | null | undefined,
): boolean {
    return emp?.sandboxMode === 'read-only'
}
