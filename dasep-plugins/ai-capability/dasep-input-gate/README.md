# dasep-input-gate

> **输入闸门** —— 上下文插入 + 命令拦截/分发：把 `~/.dasep/storage/PREFERENCE.md`（每行一条个人偏好）自动加进每次大模型调用的系统提示词；并消费 `ctx.dasepCommands` 从聊天输入识别 `/ @ #` 命令、分发执行、按 `mode` 决定是否触发模型。
>
> - 职责分层：L3 AI 能力　目录 `dasep-plugins/ai-capability/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6、§4、§6 依赖图；[command.zh.md](../../../docs/dasep/command.zh.md) §3 命令体系
> - 曾用名：`dasep-prompt-inject`（2026-10 改名，职责由「偏好注入」扩展为「输入闸门」）

## 职责

**提示词个性化 + 输入命令闸门**，两条职责统一收口到本插件：

1. **上下文插入**：把偏好那段文本接到 DSH 的系统提示词组装面（`ctx.dasepSystemPrompt.section()`，官方注册名 systemPrompt 经 service-bridge 桥接）——做「把偏好/未来其它注入源文本并进系统提示词」，不做存储、不判权、不改 DSH 源码。
2. **命令拦截/分发**：消费 `ctx.dasepCommands`，从聊天输入识别 `/ @ #` 前缀 → 查命令 → 分发执行 → 按命令 `mode` 决定是否触发模型。

## 在输入/权限分层中的位置

本插件现在**同时是注入面 + 命令触发分发面**：

- **注入面**：偏好等注入源经 `ctx.dasepSystemPrompt.section()` 并入系统提示词（`sections/providers.ts` 聚合，新增源不改 index）。
- **命令触发分发面**：`/ @ #` 输入触发由本插件统一处理（消费 `ctx.dasepCommands`；`#` DSH 原生不支持需自建，`/` `@` DSH 支持）——**这是命令输入的同一处入口**，后续 `@ #` 等触发都在此分发。
- 与之互补、**不归本插件**的另外两层：
  - **权限硬拦截面**：`dasep-skill-guard`，工具调用前 fail-closed 判权；
  - **输入侧预检**：`dasep-guardrail`，越权预检（拦/审/放）。

## 为什么走 `ctx.dasepSystemPrompt.section()`（注入点定论）

偏好要**每次大模型调用都自动带上**，且 **DSH 源码一律不动**。可选接缝：

| 接缝 | 判定 |
|---|---|
| `agent/pre-step`（waterfall，改 messages） | 载荷是 agent/turn，改写 messages 要绕进 DSH 会话结构；且 `dsh-compaction-basic` 等已抢占此 waterfall，多插件语义易冲突 |
| hook-router 升级成 waterfall | 它是 dasep 自建**只读广播**发射端，为注入去改造它代价大、收益低 |
| **`ctx.systemPrompt.section()`（注册段）** | **采用**。DSH 官方注册 API（我们代码统一 `ctx.dasepSystemPrompt.section()` 引用），每次模型 step 前的派生步骤组装系统提示词都会并入；`text` 支持同步函数每次现取，偏好更新即时生效；空段自动消失；完全不动源码、不动 hook-router |

`system-prompt/assemble` 是 DSH 专为组装提示词预留的协作式 waterfall（见 [dsh-capability.zh.md §2](../../../docs/dasep/dsh-capability.zh.md)），注入偏好是它的标准用法。

## 机制（上下文插入）

```
每次模型 step 前的组装
   │
   ▼
system-prompt/assemble 瀑布（DSH）
   ├─ section('dasep:preference', { order, text })   ← 本插件注册
   └─ text() 每次同步求值 → ctx.dasepPreference.renderSync({ maxChars })
        ├─ PREFERENCE.md 非空 → 返回去换行、截断后的偏好文本 → 并入系统提示词
        └─ PREFERENCE.md 为空 → 返回空文本 → 段自动消失（不注入）
```

- **提取**：`PreferenceStore.renderSync()`（宿主注入 `ctx.dasepPreference`）——同步读 PREFERENCE.md、把偏好行连接成一段（**去换行**）并按上限截断，不落盘。
- **每次现取**：`text` 是同步函数，每次组装都重新读——用户改了偏好，下一次请求即生效，无需重启、无需再动 DSH。
- **不碰 DSH 凭据/设置**：偏好是系统提示词文本，与模型路由、Key 完全无关。

## 机制（命令拦截/分发）

命令的**注册 / 执行服务**在 `dasep-common/src/command`（宿主装配 `ctx.dasepCommands`，命令定义在代码 `config.ts`、**不进 app.json**）。本插件的命令拦截**挂 DSH 原生 `agent/pre-step` waterfall**（输入进入模型前的统一裁决点；`next()` 语义：不调 `next()` 即短路整条链）：

- `sections/commands.ts`：`installCommandGate(ctx)` 挂 `agent/pre-step`，从 `payload.messages` 取用户输入（`extractUserInput`）→ 解析 `/ @ #` 前缀 → 查 `ctx.dasepCommands` → 分发执行。
- `mode` 语义（见 [command.zh.md §3](../../../docs/dasep/command.zh.md)）：
  - `action`：纯配置 / 快捷执行，**不触发模型**。命中即执行命令 → **短路**（返回 `{ kind:'reject' }`，不调 `next()`、模型不再调用）；命令返回文本经 `CommandResult.message` 给出，由 UI 统一通道渲染（DSH 命令 flow node / 自研 UI 消息气泡），用户看到"已添加偏好：xxx"这类回复。
  - `intercept`：命令 + 用户问题 → **插入并执行大模型**。命令执行后 `return next()` 放行（命令参数已随用户输入走，模型接着跑）。
  - **默认 `intercept`（放行）**：命令触发默认按 intercept——只有显式注册为 `action` 的命令才短路。**未注册命令 / DSH 内置命令**（`/ @ #` 中非 dasep 注册的，如 `/help`）→ `return next()` 放行，确保 DSH 内置命令逻辑照常触发大模型调用。
- **关于"统一通道"**：DSH 的 `PreStepDecision` 只有 `reject` / `enter`，**本身不携带回复文本**——`agent/pre-step` 只负责"短路不触发模型"；配置文本像模型回复一样展示属**展示通道**（命令 flow node / UI 渲染），不在 `agent/pre-step` 内构造 assistant 消息（构造 `AssistantMessage` 需模型内部 `source`，违反"不改 DSH 源码"铁律）。
- 本插件是 `agent/pre-step` 的**唯一装配**；权限 fail-closed 在另一瀑布 `tools/pre-execute`（skill-guard）。两瀑布职责边界见 [dsh-capability.zh.md §4.5b](../../../docs/dasep/dsh-capability.zh.md)。

## 配置

优先级：**插件 config > app.json `preference` 段 > 默认**。偏好四个字段与 `preference` 节点同义（见 `dasep-common normalizePreferenceConfig`）；命令开关 `command_enabled` 为插件 config：

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | **启动级总开关**。设 `false` 时宿主**启动不装配**偏好存储（`ctx.dasepPreference` 不注入），整个偏好系统禁用；与 `injectPrompt` 不同（后者只关注入，存储仍可写） |
| `injectPrompt` | `true` | 关闭后偏好仍可读写，只是不进 prompt |
| `promptOrder` | `100` | 段在系统提示词中的排序位（越小越靠前） |
| `maxChars` | `1375` | 注入文本字符上限，超出截断（截断不落盘） |
| `command_enabled` | `true` | 是否启用 `/ @ #` 输入触发拦截（消费 `ctx.dasepCommands`） |

`config/app.json` 示例：

```jsonc
{
  "preference": {
    "enabled": true,
    "maxChars": 1375,
    "injectPrompt": true,
    "promptOrder": 100
  }
}
```

## 判空降级

- 未挂 DSH（无 `ctx.dasepSystemPrompt`，官方注册名 systemPrompt 经 service-bridge 桥接）→ 记 warn 跳过注入，不崩；
- 宿主未装配 `ctx.dasepPreference` → 记 warn 跳过注入，不崩；
- 宿主未装配 `ctx.dasepCommands` → 记 warn 跳过命令分发，不崩（纯 UI 适配层后置）；
- 配置读不出 → 回落默认，注入照常。

## 实现文件

结构遵循插件源码组织规范（[plugin.zh.md §3.1.1](../../../docs/dasep/plugin.zh.md)）：`index.ts` 只做装配入口，契约与业务拆分到 `sections/`。

- `src/index.ts` —— `name` + `apply`：遍历 `SECTION_PROVIDERS` 注册段；`onStop` 统一注销（装配入口，不写业务实现）
- `src/sections/config.ts` —— 通用契约：`PromptSectionProvider` / `PreparedSection` / `ProviderConfig`
- `src/sections/preference.ts` —— 偏好注入源：判空 + 配置解析 + 提供 `text`（一个注入源一个文件）
- `src/sections/providers.ts` —— `SECTION_PROVIDERS` 聚合列表（新增注入源 = 新 ts + 加入此列表，`index.ts` 不改）
- `src/sections/commands.ts` —— 命令触发适配：`/ @ #` 输入解析 + `installCommandGate`（挂 `agent/pre-step` 瀑布，action 短路 reject / intercept · 未命中放行）+ `extractUserInput`（从消息取用户输入）

## 明确不做

- 不存取 PREFERENCE.md（读写归 `dasep-storage` 的 `PreferenceStore`，宿主注入）
- 不注册/维护命令表（归 `dasep-common/src/command`，宿主装配 `ctx.dasepCommands`）
- 不判权限、不做隐私过滤（偏好文本原样给模型，用户自己写的；权限归 `dasep-skill-guard`）
- 不改 DSH 源码、不碰 hook-router
