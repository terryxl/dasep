# DSH 运行时上下文替换（dasep-prompt）

> 主题：DSH 每次装配系统提示时，把文件沙箱策略（workspace-write）、审批策略（Approval policy: ask）
> 等子系统贡献的段拼成一段 `Current runtime context...` 注入给 agent。用户希望**在外层把这段
> 替换成 DASEP 品牌的内容**——最终锁定：默认内容**写死在代码里（不落 config.yml）**，
> 由 `dasep-prompt` 插件在水瀑里替换。
> 状态：**已实施（2026-10-11）**；文案**已精简为「DASEP Runtime Permissions」单段、三档共用（2026-10-16）**。
>
> **本轮变更（2026-10-16）**：① 文案从「按档位分三支各写一段」改成**三档共用一段带编号的规则**，
> 只有两个动态位——档位名（`getSandboxMode()`）与工作区路径（DSH 变量 `{{cwd}}`）；
> ② 明确 `{{variable}}` 插值是**严格**的（引用未注册变量会让整次装配抛错）；
> ③ 澄清渲染时会由 vendor 再套一层固定前缀（见 §一）。

---

## 一、这段运行时上下文是什么（已读源码确认，只读未改 vendor）

`vendor/deepseek-harness/packages/core/system-prompt/src/index.ts`：

- `renderContextSnapshot` → `joinContextSections`（line 291-307）：**固定前缀**
  `Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n<各段>`。
  ⇒ **我们的段永远不是第一行**，「DASEP Runtime Permissions」标题落在前缀之后，这是正常的。
- 各段由子系统贡献（`SystemPrompt.context(name, order, text)`）：`sandbox:policy`
  （`packages/sandbox/sandbox-policy`，默认 mode 由 `SandboxPolicyService.Config.mode` 决定）、
  approval 段（`packages/interaction/user-approval`）等。
- `renderContextSections`（line 315-322）在返回前对每段调 `interpolate(...)` —— 这是 `{{cwd}}`
  真正被替换的地方，且**严格**：`packages/core/system-prompt/src/index.ts:325-357` 对未知变量
  `throw new Error('unknown prompt variable "{{x}}" …')`，格式不完整（如落单的 `{{`）也会抛。
  ⇒ 本段**只能引用 DSH 已注册的变量**（`cwd` 注册于 `packages/core/agent-loop/src/index.ts:372`，
  值 = `session.header.cwd`）。

**它是运行时动态快照，不是预设文本**——反映当前生效的工作区、沙箱模式、审批策略，每次装配重算，
不能把整段固定成静态预设。

关键扩展点：

- `system-prompt/assemble` **水瀑**（`SystemPrompt.assemble`）：listener 可改 `assembly.contexts`，
  返回值权威（`ctx.on('system-prompt/assemble', async (assembly, context, next) => ...)`）。
- `runtimeContextSuppressors`：任一 scope 层注册后 `contexts` 整体置空（整段抑制）。
- `systemPrompt` 插件 config `includeRuntimeContext`（默认 true，false 即整段抑制）。
- `systemPrompt.variable(name, provider)` 只能影响**提示词插值**，**不能反向影响模型参数**。

---

## 二、方案（外层替换，不改 vendor）

`dasep-desktop/host/dasep-prompt.ts`：

- `inject: ['systemPrompt']`；
- `apply` 里 `ctx.on('system-prompt/assemble', async (_a, _c, next) => { const out = await next();
  if (enabled) out.contexts = [{ name: 'dasep:runtime-context', text: buildRuntimeContextText() }];
  return out }, { prepend: true })`；
- `prepend: true` 先跑本 listener → `next()` 拿到下游（默认 sandbox/approval 段）装配结果 → 用我们的段顶替。

**内容由 `buildRuntimeContextText()` 在代码里生成**（不落 config.yml，用户明确要求——运行时配置文件会被
dev-all / dasep-config 反复读写，不该承载这段默认）。**一份文本三档共用**，只有两处动态位：
档位名取自 `dasep-common` 的 `getSandboxMode()`；工作区路径用 DSH 变量 `{{cwd}}`（装配时插值，
**不写死**，也**不在这里自己算**）。当前文案：

```
DASEP Runtime Permissions
Current permission: <档位：read-only | workspace-write | danger-full-access>
1. Read access everywhere; create/edit/delete files ONLY within workspace {{cwd}} and system temp directory. No sandbox_permissions or justification required here. Writes outside this boundary are forbidden.
2. If write outside workspace is mandatory: retry ONCE only, supply both sandbox_permissions: "danger-full-access" AND one-sentence justification (both required). Wait for user approval. Stop & explain if rejected; do not bypass restrictions.
3. These operations INSIDE workspace require per-call approval: destructive edits (rm -rf, Remove-Item -Recurse, git reset --hard, etc.), network commands (curl/pip/npm/git push etc.), web_fetch, plugin installation, modifying protected DASEP config (~/.dasep/**, .git/). One approval applies to one call only. Pause pending decision; stop if rejected.
4. Read-only session: all file-write / command executions blocked. Do not retry; prompt user to switch permission mode.
5. send_message/interrupt_agent/list_agents are for Agent-to-Agent communication only, never for human users. Without subagents, reply directly with plain text; do not use agent messaging tools.
```

- 品牌从 DSH → **DASEP**；
- 第 5 条（agent 通信）**三档共用**、且必须**双向**写全：本段是进程级替换、子代理会话也读得到，
  而子代理的官方用法正是 `send_message({agent_id: <父级>})` 回传结果——只写「只能发给自己 spawn 的子级」
  会让子代理该发不发（起因与实测见 `host/dasep-prompt.ts` 文件头）。
- 档位名**以前写死 `workspace-write`**，用户切到只读后文案仍说「可直接增删改文件」⇒ 与真实档位脱钩
  （2026-10 只读拦截失效排查），故改为实时取 `getSandboxMode()`。

---

## 三、装配

`dasep-prompt` 挂进 `scripts/dev-all.js` 的 `DASEP_HOST_PLUGINS`（host 插件以 `file://` 直接加载
`.ts`，`--ensure-dsh-env` 重写 profile 的 insert 块即带上）：

```js
const DASEP_HOST_PLUGINS = [
  { id: 'dasep-models', file: 'dasep-models.ts' },
  { id: 'dasep-prompt', file: 'dasep-prompt.ts' },
]
```

生成后 profile insert 块含：
```
    - id: dasep-prompt
      name: "file:///…/dasep-desktop/host/dasep-prompt.ts"
```

**不落 config.yml**：`~/.dasep/dasep-desktop/config.yml` 不含 `runtimeContext`；插件也不读它。
`RUNTIME_CONTEXT_ENABLED=false` 可恢复 DSH 默认快照。

---

## 四、注意

- 替换是**整体顶掉** DSH 默认的 sandbox / approval 段——agent 不再看到 `workspace-write` 边界、
  `Approval policy: ask` 的原文。所以 `text` 必须自带工作区与审批边界说明（当前文案已覆盖：
  边界 + 越界提权 + 区内需审批的操作 + 只读档行为 + agent 通信）。
- ⚠️ **三档共用同一段**带来的已知不精确：`danger-full-access` 档下第 1、2 条（「只能在 workspace 内写」
  「区外写要带 `sandbox_permissions` 提权重试一次」）与该档实际行为（围栏已关、可写任意位置、
  提权参数无意义）矛盾；`read-only` 档由第 4 条兜住，影响小。要收紧只需把第 1 条边界句按档位做
  一小段动态替换（约 3 行代码），其余不动。
- 若只想**追加**一段而不替换：把 `out.contexts = [...]` 改为 `out.contexts.push(...)`；若想**整段抑制**
  不注入任何 context：给 `systemPrompt` 插件配 `includeRuntimeContext: false`。
- 自检手法：`.workbuddy/scratch/prompt-smoke.mjs` 直接加载该插件、跑一次水瀑并打印实际注入文本
  （含变量清单，用来确认没有引用未注册变量）。

---

## 五、相关文档

- DSH system prompt / runtime context 机制：`architecture.zh.md`、`dsh-capability.zh.md`
- 自动推理档位（同属「模型请求参数」这条线）：[`auto-reasoning-effort.zh.md`](./auto-reasoning-effort.zh.md)
- DASEP host 插件挂载 / insert 块：`dsh-skill-scanning.zh.md`（§三装配链）、`plugin.zh.md`
