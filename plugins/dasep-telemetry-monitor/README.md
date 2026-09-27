## dasep‑telemetry‑monitor 遥测监控插件

> 定位：`dasep‑telemetry‑monitor`，观测类插件，**只做旁路遥测采集，不修改业务上下文**。
> 核心目的：采集 DSH 运行时遥测事件——用户会话、prompt 输入输出、skill 调用、connector 调用、异常报错、耗时指标。

### 钩子机制（重点）
✅ 依靠 **DSH 钩子 (hook) 系统订阅事件**，不开启 HTTP 服务。

**分钩子独立监听（当前实现）**：DSH 运行时把每个钩子以**独立 cordis 事件名**抛出（如 `before_prompt`、`after_invoke_skill`、`on_error`…），插件通过 `ctx.on("before_prompt", handler)` **分别订阅每个钩子**，不再统一走单一 `dsh` 事件做 switch。

- 事件契约（含 7 个独立钩子名）定义在 `dasep-common/src/types/cordis-augment.ts`：
  - `before_prompt` / `after_prompt`：prompt 输入/输出
  - `before_invoke_skill` / `after_invoke_skill`：skill 调用前后
  - `before_invoke_connector` / `after_invoke_connector`：connector 调用前后
  - `on_error`：异常报错
- 兼容层：共享契约仍保留统一 `"dsh"` 事件作为传输层。若上游只发统一 `dsh`，由 dasep 桥（hook-router，未来置于 `dasep-manager`）负责把它**扇出**为上述独立事件，插件无需感知。

`package.json` 的 `dsh.hooks` 声明本插件关心的钩子（自描述清单），与上面一一对应。

### 最小版（已落地，仅 console 打印）
- `src/index.ts`：`apply(ctx)` 按 `SUBSCRIBED_HOOKS` **逐个注册独立监听**；每个钩子触发即打印 `[telemetry] hook=<钩子名> #<次数> ts=<ms> <payload>`，并统计各类型计数。
- 插件**纯订阅**，不重复 emit——避免与桥的扇出重复触发。
- 目的：验证插件能在 DSH 中挂载并对每个钩子分别收到回调（连通性）。
- 连通性测试（本地 DSH 模拟器）：`.workbuddy/dsh-local-sim.cjs`
  ```bash
  NODE_PATH=E:/Project/dasep/node_modules/.pnpm/cordis@3.18.1/node_modules \
    node E:/Project/dasep/.workbuddy/dsh-local-sim.cjs
  ```
  脚本模拟 dasep 运行时上下文 + hook-router 桥，分别验证「DSH 只发统一 dsh（桥扇出）」与「DSH 直发独立钩子」两种发射方式下插件均能按钩子名收到。

### 规划功能（后续阶段，非最小版）
1. 接收全系统各个插件上报遥测事件（调用耗时、错误事件、业务指标）
2. 指标聚合统计：调用次数、错误率、耗时统计
3. 遥测数据落库；对外提供指标查询接口；也可以把遥测上报上层 SaaS 平台
4. 单机模式可以关闭；SaaS 模式必用组件

> 注：独立钩子事件的**发射侧**由系统底座 `dasep-manager`（或 DSH↔dasep 桥接层）在运行时节点抛出；本插件只消费，不发射。
