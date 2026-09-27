# dasep-guardrail

**作用：安全护栏插件**
> 围绕 model-proxy 与工具调用做自动安全预检；对“危险操作”决定直接拦 / 进审批 / 放行。

## 功能清单
- prompt 注入防御
- 敏感信息脱敏（身份证/手机号/合同金额等）
- 模型输出合规审查
- 越权工具调用拦截
- 危险操作预检（与 approval-bridge 联动进审批）

## 职责
- 在 model-proxy 前后、connector 执行前挂钩子
- 暴露 checkGuardrail 服务给执行链路调用
- 不做：权限分配（由 manager 配置 + checkEntitlement 负责）

## 部署模式归属
- 本地开源模式（免费）：策略在本地后台配置
- SaaS 增值模式（收费）：由云端下发安全策略，执行在本节点

> 骨架已创建，代码待实现；具体接口与数据流见 plugins/README.md 对应条目。
