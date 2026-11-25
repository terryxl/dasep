# 业务审批策略配置化（`config/business-approval.json`）：调研 × 设计 × 落地优先级

> 状态：**P0-1 / P0-2 / P0-3 / P0-4 / P1-2 / P1-3 / P1-4 / P2-1 / P2-3 / P2-4（收敛口径）均已落地**（配置模板 + 加载器 + 编译器 + 四源合一 + 前端审批闭环 + 风险等级动态化 + 授权覆盖可配 + 审核人可配与按人过滤 + 目录/策略热刷新 + local/saas conformance + 四处审批入口口径统一 + 规则只读可视化）；
> 下一步：P2-2（`submit` / 发起业务审批：跨包放宽 `CapabilityKind`，且"如何识别发起审批端点"口径未定 ⇒ 暂缓）、P3 剩余（配置校验提示、多级审核人 / 转交 / 升级链）
> 相关：`config/permission-matrix.json`（系统轴）、`docs/dasep/business-approval.zh.md`、
> `docs/dasep/business-approval-rollout.zh.md`、`docs/dasep/unified-permission-rbac.zh.md` §6.4

## 〇、一句话结论

本地单机与 SaaS 的**判定链路已经是同一条**（`judgeTableWrite` → `decideToolExecution` → 建单 →
`executeLocal`），缺的只是**策略数据的来源**：现在有四处写死且互相不一致的输入。把「哪些动作要审、
谁来审、风险几级」收进 `config/business-approval.json`（形状仍能编译成 `ApprovalPolicyDto`），
本地与云端就只剩「读哪里」的差别；本地额外只改一件事：**审核人解析到本人**（仍建单、仍在审批中心批）。

## 一、现状：四处策略真源，且已经漂移

| # | 位置 | 写死内容 | 消费方 |
|---|---|---|---|
| S1 | ~~`dasep-modules/dasep-business/backend/src/data/approval-policy.ts`~~ **已删除（P0-3）** | 规则集 r1/r2/r3/r5/r6/r7/r8/r9/r10、审核人 `role:finance-manager` / `role:admin`、身份 `merchant-demo` / `dept-finance` / `user-chenwei` / `陈伟` / `finance-operator`、`policy-rev-2026-10-17-01`、`defaultAction: pass`（**现存于 `backend/tests/fixtures/approval-policy.fixture.ts`，仅测试用**） | 原 backend `index.ts:125` + `approval/register.ts:44`；现全部改取 `businessApprovalPolicy()` |
| S2 | ~~`dasep-desktop/data/asset-auth.mock.ts` 的 `MOCK_APPROVAL_POLICY` / `MOCK_SCOPE`~~ **已删除（P0-3）** | 另一套 `MOCK_APPROVAL_POLICY`：仅一条 L4 `create/update/delete → approve`，审核人 `role:admin`，身份 `mock-merchant` / `mock-user` | DSH 闸门 `dasep-skill-guard`；现 `asset-auth-store.ts#buildGateSnapshot()` 现取 `businessApprovalPolicy()` |
| S3 | ~~目录侧 verb/risk 两处各写一套~~ **已合流（P1-2）** | 原 `business-catalog.ts:136-160` 写类一律 `risk='high'`、`forge-operation-catalog.ts` 按 `defaultRiskOf(kind)` 猜；现两侧 + MCP 出口都走 `dasep-common#resolveOperationRisk`（契约 → 配置 → 内置），见 §十一 | backend 判定 / DSH 闸门 / MCP `tools/list`：同一 toolId 风险一致 |
| S4 | `dasep-plugins/connectors/dasep-connector-core/cordis.yml:45-48` | `audit_action_default: approve`（"未声明审核动作时的建议动作"） | **无消费点**：`auditAction` 只出现在 `docs/dasep/plugin.zh.md:444` |

后果（都是已经存在、不是假设）：

1. **同一动作两个裁决**。模型调 `openapi_..._company_delete`，DSH 闸门按 S2 判（admin 审），backend 按 S1 判（finance-manager 审）；建单身份 `merchant-demo/陈伟` 与 `mock-merchant/mock-user` 也不一致。
2. **本地建单了但没人能批**。`dispatch.ts:158-166` 起本地也走完整判定与建单，但前端 `frontend/workspaces/business-system/BusinessSystemSettings.tsx:37` 是 `{ id: "approval", saasOnly: true }`，本地根本不渲染该页；首页「审批中心」块读的是 mock（`blocks/approval-center/approval.data.ts`）。用户只会看到"已提交审核（单号 AP-…）"然后永久卡住。
3. **风险等级漂移**导致规则命中不同。backend 把 `create` 记为 `high` ⇒ 本地低风险新增永远命中 r5，`r10`（本人确认）形同虚设。
4. **`x-risk-level` 全链未用**：`normalize.ts:259` 写了契约侧风险，但两处目录推导都没读它。

不变的部分（**不要动**）：

- `dasep-common/src/permission-approval/approval-policy.dto.ts`：`ApprovalPolicyDto = PermissionScope + RevisionStamp + rules[] + defaultAction + notify`；`defaultAction` 禁 `approve`。
- `approval-policy.types.ts`：L1–L4 × 五动作 + `ApproverSpec`；"更严者胜"由云端收敛，客户端只短路匹配。
- 判定链与取数口：`table-query.ts:794-851`、`execution-eval.ts:156-167`、`dispatch.ts:127-412`、
  `permission-snapshot.ts`（"接云端只改 `businessDecisionData()` 的数据源"）、
  `dasep-core/src/approval/provider.ts` 的 `ApprovalDataSourceProvider`。
- 文档已拍过的方向：`business-approval-rollout.zh.md` §四「策略真源」——一期读本地文件、形状照
  `approvalPolicy()` 的契约、接云只改"读哪里"。

## 二、为什么必须是独立文件，不能并进 `permission-matrix.json`

- `config/README.md:26` 写明该文件"只控制本地沙箱权限"；
- `dasep-common/.../business-tools.ts:1-36` 与 `dasep-skill-guard/src/sections/guards.ts:28-38` 明令
  业务表工具**不进**权限矩阵，闸门碰见 `isBusinessTableTool` 直接跳过矩阵走业务审批门；
- 两条轴词表不同（`allow/ask/deny/hide/sandbox` vs `pass/approve/redact/limit/block` + `unauthorized`）。

⇒ 并入矩阵会立刻制造第二真源。**独立文件 `config/business-approval.json`**（B 类本地默认值，
用户可手改；云端下发仍属 A 类、不落本地）。

## 三、配置设计

### 3.1 文件与形状

运行时路径 `getConfigRoot()/business-approval.json`；仓库模板 `config/business-approval.json`。
结构是「能编译成 `ApprovalPolicyDto` 的源」，不是另一种协议：

| 段 | 作用 |
|---|---|
| `version` | 结构版本（加载器据此拒绝未知版本，降级） |
| `identity` | `merchantId / userId / userName / departmentId / departmentPath / roles` —— 建单身份（`dispatch.ts:295-308` 用的就是这份 `policy`）。字段名与 `PermissionScope` 一致，`tenantId` 仅作旧写法容错 |
| `approvers` | 具名 `ApproverSpec`（`resolve/fallback/escalate/timeout/onTimeout`），`defaults` / `rules` 按名字引用 |
| `defaults` | **按 `OperationVerb`** 配默认：`decision`（`pass`/`approve`/`block`）+ `approver` + `risk`（**仅标注**该 verb 的期望风险等级，将来喂 `OperationDescriptor.risk`；**不参与规则匹配**，要按风险细分请写 `rules`） |
| `rules` | 可选覆盖，`ApprovalRule` 同形（L1 连接器 / L2 action / L3 params / L4 verb+risk），`approver` 允许写名字 |
| `fallback.unlistedWriteLike` | `defaults` 未列到的写类动词兜底（默认 `approve`，fail-safe） |
| `notify` | 通知渠道与提醒间隔 |

**为什么按 `verb` 而不是按 `toolId`**：平台 5 个工具（`dasep_table_update/delete/create` …）的
toolId 由 `args.table` 决定（`business-tools.ts:39-59`），写死 toolId 覆盖不到它们；L4 的 `verb`
本来就是"审批策略怎么写"的键（`asset-catalog.types.ts:71-88`）。

### 3.2 编译

`compileApprovalPolicy(config, catalog) → ApprovalPolicyDto`：

1. `identity` + `revision`（取目录 `revision`）/ `policyRevision`（`local-policy-<mtime>` 或配置里显式值）→ 信封头；
2. `rules` 原样置前（顺序即短路顺序，更严的更具体在前）；
3. `defaults` 逐 verb 展开为 L4 规则（`verb: [k]`，`approver` 名字→spec），`pass` 的不生成规则；
   **`defaults.<verb>.risk` 只作标注、不进 `match`**（见「P0-3 落地记录」里的踩坑）；
4. `fallback.unlistedWriteLike` 生成最后一条兜底 L4（覆盖 `create/update/delete/export/exec/approve` 中未配置者；**`import` 不是独立 verb，按 `create` 处理**）；
5. `defaultAction: "pass"`（匹配"未命中 = 只读/低风险"，写类已被第 3/4 条兜住）。

### 3.3 加载与热更

新增 `dasep-common/src/permission-approval/business-approval-config.ts`，照
`sandbox-policy/permission-matrix.ts:53-78` 的写法：

- `statSync` 按 mtime 缓存 ⇒ 用户手改**立即生效**，不必重启；
- 任何异常（缺文件 / 坏 JSON / 结构不符 / 未知 `version`）⇒ **降级到内置最小默认**（只含
  "写类 → approve、只读 → pass"）并 warn，**绝不抛**；
- 降级表只保现状行为，不是完整副本（避免两处漂移）。

### 3.4 合并优先级（一次定死）

```
内置最小默认  <  config/business-approval.json  <  云端下发（saas）
```

- 云端一旦拿到策略 ⇒ **整包替换**，不与本地文件拼接（拼接必然两套账）；
- 本地文件只在 `local` 生效；`saas` 下仅在"云端拉取失败 + 用户显式开启降级"时作为 fallback，
  否则 fail-closed；
- 覆盖发生时留一条日志（谁覆盖了谁、两个 `policyRevision`）。

### 3.5 拷贝链路（当前的坑）

`config/` **不是**"全部自动拷到 `~/.dasep/config`"：

- `scripts/dev-all.js:675-751` 是**白名单** `seed()`（`app.json` / `permission-matrix.json` /
  `tool-intent.json` / `business-approval.json` / `plugins/*` / `market/*`）；
- `dasep-storage` 的 `ensureConfigFiles()` 只管 `app.json`；
- 安装器尚未落地（`CHECKLIST.md:61`）。

本轮已登记：`dev-all.js` 的 `seed('business-approval.json')`（**合并播种**——升级补进新 verb / 新键，
用户改过的 `decision` / `approver` / `rules` 保留；策略丢键等于放宽，所以不能用 `seedOnce`）+ `config/README.md` 增行。

**库侧与安装器刻意不播种**，理由：加载器有内置降级（写类仍建单），文件缺失**不改变任何现有行为**；
只有"让用户改完整策略"才需要装机拷贝，那一步随安装器落地一起补（届时把仓库模板整份拷入，
仍用 `mergeConfigDefaults`）。这样避免在 storage 里再存一份模板造成两处漂移。

## 四、本地口径：同一套规则，审核人是本人

用户口径（本轮确认）：**审核规则与云端完全一致，只是"自己审自己"**。

这带来一个必须写死的技术分叉：

| 配置写法 | 实际行为 | 能不能用 |
|---|---|---|
| `approver.resolve: "user:self"` | `self-confirm.ts:69` 命中 ⇒ **同一轮弹确认条、不建单**；且 `update/delete` 被 `FORCED_APPROVE_VERBS`（`self-confirm.ts:39`）强制回落到审批单 | ❌ 与"流程一致"矛盾；create 会绕过单据 |
| `approver.resolve: "user:current"`（新约定 `LOCAL_SELF_APPROVER`） | 照常建单 → 审批中心「待我审批」→ 通过 → `executeLocal` 自动执行；只是审核人解析成发起人本人 | ✅ 本地默认 |

> 已由 `tests/business-approval-config.test.ts` §3 反向钉住：即使有人把 `update` 写成 `user:self`，
> 也仍被强制回落到审批单；对照 `create` 才会走同轮确认。

落地要点：

- `user:current` 是**约定值**（与 `self-confirm.ts:36` 的 `SELF_CONFIRM_APPROVER` 平级、语义不同），
  在 `dasep-common` 常量里登记，避免各处手写字符串；
- 审批人解析本来就没实现（`approval-task-builder.ts:195` 只是把 `spec.resolve` 原样放进
  `approver.resolved`），所以本地只需在**审批清单**侧认它：`business/approvalList` 的
  `scope=pending` 把 `user:current` 视为"待我审批"；单机单用户下等同于"全部 pending 单"；
- ⚠️ 别指望"本人"这条规则自动生效：`dispatch` 建单不校验审核人，**能不能批完全取决于前端那个
  被 `saasOnly` 藏起来的页面**（见 P0-1）。

## 五、「发起业务审批」是两个概念，别混

| | 是什么 | 谁执行 | 与我们的关系 |
|---|---|---|---|
| **业务审批**（业务系统的审批流） | 在 ERP/OA 里"提交一张单子走它的审批流" | **上游业务系统** | 对我们只是一个普通业务动作（`submit`），**也要过我们这道权限审批**，然后由上游去跑它的流 |
| **权限审批**（本方案） | 我们的闸门判"这个动作要不要人点头" | 本地 `dispatch` + 审批中心 / SaaS 云端 | 本方案的唯一对象 |

所以「发起业务审批」= **被审批的业务动作**，不是"审批"本身。两点含义：

1. **能力词表要扩**：`CapabilityKind` 现为 `list/get/create/update/delete/export/import`
   （`resource.types.ts:93-107`），没有 `submit`；`OperationVerb` 有 `approve`/`exec` 但
   "**无表单闸门**"（`asset-catalog.types.ts:81-99`）。契约里的 `submit` 类接口今天只能被
   当成 `create`（`WRITE_HINTS.create` 含 `submit`）或直接不进树。
   ⇒ 新增 `submit` capability，映射 verb `exec`、`writeLike = true`、默认 `approve`。
2. **不做的部分**：不实现上游审批流的建模/回调/状态机；它属于业务系统本身。我们只负责
   "发起"这一下的授权 + 审批 + 执行 + 审计。
3. 本轮范围：**先不做**（现在只有删/改/建这类行级写操作要审），但配置里把 `exec` 的默认位
   （`defaults.exec`）先留好，新增 capability 时不必再改策略形状。

## 六、落地优先级

### P0（不修，配置化没有意义）

| 序 | 事项 | 改动点 | 验收 |
|---|---|---|---|
| **P0-1** | **本地审批闭环**：审批页两模式都渲染 ✔；「待我审批」认 `user:current`（`listPending()` 本就不按审核人过滤，天然可见）✔；首页审批中心接真 RPC ✔（`blocks/approval-center` 重写为真票据 + 注册项打开） | `BusinessSystemSettings.tsx`（去 `saasOnly`）、`workspaces/approval/settings.tsx`（注释）、`blocks/approval-center/*`（真数据 + 裁决）、`frontend/index.ts`（`registerHomeBlock` 打开） | 本地删一行 → 建单 → 首页/审批页点同意 → `executeLocal` 真改上游；驳回 → 不执行；刷新后单据状态一致 |
| **P0-2** | **配置文件 + 加载器 + 拷贝登记**（内容 = 现有默认值，**行为零变化**）✔ 已落地 | `config/business-approval.json`、`dasep-common/src/permission-approval/business-approval-config.ts`、`dev-all.js` 的 `seed`、`config/README.md` 增行 | 改文件下一次判定即生效；坏 JSON / 未知 version 降级不抛；`tests/business-approval-config.test.ts` 19 条全绿 |
| **P0-3** | **四源合一**：`APPROVAL_POLICY` 与 `MOCK_APPROVAL_POLICY` 都改为读同一加载器（旧常量删掉，只剩测试夹具）✔ 已落地 | `backend/index.ts`、`approval/register.ts`、`business-approval-data.ts`、`table-query.ts`、`desktop/host/asset-auth-store.ts`、旧文件删除、6 个测试换源 | 同一 toolId 在 DSH 闸门与 backend 得到**同一** `verdict + matchedRule`；后端 162 条全绿 |
| **P0-4** | **身份去演示化**（`merchant-demo` / `陈伟` / `dept-finance`）✔ 随 P0-3 生效 | `identity` 段提供，默认 `local / local-user` / 本机用户 | 新单 `tenantId/userId/departmentId` 来自配置；改配置即改单身份 |

### P1（「动态」真正成立）

| 序 | 事项 | 要点 | 验收 |
|---|---|---|---|
| **P1-1** | `defaults` 编译成 `ApprovalPolicyDto` | verb 维度 + 写类兜底；`rules` 置前短路 | 删掉配置里某 verb 的 `approve` ⇒ 行为立刻回落兜底 `approve`（不静默放行） |
| **P1-2** ✔ | **verb/risk 动态化，修掉 S3 漂移** | 两侧目录共用一个 resolver（`dasep-common/src/permission-approval/risk-level.ts#resolveOperationRisk`）：契约 `x-risk-level`（**代码词表是 `read / write / danger`** → `low / medium / high`，文档那套 `normal` 只是别名）→ `defaults.<verb>.risk` → 内置兜底；后端从契约读、桌面从部署清单里运输过来的 `StoredOp.risk` 读 | 同一 toolId 两处 `risk` 相同；`create`/`update` 不再恒 `high`（= `medium`），`delete` 仍 `high`；`writeLike` 与 `risk` 解耦（低风险写操作照样建单） |
| **P1-3** ✔ | 授权清单可配 | `reflect-catalog.ts` 的"登记即 allow"改为读 `authorization` 段（`tools` > `capabilities` > 系统默认 > 全局默认）；桌面 `listForgeAuthorizationEntries` 调同一个 `assetEffectOf` | 关掉某系统 `delete` ⇒ 该表删除直接 `unauthorized`/`deny`、**连审批单都不建**（fail-closed） |
| **P1-4** ✔ | 审核人可配 & `user:current` 落地 | `approvers` 段；`matchesApprover` 过滤「待我审批」+ 裁决人校验（`currentApprovalScope()`） | 把 `self.resolve` 改成 `role:admin` ⇒ 建单审核人、清单归属、谁能点同意三处一起变（本地仍是同一人可见） |

### P2（契约一致性与体验）

| 序 | 事项 | 要点 |
|---|---|---|
| **P2-1** | **录制 → 目录/策略热刷新** ✔ 已落地（见 §十四） | 提交契约 / 部署或移除连接器后**不重启**即生效：`catalog-refresh.ts#refreshBusinessCatalog()` 重算目录 state + 审批中枢注册 + 模块审批注册，`policy` 由 `businessApprovalPolicy({ revision })` 现场编译，与目录**同 revision** |
| **P2-2** | **`submit` 能力（发起业务审批）** | `CapabilityKind += submit`、verb `exec`、`writeLike=true`、默认 `approve`；契约编译侧识别 `submit`（现在在 `WRITE_HINTS.create` 里）；**只做"发起"这一下的授权+审批+执行** |
| **P2-3** | **一致性 conformance 测试** ✔ 已落地（见 §十五） | 同一目录 + 同一策略，`local`（文件源）与 `saas`（下发源）下 `decideToolExecution` / `judgeTableWrite` 结果完全相同（含 `revision / policyRevision / matchedRule`） |
| **P2-4** | 审批页体验 ✔ 已收敛（见 §十六） | 设置页只做「规则只读说明 + 我的待办」，全量工作台交给审批中心页；四处入口"谁能批"统一由 Host 通用通道校验 |

### P3

- 云端下发优先 + `revision` 热更新 + 覆盖日志（含"本地文件被云端覆盖"留痕）。
- 配置的**只读**可视化查看与校验（用户手改 JSON 出错是必然的）。
- 多级审核人 / 转交 / 升级链（依赖主体层级，本地没有，别提前做）。

## 七、明确不做 / 风险

| # | 不做 / 风险 | 对策 |
|---|---|---|
| R1 | 把业务轴写进 `permission-matrix.json` | 独立文件（§二） |
| R2 | 云端与本地策略**拼接** | 整包替换（§3.4） |
| R3 | 改 `ApprovalPolicyDto` 的 wire 形状 | 只新增"源格式"，不改下发契约 |
| R4 | 用 `audit_action_default` 当开关 | 该字段无消费点，别当现成能力 |
| R5 | 把本地"自己审自己"写成 `user:self` | 用 `user:current`，否则 create 走同轮确认、删改被强制回单，行为不一致 |
| R6 | 以为 `config/` 会自动全量拷贝 | 三处白名单都要登记（§3.5） |
| R7 | 用配置文件给 SaaS 定性 | `saas` 下本地文件不参评（除显式降级） |

## 八、施工顺序（建议一次 PR 一件事）

1. ✔ **P0-2** 配置文件 + 加载器 + 编译器 + dev 播种（纯新增，**未接入任何判定链**，行为零变化）；
2. ✔ **P0-3 + P0-4** 四源合一 + 身份去 demo（旧常量删除，生产只剩 `businessApprovalPolicy()`）；
3. ✔ **P0-1** 前端闭环（"建单后能批"这条死链已通：审批页两模式都渲染 + 首页块读真单）；
5. P1-1 → P1-2 → P1-3 → P1-4（每步都能独立验收、独立回滚）；
6. P2-1 / P2-3（一致性测试先立起来，再接云端）；P2-2 `submit` 另开一支。

## 九、已交付的 API（P0-2 / P0-3）

`@dasep-ai/common`（`./permission-approval` 导出）：

| 导出 | 用途 |
|---|---|
| `BUSINESS_APPROVAL_FILE` / `businessApprovalConfigPath()` | 文件名常量 / 绝对路径（`~/.dasep/config/business-approval.json`） |
| `LOCAL_SELF_APPROVER`（`'user:current'`） | 本地"本人审核"约定值（**不要**用 `user:self`） |
| `loadBusinessApprovalConfig({ file?, refresh? })` | 读文件（mtime 缓存、永不抛、坏结构降级） |
| `normalizeBusinessApprovalConfig(raw)` | 纯函数归一化（`null` = 结构不符） |
| `builtinBusinessApprovalConfig()` | 内置降级表（**不是**模板副本，只保现状行为） |
| `compileApprovalPolicy(config, { revision?, policyRevision?, fetchedAt? })` | 编译成 `ApprovalPolicyDto`（与云端同形） |
| `businessApprovalPolicy({ file?, revision?, ... })` | **一步取用** = load + compile，P0-3 的唯一调用点 |
| `resetBusinessApprovalConfigCache()` | 测试 / 热重载清缓存 |

backend 侧（`dasep-business/backend/src/business-approval-data.ts`）新增：

| 导出 | 用途 |
|---|---|
| `resolveEffectivePolicy(injected?)` | **策略取数唯一口径**：`isSaasDeployment()` 真 ⇒ 用下发的那份；假 ⇒ `businessApprovalPolicy()` 现取。`businessDecisionData()` 与 `judgeTableWrite()` 都过这里 |

编译口径：`rules`（配置，最具体）→ `defaults` 逐 verb 的 L4 → `fallback` 兜底（仅写类且未配置的 verb）；
`defaultAction` 恒 `pass`；`policyRevision` 默认按配置内容哈希（`local-policy-<hash>`），显式写则优先。

验收：`tests/business-approval-config.test.ts` 20 条全绿；`tests/config.test.ts` 等 111 条相关回归全绿。

## 十、P0-3 落地记录（2026-11-20）

### 10.1 改了什么

| 文件 | 动作 |
|---|---|
| `backend/src/data/approval-policy.ts` | **删除**（唯一真源改为 `config/business-approval.json`） |
| `backend/tests/fixtures/approval-policy.fixture.ts` | 新增：旧演示策略的**测试夹具**（构造 L1/L2/L3/L4 四层命中样本用，不进生产路径） |
| `backend/src/approval/index.ts` | 去掉 `export * from '../data/approval-policy.ts'`，注释改写（本地也建单、策略不在本模块） |
| `backend/src/approval/register.ts` | `policy: APPROVAL_POLICY` → `businessApprovalPolicy({ revision: state.revision })` |
| `backend/src/index.ts` | 装配处 `policy` 改取 `businessApprovalPolicy()`，删旧 import |
| `backend/src/business-approval-data.ts` | 新增 `resolveEffectivePolicy()`；`businessDecisionData()` 用它（本地不再因"注册声明没带策略"误抛） |
| `backend/src/table-query.ts` | `judgeTableWrite` 的 `data.policy` 也过 `resolveEffectivePolicy()`（catalog state 里那份**可能过时**，本地必须现取） |
| `dasep-desktop/host/asset-auth-store.ts` | `MOCK_APPROVAL_POLICY + MOCK_SCOPE` → `businessApprovalPolicy()`（`scope` 取同一份 `identity`） |
| `dasep-desktop/data/asset-auth.mock.ts` | 删 `MOCK_APPROVAL_POLICY` / `MOCK_SCOPE` / `MOCK_ASSET_AUTH_SNAPSHOT`（`MOCK_APPROVAL_EXEMPT` 保留，仍被市场与安装 RPC 用） |
| 6 个后端测试 + `tests/forge-write-approval.test.ts` + `table-write.test.ts` 断言 | 换源到夹具/统一策略；断言改成 `local-default-<verb>` / `user:current` 口径 |
| `frontend/workspaces/business-system/BusinessSystemSettings.tsx` | 去掉「业务审批」的 `saasOnly: true` ⇒ 本地也渲染审批页（P0-1 主体）；副标题文案同改 |
| `frontend/blocks/approval-center/*` | 首页块由 mock 改为**真票据**：`approval.data.ts` 只做「票据 → 卡片」映射，`approval-center.tsx` 取 `business/approvalList`、同意/驳回走 `ticket/respond`、30s 轮询、取数失败静默空态（首页不打弹窗） |
| `frontend/index.ts` | 打开 `registerHomeBlock('biz.approval-center')`（此前整段是注释 ⇒ 首页根本没渲染过审批块，读 mock 也就无从暴露） |
| `frontend/workspaces/approval/settings.tsx` / `overview/components/ReflectFormView.tsx` | 删掉"本地没有审批页 / 本地不提示审核"的旧注释与按部署形态的控制（本地也建单 ⇒ 都要提示） |

### 10.2 踩到的坑（**必须记住**）

1. **策略在两个入口各取一次**：`judgeTableWrite` 读的是 `businessCatalogState().policy`（装配时定格），
   `businessDecisionData()` 读的是注册声明。只改一处 ⇒ "页面一套、对话一套"。**统一走 `resolveEffectivePolicy()`**。
2. **`defaults.<verb>.risk` 差点造成"写操作静默放行"**：编译时把它写进 `match.risk` 后，目录侧
   写类一律 `high`，配置里 `update: medium` ⇒ 规则**不命中** ⇒ `defaultAction=pass` ⇒ 修改/新增**直接执行**。
   现已改为：`defaults.risk` 只作标注，**不进 match**；要按风险细分请写 `rules`（L4 + `risk`）。
   回归用例：`tests/business-approval-config.test.ts`「目录 risk 与 defaults 的标注不一致时，规则仍命中」。
3. **`write-target-toolid.test.ts` 曾"靠错误信息前缀"通过**：以前策略缺失 ⇒ `judgeTableWrite` 抛
   `[unauthorized] 当前部署没有审批策略…`，被 dispatch 包成 `[unknown_table]` 才碰巧对上断言。
   策略恒可用后暴露出真实分支（无授权条目 ⇒ `unauthorized`）。已把该用例改成断言真实语义，
   并单独用 `judgeTableWrite('不存在的表_list','delete')` 钉住 `unknown_table`。

### 10.3 验收

- `backend` 全量 `node --test tests/*.test.ts`：**162 / 162 通过**；
- 根目录相关回归（`business-approval-config` / `forge-write-approval` / `config` / `self-confirm` /
  `permission-object-model` / `approval-center-data`）：**138 / 138 通过**；
- 首页块映射：`tests/approval-center-data.test.ts` **5 / 5 通过**（标题兜底 / 图标 / 标签配色 /
  状态文案 / 未知值不崩）；
- `tsc -p dasep-common`、`tsc -p dasep-modules/dasep-business/backend`、
  `tsc -p dasep-modules/dasep-business/frontend`、`tsc -p dasep-desktop` 均通过
 （桌面只剩 `src/components/AiSidebarNav.tsx` 两条与本次无关的既有 `TS6133`）。

## 十一、P1-2 落地记录（2026-11-23）：风险等级动态化

### 11.1 唯一解析链

`dasep-common/src/permission-approval/risk-level.ts`（新文件，已从 `permission-approval/index.ts` 导出）：

1. **契约** `x-risk-level` —— 事实，最可信。**代码词表是 `read | write | danger`**
   （`normalize.ts:259` 写入、`contract.ts:120-133` 只认这三档）；`low|medium|high` 与文档里的
   `normal` 都按别名容忍。**注意**：`docs/dasep/openapi-forge.zh.md:73` 写的是 `read/normal/danger`，
   与代码不一致，**以代码为准**。
2. **本地配置** `config/business-approval.json` 的 `defaults.<verb>.risk` —— 用户可手改；
3. **内置兜底**（`RISK_OF_VERB` / `RISK_OF_CAPABILITY`）。

对外 API：`toRiskLevel` / `contractRiskOf(doc, method, path)` / `riskHintOfVerb` /
`defaultRiskOf(verb?, capability?)` / `defaultRiskOfCapability` / `resolveOperationRisk`。

⚠️ **风险只影响"单子有多重"（标注、文案、排序），不影响"要不要审"**：
要不要审由策略的 `verb` / `action` 决定（`defaults.risk` 不进 `match`，见 §10.2 第 2 条）。
所以这里算错只会让标注难看，**不会放宽权限**。

### 11.2 三个原真源合流

| 位置 | 之前 | 现在 |
|---|---|---|
| `backend/src/data/business-catalog.ts#buildOperationsOf(views)` | `risk: writeLike ? 'high' : 'low'`（`create` 也 `high` ⇒ `r10` 本人确认形同虚设） | `buildOperationsOf(views, { declared })`，逐个 op 走 `resolveOperationRisk` |
| `desktop/host/forge-operation-catalog.ts#listForgeOperations` | `defaultRiskOf(kind)`（delete=high / create\|update=medium / list\|get=low） | `resolveOperationRisk({verb, capability, declared: op.risk})` |
| `backend/src/mcp/outbound.ts#metaOfOp` | `defaultRiskOf(kind)` | 同上（MCP `tools/list` 的风险与页面一致） |
| `dasep-storage/src/forge/capability-id.ts#defaultRiskOf` | 自己一张 switch 表 | 改为 `dasep-common#defaultRiskOfCapability` 的**兼容别名**（表只在 common 维护） |

### 11.3 契约风险怎么到桌面（跨包改动）

桌面只读得到「部署清单」，读不到契约文件 ⇒ 在**部署落盘时运输一次**：

- `StoredOp` 新增可选 `risk?: string`（`dasep-storage/src/forge/forge-deploy.ts`，值为**已归一化**的
  `low|medium|high`，不是契约原词）；
- `backend/src/openapi-forge/connector.ts#compileOps` 用 `contractRiskOf(spec, method, path)` 取值写入
  （没声明就**不写字段**，不写空字符串）；
- 后端目录侧则在 `reflect-catalog.ts#collect` 里顺手产出 `ReflectCatalogDto.risks`（toolId → 风险），
  `index.ts` 传给 `buildOperationsOf(catalog.views, { declared: catalog.risks })`；
  这样两侧都读**同一份契约文档、同一个换算函数**，不可能再漂。
- 老清单没有 `risk` 字段 → 直接走配置/内置兜底，不报错、不猜高。

### 11.4 影响面 / 回归

- 行为变化：`create` / `update` 的风险从 `high` 变 `medium`（`delete` 仍 `high`）。
  **审批判定不变**（规则按 verb 匹配，`match.risk` 里没有它）；变化只体现在审核卡片的"高危"文案与排序。
- 若用户在 `rules` 里写了 `match.risk`（模板里 `local-export-high-approve` 就是），
  它才受风险值影响 —— 这是**显式声明**的分级，属于预期。
  > 2026-11-23 修正：模板这条规则原来只写 `['high']`，而导出的默认风险是 `low`
  > ⇒ 在真实目录里**永不命中**（配置文件里写着"高风险导出要审"，实际一次都不会拦）。
  > 现已改为 `['medium','high']`：契约把导出标成中/高风险时才建单，默认仍放行。
  > 想让**所有导出都审**，把 `risk` 改成 `['low','medium','high']`（或把
  > `defaults.export.decision` 直接改 `approve`）—— 本地形态完全可配，无需改代码。
- 新增测试：
  - `tests/risk-level.test.ts`（6 条）：词表换算 / 不瞎猜 / 三段优先级 / 手改配置立即生效；
  - `backend/tests/operations-risk.test.ts`（3 条）：`buildOperationsOf` 契约优先、兜底口径，
    `compileOps` 把 `danger` 归一成 `high` 落清单、未声明不写字段。
- 验收：backend 全量 **165 / 165**；根目录 `risk-level` + `forge-capability-id` +
  `business-approval-config` + `forge-write-approval` **34 / 34**；
  `tsc`：common / storage / business-backend / desktop 均通过（桌面仅剩两条既有 `TS6133`）。


## 十二、P1-3 落地记录（2026-11-23）：授权覆盖可配

### 12.1 为什么放在同一个文件

用户口径是"业务系统通用默认配置就一个文件，手改它即生效"。授权覆盖（能不能用）与审批（要不要审）
本来就是同一条链的前后两段，分成两个文件必然有人只改一半。于是 `authorization` 作为
`business-approval.json` 的可选段；**编译 `ApprovalPolicyDto` 时整段忽略**（云端契约形状不变）。

### 12.2 形状与优先级

```json
"authorization": {
  "defaultEffect": "allow",
  "systems": {
    "<systemId>": {
      "defaultEffect": "allow",
      "capabilities": { "delete": "deny" },
      "tools": { "<物理工具名>": "deny" }
    }
  }
}
```

命中即停：`tools.<toolId>` → `capabilities.<capability>` → `systems.<id>.defaultEffect` → `authorization.defaultEffect`。
**只做收窄**：都没写（或整段缺省）= `allow`（现状不变）；空 `systems: {}` 归一化成"没配"，避免用户以为写了就生效。

### 12.3 代码落点

| 文件 | 动作 |
|---|---|
| `dasep-common/src/permission-approval/business-authorization.ts`（新） | 类型 + `normalizeBusinessAuthorization`（坏键直接丢，不猜）+ `resolveAssetEffect`（纯函数） |
| `business-approval-config.ts` | `BusinessApprovalConfig.authorization?`；归一化时容错（坏段=不覆盖，**不整份降级**）；新增 `assetEffectOf({systemId, toolId, capability})`（读当前配置，mtime 缓存） |
| `backend/src/openapi-forge/reflect-catalog.ts` | 资产条目 `effect: 'allow'` → `assetEffectOf(...)`；deny 条目额外标 `highRisk: true`（UI 配色用） |
| `dasep-desktop/host/forge-operation-catalog.ts` | 操作条目 + 连接器条目都走 `assetEffectOf`（整系统关掉时两边一致）；注释改写 |
| `config/business-approval.json` | 模板加 `authorization: { defaultEffect: 'allow', systems: {} }` |

### 12.4 为什么 deny 就"连单都不建"

`AuthorizationEntry.effect === 'deny'` 在 `evalAssets` 里进 `denied` 集合，`toolAllowed` 直接 false
（`deny` 压过 `allow`）；`decideToolExecution` 对无授权/被拒的资产按 fail-closed 处理，
**走不到审批建单**。这正是"关掉某系统的删除"该有的强度。

### 12.5 验收

- `tests/business-authorization.test.ts`（6 条）：归一化容错 / 四级优先级 / `deny` 压 `allow` /
  手改文件即生效 / 模板自带 allow 段；
- backend 全量回归见下一节数字；`tsc` common / storage / business-backend / desktop 通过。

## 十三、P1-4 落地记录（2026-11-23）：审核人可配 + 「待我审批」按人过滤

### 13.1 改了什么

| 文件 | 动作 |
|---|---|
| `dasep-common/src/permission-approval/approver-matching.ts`（新） | `matchesApproverToken(token, scope)` / `matchesApprover(resolved, scope)`；支持 `user:current` / `user:<id>` / `role:<r>` / `team:<t>` / `merchant|tenant:<id>` / `department|dept:<id>` / `department-manager`；**认不出的写法一律 false（fail-closed）** |
| `backend/src/business-approval-data.ts` | 新增 `currentApprovalScope()`：本地取配置文件 `identity`，SaaS 取下发策略头（**扁平 `PermissionScope`，不是 `policy.scope`**） |
| `backend/src/business-rpc.ts#business/approvalList` | `pending` / `recent` 结果按 `matchesApprover` 过滤：旧单没有 `approver` 字段 ⇒ 不隐藏；有字段但解析不到我 ⇒ 不给我看 |
| `backend/src/approval/approval-channel.ts` | `ticket/query` 同一过滤（`filterMine`）；`ticket/respond` 增加裁决人校验 —— **不是审核人的单不能批**（旧单无字段仍兼容） |

### 13.2 语义

- `approvers.self.resolve` 现在真的"可配"了：改成 `role:admin` 后
  (a) 建单单据的 `approver.resolved = ['role:admin']`；
  (b) 「待我审批」只给 `roles` 含 `admin` 的人看；
  (c) 其它人点同意会被拒（`这张单的审核人不是你，不能裁决`）。
- 本地默认仍是 `user:current`（= 本人），单用户场景行为与之前完全一致。
- `resolved` 为空数组 ⇒ 谁都批不了（fail-closed；建单侧本就会抛错，正常不会出现）。

### 13.3 踩到的坑

- **`ApprovalPolicyDto` 没有 `policy.scope`**：头部是 `extends PermissionScope` 的**扁平展开**，
  取 `policy.userId` / `policy.roles` 而不是 `policy.scope.userId`。
- **e2e 冒烟（`business-flow.test.ts`）此前靠"谁都能批"通过**：它模拟 SaaS 多用户、单据审核人是
  fixture 的 `role:finance-manager`，而本机主体是 `finance-operator` ⇒ 新规则下裁决被正确拒绝。
  已在该用例里显式给当前主体补 `finance-manager` 角色（并在注释里说明为什么），
  断言消息也带上 `respond` 原文，以后再被拒能一眼看到原因。

### 13.4 验收

- `tests/approver-matching.test.ts`（5 条）：`user:current` 恒真 / 各类前缀精确匹配 /
  认不出不猜 / 多审核人"或"关系 / 缺省 roles 不崩；
- backend 全量 **165 / 165**；根目录相关回归 **39 / 39**；`tsc` common / business-backend 通过。

## 十四、P2-1 落地记录（2026-11-23）：目录 / 策略热刷新

### 14.1 之前缺口在哪

目录 state（`businessCatalogState()`）**只在 `index.ts#apply()` 装配时算一次**。于是：

| 看到的 | 实际判定用的 |
|---|---|
| 页面（`business/reflectCatalog` RPC **现算** `buildReflectCatalog`）⇒ 新提交的表看得见 | 启动时那份 state ⇒ 新表 `unknown_table`，等于"录完必须重启" |

这就是"本地录完 openapi 还得重启一次"的根因。P0/P1 把**策略**动态化了（读配置文件），
但**目录**仍是启动快照 —— 而 policy 的 `revision` 来自目录 revision，两者本来就必须同源。

### 14.2 做法：把"算目录"抽成可重放函数

新增 `backend/src/catalog-refresh.ts`：

```ts
export async function refreshBusinessCatalog(store): Promise<string>   // 返回新 revision
export function currentBusinessWriteToolIds(): string[]                // 日志/测试用
```

重算内容与装配处**完全一致**（一份逻辑，不复制）：

1. `buildReflectCatalog(store)` → `setBusinessCatalogState({ revision, connectors, views, assets,
   operations: buildOperationsOf(views, { declared: risks }), specs, backedByRealSystem, policy })`；
   `policy = businessApprovalPolicy({ revision })` —— **策略不重写**，仍是配置编译，只是喂新 revision；
2. `registerBusinessTools(getApprovalCenter())`（中枢注册幂等可重放；中枢未就绪只 warn）；
3. `getModuleApprovalRegistry()?.register({ moduleId:'dasep.business', approvalChannel, toolIds: regulatedToolIds(), dispatch, executeLocal })`
   （模块审批注册**按 moduleId 覆盖式幂等**：先解绑旧 toolIds 再按新集合重建）。

### 14.3 三个调用点（`business-rpc.ts`）

| RPC | 为什么要刷 |
|---|---|
| `business/contractCommit` | 提交契约 = 新表/新能力 ⇒ 否则页面对、判定链错 |
| 连接器部署（`deployLocalConnector` 之后） | 新 op 工具可能出现（也可能只换凭据/地址，刷了也无害） |
| `business/connectorRemove` | 工具被摘掉 ⇒ 目录必须收缩，否则残留"幽灵工具" |

三处都**回带 `revision`**（`{ ...result, revision }`），前端可据此判断是否要重新拉目录。
装配处 `index.ts#apply()` 相应精简：先兜底建 `ModuleApprovalRegistry`，再 `await refreshBusinessCatalog(store)`，
不再内联那三段同样的代码。

### 14.4 `regulatedToolIds()`（新 API，重要）

`approval/register.ts` 新增：

```ts
regulatedToolIds(): string[] = [...BUSINESS_TABLE_TOOL_IDS, ...buildBusinessWriteRegistrations().map(r => r.toolId)]
```

**为什么必须有**：模块审批注册的 `toolIds` 是"Host 侧认定哪些工具归本模块监管"的**唯一依据**。
目录热刷新后工具集合变了却不重注册 ⇒ 新工具在 Host 侧"找不到所属模块" ⇒ 被当成**不监管**直接放行。
这条比"能不能用"更要紧（是放行口子，不是报错）。

### 14.5 坑

- **`regulatedToolIds` 只在 `register.ts` 定义**：`index.ts` 若从 `catalog-refresh.ts` 取会
  `TS2459 declares ... locally, but it is not exported`；正确取自 `./approval/index.ts`（barrel）。
- **重构时残留引用**：`index.ts` 里 `mcpGate` 仍用 `businessDispatchHandler`，改 import 列表时
  容易连它一起删掉 ⇒ `TS2304 Cannot find name`。改 import 后必须整文件搜一遍符号。
- **`void ENTRY_HOME` / `void onOpenHome`**：`dasep-desktop/src/components/AiSidebarNav.tsx` 的首页
  行是注释停用状态，两处符号只被注释块引用 ⇒ `TS6133`。已显式读一次消错（行为零变化）。

### 14.6 验收

- `backend/tests/catalog-refresh.test.ts`（1 条，空库）：刷两次 revision 稳定、`state.policy.revision ===
  revision`、`policyRevision === businessApprovalPolicy({revision}).policyRevision`、空目录只剩 4 个平台表工具、
  旧 toolId 所有权解绑、中枢未就绪也不抛；
- backend 全量 **170 / 170**（原 165 + 热刷新 1 + conformance 4）；
- `tsc -p backend --noEmit`、`tsc -p frontend --noEmit`、`tsc -p dasep-desktop --noEmit` **均通过**。

### 14.7 未覆盖（已知边界）

- **工具面**（`registerConnectorTools` / `registerForgeModuleTools`）仍只在 `apply()` 时注册：
  热刷新只重注册"审批中枢 + 模块审批"。若新契约带来**全新工具**需要出现在模型工具面，得再补一次工具面注册
  （目前 `ctx.tools` 注册无法反注册，属下一轮）。
- 刷新是**顺序执行**的：提交契约与并发的判定之间没有锁，理论上有极短窗口读到半新半旧状态（可接受，下一轮再谈）。

## 十五、P2-3 落地记录（2026-11-23）：local / saas conformance

### 15.1 守的命题

"本地与云端一致"不能只是口号。两种形态**只是"读哪里"不同**：

| 形态 | 策略来源 | 代码 |
|---|---|---|
| local | 现读 `config/business-approval.json`（mtime 缓存） | `resolveEffectivePolicy(undefined)` |
| saas | 装配时下发的 `ApprovalPolicyDto`（云端已按"更严者胜"收敛） | `resolveEffectivePolicy(injected)` |

`backend/tests/policy-conformance.test.ts` 把**同一份目录 + 同一份策略**分别喂给两条路径，比较：

1. 判定动作 `pass / approve / block / unauthorized`；
2. 命中规则（`layer + ruleId + reason + approver`）；
3. 版本戳 `revision` / `policyRevision`；
4. 业务入口 `judgeTableWrite` 的输出（`toolId / risk / action / matchedRule`）。

云端那份策略用 `JSON.parse(JSON.stringify(local))` 造 —— **顺带证明 wire 形状一致**：
本地若有 `undefined` 字段被 JSON 吞掉，比较会立刻暴露（云端拿到的就是这份）。

### 15.2 用例矩阵（4 条）

- 两形态都能取到策略且 `revision / policyRevision / defaultAction / rules.length` 一致；
- `decideToolExecution`：读放行、`update` / `delete` 建单、未授权操作直接拒 —— local 与 saas **digest 完全相同**；
- `judgeTableWrite`：两张表覆盖 `approve` 与 `unauthorized` 两个分支，输出逐字段相同；
- 未改配置时重取 `policyRevision` 稳定（缓存不误判"配置变了"），且仍与云端同判。

### 15.3 意外发现（记录，不改）

`judgeTableWrite(table, 'query')` 在夹具上是 `unauthorized`：授权条目按 **capability 命名**
（`<connector>.<entity>.list`），而写工具入口把 `query` 拼成 `.query` ⇒ 名称不同 ⇒ fail-closed 拒绝。
这是既有语义（读路径走 `dasep_table_list`，不吃这条），**不是**本次改动引入；conformance 只断言两条路一致，
所以把它作为"unauthorized 分支"的样本固定下来，避免以后有人误以为 read 一定 pass。

## 十六、P2-4 / P3 落地记录（2026-11-23）：四处入口口径统一

### 16.1 先厘清：同一个 `approval_tasks` 表，四个入口

| 入口 | 通道 | 定位 | 过滤 |
|---|---|---|---|
| 右上角**任务中心**（`TaskCenterPanel`） | Host 通用 `dasep-tools`：`dasep-task/list` + `dasep/approval/pending` + `approval/ticket-list` | 轻量提醒 + 快捷裁决（3s 轮询、有订阅才拉） | 业务单全量 pending，**不按人过滤** |
| 顶栏 → **审批中心页**（`pages/approvals/ApprovalCenterPage`） | 同 Host 通用：`ticket-list` / `ticket-recent` / `ticket-respond` | 工作台：待我审批 / 我发起的 / 审批历史 + 详情 + 撤回 | 同上 |
| **设置 → 业务系统 → 业务审批** | **模块通道**：`business/approvalList` + `dasep.business.approval/ticket/respond` | 规则说明（只读）+ 我的待办 | `matchesApprover` 只给我该批的，裁决前校验审核人 |
| 首页**审批中心块** | `business/approvalList` | 概览卡片 | 同设置页 |

结论：任务中心与审批中心页**同源同通道**（弹层速览 vs 独立工作台）；设置页与首页块走模块通道。
**唯一的实质不一致**：谁能批 —— 模块通道严格，通用通道此前只校验状态 + 乐观锁。

### 16.2 统一一：审核人校验下沉到 Host 通用通道（已落地）

- `dasep-core/src/tools/dasep-tools-controller.ts`：
  `DasepToolsControllerOptions` 新增可选 `getCurrentApprovalScope?: () => PermissionScope | undefined`；
  `approval/ticket-respond` 在**状态校验之后、updateStatus 之前**加：

  ```
  单据带 approver.resolved ⇒ scope 存在且 !matchesApprover ⇒ {ok:false, error:'这张单的审核人不是你，不能裁决'}
  否则照旧
  ```

  三条保守口径（刻意，别再收紧）：① 没有 `approver` 字段（旧单 / 非业务模块单）⇒ 放行；
  ② 未注入主体或主体取不到 ⇒ 放行；③ 只在 `pending` 校验通过后判，不对已决单做二次拦截。
- 装配：`dasep-desktop/host/dasep-tools.ts` 新增 `currentApprovalScope()`（与闸门同源
  `businessApprovalPolicy()` 的扁平身份字段）并传入。
- 效果：同一张业务单，任务中心 / 审批中心页 / 设置页**三个入口对"谁能批"完全一致**；
  第二处再点仍会命中乐观锁（`单据已被其他人处理，请刷新`），不会重复执行。

### 16.3 统一二：设置页收敛为「规则说明 + 我的待办」

- 后端新增 RPC **`business/approvalPolicy`（只读）**：返回 `source`（`config-file` /
  `builtin` / `cloud`）、`filePath`、`fileExists`、文件 `updatedAt`、`revision`、
  `policyRevision`、`defaultAction`、`identity`、`fallback`、`defaults[]`、`rules[]`（含
  `layer / ruleId / verb / risk / action / approver / reason`）。
  - 本地：现读配置文件（`loadBusinessApprovalConfig`）；SaaS：只回下发策略（无 `defaults/fallback`，如实留空）。
- 前端 `workspaces/approval/settings.tsx`：清单上方加**只读规则卡** —— 来源标签、审核人、
  未命中默认动作、兜底口径、配置文件路径 + mtime + 「改动下一次判定即生效，无需重启」、
  可展开的规则列表（L1~L4 + 动作 + 审核人）与按动作默认表。
  页面**不提供编辑**：本地配置的唯一入口是磁盘文件，避免"页面一套、文件一套"。
- 定位写进文件头：全量工作台交给审批中心页，本页只做规则说明 + 我的待办。

### 16.4 覆盖留痕（P3 之一）

`business-approval-data.ts#resolveEffectivePolicy` 在 **SaaS 且云端 `policyRevision` 与本地
配置不同**时打一条 info（按"本地版本 → 云端版本"去重）：

> 审批策略以云端下发为准（与本地 `config/business-approval.json` 不同版，本地改动在 SaaS 形态下不生效）

同时抽出 `effectiveBusinessPolicy()`（本地 = 配置编译；SaaS = 注册表第一条下发策略），
`currentApprovalScope()` 改为直接复用它，去掉一处重复的注册表遍历。

### 16.5 验收

- `dasep-core/tests/ticket-approver-guard.test.ts`（7 条）：审核人不符被拒且单据状态不变 /
  匹配通过 / `user:current` 恒真 / 旧单无 `approver` 放行 / 未注入主体不拦 /
  **待审清单按审核人过滤** / **裁决人落库为当前主体**；
- core 全量 **11 / 11**；backend 全量 **170 / 170**；`tsc` core / backend / business-frontend /
  desktop **均通过**（桌面两条既有 `TS6133` 已顺手消除：首页导航行停用期间显式 `void` 引用）。

## 十七、三个收口小修（2026-11-23）

### 17.1 首次运行播种配置文件

**问题**：`config/business-approval.json` 早在仓库里，但干净装机后 `<数据根>/config/` 下
没有它 —— 而"单机版用户到目录下自己改这个配置文件"是本功能的核心承诺。只靠
`scripts/dev-all.js` 播种，等于只有开发者能改。

- `dasep-storage/src/config/file-config-service.ts` 新增 `seedBusinessApprovalFile()`，
  由 `ensureConfigFiles()` 在 `app.json` 之后调用；内容取
  `builtinBusinessApprovalConfig()`（与加载器降级值**同源**，不另写一份默认）。
- 已存在则**零改动**（策略是安全面，绝不能被启动流程覆盖）；写入失败静默（只读安装目录不该
  阻塞启动，加载器本来就有内置降级）。
- 路径取自 `dasep-common/src/paths/config.ts#getConfigRoot()`，与加载器同一个真源。
- 测试：`tests/config.test.ts` 新增 `7d. ensureConfigFiles 播种业务审批策略` 3 条
  （首次落盘可解析且写类仍是"建单" / 已存在不覆盖 / 二次调用幂等）。整文件 90 / 90。

### 17.2 配置文件缺失的负缓存

`loadBusinessApprovalConfig` 有 mtime 缓存，但**文件不存在**时没有记忆点：热刷新（
`catalog-refresh`、三处写后刷新）每次都会走到 `readFile` → ENOENT，日志里刷满
"读不到 → 内置降级"。干净装机 + 用户删掉文件这两个场景下都很吵。

- 模块级 `missingFileNotified?: string`：同一路径**只提示一次**，且等级从 `warn` 降为
  `info`（缺失是**合法状态**，不是故障 —— 内置默认仍会建单）；提示文案带上文件路径，指明
  "可自行创建后立即生效"。
- 一旦某次读取成功就清标记：用户重建文件、后来又被删掉，会重新提示一次。
- `resetBusinessApprovalConfigCache()` 一并清标记（与 mtime 缓存同生命周期）。
- 判定行为**零变化**：仍走 `builtinBusinessApprovalConfig()`，只是不再重复刷日志。

### 17.3 通用通道的待办过滤与真实裁决人

右上角任务中心 / 审批中心页走的是 Host 通用通道（`dasep-core` 的
`approval-ticket-list` / `approval-ticket-respond`），它此前既不按审核人过滤，裁决人还一律
写成常量 `'local'`。设置页（模块通道）已经按人过滤，两个入口口径不一致。

- `approval-ticket-list`：**仅在未指定 `sessionId` 时**按注入主体过滤（`visibleToMe`：
  无 `approver` 字段的单子放行 —— 兼容旧语义；未注入主体时放行 —— 桌面以外不强制）。
  指定 `sessionId` 时仍是"这个会话的全部单据"，供工作台/审计视角使用。
- `approval-ticket-respond`：`by` 从常量改为 `args.by → scope?.userId → 'local'` 三级回落，
  审计能看出到底是谁批的。
- `dasep-desktop/host/dasep-tools.ts` 装配时注入 `getCurrentApprovalScope`（取配置扁平
  `identity`），与设置页同源。
- **踩过的坑（务必记住）**：控制器每次方法调用都会重新调 `getApprovalTaskStore()`。测试里若
  写成 `getApprovalTaskStore: () => memoryStore(ticket())`，"裁决写入"和"读回"会落到两个
  不同的内存库，`decision` 永远 `undefined`。测试必须 `const store = memoryStore(...)` 后
  `() => store` 复用同一实例（已在测试内注释说明）。

### 17.4 当前验收基线

| 范围 | 结果 |
| --- | --- |
| `dasep-core` 全量 | **11 / 11** |
| `dasep-modules/dasep-business/backend` 全量 | **170 / 170** |
| 根目录审批相关子集（5 文件） | **39 / 39** |
| `tests/config.test.ts` | **90 / 90** |
| `tsc` core / storage / common / backend / business-frontend / desktop | 全部 **EXIT=0** |

## 十八、第二批收口（2026-11-23，只做已定口径的）

### 18.1 重新部署连接器时注销上一批 op 工具（真 bug）

`openapi-forge/connector.ts#registerOpTools` 原来对同一个 `serverName` 直接
`opDisposers.set(...)` **覆盖** —— 旧句柄从此无人回收，旧工具定义仍留在工具面里：

- 旧契约独有的 `voucher_update` 在新契约里已不存在，却仍能被模型调用；
- 同一名字的新旧两个定义并存，谁生效取决于工具面注册表的去重策略（不确定）；
- 旧定义持着**旧 baseUrl / 旧 credRef / 旧风险声明**，等于"改完契约反而更容易打错地址"。

现在进函数第一件事就是"按 serverName 清算上一批"：逐个调 disposer（失败忽略）→ 清
`opDisposers` / `enabledServers` 里的旧条目，再注册新的一批。行为等价于"重新部署 = 先逆部署再部署"，
但**不动部署清单与凭据**（那两样随后由 `deployLocalConnector` 自己写）。

> 这是本轮唯一不改判定链、却会实际影响"本地录完改完立刻可用"体感的修复。

### 18.2 首页块的「打开审批中心 →」从死元素变成可点

问题根源在**契约面**：`HomeBlock.load` 返回的是零 props 组件，壳渲染时 `<Component />` 也不传
任何东西 —— 块内任何"跳到某页"的入口只能是装饰。补法是给首页块一条**最小导航契约**：

- `dasep-common/src/ui/bundle.types.ts` 新增 `HomeBlockProps { onOpenPage?: (pageId: string) => void }`，
  `HomeBlock.load` 的类型收紧为 `ComponentType<HomeBlockProps>`（零 props 组件仍然兼容；
  另外两个候选方案——给块加 `navigate` 全局单例、或让模块自己 import 壳的 router——都会把
  壳的路由泄漏成模块依赖，不采用）。
- `dasep-desktop/src/pages/Home.tsx` 接收 `onOpenPage` 并统一注入每个块；
- `dasep-desktop/src/App.tsx` 传入**白名单校验**后的 `setPage`：只放行
  `home / chat / market / settings / approvals` 与**当前已注册的 workspace id**，非法 id 静默忽略
  （模块没装配 / 写错 id 时不该抛错，首页更不能因此白屏）。
- `blocks/approval-center/approval-center.tsx`：`onOpenPage("approvals")`，并补 `role="button"` /
  `tabIndex` / Enter·Space 键盘可达；壳未注入时保持原文案但 `cursor: default`（明确不可点，
  不给"点了没反应"的假象）。

### 18.3 已过期与已驳回的视觉分开

设置页「业务审批」二级页原来把 `rejected / expired / transferred` 一起塞进 `stOff`（灰胶囊）。
但"超时作废（没人处理）"和"被人驳回（有人明确反对）"在审计上是两件事。新增 `.stExp`：
灰底 + 虚线边框，仅 `status === 'expired'` 使用。

> 顶栏独立页（`pages/approvals/ApprovalCenterPage.tsx`）本来就有 `stDim` 专用于过期态，未改。

### 18.4 复核后确认"已经满足、无需改"的两条

- **SaaS 下规则卡的 `defaults / fallback` 空行**：`business-rpc.ts#business/approvalPolicy`
  在 `mode === 'saas'` 时把 `defaults` 返 `[]`、`fallback` 返 `''`，前端两处渲染本来就带
  `defaults.length > 0` / `fallback !== ''` 守卫 —— 空行根本不会出现。不改。
- **按业务系统过滤**：设置页「业务审批」二级页已有 `systemId` 下拉（`business/systemList`
  取系统清单 + 本地过滤 pending/recent 两份清单）。顶栏独立页的过滤属产品取舍，留待讨论。

### 18.5 验收

| 范围 | 结果 |
| --- | --- |
| 根目录审批相关子集（7 文件，含 `approval-center-data` / `config`） | **134 / 134** |
| business backend 全量 | **170 / 170** |
| `dasep-core` 全量 | **11 / 11** |
| `tsc` common / backend / business-frontend / desktop | 全部 **EXIT=0**（common 已重建 dist，desktop 与 business-frontend 才能看到 `HomeBlockProps`） |

> 注：根目录**全量** `node --test tests\*.test.ts` 本轮未跑完 —— 该集合里的
> `host / ui-ws-server / ws-client / network / start-dasep` 一类用例会真实占端口、等外部事件，
> 长时间不收敛（与本次改动无关，属既有测试环境特性）。本轮按"改动触达面"选子集回归。

## 十九、第三批（2026-11-23，用户拍板后的四项）

### 19.1 模板规则 `local-export-high-approve` 从"永不命中"修正为可命中

**问题**：规则写 `match.risk: ['high']`，而导出（`export`）的默认风险是 `low` ⇒ 这条规则在
真实目录里**一次都不会命中**。配置文件里明明白白写着"高风险导出要审"，用户照着改却毫无反应 ——
比没有这条规则更坏（它让人以为配置生效了）。

**改法**（用户口径：「export 默认改成 `risk: ["medium","high"]`」）：

```json
"match": { "layer": "L4", "verb": ["export"], "risk": ["medium", "high"] }
```

- 契约把某个导出端点标成 `x-risk-level: medium/high` → **建单**（审核人 = 本人）；
- 默认 `low` 的导出 → 仍放行（不是无脑全拦，否则正常导个列表也要点确认）；
- 想让**所有导出都审**：`risk` 改 `['low','medium','high']`，或 `defaults.export.decision`
  改 `approve` —— 都不需要改代码。SaaS 侧同一份结构由租户 admin 配，语义完全对称。

测试：`business-approval-config.test.ts` 新增「中风险导出同样建单」；原「高风险建单 / 低风险放行」
继续通过（规则语义变化没有误伤低风险路径）。

### 19.2 `permission-matrix.json` 纳入首次播种

`FileConfigService#ensureConfigFiles()` 在 `business-approval.json` 之后调用
`seedPermissionMatrixFile()`，内容取 `builtinPermissionMatrix()`（与加载器降级口径同一份）。

- **为什么必须**：这份表**绝不下发**（云端不管 agent 能不能跑 shell），本地文件是唯一入口。
  干净装机若没有它，用户对"沙箱三档 / 命令分类 / 工具集轴"只能看内置降级值，想改却找不到文件。
- 三条纪律与审批策略完全一致：已存在**零改动** / 与内置降级同源 / 写失败静默（不阻断启动）。
- 测试：`tests/config.test.ts` 新增「同时播种 permission-matrix.json（首次落盘可解析，已存在不覆盖）」。

> 至此干净装机 `<数据根>/config/` 下有：`app.json`（含各段默认）+ `business-approval.json`
> + `permission-matrix.json`，三份都能被用户直接手改、下一次判定即生效。

### 19.3 策略来源一致性断言（把 P2-3 的口径钉死到"两处取数"）

新增 conformance 用例「策略来源一致：目录 state 与审批中枢注册表取到同一份策略」：

- 走**真实** `createApprovalToolRegistry()` + `buildBusinessWriteRegistrations()`（不造完整
  `ApprovalCenter` —— 那要 db + ctx，本用例只关心"注册进去的是什么"）；
- 断言注册表里第一条内联 `policy` 与 `businessCatalogState().policy` 的
  `revision / policyRevision / identity` 全等，且与 `businessApprovalPolicy()` 现读结果同版；
- 断言本地形态下 `currentApprovalScope()` 的 `userId / roles` 与配置 `identity` 同源。

守的是什么：`judgeTableWrite`（读目录 state）与 `currentApprovalScope`（读注册表）是**两条独立
取数路径**，生产上应恒等但从未断言过；哪天有人只给其中一处注入云端策略，就会变成"页面按 A 判、
任务中心按 B 过滤审核人"的隐性分叉。

> 一个诚实的发现：两次编译的对象**不是同一个引用**（`businessApprovalPolicy()` 每次都返回新对象），
> 所以断言只能比内容。原写"两者应是同一对象"当场失败 —— 该断言已改成比 `identity` 深等。

### 19.4 顶栏审批中心页补「按业务系统过滤」

`pages/approvals/ApprovalCenterPage.tsx`：从当前单据集合里聚合 `business.systemId/systemName`
（同 id 去重、优先名字）生成下拉，只在候选 > 1 时出现；过滤只作用在展示层
（`shownRows`），取数与轮询不变。计数行会写明"（已筛，全量 N 条）"，空态区分
"该系统当前没有单据" 与 "本来就没有单据" —— 避免用户以为单据丢了。

### 19.5 用户口径：不存在"草稿豁免"

「发起业务审批」（业务系统自身的审批流）与"权限审批"是两条线，**两者都要具备**；
但在我们的判定链里**没有"草稿态可以放行"这种豁免**：凡是写类动作（含 `save` / `submit`
这类网关式端点），要么被目录识别成 create/update/exec 按 `defaults` 建单，要么落到
`fallback.unlistedWriteLike: 'approve'`（未列出的写类一律建单）。默认 `config` 就是对
**所有系统通用**的本地审批口径，不加系统白名单、不加草稿例外。

### 19.6 验收

| 范围 | 结果 |
| --- | --- |
| business backend 全量（新增 1 条 conformance） | **171 / 171** |
| 根目录审批相关子集（7 文件，新增 3 条） | **136 / 136** |
| `tsc` common / storage / backend / desktop / business-frontend | 全部 **EXIT=0** |
| `policy-conformance.test.ts` 单文件 | **5 / 5** |

## 二十、裸写接口不再丢能力 + 「动作 ↔ 工具」的关联链（2026-11-23）

### 20.1 裸写接口被丢弃（真 bug，已修）

用户口径：**只要录制到了写接口，就必须有对应工具**。但 `derive-openapi.ts#compileFamily` 里
有一条老的 `return null`：写类路径族「既推不出响应字段、也没有任何接口参数」时整族丢掉。

实测复现（`POST /archive/company/remove`，无响应 schema / 无参数 / 无 body）：

```
之前：0 个 spec，0 个 delete 工具     ← 用户点了删除，系统里没有这个能力
之后：1 个 spec（ops=delete），delete 工具 1 个
```

修法（两段都要通，否则"有工具"只是假象）：

1. **derive 侧**：不再 `return null`，合成一个 `id` 标识字段（`DEFAULT_ID_FIELD`）并打
   `empty-schema` 警告（"按最小标识字段生成，避免丢失写能力"）—— 覆盖率报告里能看见这是猜的。
2. **compileOps 侧**：给 `delete / update / get` 补一个**可选** `id` 参数（契约没声明主键参数时），
   否则工具存在但模型没法说明"删哪一条"。保持可选：有些系统靠会话上下文或服务端固定参数。
3. **执行侧（关键）**：`call-tool.ts#buildQuery` 原来只发"声明过的参数"，裸 op 的 `id` 会被
   **静默丢掉** → 用户看到"调用成功"，业务上什么都没删。现在补一条兜底：**仅当 `paramIn` 完全为空**
   时，把未声明的入参并进 query。已声明参数的 op 行为完全不变（多传的键仍不发，避免污染既有请求）。

测试：`tests/schema-form.test.ts`（裸族保留 + 最小标识字段 + 警告）；
`backend/tests/operations-risk.test.ts`（编译出 delete 工具 + 可选 id + `buildQuery` 真的发出 id +
已声明参数的 op 不受影响）。

> 顺带确认的边界：`derive` 认的动词是**精确末段**（`remove` ✅ / `removeBare` ❌ → 落到 create），
> 所以"末段命名不规范"会改变 op 的 kind，但**不会**导致能力丢失。

### 20.2 「动作」和「工具」到底怎么对应 —— 真实链路

这是本轮讨论的核心问题。链路是**三层粒度、一份契约**，本地与云端完全同形：

| 层 | 匹配什么 | 数据来源 | 例子 |
| --- | --- | --- | --- |
| L1 | `asset.kind='operation'` + `asset.id` = **toolId** | 编译产物的 `capabilityId`（`<systemId>.<resource>.<kind>`） | `yonyou-prod.voucher.delete`（单个工具） |
| L2 | `match.action` = **toolId 去掉系统前缀那一段** | `approval-eval.ts` 把 `toolId` 按第一个 `.` 拆成 connector + action | `voucher.delete`（某系统的某资源动作） |
| L3 | L2 + `params`（`rows\|gte: 10000`） | 调用参数 | 一次删 1 万条 vs 删 1 条 |
| L4 | `match.verb`（`query/create/update/delete/export/approve/exec`）+ `match.risk`（`low/medium/high`） | verb 由**工具的 kind** 决定；risk 由契约 `x-risk-level` → 配置 → 内置 三段回落 | 「所有系统的删除都审」= `verb:['delete']` |

所以：

- **"所有系统的删除 / 修改都要审"** —— 一条 `match.verb` 规则就够，不需要逐个工具登记；
- **"某个系统的删除更严"** —— `match.asset: { kind:'connector', id:'yonyou-prod' }`（系统级）
  或 `asset.kind='operation'` + 精确 toolId（单工具级）；
- **"某个资源单独对待"** —— `match.action: 'voucher.delete'`；
- **"没设置的动作一律走审批"** —— **可行，而且已经是当前语义**：verb 是**封闭枚举**，
  `defaults` 把每个 verb 的决策写全（`query` / `export` 显式 `pass`，其余 `approve`）；
  真出现未列出的写类，`fallback.unlistedWriteLike: 'approve'` 兜底。放行必须**显式写 `pass`**，
  「没写」不会自动放行 —— 这正是 fail-closed 的方向。

> ⚠️ 一个真实限制：`save` / `submit` 这类网关端点**没有独立 verb** —— 它们被 derive 成
> `create`（或 item 路径时 `update`），因此 `exec` 档永远不覆盖它们，审批单上也会显示"新建"。
> 安全上不漏（照常建单），但"提交"与"保存"若要不同口径（不同审核人 / 不同超时），
> 只能靠契约 `x-risk-level` 声明后用 `match.risk` 区分，或引入 `x-intent`（要改生成链路）。

### 20.3 云端与本地"不硬合并"

`resolveEffectivePolicy(injected?)` 已经就是这条界线：

- **SaaS**：直接用云端下发的 `ApprovalPolicyDto`（admin 在租户后台配的"删除/修改/申请"）；
- **本地**：现场读 `<数据根>/config/business-approval.json` 编译，**不看云端、也不与云端拼**；
- 两者**编译进同一个结构**（`rules[] + defaultAction + notify`），所以判定、建单、审核人过滤
  是同一条链 —— 切换形态只换策略来源，不换代码路径。

用户要在本地表达"申请"就等于在 `defaults.create` 上做文章（或给相关端点声明 risk），
**不需要**多一个"动作"概念；云端若真有独立的"申请"档，那属于 wire 契约演进（verb 枚举扩展），
本地届时自动跟随 —— 这是"统一"的正确方向，而不是在本地另造一套映射。

### 20.4 验收

| 范围 | 结果 |
| --- | --- |
| business backend 全量 | **172 / 172** |
| 根目录 8 文件子集（含 `schema-form` / `config` / 审批 6 类） | **168 / 168** |
| `tsc` common / storage / backend / desktop | 全部 **EXIT=0** |

## 二十一、A 方案落地：「提交」靠契约声明区分（2026-11-23）

用户决定：**只做 A** —— 契约里能声明 `x-risk-level` 的就声明，用 `match.risk` 区分，
不加新 verb、不改 `CapabilityKind`、不动云端 wire 契约。

### 21.1 机制（零代码，已用测试证明）

`save` / `submit` 都被 derive 成 `create`（没有独立 verb），但**风险是独立维度**：

```
契约 x-risk-level  →  compileOps 落到部署清单 op.risk  →  目录 operations[].risk
                                                            ↓
                                    ApprovalOperationRef.risk  →  match.risk 命中规则
```

测试 `backend/tests/contract-risk-submit.test.ts`（2 条全绿）守两段：

1. 同一个契约里 `/company/save`（不声明）与 `/company/submit`（`x-risk-level: high`）都编译成
   `create`，但 `risk` 分别是 `undefined` / `'high'`；
2. 同一份策略下（`defaultAction: 'pass'` + 一条 `verb:['create'] & risk:['high']` 的规则），
   `submit` → `approve`（命中该规则），`save` → `pass`（未命中）。**同一个 verb 被风险分开了。**

### 21.2 怎么声明

在录制/合并后的契约里，给"提交/申请"那个操作加 `x-risk-level`（值取 `low|medium|high`，
落清单时会归一成三档，`danger` → `high`）：

```json
"/company/submit": {
  "post": {
    "x-risk-level": "high",
    "summary": "提交报销申请",
    "requestBody": { "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Apply" } } } },
    "responses": { "200": { "description": "ok" } }
  }
}
```

`/company/save`（保存草稿）**不声明**即可 —— 它会走 `defaults.create`（本地默认 `approve`；
若想"保存不审、提交审"，把 `defaults.create.decision` 改 `pass`，再由上面这条规则把提交捞回来）。

### 21.3 本地配置里怎么写这条规则

```json
{
  "ruleId": "local-submit-high-approve",
  "level": "tenant",
  "match": { "layer": "L4", "verb": ["create"], "risk": ["high"] },
  "action": "approve",
  "reason": "发起/提交类高风险新建需要你确认",
  "approver": "self"
}
```

- `verb: ['create']` 是因为 save/submit 都被压平成 create，**没法用 verb 区分**；
- 真正区分的是 `risk`；
- `approver: 'self'` 保持本地"自己审自己"，结构与云端下发完全同形。

> 想更狠一点（提交必须**拒绝**而非审批）：把 `action` 改 `block`；想放宽某个具体资源的提交：
> 加一条更靠前的 `match.action: 'apply.submit'` 规则（L2），因为**第一条命中就停**。

### 21.4 这条路的边界（写清楚，免得以后误判）

- **不能**靠它区分"提交"与"保存"的**审核人 / 超时**——那需要两条不同 `approvers` 条目
  （如 `submitSelf.timeout: '48h'`），仍是纯配置，可做；
- **不能**靠它让某个端点变成"独立的动作名"（审批单上仍显示"新建"）—— 那属于 verb 枚举扩展
  （B 方案），已挂到"契约演进"清单，本轮不做；
- 契约没声明 risk 的端点，`match.risk` 规则**不会命中**（`sub.risk === undefined` 直接 false），
  这是刻意的 fail-open-on-rule / fail-closed-on-default 组合：规则不命中就回落到 `defaults`。

### 21.5 验收

| 范围 | 结果 |
| --- | --- |
| `backend/tests/contract-risk-submit.test.ts` | **2 / 2** |
| business backend 全量 | **174 / 174** |
| 根目录 8 文件子集 | **168 / 168** |
| `tsc` common / storage / backend / desktop | 全部 **EXIT=0** |



---

## 二十二、页面级自定义审批档位（系统 / 表单 / 按钮，四档）

### 22.1 用户口径（2026-11-23）

> 「契约生成与权限配置**完全独立**。默认的权限配置只是默认：**没在里面的一律强制审核**，
> 在里面的按配置决定是否发起审核。希望在 设置 → 业务系统 → 系统接入 → 系统设置 → UI设置 tab
> 的「页面功能按钮」上，按**当前系统 / 当前表单**逐按钮设置（开启审核 / 不需要审核），
> 存为自定义配置，最终与默认**合并**；没设置就走默认。」

落地时被拆成三个明确结论：

| 结论 | 落地方式 |
|---|---|
| 四档（不是两档） | 跟随默认 / 强制审核 / 不审核 / 直接拒绝 |
| 一个系统一个 JSON | `<数据根>/business/approval-overrides/<systemId>.json` |
| 查询 / 查看一律放行 | 不进任何规则、不拦截（"只要录到了就能查"） |
| 改动作立刻生效 | RPC 写完 `await refreshBusinessCatalog()`，策略版本随之变化 |
| SaaS 下自定义不生效 | 云端下发为准；RPC 直接拒绝写、编译期不读本地档位 |

### 22.2 数据流（三段，缺一不可）

```
① 设置页（UI设置 tab · 页面功能按钮）
     reflectActions → 每个按钮带 toolId / override / effective
     点四档之一 → business/approvalOverridesSet { systemId, toolId, effect }
                                    │
② 档位文件（独立于契约）            ▼
     <数据根>/business/approval-overrides/<systemId>.json
     { "version": 1, "systemId": "…", "updatedAt": 0, "ops": { "<toolId>": "approve|pass|block" } }
                                    │
③ 编译（与默认合并）                ▼
     compileApprovalPolicy(config, { overrides })
       rules = [ overrideRulesOf(overrides), ...config.rules, ...defaults 规则, catch-all ]
       policyRevision = local-policy-<configHash> +  ov-<overridesHash>
```

- **顺序即语义**：`decideApproval` 是"第一条命中就停"，自定义档位排最前 ⇒ 真正覆盖默认；
- **"没配置就审"由编译期生成，不改 wire**：`defaultAction` 只能是 `pass`，
  所以漏写的写类由 `local-catch-all-write` 兜住（`query` / `export` 明确排除在外）；
- **`block` = `mandatory: true`**：不进人工队列，直接拒（另有审计日志，见 22.5 遗留）。

### 22.3 为什么主键用 `toolId` 而不是 `method + path`

`toolId` = `capabilityId` = `<systemId>.<resource>.<kind>`，是"这个按钮"的稳定身份：

- 改接口路径 / 换 baseUrl / 重录契约 → 档位仍然命中；
- 显示设置里的"隐藏按钮"（`x-dasep-action-hidden`，写进契约）与审批档位（不进契约）
  是**两件互不干扰的事**：一个管看得见，一个管拦不拦。

### 22.4 接口

| RPC | 入参 | 出参 |
|---|---|---|
| `business/approvalOverridesGet` | `{ systemId }` | `mode / systemId / filePath / exists / updatedAt / ops` |
| `business/approvalOverridesSet` | `{ systemId, toolId, effect }`（`effect: null` = 删除该键） | `ok / ops / revision`，失败回 `error` |

- `Get` 回 `filePath`：本地用户可以直接去目录手改（改完下一次判定即生效，不需要重启）；
- `Set` 内部**全量替换**该系统的 `ops`（先读再改一个键再整份写回），写后清缓存 + 刷目录；
- SaaS：`Set` 直接返回「以云端下发为准」，`Get` 仍可读（但 UI 上不生效）。

### 22.5 遗留 / 已定（2026-11-23 用户拍板）

| 问题 | 结论 |
|---|---|
| 存储位置 | **`<数据根>/business/approval-overrides/<systemId>.json`**（一个系统一个文件；放数据根而非 `config/`：`config/` 是随发行版拷过去的模板，这里是运营状态） |
| 系统删除 | **同步删除档位文件**（`business/systemRemove` → `removeApprovalOverrides(id)`；不删会让同名系统重建时"复活旧档位"） |
| `block` 留痕 | **要留**：不建单，但写一条审计 `<数据根>/logs/business-approval-audit.log`（`kind:'write-decision'`，含 t / decision / toolId / table / op / id / ruleId / userId / mode / reason）；`unauthorized` 与判定失败同样留痕；落盘失败不影响裁决 |
| `deny` 与“直接拒绝”谁优先 | **都行**（维持现状：授权 `deny` 在前面直接关掉能力；档位 `block` 是审批侧的"拒绝"） |
| 两条兜底规则重叠 | **没问题**，保持两条（`local-catch-all-write` 只兜未配置的写类；`local-fallback-write-like` 含 export，更宽） |
| 提交/申请类端点未声明 `x-risk-level` 的软提示 | **已落**：见 22.7 |

### 22.6 验收

| 范围 | 结果 |
|---|---|
| `tests/business-approval-config.test.ts` | **36 / 36**（§7 档位优先级 / §8 catch-all / §9 文件读写热改 + 删系统清理） |
| `backend/tests/contract-risk-hints.test.ts` | **7 / 7** |
| business backend 全量 | **181 / 181** |
| `tests/config.test.ts` | **91 / 91** |
| `tsc` common / storage / backend / desktop / business-frontend | 全部 **EXIT=0** |

### 22.7 契约提交时的风险软提示（不阻断）

**为什么**：`save` / `submit` / `apply` 在 derive 时一律被压平成 `create`（`writeVerbOf` 只认
add/create/update/delete），要区分"普通保存 vs 提交"只能靠 `match.risk` —— 而 `match.risk`
只在契约声明了 `x-risk-level` 时才命中。没声明时用户配的规则一条都不生效，
他会以为"规则写错了"，实际是**契约少标一行**。

**做什么**（`openapi-forge/contract-risk-hints.ts#submitRiskHints`，在 `commitDraftContract` 里调用）：

- 扫合并后的 spec：只看**写类**（非 GET/HEAD/OPTIONS）且 `x-risk-level` 缺失 / 空的端点；
- 端点判定"像提交/申请"：path / operationId / summary / `x-i18n.title` 命中
  `submit|apply|approv|audit|confirm|commit|publish|release|redeem|checkout|pay|提交|申请|审批|审核|发布|确认`；
- 命中产一条中文提示（含 `METHOD path` + 建议写法 `x-risk-level: high` + `match.risk`）；
- **不阻断**：契约照常提交，`warnings` 随结果回给两条调用方 ——
  设置页「提交」按钮（`business/contractCommit`，前端显示在成功文案里）、
  技能工具 `openapi_import_contract`（随工具结果回给模型）。

## 二十三、拒绝留痕（审计日志）、拒绝列表与全链路日志（2026-11-23）

### 23.1 为什么要单独一份审计文件

`block` / `unauthorized` / 判定失败的语义是「**不该进人工队列**」，所以**不建审批单**；
但运营与安全仍要能回答「谁在什么时候被拒了什么」。放进普通 `app.log` 有两个问题：
那是给人读的行文本（字段不稳定）、且会随日志按天目录轮转被清理。所以单独一条**结构稳定**的 JSONL。

**与「审核数据」的关系（2026-11-23 用户确认）**：**不放在一起**——

| | 放哪 | 为什么 |
|---|---|---|
| 审核（审批单） | 数据库表 `approval_tasks` | 有状态、有流转、能按系统过滤、能撤回，是"要人来决定"的东西 |
| 拒审（拒绝留痕） | `<数据根>/logs/business-approval-audit.log` | 被拒的操作**根本没建单**（无行可放），且要能机器解析、长期保留 |

**保留策略：只追加、永不自动删**（用户拍板）：

- 不再按 5MB 切段、不再 `rm` 最旧段 —— 这是账本，自动轮转会把用户想留的证据悄悄删掉；
- 量级：5MB 约 2~3 万条，实际一天几条到几十条，一年也就几千行；
- 想清理由用户**手动删文件**（安全：每次写入都是打开-追加-关闭，不长期占句柄，下次有拒绝自动重建）；
- 读取仍**兼容**旧版本已切出来的 `.1/.2/.3.log`：不删就还读得到，删了就没了；
- UI 上直接展示审计文件绝对路径并注明"只追加、不自动清理；想清空直接删这个文件即可"。

记录形状（`ApprovalAuditRecord`，前端直接消费）：

```ts
{ t, kind: 'write-decision', decision: 'block'|'unauthorized'|'judge-error',
  toolId, table, op, id?, ruleId?, userId?, mode: 'local'|'saas', reason }
```

模块：`dasep-common/src/permission-approval/business-approval-audit.ts`
（`approvalAuditPath()` / `appendApprovalAudit()` / `readRecentApprovalAudit({limit?, file?})`，
`limit` 收敛到 0~500，`0` 直接空）。已从 `permission-approval/index.ts` 导出。

### 23.2 裁决处双写：审计文件 + 标准 logger

`backend/src/approval/dispatch.ts` 原来的 `appendDecisionAudit`（手搓 fs 追加）已删除，
改为 `appendApprovalAudit(record)` + `getDefaultLogger('dasep-business-approval').info/warn(...)`
**双写**。三处调用点：`judge-error`（判定抛错，fail-closed）、`unauthorized`（授权拒绝）、
`block`（档位"直接拒绝"）。后两者已带上 `decision.toolId` / `decision.policy.userId` /
`verdict.matchedRule?.ruleId`，便于从日志直接定位是**哪条规则**拒的。

### 23.3 拒绝列表（只读，放在「设置 → 业务审批」子页）

不建单的东西不进审批单列表，所以单独一块：

- RPC：`dasep-business/business/approvalAuditRecent`（`{limit}` → `{filePath, records}`，默认 50）；
- 前端 `frontend/workspaces/approval/settings.tsx`：
  - `load()` 用 `Promise.all` 取 **5 路**（待我审批 / 最近处理 / 系统列表 / 规则摘要 / 拒绝留痕），
    第 5 路 `.catch(() => null)` —— 旧进程没有这个方法时**只少一块**，主列表照常；
  - 渲染位置：审批单列表**之后**一张只读卡（`拒绝留痕 / 最近被拒绝 N 条 / 不建单 · 仅审计`），
    逐行 `时间 · 决策 · 动作用表 · #id · 用户 · 原因 · 规则 id`，底部给审计日志绝对路径；
  - 样式复用 `polCard / polRule / apCode / apHd / stOff`，没有新增 scss。

为什么放这里而不是顶栏审批中心：顶栏页走 `dasep-component` 的 client，而该包有既存无关
tsc 报错（`ComposerPlus.tsx(59,3) sessionId 已声明未使用`），避免把本功能的验收基线和它绑一起。

### 23.4 关键节点日志（统一走 `getDefaultLogger`，落 `app.log`）

本轮补齐的点（都带 `where` 用于反查）：

| 节点 | 级别 | 内容 |
|---|---|---|
| `business-approval-data.ts#resolveEffectivePolicy` | info（同一 `policyRevision` 只记一次） | `policyRevision / rules / defaultAction / overrides` |
| `business-approval-data.ts#effectiveActionOfTool` | warn | 算不出发放状态：`toolId / hasPolicy / mode` |
| `approval/register.ts#buildBusinessWriteRegistrations` | info | `mode / revision / policyRevision / rules / overrides` |
| `business-rpc.ts#approvalOverridesGet` | info | `systemId / mode / exists / count` |
| `business-rpc.ts#approvalOverridesSet` | info / error | 成功：档位数 + 新 revision；失败：错误串 |
| `business-rpc.ts#systemRemove` | info | `systemId / systemCode / overridesRemoved` |
| `openapi-forge/reflect-catalog.ts#readReflectActions` | info | `viewId / systemId /` 每按钮 `kind:toolId:档位->生效` |
| `openapi-forge/contract-commit.ts#commitDraftContract` | warn | 软提示非空：`systemId / version / count` |
| `permission-approval/business-approval-overrides.ts` save/remove | info / warn | 全量替换、删除档位文件 |
| `approval/dispatch.ts` 三处决策 | info / warn | 双写（见 23.2） |

纪律与既有日志一致：**日志失败不影响裁决**（`logger` 内部兜住），且都用 `getDefaultLogger(scope)`
拿同一个文件 sink —— 不另起写入通道。

### 23.5 本轮新增测试

`tests/business-approval-audit.test.ts`（**9 / 9**）：

1. 落盘位置落在 `<数据根>/logs/business-approval-audit.log`；
2. 追加 3 条 → 读回新的在前、字段原样；
3. 没文件时读空（不抛）；
4. `limit=0` 回空、超大 `limit` 只按上限收；
5. 坏行（半行 / 非本 kind / 缺 `t`·`reason`）跳过，好行照读；
6. 未知 `decision` 收敛成 `block`、未知 `mode` 收敛成 `local`；
7. **写得再多也不切段**：6 条各带 2MB reason，不产生 `.1.log`，历史一条不丢；
8. **手删文件安全**：删后读空，下次写入自动重建；
9. **兼容旧切段文件**：旧 `.1.log` 仍接在后面读到，删掉就消失。

### 23.6 验收（本轮）

| 范围 | 结果 |
|---|---|
| `tests/business-approval-audit.test.ts` | **9 / 9** |
| `tests/config.test.ts` + `business-approval-config.test.ts` + 审计 | **136 / 136** |
| business backend 全量 | **181 / 181** |
| `tsc` common / backend / desktop / business-frontend | 全部 **EXIT=0** |

### 23.7 已知边界

- 审计**只追加、不自动清理**（用户口径）；清理由用户手动删文件，UI 上给了路径与说明；
- 拒绝列表在"设置 → 业务审批"子页，不在顶栏审批中心（原因见 23.3）；
- 判定失败（`judge-error`）走 fail-closed 也会留痕，但**不建单**——这类是系统问题，不是权限问题。

## 二十四、两套 id 的换算（2026-11-23，真 bug）

### 24.1 现象

页面按钮「当前生效」全显示 **放行**，而默认配置明写 `create / update / delete → 审批`。

### 24.2 根因：能力 id ≠ 物理工具名

| 用途 | id 形状 | 例子 |
|---|---|---|
| 页面按钮 `toolId` / 档位文件键 | **能力 id** `<system>.<resource>.<kind>` | `sys-mwin3zks-27t.company.update` |
| 审批闸门 `subject.toolId` / 目录 `operations[].toolId` | **物理工具名** | `openapi_oas-sys-mwin3zks-27t_api_archive_company_update_update` |

`decideApproval` 的 L4（`verb` / `risk`）必须经目录反查，目录里只有物理名 ⇒ 拿能力 id 判：
**查不到 ⇒ 所有 verb 规则落空 ⇒ `defaultAction='pass'` ⇒ 显示放行**。

更严重的一半：档位规则编译进 `match.asset.id` 时用的是能力 id，而闸门匹配的是物理名 ⇒
**档位永远命不中**（用户设"不审核"不生效、设"直接拒绝"也不拦）。真实调用因为走物理名，
反而一直是「照默认建单」—— 于是出现"我设的开关没用"和"页面说放行、实际要审"两个方向的错觉。

### 24.3 修法（单一换算点）

`business-approval-data.ts#engineToolIdOf(capabilityId)`：从**部署清单**
（`StoredOp.capabilityId ↔ StoredOp.name`）换算出物理名。三处接入：

1. **编译期**：`resolveEffectivePolicy` → `overridesInEngineIds()` 把档位键换成物理名再编译
   （规则 `match.asset.id` 因此与闸门同形；手改文件里直接写物理名的条目原样保留）；
2. **展示期**：`effectiveActionOfTool` 先换 id 再判定 —— 与真实调用同一套输入；
3. **兜底**：两套 id 都落不进目录 ⇒ 回 `unknown`（**不把"查不到"当"不用审"**），并 warn。

### 24.4 回归测试

`backend/tests/approval-id-mapping.test.ts`（**5 / 5**）：

1. 能力 id → 物理名换算正确；查不到回 `undefined`（不瞎猜）；
2. 没设档位 ⇒ 写类按默认 `approve`（不再误报 `pass`），策略里无 override 规则；
3. 设 `pass` ⇒ 按能力 id 存、用物理名判定也放行，且规则 `asset.id` = 物理名；
4. 设 `block` ⇒ 算 `block`，档位规则排在 `rules[0]` 压过默认；
5. 工具不在目录 ⇒ `unknown`。

同时修了 `policy-conformance.test.ts` 的**测试隔离**：它原先跑在真实数据根上，
用户点过档位会让版本戳多出 `+ov-…`，导致"两条路径同版"的断言误挂。现改为临时空数据根。

### 24.5 验收

| 范围 | 结果 |
|---|---|
| business backend 全量 | **186 / 186** |
| `tsc` common / backend / business-frontend | EXIT=0 |
| business frontend bundle | 已重新 `vite build`（四档 UI 真正进包） |


## 二十五、同一行多次修改：新内容覆盖旧待审单

### 25.1 现场（2026-11-23 用户实报）

> 「修改审批 多次修改，按第一次修改的内容落库？」

查真实库 `C:\Users\Administrator\.dasep\storage\dasep.db`（表 `dasep_approval_task`）实证：
同一行 `id=2124065968878653440` 有 **4 张单**（`AP-20261123-0001 / 0004 / 0007 / 0014`），
入参快照分别是 `1111` / `1111000` / `11110001` / `111100010`，全部 `approved`。

根因两条，叠加就成了用户看到的怪象：

1. **幂等键含 patch 内容**（`hash(subject + keyArgs 摘要 + ownerKey)`）⇒ 用户每改一次内容，
   键就变一次 ⇒ 每次保存各建一张单；
2. **每张单存的是提交时刻的快照**，批准后 `executeLocal` 按该快照执行 ⇒
   「谁后批谁生效」。于是先批早单就会看到"落的是第一次的内容"，而且晚批的过期快照
   还会盖掉更新的内容。

### 25.2 口径（用户拍板）

- 同一行（**同表 + 同 id + 同操作**）已有**待审单** ⇒ 新内容**覆盖**它，
  **单号不变、不另建单**，批准后执行的是**最新**这份内容；
- **不记录"基于哪一版数据"**，不做上游比对 / 冲突拒绝（用户明确否掉）；
- 内容完全没变（重复点保存）⇒ 不覆盖，仍走原来的"复用待审单"路径（不空涨 revision）。

### 25.3 实现

| 层 | 改动 |
|---|---|
| `dasep-common/src/types/approval-task-store.types.ts` | 新增 `ApprovalPendingContentPatch{args?,argsSummary?,diff?,idempotencyKey?,expiresAt?}`；`IApprovalTaskStore` 加**可选**方法 `updatePendingContent?(taskId, content)` |
| `dasep-storage/src/db/approval-task-store.ts` | 实现：先校验 `status='pending'`（已裁决 / 不存在回 `false`），再 COALESCE 更新 `args_json/args_summary/diff_json/idempotency_key/expires_at`，`revision+1`、刷新 `updated_at` |
| `backend/src/approval/dispatch.ts` | 在 `findLive` 短路之后、`createApprovalTask` 之前插入 supersede 分支：`listPending()` 找 `toolName===decision.toolId && business.type===table && business.id===id` 的待审单，命中且内容有变 ⇒ `updatePendingContent(...)`，返回 `approve-required` + 复用单号；覆盖失败（刚好被裁决 / 过期）⇒ warn 后落回正常建单 |

**为什么方法可选（`?`）**：`dasep-core/tests/ticket-approver-guard.test.ts#memoryStore` 与
`dasep-desktop/tests/effect-runner.test.ts#fakeStore` 是两个内存桩，不实现也不会破编译；
走真实 sqlite DAO 的路径自然拿到实现。

**为什么按 `revision+1`**：`updateStatus(taskId, patch, expectedRevision)` 是乐观锁。
覆盖后 revision 前进 ⇒ **覆盖前拿到的 revision 再批会失败**，人不可能批到被替换掉的旧快照。

**为什么不用幂等键判"内容是否变了"**：撞上终态后键会带 `#g<generation>` 后缀
（见 §21 换代逻辑），同一份内容也能算出不同的键。故比较的是**稳定入参**
（`table / id / body / patch / reason`），不比 `changes`（它含 `before`，随数据变）。

### 25.4 回归测试

`backend/tests/approval-supersede.test.ts`（**3 / 3**）：

1. 同一行改第二次 ⇒ 复用同一张单、单号不变、落库快照是最新内容、`revision` 前进；
2. 用覆盖前的 `revision` 审批 ⇒ 失败（乐观锁挡住旧快照）；用最新 `revision` ⇒ 成功；
3. 待审单已裁决（驳回）后再改同一行 ⇒ 另开新单（旧单终态不可批）。

`tests/approval-resubmit.test.ts`（1 / 1，既有）仍绿：同内容重复提交走"复用待审"文案，
没有被新的覆盖分支误抢。

### 25.5 验收

| 范围 | 结果 |
|---|---|
| business backend 全量 | **189 / 189**（186 + 新增 3） |
| `tsc` common / storage / backend | EXIT=0 |
| 生效前提 | 后端新代码需**完全退出并重启桌面客户端**（刷新页面不够） |

### 25.6 落地后追加修：覆盖时改键撞唯一索引（2026-11-23 实报）

> 「第二次编辑的时候报错，没有覆盖第一次发起的编辑申请」
> `修改失败：UNIQUE constraint failed: dasep_approval_task.idempotency_key`

**根因**：第一版覆盖分支把 `idempotency_key` 也改写成"本次算出的原始键"。但唯一索引
`idx_dasep_approval_live` 压在 **`idempotency_key` 单列**上，而同一行的历史单早已占着原始键
（建单路径靠 `#g<代次>` 绕开，见 §21 换代逻辑）。库里实证：

```
AP-20261123-0005 | pending  | 1u8xdrf#g5   ← 要被覆盖的那张
AP-20261123-0014 | approved | 1u8xdrf#g4
AP-20261123-0007 | approved | 1u8xdrf#g3
AP-20261123-0004 | approved | 1u8xdrf#g2
AP-20261123-0001 | approved | 1u8xdrf      ← 原始键在老单上
```

改回 `1u8xdrf` ⇒ UPDATE 撞唯一索引 ⇒ 整条语句回滚（SQLite 语句级原子），所以**数据没被写坏**，
只是这次保存失败、没覆盖成。

**修法**：覆盖**只换内容，不动 `idempotency_key`**。

- 为什么不影响防重放：业务单批准时 `runApprovedEffect` 执行完立刻 `markConsumed`，
  `findLive`（approved 且未消费）在本模块基本不会命中，防重放靠**单据状态**而非键；
- 为什么不再走"同内容落回建单流程"：那条路会拿可能已被占用的键去 INSERT。改成
  **内容相同当场按"已有一张待审单"答复**（不写库、不建单、revision 不空涨）；
- 覆盖调用包了 try/catch：任何写入异常只 warn 并落回建单流程（那边遇到 pending 是"复用"，
  不会再把用户保存打坏）。

**顺手加固**：`approval-channel.ts` 五个方法（respond / revoke / delete / query / expire）
统一 `const a = (args ?? {}) as Record<string, unknown>` —— 同一时段日志里出现过
`ticket/respond 失败 … Cannot read properties of undefined (reading ''taskId'')`（调用方没带 args）。

**回归测试**：`approval-supersede.test.ts` 加第 4 条 —— 内容 A 建单 → 驳回（占住键 A）→
内容 B 建单（pending）→ 再改回内容 A ⇒ 必须成功覆盖 B，不抛错、不另建。全套 **190 / 190**。

## 二十六、页面功能按钮的能力 id 按 method+path 配对（2026-11-23 实报「新增 未知」）

### 26.1 现象

> 截图：UI设置 → 页面功能按钮，`新增 POST /api/archive/company/add` 的"当前生效"显示**未知**，
> 而同一表单的修改 / 删除都显示**需审核**。问：新增 没有审核？

日志直接点破：

```
WARN 工具不在判定目录里，生效动作按未知处理
fields: { toolId: "sys-mwin3zks-27t.Nextjs_original_stack_frames.create",
          engineId: "openapi_oas-sys-mwin3zks-27t_nextjs_original-stack-frames_create" }
```

"新增"按钮绑的是**另一张表**（`Nextjs_original_stack_frames`）的新增能力。

### 26.2 根因

`reflect-catalog.ts#readReflectActions` 取按钮身份时：

```ts
const toolId = dep.ops.find((d) => d.op.kind === kind)?.capabilityId ?? ''
```

只按 `kind` 取**整份部署清单第一条**。清单按录制顺序排，第一条恰是
`Nextjs_original_stack_frames.create` ⇒ 每张表单的「新增」都绑到它：

- 该能力不属于本表单 ⇒ 换算出的物理工具名不在本表单目录 ⇒ `effectiveActionOfTool` 返回 `unknown`；
- 用户在这行选的档位也写在这个错误能力上 ⇒ 规则永远命不中真实调用。

修改/删除没露馅，纯属清单里这两个 kind 的第一条正好就是本表的。

**注意**：`unknown` **不等于放行**。`effectiveActionOfTool` 的纪律是"两套 id 都查不到 ⇒ 不猜，
回 `unknown`"；真正的写闸门走的是目录 `bindings`（`deployedNameOf(kind, path)` 按 kind+path 配对，
本来是对的），所以「新增」的保存照样按默认 `create ⇒ approve` 建单。

### 26.3 修改

抽出纯函数 `deployedCapabilityIdFor(ops, kind, method, path)`：

1. **method + path 精确配对**（路径忽略大小写、去尾斜杠）→ `matched: 'route'`；
2. 对不上才退回"按 kind 取第一条"→ `matched: 'kind'`，并由调用方**打 warn**
   （出现这行就说明档位可能绑错按钮）；
3. 都没有 → `matched: 'none'`，身份留空（不猜）。

### 26.4 验证（真实数据实跑）

```
company.create  => approve
company.update  => approve
Company.delete  => approve
readReflectActions ops:
  create:sys-mwin3zks-27t.company.create:-->approve
  update:sys-mwin3zks-27t.company.update:-->approve
  delete:sys-mwin3zks-27t.Company.delete:-->approve
```

三个按钮现在都指向**本表自己的能力**，默认口径均为"需审核"。

### 26.5 回归测试

`backend/tests/reflect-action-toolid.test.ts`（**4 / 4**）：本表 create 按 path 命中（不是清单第一条）、
修改/删除同样按 route 命中（尾斜杠/大小写不影响）、route 对不上才退回 kind 且标记 `kind`、
没有该 kind 回 `none`。全套 **194 / 194**。
