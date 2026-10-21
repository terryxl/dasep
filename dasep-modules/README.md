# DASEP 功能模块插件索引

> 功能模块插件 = 前端页面 bundle + 后端能力引用，前后端一体化。
> 规范见 [`module-plugin-spec.zh.md`](./module-plugin-spec.zh.md)；能力插件体系见 [`plugin.zh.md`](./plugin.zh.md)。

## 模块清单（6 个）

| 模块 id | 名称 | 前端页面 | 后端能力 | 打包预设 |
|---|---|---|---|---|
| `dasep-knowledge` | 资料库 | kb.search | knowledge-ingest / rag-bridge / store-vector / doc-pipeline | 制造/办公开，电商/门店可关 |
| `dasep-automation` | 自动化 | auto.editor | workflow / session / notify | 各行业默认开 |
| `dasep-workflow` | 工作流编排 | wf.editor | session / connector-core | 各行业默认开 |
| `dasep-authority` | 我的授权 | auth.page | rbac（裁决在内核） | 默认开 |
| `dasep-business` | 企业业务 | biz.{overview,approval,form-assist,risk-control,pre-audit,process} | connector-core / session / approval / channel | 制造业开；子能力可再裁 |
| `video-hub` | 内容素材库 | hub.{materials,jobs} | Python sidecar（采集链，源自 hot-prompt） | 默认关，按需启用 |

## 目录约定

```
dasep-modules/<module-id>/
├─ plugin.manifest.yml   前后端一体化清单
├─ README.md             职责 / 子能力 / 依赖 / 不做 / 打包预设
├─ frontend/             前端 bundle（builtin，随主应用构建期编译，不进 pack）
│   ├─ index.ts          defineBundle({ id: "<ns>.<moduleId>", ... })
│   ├─ workspaces/       页面组件
│   └─ views/            导航 / 菜单
└─ backend/              装配入口（引用能力插件 refs / 或 Python sidecar）
```

> **命名**：核心模块 `dasep-<domain>`（bundle id `dasep.<moduleId>`）；**非核心独立模块**（外围能力，如 `video-hub`）允许不带 dasep 前缀，bundle id 相应为 `<ns>.<moduleId>`（如 `video.hub`）。
```

## 打包引用

行业包通过 `pack.yml → plugins.ref` 引用这些模块（官方信任链，跳过下载/签名/扫描），`presets` 决定开不开；不需要的行业**构建期裁剪**。

> 迁移：`dasep-desktop/src/pages/{reflect,automation,library}` 等页面组件将迁入对应模块 `frontend/workspaces/`，desktop 只留壳。
