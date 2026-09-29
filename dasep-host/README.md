# host — 宿主装配层

> **桌面版启动路径上的胶水层**（非插件层）。把「已写好的模型 / 授权 / 遥测链路 +
> `dasep-manager` 门面」真正接通：那些只有类型、没有生产者的 ctx 服务在这里装配注入，
> 打开 / 登录后的初始化编排在这里收口。

## 为什么是独立目录而不是插件

插件架构约束「插件唯一可依赖 `dasep-common`，不得 import `dasep-storage`」（`docs/dasep/PLUGIN.zh.md §3.2`）。
但 `secrets` / `config` / 授权快照 store 的实例只能由 `dasep-storage` 的工厂创建，所以装配
必须放在**插件之外**——这里可自由 import `dasep-storage` 与各插件，是桌面版启动路径上的胶水层。

## 职责

- **`bootstrap.ts` · `bootstrapDasepContext(ctx, opts)`**：注入 ctx 服务
  - `ctx.dasepSecrets` ← `createMemorySecretStore()`（云端统管 Key 真值，仅内存零落盘）
  - `ctx.dasepConfig` ← `createConfigStore({ configDir })`（全局覆写配置，app section）
  - `ctx.dasepAuthorizationSnapshot` ← `createAuthorizationSnapshotStore({ storageDir })`（授权清单离线快照）
  - `ctx.dasepPluginAdmin` ← 调用方传入（cordis runtime 能力）
  - **`ctx.dasepVectors`** ← `opts.vectors`（传 `true` 用默认，或传 `CreateDasepVectorsConfig` 覆盖）
    调 `createDasepVectors`：
    - 本地句柄读 `config/app.json` vector 段；**active 与否由 embedding 源决定**——`detectEmbeddingSource`
      读 `embedding.external`（配了非空 baseUrl → external，**本机优先**，SaaS 用户也可本机配外置接口）或
      `saas.baseUrl`（非空 → cloud 企业 embedding），都没有 → 本地 `InactiveVectorStore`
      （单机缺省不装库，安静降级、reason 显式声明）
    - 云端连 SaaS 向量接口或 `InactiveVectorStore` 空句柄（= 商户级共享，未接 SaaS 时 active:false）
    - 合并召回在 `ctx.dasepVectors.query`；`opts.vectors.embedding` 可显式覆盖
    - 返回的 `BootstrapResult` 供宿主登记，退出时 `vectors.close()`
  - 幂等：已注入的不重复覆盖；不传对应项则不注入（单机精简）
- **`init.ts` · `initSession(ctx)`**：打开 / 登录后的初始化编排（收口到一处）
  1. 模型配置 `refreshModelConfig(ctx)`（有 `ctx.dasepModelSdk` 走云端拉取，单机 skip）
  2. 授权清单 `ctx.dasepRbac.refresh()`（有 rbac 刷授权，单机 skip）
  3. 遥测就绪标记
  - 单步失败记入 `errors` 不阻断其它步骤；返回 `InitSessionResult` 供宿主登记/展示
- **`loader.ts` · `loadPlugins(ctx, opts)`**：`dasep.patch.yml` 插件加载器
  - `parsePluginManifest(text)`：mini 解析（零依赖，patch 格式固定）→ 36 个 `{id, name}`
  - `resolvePluginEntry(root, name)`：dist 优先（`<name>/dist/index.js`，build 产物）、src 回退（`<name>/src/index.ts`，开发源）
  - `loadPlugins`：逐插件动态 import → `ctx.plugin(mod, config)` 挂载 → 结果收集；单插件失败不中断
  - **激活边界**：只挂载不激活——`ctx.plugin()` 后 `apply` 立即执行，但 `onStart`（ready）
    触发依赖宿主按 cordis Registry / DSH Loader 流程**激活插件 scope**（最小 `new Context()`
    无激活流程，插件 scope 的 ready 监听不触发）。DSH 环境由 DSH 的 Loader 激活；
    单机宿主可用同款机制

## 数据所有权

不持有数据：只装配实例到 ctx 并暴露编排，实例的落盘/清理归 `dasep-storage` 与调用方。

## 明确不做

- ❌ 不创建 `dasepVectors`（向量装配需向量库创建 + embedding，另作一期）
- ❌ 不做插件加载器（读 `dasep.patch.yml` 挂 cordis，另作一期）
- ❌ 不做登录 / 认证本身（只编排登录**之后**要拉的初始化）

## 用法

```ts
import { bootstrapDasepContext, initSession } from '../dasep-host/index.ts'

// 桌面版启动（装配 ctx 服务）
bootstrapDasepContext(ctx, {
  secrets: true,
  configDir: '<~/.dasep/config 或仓库 config>',
  authorizationSnapshotDir: '<~/.dasep/storage>',
  pluginAdmin, // cordis runtime 提供
})

// 打开 / 登录后（收口初始化）
const result = await initSession(ctx)
if (result.errors.length) { /* 提示用户哪些初始化未完成 */ }
```

## 测试

`tests/host.test.ts` 11/11：bootstrap 各服务注入 + 幂等 + 不注入分支；initSession 单机 skip /
云端刷新 / 单步失败不阻断。
