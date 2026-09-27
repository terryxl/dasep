## dasep‑local‑manager 本地实例管理器

> ⚠️区分 dasep‑manager 和 dasep‑local‑manager

1. **面向单机本地部署实例，提供本地后台业务逻辑服务**
2. 提供本地 Web 管理后台 API 接口：连接器配置管理、RAG 管理、会话管理、系统配置管理
3. 调用 dasep‑store‑sql、dasep‑store‑vector 完成业务数据读写
4. 单机模式核心业务 API 层；SaaS 节点模式一般不启用此插件


**本地单机模式（开源自助部署）**
启用：connectors、dasep‑approval‑bridge、dasep‑common、dasep‑local‑manager、dasep‑manager、dasep‑model‑proxy、dasep‑rag‑bridge、dasep‑session‑gateway、dasep‑store‑sql、dasep‑store‑vector
关闭：dasep‑saas‑manager；telemetry‑monitor /token‑meter /event‑forward 按需开启