# dasep-billion-context

每轮对话 Token 压缩装配器：把社区插件 [billion-context](https://github.com/ranxianglei/billion-context)（MIT）的 DSH 原生模块装配进 dasep 的 DSH 运行时。

## 职责

- **每轮压缩，主要目的是省 token**：bili-native 自拉起本地 ACP（Active Context Pruning）压缩代理，拦截每一轮模型请求（消息历史 + 工具返回结果），压缩后转发上游模型；不是"长会话才触发"的水位式压缩，会话短同样生效（宣称省约 5× token，100K 窗口可跑超长会话）。
- **注册 4 个工具**：`compress` / `decompress` / `search_context` / `acp_status`，agent 可主动压缩 / 召回 / 检索 / 查看状态；另注册 `/acp` 与 `/acp-cache` 命令。
- **接管原生压缩**：bili-compaction-gate 通过 cordis `internal/config` 钩子把 DSH 原生 `compaction-basic` / `command-compact` 置为 disabled（递归覆盖自定义 preset）；bili 失效（代理挂掉 / 被 kill）时自动回落原生压缩，不阻塞会话创建。

## 装配方式

- 插件 apply 时经结构化断言取 `ctx.root`（cordis 根上下文），**直接调用** bili 两模块的 `apply(rootCtx)`，与 bili 官方 profile `- insert:` 语义一致——tools / commands / webServer 注册面对 agent 与命令系统全局可见。
- 依赖 `billion-context@0.1.209`（含代理 bin，解压约 46MB；运行时依赖 zod / mysql2 可选）。

## 配置（cordis.yml）

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 二级开关；`false` 不装配，维持 dasep 现有压缩行为 |
| `mode` | `spawn` | `spawn` = bili-native 自拉起本地代理（零配置）；`attach` = 复用既有代理 |
| `proxy_origin` | `""` | `attach` 模式下的既有代理地址（如 `http://127.0.0.1:8331`） |

## 开关（一级）

`dasep.patch.yml` 中本插件条目是否被注释：

```yaml
# ── AI 能力 ──
- insert:
    # - id: dasep-billion-context
    #   name: './dasep-plugins/ai-capability/dasep-billion-context'
```

注释 = 完全不加载（loader 不 import，compaction 维持 dasep 现状）；取消注释 = 启动即装配 bili。

## 覆盖范围

装配发生在 DSH 进程内，主程序新建任务对话、数字员工单聊、群聊的模型流量统一经过 bili 代理，前端零改动。

## 明确不做

- 不做长会话水位摘要（那是 DSH 原生 compaction-basic 的职责，已被 gate 禁用兜底）。
- 不改 Chat.tsx / 数字员工前端（如需展示 `/acp` 状态，另行做 UI 面板）。
- 不管理 bili 代理的外部存储（MySQL 可选，默认零配置本地可用）。

## 风险与注意事项

1. **第三方代码信任**：bili 会拦截全部模型流量（MIT，社区插件），安装即运行第三方代码——内置前建议做一轮源码审查。
2. **版本兼容**：bili 启动时会检测 `@deepseek-ai/dsh` 版本；dasep 当前 vendor 为 `0.1.7-rc.2`，需真机冒烟验证代理 spawn 与 fetch 拦截。
3. **打包体积**：billion-context 解压约 46MB，确认分发时带上其 `dist/`（含代理入口 `dist/index.js`）。
4. **代理进程生命周期**：bili spawn 的代理进程随 DSH 进程退出清理；若发现残留进程需在宿主侧补 onStop 清理。

## 数据所有权

- bili 代理的压缩状态（ACP 会话、原始内容外部存储）归 bili 自身管理；dasep 不落库、不持久化。
- 本插件仅做装配与开关控制，不感知会话内容。
