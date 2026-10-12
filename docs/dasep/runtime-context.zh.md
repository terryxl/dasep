# DSH 运行时上下文替换（dasep-prompt）

> 主题：DSH 每次装配系统提示时，把文件沙箱策略（workspace-write）、审批策略（Approval policy: ask）
> 等子系统贡献的段拼成一段 `Current runtime context...` 注入给 agent。用户希望**在外层把这段
> 替换成 DASEP 品牌的可配置内容**——最终锁定：默认内容**写死在代码里（不落 config.yml）**，
> 由 `dasep-prompt` 插件在水瀑里替换。
> 状态：**已实施（2026-10-11）**。

---

## 一、这段运行时上下文是什么（已读源码确认，只读未改 vendor）

`vendor/deepseek-harness/packages/core/system-prompt/src/index.ts`：

- `renderContextSnapshot` → `joinContextSections`（line 306）：`Current runtime context. This
  snapshot supersedes earlier runtime-context snapshots.\n\n<各段>`。
- 各段由子系统贡献（`SystemPrompt.context(name, order, text)`）：`sandbox:policy`
  （`packages/sandbox/sandbox-policy`，默认 mode 由 `SandboxPolicyService.Config.mode` 决定）、
  approval 段（`packages/interaction/user-approval`）等。

**它是运行时动态快照，不是预设文本**——反映当前生效的工作区、沙箱模式、审批策略，每次装配重算，
不能把整段固定成静态预设。

关键扩展点：

- `system-prompt/assemble` **水瀑**（`SystemPrompt.assemble`）：listener 可改 `assembly.contexts`，
  返回值权威（`ctx.on('system-prompt/assemble', async (assembly, context, next) => ...)`）。
- `runtimeContextSuppressors`：任一 scope 层注册后 `contexts` 整体置空（整段抑制）。
- `systemPrompt` 插件 config `includeRuntimeContext`（默认 true，false 即整段抑制）。

---

## 二、方案（外层替换，不改 vendor）

新建 cordis 插件 `dasep-desktop/host/dasep-prompt.ts`：

- `inject: ['systemPrompt']`；
- `apply` 里 `ctx.on('system-prompt/assemble', async (_a, _c, next) => { const out = await next();
  if (enabled) out.contexts = [{ name: 'dasep:runtime-context', text }]; return out }, { prepend: true })`；
- `prepend: true` 先跑本 listener → `next()` 拿到下游（默认 sandbox/approval 段）装配结果 → 用我们的段顶替。

**默认内容写死在代码里**（不落 config.yml，用户明确要求——运行时配置文件会被 dev-all / dasep-config
反复读写，不该承载这段默认；要调整就改常量）：

```ts
const DEFAULT_RUNTIME_CONTEXT = {
  enabled: true,
  text: [
    'Current DASEP file policy: workspace-write. Any available operation enforced by the DASEP file sandbox may modify files under the session workspace: "{{cwd}}". Some platform temporary areas may also be writable.',
    'Approval policy: ask. Operations that require approval may ask through the configured answerers; without an available answerer, the request fails closed.',
  ].join('\n'),
}
```

- 品牌从 DSH → **DASEP**；
- 工作区路径用 `{{cwd}}` 变量（每次装配由 DSH 变量插值成当前会话工作区，不写死 E:\Project）；
- `{{cwd}}` 等 `{{variable}}` 会在 `renderContextSections` 的 `interpolate` 阶段替换。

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

---

## 四、注意

- 替换是**整体顶掉** DSH 默认的 sandbox / approval 段——agent 不再看到 `workspace-write` 边界、
  `Approval policy: ask` 的原文。所以 `text` 必须自带工作区与审批边界说明（上面的默认文本已等价保留，
  仅品牌与措辞不同）。
- 若只想**追加**一段而不替换：把 `out.contexts = [...]` 改为 `out.contexts.push(...)`；若想**整段抑制**
  不注入任何 context：给 `systemPrompt` 插件配 `includeRuntimeContext: false`。

---

## 五、相关文档

- DSH system prompt / runtime context 机制：`architecture.zh.md`、`dsh-capability.zh.md`
- DASEP host 插件挂载 / insert 块：`dsh-skill-scanning.zh.md`（§三装配链）、`plugin.zh.md`
