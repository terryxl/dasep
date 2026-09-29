# dasep-manager

> **系统门面与事件总线**
>
> - 职责分层：L0 底座与本机治理　目录 `plugins/foundation/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 1 行、§4 第 1 项、§6 依赖图

## 职责

客户端的单一入口与胶水层：对外承接内核事件，对内广播 dasep 事件，并把全局覆写配置收口

## 功能清单

- dasepFacade 门面：全局覆写配置读写、插件状态查询/启停、遥测入口
- 事件总线：承接内核原生事件 → 广播 dasep 事件
- hook-router：before_prompt / after_prompt / before_invoke_connector / on_error 四类钩子
- 模型配置：桌面版主动拉取最新三类模型配置，经 `dasep-model-router` 的 `refreshModelConfig` 应用（L0 不直接依赖 L3，见 D-2）——**不再有 `dasep/model-config/updated` 推送事件**
- 全局覆写配置：feature flags、护栏开关、限额、上报开关

## 数据所有权

app_config（全局覆写配置：本机类别 B 落 config/，经 IAppConfigStore；策略类覆写属 A 类缓存，经 control-plane）

## 依赖

硬依赖：dasep-store-sql（可选）、dasep-telemetry（软依赖）

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做权限判定
- 不解凭证
- 不管资产安装
- 不管实例准入
- 不决定注入内容

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
