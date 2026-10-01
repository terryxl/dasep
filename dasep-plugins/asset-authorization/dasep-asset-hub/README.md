# dasep-asset-hub

> **资产中心**
>
> - 职责分层：L2 资产与授权　目录 `dasep-plugins/asset-authorization/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 11 行、§4 第 11 项、§6 依赖图

## 职责

6 类资产的本地生命周期中枢：注册、装卸、启用、版本、依赖、可见性

## 功能清单

- 统一资产注册：6 类客体（skill / prompt / connector / agent-pack / knowledge-base / model-key）元数据 CRUD
- AssetHandler SPI：各类型的安装/卸载/校验/渲染由对应插件提供（Skill → skill-registry，Prompt → prompt-library，Connector → dasep-connector-core）
- Agent 角色包：复合资产 = Skill 集合 + 系统提示词 + 知识库绑定 + 模型配置
- **★ 知识库绑定（三层作用域）**
  - 会话级：临时挂载，结束即失效
  - 用户级：该用户默认绑定的知识库
  - 资产级：Skill / 角色包声明所需知识库，安装时校验可见性
  - 自动路由：未显式绑定时，按问题语义在可见知识库中自动选库（autoRoute）
  - 版本管理：安装、升级、降级、冲突检测、失败回滚
  - 依赖解析：角色包 → Skill + 知识库 + 模型 的依赖闭包
  - 授权对接：安装 ≠ 可用；canUse(assetId, userId) 交 dasep-rbac
  - 可见性裁剪：会话启动时按授权过滤后注入
  - 企业私有资产：visibility: 'private' 只在本企业内分发，不上架公开市场
  - 本地资产目录：本地资产/模板落 config/assets/，支持导入导出
  - 市场对接：接收 dasep-asset-market 的安装指令

## 数据所有权

asset、asset_install、kb_binding

## 依赖

硬依赖：dasep-rbac、dasep-entitlement、dasep-store-sql

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不执行资产内部逻辑
- 不做授权判定（→ rbac）
- 不做市场交易（→ asset-market）
- 不做内容检索（→ rag-bridge）

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
