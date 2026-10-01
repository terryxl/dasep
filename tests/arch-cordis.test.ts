/**
 * 架构约束测试：cordis 3/4 类型面隔离。
 *
 * 背景见 docs/dasep/dsh-capability.zh.md §0 与 dasep-common/src/types/context.types.ts：
 * dasep 插件挂进 DSH 运行时（`@deepseek-ai/cordis@4`），若插件从 `cordis` 包取
 * `Context` 类型就会出现「类型面 v3 / 运行时 v4」的错位，且给桌面打包引入第二份
 * cordis。因此插件只认 dasep-common 自持的结构化 `DasepContext`。
 *
 * 这些断言是**防回归**用的：一旦有人重新 `import ... from 'cordis'`，测试必须失败。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, extname } from 'node:path'

const ROOT = process.cwd()
const PLUGINS_DIR = join(ROOT, 'dasep-plugins')
const COMMON_DIR = join(ROOT, 'dasep-common', 'src')
const STORAGE_DIR = join(ROOT, 'dasep-storage', 'src')

/** 递归收集目录下的全部 .ts 文件（跳过 dist 与 node_modules）。 */
function collectTs(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
        if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue
        const full = join(dir, entry)
        if (statSync(full).isDirectory()) collectTs(full, out)
        else if (extname(full) === '.ts') out.push(full)
    }
    return out
}

const pluginFiles = collectTs(PLUGINS_DIR).filter(f => f.includes(`${'src'}\\`) || f.includes('/src/'))
const commonFiles = collectTs(COMMON_DIR)
const storageFiles = collectTs(STORAGE_DIR)

/** 去掉注释再匹配，避免文档里提到 cordis 被误判成真实引用。 */
function codeOnly(source: string): string {
    return source
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

describe('架构约束：cordis 类型面隔离', () => {
    it('插件源码不得从 cordis 包 import（含 type-only）', () => {
        const offenders: string[] = []
        for (const file of pluginFiles) {
            const code = codeOnly(readFileSync(file, 'utf8'))
            if (/from\s+['"]cordis['"]/.test(code)) offenders.push(relative(ROOT, file))
        }
        assert.deepEqual(
            offenders,
            [],
            `以下插件重新引入了 cordis 依赖，应改用 dasep-common 的 DasepContext：\n${offenders.join('\n')}`,
        )
    })

    it('插件的 apply 签名使用 DasepContext 而非 cordis Context', () => {
        const offenders: string[] = []
        for (const file of pluginFiles) {
            const code = codeOnly(readFileSync(file, 'utf8'))
            const m = code.match(/export\s+function\s+apply\s*\(\s*ctx\s*:\s*([A-Za-z_$][\w$]*)/)
            if (m && m[1] !== 'DasepContext') offenders.push(`${relative(ROOT, file)} → ctx: ${m[1]}`)
        }
        assert.deepEqual(offenders, [], `apply 的 ctx 类型必须统一为 DasepContext：\n${offenders.join('\n')}`)
    })

    it('dasep-common / dasep-storage 源码不得 import cordis', () => {
        const offenders: string[] = []
        for (const file of [...commonFiles, ...storageFiles]) {
            const code = codeOnly(readFileSync(file, 'utf8'))
            if (/from\s+['"]cordis['"]/.test(code)) offenders.push(relative(ROOT, file))
        }
        assert.deepEqual(offenders, [], `契约层不得依赖 cordis：\n${offenders.join('\n')}`)
    })

    it('不存在 declare module "cordis" 之类的类型增强（会重新绑定到单一 cordis 版本）', () => {
        const offenders: string[] = []
        for (const file of [...commonFiles, ...storageFiles, ...pluginFiles]) {
            const code = codeOnly(readFileSync(file, 'utf8'))
            if (/declare\s+module\s+['"]cordis['"]/.test(code)) offenders.push(relative(ROOT, file))
        }
        assert.deepEqual(offenders, [], `不要对 cordis 做模块增强，改在 DasepContext 上声明：\n${offenders.join('\n')}`)
    })

    it('插件 package.json 不声明 cordis 依赖（桌面打包不应拖入第二份 cordis）', () => {
        const offenders: string[] = []
        for (const file of pluginFiles.filter(f => f.endsWith('package.json'))) void file
        const pkgDirs = pluginFiles
            .map(f => f.split('src')[0].replace(/[\\/]+$/, ''))
        for (const dir of new Set(pkgDirs)) {
            const pkgPath = join(dir, 'package.json')
            const raw = readFileSync(pkgPath, 'utf8')
            const parsed = JSON.parse(raw) as {
                dependencies?: Record<string, string>
                devDependencies?: Record<string, string>
            }
            const all = { ...parsed.dependencies, ...parsed.devDependencies }
            for (const name of Object.keys(all)) {
                if (name === 'cordis' || name.startsWith('@deepseek-ai/')) {
                    offenders.push(`${relative(ROOT, pkgPath)} → ${name}`)
                }
            }
        }
        assert.deepEqual(
            offenders,
            [],
            `插件不得依赖 cordis 或任何 @deepseek-ai/* 包（须走 ctx / 宿主注入）：\n${offenders.join('\n')}`,
        )
    })
})
