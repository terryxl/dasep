# dasep-prompt-inject

> **用户偏好注入** —— 把 `~/.dasep/storage/USER.md` 的用户画像与偏好自动加进每次大模型调用的系统提示词。
>
> - 职责分层：L3 AI 能力　目录 `dasep-plugins/ai-capability/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6、§4、§6 依赖图

## 职责

提示词个性化。只负责「把用户偏好那段文本接到 DSH 的系统提示词组装面」，不做存储、不判权、不改 DSH 源码。

## 为什么走 `ctx.systemPrompt.section()`（注入点定论）

用户偏好要**每次大模型调用都自动带上**，且**DSH 源码一律不动**。可选接缝：

| 接缝 | 判定 |
|---|---|
| `agent/pre-step`（waterfall，改 messages） | 载荷是 agent/turn，改写 messages 要绕进 DSH 会话结构；且 `dsh-compaction-basic` 等已抢占此 waterfall，多插件语义易冲突 |
| hook-router 升级成 waterfall | 它是 dasep 自建**只读广播**发射端，为注入去改造它代价大、收益低 |
| **`ctx.systemPrompt.section()`（注册段）** | **采用**。DSH 官方注册 API，每次模型 step 前的派生步骤组装系统提示词都会并入；`text` 支持同步函数每次现取，偏好更新即时生效；空段自动消失；完全不动源码、不动 hook-router |

`system-prompt/assemble` 是 DSH 专为组装提示词预留的协作式 waterfall（见 [dsh-capability.zh.md §2](../../../docs/dasep/dsh-capability.zh.md)），注入用户偏好是它的标准用法。

## 机制

```
每次模型 step 前的组装
   │
   ▼
system-prompt/assemble 瀑布（DSH）
   ├─ section('dasep:user-profile', { order, text })   ← 本插件注册
   └─ text() 每次同步求值 → ctx.dasepUserProfile.renderSync({ maxChars })
        ├─ USER.md 非空 → 返回截断后的偏好文本 → 并入系统提示词
        └─ USER.md 为空 → 返回空文本 → 段自动消失（不注入）
```

- **提取**：`UserProfileStore.renderSync()`（宿主注入 `ctx.dasepUserProfile`）——同步读 USER.md、按上限截断，不落盘。
- **每次现取**：`text` 是同步函数，每次组装都重新读——用户改了偏好，下一次请求即生效，无需重启、无需再动 DSH。
- **不碰 DSH 凭据/设置**：偏好是系统提示词文本，与模型路由、Key 完全无关。

## 配置

优先级：**插件 config > app.json `userProfile` 段 > 默认**。四个字段与 `userProfile` 节点同义（见 `dasep-common normalizeUserProfileConfig`）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | **启动级总开关**。设 `false` 时宿主**启动不装配**用户画像存储（`ctx.dasepUserProfile` 不注入），整个用户偏好系统禁用；与 `injectPrompt` 不同（后者只关注入，存储仍可写） |
| `injectPrompt` | `true` | 关闭后偏好仍可读写，只是不进 prompt |
| `promptOrder` | `100` | 段在系统提示词中的排序位（越小越靠前） |
| `maxChars` | `1375` | 注入文本字符上限，超出截断（截断不落盘） |

`config/app.json` 示例：

```jsonc
{
  "userProfile": {
    "enabled": true,
    "maxChars": 1375,
    "injectPrompt": true,
    "promptOrder": 100
  }
}
```

## 判空降级

- 未挂 DSH（无 `ctx.systemPrompt`）→ 记 warn 跳过注入，不崩；
- 宿主未装配 `ctx.dasepUserProfile` → 记 warn 跳过注入，不崩；
- 配置读不出 → 回落默认，注入照常。

## 实现文件

- `src/index.ts` —— `apply`：读配置 → 判空 → `ctx.systemPrompt.section()` 注册段；`onStop` 注销。

## 明确不做

- 不存取 USER.md（读写归 `dasep-storage` 的 `UserProfileStore`，宿主注入）
- 不改 DSH 源码、不碰 hook-router
- 不判权限、不做隐私过滤（偏好文本原样给模型，用户自己写的）
