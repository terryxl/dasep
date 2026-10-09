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
| `plugins/README.md` | 插件覆盖文件的稀疏约定 | 否 | 否 |
| `plugins/dasep-janitor.example.json` | 插件覆盖示例（稀疏，只写变更 key） | 否 | 否 |

两条规则：

- **`app.json` 入库且是全量默认值**，dev 与装机共用同一份。不再另存 `app.example.json` ——
  两份同内容文件必然漂移，改一处忘另一处不会有任何测试报错。
- **`*.example.json` 永远不拷到用户机**。示例里的值是给人看的样例、不是用户选定的配置；
  当成生效配置装上去，客户会以为那就是自己的选择。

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
