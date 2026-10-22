# dasep-module-registry

> **功能模块插件注册表**
>
> - 职责分层：L1 管控与安全　目录 `dasep-plugins/control-security/`
> - 架构依据：[module-plugin-spec.zh.md](../../../docs/dasep/module-plugin-spec.zh.md) §6；[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6

## 职责

管理「功能模块插件」（前后端一体化）的生命周期：扫描 `dasep-modules/*/plugin.manifest.yml`，维护状态机，广播前后端联动事件。

## 功能清单

- `list()`：扫描 dasep-modules 下所有模块的 plugin.manifest.yml，返回 ModuleState[]
- `status(id)`：查询单个模块状态
- `install(id)`：校验模块存在 + manifest 可读 → installed
- `enable(id)`：标记 enabled + enabledAt + 广播 `enabled`（前端据此激活页面）
- `disable(id)`：标记 disabled + 广播 `disabled`（前端据此卸载页面）
- `uninstall(id)`：移除运行时状态
- `on(event, handler)`：订阅 enabled / disabled / errored 事件

## 数据所有权

运行时状态存内存 + 实时扫描磁盘；落盘（plugin_registry）留待 Step 2 接 dasep-storage。

## 依赖

无硬依赖；作为可选服务挂到 `ctx.moduleRegistry`（跨插件判空降级，R4）。

> Step 2 接入：`enable` 时经 cordis `ctx.plugin()` 真正装配 `backend.refs` 的能力插件，并把状态写入 `plugin_registry` 表。

## 明确不做

- 不做能力插件本身的分发 / 下载 / 签名（那归 `dasep-installation`）
- 不做授权判定 / 策略（那归 `dasep-rbac`）
- 骨架阶段不落盘、不真正装配 cordis 能力（留待 Step 2）

## 配置

见 [cordis.yml](./cordis.yml)。`modules_dir` 默认 `<repoRoot>/dasep-modules`。
