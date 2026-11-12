/**
 * patch-shell-trash —— 把 shell 删除改道回收站（不真删）。跨平台：Windows(pwsh) + Linux/macOS(bash)。
 *
 * 背景（2026-10-19 / 2026-10-20）：
 * harness 的 fs 工具集**没有 delete 工具**（只有 read / read_image / write / edit，`ctx.fs`
 * 契约里也没有 unlink），删文件唯一手段是 shell（Windows = pwsh 的 `Remove-Item`，别名
 * `rm`/`del`/`erase`/`rd`/`rmdir` 同源；Linux/macOS = bash 的 `rm`/`rmdir`/`del`/`unlink`）。而
 * `tools/pre-execute` 只能 allow/deny/cancel/ask —— `ToolExecutionInput.arguments` 是
 * readonly，**改不了命令**。所以在插件层做不到「把 rm 变成回收站」，只能在命令真正交给
 * shell 之前动手。
 *
 * 本脚本沿 `patch-pi-ai-effort.mjs` 的路子，在 DSH 进程启动前对 vendor 做幂等文本补丁，
 * **每个执行器的源码与产物各打一份**（DSH 以 `node --import tsx/esm apps/cli/src/bin.ts`
 * 启动：包入口 `exports["."]` 指向 `lib/index.js`（产物），但 tsx / tsconfig paths 也可能
 * 解析到 `src/index.ts`（源码），双写才能保证无论解析到哪边都带 preamble）：
 *   - `pwsh-local/…/lib/index.js` + `src/index.ts`（Windows）：`argv(spec)` 是唯一收敛点，
 *     在 `-Command` 前插入 `dasep-trash-preamble.ps1`，用同名函数覆盖 cmdlet `Remove-Item`
 *     （其别名 `del`/`erase`/`rd`/`rmdir` 一并被接管，含删目录）；
 *   - `bash-local/…/lib/index.js` + `src/index.ts`（Linux / macOS）：`execute()` 的
 *     `['bash','-c', command]` 是唯一收敛点，在 `-c` 命令前插入 `dasep-trash-preamble.sh`，
 *     用同名函数覆盖 `rm`/`rmdir`/`del`/`unlink`，按平台走回收站（macOS→osascript /
 *     Linux→gio trash 或 trash-cli），目录与文件一视同仁。
 *
 * 两个 preamble 语义一致（见各文件顶部注释）：
 *  - **失败即报错，绝不回落成真删**（用户要的是"删了能恢复"，回落等于背叛语义）；
 *  - 跨平台边界诚实说明：Windows 已实测；Linux/macOS 因当前环境无法实测，采用 fail-closed
 *    兜底（回收站工具缺失即报错、不删），需在真实平台验证。
 *
 * 生效时机：patch 在 DSH 进程启动前执行（dev-all.js 已挂载；已运行的 DSH 实例需重启）。
 * 开关：`DASEP_TRASH_PATCH=0 node scripts/patch-shell-trash.mjs` 可跳过。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** 补丁标记：文件里出现它即视为已打补丁（幂等）。 */
const MARKER = '/* dasep: shell delete -> recycle bin (see scripts/patch-shell-trash.mjs) */'

/**
 * 2026-11-11 架构调整：把「送回收站」从受限 shell 进程搬到 DSH 主进程。
 *
 * 旧版 preamble 在被 confine 的 PowerShell 里直接调 VB 的 SendToRecycleBin。但
 * workspace-write / read-only 档下该进程持有 WRITE_RESTRICTED 令牌，对
 * `<卷>:\$RECYCLE.Bin\<SID>` 没有写权限 ⇒ FOF_ALLOWUNDO 失败后**退化成永久删除**。
 * read-only 档还强制 ConstrainedLanguage，Add-Type / 非核心 .NET 静态调用直接被禁。
 * 10-19 的「真实闭环」验证是直接 spawn 完整权限 powershell.exe，没走 confine，
 * 所以这个洞一直没暴露 —— 用户实测「删了但回收站里没有」。
 *
 * 现在 preamble 只解析路径并把请求写到 `$env:TEMP/dasep-trash-queue/<id>.request`，
 * 由下面这段注入到 **DSH 主进程**（完整权限、FullLanguage）的 worker 代送回收站，
 * 完成后写 `<id>.done`。preamble 轮询 .done，超时/失败即报错且文件保留（fail-closed）。
 * confine 时 runner 把 TEMP 指到私有 temp 子目录，worker 用「启动时全量发现一次 + 之后只
 * 探测新增子目录」找到它（v3；旧版每 200ms 全盘扫描，会把 DSH 事件循环堵死，见 WORKER_BODY）。
 */
const WORKER_BEGIN = '/* dasep-trash-worker v3 (see scripts/patch-shell-trash.mjs) */'
const WORKER_END = '/* end dasep-trash-worker */'
const WORKER_BODY = [
  '(() => {',
  '  if (globalThis.__dasepTrashWorkerStarted) return;',
  '  globalThis.__dasepTrashWorkerStarted = true;',
  '  const fs = process.getBuiltinModule("node:fs");',
  '  const path = process.getBuiltinModule("node:path");',
  '  const os = process.getBuiltinModule("node:os");',
  '  const cp = process.getBuiltinModule("node:child_process");',
  '  const tmp = os.tmpdir();',
  '  const QUEUE = "dasep-trash-queue";',
  '  const logDir = path.join(os.homedir(), ".dasep", "logs");',
  '  const globalQueue = path.join(tmp, QUEUE);',
  '  // v3 (2026-11-11): 旧版 queueDirs() 把 tmp 下每一个一级子目录都拼成候选队列，',
  '  // tick 每 200ms 对全部候选同步 readdirSync。本机 4395 个子目录 -> 单拍约 1.9s，',
  '  // CPU profile 96% 落在 readdir native => 事件循环被独占，cordis Service.init /',
  '  // gateway 派发拿不到调度（sessionController unavailable / RPC 全挂 / 每实例满载一核）。',
  '  // existsSync、statSync 逐个探测同样是 1.9s —— 换 API 没用，必须减少探测对象。',
  '  // 现在：启动时全量发现一次（一次性成本），之后每 2s 只探测「新出现」的子目录；',
  '  // tick 只遍历确实存在的队列目录（通常就全局那 1 个）。confine 私有 temp 每次 shell',
  '  // 会话新建，<=2s 被发现，远小于 preamble 的 6s 等待上限。',
  '  const known = new Set();',
  '  let discoveredAt = 0;',
  '  const probe = (dir) => { try { if (fs.existsSync(dir)) known.add(dir); } catch {} };',
  '  const discover = () => {',
  '    discoveredAt = Date.now();',
  '    // v3 修复（2026-11-12）：旧版用 seen 跳过已见子目录，但 confine 私有 temp（如 dsh-XXXX）',
  '    // 先于其下的 dasep-trash-queue 创建，seen 阻止二次探测 => 队列永不进 known => 请求堆积',
  '    // 超时 fail-closed（管家跨区删 3 次全失败即此因）。改为每周期重建 known：清空后对每个',
  '    // 一级子目录 + QUEUE 做一次 existsSync，惰性队列必被探到。',
  '    known.clear();',
  '    probe(globalQueue);',
  '    let entries = [];',
  '    try { entries = fs.readdirSync(tmp, { withFileTypes: true }); } catch { return; }',
  '    for (const e of entries) {',
  '      if (!e.isDirectory()) continue;',
  '      probe(path.join(tmp, e.name, QUEUE));',
  '    }',
  '  };',
  '  const q = (s) => "\x27" + String(s).replace(/\x27/g, "\x27\x27") + "\x27";',
  '  const ps = (p) => "$ErrorActionPreference=\x27Stop\x27; Add-Type -AssemblyName \x27Microsoft.VisualBasic\x27; $dasepP=" + q(p) + "; if (Test-Path -LiteralPath $dasepP -PathType Container) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($dasepP,\x27OnlyErrorDialogs\x27,\x27SendToRecycleBin\x27) } else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($dasepP,\x27OnlyErrorDialogs\x27,\x27SendToRecycleBin\x27) }";',
  '  const settle = (dir, id, text) => { try { fs.writeFileSync(path.join(dir, id + ".done"), text, "utf8"); } catch {} };',
  '  const tick = () => {',
  '    const now = Date.now();',
  '    if (now - discoveredAt >= 2000) discover();',
  '    for (const dir of known) {',
  '      let names = [];',
  '      try { names = fs.readdirSync(dir); } catch { continue; }',
  '      for (const n of names) {',
  '        const full = path.join(dir, n);',
  '        if (n.endsWith(".request")) {',
  '          const id = n.slice(0, -8);',
  '          if (fs.existsSync(path.join(dir, id + ".lock")) || fs.existsSync(path.join(dir, id + ".done"))) continue;',
  '          try { if (now - fs.statSync(full).mtimeMs > 30000) { fs.rmSync(full, { force: true }); continue; } } catch { continue; }',
  '          let target = "";',
  '          try { target = fs.readFileSync(full, "utf8").replace(/^\uFEFF/, "").trim(); } catch { continue; }',
  '          if (target === "") { settle(dir, id, "err:empty path"); continue; }',
  '          try { fs.writeFileSync(path.join(dir, id + ".lock"), "1"); } catch { continue; }',
  '          const child = cp.spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", ps(target)], { windowsHide: true, stdio: "ignore" });',
  '          child.on("error", (e) => settle(dir, id, "err:spawn " + e.message));',
  '          child.on("close", () => settle(dir, id, fs.existsSync(target) ? "err:Recycle Bin move failed; item still in place" : "ok"));',
  '        }',
  '        try {',
  '          if (now - fs.statSync(full).mtimeMs > 10000 && (n.endsWith(".done") || n.endsWith(".lock") || n.endsWith(".request"))) fs.rmSync(full, { force: true });',
  '        } catch {}',
  '      }',
  '      const probe = path.join(dir, "preamble.log");',
  '      try {',
  '        if (fs.existsSync(probe)) {',
  '          const text = fs.readFileSync(probe, "utf8");',
  '          if (text) { try { fs.mkdirSync(logDir, { recursive: true }); fs.appendFileSync(path.join(logDir, "trash-ps.log"), text); } catch {} fs.writeFileSync(probe, ""); }',
  '        }',
  '      } catch {}',
  '    }',
  '  };',
  '  const purge = () => {',
  '    for (const d of known) {',
  '      try { for (const n of fs.readdirSync(d)) { if (n.endsWith(".request") || n.endsWith(".done") || n.endsWith(".lock")) { try { fs.rmSync(path.join(d, n), { force: true }); } catch {} } } } catch {}',
  '    }',
  '  };',
  '  discover();',
  '  purge();',
  '  setInterval(tick, 200).unref();',
  '  tick();',
  '})();',
].join('\n')
const WORKER_SNIPPET = `${WORKER_BEGIN}\n${WORKER_BODY}\n${WORKER_END}`
const WORKER_RE = /\/\* dasep-trash-worker v\d+ \(see scripts\/patch-shell-trash\.mjs\) \*\/[\s\S]*?\/\* end dasep-trash-worker \*\//
/** 幂等注入 worker：已有则整块替换（版本升级时可刷新），没有则插到文件开头。 */
const withWorker = (text) => WORKER_RE.test(text)
  ? text.replace(WORKER_RE, () => WORKER_SNIPPET)
  : `${WORKER_SNIPPET}\n${text}`

/**
 * 待打补丁的目标（每个执行器 = 编译产物 lib + TS 源码 src）。每个目标独立提供：
 *   - preambleFile：注入的 preamble 源（ps1=Windows / sh=POSIX）；
 *   - key：JS/TS 侧保存 preamble 的常量名（`const KEY = "…";`）；
 *   - constAnchor / insertBefore：常量插入锚点（正则）与前后位置；
 *   - useAnchor / usePatched：-Command / bash -c 使用点的原样与改后文本（useAnchor 可为正则，
 *     此时 usePatched 为 replace 替换串，可含 `$1` 回引用捕获的缩进）；
 *   - traceAnchor：诊断探针插入点（null = 不加，bash 侧暂不探针）；
 *   - keepCheck：补丁后必须仍保留的既有结构（防止破坏原执行器）。
 */
const TARGETS = [
  {
    label: 'pwsh-lib',
    preambleFile: 'dasep-trash-preamble.ps1',
    key: 'DASEP_TRASH_PREAMBLE',
    path: join(ROOT, 'vendor', 'deepseek-harness', 'packages', 'shell', 'pwsh-local', 'lib', 'index.js'),
    constAnchor: /(const ENCODING_PREAMBLE = "[^"\n]*";\n)/,
    insertBefore: false,
    useAnchor: '`${ENCODING_PREAMBLE}${spec.command}`',
    usePatched: '`${ENCODING_PREAMBLE}${DASEP_TRASH_PREAMBLE}${spec.command}`',
    traceAnchor: 'argv(spec) {',
    keepCheck: /const ENCODING_PREAMBLE = "\[Console\]::OutputEncoding/,
  },
  {
    label: 'pwsh-src',
    preambleFile: 'dasep-trash-preamble.ps1',
    key: 'DASEP_TRASH_PREAMBLE',
    path: join(ROOT, 'vendor', 'deepseek-harness', 'packages', 'shell', 'pwsh-local', 'src', 'index.ts'),
    // src 是 `export const ENCODING_PREAMBLE =` 多行定义 → 改为在其前插入顶层常量。
    constAnchor: /(export const ENCODING_PREAMBLE =)/,
    insertBefore: true,
    useAnchor: '`${ENCODING_PREAMBLE}${spec.command}`',
    usePatched: '`${ENCODING_PREAMBLE}${DASEP_TRASH_PREAMBLE}${spec.command}`',
    traceAnchor: 'protected argv(spec: ShellExecSpec): string[] {',
    keepCheck: /const ENCODING_PREAMBLE =/,
  },
  {
    label: 'bash-lib',
    preambleFile: 'dasep-trash-preamble.sh',
    key: 'BASH_TRASH_PREAMBLE',
    path: join(ROOT, 'vendor', 'deepseek-harness', 'packages', 'shell', 'bash-local', 'lib', 'index.js'),
    constAnchor: /(const DEFAULT_MAX_SPILL_BYTES = 64 \* 1024 \* 1024)/,
    insertBefore: false,
    // lib 编译产物是多行 + 双引号 + tab 缩进：executeArgv(spec, [\n\t"bash",\n\t"-c",\n\t spec.command\n\t]);
    useAnchor: /executeArgv\(spec, \[\n(\s*)("|')bash\2,\n\1("|')-c\3,\n\1(spec\.command)\n\s*\]\);?/,
    usePatched: 'executeArgv(spec, [\n$1"bash",\n$1"-c",\n$1BASH_TRASH_PREAMBLE + "\\n" + spec.command\n$1]);',
    traceAnchor: null,
    keepCheck: /executeArgv\(spec, \[\s*("|')bash\1,?/,
  },
  {
    label: 'bash-src',
    preambleFile: 'dasep-trash-preamble.sh',
    key: 'BASH_TRASH_PREAMBLE',
    path: join(ROOT, 'vendor', 'deepseek-harness', 'packages', 'shell', 'bash-local', 'src', 'index.ts'),
    constAnchor: /(const DEFAULT_MAX_SPILL_BYTES = 64 \* 1024 \* 1024)/,
    insertBefore: false,
    useAnchor: "['bash', '-c', spec.command]",
    usePatched: "['bash', '-c', BASH_TRASH_PREAMBLE + '\\n' + spec.command]",
    traceAnchor: null,
    keepCheck: /\[\s*'bash',\s*'-c',/,
  },
]

/** 读取并压缩一个 preamble 源文件（去注释、压缩空行）；缺失/过短返回 null（fail-open）。 */
const readPreamble = (name) => {
  const f = join(ROOT, 'scripts', name)
  if (!existsSync(f)) {
    console.warn(`[patch-shell-trash] 未找到 ${f}；跳过该目标，删除仍直删`)
    return null
  }
  const p = readFileSync(f, 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/^\s*#.*$/gm, '')
    .replace(/\n{2,}/g, '\n')
    .trim()
  if (p.length < 200) {
    console.warn(`[patch-shell-trash] ${name} preamble 内容异常（${p.length} 字符）；跳过该目标`)
    return null
  }
  // 末尾必须留换行：preamble 最后一行是 `} catch {}` / `unlink() {...}`，.trim() 后
  // 会和用户命令粘成 `} catch {}Remove-Item ...`（实测能跑但极脆弱）。
  return `${p}\n`
}

/**
 * 读取 `const KEY = "…";` 里的字符串字面量位置。
 * 2026-11-11：原来用 `new RegExp('const KEY = ("(?:[^"\\\\]|\\\\.)*");')` 解析，
 * 在 bash preamble（大量转义引号）上会**灾难性回溯卡死几分钟**。常量本来就是
 * JSON.stringify 生成的单行字面量，按行取首尾双引号即可，O(n) 且无回溯。
 */
const readConstLiteral = (text, key) => {
  const at = text.indexOf(`const ${key} = `)
  if (at < 0) return null
  const eol = text.indexOf('\n', at)
  const line = text.slice(at, eol < 0 ? undefined : eol)
  const first = line.indexOf('"')
  const last = line.lastIndexOf('"')
  if (first < 0 || last <= first) return null
  return { raw: line.slice(first, last + 1), start: at + first, end: at + last + 1 }
}

/** 对单个目标应用补丁；幂等 + 失配 fail-open。 */
const applyPatchTo = (t, preamble) => {
  if (preamble === null) return { applied: false, warn: true }
  if (!existsSync(t.path)) {
    console.warn(`[patch-shell-trash] 未找到 ${t.path}（vendor 结构可能已变更）；[${t.label}] 跳过，删除仍直删`)
    return { applied: false, warn: true }
  }
  const original = readFileSync(t.path, 'utf8')

  // JS/TS 侧诊断探针（2026-10-19，排障用，验证后可删）：argv() 每次被调用时（DASEP_TRASH_TRACE=1
  // 才真正写盘）追加一行到 ~/.dasep/logs/trash-argv.log。与 ps1 尾部的 PS 侧探针（trash-ps.log）
  // 配对定位「preamble 到底断在哪一层」：JS 有 PS 无 ⇒ -Command 文本没进 pwsh；JS 无 ⇒ argv()
  // 没走补丁（进程没加载补丁后的模块）；两者齐有且删除仍直删 ⇒ 问题在 preamble 内部。
  const TRACE_SNIPPET =
    'try { if (process.env.DASEP_TRASH_TRACE === "1") process.getBuiltinModule("node:fs")' +
    '.appendFileSync(process.env.USERPROFILE + "/.dasep/logs/trash-argv.log", ' +
    'new Date().toISOString() + " argv pid=" + process.pid + " cmdLen=" + String(spec.command ?? "").length + "\\n"); } catch {}'
  const withTrace = (text) => {
    if (t.traceAnchor === null) return text
    if (text.includes('trash-argv.log') || !text.includes(t.traceAnchor)) return text
    // 函数式替换：替换串里的 `$` 一律当字面量，别被 RegExp 替换语义吃掉。
    return text.replace(t.traceAnchor, () => `${t.traceAnchor}\n\t\t${TRACE_SNIPPET}`)
  }

  // 是否已打过补丁：以「常量已存在」为准（比 usePatched 更可靠，兼容字符串与正则两种使用点）。
  const literal = readConstLiteral(original, t.key)

  let next = original
  if (literal !== null) {
    // ⭐ 已打过补丁时**不简单跳过**：preamble 内容可能已变更（修 bug / 补语义），
    // 必须重注入，否则用户改了 .ps1 / .sh 却发现运行时还是旧行为（2026-10-19 踩过）。
    let current
    try { current = JSON.parse(literal.raw) } catch { current = null }
    if (current !== preamble) {
      // 整行重写（而不是只换字面量）：2026-11-11 发现旧版用 `String.replace(re, 替换串)`
      // 注入 preamble，shell 代码里的 `$1` / `$$` 被当成捕获组 / 转义美元，把 bash 常量
      // 写成了嵌套的坏 JSON。整行替换能把这种历史损坏一并自愈，且不解析任何 `$`。
      const lineStart = original.lastIndexOf('\n', literal.start - 1) + 1
      const lineEnd = original.indexOf('\n', literal.end)
      const refreshed = original.slice(0, lineStart)
        + `const ${t.key} = ${JSON.stringify(preamble)};`
        + (lineEnd < 0 ? '' : original.slice(lineEnd))
      if (refreshed === original) {
        console.warn(`[patch-shell-trash] [${t.label}] preamble 已变更但常量替换失败；未写入`)
        return { applied: false, warn: true }
      }
      next = refreshed
    }
  } else {
    const useMatch = t.useAnchor instanceof RegExp ? t.useAnchor.test(original) : original.includes(t.useAnchor)
    if (!t.constAnchor.test(original) || !useMatch) {
      console.warn(
        `[patch-shell-trash] [${t.label}] 未匹配到常量锚点或使用点（vendor 可能已升级/被改）；未做任何修改，删除仍直删`,
      )
      return { applied: false, warn: true }
    }
    const constLine = `${MARKER}\nconst ${t.key} = ${JSON.stringify(preamble)};\n`
    // 所有替换都用函数式：替换串里的 `$` 一律是字面量。只有 usePatched 里**刻意**
    // 写下的 `$1`（bash-lib 的缩进回引用）需要手动还原。
    const applyUse = (text) => t.useAnchor instanceof RegExp
      ? text.replace(t.useAnchor, (...m) => t.usePatched.replace(/\$1/g, () => String(m[1] ?? '')))
      : text.replace(t.useAnchor, () => t.usePatched)
    next = t.insertBefore
      ? applyUse(original.replace(t.constAnchor, (...m) => `${constLine}${String(m[1] ?? '')}`))
      : applyUse(original.replace(t.constAnchor, (...m) => `${String(m[1] ?? '')}${constLine}`))
  }

  next = withWorker(withTrace(next))
  if (next === original) {
    console.log(`[patch-shell-trash] [${t.label}] 补丁已生效且内容与 preamble 一致（幂等跳过）`)
    return { applied: true, already: true }
  }

  writeFileSync(t.path, next, 'utf8')

  // 回读校验：标记在、使用点已改、常量在、既有结构保留（编码 preamble / bash -c 不能被破坏）。
  // 正则使用点的替换串含 `$1`（回引用缩进），不能用 includes(usePatched)，改用常量是否已参与拼接。
  const check = readFileSync(t.path, 'utf8')
  const useOk = t.useAnchor instanceof RegExp ? /BASH_TRASH_PREAMBLE/.test(check) : check.includes(t.usePatched)
  const ok =
    check.includes(MARKER) &&
    check.includes(WORKER_BEGIN) &&
    useOk &&
    new RegExp(`const ${t.key} = "`).test(check) &&
    t.keepCheck.test(check)
  if (!ok) {
    console.warn(`[patch-shell-trash] [${t.label}] 补丁写回后校验异常；请人工检查 ${t.path}`)
    return { applied: true, verifyFailed: true }
  }

  console.log(
    `[patch-shell-trash] [${t.label}] 已接管 shell 删除（${t.preambleFile}，preamble ${preamble.length} 字符）：${t.path}`,
  )
  return { applied: true }
}

/** 执行补丁（幂等、失配 fail-open）。dev-all.js 直接 import 调用；也可独立 `node` 运行。 */
export function patchShellTrash() {
  if (process.env.DASEP_TRASH_PATCH === '0') {
    console.log('[patch-shell-trash] DASEP_TRASH_PATCH=0，跳过（删除仍直删）')
    return { applied: false, skipped: true }
  }

  // 每个 preamble 源只读一次，两个目标共享。
  const preambleByFile = {}
  for (const t of TARGETS) {
    if (!(t.preambleFile in preambleByFile)) {
      preambleByFile[t.preambleFile] = readPreamble(t.preambleFile)
    }
  }

  const results = TARGETS.map((t) => applyPatchTo(t, preambleByFile[t.preambleFile]))
  if (results.some((r) => !r.applied)) return { applied: false, warn: true, targets: results }
  if (results.some((r) => r.verifyFailed)) return { applied: true, verifyFailed: true, targets: results }
  return { applied: true, already: results.every((r) => r.already), targets: results }
}

// 独立运行入口（`node scripts/patch-shell-trash.mjs`）。无论成败都退出 0：失配时 DSH 也必须能起。
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  patchShellTrash()
}
