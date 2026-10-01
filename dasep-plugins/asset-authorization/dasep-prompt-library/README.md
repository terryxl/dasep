# dasep-prompt-library

> **提示词包**
>
> - 职责分层：L2 资产与授权　目录 `dasep-plugins/asset-authorization/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 15 行、§4 第 15 项、§6 依赖图

## 职责

提示词资产的内容与渲染中枢：成套、模板化、参数化

## 功能清单

- 导入 / 管理 / 版本（成套：财务、生产、采购、人事、法务、客服、销售、合同）
- 变量声明与渲染（{{var}} 模板 + 参数 schema + 校验）
- 供 Skill / 会话 / 工作流调用，也可注册为斜杠命令
- 授权与可见性（接 rbac + asset-hub）
- 行业标签与检索
- 显式标注"效果依赖模型版本与业务场景，不保证开箱即用"
- 作为 AssetHandler 供 asset-hub 调用

## 数据所有权

prompt_pack（类别 B：本地资产）

## 依赖

硬依赖：dasep-rbac、dasep-asset-hub

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做向量检索
- 不存模型密钥
- 不做效果优化
- 不管注入时机（→ session）

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
