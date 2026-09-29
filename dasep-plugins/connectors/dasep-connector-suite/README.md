# dasep-connector-suite

> **业务系统适配模板包**
>
> - 职责分层：L5 连接器　目录 `dasep-plugins/connectors/`
> - 架构依据：[PLUGIN.zh.md](../../../docs/dasep/PLUGIN.zh.md) §2.6 第 28 行、§4 第 28 项、§6 依赖图

## 职责

把 8 大领域的企业系统适配做成"配置化 adapter 商品"。收敛"每厂商一个插件"的做法

## 功能清单

- 领域套件：crm / erp / mes / wms / srm / lowcode / cms / ticket
- adapter 形态：配置 + 少量转换脚本（非硬编码 TS）—— C-7 的直接落地
- 厂商 profile 区分：用友 U8 / U9 / BIP、金蝶云星空 / 星辰 —— 同厂商多产品线参数化，这是代码化 adapter 无法规模化的根因
- 预置 adapter：yonyou-BIP、yonyou-U8、kingdee-云星空、kingdee-星辰
- 开源化：每个 adapter 可作为 license: 'open-source' 的市场商品发布，明确标注"社区适配，非原厂官方"
- 只读优先（MVP）：仅封装查询类（Token 刷新、HTTP 封装、分页、错误码翻译）
- 写入类后置（V3），且写入类默认强制审核（由 skill-guard 落实）

## 数据所有权

adapter_profile（类别 B：本地资产）

## 依赖

硬依赖：dasep-connector-core

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不做业务逻辑
- 不做单据写入（V3 前）
- 不硬编码厂商
- 不做事务补偿

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
