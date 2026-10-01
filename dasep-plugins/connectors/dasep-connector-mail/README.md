# dasep-connector-mail

> **邮箱（IMAP / SMTP）**
>
> - 职责分层：L5 连接器　目录 `dasep-plugins/connectors/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 31 行、§4 第 31 项、§6 依赖图

## 职责

邮件的收发与解析。注意：它是 Agent 的输入源与输出审计对象，不是自动发信工具

## 功能清单

- IMAP 收信：多文件夹、增量拉取（UID 游标）、过滤规则
- SMTP 发信：发信、回复、转发、抄送、草稿
- 邮件解析：MIME 多部分、正文净化、编码处理、附件提取
- 附件落地：PDF / 图片 → doc-pipeline（合同、发票、报表）
- 鉴权：密码 / OAuth2（Exchange、QQ 企业邮、163、Gmail）
- 事件化：新邮件调用 dasepChannel 服务交给 dasep-channel 统一收口（统一事件 dasep/channel/inbound，可触发 Skill / 工作流）
- 业务联动：AI 生成回复草稿 → 人工或审核确认后由 SMTP 发出

## 数据所有权

无（邮件原文不落业务库）

## 依赖

硬依赖：dasep-connector-core、dasep-doc-pipeline

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不托管企业邮箱
- 不做反垃圾
- 不自动发信（必须人工或审核确认）
- 不做营销邮件

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
