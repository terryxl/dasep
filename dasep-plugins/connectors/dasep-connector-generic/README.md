# dasep-connector-generic

> **动态通用连接器**
>
> - 职责分层：L5 连接器　目录 `dasep-plugins/connectors/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 27 行、§4 第 27 项、§6 依赖图

## 职责

运行时后台 UI 动态创建连接器实例，无需编译发布。长尾业务系统的接入方式

## 功能清单

- UI 动态创建实例：名称、endpoint、鉴权、action 列表（method/path/headers/query/body 模板）、字段映射、枚举转换
- 每实例独立开关 + 独立 credentialRef
- 实例配置存储：一期全局覆写配置；二期独立存储
- 连接器测试：连通性 + 样例请求回放
- 高危标注：默认不对普通用户开放，仅管理员按需授权
- action → tool 自动生成：实例配置即时生效
- 限流继承：实例级覆盖 core 默认
- 进程隔离选项：默认共享进程，提供独立进程开关

## 数据所有权

无（入 connector_instance）

## 依赖

硬依赖：dasep-connector-core

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做 OAuth 自动刷新
- 不做复杂签名
- 不做业务逻辑

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
