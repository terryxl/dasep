/**
 * 默认工作空间约定（2026-10-30）—— 数字员工 / 团队群聊 / 任务各有默认空间，不再回落 DSH 进程 cwd。
 *
 * ## 目录结构（统一在 `~/.dasep/workspaces/` 下，与 DSH profile/storage 同根）
 * ```
 * ~/.dasep/workspaces/
 *   team-<团队名slug>/            ← 团队根 = **群工作区**（dasep_team.workspace_path 的默认值）；
 *                                   2026-11-27 起群聊会话与任务会话 cwd **都直接用这一层**：
 *                                   员工在群里 = 群级工作空间，写根 / tasks/ / shared/ 都在沙箱内。
 *     tasks/<taskId8>-<标题slug>/ ← 历史任务会话目录（旧口径产物隔离用）；新会话不再用它，
 *                                   taskDirUnder 仅保留给老会话 / 删除清理；产物页按会话+mtime 区分。
 *     shared/                     ← 协作共享区（可选子目录，写它在边界内）。
 *   employee-<员工UUID>/          ← 数字员工单聊 cwd（**用 UUID 不用中文名**，用户口径
 *                                   2026-10-30：目录名保持 ASCII 稳定，改名不挪目录）
 * ```
 *
 * ## 落库时机
 * - 存量团队：模块 apply 时迁移（index.ts），workspace_path 为 null → 补默认路径并 mkdir。
 * - 新建团队：创建方没填 → 默认路径落库（同迁移函数，幂等）。
 * - 员工单聊：不落库（员工无 workspace 字段），resolver 现算（`employee-<uuid>`）。
 *
 * ## 边界
 * - 这里只管**路径计算 + mkdir**，不碰库；团队名/任务标题进 slug，UUID 原样进。
 * - 手动配置过 workspace_path 的团队永远以手配为准（迁移与 resolver 都先看库值）。
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { getDefaultLogger } from '@dasep-ai/common'
import { employeeWorkspacesRoot } from './resource-root.ts'

const log = () => getDefaultLogger('dasep-employee.workspace')

/**
 * 默认工作空间根：`<资源根>/workspaces/`。
 *
 * 资源根默认 `~/.dasep`（与 ~/.dasep/dsh、~/.dasep/storage 同根好备份），设置页「资源目录」
 * 改过之后整棵 `workspaces/` 跟着走 —— 解析见 `resource-root.ts`（**每次调用现算**，
 * 不在模块加载时固化成常量，否则改设置要重启 DSH 才生效）。
 */
export function workspacesRoot(): string {
    return employeeWorkspacesRoot()
}

/**
 * 名字 → 目录安全 slug：保留中文（Windows/macOS 目录名都合法），去 Windows 非法字符
 * 与控制符，空白折叠成 `-`，掐头尾的 `-.`，限 24 字。空/全非法 → `untitled`。
 */
export function slugifyName(name: string): string {
    const cleaned = (name ?? '')
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '')
        .replace(/\s+/g, '-')
        .replace(/^[-.]+/, '')
        .slice(0, 24)
        .replace(/[-.]+$/, '')
    return cleaned !== '' ? cleaned : 'untitled'
}

/** 团队默认根：`workspaces/team-<团队名slug>/`。 */
export function defaultTeamWorkspace(teamName: string): string {
    return join(workspacesRoot(), `team-${slugifyName(teamName)}`)
}

/** 员工单聊默认空间：`workspaces/employee-<员工UUID>/`（用户口径：不用中文名，改名不挪目录）。 */
export function defaultEmployeeWorkspace(employeeId: string): string {
    return join(workspacesRoot(), `employee-${employeeId}`)
}

/** 团队群聊共享区：`<团队根>/shared/`。 */
export function teamSharedDir(teamRoot: string): string {
    return join(teamRoot, 'shared')
}

/** 任务子空间：`<团队根>/tasks/<taskId 前 8 位>-<标题slug>/`（每任务隔离，产物页直接扫）。 */
export function taskDirUnder(teamRoot: string, taskId: string, taskTitle: string): string {
    return join(teamRoot, 'tasks', `${taskId.slice(0, 8)}-${slugifyName(taskTitle)}`)
}

/**
 * 确保目录存在（recursive mkdir）。false = 建不出（权限/盘不存在）——调用方 fail-open，
 * 会话回落默认 cwd，绝不因目录问题把建会话整个搞挂。
 */
export function ensureDir(dir: string): boolean {
    try {
        mkdirSync(dir, { recursive: true })
        return true
    } catch (err) {
        log().warn('工作空间目录创建失败（调用方回落默认 cwd）', { dir, error: String(err) })
        return false
    }
}

/** 库里的 workspace_path → 干净路径（undefined = 没配，调用方走默认值）。 */
export function cleanWorkspacePath(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    return trimmed !== '' ? trimmed : undefined
}
