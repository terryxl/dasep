# dasep-connector-commerce

> **销售订单与客服**
>
> - 职责分层：L5 连接器　目录 `dasep-plugins/connectors/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 29 行、§4 第 29 项、§6 依赖图

## 职责

电商店铺与客服两条强相关链路合并：订单源于客服会话，客服产生订单

## 功能清单

- 三方销售平台：抖音小店 / 淘宝 / 京东 / 拼多多 / 有赞 —— 订单同步、退换货、对账
- 平台 Webhook / 轮询：增量拉取 + 平台回调
- 智能客服接管：接待会话由 dasep-channel 统一入站，本插件提供客服台业务（AI 辅助接待、人工一键接管）
- 工单联动：接待 → 工单（suite/ticket）
- 全渠道会话：并入 dasep-channel 统一入站
- 订单 / 客户数据导出默认需审核（按 1.8 L2 规则预置）

## 数据所有权

无（数据不落盘，L-5）

## 依赖

硬依赖：dasep-connector-core、dasep-channel

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做平台运营规则
- 不做物流（后置）
- 不存订单数据

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
