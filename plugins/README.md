# DASEP插件完整功能说明
>整体目录结构：`plugins/`
> ├─`connectors/`【第三方系统连接器插件集合】
> └─顶层各个内核业务插件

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

### 4. dasep‑local‑backend
**本地后端插件（原dasep‑local‑backend）**
>DASEP私有化实例本地业务后端服务
- 职责：提供管理后台API接口；全局覆写配置读写；动态通用连接器CRUD接口；插件状态管理API；管理后台业务逻辑；**注意：业务数据持久化（mysql/sqlite）逻辑在这里；dasepFacade能力实现在此插件**

### 5. dasep‑manager
**DASEP管控核心插件（原dasep‑manager）**
>系统管控中枢，对应之前的dasepFacade
- 职责：插件生命周期管控、插件启停；全局配置管理；插件状态维护；统一遥测入口；对外暴露dasepFacade服务接口（全局覆写配置读写、插件状态控制、遥测事件上报接口）

### 6. dasep‑model‑proxy
**大模型代理插件**
- 职责：作为DASEP访问LLM的代理层；统一封装对各家大模型服务调用；请求转发；统一鉴权；请求限流；统一异常包装；token用量透传给token‑meter；流式输出封装；支持多模型配置切换；做模型访问隔离，上层Agent不直接对接大模型API

### 7. dasep‑rag‑bridge
**RAG知识库桥接插件**
>DASEP Agent检索增强桥接层，不自己做向量库存储，做桥接适配
- 职责：对外统一RAG检索接口；对接外部向量库，也可调用wiki‑connector拉取文档；把文档交给检索服务；返回检索片段给Agent；RAG调用监控统计；隔离底层向量实现，上层Agent只调用本插件服务

### 8. dasep‑session‑gateway
**会话网关插件**
- 职责：会话管理；会话上下文维护；会话鉴权；会话隔离；会话生命周期；多渠道会话接入（web、IM消息）；会话事件分发；会话状态持久化；Agent实例与会话绑定

### 9. dasep‑telemetry‑monitor
**遥测监控插件**
- 职责：统一收集全系统遥测事件；各个插件（connector、agent）通过dasepFacade上报遥测事件；本插件做遥测聚合；指标统计（调用次数、错误率、耗时）；遥测数据输出，可以落库或者转发外部监控系统；提供监控指标查询接口

### 10. dasep‑token‑meter
**Token用量计量插件**
- 职责：统计大模型输入输出token消耗；接收model‑proxy上报token数据；按会话、用户、Agent维度统计用量；用量查询；简单用量阈值告警；不做计费，只做计量统计

---

# 整体分层简要
1. **dasep‑common：基础类型&工具库，所有插件依赖**
2. **dasep‑manager、dasep‑local‑backend、session‑gateway：系统管控、会话、后台业务API层**
3. **model‑proxy / rag‑bridge / approval‑bridge：AI能力桥接层**
4. **connectors/*：第三方系统适配层（静态专用连接器 + generic动态连接器）**
5. **telemetry‑monitor、token‑meter、event‑forward：监控计量事件转发基础设施层**

如果你需要，我可以画mermaid架构图展示插件之间依赖关系。