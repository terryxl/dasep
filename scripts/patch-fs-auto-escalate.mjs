/**
 * patch-fs-auto-escalate —— 越界写被沙箱拒一次，就**直接弹一次审批**，不让模型自己重试。
 *
 * 背景（2026-11-04，用户实报）：
 *   会话 bffa6dd6 里模型要把总结写进 E:\Project\demo\...（工作区外），连续调了 4 次 write：
 *     1) 带 justification 没带 sandbox_permissions → `invalid escalation`（连审批都没弹）
 *     2) 裸调用 → 沙箱拒绝 +「retry with sandbox_permissions」提示
 *     3) 带 sandbox_permissions: "workspace-write" → 与当前模式同档、不是「严格更宽」→ 静默再拒
 *     4) 带 danger-full-access → 这才真的弹审批（用户点了拒绝）
 *   共 4 步、约 40 秒，其中 3 次是模型在猜参数。根因是「升级审批」被设计成**必须由模型显式
 *   声明 sandbox_permissions + justification**（vendor `approveEscalation`），模型猜错档位就白撞。
 *
 * 本补丁把这一步搬到工具侧：write / edit 的 mutation 抛出 `FS_SANDBOX_DENIED` 后，
 * 若本次调用**没有**显式带 sandbox_permissions、当前档位是 workspace-write、且同一目标
 * 尚未被拒绝过 —— 就地发起一次 danger-full-access 审批；批准则用升级后的策略重试同一操作，
 * 拒绝/取消则把审批文案抛给模型（并记下该目标，避免反复追问，模型再试也只会得到「已拒绝」）。
 *
 * 语义边界（重要）：
 *   - **只对「没有操作权限」生效**：判据是 `error.code === 'FS_SANDBOX_DENIED'`。
 *     其他任何失败（路径不存在、版本冲突、未读过就 edit、参数非法…）一律原样走上抛，
 *     既不弹审批也不改写文案 —— 原有失败/重试语义零改动。
 *   - 重试只发生在「审批通过」之后，且只重试一次；重试再失败按普通失败抛出，不再申请。
 *   - 只兜 fs 写/edit（read 从来不过沙箱，不需要）；shell 的沙箱拒绝走 dsh-tool-bash，另有其路径。
 *   - 「尚未被拒绝过」按 `工具名:file_path` 记在 controller 实例上（≈ 会话级），不做持久化；
 *     同一次操作最多只弹一次，用户拒绝后模型若重复调用直接返回拒绝文案，不再弹窗。
 *
 * 生效方式：patch 在 DSH 启动前执行（dev-all.js 已挂载），**已运行的 DSH 实例需重启**。
 * 开关：`DASEP_FS_AUTO_ESCALATE=0` 可跳过。
 *
 * 幂等：src / lib 都认多套锚点 —— 原始未打形态、v1（尾随 throw bug）、v2 依次升级到
 * **v3**（2026-11-15：提权 ask 登记 grantKey + 会话级「始终允许」免弹，经 globalThis
 * `__dasepEscalation` 桥）；目标处已是 v3（`METHOD_V3_MARKER` 命中）即跳过。
 * 锚点失配只 warn，不阻塞启动（fail-open）。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
// 测试钩子：设 DASEP_FS_PATCH_ROOT 为某 tool-fs 副本的根目录（其下需含 packages/fs/tool-fs）
// 即可对副本做 dry-run 验证，不碰真实 vendor。
const PKG = process.env.DASEP_FS_PATCH_ROOT
  ? join(process.env.DASEP_FS_PATCH_ROOT, 'packages', 'fs', 'tool-fs')
  : join(ROOT, 'vendor', 'deepseek-harness', 'packages', 'fs', 'tool-fs')

/** v2 补丁标记：catch 块出现即视为已升级。 */
const CODE_MARKER = 'dasep: fs auto-escalate v2'

/** controller 方法标记（v1/v2 共用同一段方法体，单独判定）。 */
const METHOD_MARKER = 'dasep: fs auto-escalate (scripts/patch-fs-auto-escalate.mjs)'

/**
 * v3 方法标记（2026-11-15）：提权 ask 带 grantKey + 会话级「始终允许」。
 * v3 方法体经 globalThis.__dasepEscalation 桥（host/dasep-approval.ts 安装）：
 *  - 批准过（remember='session' 写入 approval-store）→ hasGrant 命中，免弹直接放行；
 *  - 未批准 → registerAsk(callId, grantKey)，answerer 据此让前端显示「始终允许」。
 * 桥不可用（插件未加载）时行为退回 v2 —— fail-safe 方向。
 */
const METHOD_V3_MARKER = 'dasep: fs auto-escalate v3 (scripts/patch-fs-auto-escalate.mjs)'

/** 编译产物里的方法（JS，v2 形态 —— 仅作 v3 升级的替换源）。 */
const LIB_METHOD_V2 = `\t/* ${METHOD_MARKER} */
\tasync dasepAutoEscalateOnDenied(toolName, error, args, policy, exec) {
\t\tif (globalThis.process?.env?.DASEP_FS_AUTO_ESCALATE === "0") return void 0;
\t\tif (!(error instanceof FsError) || error.code !== "FS_SANDBOX_DENIED") return void 0;
\t\tif (args.sandbox_permissions !== void 0) return void 0;
\t\tif (policy === void 0 || policy.mode !== "workspace-write") return void 0;
\t\tconst dasepTarget = String(args.file_path ?? "");
\t\tconst dasepKey = \`\${toolName}:\${dasepTarget}\`;
\t\tconst dasepDenied = this.dasepDeniedPaths ?? (this.dasepDeniedPaths = new Set());
\t\tif (dasepDenied.has(dasepKey)) return void 0;
\t\tlet dasepMode;
\t\ttry {
\t\t\tdasepMode = await approveEscalation({
\t\t\t\trequestedMode: "danger-full-access",
\t\t\t\tjustification: \`需要写入工作区之外的文件（\${dasepTarget}），本次操作请放行\`,
\t\t\t\teffectiveMode: policy.mode,
\t\t\t\tsubject: "operation"
\t\t\t}, {
\t\t\t\tapprover: this.ctx.get("approval"),
\t\t\t\tagent: exec.agent,
\t\t\t\tcallId: exec.callId,
\t\t\t\ttoolName,
\t\t\t\tsignal: exec.signal
\t\t\t});
\t\t} catch (e) {
\t\t\tdasepDenied.add(dasepKey);
\t\t\tthrow e;
\t\t}
\t\treturn {
\t\t\t...policy,
\t\t\tmode: dasepMode
\t\t};
\t}
`

/** 源码里的方法（TS，v2 形态 —— 仅作 v3 升级的替换源）。 */
const SRC_METHOD_V2 = `  /* ${METHOD_MARKER} */
  async dasepAutoEscalateOnDenied(
    toolName: string,
    error: unknown,
    args: FsEscalationArgs & { file_path?: string },
    policy: SandboxExecutionPolicy | undefined,
    exec: ToolExecution,
  ): Promise<SandboxExecutionPolicy | undefined> {
    const dasepEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    if (dasepEnv?.DASEP_FS_AUTO_ESCALATE === '0') return undefined
    // 唯一升级入口：只认「沙箱拒绝」= 没有操作权限；其他错误一律返回 undefined，
    // 由调用方走原有上抛逻辑（不申请权限、不改文案）。
    if (!(error instanceof FsError) || error.code !== 'FS_SANDBOX_DENIED') return undefined
    if (args.sandbox_permissions !== undefined) return undefined
    if (policy === undefined || policy.mode !== 'workspace-write') return undefined
    const dasepTarget = String(args.file_path ?? '')
    const dasepKey = \`\${toolName}:\${dasepTarget}\`
    const dasepHolder = this as unknown as { dasepDeniedPaths?: Set<string> }
    const dasepDenied = (dasepHolder.dasepDeniedPaths ??= new Set<string>())
    if (dasepDenied.has(dasepKey)) return undefined
    let dasepMode: SandboxMode
    try {
      dasepMode = await approveEscalation(
        {
          requestedMode: 'danger-full-access',
          justification: \`需要写入工作区之外的文件（\${dasepTarget}），本次操作请放行\`,
          effectiveMode: policy.mode,
          subject: 'operation',
        },
        {
          approver: this.ctx.get('approval'),
          agent: exec.agent,
          callId: exec.callId,
          toolName,
          signal: exec.signal,
        },
      )
    } catch (e) {
      dasepDenied.add(dasepKey)
      throw e
    }
    return { ...policy, mode: dasepMode }
  }
`

/** 编译产物里的方法（JS，v3：提权登记 + 会话级免弹）。 */
const LIB_METHOD_V3 = `\t/* ${METHOD_V3_MARKER} */
\tasync dasepAutoEscalateOnDenied(toolName, error, args, policy, exec) {
\t\tif (globalThis.process?.env?.DASEP_FS_AUTO_ESCALATE === "0") return void 0;
\t\tif (!(error instanceof FsError) || error.code !== "FS_SANDBOX_DENIED") return void 0;
\t\tif (args.sandbox_permissions !== void 0) return void 0;
\t\tif (policy === void 0 || policy.mode !== "workspace-write") return void 0;
\t\tconst dasepTarget = String(args.file_path ?? "");
\t\tconst dasepKey = \`\${toolName}:\${dasepTarget}\`;
\t\tconst dasepDenied = this.dasepDeniedPaths ?? (this.dasepDeniedPaths = new Set());
\t\tif (dasepDenied.has(dasepKey)) return void 0;
\t\tconst dasepBridge = globalThis.__dasepEscalation;
\t\tif (dasepBridge !== void 0) {
\t\t\tconst dasepCut = Math.max(dasepTarget.lastIndexOf("/"), dasepTarget.lastIndexOf("\\\\"));
\t\t\tconst dasepGrantKey = \`escalation:\${toolName}:\${dasepCut > 0 ? dasepTarget.slice(0, dasepCut) : dasepTarget}\`;
\t\t\tif (dasepBridge.hasGrant(exec.agent?.id ?? "", dasepGrantKey) === true) {
\t\t\t\treturn { ...policy, mode: "danger-full-access" };
\t\t\t}
\t\t\tif (exec.callId !== void 0) dasepBridge.registerAsk(exec.callId, dasepGrantKey);
\t\t}
\t\tlet dasepMode;
\t\ttry {
\t\t\tdasepMode = await approveEscalation({
\t\t\t\trequestedMode: "danger-full-access",
\t\t\t\tjustification: \`需要写入工作区之外的文件（\${dasepTarget}），本次操作请放行\`,
\t\t\t\teffectiveMode: policy.mode,
\t\t\t\tsubject: "operation"
\t\t\t}, {
\t\t\t\tapprover: this.ctx.get("approval"),
\t\t\t\tagent: exec.agent,
\t\t\t\tcallId: exec.callId,
\t\t\t\ttoolName,
\t\t\t\tsignal: exec.signal
\t\t\t});
\t\t} catch (e) {
\t\t\tdasepDenied.add(dasepKey);
\t\t\tthrow e;
\t\t}
\t\treturn {
\t\t\t...policy,
\t\t\tmode: dasepMode
\t\t};
\t}
`

/** 源码里的方法（TS，v3：提权登记 + 会话级免弹）。 */
const SRC_METHOD_V3 = `  /* ${METHOD_V3_MARKER} */
  async dasepAutoEscalateOnDenied(
    toolName: string,
    error: unknown,
    args: FsEscalationArgs & { file_path?: string },
    policy: SandboxExecutionPolicy | undefined,
    exec: ToolExecution,
  ): Promise<SandboxExecutionPolicy | undefined> {
    const dasepEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
    if (dasepEnv?.DASEP_FS_AUTO_ESCALATE === '0') return undefined
    // 唯一升级入口：只认「沙箱拒绝」= 没有操作权限；其他错误一律返回 undefined，
    // 由调用方走原有上抛逻辑（不申请权限、不改文案）。
    if (!(error instanceof FsError) || error.code !== 'FS_SANDBOX_DENIED') return undefined
    if (args.sandbox_permissions !== undefined) return undefined
    if (policy === undefined || policy.mode !== 'workspace-write') return undefined
    const dasepTarget = String(args.file_path ?? '')
    const dasepKey = \`\${toolName}:\${dasepTarget}\`
    const dasepHolder = this as unknown as { dasepDeniedPaths?: Set<string> }
    const dasepDenied = (dasepHolder.dasepDeniedPaths ??= new Set<string>())
    if (dasepDenied.has(dasepKey)) return undefined
    // v3：桥可用时先查会话级提权记忆（用户点过「始终允许」），命中免弹直接放行；
    // 否则登记 callId → grantKey，让授权条出现「始终允许」。
    const dasepBridge = (globalThis as { __dasepEscalation?: { hasGrant(s: string, k: string): boolean; registerAsk(id: string, k: string): void } }).__dasepEscalation
    if (dasepBridge !== undefined) {
      const dasepCut = Math.max(dasepTarget.lastIndexOf('/'), dasepTarget.lastIndexOf('\\\\'))
      const dasepGrantKey = \`escalation:\${toolName}:\${dasepCut > 0 ? dasepTarget.slice(0, dasepCut) : dasepTarget}\`
      if (dasepBridge.hasGrant(exec.agent?.id ?? '', dasepGrantKey) === true) {
        return { ...policy, mode: 'danger-full-access' }
      }
      if (exec.callId !== undefined) dasepBridge.registerAsk(exec.callId, dasepGrantKey)
    }
    let dasepMode: SandboxMode
    try {
      dasepMode = await approveEscalation(
        {
          requestedMode: 'danger-full-access',
          justification: \`需要写入工作区之外的文件（\${dasepTarget}），本次操作请放行\`,
          effectiveMode: policy.mode,
          subject: 'operation',
        },
        {
          approver: this.ctx.get('approval'),
          agent: exec.agent,
          callId: exec.callId,
          toolName,
          signal: exec.signal,
        },
      )
    } catch (e) {
      dasepDenied.add(dasepKey)
      throw e
    }
    return { ...policy, mode: dasepMode }
  }
`

/* ------------------------------------------------------------------ *
 * catch 块：v2 形态（write / edit × src / lib）
 * ------------------------------------------------------------------ */

/** src/write.ts 的 v2 catch 块。 */
const SRC_WRITE_V2 = `      } catch (error: unknown) {
        /* ${CODE_MARKER} (scripts/patch-fs-auto-escalate.mjs) */
        // 只有「沙箱拒绝写入」= 没有操作权限，才就地申请一次权限；
        // 其他任何失败都保持原来的上抛语义，不做额外申请、不改文案。
        const dasepEscalated = await sandbox.dasepAutoEscalateOnDenied('write', error, args, sandboxPolicy, exec)
        if (dasepEscalated === undefined) {
          // A sandbox denial becomes the shared [sandbox: …] marker (the model
          // recognizes it from bash); guarded mutation failures receive their
          // stable model-facing diagnostic; anything else passes through.
          throw remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath)
        }
        // 审批通过：用升级后的策略重试这一次；重试再失败按普通失败抛出，不再申请。
        try {
          outcome = await ctx.fs.writeText(target, input.content, intent, exec.signal, dasepEscalated)
        } catch (retryError: unknown) {
          throw remediateFsError(sandbox.mapError(retryError, dasepEscalated), target.displayPath)
        }
      }
`

/** src/edit.ts 的 v2 catch 块。 */
const SRC_EDIT_V2 = `      } catch (error: unknown) {
        /* ${CODE_MARKER} (scripts/patch-fs-auto-escalate.mjs) */
        // 只有「沙箱拒绝写入」= 没有操作权限，才就地申请一次权限；
        // 其他任何失败（未读过、版本冲突、路径不存在…）走下面的原有上抛语义。
        const dasepEscalated = await sandbox.dasepAutoEscalateOnDenied('edit', error, args, sandboxPolicy, exec)
        if (dasepEscalated === undefined) {
          // A sandbox denial becomes the shared [sandbox: …] marker (the model
          // recognizes it from bash); guarded mutation failures receive their
          // stable model-facing diagnostic; anything else passes through.
          throw remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath)
        }
        // 审批通过：用升级后的策略重试这一次；重试再失败按普通失败抛出，不再申请。
        try {
          const dasepIntent = await ctx.waterfall('fs/edit-intent', target, exec, () => undefined)
          outcome = await ctx.fs.editText(
            target,
            { oldString: input.oldString, newString: input.newString, replaceAll: input.replaceAll },
            dasepIntent,
            exec.signal,
            dasepEscalated,
          )
        } catch (retryError: unknown) {
          throw remediateFsError(sandbox.mapError(retryError, dasepEscalated), target.displayPath)
        }
      }
`

/** lib/index.js 的 write v2 catch 块。 */
const LIB_WRITE_V2 = `\t\t\t} catch (error) {
\t\t\t\t/* ${CODE_MARKER} (scripts/patch-fs-auto-escalate.mjs) */
\t\t\t\tconst dasepEscalated = await sandbox.dasepAutoEscalateOnDenied("write", error, args, sandboxPolicy, exec);
\t\t\t\tif (dasepEscalated === void 0) throw remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath);
\t\t\t\ttry {
\t\t\t\t\toutcome = await ctx.fs.writeText(target, input.content, intent, exec.signal, dasepEscalated);
\t\t\t\t} catch (retryError) {
\t\t\t\t\tthrow remediateFsError(sandbox.mapError(retryError, dasepEscalated), target.displayPath);
\t\t\t\t}
\t\t\t}
`

/** lib/index.js 的 edit v2 catch 块。 */
const LIB_EDIT_V2 = `\t\t\t} catch (error) {
\t\t\t\t/* ${CODE_MARKER} (scripts/patch-fs-auto-escalate.mjs) */
\t\t\t\tconst dasepEscalated = await sandbox.dasepAutoEscalateOnDenied("edit", error, args, sandboxPolicy, exec);
\t\t\t\tif (dasepEscalated === void 0) throw remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath);
\t\t\t\ttry {
\t\t\t\t\tconst dasepIntent = await ctx.waterfall("fs/edit-intent", target, exec, () => void 0);
\t\t\t\t\toutcome = await ctx.fs.editText(target, {
\t\t\t\t\t\toldString: input.oldString,
\t\t\t\t\t\tnewString: input.newString,
\t\t\t\t\t\treplaceAll: input.replaceAll
\t\t\t\t\t}, dasepIntent, exec.signal, dasepEscalated);
\t\t\t\t} catch (retryError) {
\t\t\t\t\tthrow remediateFsError(sandbox.mapError(retryError, dasepEscalated), target.displayPath);
\t\t\t\t}
\t\t\t}
`

/**
 * 替换任务。
 * - `marker`：该处「已打过」的判据（逐处判定，避免同一文件多处互相顶掉）
 * - `finds`：可接受的旧形态（原始态 / v1 态），任一唯一命中即替换
 * - `tail`：方法体，插在文件末尾 `};` 之前
 */
const TARGETS = [
  {
    label: 'lib/index.js · controller method',
    path: join(PKG, 'lib', 'index.js'),
    marker: METHOD_V3_MARKER,
    tail: LIB_METHOD_V3,
    // v1/v2 方法体整体替换为 v3（v3 与 v2 方法同名，catch 调用点无需重打）
    upgrades: [LIB_METHOD_V2],
  },
  {
    label: 'src/sandbox.ts · controller method',
    path: join(PKG, 'src', 'sandbox.ts'),
    marker: METHOD_V3_MARKER,
    tail: SRC_METHOD_V3,
    upgrades: [SRC_METHOD_V2],
  },
  {
    label: 'lib/index.js · write catch',
    path: join(PKG, 'lib', 'index.js'),
    marker: LIB_WRITE_V2,
    finds: [
      // v1（已打过、逻辑正确、仅缺重试兜底）
      '\t\t\t} catch (error) {\n\t\t\t\t/* dasep: fs auto-escalate (scripts/patch-fs-auto-escalate.mjs) */\n\t\t\t\tconst dasepEscalated = await sandbox.dasepAutoEscalateOnDenied("write", error, args, sandboxPolicy, exec);\n\t\t\t\tif (dasepEscalated === void 0) throw remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath);\n\t\t\t\toutcome = await ctx.fs.writeText(target, input.content, intent, exec.signal, dasepEscalated);\n\t\t\t}\n',
      // 原始态
      '\t\t\t} catch (error) {\n\t\t\t\tthrow remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath);\n\t\t\t}\n',
    ],
    replacement: LIB_WRITE_V2,
  },
  {
    label: 'lib/index.js · edit catch',
    path: join(PKG, 'lib', 'index.js'),
    marker: LIB_EDIT_V2,
    finds: [
      '\t\t\t} catch (error) {\n\t\t\t\t/* dasep: fs auto-escalate (scripts/patch-fs-auto-escalate.mjs) */\n\t\t\t\tconst dasepEscalated = await sandbox.dasepAutoEscalateOnDenied("edit", error, args, sandboxPolicy, exec);\n\t\t\t\tif (dasepEscalated === void 0) throw remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath);\n\t\t\t\tconst dasepIntent = await ctx.waterfall("fs/edit-intent", target, exec, () => void 0);\n\t\t\t\toutcome = await ctx.fs.editText(target, {\n\t\t\t\t\toldString: input.oldString,\n\t\t\t\t\tnewString: input.newString,\n\t\t\t\t\treplaceAll: input.replaceAll\n\t\t\t\t}, dasepIntent, exec.signal, dasepEscalated);\n\t\t\t}\n',
      '\t\t\t} catch (error) {\n\t\t\t\tthrow remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath);\n\t\t\t}\n',
    ],
    replacement: LIB_EDIT_V2,
  },
  {
    label: 'src/write.ts · write catch',
    path: join(PKG, 'src', 'write.ts'),
    marker: SRC_WRITE_V2,
    finds: [
      // v1（尾随 throw 未删 ⇒ 升级成功后仍抛首次拒绝，已修）
      "      } catch (error: unknown) {\n        /* dasep: fs auto-escalate (scripts/patch-fs-auto-escalate.mjs) */\n        const dasepEscalated = await sandbox.dasepAutoEscalateOnDenied('write', error, args, sandboxPolicy, exec)\n        if (dasepEscalated === undefined) throw remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath)\n        outcome = await ctx.fs.writeText(target, input.content, intent, exec.signal, dasepEscalated)\n        // A sandbox denial becomes the shared [sandbox: …] marker (the model\n        // recognizes it from bash); guarded mutation failures receive their\n        // stable model-facing diagnostic; anything else passes through.\n        throw remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath)\n      }\n",
      // 原始态
      '      } catch (error: unknown) {\n        // A sandbox denial becomes the shared [sandbox: …] marker (the model\n        // recognizes it from bash); guarded mutation failures receive their\n        // stable model-facing diagnostic; anything else passes through.\n        throw remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath)\n      }\n',
    ],
    replacement: SRC_WRITE_V2,
  },
  {
    label: 'src/edit.ts · edit catch',
    path: join(PKG, 'src', 'edit.ts'),
    marker: SRC_EDIT_V2,
    finds: [
      "      } catch (error: unknown) {\n        /* dasep: fs auto-escalate (scripts/patch-fs-auto-escalate.mjs) */\n        const dasepEscalated = await sandbox.dasepAutoEscalateOnDenied('edit', error, args, sandboxPolicy, exec)\n        if (dasepEscalated === undefined) throw remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath)\n        const dasepIntent = await ctx.waterfall('fs/edit-intent', target, exec, () => undefined)\n        outcome = await ctx.fs.editText(\n          target,\n          { oldString: input.oldString, newString: input.newString, replaceAll: input.replaceAll },\n          dasepIntent,\n          exec.signal,\n          dasepEscalated,\n        )\n        // A sandbox denial becomes the shared [sandbox: …] marker (the model\n        // recognizes it from bash); guarded mutation failures receive their\n        // stable model-facing diagnostic; anything else passes through.\n        throw remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath)\n      }\n",
      '      } catch (error: unknown) {\n        // A sandbox denial becomes the shared [sandbox: …] marker (the model\n        // recognizes it from bash); guarded mutation failures receive their\n        // stable model-facing diagnostic; anything else passes through.\n        throw remediateFsError(sandbox.mapError(error, sandboxPolicy), target.displayPath)\n      }\n',
    ],
    replacement: SRC_EDIT_V2,
  },
  /* ------------------------------------------------------------------ *
   * delete 操作（commitPatch 的 delete case）：v2 形态（src/patch/execute.ts + lib/index.js）
   * 与 write/edit 同款逻辑：被 FS_SANDBOX_DENIED 拒一次就自动提权重试一次。
   * 背景：tool-fs 没有独立 delete 工具，删除走 apply_patch 的 `*** Delete File:` hunk，
   * 最终落到 commitPatch 的 delete case → ctx.fs.deleteFile。原补丁只 hook 了 write/edit，
   * 漏了 delete，于是「删工作区外文件」仍硬拒、模型让用户切权限模式。本目标补齐。
   * 注：apply_patch 的 add/update/move 也走 commitPatch，但本补丁只兜 delete；
   * 若需覆盖写/改/移，照此在对应 case 包一层 try/catch 即可。
   * ------------------------------------------------------------------ */
  {
    label: 'src/patch/execute.ts · delete catch',
    path: join(PKG, 'src', 'patch', 'execute.ts'),
    marker: 'dasep: fs auto-escalate delete',
    finds: [
      "        case 'delete': {\n          const intent = await sourceIntent(ctx, exec, target, 'delete')\n          started = true\n          const result = await ctx.fs.deleteFile(target, intent, exec.signal, policy)\n",
    ],
    replacement: "        case 'delete': {\n          const intent = await sourceIntent(ctx, exec, target, 'delete')\n          started = true\n          let result\n          try {\n            result = await ctx.fs.deleteFile(target, intent, exec.signal, policy)\n          } catch (error: unknown) {\n            /* dasep: fs auto-escalate delete (scripts/patch-fs-auto-escalate.mjs) */\n            const dasepEscalated = await sandbox.dasepAutoEscalateOnDenied('delete', error, { file_path: target.displayPath }, policy, exec)\n            if (dasepEscalated === undefined) throw error\n            result = await ctx.fs.deleteFile(target, intent, exec.signal, dasepEscalated)\n          }\n",
  },
  {
    label: 'lib/index.js · delete catch',
    path: join(PKG, 'lib', 'index.js'),
    marker: 'dasep: fs auto-escalate delete',
    finds: [
      '\t\t\t\tcase "delete": {\n\t\t\t\t\tconst intent = await sourceIntent(ctx, exec, target, "delete");\n\t\t\t\t\tstarted = true;\n\t\t\t\t\tconst result = await ctx.fs.deleteFile(target, intent, exec.signal, policy);\n',
    ],
    replacement: '\t\t\t\tcase "delete": {\n\t\t\t\t\tconst intent = await sourceIntent(ctx, exec, target, "delete");\n\t\t\t\t\tstarted = true;\n\t\t\t\t\tlet result;\n\t\t\t\t\ttry {\n\t\t\t\t\t\tresult = await ctx.fs.deleteFile(target, intent, exec.signal, policy);\n\t\t\t\t\t} catch (error) {\n\t\t\t\t\t\t/* dasep: fs auto-escalate delete (scripts/patch-fs-auto-escalate.mjs) */\n\t\t\t\t\t\tconst dasepEscalated = await sandbox.dasepAutoEscalateOnDenied("delete", error, { file_path: target.displayPath }, policy, exec);\n\t\t\t\t\t\tif (dasepEscalated === void 0) throw error;\n\t\t\t\t\t\tresult = await ctx.fs.deleteFile(target, intent, exec.signal, dasepEscalated);\n\t\t\t\t\t}\n',
  },
]

/**
 * 定位 `FsSandboxController` 类的闭合 `}` 下标。
 * 从首个 `FsSandboxController` 之后找到类体 `{`，做括号匹配（跳过字符串/模板/注释里的花括号），
 * 返回匹配到的闭合 `}` 的下标；找不到返回 -1。
 */
function findClassClose(source) {
  const start = source.indexOf('FsSandboxController')
  if (start < 0) return -1
  const open = source.indexOf('{', start)
  if (open < 0) return -1
  let depth = 0
  let i = open
  let inStr = null
  while (i < source.length) {
    const c = source[i]
    if (inStr) {
      if (c === '\\') { i += 2; continue }
      if (c === inStr) inStr = null
      i++
      continue
    }
    if (c === '"' || c === "'" || c === '`') { inStr = c; i++; continue }
    if (c === '/' && source[i + 1] === '/') { while (i < source.length && source[i] !== '\n') i++; continue }
    if (c === '/' && source[i + 1] === '*') { i += 2; while (i < source.length - 1 && !(source[i] === '*' && source[i + 1] === '/')) i++; i += 2; continue }
    if (c === '{') depth++
    else if (c === '}') { depth--; if (depth === 0) return i }
    i++
  }
  return -1
}

/**
 * 把 controller 方法（async dasepAutoEscalateOnDenied）注入到 FsSandboxController 类里、
 * 放在类闭合 `}` 之前。
 *
 * 不再依赖脆弱的「FsError 返回行」锚点——那行模板串里的 `\n` 会被 JS 解释成真换行，而 vendor
 * 源码里是字面 `\n`，导致 `includes` 永远 false、方法永远插不进去（catch 却插了）→ 半注入语法错误。
 * 这里用括号匹配定位类尾，稳健且 fail-closed。
 * @returns 'injected' | 'already' | 'skip'
 */
function applyMethodTarget(t) {
  const { label, path, tail, upgrades } = t
  if (!existsSync(path)) {
    console.warn(`[patch-fs-auto-escalate] 跳过 ${label}：文件不存在`)
    return 'skip'
  }
  const source = readFileSync(path, 'utf8')
  if (source.includes(METHOD_V3_MARKER)) {
    console.log(`[patch-fs-auto-escalate] ${label}：已是 v3，跳过`)
    return 'already'
  }
  // v1/v2 → v3 原地升级：旧方法体整段替换（方法同名，catch 调用点无需重打）。
  if (upgrades !== undefined) {
    if (!source.includes(METHOD_MARKER)) {
      // 连 v1/v2 都没有 —— 全新 vendor，走类尾注入。
    } else {
      const old = upgrades.find((u) => source.includes(u))
      if (old === undefined) {
        console.warn(`[patch-fs-auto-escalate] 跳过 ${label}：找到旧方法标记但方法体不匹配（fail-closed）`)
        return 'skip'
      }
      writeFileSync(path, source.replace(old, tail), 'utf8')
      console.log(`[patch-fs-auto-escalate] ${label}：已升级到 v3`)
      return 'injected'
    }
  }
  const closeIdx = findClassClose(source)
  if (closeIdx < 0) {
    console.warn(`[patch-fs-auto-escalate] 跳过 ${label}：找不到 FsSandboxController 闭合 }（vendor 结构可能变了）→ fail-closed 跳过`)
    return 'skip'
  }
  // tail 以方法体收尾（含末尾换行），插在类闭合 } 之前即可
  writeFileSync(path, source.slice(0, closeIdx) + tail + source.slice(closeIdx), 'utf8')
  console.log(`[patch-fs-auto-escalate] ${label}：已注入方法`)
  return 'injected'
}

/**
 * 给 write/edit 的 catch 块打补丁，调用 sandbox.dasepAutoEscalateOnDenied。
 * 关键约束（fail-closed）：只有「对应 controller 方法已就位」才插引用——否则会出现
 * 有调用无定义的半注入。方法没插成功就整体跳过 catch。
 * @returns 是否已改
 */
function applyCatchTarget(t, methodPaths) {
  const { label, path, marker, finds, replacement } = t
  if (!existsSync(path)) {
    console.warn(`[patch-fs-auto-escalate] 跳过 ${label}：文件不存在`)
    return false
  }
  const source = readFileSync(path, 'utf8')
  if (source.includes(marker)) {
    console.log(`[patch-fs-auto-escalate] ${label}：已是 v2，跳过`)
    return false
  }
  const depPath = methodPaths.find((mp) => dirname(mp) === dirname(path))
  if (depPath) {
    const depSource = readFileSync(depPath, 'utf8')
    // v1/v2 基础标记或 v3 标记任一命中即视为方法已就位（v3 方法体不含 v2 基础标记）。
    if (!depSource.includes(METHOD_MARKER) && !depSource.includes(METHOD_V3_MARKER)) {
      console.warn(`[patch-fs-auto-escalate] 跳过 ${label}：依赖的 controller 方法未就位 → fail-closed 整体跳过，避免半注入`)
      return false
    }
  }
  const find = (finds || []).find((f) => source.includes(f))
  if (!find) {
    console.warn(`[patch-fs-auto-escalate] 跳过 ${label}：catch 锚点未唯一命中（vendor 结构可能变了）`)
    return false
  }
  writeFileSync(path, source.replace(find, replacement), 'utf8')
  console.log(`[patch-fs-auto-escalate] ${label}：已打补丁`)
  return true
}

/**
 * 打补丁入口（dev-all.js 启动前调用；单独执行亦可）。
 * 顺序：先方法（lib/index.js 与 src/sandbox.ts 各一份），再 catch（仅当同目录方法已就位）。
 * @returns 实际改动的文件数
 */
export function patchFsAutoEscalate() {
  if (process.env.DASEP_FS_AUTO_ESCALATE === '0') {
    console.log('[patch-fs-auto-escalate] 已通过 DASEP_FS_AUTO_ESCALATE=0 跳过')
    return 0
  }
  const methodTargets = TARGETS.filter((t) => t.tail !== undefined)
  const catchTargets = TARGETS.filter((t) => t.tail === undefined)
  const methodPaths = methodTargets.map((t) => t.path)
  let changed = 0
  // 1) 先方法
  for (const t of methodTargets) applyMethodTarget(t)
  // 2) 再 catch：与对应方法就位耦合，fail-closed 杜绝半注入
  for (const t of catchTargets) {
    try {
      if (applyCatchTarget(t, methodPaths)) changed += 1
    } catch (error) {
      console.warn(`[patch-fs-auto-escalate] ${t.label} 失败（fail-closed）：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  console.log(`[patch-fs-auto-escalate] 完成，改动 ${changed} 处（重启 DSH 生效）`)
  return changed
}

// 直接执行：node scripts/patch-fs-auto-escalate.mjs
if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('scripts/patch-fs-auto-escalate.mjs')) {
  patchFsAutoEscalate()
}
