# dasep 命令与输入触发器

> 本文登记 dasep 支持的**交互命令**（slash `/` 命令）与**输入触发器**（`/`、`@`），
> 以及各命令的语义、来源与落地状态。
> 输入触发器的底层机制（源码级）见 `dsh-capability.zh.md` §2.11；本文是其面向
> dasep 的命令登记面。
> 证据口径：涉及 DSH 能力处来自源码实读（路径 + 行号可回溯），涉及 dasep 命令处来自
> 各插件实现 / 规划文档。

---

## 1. 输入触发器（DSH 内置：`/` 与 `@`）

DSH 客户端 UI 层的输入触发器只认两个字符，硬编码为 `TriggerChar = '/' | '@'`
（`packages/client/ui-input-trigger/src/types.ts:34`）。输入框按 **leading（行首）/**
**inline（行中）** 两种位置检测 `<trigger><name>` token 并弹出选择菜单。

| 触发 | 是否支持 | 语义 | 实现来源 |
|---|---|---|---|
| `/` 斜杠命令 | ✅ 内置且可扩展 | 命令 / 技能选择器 | `ui-commands/service.ts:116`（命令）、`ui-skill/index.ts:160`（技能）、`ui-conversation/apply.ts:511`（提交解析） |
| `@` 引用 mention | ✅ 内置 | 文件 / 目录 / 会话引用选择器 | `ui-reference/client/index.ts:55`，`trigger: '@'`；`@"..."` 带引号路径，`formatFileMention` |
| `#` hashtag | ❌ 不支持 | 无任何 `#` 触发注册（`TriggerChar` 只有 `'/' \| '@'`） | 全仓无 `trigger:'#'` |

> **对 dasep**：dasep-desktop（Tauri 壳 + DSH）天然继承 `/` 与 `@`。`/` 经
> `inputTriggers` 服务（`InputTriggerServiceContract`）**可扩展注册** dasep 自己的
> slash 源（每个 trigger 的 `name` 唯一，重复注册抛错）。`#` 想支持需在 dasep 输入层自建。

---

## 2. 命令（dasep 扩展 slash 命令）

> 命令一律以 `/` 开头，经 `inputTriggers` 注册。**本文档是 dasep 命令的登记表**，
> 会随实现持续扩充；下表列出的命令并非全部已实现（见各条「状态」）。

### 2.1 `/preference <文本>`

把 `<文本>` 直接追加为一条个人偏好。

- **语义**：用户输入 `/preference 以后用中文回答` → 将「以后用中文回答」追加为一条
  偏好（写入本机偏好文件，每行一条），后续注入大模型提示词时随偏好一起带上。
- **定义位置**：`dasep-common/src/command/config.ts` 的 `BUILTIN_COMMANDS`
  （`mode: 'action'`，纯配置/快捷执行，**不触发模型**）。宿主装配时注册进 `ctx.dasepCommands`。
- **执行**：`ctx.dasepCommands.execute('preference', args, ctx)` → 经 `ctx.dasepPreference`
  追加一条偏好，返回统一 `CommandResult`（空参数 / 偏好存储未装配 → `ok:false` + 原因）。
- **偏好落点**：`~/.dasep/storage/PREFERENCE.md`（每行一条普通文本、无标题，由
  `dasep-storage` 的 `PreferenceStore` 读写，原子写、超限默认抛错）。
- **注入**：`dasep-input-gate` 每次组装系统提示词时现取并去换行
  （`ctx.dasepSystemPrompt.section('dasep:preference')`）。
- **状态**：**已实现**（契约 + 注册 + 执行链路；UI 适配层——聊天窗口菜单 / 输入拦截——见 §3，后置接入）。

### 2.2 `/f [名称]`

**列出系统中所有表单，供用户直接选择并引用该表单进行问答**（**规划中，未实现**）。

- **语义**：输入 `/f` → 弹出选择器，列出系统内所有可用表单；用户选中一个表单后，该表单
  作为一次「表单引用」带入本次问答（等价于对表单做一次 mention），可继续追问（如「这个表单
  怎么填」「按这个表单生成一条数据」）。带参数 `/f <名称>` 时按名称模糊匹配，命中即直接引用、
  跳过弹层。
- **表单来源**：声明式视图契约层（`dasep-common/src/schema/` 的 `ResolvedView`，`kind === 'form'`）
  ——系统内已注册的资源/视图里凡带表单能力的条目都可列；运行时清单由宿主取数桥
  （`host/dasep-views.ts`，**待建**）提供，即「视图注册表」。详见
  [schema-form.zh.md](./schema-form.zh.md) §10。
- **引用注入**：选中后把该表单的 `ResolvedView`（字段、分组、控件、约束）注入问答上下文，
  **只带表单契约本身**；是否随带数据行由后续拍板（先只读契约，数据由模型按需走取数桥取）。
- **形态**：与 `/preference` 不同，`/f` 的「选择」是**交互弹层**而非纯文本参数 → 必须有
  **UI 适配层**参与（DSH `inputTriggers` 注册一个 dasep slash 源，或自研 UI 的选择菜单）；
  命令侧可登记一条 `CommandDescriptor` 承载语义与命中判定。
- **前置依赖**：① 表单/视图注册来源 `host/dasep-views.ts`（待建）；② `/` 触发器的 UI 适配层
  （命令体系本身「与 UI 解耦」，见 §3，选择器属 UI 侧）；③ 「表单引用」进问答上下文的注入口径
  （参照 `@` mention 的 message 注入）。
- **状态**：**未实现（规划）** —— 本文只登记语义与依赖，实现另起。

> 后续命令在此追加，格式沿用「### /<command> <参数> + 语义 / 定义位置 / 状态」。

---

## 3. 命令体系（dasep-common/src/command，与 UI 解耦）

命令是**纯数据描述 + 执行器**，完全不知道 UI 长什么样；UI（DSH `inputTriggers` 或
未来自研 UI）只是适配层消费方。命令定义写在代码里（`config.ts`），**不进 app.json**
——命令是程序能力，不是用户配置。

| 面 | 位置 | 说明 |
|---|---|---|
| 契约 | `dasep-common/src/command/command.types.ts` | `CommandDescriptor` / `CommandResult` / `CommandMode` / `CommandContext` / `DasepCommandService` |
| 注册表 | `dasep-common/src/command/command-registry.ts` | 内存注册 + 去重 + 变更通知 + 统一执行 |
| 内置命令 | `dasep-common/src/command/config.ts` | `DASEP_GROUP` + `BUILTIN_COMMANDS`（新增命令在这里登记一条） |
| 装配 | `host/bootstrap.ts` | 创建注册表、注册内置命令、注入 `ctx.dasepCommands` |
| 输入适配（引擎层拦截） | `dasep-input-gate/sections/commands.ts`，装配到 **DSH `agent/pre-step` waterfall** | 解析 `/ @ #` → 查 `ctx.dasepCommands` → 分发执行；`next()` 短路：action 不调 next() 短路、返回文本走统一通道；intercept 改写 `{...decision, messages}` 插入参数放行；未命中 next() |
| UI 适配层 | 后置（DSH `inputTriggers` / 自研 UI） | 消费 `list()` + `onChange` 展示命令菜单 / placeholder；**不决定是否触发模型**（短路在 `agent/pre-step`，插件内执行） |

### 3.1 命令定义（CommandDescriptor）

| 字段 | 说明 |
|---|---|
| `name` | 唯一命令名（不含斜杠），重复注册抛错 |
| `group` | 所属组，缺省 `DASEP`（dasep 内置组，适配层置顶展示） |
| `pluginId` | 注册来源插件 id（溯源 / 后续权限 / 日志） |
| `label` / `description` / `placeholder` / `hint` | 展示信息；`placeholder` 如 `<文本>` 渲染成 `/preference <文本>` |
| `mode` | `intercept` = 命令+用户问题→插入并执行大模型；`action` = 纯配置/快捷执行，不触发模型（默认） |
| `execute(ctx, args)` | 执行方法，返回统一 `CommandResult`；异常由执行器包成 `ok:false` |

### 3.2 执行与拦截语义

- `execute(name, args, ctx)`：调 `execute`（异常包成 `ok:false`，不裸抛）；对
  `mode === 'intercept'` 且成功的命令统一置 `intercepted: true`——适配层据此**把命令参数
  插入并交给大模型执行**（触发模型），执行结果作为最终输出。
- `mode === 'action'` 的命令**不触发模型**（如 `/preference` 是纯配置，把文本写进
  PREFERENCE.md，命令完成即结束）——返回文本走**统一 UI 上抛通道**展示（`ctx.dasepUi.push`，
  kind=`command.<name>`、channel=chat，用户看到的同模型回复，内容是我们配置的文本），由
  `agent/pre-step` 的 `next()` 短路提供（拦截见 §3.4）。UI 渲染成系统/命令消息气泡，
  **不走模型回复链路**（不伪造 assistant 消息，见 [ui.zh.md](./ui.zh.md)）。

### 3.4 命令拦截（agent/pre-step）

`dasep-input-gate/src/sections/commands.ts` 挂在 DSH 原生 `agent/pre-step`（每个模型 step
进入模型之前，`next()` 语义：不调 `next()` 即短路整条链）。从 `payload.messages` 取用户输入 →
`dispatchCommand`：

- 命中 **action** 命令 → 执行后短路 `{ kind: 'reject' }`（不触发模型），**UI 上抛**结果
  （`ctx.dasepUi.push`，kind=`command.<name>`，level 按命令成败）；
- 命中 **intercept** 命令 → 已执行，`return next()` 放行模型（命令参数随用户输入走）；
- **默认 intercept（放行）**：未注册命令 / DSH 内置命令 → `return next()` 放行，确保 DSH
  内置命令（如 `/help`）逻辑照常触发大模型调用；
- 未装配命令服务 → `return next()` 放行（不拦截、不崩）。

### 3.3 新增一条命令（扩展模板）

1. 在 `config.ts` 的 `BUILTIN_COMMANDS` 加一条 `CommandDescriptor`（或由其它插件经
   `ctx.dasepCommands.register()` 注册，效果等同）；
2. 执行器经 `ctx` 上的注入服务完成工作（如 `ctx.dasepPreference`），不直接 import 实现包；
3. 适配层自动带上（菜单项 + 拦截判定 + 执行结果展示），无需改动 UI 侧代码。
