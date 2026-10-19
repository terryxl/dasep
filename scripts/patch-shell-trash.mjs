/**
 * patch-shell-trash —— 把 shell 删除改道回收站（不真删）。
 *
 * 背景（2026-10-19）：
 * harness 的 fs 工具集**没有 delete 工具**（只有 read / read_image / write / edit，`ctx.fs`
 * 契约里也没有 unlink），删文件唯一手段是 shell（win32 = pwsh 的 `Remove-Item`，其别名
 * `rm` / `del` / `erase` / `rd` / `rmdir` 同源）。而 `tools/pre-execute` 只能
 * allow/deny/cancel/ask —— `ToolExecutionInput.arguments` 是 readonly，**改不了命令**。
 * 所以在插件层做不到「把 rm 变成回收站」，只能在命令真正交给 pwsh 之前动手。
 *
 * 本脚本沿 `patch-pi-ai-effort.mjs` 的路子，在 DSH 进程启动前对 vendor **编译产物**做幂等
 * 文本补丁：`pwsh-local/lib/index.js` 的 `argv(spec)` 是所有 pwsh 执行的唯一收敛点
 * （`pwsh-sandbox` 的 `confine()` 调 `this.argv(spec)`，`danger-full-access` 走
 * `super.execute()` 也调 `argv()`，`tool-pwsh` / `tool-pwsh-persistent` 都经 `ctx.shell`），
 * 因此在 `-Command` 前插入一段 PowerShell preamble，用同名函数覆盖 `Remove-Item`：
 *
 *   PowerShell 命令解析优先级 alias > function > cmdlet ⇒ `rm` / `del` / `erase` / `rd`
 *   这些别名解析到 `Remove-Item` 后，命中的是我们定义的函数，而不是 cmdlet。
 *   （2026-10-19 在本机 5.1 实测：五个入口全部命中，管道绑定拿到的也是完整路径。）
 *
 * 语义（见 `scripts/dasep-trash-preamble.ps1` 顶部注释）：
 *  - 走 `[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile/DeleteDirectory(..., SendToRecycleBin)`；
 *  - **失败即报错，绝不回落成真删**（用户要的是"删了能恢复"，回落等于背叛语义）；
 *  - UNC / 网络盘拒绝（回收站装不下，SHFileOperation 会直接永久删除）；
 *  - 非空目录未给 `-Recurse` 照原 cmdlet 报错（不放宽语义）；
 *  - `-WhatIf` / `-Confirm` 保留。
 *
 * 边界（诚实说明）：
 *  - 只覆盖 pwsh 这条路径。Windows 上若模型改用 `bash` 工具的 `rm`，本补丁不生效
 *    （bash 侧要另做，跨平台回收站实现不同）。命令里显式写 `[System.IO.File]::Delete()`
 *    或 `cmd /c del` 也会绕过 —— 防不胜防，但模型的第一反应是 `Remove-Item`。
 *  - 本机没装 pwsh 7，dasep 的 `resolvePwshPath` 会回落到 Windows PowerShell 5.1，
 *    所以 preamble 只用 5.1 兼容语法（不用 `??`、三元、`-AsHashtable`）。
 *
 * 生效时机：patch 在 DSH 进程启动前执行（dev-all.js 已挂载；已运行的 DSH 实例需重启）。
 * 开关：`DASEP_TRASH_PATCH=0 node scripts/patch-shell-trash.mjs` 可跳过。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const PREAMBLE_FILE = join(ROOT, 'scripts', 'dasep-trash-preamble.ps1')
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

/** 补丁标记：文件里出现它即视为已打补丁（幂等）。 */
const MARKER = '/* dasep: shell delete -> recycle bin (see scripts/patch-shell-trash.mjs) */'
/** 常量锚点：`const ENCODING_PREAMBLE = "...";` 之后插入 preamble 常量。 */
const ENCODING_ANCHOR = /(const ENCODING_PREAMBLE = "[^"\n]*";\n)/
/** 使用点：唯一一处把 ENCODING_PREAMBLE 拼进 -Command 的地方。 */
const USE_ANCHOR = '`${ENCODING_PREAMBLE}${spec.command}`'
const USE_PATCHED = '`${ENCODING_PREAMBLE}${DASEP_TRASH_PREAMBLE}${spec.command}`'

/**
 * 执行补丁（幂等、失配 fail-open）。dev-all.js 直接 import 调用；也可独立 `node` 运行。
 * @returns 结构化结果，供调用方决定日志级别。
 */
export function patchShellTrash() {
  if (process.env.DASEP_TRASH_PATCH === '0') {
    console.log('[patch-shell-trash] DASEP_TRASH_PATCH=0，跳过（删除仍直删）')
    return { applied: false, skipped: true }
  }
  if (!existsSync(TARGET)) {
    console.warn(`[patch-shell-trash] 未找到 ${TARGET}（vendor 结构可能已变更）；本次跳过，删除仍直删`)
    return { applied: false, warn: true }
  }
  if (!existsSync(PREAMBLE_FILE)) {
    console.warn(`[patch-shell-trash] 未找到 ${PREAMBLE_FILE}；本次跳过，删除仍直删`)
    return { applied: false, warn: true }
  }

  // 注释与空行只服务于维护者；嵌进每条命令的 -Command 是纯负担（Windows 命令行上限 32K）。
  const preamble = readFileSync(PREAMBLE_FILE, 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/^\s*#.*$/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim()
  if (preamble.length < 200) {
    console.warn(`[patch-shell-trash] preamble 内容异常（${preamble.length} 字符）；跳过`)
    return { applied: false, warn: true }
  }

  const original = readFileSync(TARGET, 'utf8')

  // JS 侧诊断探针（2026-10-19，排障用，验证后可删）：argv() 每次被调用时（DASEP_TRASH_TRACE=1
  // 才真正写盘）追加一行到 ~/.dasep/logs/trash-argv.log。与 ps1 尾部的 PS 侧探针（trash-ps.log）
  // 配对定位「preamble 到底断在哪一层」：JS 有 PS 无 ⇒ -Command 文本没进 pwsh；JS 无 ⇒ argv()
  // 没走补丁（进程没加载补丁后的模块）；两者齐有且删除仍直删 ⇒ 问题在 preamble 内部。
  const TRACE_ANCHOR = 'argv(spec) {'
  const TRACE_SNIPPET =
    'try { if (process.env.DASEP_TRASH_TRACE === "1") process.getBuiltinModule("node:fs")' +
    '.appendFileSync(process.env.USERPROFILE + "/.dasep/logs/trash-argv.log", ' +
    'new Date().toISOString() + " argv pid=" + process.pid + " cmdLen=" + String(spec.command ?? "").length + "\\n"); } catch {}'
  const withTrace = (text) => {
    if (text.includes('trash-argv.log') || !text.includes(TRACE_ANCHOR)) return text
    return text.replace(TRACE_ANCHOR, `${TRACE_ANCHOR}\n\t\t${TRACE_SNIPPET}`)
  }

  let next = original
  if (original.includes(USE_PATCHED)) {
    // ⭐ 已打过补丁时**不简单跳过**：preamble 内容可能已变更（修 bug / 补语义），
    // 必须重注入，否则用户改了 .ps1 却发现运行时还是旧行为（2026-10-19 踩过：同进程验证
    // 通过了、真实子进程缺程序集，改 .ps1 却因幂等跳过而没生效）。
    const constRe = /const DASEP_TRASH_PREAMBLE = ("(?:[^"\\]|\\.)*");/
    const m = original.match(constRe)
    const current = m !== null ? JSON.parse(m[1]) : ''
    if (current !== preamble) {
      const refreshed = original.replace(constRe, `const DASEP_TRASH_PREAMBLE = ${JSON.stringify(preamble)};`)
      if (refreshed === original) {
        console.warn('[patch-shell-trash] preamble 已变更但常量替换失败；未写入')
        return { applied: false, warn: true }
      }
      next = refreshed
    }
  } else {
    if (!ENCODING_ANCHOR.test(original) || !original.includes(USE_ANCHOR)) {
      console.warn(
        `[patch-shell-trash] ${TARGET} 中未匹配到 ENCODING_PREAMBLE 锚点或 argv 使用点（vendor 可能已升级/被改）；未做任何修改，删除仍直删`,
      )
      return { applied: false, warn: true }
    }
    next = original
      .replace(ENCODING_ANCHOR, `$1${MARKER}\nconst DASEP_TRASH_PREAMBLE = ${JSON.stringify(preamble)};\n`)
      .replace(USE_ANCHOR, USE_PATCHED)
  }

  next = withTrace(next)
  if (next === original) {
    console.log('[patch-shell-trash] 补丁已生效且内容与 preamble 一致（幂等跳过）')
    return { applied: true, already: true }
  }

  writeFileSync(TARGET, next, 'utf8')

  // 回读校验：标记在、使用点已改、常量在、ENCODING_PREAMBLE 原样保留（编码 preamble 不能被破坏）。
  const check = readFileSync(TARGET, 'utf8')
  const ok =
    check.includes(MARKER) &&
    check.includes(USE_PATCHED) &&
    check.includes('const DASEP_TRASH_PREAMBLE = "') &&
    /const ENCODING_PREAMBLE = "\[Console\]::OutputEncoding/.test(check)
  if (!ok) {
    console.warn(`[patch-shell-trash] 补丁写回后校验异常；请人工检查 ${TARGET}`)
    return { applied: true, verifyFailed: true }
  }

  console.log(
    `[patch-shell-trash] 已接管 shell 删除：Remove-Item / rm / del / erase / rd → 回收站（preamble ${preamble.length} 字符；${TARGET}）`,
  )
  return { applied: true }
}

// 独立运行入口（`node scripts/patch-shell-trash.mjs`）。无论成败都退出 0：失配时 DSH 也必须能起。
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  patchShellTrash()
}
