# dasep-local-manager

> **本地管理后台**
>
> - 职责分层：L1 管控与安全　目录 `plugins/control-security/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 7 行、§4 第 7 项、§6 依赖图

## 职责

本地模式下的配置入口与管理 UI。管"怎么配"，不管"配置是什么"（那是 control-plane）、不管"存在哪"（那是 store-sql）

## 功能清单

- 本地 Web 管理后台 HTTP API（仅绑回环地址）
- 本地管控面的配置入口：组织、授权、三类模型配置、审核策略、降级策略、向量库配置
- 动态通用连接器实例 CRUD 界面后端
- 本地资产/模板管理：Skill 导入审核、提示词包、连接器模板安装
- 插件状态与系统配置管理 API
- 遥测 / 审计查询与导出 API
- 一键缓存重建、本机诊断与用量看板入口

## 数据所有权

无（全部经 dasep-store-sql / dasep-store-vector）

## 依赖

硬依赖：dasep-control-plane、dasep-store-sql

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不含 DB 实现
- 不含向量实现
- 不含策略语义
- 单机模式不向 SaaS 上报
- 不对外暴露端口

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
