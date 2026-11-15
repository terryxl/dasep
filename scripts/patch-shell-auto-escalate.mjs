/**
 * patch-shell-auto-escalate —— 越界 shell 操作（rm / Remove-Item / 任何工作区外写）
 * 被沙箱拒一次，就**直接弹一次审批**，不让模型自己重试、也不让主程序硬拒。
 *
 * 背景（2026-11-12，用户实报回归）：
 *   - `tool-fs`（write/edit/apply_patch）早在 11-04 就通过 `patch-fs-auto-escalate.mjs`
 *     打了「FS_SANDBOX_DENIED → 自动 approveEscalation('danger-full-access') 弹一次审批」
 *     的补丁；所以「用 write 写工作区外」能正常弹权限条。
 *   - 但 `tool-bash` / `tool-pwsh` 没有这层：删除工作区外文件（rm / Remove-Item）撞上
 *     围栏 `FS_SANDBOX_DENIED` 后，工具只是把 `[sandbox: denied]` 标记甩回给模型，
 *     execute 里**只有模型显式带 sandbox_permissions 才提权**，于是模型只能让用户「换权限模式」，
 *     主程序任务对话表现为「位于工作区之外…当前权限不允许」式硬拒。管家能弹审批是因为它走的是
 *     另一条 employee-approval 流程，与本补丁无关。
 *   - 本补丁把 tool-fs 已经验证过的「被拒不弹审批就自动弹一次」行为，补到 bash/pwsh 上，
 *     让「删工作区外文件」和「写工作区外文件」一致地弹权限申请。
 *
 * 语义边界（与 patch-fs-auto-escalate 对齐）：
 *   - 只对「沙箱拒绝」生效：判据 `result.sandbox?.denied === true`（shell 执行器把拒绝放在结果里，
 *     不像 fs 那样抛错）。其他任何失败（命令错、路径不存在…）一律原样返回，不弹审批、不改文案。
 *   - 仅当当前档为 `workspace-write` 且本次**没有**显式带 `sandbox_permissions` 才自动提权；
 *     已经带过 / 已经更宽档位 → 不重复弹（避免循环）。
 *   - 按 `工具名:workdir` 记一次去重：同一次操作最多弹一次；用户拒绝后模型再试只返回拒绝结果。
 *   - 闸门 `approveEscalation` 复用 vendor 既有 fail-closed 序列；`DASEP_FS_AUTO_ESCALATE=0` 可整体跳过。
 *   - v3（2026-11-15）：问前查会话级提权记忆（`globalThis.__dasepEscalation.hasGrant`，
 *     用户点过「始终允许」→ 免弹直接放行），并登记 `callId → grantKey` 让授权条
 *     出现「始终允许」；桥不可用时退回 v2 行为。
 *
 * 生效：patch 在 DSH 启动前执行（dev-all.js 已挂载），**已运行的 DSH 实例需重启**。
 *
 * 幂等：每个锚点带独立 marker；已注入即跳过。锚点失配只 warn，不阻塞启动（fail-open）。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
// 默认指向真实 vendor 根（与 patch-fs-auto-escalate.mjs 同款约定）；
// 测试钩子 DASEP_SHELL_PATCH_ROOT 指向一个含 packages/shell/tool-bash 与 tool-pwsh 的副本根，
// 即可 dry-run 验证，不碰真实 vendor。
const PATCH_ROOT = process.env.DASEP_SHELL_PATCH_ROOT
  ? process.env.DASEP_SHELL_PATCH_ROOT
  : join(ROOT, 'vendor', 'deepseek-harness')

const HELPER_MARKER = 'dasep: shell auto-escalate (scripts/patch-shell-auto-escalate.mjs)'
const HELPER_V3_MARKER = 'dasep: shell auto-escalate v3 (scripts/patch-shell-auto-escalate.mjs)'
const DIRECT_MARKER = 'dasep: shell auto-escalate direct (scripts/patch-shell-auto-escalate.mjs)'
const WAIT_MARKER = 'dasep: shell auto-escalate waitOnJob (scripts/patch-shell-auto-escalate.mjs)'

/**
 * v2 helper（仅作 v3 升级的替换源）。v3（2026-11-15）在 v2 基础上加：
 *  - 问前查 globalThis.__dasepEscalation.hasGrant（用户点过「始终允许」→ 免弹直接放行）；
 *  - 问前 registerAsk(callId, grantKey) —— answerer 据此让授权条出现「始终允许」。
 * 桥不可用时行为退回 v2（每次弹、仅本次生效）—— fail-safe 方向。
 */
function helperBlockV2(indent, escalateFn) {
  if (indent === '\t') {
    return `\t/* ${HELPER_MARKER} */
\tconst dasepShellDeniedSeen = new Set();
\tconst dasepShellDeniedPolicy = async (result, exec, policy, toolName, workdir) => {
\t\tif (globalThis.process?.env?.DASEP_FS_AUTO_ESCALATE === "0") return void 0;
\t\tif (!result || !result.sandbox || result.sandbox.denied !== true) return void 0;
\t\tif (policy === void 0 || policy.mode !== "workspace-write") return void 0;
\t\tconst dasepKey = \`\${toolName}:\${workdir ?? ""}\`;
\t\tif (dasepShellDeniedSeen.has(dasepKey)) return void 0;
\t\tlet approvedMode;
\t\ttry {
\t\t\tapprovedMode = await ${escalateFn}("danger-full-access", \`需要删除/操作工作区之外的文件（\${workdir ?? ""}），本次操作请放行\`, exec, policy);
\t\t} catch (e) {
\t\t\tdasepShellDeniedSeen.add(dasepKey);
\t\t\tthrow e;
\t\t}
\t\treturn { ...policy, mode: approvedMode };
\t};
`
  }
  return `  /* ${HELPER_MARKER} */
  const dasepShellDeniedSeen = new Set()
  const dasepShellDeniedPolicy = async (result, exec, policy, toolName, workdir) => {
    if (globalThis.process?.env?.DASEP_FS_AUTO_ESCALATE === '0') return undefined
    if (!result || !result.sandbox || result.sandbox.denied !== true) return undefined
    if (policy === undefined || policy.mode !== 'workspace-write') return undefined
    const dasepKey = \`\${toolName}:\${workdir ?? ''}\`
    if (dasepShellDeniedSeen.has(dasepKey)) return undefined
    let approvedMode
    try {
      approvedMode = await ${escalateFn}('danger-full-access', \`需要删除/操作工作区之外的文件（\${workdir ?? ''}），本次操作请放行\`, exec, policy)
    } catch (e) {
      dasepShellDeniedSeen.add(dasepKey)
      throw e
    }
    return { ...policy, mode: approvedMode }
  }
`
}

/** 生成某工具（bash/pwsh）的 v3 helper 注入（Lib 用 tab、Src 用 2 空格；escalation fn 不同）。 */
function helperBlock(indent, escalateFn) {
  if (indent === '\t') {
    return `\t/* ${HELPER_V3_MARKER} */
\tconst dasepShellDeniedSeen = new Set();
\tconst dasepShellDeniedPolicy = async (result, exec, policy, toolName, workdir) => {
\t\tif (globalThis.process?.env?.DASEP_FS_AUTO_ESCALATE === "0") return void 0;
\t\tif (!result || !result.sandbox || result.sandbox.denied !== true) return void 0;
\t\tif (policy === void 0 || policy.mode !== "workspace-write") return void 0;
\t\tconst dasepKey = \`\${toolName}:\${workdir ?? ""}\`;
\t\tif (dasepShellDeniedSeen.has(dasepKey)) return void 0;
\t\tconst dasepBridge = globalThis.__dasepEscalation;
\t\tif (dasepBridge !== void 0) {
\t\t\tconst dasepGrantKey = \`escalation:\${toolName}:\${workdir ?? ""}\`;
\t\t\tif (dasepBridge.hasGrant(exec.agent?.id ?? "", dasepGrantKey) === true) {
\t\t\t\treturn { ...policy, mode: "danger-full-access" };
\t\t\t}
\t\t\tif (exec.callId !== void 0) dasepBridge.registerAsk(exec.callId, dasepGrantKey);
\t\t}
\t\tlet approvedMode;
\t\ttry {
\t\t\tapprovedMode = await ${escalateFn}("danger-full-access", \`需要删除/操作工作区之外的文件（\${workdir ?? ""}），本次操作请放行\`, exec, policy);
\t\t} catch (e) {
\t\t\tdasepShellDeniedSeen.add(dasepKey);
\t\t\tthrow e;
\t\t}
\t\treturn { ...policy, mode: approvedMode };
\t};
`
  }
  return `  /* ${HELPER_V3_MARKER} */
  const dasepShellDeniedSeen = new Set()
  const dasepShellDeniedPolicy = async (result, exec, policy, toolName, workdir) => {
    if (globalThis.process?.env?.DASEP_FS_AUTO_ESCALATE === '0') return undefined
    if (!result || !result.sandbox || result.sandbox.denied !== true) return undefined
    if (policy === undefined || policy.mode !== 'workspace-write') return undefined
    const dasepKey = \`\${toolName}:\${workdir ?? ''}\`
    if (dasepShellDeniedSeen.has(dasepKey)) return undefined
    const dasepBridge = (globalThis as { __dasepEscalation?: { hasGrant(s: string, k: string): boolean; registerAsk(id: string, k: string): void } }).__dasepEscalation
    if (dasepBridge !== undefined) {
      const dasepGrantKey = \`escalation:\${toolName}:\${workdir ?? ''}\`
      if (dasepBridge.hasGrant(exec.agent?.id ?? '', dasepGrantKey) === true) {
        return { ...policy, mode: 'danger-full-access' }
      }
      if (exec.callId !== undefined) dasepBridge.registerAsk(exec.callId, dasepGrantKey)
    }
    let approvedMode
    try {
      approvedMode = await ${escalateFn}('danger-full-access', \`需要删除/操作工作区之外的文件（\${workdir ?? ''}），本次操作请放行\`, exec, policy)
    } catch (e) {
      dasepShellDeniedSeen.add(dasepKey)
      throw e
    }
    return { ...policy, mode: approvedMode }
  }
`
}

/** 构造某工具（bash/pwsh）的 6 个 TARGET（helper×1 + direct×1 + waitOnJob×1，lib + src）。 */
function buildTargets(tool, escalateFn) {
  const isBash = tool === 'bash'
  const toolName = isBash ? 'bash' : 'pwsh'
  const LIB = join(PATCH_ROOT, 'packages', 'shell', `tool-${tool}`, 'lib', 'index.js')
  const SRC = join(PATCH_ROOT, 'packages', 'shell', `tool-${tool}`, 'src', 'index.ts')

  // —— helper 注入锚点：approve*Escalation 定义结束后的 ctx.systemPrompt.section({ name: "tool:*" ——
  const libHelperFind = `\tctx.systemPrompt.section({\n\t\tname: "tool:${toolName}",`
  const libHelperRep = helperBlock('\t', escalateFn) + libHelperFind
  const libHelperUpgrade = helperBlockV2('\t', escalateFn) + libHelperFind
  const srcHelperFind = `  ctx.systemPrompt.section({\n    name: 'tool:${toolName}',`
  const srcHelperRep = helperBlock('  ', escalateFn) + srcHelperFind
  const srcHelperUpgrade = helperBlockV2('  ', escalateFn) + srcHelperFind

  // —— direct 前台返回：撞沙箱拒后自动弹一次审批并重试 ——
  const libDirectFind = isBash
    ? `\t\t\t\tconst result = await (await ctx.shell.execute(spec)).result();\n\t\t\t\tif (result.aborted) throw toolAborted();\n\t\t\t\treturn {\n\t\t\t\t\tkind: "foreground",\n\t\t\t\t\t...canonicalBashResult(result, spec.workdir)\n\t\t\t\t};`
    : `\t\t\t\tconst result = await (await ctx.shell.execute(spec)).result();\n\t\t\t\tif (result.aborted) throw toolAborted();\n\t\t\t\treturn canonicalPwshResult(result, spec.workdir);`
  const libDirectRep = isBash
    ? `\t\t\t\tconst result = await (await ctx.shell.execute(spec)).result();\n\t\t\t\tif (result.aborted) throw toolAborted();\n\t\t\t\t/* ${DIRECT_MARKER} */\n\t\t\t\tif (args.sandbox_permissions === void 0) {\n\t\t\t\t\tconst dasepEsc = await dasepShellDeniedPolicy(result, exec, policy, "bash", spec.workdir);\n\t\t\t\t\tif (dasepEsc !== void 0) {\n\t\t\t\t\t\tconst spec2 = ctx.shell.resolve({ ...request, sandboxPolicy: dasepEsc, signal: exec.signal });\n\t\t\t\t\t\tconst r2 = await (await ctx.shell.execute(spec2)).result();\n\t\t\t\t\t\tif (r2.aborted) throw toolAborted();\n\t\t\t\t\t\treturn { kind: "foreground", ...canonicalBashResult(r2, spec2.workdir) };\n\t\t\t\t\t}\n\t\t\t\t}\n\t\t\t\treturn {\n\t\t\t\t\tkind: "foreground",\n\t\t\t\t\t...canonicalBashResult(result, spec.workdir)\n\t\t\t\t};`
    : `\t\t\t\tconst result = await (await ctx.shell.execute(spec)).result();\n\t\t\t\tif (result.aborted) throw toolAborted();\n\t\t\t\t/* ${DIRECT_MARKER} */\n\t\t\t\tif (args.sandbox_permissions === void 0) {\n\t\t\t\t\tconst dasepEsc = await dasepShellDeniedPolicy(result, exec, policy, "pwsh", spec.workdir);\n\t\t\t\t\tif (dasepEsc !== void 0) {\n\t\t\t\t\t\tconst spec2 = ctx.shell.resolve({ ...request, sandboxPolicy: dasepEsc, signal: exec.signal });\n\t\t\t\t\t\tconst r2 = await (await ctx.shell.execute(spec2)).result();\n\t\t\t\t\t\tif (r2.aborted) throw toolAborted();\n\t\t\t\t\t\treturn canonicalPwshResult(r2, spec2.workdir);\n\t\t\t\t\t}\n\t\t\t\t}\n\t\t\t\treturn canonicalPwshResult(result, spec.workdir);`

  const srcDirectFind = isBash
    ? `        const spec = ctx.shell.resolve({ ...request, signal: exec.signal })\n        const foreground = await ctx.shell.execute(spec)\n        const result = await foreground.result()\n        if (result.aborted) throw toolAborted()\n        return { kind: 'foreground' as const, ...canonicalBashResult(result, spec.workdir) }`
    : `        const spec = ctx.shell.resolve({ ...request, signal: exec.signal })\n        const foreground = await ctx.shell.execute(spec)\n        const result = await foreground.result()\n        if (result.aborted) throw toolAborted()\n        return canonicalPwshResult(result, spec.workdir)`
  const srcDirectRep = isBash
    ? `        const spec = ctx.shell.resolve({ ...request, signal: exec.signal })\n        const foreground = await ctx.shell.execute(spec)\n        const result = await foreground.result()\n        if (result.aborted) throw toolAborted()\n        /* ${DIRECT_MARKER} */\n        if (args.sandbox_permissions === undefined) {\n          const dasepEsc = await dasepShellDeniedPolicy(result, exec, policy, 'bash', spec.workdir)\n          if (dasepEsc !== undefined) {\n            const spec2 = ctx.shell.resolve({ ...request, sandboxPolicy: dasepEsc, signal: exec.signal })\n            const r2 = await (await ctx.shell.execute(spec2)).result()\n            if (r2.aborted) throw toolAborted()\n            return { kind: 'foreground' as const, ...canonicalBashResult(r2, spec2.workdir) }\n          }\n        }\n        return { kind: 'foreground' as const, ...canonicalBashResult(result, spec.workdir) }`
    : `        const spec = ctx.shell.resolve({ ...request, signal: exec.signal })\n        const foreground = await ctx.shell.execute(spec)\n        const result = await foreground.result()\n        if (result.aborted) throw toolAborted()\n        /* ${DIRECT_MARKER} */\n        if (args.sandbox_permissions === undefined) {\n          const dasepEsc = await dasepShellDeniedPolicy(result, exec, policy, 'pwsh', spec.workdir)\n          if (dasepEsc !== undefined) {\n            const spec2 = ctx.shell.resolve({ ...request, sandboxPolicy: dasepEsc, signal: exec.signal })\n            const r2 = await (await ctx.shell.execute(spec2)).result()\n            if (r2.aborted) throw toolAborted()\n            return canonicalPwshResult(r2, spec2.workdir)\n          }\n        }\n        return canonicalPwshResult(result, spec.workdir)`

  // —— waitOnJob 前台返回：同样补一次自动弹审批（锚定唯一 return 语句）——
  const libWaitFind = isBash
    ? `\t\t\treturn {\n\t\t\t\tkind: "foreground",\n\t\t\t\t...canonicalBashResult(result, spec.workdir),\n\t\t\t\t...stopped !== void 0 ? { stopped } : {}\n\t\t\t};`
    : `\t\t\treturn {\n\t\t\t\t...canonicalPwshResult(result, spec.workdir),\n\t\t\t\t...stopped !== void 0 ? { stopped } : {}\n\t\t\t};`
  const libWaitRep = isBash
    ? `\t\t\t/* ${WAIT_MARKER} */\n\t\t\tconst dasepEsc = await dasepShellDeniedPolicy(result, exec, spec.sandboxPolicy, "bash", spec.workdir);\n\t\t\tif (dasepEsc !== void 0) {\n\t\t\t\tconst spec2 = ctx.shell.resolve({ ...spec, sandboxPolicy: dasepEsc, signal: exec.signal });\n\t\t\t\tconst fg2 = await ctx.shell.execute(spec2);\n\t\t\t\tconst r2 = await fg2.result();\n\t\t\t\treturn { kind: "foreground", ...canonicalBashResult(r2, spec2.workdir) };\n\t\t\t}\n\t\t\treturn {\n\t\t\t\tkind: "foreground",\n\t\t\t\t...canonicalBashResult(result, spec.workdir),\n\t\t\t\t...stopped !== void 0 ? { stopped } : {}\n\t\t\t};`
    : `\t\t\t/* ${WAIT_MARKER} */\n\t\t\tconst dasepEsc = await dasepShellDeniedPolicy(result, exec, spec.sandboxPolicy, "pwsh", spec.workdir);\n\t\t\tif (dasepEsc !== void 0) {\n\t\t\t\tconst spec2 = ctx.shell.resolve({ ...spec, sandboxPolicy: dasepEsc, signal: exec.signal });\n\t\t\t\tconst fg2 = await ctx.shell.execute(spec2);\n\t\t\t\tconst r2 = await fg2.result();\n\t\t\t\treturn canonicalPwshResult(r2, spec2.workdir);\n\t\t\t}\n\t\t\treturn {\n\t\t\t\t...canonicalPwshResult(result, spec.workdir),\n\t\t\t\t...stopped !== void 0 ? { stopped } : {}\n\t\t\t};`

  const srcWaitFind = isBash
    ? `      return { kind: 'foreground' as const, ...canonicalBashResult(result, spec.workdir), ...stopped !== undefined ? { stopped } : {} }`
    : `      return { ...canonicalPwshResult(result, spec.workdir), ...stopped !== undefined ? { stopped } : {} }`
  const srcWaitRep = isBash
    ? `      /* ${WAIT_MARKER} */\n      const dasepEsc = await dasepShellDeniedPolicy(result, exec, spec.sandboxPolicy, 'bash', spec.workdir)\n      if (dasepEsc !== undefined) {\n        const spec2 = ctx.shell.resolve({ ...spec, sandboxPolicy: dasepEsc, signal: exec.signal })\n        const fg2 = await ctx.shell.execute(spec2)\n        const r2 = await fg2.result()\n        return { kind: 'foreground' as const, ...canonicalBashResult(r2, spec2.workdir) }\n      }\n      return { kind: 'foreground' as const, ...canonicalBashResult(result, spec.workdir), ...stopped !== undefined ? { stopped } : {} }`
    : `      /* ${WAIT_MARKER} */\n      const dasepEsc = await dasepShellDeniedPolicy(result, exec, spec.sandboxPolicy, 'pwsh', spec.workdir)\n      if (dasepEsc !== undefined) {\n        const spec2 = ctx.shell.resolve({ ...spec, sandboxPolicy: dasepEsc, signal: exec.signal })\n        const fg2 = await ctx.shell.execute(spec2)\n        const r2 = await fg2.result()\n        return { ...canonicalPwshResult(r2, spec2.workdir) }\n      }\n      return { ...canonicalPwshResult(result, spec.workdir), ...stopped !== undefined ? { stopped } : {} }`

  return [
    { label: `${tool}:lib helper`, path: LIB, marker: HELPER_V3_MARKER, find: libHelperFind, replace: libHelperRep, upgrade: libHelperUpgrade },
    { label: `${tool}:src helper`, path: SRC, marker: HELPER_V3_MARKER, find: srcHelperFind, replace: srcHelperRep, upgrade: srcHelperUpgrade },
    { label: `${tool}:lib direct`, path: LIB, marker: DIRECT_MARKER, find: libDirectFind, replace: libDirectRep },
    { label: `${tool}:src direct`, path: SRC, marker: DIRECT_MARKER, find: srcDirectFind, replace: srcDirectRep },
    { label: `${tool}:lib waitOnJob`, path: LIB, marker: WAIT_MARKER, find: libWaitFind, replace: libWaitRep },
    { label: `${tool}:src waitOnJob`, path: SRC, marker: WAIT_MARKER, find: srcWaitFind, replace: srcWaitRep },
  ]
}

const TARGETS = [
  ...buildTargets('bash', 'approveBashEscalation'),
  ...buildTargets('pwsh', 'approvePwshEscalation'),
]

/**
 * 通用替换：幂等（marker 命中即跳过）、fail-closed（锚点失配只 warn）。
 * @returns 是否改动
 */
function applyTarget(t) {
  if (!existsSync(t.path)) {
    console.warn(`[patch-shell-auto-escalate] 跳过 ${t.label}：文件不存在 (${t.path})`)
    return false
  }
  const source = readFileSync(t.path, 'utf8')
  if (source.includes(t.marker)) {
    console.log(`[patch-shell-auto-escalate] ${t.label}：已注入，跳过`)
    return false
  }
  // v2 → v3 原地升级（仅 helper 目标带 upgrade）：旧注入块整段替换。
  if (t.upgrade !== undefined) {
    if (source.includes(t.upgrade)) {
      writeFileSync(t.path, source.replace(t.upgrade, t.replace), 'utf8')
      console.log(`[patch-shell-auto-escalate] ${t.label}：已升级到 v3`)
      return true
    }
    if (source.includes(HELPER_MARKER)) {
      console.warn(`[patch-shell-auto-escalate] 跳过 ${t.label}：找到 v2 标记但 helper 体不匹配（fail-closed）`)
      return false
    }
  }
  if (!source.includes(t.find)) {
    console.warn(`[patch-shell-auto-escalate] 跳过 ${t.label}：锚点未命中（vendor 结构可能变了）→ fail-closed 跳过`)
    return false
  }
  writeFileSync(t.path, source.replace(t.find, t.replace), 'utf8')
  console.log(`[patch-shell-auto-escalate] ${t.label}：已打补丁`)
  return true
}

/** 打补丁入口（dev-all.js 启动前调用；单独执行亦可）。 */
export function patchShellAutoEscalate() {
  if (process.env.DASEP_FS_AUTO_ESCALATE === '0') {
    console.log('[patch-shell-auto-escalate] 已通过 DASEP_FS_AUTO_ESCALATE=0 跳过')
    return 0
  }
  let changed = 0
  for (const t of TARGETS) {
    try {
      if (applyTarget(t)) changed += 1
    } catch (error) {
      console.warn(`[patch-shell-auto-escalate] ${t.label} 失败（fail-closed）：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  console.log(`[patch-shell-auto-escalate] 完成，改动 ${changed} 处（重启 DSH 生效）`)
  return changed
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('scripts/patch-shell-auto-escalate.mjs')) {
  patchShellAutoEscalate()
}
