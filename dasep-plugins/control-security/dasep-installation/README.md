# dasep-installation

> **实例身份与 Profile**
>
> - 职责分层：L1 管控与安全　目录 `dasep-plugins/control-security/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 5 行、§4 第 5 项、§6 依赖图

## 职责

回答"我是谁、我属于谁、我能自述什么能力"，与 control-plane 的"我能用啥"严格分离

## 功能清单

- 实例身份：instanceId（安装生成）、instanceName、版本号
- 首次激活：输入租户邀请码/激活码 → 换取 instanceId + 绑定 tenantId
- 心跳与在线态：定期上报，断线指数退避
- 版本上报与升级提示
- 能力自述：声明已启用插件与已装资产（供管控面校验订阅）
- 实例生命周期：重装、迁移、注销、解绑
- 多 Profile：单机可建多个独立 Profile（各自用户集合、资产授权、知识库作用域），实现同机多用户隔离
- 本机角色：首启动创建本机管理员；支持 管理员 / 普通用户 / 只读访客 三档（属用户维度，非第四层）

## 数据所有权

installation、profile

## 依赖

硬依赖：dasep-vault、dasep-store-sql

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 无"实例准入审批"（DASEP 只装在用户自己的电脑上，没有「设备」概念）
- 不读策略（→ control-plane）
- 不判权限
- 不管知识库内容

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
