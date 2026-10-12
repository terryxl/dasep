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
 * 默认内容**写死在代码里**（见 {@link DEFAULT_RUNTIME_CONTEXT}），**不落到 config.yml**：
 * 运行时配置文件会被 dev-all / dasep-config 反复读写，不该承载这段默认；要调整就改这里的
 * 常量。text 支持 `{{cwd}}` 等 DSH 提示变量（每次装配插值成当前工作区）。
 *
 * 实现参考（只读，未改动 vendor）：vendor .../packages/context/session-reference/src/index.ts
 * 的 `ctx.on('system-prompt/assemble', async (assembly, context, next) => ...)` 水瀑写法。
 * 与 dasep-frontend 一致：不 import 任何 @deepseek-ai 运行时包，只依赖 node 标准库，故可被
 * DSH loader 以任意路径加载。
 */

export const name = 'dasep-prompt'

/** cordis `inject` 依赖名（vendor 官方注册名，不可改）：拿到 systemPrompt 服务即够用。 */
export const inject = ['systemPrompt']

/** 一次装配里替换进去的自定义 runtime-context 段的稳定名字。 */
const CONTEXT_NAME = 'dasep:runtime-context'

/**
 * 代码内置的默认运行时上下文（DASEP 品牌版，策略内容与 DSH 默认等价，仅品牌与措辞不同；
 * 工作区路径用 {{cwd}} 动态插值）。需要调整时改这里的常量，不依赖运行时配置。
 */
const DEFAULT_RUNTIME_CONTEXT = {
  enabled: true,
  text: [
    'Current DASEP permission: workspace-write (writable). You may directly create, modify, and delete files under the session workspace: "{{cwd}}". No extra sandbox_permissions / justification arguments are needed for file writes.',
    'If the session is switched to read-only, any file-modifying or command-executing tool call will be blocked once and the user will be asked to switch the permission or approve — do not retry the blocked call yourself; wait for the user to change the permission.',
  ].join('\n'),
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
          if (DEFAULT_RUNTIME_CONTEXT.enabled) {
            out.contexts = [{ name: CONTEXT_NAME, text: DEFAULT_RUNTIME_CONTEXT.text }]
          }
          return out
        },
        { prepend: true },
      ),
    'dasep-prompt: replace runtime context with DASEP-branded text',
  )
}
