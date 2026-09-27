## dasep-saas-manager SaaS 节点管理器

> 节点侧插件，**不是 SaaS 控制面本身，是 DASEP 工作节点对接上层 SaaS 控制平面客户端插件**

1. 和 SaaS 控制平面建立 WebSocket/HTTP 长连接通信
2. 接收 SaaS 平台下发远程指令：插件启停、配置更新等指令，转发调用 dasepFacade 执行本地动作
3. 向上游 SaaS 控制平面上报节点状态、插件状态、遥测汇总、token 计量数据
4. 维护节点身份凭证 nodeId/nodeSecret，令牌刷新、断线重连退避逻辑
5. **单机本地部署场景，建议默认关闭该插件；接入官方 SaaS 平台再开启**


**SaaS 工作节点模式（接入我方 SaaS 控制面）**
启用：connectors、dasep‑common、dasep‑manager、dasep‑model‑proxy、dasep‑rag‑bridge、dasep‑session‑gateway、dasep‑telemetry‑monitor、dasep‑token‑meter、dasep‑event‑forward、dasep‑saas‑manager、store 下面两个存储插件
关闭：dasep‑local‑manager（web 后台由上层 SaaS 控制面提供）