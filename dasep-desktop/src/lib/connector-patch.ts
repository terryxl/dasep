/**
 * 连接器 → DSH profile patch 同步（纯模块，可单测）。
 *
 * enabled 实例 ⇔ profile 的 `cordis.patch.yml` 里 `@deepseek-ai/dsh-mcp-client` 条目：
 *
 * ## 为什么用「专属 `- insert:` 块」而不是顶层条目
 *
 * cordis-plugin-include 的 patch 语义（apps/cli/node_modules/@deepseek-ai/cordis-plugin-include）：
 * - 顶层 `- id: x` 是 **id-targeted 覆盖**：base/insert 树里没有 `x` 条目 → warn
 *   `patch: entry not found` 并跳过（不生效）；
 * - `- insert:`（无 id）→ `data.push(...insert)`：直接追加条目，**无 target 概念、零警告**。
 *
 * 服务器条目在 base 树里必然不存在（官方 bundle 无 mcp-client 配置），顶层写法会被跳过；
 * 故本模块把 enabled 实例写进**本模块专属的 `- insert:` 块**（块内全是 `connector-mcp-` 子行）。
 * scripts/dev-all.js 重写 patch 时，按「块内含 connector-mcp- 子行」识别该块并原样保留
 * （其余 `- insert:` 块按 active-packages 重生成）——与 settings 模型档案同属非托管顶层行。
 *
 * 写回后 DSH 对 patch 文件 HMR 热重载 → mcp-client 原地重载服务器连接 / 刷新工具集。
 * patch 不存在（尚未跑 dev:all 生成 profile）→ 返回 false，由调用方降级提示。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ConnectorInstance } from '@dasep-ai/common'

/** 本模块管理的 mcp 条目 id 前缀（子行 `- id: connector-mcp-<serverName>`）。 */
export const MCP_ID_PREFIX = 'connector-mcp-'

/** 本模块专属 insert 块头的顶层行（dev-all 按此识别保留）。 */
export const INSERT_HEAD = '- insert:'

/** profile 的 cordis.patch.yml 路径（DSH_HOME 可被 DASEP_DSH_HOME 覆盖，与 dev-all 同口径）。 */
export function resolveProfilePatchPath(): string {
    const dshHome = process.env.DASEP_DSH_HOME ?? join(homedir(), '.dasep', 'dsh')
    return join(dshHome, 'profiles', 'dasep', 'cordis.patch.yml')
}

/** YAML 双引号标量（JSON 是 YAML 子集；防 command/url 含冒号、引号破坏结构）。 */
function yamlScalar(value: string): string {
    return JSON.stringify(value)
}

/** 一个 enabled 实例 → mcp-client 子行（缩进 4 空格，位于本模块专属 insert 块内）。 */
export function mcpBlockOf(inst: ConnectorInstance): string {
    const cfg = inst.config
    const lines: string[] = [
        `    - id: ${MCP_ID_PREFIX}${inst.serverName}`,
        '      name: "@deepseek-ai/dsh-mcp-client"',
        '      config:',
        `        serverName: ${yamlScalar(inst.serverName)}`,
        `        transport: ${yamlScalar(inst.transport)}`,
        // mcp-client 配置 schema 必填 reconnect（缺失 → cordis 以 undefined 传 config → apply 崩）；
        // 取值满足 schema：enabled 布尔 / 1 ≤ initialDelayMs ≤ maxDelayMs / maxAttempts 正整数。
        '        reconnect:',
        '          enabled: true',
        '          initialDelayMs: 1000',
        '          maxDelayMs: 30000',
        '          maxAttempts: 5',
    ]
    if (inst.transport === 'stdio') {
        lines.push(`        command: ${yamlScalar(cfg.command ?? '')}`)
        lines.push(`        args: ${JSON.stringify(cfg.args ?? [])}`)
        lines.push(`        env: ${JSON.stringify(cfg.env ?? {})}`)
        // 与官方 README 一致：stdio 工作目录默认 DSH 进程 cwd（js-yaml tag，loader 解析）
        lines.push('        cwd: !!js process.cwd()')
    } else {
        lines.push(`        url: ${yamlScalar(cfg.url ?? '')}`)
        lines.push(`        headers: ${JSON.stringify(cfg.headers ?? {})}`)
    }
    return lines.join('\n')
}

/** 按顶层序列项切块（与 dev-all splitProfileRows 同款；不做 YAML 解析，保留自定义 tag）。 */
export function splitProfileBlocks(text: string): string[] {
    const blocks: string[] = []
    let current: string[] | null = null
    for (const line of text.split(/\r?\n/)) {
        if (/^-\s|^-$/.test(line)) {
            if (current !== null) blocks.push(current.join('\n'))
            current = [line]
        } else if (current !== null) {
            current.push(line)
        }
    }
    if (current !== null) blocks.push(current.join('\n'))
    return blocks
}

/**
 * 该顶层块是否为本模块管理的专属 insert 块：
 * - 顶层行是 `- insert:`；
 * - 块内所有 `- id:` 子行都是本模块前缀（`connector-mcp-`）—— 保证替换该块时
 *   不会误删 dev-all 生成的 active-packages 子行（混入异常态整块保留、下次同步重整）。
 */
export function isConnectorInsertBlock(block: string): boolean {
    const head = block.split('\n', 1)[0]
    if (!/^-\s*insert:/.test(head)) return false
    const childIds = block.split('\n').filter((line) => /^\s+- id: /.test(line))
    return childIds.length > 0 && childIds.every((line) => line.includes(MCP_ID_PREFIX))
}

/**
 * 计算新 patch 文本（纯函数）：
 * 移除本模块管理的旧 insert 块（其余顶层块原样保留）+ 追加一个含当前 enabled 实例的
 * 专属 insert 块；内容不变时返回原文。
 */
export function composePatch(text: string, enabled: readonly ConnectorInstance[]): string {
    const blocks = splitProfileBlocks(text).filter((b) => !isConnectorInsertBlock(b))
    const mcpRows = enabled.map(mcpBlockOf)
    const connBlock = mcpRows.length > 0 ? [INSERT_HEAD, ...mcpRows].join('\n') : null
    return (
        blocks.join('\n')
        + (blocks.length > 0 ? '\n' : '')
        + (connBlock !== null ? connBlock + '\n' : '')
    )
}

/**
 * 把 enabled 实例同步成 cordis.patch.yml：
 * - patch 不存在（尚未生成 profile）→ false（不创建，避免与 dev-all 生成逻辑抢写）；
 * - 存在 → 替换本模块管理的专属 insert 块（其他顶层行原样保留），原样写回（触发 HMR）。
 * 返回是否完成同步（false = 跳过）。
 */
export function syncMcpPatchFile(enabled: readonly ConnectorInstance[]): boolean {
    const patchPath = resolveProfilePatchPath()
    if (!existsSync(patchPath)) return false
    const text = readFileSync(patchPath, 'utf8')
    const next = composePatch(text, enabled)
    if (next === text) return true
    writeFileSync(patchPath, next, 'utf8')
    return true
}
