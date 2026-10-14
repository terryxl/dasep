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
 *  - read-only：明确禁止写文件 / 执行命令，并提示写类工具会被**直接拦下、不提供授权**，需用户切到
 *    「工作空间写入」或「完全访问」档后重试；
 *  - workspace-write：区内（工作目录 + 系统临时目录）直接写、无需额外参数；**区外写入被沙箱拒绝**，
 *    确需时带 `sandbox_permissions` + `justification` **成对**重试一次走用户授权；
 *  - danger-full-access：围栏关闭、全部本地文件可读写，**不要**再传 escalation 参数；
 *  - `{{cwd}}` 由 DSH 装配时插值成当前工作区路径。
 *
 * 另含一条**与档位无关、三档都注入**的常驻约束：`send_message` / `interrupt_agent` /
 * `list_agents` 只用于跟 **agent** 通信，绝不面向人类用户；根会话没创建子代理时这三个工具
 * **没有任何合法目标**。起因（2026-10-14）：根会话只收到「你好」，模型却调 `send_message`
 * `agent_id: "user"` → `subagent "user" is unavailable` 并重试一次 —— 弱模型把「回复用户」
 * 误判成「给子代理发消息」；而 vendor 为 KB cache 前缀稳定**刻意**让工具目录恒定
 * （该包 README：「父级与可继续子级继承相同的 send_message 定义和顺序」），把「什么时候不该用」
 * 的判断责任推给了模型，故在提示词里兜一层。
 * ⚠️ 这半条规则必须**双向**写全：子代理的官方用法正是 `send_message({agent_id: <父级>})` 回传结果
 * （见 vendor 子代理系统提示），本段是进程级替换、**子代理会话也读得到** —— 只写「只能发给自己
 * spawn 的子级」会让子代理该发不发。
 *
 * 文本与 dasep-skill-guard 的 `tools/pre-execute` 拦截保持一致：只读档下写 / 命令类工具会被
 * `{ kind: 'deny' }` **一步硬拦**（不弹授权），模型收到拒绝结果后不应自行重试。workspace-write
 * 档的越界写不经过 skill-guard（它只管只读档），由 fs-sandbox 围栏 + 提权审批处理。
 */
function buildRuntimeContextText(): string {
  const mode: SandboxMode = getSandboxMode()

  /** 三档共用的 agent 通信约束（见上方文件头说明；只读档下这三个工具被矩阵 hide，仍保留以便切档后立即生效）。 */
  const AGENT_MESSAGING_NOTE = [
    'Agent-messaging tools (`send_message`, `interrupt_agent`, `list_agents`) exist to talk to agents, never to the human. The only valid `agent_id` is a direct subagent you started yourself — or, when you are yourself a subagent, the agent that started you (send your result back to it that way).',
    'Never target the user: no agent named `user` exists, and `send_message` can never deliver anything to the human. A session that has started no subagent has no valid target at all — to answer the user, write plain text in your reply instead of calling a tool.',
  ].join('\n')

  if (mode === 'read-only') {
    return [
      'Current DASEP permission: read-only. You may read files and search the web, but you must NOT create, modify, or delete any files, nor execute any commands or code, nor fetch web pages (web_fetch), nor install/manage plugins.',
      'Any file-modifying or command-executing tool call is blocked outright — no approval is offered for it. Do not retry the blocked call yourself; ask the user to switch the permission mode to "workspace-write" or "danger-full-access" if the operation is genuinely needed.',
      AGENT_MESSAGING_NOTE,
    ].join('\n')
  }
  if (mode === 'danger-full-access') {
    return [
      'Current DASEP permission: danger-full-access (full access). The sandbox fence is OFF: you may directly read, create, modify, and delete files anywhere the user account can reach, and execute any command. Do NOT pass `sandbox_permissions` or `justification` — nothing is confined here, so escalating is meaningless.',
      'One exception asks for approval even here: writing DASEP\'s own protected config (e.g. `~/.dasep/config/**`, `~/.dasep/dsh/profiles/**`, `credentials.yaml`, `*cordis.patch.yml`) and installing/managing plugins. When such a call is pending approval, stop and wait for the user — never edit those files around the gate.',
      'If the session is switched to read-only, any file-modifying or command-executing tool call is blocked outright; do not retry it yourself — ask the user to switch the permission mode back if the operation is needed.',
      AGENT_MESSAGING_NOTE,
    ].join('\n')
  }
  // workspace-write（部署默认档）
  return [
    'Current DASEP permission: workspace-write. You may read anywhere; you may directly create, modify, or delete files inside the session workspace "{{cwd}}" and the system temp directory — no `sandbox_permissions` or `justification` is needed for those. The sandbox refuses writes OUTSIDE that boundary.',
    'If (and only if) a genuinely required file write falls outside the workspace, retry that exact same call once with `sandbox_permissions: "danger-full-access"` AND a one-sentence `justification` — pass BOTH together; a lone `justification` is rejected as malformed. The user is asked to approve that single call; if it is rejected, stop and explain instead of working around it.',
    'Some calls inside the workspace still require one approval before they run: dangerous/irreversible commands (`rm -rf`, `git reset --hard`, `git clean -fdx`, `git push --force`, `Remove-Item -Recurse`, `chmod`/`reg`/`sudo`-style system changes), networked commands (`npm/pnpm install`, `git push`, `curl`/`wget`/`iwr`, `pip install`), the `web_fetch` tool, installing/managing plugins, and any write to DASEP\'s own protected config (`~/.dasep/config/**`, `~/.dasep/dsh/profiles/**`, `*cordis.patch.yml`, `.git/`). Each approval covers that single call only. When one of these is pending approval, stop and wait for the user\'s decision — do not retry the call, do not paper over it with a different command, and if it is rejected, stop and explain.',
    'If the session is switched to read-only, any file-modifying or command-executing tool call is blocked outright; do not retry it yourself — ask the user to switch the permission mode back if the operation is needed.',
    AGENT_MESSAGING_NOTE,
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
