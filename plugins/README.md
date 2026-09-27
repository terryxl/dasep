# DASEP插件完整功能说明
>整体目录结构：`plugins/`
> ├─`connectors/`【第三方系统连接器插件集合】
> ├─`store/`【持久化插件组：dasep‑store‑sql / dasep‑store‑vector】
> └─顶层各个内核业务插件（dasep-*）

## 两种部署模式（本地开源免费 / SaaS 增值收费）
DASEP 是基于 DSH 二次开发的桌面版，**核心智能体执行全部在本地运行**；插件层通过启用集合与 `store` 配置切换两套互斥的部署模式：

### 模式一 · 本地开源模式（免费）
- 启用 `dasep-local-manager`（单机版本地管理后端 API），**关闭 `dasep-saas-manager`**
- 用户在 `store` 自行配置数据源：本地 SQLite / 自有云端数据库（mysql 等）；业务数据持久化由 `dasep-store-sql` / `dasep-store-vector` 落盘到用户指定存储
- 完全开源、企业自助部署，无需向我们付费，数据库自维护

### 模式二 · SaaS 增值模式（收费）
- 启用 `dasep-saas-manager`（对接我们云端 SaaS API 的节点侧客户端插件），**关闭 `dasep-local-manager`**（Web 后台由上层 SaaS 控制面提供）
- `store` 配置走我们运营的数据存储，企业用户无需自己维护数据库
- `dasep-saas-manager` 是收费增值服务的核心：节点身份凭证、远程指令下发、遥测与 token 计量上报均经此插件与云端交互
- 本地仍负责智能体执行，仅管控 / 存储 / 运营能力上云

> 两套模式共享同一 cordis 插件内核；模式切换仅由「启用插件集合 + `store` 配置」决定，不改变 Agent 运行时逻辑。

## 📂connectors目录（第三方连接器插件组）
### 1. dasep‑connector‑cms
**作用：CMS内容管理系统连接器**
- 支持主流CMS（JEECMS、WordPress等多厂商适配器）
- 能力：AI生成内容发布、文章查询、栏目素材读取；Agent可以读取资讯、向CMS推送生成稿件
- 职责：厂商鉴权、API调用、报文映射转换、遥测上报；对外暴露cordis服务给AI调用
- 不做：内容业务逻辑，只做协议适配层

### 2. dasep‑connector‑crm
**作用：CRM客户关系管理连接器**
- 适配纷享销客、销售易、腾讯企点等厂商
- 能力：查询客户档案、商机信息；新建客户；AI生成拜访纪要回写CRM；读取跟进记录
- 职责：维护各厂商适配器，http通信、鉴权、字段模型转换、异常封装、遥测

### 3. dasep‑connector‑erp
**作用：ERP企业资源连接器**
- 适配用友、金蝶云星空等ERP厂商
- 能力：查询销售订单、库存、采购申请、单据查询；进销存数据给AI做分析
- 职责：各厂商独立adapter，签名鉴权、报文转换；抛出统一ConnectorError；上报调用遥测

### 4. dasep‑connector‑generic
**作用：通用动态HTTP连接器【无硬编码厂商】**
>重点：**运行时后台UI动态创建连接器实例，无需编译发布**
- 能力：支持http基础调用、bearer/basic/固定header鉴权；配置化请求动作；简单字段映射、枚举转换；每个实例独立开关
- 约束：只适合普通http接口；特殊签名、OAuth自动刷新token、复杂业务转换需要专用connector插件；全部实例共享本插件进程，故障会互相影响
- 配置存储：一期复用全局覆写配置；二期独立存储连接器配置

### 5. dasep‑connector‑lowcode
**作用：低代码平台连接器**
- 适配简道云、宜搭、氚云、YonBuilder等低代码PaaS
- 能力：读取表单数据、提交表单；AI分析表单业务数据；创建表单记录
- 职责：各个低代码平台适配器、鉴权、表单字段映射转换

### 6. dasep‑connector‑mes
**作用：MES制造执行系统连接器**
- 适配鼎捷、用友MES等制造系统
- 能力：查询生产工单进度、质检报告、车间报工数据；AI生成车间简报；生产异常分析
- 面向制造业客户场景

### 7. dasep‑connector‑oa
**作用：OA办公连接器**
- 适配泛微、蓝凌、钉钉/飞书开放API
- 能力：发起审批、查询审批状态；读取组织架构人员；公文摘要解析；消息推送
>注意：钉钉飞书除OA能力，还具备IM消息通道能力

### 8. dasep‑connector‑srm
**作用：SRM供应商管理连接器**
- 适配用友SRM、金蝶SRM、甄云SRM
- 能力：供应商档案查询、询比价数据读取、对账信息获取；AI做供应商数据分析

### 9. dasep‑connector‑ticket
**作用：客服工单系统连接器**
- 适配智齿、网易七鱼、美洽工单系统
- 能力：工单查询、工单摘要、辅助生成客服回复内容；AI辅助客服场景

### 10. dasep‑connector‑wiki
**作用：知识库文档连接器**
- 适配语雀、飞书知识库、钉钉知识库、Confluence
- 能力：拉取文档内容，输出给RAG做私有知识上下文；查询知识库目录文档；作为Agent外部知识源

### 11. dasep‑connector‑wms
**作用：WMS仓储管理连接器**
- 适配用友、鼎捷WMS
- 能力：查询库存、库位信息；出入库单据、盘点数据读取；仓储数据给AI分析

---

# plugins顶层插件（内核插件，不在connectors子文件夹）
### 1. dasep‑approval‑bridge
**审批桥接插件**
>本身不实现审批业务；作为DASEP与外部OA审批之间的一层桥接服务
- 职责：统一封装Agent发起审批、接收审批回调事件；标准化审批入参出参；对接底层oa‑connector；对上层Agent提供统一审批服务接口；接收外部审批回调，转换为DASEP内部事件分发

### 2. dasep‑common
**公共基础库包（工具&类型定义）**
>⚠️这是公共依赖包，不是业务运行插件，各个插件都依赖它
- 存放：通用TS类型定义，IExternalAdapter、ConnectorError异常定义；通用工具函数、遥测工具、动态字段映射引擎类型；常量、通用工具类；无cordis业务入口，供其他插件import引用

### 3. dasep‑event‑forward
**事件转发插件（事件网关）**
- 职责：DASEP内部事件总线对外转发；把系统事件（工具调用事件、审批事件、遥测事件、Agent执行事件）http推送到外部业务系统；支持配置多个事件订阅目标；过滤事件类型；重试推送；事件推送遥测统计；接收外部事件回传到DASEP内部事件总线

### 4. dasep‑local‑manager
**本地实例管理器（单机本地部署业务后端）**
>DASEP私有化单机部署实例的本地业务后端服务；SaaS 节点模式一般不启用
- 职责：提供本地 Web 管理后台 API 接口（连接器配置管理、RAG 管理、会话管理、系统配置管理）；动态通用连接器 CRUD 接口；插件状态管理 API；管理后台业务逻辑
- 持久化：业务数据读写委托 `dasep‑store‑sql` / `dasep‑store‑vector` 完成，**本插件不含 DB 实现**
- 与 `dasep‑manager` 分工：`dasep‑manager` 对外暴露 `dasepFacade` 门面（系统能力入口），`dasep‑local‑manager` 通过 store 插件落地具体业务存储逻辑

### 5. dasep‑manager
**DASEP管控核心插件（原dasep‑manager）**
>系统管控中枢，对应之前的dasepFacade
- 职责：插件生命周期管控、插件启停；全局配置管理；插件状态维护；统一遥测入口；对外暴露dasepFacade服务接口（全局覆写配置读写、插件状态控制、遥测事件上报接口）

### 6. dasep‑saas‑manager
**SaaS 节点管理器（节点侧客户端插件）**
>节点侧插件，不是 SaaS 控制面本身，是 DASEP 工作节点对接上层 SaaS 控制平面客户端插件；单机本地部署建议默认关闭
- 职责：与 SaaS 控制平面建立 WebSocket/HTTP 长连接；接收远程指令（插件启停、配置更新）转发调用 dasepFacade 执行本地动作；上报节点/插件状态、遥测汇总、token 计量数据；维护节点身份凭证 nodeId/nodeSecret、令牌刷新、断线重连退避

### 7. dasep‑model‑proxy
**大模型代理插件**
- 职责：作为DASEP访问LLM的代理层；统一封装对各家大模型服务调用；请求转发；统一鉴权；请求限流；统一异常包装；token用量透传给token‑meter；流式输出封装；支持多模型配置切换；做模型访问隔离，上层Agent不直接对接大模型API

### 8. dasep‑rag‑bridge
**RAG知识库桥接插件**
>DASEP Agent检索增强桥接层，不自己做向量库存储，做桥接适配
- 职责：对外统一RAG检索接口；对接外部向量库，也可调用wiki‑connector拉取文档；把文档交给检索服务；返回检索片段给Agent；RAG调用监控统计；隔离底层向量实现，上层Agent只调用本插件服务

### 9. dasep‑session‑gateway
**会话网关插件**
- 职责：会话管理；会话上下文维护；会话鉴权；会话隔离；会话生命周期；多渠道会话接入（web、IM消息）；会话事件分发；会话状态持久化；Agent实例与会话绑定

### 10. dasep‑telemetry‑monitor
**遥测监控插件**
- 职责：统一收集全系统遥测事件；各个插件（connector、agent）通过dasepFacade上报遥测事件；本插件做遥测聚合；指标统计（调用次数、错误率、耗时）；遥测数据输出，可以落库或者转发外部监控系统；提供监控指标查询接口

### 11. dasep‑token‑meter
**Token用量计量插件**
- 职责：统计大模型输入输出token消耗；接收model‑proxy上报token数据；按会话、用户、Agent维度统计用量；用量查询；简单用量阈值告警；不做计费，只做计量统计

# 持久化插件组（store/）
### dasep‑store‑sql
**SQL 持久化插件**
- 职责：业务关系数据读写（mysql/sqlite）；被 `dasep‑local‑manager`、`dasep‑session‑gateway` 等调用完成持久化
### dasep‑store‑vector
**向量持久化插件**
- 职责：向量数据读写；支撑 `dasep‑rag‑bridge` 检索增强的底层向量存储

---

# 整体分层简要
1. **dasep‑common：基础类型&工具库，所有插件依赖**
2. **dasep‑manager（系统底座/dasepFacade门面+事件总线+插件生命周期）、dasep‑local‑manager、dasep‑saas‑manager（节点侧，单机默认关闭）、session‑gateway：系统管控、会话、后台业务API层**
3. **model‑proxy / rag‑bridge / approval‑bridge：AI能力桥接层**
4. **connectors/*：第三方系统适配层（静态专用连接器 + generic动态连接器）**
5. **telemetry‑monitor、token‑meter、event‑forward：监控计量事件转发基础设施层**
6. **store/*（dasep‑store‑sql、dasep‑store‑vector）：持久化层，被 local‑manager / session‑gateway / rag‑bridge 调用**

如果你需要，我可以画mermaid架构图展示插件之间依赖关系。

---

# 规划中插件（已建骨架，待实现）
> 以下插件骨架已创建（目录 + package.json + cordis.yml + tsconfig + src 占位 + README），代码待实现；命名/结构与现有插件一致。权限(entitlement)与身份(identity)不单列插件，已并入 dasep-manager（见第 5 节）。

## 顶层内核插件（plugins/）
- dasep-knowledge-ingest：本地知识库摄取（扫描/解析/分块/embed）
- dasep-notify：消息触达（审批/告警推送，补齐领导终端审核闭环）
- dasep-guardrail：安全护栏（注入防御/脱敏/合规/越权拦截）
- dasep-automation：自动化/工作流编排
- dasep-channel-gateway：全渠道接入网关
- dasep-audit：审计日志（合规轨迹）
- dasep-analytics：运营分析/BI（用量/成本/ROI）

## 连接器插件（plugins/connectors/）
- dasep-connector-order：三方销售平台订单（抖音/淘宝/京东/拼多多/有赞）
- dasep-connector-cs：智能客服接管/全渠道接待
- dasep-connector-marketplace：连接器市场/目录服务

> 暂缓（可选，未建骨架）：connector-esign 电子签、connector-logistics 物流（与 order 强相关，后置）；prompt/skill 内容库（V2，分配/启停已并入 manager 配置）。
