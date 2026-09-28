## dasep-saas-manager SaaS 节点管理器

> 节点侧插件，**不是 SaaS 控制面本身，是 DASEP 工作节点对接上层 SaaS 控制平面客户端插件**

1. 和 SaaS 控制平面建立 WebSocket/HTTP 长连接通信
2. 接收 SaaS 平台下发远程指令：插件启停、配置更新等指令，转发调用 dasepFacade 执行本地动作
3. 向上游 SaaS 控制平面上报节点状态、插件状态、遥测汇总、token 计量数据
4. 维护节点身份凭证 nodeId/nodeSecret，令牌刷新、断线重连退避逻辑
5. **单机本地部署场景，建议默认关闭该插件；接入官方 SaaS 平台再开启**


---

## 已实现：HTTP 客户端全局单例 + 注入 cordis（第一步）

按「先有连接，再谈业务」的顺序，本插件当前只做一件事：**建连接**。

```
src/index.ts
  ├─ new DasepHttpClient({ baseUrl, serviceToken, requestTimeout })   ← dasep-common/http/dasep-client.ts
  ├─ DasepHttpClient.setGlobal(client)      // 全局单例（给拿不到 ctx 的工具模块用）
  ├─ ctx.provide('dasepHttp', client)       // 注入 cordis（给同 ctx 下的 dasep 插件用）
  └─ ctx.emit('dasep/saas-online', client)  // 通知比自己更早挂载的插件可以补跑了
```

- **本地单机模式不加载本插件** → 单例不存在 → `DasepHttpClient.getGlobal()` 返回 `undefined`
  → 依赖它的插件（dasep-manager 的云端模型下发）判空后跳过，只打一行日志。
- 没配 `baseUrl` / `serviceToken` 时按未接入处理，同样不建客户端。
- `stop` 时撤销全局单例。

### ⚠️ cordis 生命周期是 `ready` / `dispose`，不是 `start` / `stop`
实测 cordis 3.18.1 只发 `ready` / `dispose`，`ctx.on('start')` **一次都不会触发**。
dasep 统一用 `dasep-common` 的 `onStart(ctx, fn)` / `onStop(ctx, fn)` 助手，它同时监听两套名字并带一次性守卫。
**新增插件不要直接写 `ctx.on('start')`。**

### ⚠️ 不要导出名为 `Config` 的运行时常量
cordis 会把插件模块的 `Config` 导出当成 schema 定义，导出普通对象会让传入的配置被改写。
默认值请用别的名字（本项目用 `defaultConfig`）。

### 配置（`cordis.yml`）
`baseUrl` / `serviceToken` / `nodeId` / `nodeSecret` / `requestTimeout`(3000) / `probeOnStart`(true)

---

**SaaS 工作节点模式（接入我方 SaaS 控制面）**
启用：connectors、dasep‑common、dasep‑manager、dasep‑model‑proxy、dasep‑rag‑bridge、dasep‑session‑gateway、dasep‑telemetry‑monitor、dasep‑token‑meter、dasep‑event‑forward、dasep‑saas‑manager、store 下面两个存储插件
关闭：dasep‑local‑manager（web 后台由上层 SaaS 控制面提供）