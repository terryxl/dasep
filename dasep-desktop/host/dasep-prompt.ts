/**
 * dasep-prompt —— 在 DSH 侧把默认注入的「Current runtime context」（sandbox / approval
 * 等动态快照）**替换成 DASEP 品牌的一段运行时上下文**（cordis 插件，不改 vendor）。
 *
 * 背景：DSH 每次装配系统提示时，把文件沙箱策略（workspace-write）、审批策略
 * （Approval policy: ask）等子系统各自贡献的段拼成一段 `Current runtime context...`
 * 注入给 agent（见 vendor system-prompt 的 `renderContextSnapshot`）。这段是运行时
 * **动态**生成的，不能作为预设文本固定；但 `system-prompt/assemble` 水瀑允许在装配后
 * 改写 `assembly.contexts` —— 本插件就在这里把它替换成 DASEP 的内容。
 *
 * 默认内容**按当前沙箱档位在代码里动态生成**（见 {@link buildRuntimeContextText}），**不落到
 * config.yml**：运行时配置文件会被 dev-all / dasep-config 反复读写，不该承载这段默认；要调整就改
 * 这里的生成函数。text 支持 `{{cwd}}` 等 DSH 提示变量（每次装配插值成当前工作区）。
 *
 * 实现参考（只读，未改动 vendor）：vendor .../packages/context/session-reference/src/index.ts
 * 的 `ctx.on('system-prompt/assemble', async (assembly, context, next) => ...)` 水瀑写法。
 * 与 dasep-frontend 一致：不 import 任何 @deepseek-ai 运行时包，只依赖 node 标准库，故可被
 * DSH loader 以任意路径加载。
 */

import { getSandboxMode, type SandboxMode } from '../../dasep-common/dist/index.js'

export const name = 'dasep-prompt'

/** cordis `inject` 依赖名（vendor 官方注册名，不可改）：拿到 systemPrompt 服务即够用。 */
export const inject = ['systemPrompt']

/** 一次装配里替换进去的自定义 runtime-context 段的稳定名字。 */
const CONTEXT_NAME = 'dasep:runtime-context'

/** 运行时上下文段是否启用（关闭则恢复 DSH 默认的 sandbox/approval 快照）。 */
const RUNTIME_CONTEXT_ENABLED = true

/**
 * 生成 DASEP 品牌运行时上下文文本，**实时反映当前会话沙箱档位**（read-only /
 * workspace-write / danger-full-access，由 `sandbox-mode-store` 内存值驱动；渲染进程切档经
 * `dasep/sandbox/setMode` RPC 写入 Node 侧 store）。
 *
 * 之前这里写死 `workspace-write`，导致即便用户切到只读，注入给模型的文案仍说「可直接增删改文件」，
 * 与真实档位脱钩（2026-10 只读拦截失效排查）。现改为按真实档位生成：
 *  - read-only：明确禁止写文件 / 执行命令，并提示写类工具会被拦一次、需用户切档或授权；
 *  - workspace-write / danger-full-access：保留「可直接操作工作区」措辞，`{{cwd}}` 由 DSH 装配时
 *    插值成当前工作区路径。
 *
 * 文本与 dasep-skill-guard 的 `tools/pre-execute` 拦截保持一致：只读档下写 / 命令类工具会被
 * `{ kind: 'deny' }` 一步拦下，模型收到拒绝结果后不应自行重试。
 */
function buildRuntimeContextText(): string {
  const mode: SandboxMode = getSandboxMode()
  if (mode === 'read-only') {
    return [
      'Current DASEP permission: read-only. You must NOT create, modify, or delete any files, nor execute any commands.',
      'If a file-modifying or command-executing tool call is needed, it will be blocked once and the user will be asked to switch the permission or approve — do not retry the blocked call yourself; wait for the user to change the permission.',
    ].join('\n')
  }
  if (mode === 'danger-full-access') {
    return [
      'Current DASEP permission: danger-full-access (full access). You may directly create, modify, and delete files and execute commands under the session workspace: "{{cwd}}". No extra sandbox_permissions / justification arguments are needed.',
      'If the session is switched to read-only, any file-modifying or command-executing tool call will be blocked once and the user will be asked to switch the permission or approve — do not retry the blocked call yourself; wait for the user to change the permission.',
    ].join('\n')
  }
  // workspace-write（部署默认档）
  return [
    'Current DASEP permission: workspace-write (writable). You may directly create, modify, and delete files under the session workspace: "{{cwd}}". No extra sandbox_permissions / justification arguments are needed for file writes.',
    'If the session is switched to read-only, any file-modifying or command-executing tool call will be blocked once and the user will be asked to switch the permission or approve — do not retry the blocked call yourself; wait for the user to change the permission.',
  ].join('\n')
}

/**
 * 挂载插件：在水瀑里把装配好的 `contexts` 整体替换成代码内置的自定义 runtime context。
 * `prepend: true` 先跑本 listener → `next()` 拿到下游（默认 sandbox / approval 段）
 * 装配结果 → 用我们的段顶替，返回给 agent。
 */
export function apply(ctx: unknown): void {
  const c = ctx as {
    effect(fn: () => () => void, label?: string): void
    on(
      event: string,
      listener: (
        assembly: unknown,
        context: unknown,
        next: () => Promise<unknown>,
      ) => Promise<unknown>,
      options?: { prepend?: boolean },
    ): () => void
  }

  c.effect(
    () =>
      c.on(
        'system-prompt/assemble',
        async (_assembly, _context, next) => {
          const out = (await next()) as { contexts?: { name: string; text: string }[] }
          if (RUNTIME_CONTEXT_ENABLED) {
            out.contexts = [{ name: CONTEXT_NAME, text: buildRuntimeContextText() }]
          }
          return out
        },
        { prepend: true },
      ),
    'dasep-prompt: replace runtime context with DASEP-branded text',
  )
}
