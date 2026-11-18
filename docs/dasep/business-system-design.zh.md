# 业务系统 / OpenAPI / 连接器 三层设计（dasep-business）

> 状态：讨论定稿（未实现）。本文档把「本地得到 OpenAPI → 创建业务系统 → 管理用户凭据 → 本地起 MCP → 真连业务系统」整条链路的设计拍板，并明确与「全域数映」的关系。
> 设计评审结论：**无阻塞性冲突**，大部分可落在 dasep 既有骨架上；仅在实现期需确认几处 host/模块运行时边界（见 §9）。

---

## 1. 核心分层（单向依赖）

```
配置层（逻辑实体 · 无运行时进程）
──────────────────────────────────────────────────────────
① OpenAPI 契约   openapi-forge/<systemId>/<module>/  (draft.yaml / build.json / draft.json)
   · 纯 API 描述，独立生成，可多次、分模块生成
        ▲ 被「引用」（按 id/path），不嵌入
        │
② 业务系统 BusinessSystem  （配置实体 = 新表 dasep_business_system）
   · name / systemCode / instanceName / modules
   · openapiRefs[] → 指向 ①（可多个，按模块）
   · credentialRef → 密钥引用（密文在 vault，配置只放 ref）
        ▲ 被「引用」（单向）
        │
──────────────────────────────────────────────────────────
运行时层
──────────────────────────────────────────────────────────
③ 连接器 Connector  （复用 dasep_connector_instance，新增 system_id 关联）
   · source: user(本地) | cloud(SaaS)
   · config: command/args/env/cwd → 拉起 local-mcp-server
   · 引用 system_id，运行时才去读系统的 openapiRefs + credentialRef
   · state: enabled/disabled → syncMcpPatchFile
```

**依赖方向：③ → ② → ①。连接器知道它服务于哪个系统；系统不知道自己被几个连接器挂着。** 这是「解耦」成立的关键。

---

## 2. 关键决策（已拍板）

| # | 议题 | 结论 |
|---|---|---|
| 1 | 一个系统几份 OpenAPI | **可多次、分模块生成**。draft 版存本地工作目录；提交后存 `~/.dasep/...`（本地模式）或云端（daas 模式）。系统只「引用」契约，不内嵌。 |
| 2 | 一个系统几个连接器 | **不限制**，一般就一个。本地(user)+云端(cloud)可并存，共享同一份密钥。 |
| 3 | 逻辑定义 / 密钥存放 | 逻辑定义进配置/表；密钥引用也进配置，**密文只在 vault**（AES-256-GCM，机器盐）。 |
| 4 | 表的归属与命名 | 新增表**业务系统 = `dasep_business_system`**。 |
| 5 | 模块归属 | **全部归属 `dasep-modules/dasep-business`**：契约生成（openapi-forge）的配置与技能一并迁入；「全域数映」本就在此模块（biz.overview 工作区）。 |

### 2.1 draft / 提交 两段式存储（决策 1）

- **draft（工作目录）**：`openapi-forge/<systemId>/<module>/` 下 `draft.yaml` + `contract/draft.json` + `build.json` + `coverage-report.md`。用户编辑、重录、对比都在工作目录，不影响已提交版本。
- **提交（committed）**：`~/.dasep/openapi-forge/<systemId>/<module>/...`（本地模式）；daas 模式推到云端。`dasep_business_system_openapi` 表记录 `committed_path` + `status`（draft/committed/approved）。
- **联动键 = systemId + module**：重录契约不动 `dasep_business_system` 配置；系统只改 `openapiRefs` 指向新版本号。

### 2.2 密钥只在 vault（决策 3）

- 落盘：`~/.dasep/openapi-forge/secrets.json`，AES-256-GCM + `scryptSync(pepper, 机器盐)` 加密，明文不落盘（实现已落地于 `dasep-desktop/host/dasep-openapi-connector.ts`）。
- 子进程（`local-mcp-server.mjs`）**只拿到引用**（`DASEP_OAS_CRED_REF` / `DASEP_OAS_SECRETS` 路径），运行时才解密注入 `Authorization` 头。
- 凭据三形态：`basic{username,password}` / `bearer{token}` / `apikey{headerName,headerValue}`。
- `dasep_business_system.credential_ref` 只存引用 id，不存密文。

---

## 3. 与「全域数映」的关系（重要）

`dasep-modules/dasep-business` 的 `biz.overview` 工作区就是「全域数映」，**目前整页是 mock 数据**（`frontend/workspaces/overview/data/permission-catalog.ts` 自述「mock 数据（唯一真源）」）。它今天导出的：

- `SYSTEM_SEEDS`（硬编码 用友/泛微OA/飞书/钉钉/金蝶/企业微信）
- `CONNECTORS: ConnectorDescriptor[]`、`VIEWS: ViewDescriptor[]`、`OPERATIONS: OperationDescriptor[]`、`ASSETS: AuthorizationEntry[]`
- `SPECS: ResourceSpec[]` = 由 `deriveFromOpenApiDocument(fixture.openapi)` 从 mock 契约推导。

**这正是 `dasep_business_system` 要取代的对象**：

- `SYSTEM_SEEDS` 的字段（`connectorId/systemCode/systemName/instanceName/modules`）与 `ConnectorDescriptor` 完全一致 → 直接映射成 `dasep_business_system` 行。
- `SPECS` 当前来自 mock fixture → 改为读系统的 `openapiRefs` 真契约，`deriveFromOpenApiDocument` 推导。
- `VIEWS/OPERATIONS/ASSETS` 由 seeds 机械展开 → 改为由「系统 + 其连接器」查询后展开。

**用户原话的落点**：「全域数映应该通过连接器（具体系统实例关联拿数据）」。即：

- 树/表单的**结构**来自系统关联的 OpenAPI 契约（deriveFromOpenApiDocument → ResourceSpec）。
- 树/表单的**实时数据**通过连接器暴露的 MCP 工具拉取（`local-mcp-server` 把每个 op 暴露成工具，调用时真打业务系统）。
- 「全域数映」绑定到**具体系统实例（连接器）**，而非泛化的 mock。

### 3.1 本地 vs SaaS 权限差异（用户洞察）

- **SaaS 端**：多租户多用户，`ASSETS`/`AuthorizationEntry`/`dataScope`/`fieldPolicy` 那套授权层必须有（谁能看、看哪些字段、哪些数据范围）。
- **本地端**：用户即系统所有者，数据可见性 = 「连接器凭据能访问到的」。所以**本地模式不需要独立的授权叠加层**——连接器的凭据本身就是权限边界。本地「全域数映」只需展示「用户已配置的系统 + 已部署的连接器」，数据经这些连接器取回即可。
- 结论：权限叠加层（ASSETS）是 SaaS 专属；本地模式用 `credentialRef` 隐式实现权限隔离。两端共用同一套「系统/契约/连接器」骨架，仅授权求值分支不同。

---

## 4. 数据模型草图

```sql
-- ② 业务系统（逻辑实体，配置/表）
CREATE TABLE dasep_business_system (
  id              TEXT PRIMARY KEY,   -- systemId，例 'yonyou' / 'oas-yonyou'
  name            TEXT,               -- 系统显示名
  system_code     TEXT,               -- 产品线 code（对齐 ConnectorDescriptor.systemCode）
  instance_name   TEXT,               -- 实例显示名（生产/测试）
  description     TEXT,
  owner_user_id   TEXT,               -- 本地=本机用户；SaaS=租户内用户
  mode            TEXT NOT NULL DEFAULT 'local', -- 'local' | 'saas'
  modules         TEXT,               -- JSON：模块清单（moduleId/name），对齐 ConnectorDescriptor.modules
  credential_ref  TEXT,               -- 密钥引用（密文在 vault）
  source          TEXT NOT NULL DEFAULT 'user', -- 'user' | 'cloud'
  state           TEXT NOT NULL DEFAULT 'configured', -- configured(已登记未连) | connected(已部署连接器)
  created_at      TEXT, updated_at TEXT
);

-- ②→① 关联：一个系统 N 份 OpenAPI（分模块多次生成）
CREATE TABLE dasep_business_system_openapi (
  id              TEXT PRIMARY KEY,
  system_id       TEXT NOT NULL REFERENCES dasep_business_system(id),
  module_scope    TEXT,               -- 哪个模块（分模块生成）
  version         TEXT,               -- draft / v1 / v2 ...
  draft_path      TEXT,               -- 工作目录草稿 openapi-forge/<systemId>/<module>/draft.yaml
  committed_path  TEXT,               -- 提交后 ~/.dasep/... 或云端（daas）
  status          TEXT NOT NULL DEFAULT 'draft', -- 'draft' | 'committed' | 'approved'
  spec_ref        TEXT,               -- 指向实际契约（build.json 或 draft.json）
  created_at      TEXT
);

-- ③ 连接器实例（运行时绑定；复用既有 dasep_connector_instance，新增 system_id）
-- ALTER TABLE dasep_connector_instance ADD COLUMN system_id TEXT REFERENCES dasep_business_system(id);
```

说明：
- `dasep_connector_instance` **已存在**（profile/instance/store 全套），只需加 `system_id` 列建立关联，不必新表。
- `openapiRefs` 用子表 `dasep_business_system_openapi` 而不是系统表上的单字段，以支持「分模块多次生成」「多版本共存」。
- `dasep_business_system` 的字段刻意对齐 `ConnectorDescriptor`，使「全域数映」的 `CONNECTORS` 可从「查表」平滑替换「读 mock」。

---

## 5. 模块归属与迁移计划（决策 5）

全部归属 **`dasep-modules/dasep-business`**：

| 资产 | 现状位置 | 迁入位置 |
|---|---|---|
| openapi-forge 工具（探针/录制/编译/部署） | `dasep-desktop/host/dasep-openapi-forge-tools.ts` + `dasep-openapi-connector.ts` | `dasep-business/backend/src/`（用 `ctx.tools.register`，该模块已注册 4 个平台工具，有先例） |
| 契约落盘逻辑 | `dasep-desktop/tools/openapi-forge/contract.ts` | `dasep-business/backend/src/forge/` |
| 本地 MCP server（零依赖子进程） | `dasep-desktop/tools/openapi-forge/local-mcp-server.mjs` | `dasep-business/`（assets 或 scripts，保持可被连接器 config.command 直接拉起） |
| 技能 SKILL.md | `dasep-desktop/assets/openapi-forge/SKILL.md` | `dasep-business/skills/openapi-forge/SKILL.md`（dasep-employee/video-hub 已有 `skills/` 先例） |
| skill-pack.json 注册 | `dasep-desktop/assets/skill-pack.json` | 跟随技能迁移到模块技能清单 |
| 业务系统管理 RPC | 无 | `dasep-business/backend/src/` 新增 system CRUD + 密钥设置，走既有 `dasep-business` RPC 通道 |

**移除**：`scripts/dev-all.js#DASEP_HOST_PLUGINS` 里 `dasep-openapi-forge-tools` / `dasep-openapi-connector` 两条登记（改由模块 backend 的 `apply(ctx)` 注册工具）。

---

## 6. 工具面（迁移后）

openapi-forge 技能维持 11 个工具（7 契约生成（含 openapi_import_contract 导入生效） + 4 本地连接器闭环），语义不变，仅归属从 host 插件改为模块 backend 注册：

- 契约生成：`openapi_probe_source` / `openapi_record_start` / `openapi_record_stop` / `openapi_build_spec` / `openapi_coverage_report` / `openapi_write_contract`
- 业务系统 + 连接器闭环：`openapi_deploy_local_connector` / `openapi_set_local_credential` / `openapi_list_local_connectors` / `openapi_remove_local_connector`

新增（属于业务系统管理，非 openapi-forge 技能范畴）：`business_system_create/update/list/remove` + `business_system_set_credential`（密钥引用写 `dasep_business_system.credential_ref`，密文写 vault）。

---

## 7. 与既有代码/模型的映射（避免重造）

- **`ConnectorDescriptor`**（`@dasep-ai/common`，`permission-approval/asset-catalog.types.ts`）：`dasep_business_system` 字段与其一致，可直接复用类型。
- **`dasep_connector_instance` + `IConnectorStore` + `syncMcpPatchFile`**：连接器运行时绑定整套已就绪，仅需加 `system_id` 关联列。
- **`deriveFromOpenApiDocument`**（`@dasep-ai/common`）：契约 → `ResourceSpec[]`，「全域数映」的 `SPECS` 与本地 MCP 工具清单都用它，单一真源。
- **`dasep-connector-core`**：`dasep-business` 已在 `requires`/`backend.refs` 中声明 → 连接器原语可在模块 backend 复用（含 `getConnectorStore`/`syncMcpPatchFile` 等 host 内部能力，需实现期确认可达性）。
- **vault（`~/.dasep/openapi-forge/secrets.json`）**：密钥加密库已落地，密钥引用机制可直接复用。
- **模块 backend 注册工具**：`dasep-business/backend/src/index.ts` 已用 `ctx.tools.register` 注册 4 个平台表工具，证明模块内注册工具可行 → openapi-forge 工具可同法迁入。

---

## 8. 用户原问题的直接回答

> 「系统要与连接器关联把？」

**要关联，但单向**：连接器引用系统（`system_id`），系统不反向引用连接器。同一系统可挂多个连接器（本地+云端并存），系统配置与密钥独立于连接器的部署形态——换传输方式（stdio↔streamable-http）不动系统、不动密钥。解耦成立的关键即此单向依赖。

> 「用户的秘钥在系统这里设置」

对。密钥挂在 `dasep_business_system.credential_ref`（引用），密文只在 vault。连接器部署时经 env 把引用传给子进程，运行时解密。

> 「draft 在本地工作目录，提交存 .dasep 或云端」

采纳（决策 1）。系统只存 `openapiRefs`，重录契约不改系统配置。

---

## 9. 实现期待确认（非阻塞）

1. **host/模块运行时边界**：契约编译与工具注册迁到模块 backend 后，`syncMcpPatchFile` / `getConnectorStore` / 拉起 `local-mcp-server` 是否仍在同一 cordis ctx 可达。模块已 `requires: dasep-connector-core`，理论可达；最坏保留一个薄 host shim 由模块调用。需实现首步验证。
2. **`ConnectorDescriptor.source` vs 连接器实例 `source`**：`asset-catalog.types.ts:215` 的 `source: 'openapi'|'mcp'|'manual'` 是**目录描述符**来源维度，与连接器实例 `source: 'user'|'cloud'` 不是同一字段，迁移时别混。
3. **「全域数映」切换路径**：现有 `CONNECTORS/VIEWS/OPERATIONS/ASSETS` 全从 `permission-catalog.ts` mock 派生。切换为「查 `dasep_business_system` + 其连接器」需改该文件的取数入口，保持 `deriveFromOpenApiDocument` 单一真源不变。
4. **SaaS 业务系统实体**：云端业务系统实体目前仍是空壳（`dasep-desktop-api/src/connectors` 空壳 + 云端仅 `AppInstance`）。本地模式可立即落地；daas 提交/同步是后续项。

---

## 10. 术语对照

| 本文 | 代码/表 | 备注 |
|---|---|---|
| 业务系统 | `dasep_business_system` + `ConnectorDescriptor` | 逻辑实体，新表 |
| 系统关联的 OpenAPI | `dasep_business_system_openapi` | 子表，1:N，按模块 |
| 连接器 | `dasep_connector_instance`（加 `system_id`） | 运行时绑定，已存在 |
| 密钥库 | `~/.dasep/openapi-forge/secrets.json` | AES-256-GCM vault |
| 本地 MCP server | `tools/openapi-forge/local-mcp-server.mjs` | 零依赖子进程 |
| 全域数映 | `dasep-business` 的 `biz.overview` 工作区 | 消费者，当前 mock |

