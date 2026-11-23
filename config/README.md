# `config/` 说明

> **本目录是配置的唯一真源**：开发时直接读它，装机时由安装器拷贝到用户家目录。
>
> dasep 只安装在用户自己的电脑上，单机单用户，不存在「设备」这一层概念。
>
> | 环境 | 实际读取路径 |
> |---|---|
> | dev | 仓库内本目录（需 `DASEP_ENV=dev` 或 `NODE_ENV=development`） |
> | prod | `~/.dasep/config/`<br>Windows `C:\Users\<user>\.dasep\config\`<br>macOS `/Users/<user>/.dasep/config/`<br>Linux `/home/<user>/.dasep/config/` |
>
> 归属与格式口径见 [`../docs/dasep/config.zh.md`](../docs/dasep/config.zh.md)，
> 待办见 [`../CHECKLIST.md`](../CHECKLIST.md)。

## 本目录内容

| 文件 | 用途 | dev 读取 | 装机拷贝 |
|---|---|---|---|
| `README.md` | 本说明 | 否 | 否 |
| `app.json` | `app.json` 的**权威内容**（含全部 `logging` 项 + 公共模块节点） | 是 | 是 |
| `permission-matrix.json` | **三档权限能力边界矩阵**（三档 × 工具/命令/路径的决策表 + 命令分类表 + 保护路径） | 是 | 是 |
| `business-approval.json` | **业务动作审批策略的本地默认值**（哪些动作要建单、审核人是谁、目录侧风险、**哪些能力被禁用**）；编译产物与云端下发的 `ApprovalPolicyDto` 同形。⚠️ `defaults.<verb>.risk` **只做风险标注**（契约 `x-risk-level` → 本文件 → 内置兜底），**不参与规则匹配**；`authorization` 段只用于**收窄**（`deny` 压过 `allow`，被禁工具连审批单都不建），缺省 = 登记即授权 | 是 | 是 |
| `plugins/README.md` | 插件覆盖文件的稀疏约定 | 否 | 否 |
| `plugins/dasep-janitor.example.json` | 插件覆盖示例（稀疏，只写变更 key） | 否 | 否 |

### `permission-matrix.json`
只控制本地沙箱权限，云端禁止在此配置
三档权限（`read-only` / `workspace-write` / `danger-full-access`）的**能力边界唯一真源**：把
`docs/dasep/permission-model.zh.md` §1.3 的决策矩阵落成机器可读的表。分两半——**分类**
（`toolGroups` 工具名分组、`commandClasses` 命令分类、`protectedPaths`）与**策略**
（`policy.<mode>.{tools,commands,paths}`）——三档共用同一份分类，改分类不必改三处。

- ⭐ **业务表工具不登记在本表**：`dasep_table_list` / `dasep_export_xlsx` / `dasep_table_update` /
  `dasep_table_delete` 的「能不能查这张表 / 能不能改这一行」来自**云端授权 + 审批策略**
  （本地 mock 同一信封），沙箱档位不参评。清单与判据见
  `dasep-common/src/permission-approval/business-tools.ts`（`isBusinessTableTool`）；
  拦截层命中即**跳过本表**（`dasep-skill-guard/src/sections/guards.ts`），
  导出「只读档不许落盘」写在工具实现里（`host/dasep-mock-connector.ts`）。
- 决策词表只有 5 个值：`allow` / `ask` / `deny` / `hide` / `sandbox`（含义见文件内 `decisions`）。
- ⭐ **`toolProfile.byMode` 是「可见性轴」，与 `policy.tools` 的「可调性轴」正交**：`policy` 的
  `hide` 表示「能看见但不许调」/ 摘除，`toolProfile` 决定**这套工具集档位**（`light` 只留核心工具、
  `strong` 全量、`auto` 按本轮文本信号判定）。删文件是典型场景——harness 的 fs 工具集**没有 delete**
  （只有 read / read_image / write / edit），删文件唯一手段是 shell，而 shell 仅 `strong` 可见；
  所以 `danger-full-access` 必须 pin 成 `strong`，否则「完全控制档仍删不掉」。**这条映射归本表，
  代码不得写 `if (mode === 'danger-full-access')`。** 缺键 / 非法值回落 `auto`（历史行为）。
- **`approvalScope` 说明 `ask` 批准后的作用域**（文档性字段，代码不读）：`grantScope = turn`，
  键是**本表判定出来的格子**（`tools.<组>` / `commands.<类>` / `paths.protected`）——
  即「批准一类操作」，本回合内同格不再询问，下一条用户消息重置；**不记「已拒绝」**。
  沙箱越界写提权不是本表决策，只能仅本次（前端按 `scope=once` 显示「仅本次允许」）。
- **平台策略、不属任何插件**：消费方是 DSH 进程内的 `dasep-skill-guard` 与 `dasep-prompt`
  两处，按 config.zh.md §6.9 不得挂靠到某个插件，故独立成文件。
  **2026-10-13 起已被代码消费**：`dasep-skill-guard` 的 `tools/pre-execute` 拦截不再硬编码工具名，
  改为读本表（工具分组 → `tools.*`、命令分类 → `commands.*`、保护路径 → `paths.protected`，
  逐层 meet 合并）出 `allow` / `deny` / `ask`；判定引擎与加载器在 `dasep-common/src/permission/`
  （`loadPermissionMatrix` 按 mtime 缓存 + 坏文件降级）。改本表**立即生效**（不必重启 DSH）。
  同日补齐 **`hide` 的执行段**（`dasep-skill-guard` 的 `tool-hiding.ts`）：`agent/created` + 档位订阅时
  用 `agent.ctx.tools.restrict({ deny })` 把该档 `hide` 的工具**从模型可见清单摘除**，切档先 lift 再重挂；
  隐藏失败（名字未注册 / agent 作用域不可用）**回落为 `deny` 硬拒**，绝不放开。
- 与 `app.json` 同款：入库即**全量默认值**，dev 由 `dev-all` 的 `ensureRuntimeConfig()` 幂等
  合并覆盖到 `~/.dasep/config/`，装机由安装器拷贝；运行时读取路径 `~/.dasep/config/permission-matrix.json`
  （经 `dasep-common` 的 `getConfigRoot()` 拼出，禁止硬编码）。

两条规则：

- **`app.json` 入库且是全量默认值**，dev 与装机共用同一份。不再另存 `app.example.json` ——
  两份同内容文件必然漂移，改一处忘另一处不会有任何测试报错。
- **`*.example.json` 永远不拷到用户机**。示例里的值是给人看的样例、不是用户选定的配置；
  当成生效配置装上去，客户会以为那就是自己的选择。

### `business-approval.json` 的 `authorization` 段

本地默认「部署了工具就能用」。要收窄时在 `authorization` 里写 `deny`（**只影响能不能用，不影响要不要审**）：

```json
"authorization": {
  "defaultEffect": "allow",
  "systems": {
    "sys-xxxx": {
      "defaultEffect": "allow",
      "capabilities": { "delete": "deny" },
      "tools": { "openapi_oas-sys-xxxx_company_delete_delete": "deny" }
    }
  }
}
```

- 优先级：`tools.<工具名>` → `capabilities.<能力>` → 该系统的 `defaultEffect` → 全局 `defaultEffect`；命中即停。
- 被 `deny` 的能力：**执行判定 fail-closed（直接拒，连审批单都不建）**，左树/按钮也不可用。
- 整段缺省、`systems: {}`、或写错键 = 不覆盖（保持现状），**坏掉不会连累审批策略**。

### `business-approval.json` 的 `approvers` 段

审核人写成解析值（`role:admin` / `user:u_1024` / `user:current`），三处一起生效：
「待我审批」只给命中的人看、别的单不出现，且非审核人点同意会被拒。
本地默认 `self.resolve = "user:current"`（本人审自己，单机单人行为不变）。

装机拷贝的细则（**合并覆盖**：用户已有值优先、模板新增现默认键补入）见 CHECKLIST.md B。
合并逻辑已就绪 —— 库侧 `mergeConfigDefaults()` + `ensureConfigFiles()`（已接入 host 启动），
dev 侧 `dev-all` 的 `ensureRuntimeConfig()`；**安装器本身尚未落地**。

## `app.json` 的 `logging` 节点

日志是唯一已经在配置里有实体的横切模块（消费方为 `FileLogStore` + 宿主引导层）。字段口径见 [`../docs/dasep/log.zh.md`](../docs/dasep/log.zh.md) §5.2：

| 键 | 默认值 | 说明 |
|---|---|---|
| `logging.enabled` | `true` | 总开关，优先级最高；`false` 时 `error` 与崩溃通道一并关闭 |
| `logging.level` | `"info"` | **全局阈值**，所有 scope 共用（无 per-scope 覆盖） |
| `logging.maxFileSizeMb` | `32` | 单个 `app.log` 上限（MB），超限轮转 |
| `logging.maxSegments` | `5` | 每目录保留的历史段数，超出丢最旧 |
| `logging.retentionDays` | `30` | 保留天数，`0` 表示不清理；由 janitor 水位任务消费 |
| `logging.captureConsole` | `true` | 是否拦截 `console.*`（宿主层消费，storage 不读） |

模板里写全是为了**看得见**；实际运行可以只留改过的项，缺项回落到 `LOG_STORE_DEFAULTS`。

## 两个文件的权限差别

| | `app.json` | `plugins/{pluginId}.json` |
|---|---|---|
| 系统写入 API | ❌ 无（`IConfigService` 只有 `readGlobal`） | ✅ 有（`forPlugin().set()`） |
| 用户手改文件 | ✅ 允许，改完下次启动生效 | ✅ 允许 |
| 谁写 | 只有用户手改 / 首次 seed | 插件自助 API + 用户手改 |

「app.json 只读」指的是**系统不提供修改入口**，不是文件加了写保护。

## 放置规则速查

- **本机横切配置** → `~/.dasep/config/app.json`（默认值在宿主源码常量，文件只存覆盖）
- **插件业务参数覆盖** → `~/.dasep/config/plugins/{pluginId}.json`（稀疏，默认值在 `plugins/{layer}/{pluginId}/cordis.yml`）
- **A 类云端策略** → 不落地本地任何文件
- **绝对禁止** → 插件业务参数写进 `app.json`；横切配置写进任意插件 `cordis.yml`；两者合并成单一中央文件

## 格式约定

- JSON **不带注释、不带尾逗号**（`JSON.parse` 不支持）。需注释请写在本文档，不要写进配置文件。
- 配置文件只存**差异**。默认值一律在源码常量或 `cordis.yml` 里。
- 数值项越界**钳到区间边界**而非拒绝启动；`"64"` 这类字符串数字不算有效配置，回落默认。
- 宁可不写，也不要写半截：**坏掉的 `app.json` 会被整体忽略**（回落默认，不阻断启动），
  表现为「改了没生效」，很难排查。
