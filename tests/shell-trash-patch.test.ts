/**
 * shell 删除改道回收站的补丁测试（`scripts/patch-shell-trash.mjs`）
 *
 * 跑法：`node --test tests/shell-trash-patch.test.ts`
 *
 * 覆盖重点：
 *   1. 幂等：连续打两次补丁，文件字节不变；
 *   2. 结构：常量在**使用点之前**定义，使用点在 `-Command` 拼装处；
 *   3. 内容：preamble 里是覆盖 `Remove-Item` + 送回收站，且没有真删回落；
 *   4. 不伤及既有编码 preamble（`[Console]::OutputEncoding`）——它是 UTF-8 输出正确的前提；
 *   5. fail-open 语义本身靠「失配时不写文件」保证，这里只锁「打完之后一定是完整形态」。
 *
 * 说明：本测试直接作用于 vendor 的 `pwsh-local/lib/index.js`（补丁的唯一目标），
 * 跑完是「已打补丁」状态，与 dev-all 启动时一致——不是临时副本。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'scripts', 'patch-shell-trash.mjs')
const TARGET = join(
    ROOT,
    'vendor',
    'deepseek-harness',
    'packages',
    'shell',
    'pwsh-local',
    'lib',
    'index.js',
)
const MARKER = '/* dasep: shell delete -> recycle bin'
const USE_PATCHED = '${ENCODING_PREAMBLE}${DASEP_TRASH_PREAMBLE}${spec.command}'

const runPatch = () => execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8' })

describe('shell 删除 → 回收站 补丁', () => {
    it('打补丁后结构完整，且重复执行幂等', () => {
        runPatch()
        const first = readFileSync(TARGET, 'utf8')
        assert.ok(first.includes(MARKER), '缺少补丁标记')
        assert.ok(first.includes(USE_PATCHED), 'argv 使用点未改写')

        runPatch()
        const second = readFileSync(TARGET, 'utf8')
        assert.equal(second, first, '第二次执行不应改变文件字节')
    })

    it('常量定义在使用点之前，且内容是合法 JSON 字符串', () => {
        const src = readFileSync(TARGET, 'utf8')
        const constAt = src.indexOf('const DASEP_TRASH_PREAMBLE = "')
        const useAt = src.indexOf(USE_PATCHED)
        assert.ok(constAt > 0, '缺少 preamble 常量')
        assert.ok(useAt > constAt, '使用点应在常量之后')

        const matched = /const DASEP_TRASH_PREAMBLE = ("(?:[^"\\]|\\.)*");/.exec(src)
        assert.ok(matched !== null, '常量不是可解析的 JSON 字符串')
        const preamble = JSON.parse(matched[1]) as string
        assert.ok(preamble.length > 1000, `preamble 过短：${preamble.length}`)
    })

    it('preamble 覆盖 Remove-Item 并送回收站，不含真删回落', () => {
        const src = readFileSync(TARGET, 'utf8')
        const preamble = JSON.parse(
            /const DASEP_TRASH_PREAMBLE = ("(?:[^"\\]|\\.)*");/.exec(src)![1],
        ) as string

        assert.match(preamble, /function Remove-Item\s*\{/)
        assert.ok(preamble.includes('SendToRecycleBin'), '未使用回收站 API')
        assert.ok(preamble.includes('DeleteDirectory'), '目录分支缺失')
        assert.ok(preamble.includes('Microsoft.VisualBasic.FileIO.FileSystem'), '回收站 API 来源缺失')
        assert.ok(preamble.includes('SupportsShouldProcess'), '-WhatIf / -Confirm 支持缺失')
        assert.ok(preamble.includes("Substring(0, 2) -eq '\\\\'"), 'UNC 拒绝分支缺失')

        // 关键语义：失败时保留文件，绝不能回落成真删。
        assert.ok(!preamble.includes('Microsoft.PowerShell.Management\\Remove-Item'), '出现了真删回落')
        assert.match(preamble, /nothing was deleted/)

        // 2026-10-19 实测补的两条：① 全新 `powershell.exe -NoProfile -NonInteractive`
        // 不自动加载 Microsoft.VisualBasic ⇒ 必须显式 Add-Type，否则每次删除都报「找不到类型」；
        // ② E: 卷上 VB 会「回收成功却抛异常」⇒ 不能把异常当成败判据，要按结果回查回收站 $I 记录。
        assert.match(preamble, /Add-Type -AssemblyName 'Microsoft\.VisualBasic'/, '缺少 VisualBasic 程序集加载')
        assert.match(preamble, /\$Recycle\.Bin/, '缺少「按结果回查回收站」分支')

        // 注释与空行应被剥掉（否则每条命令白背几 KB）
        assert.doesNotMatch(preamble, /^\s*#/m, '注释未剥离')
        assert.doesNotMatch(preamble, /\n{2,}/, '空行未压缩')
    })

    it('编码 preamble 保持原样', () => {
        const src = readFileSync(TARGET, 'utf8')
        assert.ok(
            src.includes('[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)'),
            'ENCODING_PREAMBLE 被破坏（UTF-8 输出会乱码）',
        )
        assert.ok(src.includes('"-Command"'), '-Command 参数位丢失')
    })
})
