# `config/plugins/` 说明

> 归属与格式口径见 [`../../docs/dasep/CONFIG.zh.md`](../../docs/dasep/CONFIG.zh.md)。
>
> 本目录在仓库里**只有模板**。运行时真实位置是 `~/.dasep/config/plugins/`，
> 由插件的 `forPlugin()` 自助句柄写入，或用户手改。

本目录放**插件私有配置的用户覆盖值**示例，文件名为 `{pluginId}.json`，与 `plugins/{layer}/{pluginId}/cordis.yml` 的 `id` 字段一一对应。

例：`plugins/foundation/dasep-janitor/cordis.yml` ↔ `~/.dasep/config/plugins/dasep-janitor.json`

## 稀疏约定

| 约定 | 说明 |
|---|---|
| 只写差异 | 只出现用户真正改过的 key。**不得把 `cordis.yml` 默认值抄进来** |
| 删除即回落 | 删掉某个 key = 回到 `cordis.yml` 默认值。无"置空"语义 |
| 文件可不存在 | 该插件未被用户改过配置时，文件不存在即正常。`{}` 与不存在等价 |
| 未知 key | 拒绝加载该文件并回落默认值 + 告警。禁止静默接受 |
| 类型不符 | 回落默认值 + 告警。不做自动类型转换 |
| 只读不重写 | 插件运行期不得把合并后的完整配置写回本文件 |

> 稀疏不是洁癖：默认值一旦落盘，`cordis.yml` 改默认值就不生效（本机存了旧值），配置系统会静默失去升级能力。

## 谁能写这个文件

| 主体 | 方式 |
|---|---|
| 插件自己 | `configService.forPlugin(pluginId, schema)` → `.set()` / `.reset()` |
| 用户 | 直接手改 `~/.dasep/config/plugins/{pluginId}.json` |
| 别的插件 | ❌ 没有入口，`forPlugin()` 拿到的句柄只认自己的 id |

## 示例

见 `dasep-janitor.example.json`。`cordis.yml` 中声明的 `cache_limit_mb`（默认 2048）若用户改成 4096，则本文件只需写 `{"cache_limit_mb": 4096}`，其余 key 全部回落默认。

## 不要往这里放什么

- 本机全局 / 横切配置 → `~/.dasep/config/app.json`
- A 类云端管控策略 → 不落地任何本地文件
- 其它插件的配置 → 各自 `{pluginId}.json`
