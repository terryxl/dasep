/**
 * shell 删除改道回收站的补丁测试（`scripts/patch-shell-trash.mjs`）
 *
 * 跑法：`node --test tests/shell-trash-patch.test.ts`
 *
 * 2026-11-11 架构调整（断言随之重写）：
 *   旧版 preamble 在**被沙箱限制的 shell 进程里**直接调 VB 的 SendToRecycleBin。
 *   实测 workspace-write / read-only 档下该进程持有 WRITE_RESTRICTED 令牌，写不进
 *   `<卷>:\$RECYCLE.Bin\<SID>` ⇒ 退化成永久删除；read-only 还强制 ConstrainedLanguage，
 *   Add-Type / 非核心 .NET 静态调用直接被禁。
 *   现在：preamble 只把请求投到 TEMP 队列，由注入到 **DSH 主进程**（完整权限）的
 *   host worker 代送回收站。因此「preamble 里含 SendToRecycleBin」从正确断言变成了
 *   **必须失败的回归信号**。
 *
 * 覆盖：
 *   1. 幂等：连续打两次补丁，文件字节不变；
 *   2. 结构：常量定义在使用点之前、合法 JSON 字符串；
 *   3. preamble 只投队列，不在受限进程里碰回收站 API，失败 fail-closed；
 *   4. host worker 在完整权限侧代送，且不会重放陈旧请求；
 *   5. bash preamble 的 `$1` / `$$` 没被 String.replace 的替换语义吃掉（10-19 起的老坑）；
 *   6. 不伤及既有编码 preamble（`[Console]::OutputEncoding`）。
 *
 * 说明：本测试直接作用于 vendor 的 lib/index.js（补丁目标），跑完是「已打补丁」状态，
 * 与 dev-all 启动时一致——不是临时副本。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = join(ROOT, 'scripts', 'patch-shell-trash.mjs')
const shellDir = join(ROOT, 'vendor', 'deepseek-harness', 'packages', 'shell')
const TARGET = join(shellDir, 'pwsh-local', 'lib', 'index.js')
const BASH_TARGET = join(shellDir, 'bash-local', 'lib', 'index.js')
const MARKER = '/* dasep: shell delete -> recycle bin'
const USE_PATCHED = '${ENCODING_PREAMBLE}${DASEP_TRASH_PREAMBLE}${spec.command}'
const WORKER_BEGIN = '/* dasep-trash-worker v2 (see scripts/patch-shell-trash.mjs) */'
const WORKER_END = '/* end dasep-trash-worker */'

const runPatch = () => execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8' })

/** 按行取 `const KEY = "…";` 的字面量；不用正则解析（长常量会灾难性回溯）。 */
function readConst(src: string, key: string): string {
    const at = src.indexOf(`const ${key} = `)
    assert.ok(at >= 0, `缺少常量 ${key}`)
    const line = src.slice(at).split('\n')[0]
    return JSON.parse(line.slice(line.indexOf('"'), line.lastIndexOf('"') + 1)) as string
}

describe('shell 删除 → 回收站 补丁', () => {
    it('打补丁后结构完整，且重复执行幂等', () => {
        runPatch()
        const first = readFileSync(TARGET, 'utf8')
        assert.ok(first.includes(MARKER), '缺少补丁标记')
        assert.ok(first.includes(USE_PATCHED), 'argv 使用点未改写')
        assert.ok(first.includes(WORKER_BEGIN), '缺少 host worker')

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
        assert.ok(readConst(src, 'DASEP_TRASH_PREAMBLE').length > 1000, 'preamble 过短')
    })

    it('preamble 只投递队列，不在受限 shell 进程里调回收站 API', () => {
        const preamble = readConst(readFileSync(TARGET, 'utf8'), 'DASEP_TRASH_PREAMBLE')

        assert.match(preamble, /function Remove-Item\s*\{/)
        assert.ok(preamble.includes('dasep-trash-queue'), '未使用 host worker 队列')
        assert.ok(preamble.includes('.request') && preamble.includes('.done'), '队列协议不完整')

        // 关键回归信号：受限令牌下这些调用会退化成永久删除 / 被 ConstrainedLanguage 拒绝。
        assert.ok(!preamble.includes('SendToRecycleBin'), 'preamble 又自己调回收站 API 了')
        assert.ok(!preamble.includes('Microsoft.VisualBasic'), 'preamble 又依赖 VB 程序集了')
        assert.ok(!preamble.includes('Add-Type'), 'preamble 在 CL 模式下会失败')

        // fail-closed：worker 没响应 / 失败时报错且文件保留，绝不回落成真删。
        assert.match(preamble, /nothing was deleted/)
        assert.ok(!preamble.includes('Microsoft.PowerShell.Management\\Remove-Item'), '出现了真删回落')
        assert.ok(preamble.includes('SupportsShouldProcess'), '-WhatIf / -Confirm 支持缺失')
        assert.match(preamble, /network location/, 'UNC 拒绝分支缺失')
        assert.match(preamble, /preamble\.log/, '缺少无条件自证日志')

        // 注释与空行应被剥掉（否则每条命令白背几 KB）
        assert.doesNotMatch(preamble, /^\s*#/m, '注释未剥离')
        assert.doesNotMatch(preamble, /\n{2,}/, '空行未压缩')
    })

    it('host worker 在完整权限侧代送回收站，且不会重放陈旧请求', () => {
        const src = readFileSync(TARGET, 'utf8')
        const a = src.indexOf(WORKER_BEGIN)
        const b = src.indexOf(WORKER_END)
        assert.ok(a >= 0 && b > a, 'worker 代码段不完整')
        const worker = src.slice(a, b + WORKER_END.length)

        assert.ok(worker.includes('Microsoft.VisualBasic.FileIO.FileSystem'), '回收站 API 来源缺失')
        assert.ok(worker.includes('SendToRecycleBin'), 'worker 未送回收站')
        assert.ok(worker.includes('DeleteDirectory'), '目录分支缺失')
        assert.ok(worker.includes('setInterval'), 'worker 未启动轮询')
        assert.ok(worker.includes('purge()'), '重启时未清空陈旧请求（会误删重建的同名文件）')
        assert.ok(worker.includes('> 30000'), '缺少请求年龄闸门')
        assert.ok(worker.includes('trash-ps.log'), '未转发 preamble 自证日志')
        // E: 卷上 VB 会「回收成功却抛异常」⇒ 以原路径是否还在为准，不看进程退出码。
        assert.ok(worker.includes('fs.existsSync(target)'), '成败判据不是「原路径是否还在」')
    })

    it('bash preamble 的 $1 / $$ 没被 String.replace 替换语义吃掉', () => {
        const sh = readConst(readFileSync(BASH_TARGET, 'utf8'), 'BASH_TRASH_PREAMBLE')
        assert.ok(sh.includes('dasep-trash-queue'), 'Windows bash 侧未接入 host worker 队列')
        assert.ok(sh.includes('__d_win_trash "$1"'), '$1 被当成捕获组吃掉了')
        assert.ok(sh.includes('$$'), '$$ 被转义成单个 $ 了')
        assert.ok(!sh.includes('local __d_targets'), '旧 preamble 被 $& 嵌进常量了（历史损坏）')
        assert.match(sh, /fail-closed/, '缺少 fail-closed 报错')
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
