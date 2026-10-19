/**
 * 权限矩阵**加载器**：把 `~/.dasep/config/permission-matrix.json` 读成 {@link PermissionMatrix}。
 *
 * ## 为什么要这个模块
 *
 * 矩阵是**平台策略、不属任何插件**（`config/README.md`），消费方在 **DSH 进程**内
 * （`dasep-skill-guard` 的 `tools/pre-execute` 拦截、`dasep-prompt` 的档位文案）。
 * 它跑在 Node 侧，不能靠渲染进程把表传进来——直接读运行期配置目录最省事。
 *
 * ## 读取口径
 *
 * - 路径 = `getConfigRoot()/permission-matrix.json`（`~/.dasep/config/`，**禁止硬编码**；
 *   dev 由 `scripts/dev-all.js` 的 `ensureRuntimeConfig()` 幂等播种/合并，装机由安装器拷贝）。
 * - **按 mtime 缓存**：每次判定前 `statSync` 一次（微秒级），文件被改（用户手改 / 重新播种）
 *   立即生效，**不需要重启 DSH**。
 * - 任何失败（缺文件 / 坏 JSON / 结构不符）→ **降级**到 {@link builtinPermissionMatrix} 并打 warn，
 *   **绝不抛异常**：拦截器抛异常会让工具调用失败、模型反复重试（2026-10-13 线上事故根因）。
 *
 * ⚠️ 「降级表」是**最小兜底**（只保住现状行为：只读档拦写/命令/联网抓取），**不是**矩阵的副本——
 * 完整表只有 `config/permission-matrix.json` 一份，避免两处漂移。
 */

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigRoot } from '../paths/config.ts'
import { getDefaultLogger } from '../log/index.ts'
import type { PermissionMatrix, ToolProfilePin } from './permission-matrix.types.ts'
import type { SandboxMode } from '../types/sandbox-mode-store.ts'

/** 矩阵文件名（运行期配置目录下的名字）。 */
export const PERMISSION_MATRIX_FILE = 'permission-matrix.json'

const MODES: readonly SandboxMode[] = ['read-only', 'workspace-write', 'danger-full-access']

let cache: { file: string; mtimeMs: number; matrix: PermissionMatrix } | null = null

/** 矩阵文件绝对路径（`~/.dasep/config/permission-matrix.json`）。 */
export function permissionMatrixPath(): string {
    return join(getConfigRoot(), PERMISSION_MATRIX_FILE)
}

/** 清空 mtime 缓存（测试与热重载用；正常路径靠 mtime 自动失效，无需调用）。 */
export function resetPermissionMatrixCache(): void {
    cache = null
}

/**
 * 读取矩阵。**永不抛异常**：任何问题都降级到内置兜底表并打 warn。
 *
 * @param options.file - 指定矩阵文件（测试用）；缺省走 {@link permissionMatrixPath}。
 * @param options.refresh - 忽略 mtime 缓存强制重读。
 */
export function loadPermissionMatrix(options: { file?: string; refresh?: boolean } = {}): PermissionMatrix {
    const file = options.file ?? permissionMatrixPath()
    try {
        const mtimeMs = statSync(file).mtimeMs
        if (!options.refresh && cache !== null && cache.file === file && cache.mtimeMs === mtimeMs) {
            return cache.matrix
        }
        const matrix = normalizePermissionMatrix(JSON.parse(readFileSync(file, 'utf8')))
        if (matrix === null) {
            getDefaultLogger('dasep-permission').warn('权限矩阵结构不符，已降级到内置兜底表（只读档仍会拦写/命令）', {
                where: 'permission/permission-matrix#loadPermissionMatrix',
                fields: { file },
            })
            return builtinPermissionMatrix()
        }
        cache = { file, mtimeMs, matrix }
        return matrix
    } catch (err) {
        // ENOENT 也会走到这里：装机早期/未播种时属预期，降级即可，不打断任何调用。
        getDefaultLogger('dasep-permission').warn('权限矩阵不可用，已降级到内置兜底表', {
            where: 'permission/permission-matrix#loadPermissionMatrix',
            fields: { file, error: String(err) },
        })
        return builtinPermissionMatrix()
    }
}

/**
 * 把磁盘 JSON 归一化成 {@link PermissionMatrix}；结构不符返回 `null`（由调用方降级）。
 *
 * 校验刻意**宽松但必要**：只要求「三档策略都在 + 每张决策表有 `default` + 分类节点是对象」——
 * 多键少键都不致命（缺的组回落 `tools.default`），坏结构才致命。
 */
export function normalizePermissionMatrix(raw: unknown): PermissionMatrix | null {
    if (raw === null || typeof raw !== 'object') return null
    const r = raw as Record<string, unknown>
    if (!isRecord(r.toolGroups) || !isRecord(r.commandClasses) || !isRecord(r.policy)) return null

    const policy: Record<string, unknown> = {}
    for (const mode of MODES) {
        const p = r.policy[mode]
        if (!isRecord(p) || !hasDecisionTable(p.tools) || !hasDecisionTable(p.commands)) return null
        policy[mode] = {
            approval: typeof p.approval === 'string' ? p.approval : 'on-request',
            tools: p.tools as Record<string, never>,
            commands: p.commands as Record<string, never>,
            paths: isRecord(p.paths) ? p.paths : {},
        }
    }

    const toolGroups: Record<string, readonly string[]> = {}
    for (const [group, names] of Object.entries(r.toolGroups)) {
        if (Array.isArray(names) && names.every((n) => typeof n === 'string')) toolGroups[group] = names as string[]
    }
    const commandClasses: Record<string, unknown> = {}
    for (const [cls, def] of Object.entries(r.commandClasses)) {
        if (!isRecord(def)) continue
        commandClasses[cls] = {
            ...Array.isArray(def.programs) ? { programs: def.programs.filter((x) => typeof x === 'string') } : {},
            ...Array.isArray(def.patterns) ? { patterns: def.patterns.filter((x) => typeof x === 'string') } : {},
        }
    }

    const defaultMode = MODES.includes(r.defaultMode as SandboxMode) ? (r.defaultMode as SandboxMode) : 'workspace-write'
    const modeOrder = Array.isArray(r.modeOrder)
        ? (r.modeOrder.filter((m) => MODES.includes(m as SandboxMode)) as SandboxMode[])
        : [...MODES]

    return {
        version: typeof r.version === 'number' ? r.version : 0,
        defaultMode,
        modeOrder: modeOrder.length > 0 ? modeOrder : [...MODES],
        ...isRecord(r.decisions) ? { decisions: r.decisions as Record<string, string> } : {},
        ...isRecord(r.enforcement) ? { enforcement: r.enforcement as Record<string, string> } : {},
        ...isRecord(r.commandMatching) ? { commandMatching: r.commandMatching } : {},
        ...(() => {
            // toolProfile 是**可选项**：缺省 = 三档全 auto（保持历史行为），不因缺段而降级整表。
            // 非法档位名只为该键丢弃（回落 auto），不影响其它键。
            if (!isRecord(r.toolProfile)) return {}
            const byModeRaw = r.toolProfile.byMode
            const byMode: Record<string, ToolProfilePin> = {}
            if (isRecord(byModeRaw)) {
                for (const mode of MODES) {
                    const pin = byModeRaw[mode]
                    if (pin === 'auto' || pin === 'light' || pin === 'strong') byMode[mode] = pin
                }
            }
            const note = r.toolProfile.note
            return {
                toolProfile: {
                    ...typeof note === 'string' ? { note } : {},
                    byMode: byMode as Partial<Record<SandboxMode, ToolProfilePin>>,
                },
            }
        })(),
        toolGroups,
        commandClasses: commandClasses as Record<string, { programs?: string[]; patterns?: string[] }>,
        protectedPaths: Array.isArray(r.protectedPaths) ? r.protectedPaths.filter((p) => typeof p === 'string') : [],
        policy: policy as Record<SandboxMode, never>,
    }
}

/**
 * 内置**降级兜底表**（矩阵文件读不到时用）。
 *
 * 只保住**已落地的现状行为**，不做完整策略：
 *   - 只读档：写 / 命令 / 代码执行 / 联网抓取 / 装插件 → 拒（不询问）；
 *   - 另两档：全放行（越界写交给沙箱围栏 + 提权审批）；
 *   - 不含命令分类表（`commandClasses` 为空 → 命令一律走 `commands.default`）。
 *
 * 这样「配置丢了」不会静默变成「什么都能干」，也不会因为凭空多出 `ask` 让用户莫名收到弹窗。
 */
export function builtinPermissionMatrix(): PermissionMatrix {
    return {
        version: 0,
        defaultMode: 'workspace-write',
        modeOrder: [...MODES],
        toolGroups: {
            fsRead: ['read', 'read_image', 'grep', 'glob'],
            fsWrite: ['write', 'edit', 'str_replace_editor'],
            shell: ['pwsh', 'bash'],
            codeExec: ['run_code'],
            webSearch: ['web_search'],
            webFetch: ['web_fetch'],
            pluginAdmin: ['plugin_manager'],
        },
        commandClasses: {},
        protectedPaths: [],
        // 降级表也带上工具集轴：完全控制档 → strong。理由同配置真源——该档的语义就是
        // 「别再替我省工具」，而删文件唯一手段（shell）只在 strong 可见；配置丢失时若回落到
        // auto，用户会再次遇到「切到完全控制还是删不掉」。只读档没必要 pin：policy 已把
        // shell/写类判为 hide，两轴同时收紧不会更糟。
        toolProfile: {
            byMode: { 'danger-full-access': 'strong' },
        },
        policy: {
            'read-only': {
                approval: 'never',
                tools: {
                    default: 'deny',
                    fsRead: 'allow',
                    fsWrite: 'hide',
                    shell: 'hide',
                    codeExec: 'deny',
                    webSearch: 'allow',
                    webFetch: 'deny',
                    pluginAdmin: 'deny',
                },
                commands: { default: 'deny', readOnly: 'allow' },
                paths: { protected: 'deny' },
            },
            'workspace-write': {
                approval: 'on-request',
                tools: { default: 'allow' },
                commands: { default: 'allow' },
                paths: { protected: 'ask' },
            },
            'danger-full-access': {
                approval: 'on-request',
                tools: { default: 'allow' },
                commands: { default: 'allow' },
                paths: { protected: 'ask' },
            },
        },
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 决策表的最低要求：是对象且 `default` 是 5 个决策词之一。 */
function hasDecisionTable(value: unknown): boolean {
    if (!isRecord(value)) return false
    const d = value.default
    return d === 'allow' || d === 'ask' || d === 'deny' || d === 'hide' || d === 'sandbox'
}
