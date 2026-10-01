# dasep-skill-registry

> **Skill 注册与审核**
>
> - 职责分层：L2 资产与授权　目录 `dasep-plugins/asset-authorization/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 13 行、§4 第 13 项、§6 依赖图

## 职责

Skill 的入库闸门：能不能进、什么版本、风险多高

## 功能清单

- 导入：Web 上传 / CLI 上传 / 市场安装；SKILL.md（约束型）与 yaml + PTC（可执行型）
- 格式识别与归类
- 风险分级：低 / 中 / 高（可执行型默认不低于「中」）
- 静态扫描：硬编码密钥、高危域名、shell 命令、可疑外联地址
- 白名单管理：管理员手动增删
- 版本快照：保存、查看历史、版本对比、一键回滚
- 审核流：提交 → 通过 / 驳回 → 记录留存；未通过不注册到内核
- 对接内核：通过后暴露给 Agent 使用
- 调用统计：次数、失败率、人工审核次数

## 数据所有权

skill、skill_version（类别 B：本地资产）

## 依赖

硬依赖：dasep-rbac、dasep-store-sql

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不执行 Skill 脚本
- 不做白名单生效（→ skill-guard）
- 不做运行时拦截

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
