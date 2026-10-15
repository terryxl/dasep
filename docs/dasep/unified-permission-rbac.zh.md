# DASEP 统一权限体系（RBAC + 授权 + 审批）：组织层级 · 资源分类 · 云端 MCP 聚合

> **本文与 [`permission-model.zh.md`](./permission-model.zh.md) 的分工**（避免两份文档谁权威的漂移）：
> - `permission-model.zh.md` §1–§6：**系统权限**（本机能力边界、三档、沙箱围栏）—— 本文不重复。
> - `permission-model.zh.md` §7：**五源合流铁律**（`hide > deny > ask > allow`、meet 单调、单决策单审批）—— 本文**继承**，不重写。
> - **本文负责 §7 缺的那一半**：① **组织层级（商户/部门/团队/个人）**；② **资源分类与授权面**（含三方业务系统 / MCP）；
>   ③ **资产安装生命周期与审批**（自装技能自动发起审批）；④ **云端统一 MCP 暴露与管理员接口授权**；
>   ⑤ 与之配套的**契约升级清单**与**落地顺序**；
>   ⑥ **云端下发的「当前用户权限对象模型」**（字段级契约 —— **mock 依此构造**），见 **§六**。
> - 策略语义归 [`plugin.zh.md`](./plugin.zh.md) §0.2 / §1.5 / §1.7 / §1.8；HITL 实现归 [`business-approval.zh.md`](./business-approval.zh.md)。
>
> **范围口径**：本文是**设计稿（未落地）**。`permission-model.zh.md` §7 已声明「云端 E 系列本轮先不做」，
> 本文属同一批，**写设计不写代码**；但契约层缺口（§7.6 #4 的 kind 缺失等）建议**先补契约、后补实现**。
>
> **本轮复核（2026-10-14）**：对初稿做了「逐条读源码」核验，结论见 **§十一**。
> 一句话：**契约缺口 G1–G6 全部属实**；§1.2 的措辞建议**已被采纳**（`plugin.zh.md` §0.2 已写入，见 §1.2）；
> 另发现 **7 处需修正/补充**（C1–C7），其中 **C1（网关不能承载「服务端二次校验」）与 C2（清单版本必须与角色变更同源）影响架构选型，建议先看**。

---

## 〇、一句话结论

**在现有「五源合流」之上，缺的不是又一个判定器，而是三样东西：
① 授权主体的「层级与继承规则」；② 资源的「统一分类与授权面」；③ 资产从安装到使用的「生命周期闸门」。**

三条定调（已与产品确认）：

1. **层级维持三层：商户 → 部门 → 个人**；**团队 = 角色组，是可被授权的标签集合，不构成第四层实体**
   （对齐 `plugin.zh.md` §0.2「角色不构成第四层」）。授权按「部门默认 → 角色并集 → 个人覆盖」求解。
2. **数据级授权做两级**：**动作级**（哪个 action 可用）+ **数据范围标签**（如 `dept-self` / `all` / `region:cn-east`），
   具体过滤器由**连接器实现侧**解释。云端**不**落地行级规则表达式。
3. **安装即审批 + 首次使用再确认**：来源决定是否必审；审批通过后计入授权清单；首次调用若命中高危动作再走一次使用审批。
   云端 MCP 聚合**逐工具授权**（每个上游业务系统 action = 一个 MCP 工具 = 一个 `AssetRef`）。

---

## 一、与现有架构的对齐与升级

### 1.1 现有已定（勿推翻，本文在其上扩展）

| 已定项 | 出处 | 本文如何用 |
|---|---|---|
| 层级维度 `租户 → 部门 → 用户` 树形；**角色是扁平标签，不构成第四层** | `plugin.zh.md` §0.2 | ✅ **保留**。团队落地为「角色组」= 一组角色的命名集合 |
| 五源合流：系统权限 / rbac / entitlement / approval / guardrail → **meet** → 单决策单审批 | `permission-model.zh.md` §7.2 | ✅ **继承**。本文新增的「层级求解」在 rbac 源**内部**完成，不新增第六源 |
| `rbac` 是授权判定唯一 owner；`canUse(kind, name)` 只读内存、fail-closed | `dasep-rbac/src/service/authorization.ts` | ✅ **扩展其入参**（见 §3.5），不改其「唯一 owner」地位 |
| 三层前置校验：资产白名单 → 角色权限 → 员工开关 | `plugin.zh.md` §4 第 8 项⑤ | ✅ 本文把「层级求解」嵌进第 2 层 |
| 四个作用层次：A 工具调用 / B 装配期裁剪 / C 云端服务 | `permission-model.zh.md` §7.3 | ✅ 本文资源分类按这三层归位（§3.6） |
| 客户端不可信：云端资产必须服务端二次校验 | `permission-model.zh.md` §7.4 | ✅ 云端 MCP 聚合层由此获得正当性（§5） |

### 1.2 「团队 = 角色组」的措辞 —— ✅ **已被采纳（已落地在文档层）**

`plugin.zh.md` §0.2 原文只写「层级决定资源归属与隔离范围，只有租户 / 部门 / 用户三层」。

**复核结果：该节现在已写入本文的建议**（2026-10-14 核对）：

```
- **层级**决定资源归属与隔离范围，只有租户 / 部门 / 用户三层。
- **角色**是挂在用户上的标签集合，用于批量授权，**不构成第四层**。
  - **团队（Team）= 角色组**：一组命名角色的集合，**可被授权**（作为主体批量下发，含跨部门组队），
    但**不是层级实体** —— 团队不拥有资源、不参与隔离范围计算。一个用户可属多个团队，权限取并集后再被个人覆盖。
  - 完整的主体模型与授权求解顺序（商户 → 部门 → 团队 → 个人，`deny` 优先、`mandatory` 不可解）
    见 [`unified-permission-rbac.zh.md`](./unified-permission-rbac.zh.md) §2。
```

⇒ **本节不再是「待确认的建议」，而是「已生效的既有措辞」**（本文即被反引为权威源）。
保留本节的价值只剩一条：**记录该措辞为什么长这样**（团队跨部门 ⇒ 不能是层级实体，否则「资源属于谁 / 隔离范围怎么算」无解）。
**后续如需修改，改动点在 `plugin.zh.md` §0.2，本文只做同步** —— 避免两处各写一份定义。

---

## 二、主体模型：层级 × 团队 × 个人

### 2.1 四类主体（三个层级实体 + 一个标签集合）

```mermaid
flowchart TB
  M["🏢 商户 / 租户<br/>merchantId（SaaS 一级隔离边界）"]
  D1["🏬 部门 A<br/>departmentId"]
  D2["🏬 部门 B"]
  U1["👤 用户 1<br/>userId"]
  U2["👤 用户 2"]
  T1["🏷 团队 / 角色组<br/>teamId = {role…}（可被授权）"]
  R1["🎭 角色<br/>roleId（权限模板）"]

  M --> D1
  M --> D2
  D1 --> U1
  D1 --> U2
  T1 -.授权.-> U1
  T1 -.授权.-> U2
  R1 --> T1
```

| 主体 | 标识 | 是层级实体？ | 可被授权？ | 说明 |
|---|---|---|---|---|
| **商户 / 租户** | `merchantId` | ✅ 根 | ✅（商户级默认） | SaaS 一级隔离；跨商户**永不可见** |
| **部门** | `departmentId` | ✅ | ✅（部门级默认） | 树形可嵌套（可选）；**继承方向向下** |
| **用户** | `userId` | ✅ 叶子 | ✅（个人级，最高优先） | 最终判定主体 |
| **团队 / 角色组** | `teamId` | ❌ **不是** | ✅（作为**主体批量**下发） | = 一组 `roleId`；跨部门可组队；不拥有资源 |
| 角色 | `roleId` | ❌ | ❌（不直接授资源） | 权限模板；通过团队或直接挂用户生效 |

> **为什么团队不做层级实体**：层级实体要参与「资源归属 + 隔离范围」计算（`plugin.zh.md` §0.2），
> 而团队的典型形态是**跨部门临时组队**（如「Q3 财报专项组」包含财务 + 法务 + IT 的人）。
> 若团队成为层级实体，就会出现"资源属于谁、按组织树怎么隔离"无法回答的问题。
> 做成**标签集合**则天然支持「可被授权 + 跨部门 + 一人多团队」。

### 2.2 ⭐ 授权求解顺序（三层继承，越靠下越细）

```
① 商户级默认（merchant policy）      ← 最粗，兜底
② 部门级授权（departmentId）          ← 部门树的默认值
③ 团队/角色并集（teams → roles）      ← 批量下发的等效层
④ 个人级授权（userId）                ← 最细，可覆盖
─────────────────────────────────────────────
结果 = deny 优先合并（见 §2.3）
```

**求解规则（建议升为不变量）**：

1. **顺序只解决「谁更具体」，不解决「谁能放宽」**。个人级**可以**覆盖部门级 —— 这符合「个人是最终主体」。
2. ⚠️ **但个人级不得放宽上层（商户 / 部门）的硬约束**。上层可标记 `mandatory: true`（如「合规黑名单连接器」），
   该标记下的 `deny` **任何下层都无法解除**。**`mandatory` 是「主体层级属性」，不是「商户层独有」**（见 §2.3 修正 1）。
3. **`deny` 优先于 `allow`**（对齐 `plugin.zh.md` §4 第 8 项③「`allow/deny` 双向，`deny` 优先」）。
   合并算子：先把所有命中的条目按序收集 → **任一 `deny` ⇒ 结果 `deny`**。
4. **多团队并集 = `allow` 取并、`deny` 取并**，然后交给规则 3。
   ⚠️ 当同一资源对同一用户存在**多条** `allow` 时，**必须按「交集（最窄）」合并 `actions` 与 `dataScope`**，
   不能任取一条 —— 否则「部门给全量导出、团队只给单条查询」会被放宽成全量导出（见 §2.3 修正 2）。
5. **求解结果必须带 `trace`**（命中哪几条、各来自哪层），落审计。
   合规场景要能回答「他为什么能用这个」/「为什么不能用」（`permission-model.zh.md` §7.2 规则 5 的延伸）。

### 2.3 求解伪码（可直译为 `dasep-rbac` 的纯函数）

> **⚠️ 本节已按复核修正**（2026-10-14）。初稿伪码有 **两处会放宽权限** 的漏洞，与「`deny` 优先 + 最严者胜」自相矛盾。
> 修正点已内联标注「修正 1 / 修正 2」。

```ts
type Effect = 'deny' | 'allow'
type Layer = 'merchant' | 'department' | 'team' | 'user'

interface GrantRule {
  subject: { kind: Layer; id: string }
  assetId: string                        // 或 kind + name 通配
  effect: Effect
  mandatory?: boolean                    // ★ 仅**上层**（merchant/department）可设：下层不可解
  dataScope?: DataScope                  // 见 §4.3
  actions?: readonly string[]            // 动作白名单；缺省 = 全部
  expiresAt?: string                     // 临时授权
}

interface SubjectContext {
  merchantId: string
  departmentId: string
  departmentPath: readonly string[]      // ★ 部门树祖先链（含自身）；修正 1 需要
  teamIds: readonly string[]
  userId: string
}

/** ★ 修正 1：主体匹配 —— 部门必须按「祖先链」匹配，不是只比 departmentId。 */
function subjectMatches(ctx: SubjectContext, r: GrantRule): boolean {
  switch (r.subject.kind) {
    case 'merchant':   return r.subject.id === ctx.merchantId
    case 'department': return ctx.departmentPath.includes(r.subject.id)  // 子部门也命中
    case 'team':       return ctx.teamIds.includes(r.subject.id)
    case 'user':       return r.subject.id === ctx.userId
  }
}

/** ★ 修正 2：多条 allow 必须取「交集（最窄）」，不能任取一条。 */
function narrow(a: AllowDecision, b: AllowDecision): AllowDecision {
  return {
    effect: 'allow',
    actions:   intersectActions(a.actions, b.actions),     // 缺省 = 全集
    dataScope: narrowerScope(a.dataScope, b.dataScope),    // 'all' ⊓ 'dept' = 'dept'
  }
}

/** 纯函数：不吃 IO，在已拉取的清单上求值。 */
function resolve(ctx: SubjectContext, assetId: string, rules: readonly GrantRule[]): Result {
  // ① 候选过滤：**必须含 asset 匹配**（初稿漏了 —— 会对无关规则求值）
  const hits = rules.filter(r =>
    r.assetId === assetId && !expired(r) && subjectMatches(ctx, r))
  // 注：`r.kind + r.name` 通配形态同理，此处略。

  // ② ★ 修正 1：mandatory 的 deny 来自**任意上层**（merchant / department），不是只有 merchant
  const mandatoryDeny = hits.filter(r =>
    (r.subject.kind === 'merchant' || r.subject.kind === 'department') &&
    r.effect === 'deny' && r.mandatory)
  if (mandatoryDeny.length > 0) return { effect: 'deny', trace: mandatoryDeny }

  // ③ deny 优先（任意层、任意一条）
  const denied = hits.filter(r => r.effect === 'deny')
  if (denied.length > 0) return { effect: 'deny', trace: denied }

  // ④ 只剩 allow ⇒ ★ 修正 2：逐层收敛，层内取交集
  const allows = hits.filter(r => r.effect === 'allow')
  if (allows.length === 0) return { effect: 'deny', trace: [] }   // fail-closed
  let merged: AllowDecision | undefined
  for (const layer of ['merchant', 'department', 'team', 'user'] as Layer[]) {
    for (const r of allows.filter(x => x.subject.kind === layer)) {
      merged = merged ? narrow(merged, r) : { effect: 'allow', actions: r.actions, dataScope: r.dataScope }
      if (merged.actions && merged.actions.length === 0) return { effect: 'deny', trace: allows }
      // ↑ 动作交集为空 ⇒ 等价于 deny（避免"给了个空壳授权"却显示为已授权）
    }
  }
  return { ...merged!, trace: allows }
}
```

> **补充口径 A（`mandatory` 的可信度）**：`mandatory` 是**策略语言**，不是**安全边界**。
> 它约束的是「管理员不能用界面把平台设的合规限制关掉」；真正的边界是**云端二次校验**（§5.2 约束 1）。
> 但客户端仍应严格实现 —— 否则会出现「界面显示已拦截、实际照发」的**假安全**（比不拦更糟）。
>
> **补充口径 B（`trace` 与零存储的交互）**：`trace` 会透出「本条来自 dept-grant#42」这类**授权拓扑**。
> 它在客户端只用于**本地 UI 解释**；**上报云端审计时必须先降级为不透明 id 或哈希**，
> 否则遥测会回流「谁被拒了、商户有哪些规则」的全貌（与 §3.2 G3「客户端不持有规则集」同源）。
>
> **`no rule ⇒ deny`（fail-closed）** 与现有 `authorization.types.ts` 口径一致：
> 「清单未就绪时 `canUse` 恒 `false`」。**别改成默认放行** —— 那是把权限模型变成装饰。

---

## 三、资源模型：统一分类与授权面

### 3.1 资源总表（用户点名的五类 + 补齐的两类）

| # | 资源 | 现状 kind | 归属 | 授权面 | 主战场层次 |
|---|---|---|---|---|---|
| R1 | **商户自创提示词** | `prompt` ✅ | 本地资产 | 部门/团队/个人 | **B 装配期裁剪** |
| R2 | **技能（skill）** | `skill` ✅ | 本地资产 | 同上 + 来源控制 | **B + 安装闸门** |
| R3 | **预设技能包（agent-pack）** | `agent-pack` ✅ | 本地资产 | 整包授权，内部资产展开 | **B** |
| R4 | **连接器** | `connector` ✅ | 本地配置 + 云端模板 | 连接器实例级 + action 级 | A + B |
| R5 | **MCP（外部 MCP Server 工具）** | `connector`（建议拆出） | 本地连接配置 | 按桥接后的工具 | A + B |
| R6 | **三方业务系统（增删改查 + 审批 + 数据级）** | ⚠️ **无 kind** | 云端聚合 | **动作级 + 数据范围标签** | A + **C** |
| R7 | **外部技能连接器（第三方市场/用户自装）** | ⚠️ **无 kind / 无来源态** | 混合 | 来源分档 + 安装审批 | **安装闸门 + B** |

### 3.2 契约缺口（必须补，否则一切无从表达）

对照 `dasep-common/src/types/authorization.types.ts` 与 `dtos/authorization.dto.ts` 的实际形态：

> **✅ 复核结论（2026-10-14，逐条读源码）：G1–G6 全部属实。** 复核证据见本节末。

| # | 缺口 | 现状 | 建议 |
|---|---|---|---|
| G1 | **`AuthorizedAssetKind` 只有 4 种** | `'skill' \| 'connector' \| 'prompt' \| 'agent-pack'` | 新增可授权动作的 kind；**本文建议统一名 `'operation'`**（见 §3.4 命名裁决）；§六 **收敛为 5 种**（原 4 种 + `'operation'`）—— `module` / `view` **只作目录、不落授权**（§6.2 裁决） |
| G2 | **`AuthorizationEntry` 无主体维度** | 只有 `assetId/kind/name/grantedAt/expiresAt/actions/includes` | 增 `subject`（层级/团队/个人）、`effect`（allow/deny）、`mandatory`、`dataScope`、`sourceOrigin`（见 §4.3/§4.4） |
| G3 | **DTO 头部三 id 是「当前用户快照」，不是规则集** | `AuthorizedAssetsDto { merchantId, departmentId, userId, revision, fetchedAt, assets }` | 「按当前用户拉**已求值**的扁平清单」这一设计**要保留**（判定只读内存、无 IO ★）。**但**云端需**额外**下发**规则集**供管理员界面展示与回溯，或在下发时把 `trace` 一并压进条目。⚠️ **`revision` 的语义必须与「角色/团队变更」同源**（见 §3.5 修正 C2） |
| G4 | **无资产来源/安装态** | `AuthorizationEntry` 无 `origin` | 增 `origin: 'official' \| 'market' \| 'local-import' \| 'cloud-aggregated'` + `installState`（§4.4） |
| G5 | **`connector` 的 action 白名单过粗** | `actions?: readonly string[]` | 表达力够用（动作级），**但缺数据范围**；与 §4.3 的 `dataScope` 合流 |
| G6 | **无「待审批」条目形态** | `AuthorizationEntry` 全是已生效授权 | 待审条目是**另一张表**（`dasep-installations` / 审批单），**不要塞进授权清单**（否则判定要过滤状态，慢且易错） |

> **G3 的关键取舍**：**「已求值清单」与「规则集」是两个东西**，别混。
> - **已求值清单**（下发到客户端）：扁平、只含**该用户最终命中的条目** → 判定只读内存、零 IO。**保留现设计**。
> - **规则集**（留在云端 + 管理员界面）：完整的「主体 × 资源 × effect × 条件」矩阵 → 供授权管理与审计。
> - 客户端**不持有**规则集（既省内存，也避免把「谁被拒了」的全貌暴露到本机）。

**✅ G1–G6 的复核证据**（读的是当前工作区代码，不是文档转述）：

| # | 复核方式 | 结果 |
|---|---|---|
| G1 | `authorization.types.ts` 的 `AuthorizedAssetKind` 字面量联合 | ✅ 确为 4 种，无 `tool`/`operation`/`rpc`/`mcp` |
| G2 | 逐字段比对 `AuthorizationEntry` | ✅ 无 `subject`/`effect`/`mandatory`/`dataScope` |
| G3 | 逐字段比对 `AuthorizedAssetsDto` | ✅ 头部三 id + `revision`/`fetchedAt` + `assets[]`，**无规则集字段** |
| G4 | 同上 | ✅ 无 `origin` / `installState` |
| G5 | 同上 | ✅ `actions?: readonly string[]` 存在，无并列的 `dataScope` |
| G6 | 同上 | ✅ 只有已生效条目形态 |

### 3.3 复核补充：`authorization.types.ts` 的 API 需要「补形」而非「换形」

复核时顺手对了一遍**现有实现的真实形状**，有两条必须写清楚，否则落地时会走偏：

**（1）现有 `AuthorizationAccess` 的语义是「扁平清单 + 包含关系」，本次要加的是「主体 + 效果」。**

现状（`createAuthorizationAccess(entries, revision)`）提供的是**纯读面**：`list/listByKind/get/can/canUse/canUseBy/revision/size`
—— 它假设「清单里的条目都是**给当前用户的、已生效的 allow**」。本次新增的 `subject`/`effect`/`mandatory`/`dataScope`
**不能挤进这个读面**，否则 `canUse(kind,name)` 的含义会被污染（它会变成「存在一条 allow 吗」，但仍要再跑 `resolve`）。

⇒ **建议分层**：
- **`AuthorizationAccess`（保留）**：只表达「已求值清单的读面」；它对 `resolve()` 的输出做**缓存**。
- **`GrantRule[]` + `resolve()`（新增）**：完整规则与求值；输入是主体上下文，输出是**可直接喂给 `AuthorizationAccess` 的扁平条目**。
- 即：`resolve` → 得到 `AuthorizationEntry[]` → `createAuthorizationAccess(...)` → `canUse`。**一条流水线，两个阶段**，
  上层插件只调 `canUse`，**不感知 `resolve` 的存在**（`dasep-rbac` 内部完成）。

**（2）`ready()` / `refresh()` 的语义要在文档里定死，因为它决定「fail-closed 何时触发」。**

现状：`refreshAuthorizations(ctx)` 走「云端 → 内存 + 快照」，失败则「快照 → 无」；`canUse` 只读内存、未就绪恒 `false`。
⇒ **「未就绪」有三种完全不同的原因**，UI 文案与运维动作都不同，**不能合并成一句「无权限」**：

| 原因 | 判定 | 该给用户看什么 | 该做什么 |
|---|---|---|---|
| **未登录 / 无租户** | 无 `merchantId` | 「请先登录企业账号」 | 引导登录 |
| **拉取失败但有快照** | `fetchedAt` 旧、`ready()=true` | 「权限可能不是最新」（软提示，**不阻断**） | 后台退避重试 |
| **拉取失败且无快照** | `ready()=false` | 「权限未就绪，暂时无法使用受控资产」 | 重试 + 高优提示管理员 |

⚠️ 第三行是**最容易做错**的：如果静默 `deny`，用户会认为「技能坏了 / 买的功能没了」。
`permission-model.zh.md` §7.8 #3 已挂此待决（「全 fail-closed vs 按资产类型分级」），**本文倾向全 fail-closed，
但必须显式提示原因**（即：**决策 fail-closed，文案不要 fail-silent**）。

### 3.4 命名裁决：为什么建议 `'operation'`（原 §5.4 提前）

`permission-model.zh.md` §7.6 #4 与 §7.8 #1 都挂着同一个待决：**「内部工具 / 云端 RCP」用什么 kind 纳管**。
初稿在 §5.4 给的建议是「新增 `'operation'`（或 `'tool'`）」—— **本文复核后明确收敛为 `'operation'`**，理由：

| 候选 | 评价 |
|---|---|
| `'tool'` | ⚠️ 与内核既有概念**正面冲突**：`exec.name` 层面的「工具」包含 `read`/`write`/`pwsh`/`web_search` 等**系统工具**，它们**不可被业务授权**（归 `skill-guard` 三档管）。用 `'tool'` 会让「业务可授权动作」与「系统工具」在同一词上打架 |
| `'rpc'` | ⚠️ 只覆盖云端 RCP，覆盖不了「本地连接器的 action」（同样是业务动作，也走同一套授权） |
| **`'operation'`** ✅ | 语义 = 「**一次可被授权的业务操作**」，同时容纳 `connectorId.action`（本地/云端）与 RCP 端点；与内核「工具」概念无重叠 |

**配套口径**（与 §5.4 一致）：
- `connector` = **容器**（连接器实例本身，含配置与凭据）；`operation` = **容器内的可授权动作**。
- 命名空间 `connectorId.action` 与 `dasep-connector-mcp` 已定的前缀规则**完全一致** ⇒ 桥接层**无需改动**。
- ⚠️ **名一旦定就难改**（会进 DTO / 云端 / 客户端 / 审计日志），所以**先拍板再写代码**（本文 §十一 C6）。

### 3.5 ⭐ 清单版本与失效（原稿缺失，复核补充 —— 修正 C2）

G3 里的 `revision` 初稿只当它是「拉取批次号」。但**权限体系有一个致命的时序问题**初稿没写：

> **清单一变，正在跑的会话就带着过期权限。**

具体风险：装配期（B 层）已按旧清单把某技能/工具**注入进会话**；此时管理员在云端**撤销**了该授权。
下一次云端拉取（`refreshAuthorizations`）会更新内存清单，但**当前会话的上下文里那段提示词 / schema 还在**
（上下文是**装配时**快照的，不会因为内存变了自动重写）。⇒ 会出现「已撤销但仍能调」的窗口。

**建议（三条，按成本从低到高）**：

1. **`revision` 语义定死为「授权集合的内容版本」**，且必须**与角色/团队成员变更同源**（同一事务里自增）。
   ⚠️ 若 `revision` 只反映「资产目录」变更、**不反映「张三被移出团队」**，热更新就会静默失效 ——
   这是复核发现的具体隐患（C2）。
2. **会话级授权快照 + 版本戳**：会话记录「装配时的 `revision`」；`revision` 变化时**不静默失效**，而是
   ① 在下一次 **A 层判定**（`pre-execute`）时**按新清单重新求值**（A 层本就零 IO 读内存 ⇒ 天然最新）；
   ② 若新清单**收窄**了已注入内容，**在下一次用户输入前重装配一次**（或至少发一条「权限已变更，本次会话的 X 已失效」提示）。
3. **撤销的语义分级**（建议写进契约）：
   - `allow → deny`：**立即在 A 层生效**（下一次调用即 `deny`）；已注入内容**不追溯**，但要在 UI 标「已失效」。
   - `deny → allow`：**下一次装配**才可见（不主动往会话里塞东西 —— 否则等于云端往活跃会话推内容，越权风险）。
4. **离线/失败语义沿用现契约**：`refreshAuthorizations` 拉取失败时**用最后快照**；**再失败**才退回「空清单 = 全 deny」。
   ⚠️ **不要退回「空清单 = 全 deny 但静默」** —— 会让用户以为技能坏了。应**显式提示「权限未就绪」**（对齐 `permission-model.zh.md` §7.8 #3）。

### 3.6 资源分类的落地位置（按三层归位）

| 资源 | B 装配期裁剪（主） | A 运行期拦截（兜） | C 云端二次校验 |
|---|---|---|---|
| 提示词 / 技能 / 技能包 | ✅ `filterVisible` 裁掉注入 | ✅ 兜"裁漏了" | — |
| 连接器 / MCP | ✅ 裁 schema（未授权连接器的工具不出现在清单里） | ✅ `pre-execute` 判定 | ✅（云端聚合时） |
| 三方业务系统 action | ✅ 裁工具清单 | ✅ `pre-execute` + 数据范围注入 | ✅✅ **必须**（客户端开源） |
| 外部技能连接器 | ✅ 裁 + 安装闸门 | ✅ | ✅（市场下发时） |

---

## 四、授权面细化

### 4.1 提示词（商户自创）

- **归属**：创建者所在部门；可**逐级下发**（部门 → 子部门）。
- **授权主体**：部门 / 团队 / 个人。**不授权给商户级**（除非做成"公司规范"，见下）。
- **公司级提示词**：`plugin.zh.md` §7.6 #7 提到「公司部门提示词」路径已定（`prompt-library` 是 `AssetRef`）。
  建议加一个 `scope: 'company' | 'department' | 'personal'` 字段：`company` 的提示词默认全商户可见（但仍可被 `deny`）。
- **B 层裁剪是唯一正确位置**：未授权用户的系统提示里**不该出现**这段文本（省 token + 堵提示注入面）。

### 4.2 技能 / 预设技能包

- **技能包 = 授权单元**：`agent-pack` 的 `includes` 已支持"视同授权内部资产"（`createAuthorizationAccess` 的 `includedBy`）。
  **保留此语义**，但补一条：**包内某个高危技能可被单独 `deny`**（`deny` 优先，见 §2.2 规则 3）。
- **`allow_tools` 声明**：`plugin.zh.md` §14 给 `skill-guard` 的职责是「skill 声明 `allow_tools` → 工具过滤器 + 写类强制审核」。
  这与本文的**动作级授权**是同向的：技能声明的 `allow_tools` 是**该技能的上限**，
  用户授权是**在这个上限内再裁**（两者取交集，不互相放宽）。

### 4.3 ⭐ 三方业务系统：两级授权（动作级 + 数据范围标签）

**已确认口径：只做两级，不做行级规则表达式。**

```ts
/** 数据范围：命名标签，语义由连接器实现侧解释。 */
type DataScope =
  | { kind: 'all' }                        // 全部
  | { kind: 'self' }                       // 仅本人
  | { kind: 'dept'; includeSubtree?: boolean }  // 本部门（可选含子部门）
  | { kind: 'named'; tag: string }         // 命名标签，如 'region:cn-east' / 'team:finance'
```

**动作级 × 数据范围的二维授权**：

| 动作（示例） | 默认数据范围 | 需审批？ | 备注 |
|---|---|---|---|
| `querySalesOrder` | `dept` | ❌ | 查询类默认放行 |
| `createPurchaseApply` | `self` | ✅ | **写类强制审核**（对齐 `skill-guard` 的既有职责） |
| `updateCustomer` | `dept` | ✅ | 写类 |
| `deleteOrder` | `self` | ✅✅ | 高危：需**双人**（策略可配） |
| `exportFinancials` | `named` | ✅ | **导出=数据出境**，最敏感 |

**关键设计**：

1. **`dataScope` 由云端下发、连接器实现侧解释**。DASEP 只传标签，**不拼 SQL**。
   —— 避免"客户端拼过滤条件可被改"的越权风险（`permission-model.zh.md` §7.4 客户端不可信）。
2. **云端必须二次校验**：客户端传的 `dataScope` 只是**意图**，云端按会话身份**重新求值**。
   客户端声明 `all` 而云端只给 `dept` ⇒ 云端按 `dept` 过滤（**不报错、静默收窄**，避免暴露授权规则）。
3. **动作级联**：`delete*` 隐含需要 `update*` 与 `query*` 的授权（避免"能删不能看"的怪状态）；
   这条**建议放进云端规则**，不要在客户端做（客户端会被人改）。
4. **写类默认需审批**已在 `skill-guard` 有实现母本；本文只需把"审批策略"接到 §5 的 HITL 四层粒度。

### 4.4 ⭐ 外部技能连接器：来源分档（安装闸门的基础）

**已确认口径：安装即审批 + 首次使用再确认。**

```ts
type AssetOrigin = 'official' | 'market' | 'cloud-aggregated' | 'local-import'

/** 来源 → 安装是否必审（建议默认表，可由商户策略覆盖）。 */
const INSTALL_APPROVAL_BY_ORIGIN: Record<AssetOrigin, 'auto' | 'required'> = {
  'official': 'auto',            // 官方内置：免审
  'cloud-aggregated': 'auto',    // 云端统一暴露：管理员已在上游授权（§5）
  'market': 'required',          // 第三方市场：必审
  'local-import': 'required',    // 用户本地导入（拖文件 / 手写 SKILL.md）：必审
}
```

**安装生命周期（六态）**：

```
发现(discovered) → 待审(pending) → 已授权(granted) → 已安装(installed) → 使用中 → 已禁用(revoked)
                        │                                                      ↑
                        └──── 拒绝(rejected) ────────────────────────────────────┘
```

**⭐ 关键：未授权的自动拦截在哪一层做**

| 层 | 拦截动作 | 是否足够 |
|---|---|---|
| **安装期** | 未审/被拒 ⇒ **不落盘 / 不回滚到可执行位置** | ❌ 不够（本地导入的技能文件已在磁盘上） |
| **注册期**（扫描→注册） | 未授权 ⇒ **不注册进技能注册表**（`dasep-skill-registry`） | ✅ 必要 |
| **装配期**（B 层） | 未授权 ⇒ `filterVisible` 裁掉，模型**看不见** | ✅ **主战场** |
| **调用期**（A 层） | 未授权 ⇒ `pre-execute` 硬 `deny` | ✅ **兜底（必须留）** |
| **网络期**（guardrail） | 未授权技能出网 ⇒ 白名单拒绝 | ✅ 纵深 |

> **四层都要做**，但**优先级**：装配期（B）> 调用期（A）> 注册期 > 安装期。
> 理由：B 层裁掉后模型根本不知道有这技能，既安全又省 token；A 层是防"B 层漏了"的必然兜底。

**⚠️ 安装态的归属（已核实）**：现有的 `dasep-installation` **不是**资产管理插件 —— 它的职责是
「实例身份与 Profile」（`instanceId`、租户绑定、心跳、本机角色），**不管资产的安装**。
因此 §4.4 的「资产安装生命周期」需要**新归属**，建议二选一：

| 方案 | 归属 | 优点 | 缺点 |
|---|---|---|---|
| **A（推荐）** | `dasep-asset-market` / `dasep-asset-hub` 内部承载安装态 | 与资产来源天然同源（市场/中心本来就管"装了什么"） | 两个插件都要实现，需统一契约 |
| B | 新建 `dasep-asset-installation` 插件 | 职责单一、契约一处 | 又多一个插件（现已有 36 个） |

> 无论选哪个，**安装态表必须与授权清单分离**（§3.2 G6）：`installState` 是"这个资产在本机的存在形态"，
> `AuthorizationEntry` 是"这个用户能不能用"。**一个是资产维度、一个是主体×资产维度**，混表会让判定带上状态过滤。

**首次使用再确认（已确认口径）**：
- 触发条件：已授权但**首次调用**，且该技能**声明了高危能力**（写文件 / 出网 / 调连接器 / 读凭据）。
- 与「安装审批」的区别：安装审批审的是**资产可信度**（谁做的、要什么能力）；
  首次使用确认的是**这一次的上下文**（在这个会话、对这个数据、现在做）。
- **两者都走同一条 approval 通道**（`dasep-approval`），**别开第二套**（`permission-model.zh.md` §7.2 铁律）。

### 4.5 连接器 / MCP

- **连接器实例级**（`plugin.zh.md` §1.8 的 L1）与**动作级**（L2）都要支持；
  `AuthorizationEntry.actions` 已能表达动作白名单，**实例级**用 `assetId` 区分。
- **MCP 工具命名**：`connectorId.action`（`dasep-connector-mcp` README 已定）→ **与 `AssetRef` 天然对齐**，
  逐工具授权即逐 `assetId` 授权。**不要为 MCP 另造一套授权模型**。
- **MCP 的 `Permission mapping`**：README 已写「MCP 工具 → `AssetRef`，纳入 rbac + Skill `allow_tools`」——**正是本文所需**。

---

## 五、云端统一 MCP 暴露与管理员接口授权

### 5.1 架构（已确认：逐工具授权）

```mermaid
flowchart TB
  subgraph Cloud["☁️ DASEP 云端（闭源，我们运维）"]
    Agg["MCP 聚合网关<br/>（每个上游 action → 一个 MCP 工具）"]
    Reg["工具目录 Registry<br/>toolId = connectorId.action"]
    Authz["管理员授权台<br/>主体 × 工具 × allow/deny + dataScope"]
    Audit["审计/操作日志"]
  end
  subgraph Up["上游三方业务系统"]
    S1["ERP"] 
    S2["CRM"]
    S3["OA"]
  end
  subgraph Client["💻 DASEP 桌面端（开源，可被改）"]
    MCPc["dasep-connector-mcp（入站）"]
    RB["dasep-rbac（判定，只读内存）"]
    B["B 层：filterVisible 裁工具清单"]
    A["A 层：pre-execute 兜底判定"]
  end
  S1 --> Agg
  S2 --> Agg
  S3 --> Agg
  Agg --> Reg --> Authz
  Agg -->|"MCP over Streamable HTTP<br/>+ 会话身份头"| MCPc
  Authz -->|"已求值清单（按用户）"| RB
  RB --> B --> A
  Agg -.->|"★ 服务端二次校验<br/>会话身份 × 工具 × dataScope"| Up
```

### 5.2 ⭐ 四条硬约束（第 4 条为复核新增，**影响架构选型**）

1. **客户端判定只是 fail-fast，云端才是边界**。
   `plugin.zh.md` §1.1 定死桌面版「完全开源，客户可自行编译、修改、二次分发」⇒ 客户端闸门**可被绕过**。
   云端聚合层**必须**按会话身份重新求值（`permission-model.zh.md` §7.4）。
2. **零存储承诺不能破**。`plugin.zh.md` §1.2「SaaS 绝对不做」包括
   ❌ 不中转业务系统请求、❌ 不存原始文档、❌ 不存业务会话内容与工具调用返回报文。
   ⇒ MCP 聚合网关**是"协议转换 + 授权判定"，不是"数据中转存储"**：
   - ✅ 允许：协议转换（业务 REST → MCP）、**流式透传**、授权判定、审计元数据（谁、何时、哪个工具、成功与否）
   - ❌ 禁止：落盘业务返回报文、缓存业务数据、记录工具返回内容
   - ⚠️ **这条会与"审计"诉求冲突**：审计要记"调了什么"，但零存储禁止记"返回了什么"。
     口径建议沿用 `dasep-audit` 的既有克制：**记元数据 + 参数名，不记参数值与返回体**（须开关 + 脱敏）。
3. **凭据归属**：上游业务系统的凭据**留在云端**（网关持有），客户端**不接触**。
   若某客户要求 BYO 凭据，则走 `dasep-vault` 本机托管 + 网关不做凭据落库（`plugin.zh.md` L-6）。
4. ⚠️ **（复核新增 C1）网关「只能拦『调哪个工具』，拦不住『工具内部的数据范围』」。**
   这是初稿 §5.1 图上那条 `Agg -.-> 服务端二次校验` 虚线**表达不出来的结构性事实**，必须先认清再选型：

   - MCP 网关看得到的：**会话身份 + 请求调用的工具名 + 客户端传的参数**（`region:'east'` 等）。
   - MCP 网关**看不到**的：**上游业务系统内部真正的数据边界**（ERP 里这张单属于哪个组织、这个客户归谁）。
     网关**没有**上游的业务数据模型，也**不应有**（有就破 L-5 零存储）。
   - ⇒ 网关的二次校验**只能做到两件事**：
     ① **工具级**：这个身份**能不能调这个工具**（真实、可信、可阻断）；
     ② **参数级**：参数是否**显式越权**（如客户端声明 `all` 但规则只给 `dept` ⇒ 改写/收窄/拒绝）。
   - ⇒ **行级数据过滤的真正落点在「上游连接器实现侧」**：网关把 `dataScope` 标签 + 会话身份**透传**给上游对接层
     （`dasep-connector-*` 的上游适配 / 或上游系统自己的账号体系），由它把标签翻成上游的查询条件。
   - **因此 §4.3 的「两级授权」其实是三段执行**：
     `① 客户端 A 层（意图校验，可绕过）→ ② 网关（工具级 + 参数级，可信）→ ③ 上游连接器（行级，可信但依赖上游支持）`。
   - ⚠️ **对架构的推论**：若某上游系统**不支持**按组织/标签过滤（只能给它账号看全部），
     那么**只能靠「给该用户配一个权限受限的上游账号」**来实现数据隔离（或干脆不接入）。
     ⇒ **接入评估时必须加一问：这个业务系统支不支持细粒度数据过滤？** 不支持的，`dataScope` 就是纸面的。
     **这条建议写进 `dasep-connector-*` 的接入检查清单**，并在管理员授权台上**标注**（避免管理员以为配了标签就隔离了）。
   - 📌 **落地现状核对（2026-10-14）**：`dasep-saas/api/dasep-mcp-server/` 目前只有 NestJS 骨架
     （`app.controller/module/service` + 健康检查，`src/index.ts` 为空，README 为空）；`dasep-connector-hub`
     已有 **WS 长连接网关 + 通用定时器**（"三方业务系统上下行通道"），`dasep-console-api` 也是骨架。
     ⇒ C3（MCP 聚合 + 逐工具授权）**是全新工程**，不是"补几个接口"；且**可以复用 connector-hub 的 WS 通道**做下行，
     不要重造。另：部署侧 `deploy/docker-compose.prod.yml` 与 `deploy/k8s/README.md` **均为 0 字节** ⇒ 运维基线也还没有。

### 5.3 管理员授权台的最小能力面

| 能力 | 说明 | 对应主体 |
|---|---|---|
| 工具目录浏览 | 按上游系统 / connector 分组列出所有 MCP 工具 | — |
| **逐工具授权** | 主体 × 工具 × `allow/deny` +（可选）`dataScope` + `expiresAt` | 商户 / 部门 / 团队 / 个人 |
| **策略模板**（可选） | 「只读包 / 审批包 / 全量包」批量下发（本节列为可选增强） | 部门 / 团队 |
| 审批策略 | 哪些工具需审批、谁批（`role:approvers`）、超时怎么办 | 工具 / 动作 |
| 批量与继承 | 部门级默认 → 个人覆盖；支持批量下发 + 单条覆盖 | 部门 / 团队 |
| 离职回收 | 禁用用户 → 回收全部授权（临时授权自然失效） | 个人 |
| 变更审计 | 每次授权变更发 `dasep/grant/*` 事件 | 全部 |

> **优先级建议**：**先做「逐工具授权 + 部门默认 + 个人覆盖 + 审计」这四件**（覆盖 90% 场景）；
> **策略模板**是效率增强，二期再做（避免一开始就陷进模板体系的设计）。

### 5.4 与「内部工具 / 云端 RCP」的关系

> **本节内容已前移**：kind 命名的完整论证在 **§3.4 命名裁决**（结论：`'operation'`，不用 `'tool'`/`'rpc'`）；
> 相关契约改动在 **§3.2 G1** 与 **落地清单 RB1**。此处只保留结论一句话：
> `connector` = 容器（实例 + 配置 + 凭据），`operation` = 容器内的可授权动作，命名空间 `connectorId.action` 不变。

---

## 六、⭐ 云端下发的「当前用户权限对象模型」（字段级契约 · mock 依此构造）

> **本章解决什么**：§三 给的是**资源分类**（有哪些资源、缺口在哪），§四 给的是**授权面**（怎么授），§五 给的是**云端架构**。
> 但「云端到底把**什么东西**发给客户端」一直只有 `AuthorizedAssetsDto` 一个碎片 —— 4 类资产、没有「操作」与「模块」、没有「审批」。
> 本章把它补全成**一份可直接照着构造 mock 的字段级契约**：客户端要能凭它回答三个问题 ——
> ① **我能用什么**（授权）；② **这是什么**（资产目录：连接器 / 模块 / 操作，给人看）；③ **这次要不要人批、谁来批**（审批）。

### 6.0 三条设计原则（先定，后面每个字段都从它推出来）

1. **一个主体一份快照**。快照按 `(merchantId, departmentId, userId)` **求值后**下发，判定侧**零 IO**（沿用 §3.3 的两阶段流水线）。客户端**不持有授权规则集**（§3.2 G3 不变）。
2. **⭐ 但审批策略是个例外：必须下发。**
   - **授权**下发的是**结果**（「这个人命中了哪些条目」）—— 客户端只需要 `canUse` 判「能不能用」；
   - **审批**下发的是**规则**（「什么操作要人批」）—— 因为**闸门在本地**（A 层 `pre-execute`），**不下发就没法判「这次要不要批」**。
   - 两者形态不同是**刻意的**，不矛盾：授权规则集泄露的是「谁被拒了 / 商户的全部规则」（§2.3 口径 B 禁止）；审批规则泄露的只是「什么要审批」——**这件事员工本来就该知道**。
   - ⚠️ 真正不能下发的是 `trace`（哪条 grant 命中）与「别人被拒了什么」，与审批规则无关。
3. **wire 即领域**。DTO 与 `dasep-common/src/types/*` 同构（现有 `AuthorizedAssetsDto` / `AuthorizedAssetDto` 就是这个范式）——**不发明第二套字段名**，也不为 MCP 单开一套模型（§4.5 已定：逐工具授权 = 逐 `assetId` 授权）。

**逻辑上一份、物理上平包**：

```mermaid
flowchart TB
  subgraph S["UserPermissionSnapshot（逻辑整包 · 共用同一 revision）"]
    A["① 信封 PermissionScope + RevisionStamp"]
    B["② 资产授权 assets —— 能不能用"]
    C["③ 资产目录 catalog —— 这是什么<br/>连接器 / 模块 / 表单 / 操作"]
    D["④ 审批策略 approvalPolicy —— 要不要批、谁来批"]
    E["⑤ 系统权限 permissions / pages"]
  end
  A --> B
  A --> C
  A --> D
  A --> E
  B --> G["五源 meet（tools/pre-execute）"]
  C --> G
  D --> G
  E --> G
```

> **物理上仍是多个端点**（`/api/v1/authorization/assets`、`/api/v1/permissions` 已存在；本章新增 `/api/v1/approval/policy`、
> `/api/v1/authorization/business-tree`（§6.9 全域数映树）），
> 但**建议共用同一个 `revision`**（或并列 `policyRevision`）—— 否则 §3.5 的「热更新」会因两个版本号各自漂移而**静默失效**。
> 若希望强一致，可再收成一个 `/api/v1/permission-snapshot`（整包原子替换）。**这一条待拍板。**

---

### 6.1 信封：主体与版本

```ts
/** ★ 所有按用户下发的清单共用头部（现有 DTO 已有前三项，此处补全）。 */
interface PermissionScope {
  merchantId: string                     // 租户（SaaS 一级隔离）；本地模式 = 'local'
  departmentId: string
  /** ★ 部门祖先链（含自身）。§2.3 修正 1 的 subjectMatches 需要它 */
  departmentPath?: readonly string[]
  userId: string
  /** 角色标签（正交，不构成层级，§2.2） */
  roles?: readonly string[]
  /** 团队 = 角色组（§2.2 ③ 层的批量授权来源） */
  teamIds?: readonly string[]
}

interface RevisionStamp {
  /** 已求值清单的内容版本；★ 必须与「角色 / 团队成员变更」同源（§3.5 / C2） */
  revision: string
  /** ★ 策略版本（审批策略 + 授权策略）。与 revision 并列而非合并 —— 便于分别缓存与回溯 */
  policyRevision?: string
  fetchedAt: string                      // ISO 8601
}
```

⚠️ **`departmentPath` 为什么可选却又建议必须下发**：没有它，客户端**只能**对「精确等于本部门 id」的规则求值，
部门树的**向下继承**就退化成「云端单方面算好的事」；而 §3.5 要求「下一次 A 层判定**按新清单重新求值**」——
那时拿不到祖先链就只能 fail-closed。**建议下发**（它不含敏感信息，就是本部门祖先的 id 列表）。

---

### 6.2 ② 资产授权：可授权 kind 收敛为五类

在既有 4 种 kind 上**只加第 5 种** `'operation'`（§3.4 命名裁决），字段**补形不换形**：

> ★★ **裁决（2026-10-15 用户拍板）：`module` 与 `view` 不落授权。**
> **可授权 kind 就 5 种**：`prompt` / `skill` / `agent-pack` / `connector` / `operation`。
> `module`（§6.3.2）与 `view`（§6.3.4）**降为纯目录** —— 它们回答「这是什么、归在哪」，**不产生 `AuthorizationEntry`**。
>
> | 层 | 是授权对象吗 | 作用 |
> |---|---|---|
> | `connector` | ✅ **是**（容器级：整个系统可用 / 不可用） | 「这个员工完全用不了飞书」 |
> | `module` | ❌ **否**（分类） | 树的分组、批量勾选的 UI 分组、审核卡标题的一段 |
> | `view` | ❌ **否**（分组） | 同上（一张表单 = 其 `bindings` 下那批 `operation` 的集合） |
> | `operation` | ✅ **是**（最小粒度 = 一个 MCP 工具） | **主战场** —— 逐工具授权 |
>
> **为什么不给 `module` / `view` 授权对象身份**（三条，都指向「单一真源」）：
> 1. **会造出第二条表达同一件事的路**：`yonyou-erp-prod.gl` 授权 ≡ 该模块下所有 `operation` 逐个授权。
>    两条路并存 ⇒ 必须再定一套「谁优先」的规则（上一版为此绕了 `agent-pack.includes` 的语义，那是补丁），
>    而**这套规则没有任何业务场景在要它**。
> 2. **「批量勾选」不需要靠授权对象实现**：UI 上勾「总账」= 前端把该模块下的 `operation` 全勾上，
>    落库仍是逐条 `operation` —— **「批量」是 UI 交互，不是数据模型**。
> 3. **「只准用总账」照样表达得出来**：`gl.*` 那几条 `operation` 置 `allow`、其余置 `deny`（`deny` 已有优先级）。
>
> ⚠️ **`module` / `view` 仍要下发**（§6.3 目录）—— 没有它们，树建不起来、审核卡标题拼不出来。
> **「目录与授权分表」本来就是本章原则**（§6.3.3 末尾 ⚠️），这里只是**不把它们塞进 `assets`**。
>
> **§3.1 的资源总表不动**：资源形态仍是七类（提示词 / 技能 / 预设技能包 / 连接器 / 三方业务系统 action + 补齐两类）。

```ts
/** 授权资源类型（RB1：新增 'operation'）。★ 共 5 种；`module` / `view` **不在此列**（见上裁决）。 */
type AuthorizedAssetKind =
  | 'prompt'          // 提示词 / 提示词包（商户自创，§4.1）
  | 'skill'           // 技能（本地 / 市场 / 本地导入，§4.2）
  | 'agent-pack'      // 预设技能包（= 一组 skill/prompt 的命名集合，内部资产经 includes 展开）
  | 'connector'       // 连接器实例（★ 容器：整个系统可用 / 不可用，§4.5）
  | 'operation'       // ★ 新增：容器内的可授权动作 = 一个业务系统 MCP 工具（最小粒度，主战场）

interface AuthorizationEntry {
  // ── 既有字段：一个都不改（向后兼容，旧报文可原样解析）──────────────────
  assetId: string
  kind: AuthorizedAssetKind
  name: string
  grantedAt?: string
  expiresAt?: string
  actions?: readonly string[]
  includes?: readonly string[]

  // ── RB1 新增（§3.2 G1–G5）────────────────────────────────────────
  subject?: SubjectRef                   // 这条来自哪一层（UI 解释「为什么我能用」）
  effect?: 'allow' | 'deny'              // 缺省 'allow'（兼容旧报文）
  mandatory?: boolean                    // 上层（merchant/department）标记，下层不可解（§2.2 规则 2）
  dataScope?: DataScope                  // ★ 行级：数据范围标签（§4.3；仅业务系统类有意义）
  fieldPolicy?: FieldPolicy               // ★ 列级：表单字段可见性（与 dataScope 并列，§6.3.4）
  origin?: AssetOrigin                   // 来源（§4.4）
  installState?: InstallState             // 安装态（资产维度；冗余一份便于 UI，真源不在此表 §3.2 G6）
  highRisk?: boolean                     // 高危（写 / 导出 / 凭据）—— 决定 UI 配色与默认动作
}

/** 这条授权来自哪一层（§2.2 的四层求解顺序）。 */
interface SubjectRef { kind: 'merchant' | 'department' | 'team' | 'user'; id: string }

type AssetOrigin = 'official' | 'market' | 'cloud-aggregated' | 'local-import'
type InstallState = 'discovered' | 'pending' | 'granted' | 'installed' | 'revoked' | 'rejected'
/** 列级可见性 —— reflect 的表单字段权限（`readOnlyFields` / `hiddenFields` / `maskedFields`）的归口。 */
interface FieldPolicy {
  readonly?: readonly string[]                     // → `ResolvedField.readOnly`
  hidden?: readonly string[]                       // → `ResolvedColumn.hidden` / 表单不出现
  masked?: Readonly<Record<string, MaskKind>>      // → `ResolvedDetail.mask`（`MaskKind` 见 `schema/view.types.ts`）
}

type DataScope =
  | { readonly kind: 'all' }
  | { readonly kind: 'self' }
  | { readonly kind: 'dept'; readonly includeSubtree?: boolean }
  | { readonly kind: 'named'; readonly tag: string }
```

**`assetId` 的取值规则（一条硬约定 —— 命名空间决定一切）**：

| kind | `assetId` | 例 |
|---|---|---|
| `prompt` | 提示词包 id | `contract-review-v3` |
| `skill` | 技能 id | `third-party-crm-sync` |
| `agent-pack` | 角色包 id（`includes` 列内部资产 id） | `pack:sales-assistant` |
| `connector` | 连接器**实例** id（容器） | `yonyou-erp-prod` |
| **`operation`** | **`` `${connectorId}.${action}` ``** | `yonyou-erp-prod.order.export` |

> ★ **`operation` 的 `assetId` 就是 MCP 工具名**（§4.5 的 `connectorId.action`）⇒ 桥接层**零改动**、
> `pre-execute` 拿到工具名即可寻址、审计日志与授权台对得上。
> ⚠️ **别和「连接器 `assetId`」搞混**：`yonyou-erp-prod` 是**容器**（授权 = 整个连接器可用）；
> `yonyou-erp-prod.order.export` 是**容器内一个动作**（授权 = 只准导出）。**逐工具授权 = 逐 `assetId` 授权。**
>
> ★ **授权粒度是两级**：`connector`（整个系统可用 / 不可用）→ `operation`（只准某个动作）。
> **判定时回落到最具体的一条**（动作 → 连接器；`deny` 优先、`mandatory` 不可解）。
> ⚠️ 这是**资产维度内的粒度回落**，与 §2.2 的**主体四层求解**是两回事，别混。
>
> **那「只准用总账」「只准看这张表单」怎么办？** —— 两条都通，**且都不动客户端模型**：
> - **逐条表达**：`gl.*` 那批 `operation` 置 `allow`、其余 `deny`；
> - **云端求值期展开**：管理员在云端按模块 / 表单勾选（人机交互友好），云端在下发前**展开成逐 `operation` 的条目**。
>
> ⇒ **下发到客户端的永远是扁平 `operation` 清单**，客户端**不做任何「模块 → 动作」推导**。
> 「按模块授权」是**云端的产品能力**，不是客户端的数据模型 —— 这样两边的复杂度各归各位。

---

### 6.3 ③ 资产目录：连接器 / 模块 / 表单 / 操作

授权只回答「能不能用」，UI、策略与模型还需要知道「这是什么」。
**四类目录同为资产维度**（与主体无关、可整包缓存、可由本地桥接现算），按 **容器 → 模块 → 表单 → 动作** 四级组织。

> ★ **目录四类 ≠ 可授权五类**（§6.2）：**目录可以比授权对象多**。
> `模块` / `表单` 是**组织维度**（树怎么分组、审核卡标题怎么拼）—— 它们回答「这是什么、归在哪」；
> **能不能用**一律落在 `connector` 与 `operation` 两级上。**两件事、两张表，别混。**

**★ 归属裁决 —— 「业务系统 / 系统模块」到底加在哪（本节的核心问题）**：

| 要加的东西 | 落点 | 为什么 |
|---|---|---|
| **业务系统**（用友 / 飞书 / OA 的 code+名称） | **连接器目录 `ConnectorDescriptor`**（6.3.1），**不进 `OperationDescriptor`** | 一个连接器实例 = 一个业务系统；`OperationDescriptor` 已有 `connectorId` ⇒ 再放一份就是**同一事实重复 N 次**（违反 §6.8「一个事实一个真源」） |
| **系统模块**（用友「总账」的 code+名称） | **模块清单 `ConnectorModule`**（6.3.2）＋ `OperationDescriptor.moduleId` **只放引用** | 模块是**动作的归属**（同一实例下跨模块）⇒ 必须在**操作侧**；**名称只存一份** ⇒ 放清单 |
| **表单**（全域数映的叶子） | **表单目录 `ViewDescriptor`**（6.3.4）—— ★ **不是新事实**，是既有 `ResourceSpec` 的目录投影 | 表单契约早就在（`dasep-common/src/schema`）；但**「这张表单属于哪个系统/模块」它自己没有** ⇒ 必须补（6.3.4 的「缺什么」） |
| 想放 **MCP 侧** | 看是问什么：**「表单 ← MCP 工具」可以**（`OperationTarget{kind:'tool'}` 已绑好）；**「系统 / 模块」不行** | MCP 协议 tool 只有 `name` / `description` / `inputSchema`（6.3.5） |

> **⚠️ 别和 `business.type` 搞混**：`business.type` 是**业务实体**（`order` / `customer` / `invoice`），
> `module` 是**系统功能模块**（总账 / 应收 / 应付）—— 两者**正交**，都要。
> 例：「总账模块（`gl`）里操作的是『凭证』实体（`business.type: 'voucher'`）」。

#### 6.3.1 连接器目录（`ConnectorDescriptor`）——「哪个业务系统」

```ts
/** 一个连接器实例（= 一个业务系统的一个实例）。★ 资产维度。
 *  真源：`connector_instance`（实例，connector-core）+ `adapter_profile`（产品线，connector-suite）。 */
interface ConnectorDescriptor {
  /** = `AuthorizationEntry.assetId`（kind='connector'），也 = MCP 工具名前缀 */
  connectorId: string                    // 'yonyou-erp-prod'

  /** ★ 业务系统（厂商产品线）—— **即 `adapter_profile` 的 id**（§4.5） */
  systemCode: string                     // 'yonyou-u8' / 'kingdee-cloud-galaxy' / 'feishu' / 'oa-weaver'
  systemName: string                     // '用友 U8' / '金蝶云星空' / '飞书' / '泛微 OA'

  /** ★ 实例显示名 —— 来自 `connector_instance`（同一系统可有多个实例：生产 / 测试） */
  instanceName: string                   // '用友 ERP（生产）'

  /** ★ 本连接器暴露的模块 —— **模块名称的唯一真源**（见 6.3.2） */
  modules: readonly ConnectorModule[]

  /** 人可读归属串（**只供展示**，别拿它匹配；匹配一律用 `connectorId` / `systemCode`） */
  displayPath?: string                   // '用友 U8 · 用友 ERP（生产）'
}
```

> **厂商级（「所有用友」）不另设字段**：用 `systemCode` 前缀（`yonyou-*`）**按需聚合**即可 ——
> 那是**派生视图**，不是存储事实。加一个 `vendorCode` 只会与 `systemCode` 打架。

#### 6.3.2 模块目录（`ConnectorModule`）——「系统里的哪块功能」

```ts
/** 连接器内的一个业务模块（如用友「总账」）。★ 名称只在此存一份，操作侧只引 id。 */
interface ConnectorModule {
  /** 连接器内唯一 ⇒ 全局唯一 id = `` `${connectorId}.${moduleId}` `` */
  moduleId: string                       // 'so' / 'gl' / 'ar'
  name: string                           // '销售管理' / '总账' / '应收管理'
  description?: string
}
```

> ★ **为什么模块必须在「操作」侧而不是「连接器」侧**：同一个用友实例下，`so.*`（销售管理）与 `gl.*`（总账）
> 是两个模块 —— 挂在连接器层**表达不了「这个动作属于哪个模块」**。
> ★ **但名称只存一份**：操作侧只放 `moduleId`，避免同一模块名重复 N 次（否则改名要动 N 处）。
> ★ **模块不落授权**（§6.2 裁决）：它是**分类**，不是授权对象。三处消费它：
> ① 全域数映左树的**二级分组**；② 表单侧「批量勾选」的 **UI 分组**（勾完仍是逐 `operation` 落库）；
> ③ 审核卡标题的一段（「用友 U8 · 用友 ERP（生产） · **销售管理** · 导出订单」）。
> ⇒ **管理员在云端按模块勾选照样成立**（那是云端求值期的展开，§6.2），**下发给客户端的始终是扁平 `operation` 清单**。

#### 6.3.3 操作目录（`OperationDescriptor`）——「哪个动作」

用户点名的那些 —— **查看订单列表 / 订单详情 / 修改 / 导出 / 审批订单** —— 就是这个目录的每一条：

```ts
/** 一次业务操作（= 一个 MCP 工具 = 一个可授权动作）。★ 资产维度，与主体无关，可缓存 / 可由本地桥接现算。 */
interface OperationDescriptor {
  /** = `AuthorizationEntry.assetId`（kind='operation'），也 = MCP 工具名 */
  toolId: string
  connectorId: string
  action: string
  /** ★ 归属模块 id（名称在 `ConnectorDescriptor.modules` 里，**不在此重复**）—— 树分组 / 审核卡标题 / 策略匹配用 */
  moduleId?: string
  /** ★ 这份动作贡献哪个「表单能力闸门」（`CapabilityKind`）—— **表单按钮可见性的链接点**（§6.3.4 / §6.9.2） */
  capability?: CapabilityKind

  // ── 人可读（工具列表、审核卡标题）────────────────────────────────
  displayName: string                    // '导出订单'
  description?: string                   // '按条件导出订单明细为 Excel'

  // ── 业务语义（审核单头部 O1 + 风控，§1.6 / §3.3）──────────────────
  business?: {
    type: string                         // 'order' / 'customer' / 'invoice'
    entity?: string                      // 上游实体名，如 '订单'
    idParam?: string                     // 哪个入参是单据号（如 orderId）—— 审核卡显示「批哪张单」
    amountParam?: string                 // 哪个入参是金额
  }

  // ── 分类与风险默认（L4 兜底 + UI 配色，§4.3 / §1.8）───────────────
  /** ★ 读动作**只有一个 `query`**（`list` 与 `get` 都是它）—— 归一表 + 「读继承」见 §6.9.2 ①② */
  verb: 'query' | 'create' | 'update' | 'delete' | 'export' | 'approve' | 'exec'
  writeLike: boolean                     // 写类 ⇒ 默认走 L4 的 approve（§1.8）
  risk: 'low' | 'medium' | 'high'
  defaultDataScope: DataScope

  // ── 参数模式（L3 判据的字段来源）────────────────────────────────
  params?: readonly {
    name: string
    type: 'string' | 'number' | 'boolean' | 'enum' | 'array'
    /** 敏感字段（命中 ⇒ 默认 redact，§1.8 L4） */
    sensitive?: boolean
    /** 参与 L3 阈值 / 正则匹配的候选（如 rows） */
    patternable?: boolean
  }[]

  /** ★ 上游是否支持细粒度数据过滤（§5.2 约束 4 的接入评估结论） */
  upstreamScopeSupport?: 'yes' | 'no' | 'unknown'
}
```

> **⚠️ 为什么目录与授权必须分表**（与 §3.2 G6 同源）：
> - **目录 = 资产维度**：「这个世界上有哪些操作」—— 与**谁**无关，可整包缓存、可由本地 MCP 桥接现算（`tools/list`）。
> - **授权 = 主体 × 资产维度**：「**这个人**能用哪些」—— 云端求值后下发。
> - 混成一张表 ⇒ 要么判定时被迫带上「目录是否就绪」的状态过滤（慢且易错），要么目录得按用户重复下发 N 份。
> - **四级之间不做物理 join**：`connectorId` / `moduleId` / `viewId` 是**引用**，**展示时才拼** ——
>   审核卡上「用友 U8 · 用友 ERP（生产） · 销售管理 · 导出订单」= 三处 join 的结果
>   ⇒ **别在下发报文里拼成一个 string 字段**（否则筛选 / i18n / 按系统或按模块批量授权全做不了）。

#### 6.3.4 表单目录（`ViewDescriptor`）——「哪个表单」

> **这是「全域数映」左树的叶子**（`docs/dasep/reflect.zh.md`）。
> ★ **不是新事实**：它是对既有 **`ResourceSpec`**（`dasep-common/src/schema/resource.types.ts`）的**目录投影** ——
> 表单契约早就在了（由 OpenAPI / MCP 机械推导，见 [schema-form.zh.md](./schema-form.zh.md) §2.1）。本节只补两件事：**归属** 与 **可授权化**。

```ts
/** 一份表单（视图契约）。★ 资产维度，与主体无关。 */
interface ViewDescriptor {
  /** = `ResourceSpec.id`（形如 `openapi:yonyou-gl-1/vouchers`）；也 = reflect 的 `RfBusiness.id` / `businessId` */
  viewId: string
  /** ★ 归属：属于哪个连接器 / 模块 —— **`ResourceSpec` 里没有这两项**，须由连接器侧登记（见下「缺什么」） */
  connectorId: string
  moduleId?: string                      // 可空 —— reflect §2：「部分系统没有『模块』这一层」

  /** = `ResourceSpec.title`（'凭证管理'）。★ reflect §4 硬约束：**列表标题必须取它**（不是 id、也不是英文 tag） */
  title: string
  /** = `ResourceSpec.source.kind`：这份契约从哪来 */
  source: 'openapi' | 'mcp' | 'manual'

  /** ★ 本表单支持的能力闸门（= `ResourceSpec.ops` 的键集；`CapabilityKind` 的子集） */
  capabilities: readonly CapabilityKind[]

  /** ★★ **「表单本质就是授权的 MCP」的落点** —— 每个能力绑到哪个动作（MCP 工具） */
  bindings: readonly {
    capability: CapabilityKind           // 'list' / 'export' / …
    /** DASEP 侧规范名（= `OperationDescriptor.toolId` = `AuthorizationEntry.assetId`） */
    toolId: string
    /** = `OperationTarget.kind`：'tool' → MCP；'http' → 直连（**不是**可授权对象） */
    target: 'tool' | 'http'
  }[]
}
```

**★ 「表单 ← MCP」不用新造事实** —— `OperationTarget`（`resource.types.ts`）早就绑好了：

```ts
export type OperationTarget =
  | { kind: 'tool'; name: string }                        // ★ MCP 工具
  | { kind: 'http'; method: string; path: string }        // 直连 HTTP
```

⇒ `bindings` 就是 `ResourceSpec.ops[k].target` 的归一投影。
⚠️ `target: 'http'` 的那些**不是可授权对象**（没有 `toolId`）—— 按「随表单」处理，不单独进授权清单。

**★ 缺什么（必须补，否则三级树建不起来）**：

| 缺口 | 为什么 | 补在哪 |
|---|---|---|
| **表单 → 连接器 / 模块 的归属** | `ResourceSpec` 只有 `source.ref`（OpenAPI 的 server+path / MCP 的 server·tool），**没有 `connectorId`** | 连接器侧登记（`connector_instance` 扩展 **or** 随云端下发）—— **契约上必须携带，落库位置待定** |
| **上游工具名 → DASEP 规范名** | `OperationTarget.name` 是**上游**工具名；`assetId` 要的是 `connectorId.action` | 桥接层归一（`dasep-connector-mcp` 的「工具名空间隔离」段）—— ⚠️ **开工时实测，别猜** |

> ★ **可授权性**：只有 `bindings[].toolId` 对应 `AuthorizationEntry{kind:'operation'}` 的 `assetId`。
> ★ **表单不落授权**（§6.2 裁决，与「模块级」同一条）：`ViewDescriptor` 是**目录 + 分组**，
> 表单的**可达性纯由 `bindings` 派生** —— **≥1 个 `toolId` 被 `allow`**，且其中**含 `list`**（§6.9.1）。
> 想「整张表单放行 / 全禁」，在**云端求值期**把它 `bindings` 下的 operation 一次性展开即可 ——
> **客户端模型不需要 `kind:'view'`**。

#### 6.3.5 为什么「系统 / 模块」不能来自 MCP（而「表单 ← MCP」可以）

- **MCP 协议的 tool 只有 `name` / `description` / `inputSchema`** —— 没有任何「系统」「模块」位置。
- `dasep-mcp/`（Go）是**管道**：「一个 action 一个 MCP tool」，产出的是 `ConnectorAction`
  （`connector-core/src/tool-bridge.ts` L77：只有 `name` / `description` / `parameters` / `effect` / `businessIdFields` / `timing`）
  —— **没有系统与模块**。
- ⚠️ **但不是「MCP 什么都带不出来」**：`OperationTarget{kind:'tool', name}` 已经把
  「**表单的每个能力 → 一个 MCP 工具**」绑好了（6.3.4）—— **表单 ← MCP 的关系是现成的**。
- ⇒ 精确结论：**MCP 侧贡献「有哪些动作」＋「表单靠哪些动作支撑」；不贡献「动作属于哪个系统、哪个模块」。**
  后两者必须来自我们自己的元数据：`connector_instance` + `adapter_profile`（本地）/ 云端下发（授权面）。
- 本节开头说目录「可由本地 MCP 桥接现算（`tools/list`）」，但 **`tools/list` 带不出系统 / 模块** ⇒ 这两项必须补。

**示例（用友订单系统 —— 可直接作 mock 蓝本，覆盖用户点名的全部动作形态）**：

| `toolId` | `moduleId` | displayName | verb | writeLike | risk | defaultDataScope |
|---|---|---|---|---|---|---|
| `yonyou-erp-prod.order.list` | `so` | 查看订单列表 | `query` | ❌ | low | `dept` |
| `yonyou-erp-prod.order.detail` | `so` | 订单详情 | `query` | ❌ | low | `dept` |
| `yonyou-erp-prod.order.update` | `so` | 修改订单 | `update` | ✅ | medium | `dept` |
| `yonyou-erp-prod.order.export` | `so` | 导出订单 | `export` | ✅ | **high** | `named:region:cn-east` |
| `yonyou-erp-prod.order.approve` | `so` | 审批订单 | `approve` | ✅ | **high** | `self` |
| `yonyou-erp-prod.gl.voucher.export` | `gl` | 导出凭证 | `export` | ✅ | **high** | `dept` |

> 最后一行有意落在**另一个模块**（`gl` 总账）—— 说明「同一个连接器实例下跨模块」是常态，
> 这正是模块信息**必须挂在操作侧**的实证；也说明审核卡要拼「实例 · 模块 · 动作」三段才读得懂。

---

### 6.4 ④ 审批策略：`ApprovalRule` + `ApproverSpec`

> 语义真源是 `plugin.zh.md` §1.8（四层 × 五动作）与 `business-approval.zh.md` §3.2 / §3.14(b)(c)。**本章只定字段，不改语义。**

```ts
type ApprovalAction = 'pass' | 'approve' | 'redact' | 'limit' | 'block'

/** 四层匹配（自上而下短路，命中即停，§1.8）。 */
interface ApprovalMatch {
  layer: 'L1' | 'L2' | 'L3' | 'L4'
  /** L1 实例级；已泛化为任意 AssetRef（§1.6.2：技能 / 提示词包也走同一套规则） */
  asset?: { kind: AuthorizedAssetKind; id: string }
  /** L2 动作级：'order.export' */
  action?: string
  /** L3 参数模式级：`{ 'rows|gte': 1000 }`（操作符后缀式，与 §1.8 示例同形） */
  params?: Readonly<Record<string, string | number | readonly string[]>>
  /** L4 风险默认 */
  verb?: readonly OperationDescriptor['verb'][]
  risk?: readonly OperationDescriptor['risk'][]
  sensitiveFields?: readonly string[]
}

interface ApproverSpec {
  /** 主解析（§3.14(c) 顺序 1）：角色 / 具名用户 / 主数据角色 */
  resolve: string                        // 'role:sales-manager' | 'user:u_1024' | 'department-manager'
  fallback?: string                      // 上溯租户：'tenant-approver'
  escalate?: { after: string; to: string }  // '2h' → 'role:sales-director'
  /** ⚠️ 跨天！回合内同步档才用分钟级，单据档必须按小时 / 天（§3.13） */
  timeout: string                        // '24h'
  /** fail-closed，当前唯一合法值（保留字段，以便未来对低风险只读放宽） */
  onTimeout: 'reject'
}

interface ApprovalRule {
  ruleId: string                         // 审计 + 审核卡「为什么问我」的稳定键
  match: ApprovalMatch
  action: ApprovalAction
  reason: string                         // 人可读（落 `ApprovalTask.matchedRule.reason`）
  displayReason?: { readonly en: string; readonly [locale: string]: string }
  /** redact / limit 的处置参数（§1.8 五动作里唯一带参的两个） */
  options?: {
    keepFields?: readonly string[]
    mask?: 'full' | 'partial'
    limitRows?: number
  }
  approver?: ApproverSpec
  /** ★ 策略层级（§3.14(b)「更严者胜」的输入） */
  level: 'platform' | 'tenant' | 'department' | 'user-exception'
  mandatory?: boolean                    // 平台 / 租户级硬约束（下层不可放宽；`block` 永不可放宽）
}

/** 审批策略整包（本章新增 DTO：`ApprovalPolicyDto`）。 */
interface ApprovalPolicyDto extends PermissionScope, RevisionStamp {
  // ★ 头部**扁平展开**（`extends PermissionScope, RevisionStamp`），**不是**嵌一个 `scope` 字段。
  //   落地裁决（2026-10-15）：与既有的 `AuthorizedAssetsDto` / `GetPermissionsDto` 保持**同一形状**
  //   —— 一个仓库里两种 DTO 头部长得不一样，是以后必踩的坑（且「wire 即领域」，§6.0 原则 3）。
  /** 本用户生效的规则集；★ 云端已按 §3.14(b)「更严者胜」收敛过，客户端只做短路匹配 */
  rules: readonly ApprovalRule[]
  /** 未命中任何规则时的默认动作（不含 'approve' —— 默认动作不该是「全都要批」） */
  defaultAction: Exclude<ApprovalAction, 'approve'>
  /** 通知渠道（下发，但本地本期只实现 desktop，§1.8「注册式回答器」） */
  notify?: { channels: readonly string[]; remindAfter?: string }
}
```

**★ 本节三个「别搞混」**（都是文档间张力，实现时最容易踩）：

| 别混 | 说明 |
|---|---|
| **授权 ≠ 审批**（`plugin.zh.md` L-7） | 授权在 `assets[]`（`allow/deny`），审批在 `approvalPolicy`（`pass/approve/…`）。**一个已授权的连接器，仍然可以每次导出都要人批。** 别写进同一张表。 |
| **审批的覆盖方向 ≠ 授权的覆盖方向** | 授权：下层（个人）**可放宽**，但解不了 `mandatory`（§2.2）；审批：**更严者胜**，只有**用户级显式例外**可放宽，`block` 永不可放宽（§3.14(b)）。**两套规则不能共用一段代码。** |
| **回合内同步档 ≠ 单据档** | `approval-store.ts` 的 `120s`（`APPROVAL_ASK_TIMEOUT_MS`）只服务**回合内**的授权条；业务审核的 `timeout` 是**小时 / 天级**、且**跨天落盘**（§3.13）。别把两者当成「同一个超时」。 |

---

### 6.5 ⑤ 审批对象模型：三类被审对象与审核单

#### 6.5.1 被审对象（`ApprovalSubject`）—— 用户点名的三类，归一到一个闸门

```ts
/** 一次 ask「审什么」。三类同源：物理上全部落在 `tools/pre-execute`。 */
type ApprovalSubject =
  | { kind: 'operation'; toolId: string }                         // 业务系统 MCP 的一次动作（O1，主战场）
  | { kind: 'skill'; skillId: string }                            // 技能激活（O2）
  | { kind: 'connector'; connectorId: string; action?: string }    // 连接器实例 / 其下动作（O2）
  | { kind: 'prompt-pack'; packId: string }                       // 提示词包注入（O2）
  | { kind: 'agent-reply'; turnId: string }                       // 模型对外产出（O3，二期）
  | { kind: 'policy-change'; target: string }                     // 策略 / 授权变更（O4，管理面）
```

**⭐ 关键：`kind` 只是语义归类，不是不同接缝。**

| 被审对象 | 管道里的**物理形态** | 接缝 | 策略匹配键 |
|---|---|---|---|
| 本地系统工具（写文件 / 执行命令） | tool call `write` / `pwsh` / … | `pre-execute` | **系统权限矩阵**（`permission-matrix.json`，**不属本模型**） |
| **业务操作（MCP action）** | tool call `yonyou-erp-prod.order.export` | `pre-execute` | `{ kind:'operation', id:'yonyou-erp-prod.order.export' }` |
| **技能** | tool call **`skill`**，技能名在 `args.name` | `pre-execute` | `{ kind:'skill', id:'third-party-crm-sync' }` |
| **连接器实例** | 其下任意 action 的 tool call | `pre-execute` | `{ kind:'connector', id:'yonyou-erp-prod' }` |
| ~~业务模块（§6.3.2）~~ | — | — | ❌ **不设此键**：模块不落授权（§6.2），其下动作一律按上一行 `{ kind:'operation', toolId }` 判 |

> —— 这就是「**大模型调用了一个 tool 要审 / 用了一个技能要审 / 员工连接了用友发起的操作要审**」**三件事一套机制**的原因：
> **技能激活本身就是一个工具调用**（内核 `skill` 工具的 `name === 'skill'`），所以它天然进**同一个**闸门，**不需要第二个接缝**。
> `ApprovalSubject.kind` 的作用只剩两个：**策略表里写规则**、**审核卡上写标题**。
>
> ⚠️ **O2 的「生效前」形态不在此模型内**：装 / 启用一个技能属于**管理面审批流**（`dasep-rbac` 的 `grant()` 前置，§1.6.2），
> 只在**管理面**跑，不在对话内。本模型只承载 O2 的「**每次用**」形态 —— 而它**自动**就是 O1。

#### 6.5.2 审核单（`ApprovalTask`）—— 在 §3.3 上补「跨天必需」的字段

§3.3 已给 `BusinessApprovalTask`（业务类型 / 单据 / 金额 / 风险 / 差异 / 预览 / 审核人 / 状态机）。
本章**一字不改其业务字段**，只补**跨天与幂等**所需的三组：

```ts
interface ApprovalTask {
  // ── ① 身份与隔离（§3.14(d)：跨租户永不可见；本地模式 tenantId = 'local'）────
  taskId: string
  tenantId: string
  subject: ApprovalSubject               // ★ 见 6.5.1
  matchedRule?: { layer: 'L1'|'L2'|'L3'|'L4'; ruleId: string; reason: string }

  // ── ② 与现有 pending 表对齐（`ApprovalAskView` 的字段全部保留，UI 只读一个类型）──
  sessionId: string
  turnId?: string                        // 回合（★ 跨天恢复要能定位「停在哪」）
  callId?: string                        // ★ 锚定 ToolCard（B0 已落地）
  toolName: string                       // 被拦的物理工具名
  askedAt: number

  // ── ③ 业务展示（§3.3 原文，字段名不变）──────────────────────────
  taskKind: string                       // 'operation.invoke' | 'connector.export' | 'skill.activate' | …
  business?: { type: string; id?: string; title?: string }
  amount?: { value: number; currency: string }
  risk: 'low' | 'medium' | 'high'
  argsSummary?: string
  diff?: { before: string; after: string }
  preview?: { label: string; content: string; truncated: boolean }

  // ── ④ ★ 本章新增：跨天 + 幂等 + 裁决 ─────────────────────────────
  status: 'pending' | 'approved' | 'rejected' | 'transferred' | 'expired'
  /** 解析后的审核人（`ApproverSpec` 求值结果；空数组 ⇒ 未配置审核人 ⇒ fail-closed + 高优提示） */
  approver?: { resolved: readonly string[]; spec: ApproverSpec }
  decision?: {
    by: string                           // 审核人 userId
    at: string                           // ISO 8601
    outcome: 'approved' | 'rejected'
    comment?: string
    /** ★ 裁决来源：本期恒 'local'，接云后为 'cloud' / 'im' / 'oa' —— 不改表 */
    source: string
  }
  /** ★ 幂等键：`hash(subject + 参数摘要 + sessionId + turnId)` —— 一单一次，防重复弹 / 重复计票 */
  idempotencyKey: string
  /** ★ **绝对**过期时刻（ISO 8601）。⚠️ 不能存「剩余多少小时」—— 跨天重启后相对时间已无意义（§3.13） */
  expiresAt: string
  /** ★ 一次性消费：批完写此字段，恢复流程据此判「是否已放行过」，防重放 */
  consumedAt?: string
  /** ★ 决策来源（同 `decision.source`，抽到顶层便于索引；本期 'local'） */
  decisionSource?: string
}
```

**⚠️ 本节最重要的一条「不写」**：`ApprovalTask` 里**没有** `dataScope`、**没有** `effect`。
那是**授权**的字段（在 `AuthorizationEntry` 里）。审核单只说「这次要人批」，**不重复声明数据范围** ——
否则同一件事有两个真源，必然漂移（`plugin.zh.md` L-7：授权 ≠ 审核）。

---

### 6.6 未就绪与降级（三态 · 沿 §3.3 并补审批档）

| 原因 | 判定 | 该给用户看什么 | 该做什么 |
|---|---|---|---|
| 未登录 / 无租户 | 无 `merchantId` | 「请先登录企业账号」 | 引导登录 |
| 拉取失败但有快照 | `fetchedAt` 旧、`ready() = true` | 「权限可能不是最新」（软提示，**不阻断**） | 后台退避重试 |
| 拉取失败且无快照 | `ready() = false` | 「权限未就绪，暂时无法使用受控资产」 | 重试 + 高优提示管理员 |
| **审批策略未就绪** ★新增 | `approvalPolicy` 缺失 | 「审批服务未就绪，已按最保守策略处理」 | 退到**平台默认策略**（只含 L4 风险默认：写 / 导出 ⇒ `approve`）；**仍拿不到 ⇒ 只读放行、写类 `block` + 提示管理员** |

> **口径：决策 fail-closed，文案不许 fail-silent**（§3.3 / `permission-model.zh.md` §7.8 #3）。
> ⚠️ **审批策略缺失时不能「全 `pass`」** —— 那是把审核体系变成装饰；也**不能「全 `approve`」** —— 没有审核人就会**死锁**。
> 所以退到 **L4 风险默认**（最小可信集）。

---

### 6.7 云占位字段与 mock 接法（★ 本章的落地用法）

#### 6.7.1 云占位字段（本期填 `'local'`，接云只换值、**不改表**）

| 字段 | 出现处 | 本期值 | 接云后 |
|---|---|---|---|
| `scope.merchantId` | 信封 | `'local'` | 真实租户 id |
| `task.tenantId` | 审核单 | `'local'` | 真实租户 id |
| `task.decisionSource` / `decision.source` | 审核单 | `'local'` | `'cloud'` / `'im'` / `'oa'` |
| `entry.subject` | 授权条目 | `{ kind:'user', id:'me' }` | 云端求值出的命中层 |
| `task.approver.resolved` | 审核单 | `['role:local-admin']` | 部门主管 / 租户审批人 |

#### 6.7.2 mock 依此构造（**唯一入口**）

**mock 的位置**：只替换 `DasepAuthorizationSdk.fetchAuthorizedAssets()` 与新增的 `fetchApprovalPolicy()`
**这两个查数函数的返回值**；其余（判定、闸门、单据、收件箱）**全部按生产标准写**。

**铁律**（沿用施工单的同一条判据）：写任何代码前先指认它的**调用方**；指不出来就不写。
**mock 只允许出现在「数据来源」层，不允许渗进引擎。**

**一段可直接用的 mock 载荷**（用友订单系统 · 覆盖用户点名的全部形态）：

```jsonc
{
  "scope": {
    "merchantId": "local",
    "departmentId": "dept-sales",
    "departmentPath": ["dept-hq", "dept-sales"],
    "userId": "u_1001",
    "roles": ["sales"],
    "teamIds": ["team-q3-finance"]
  },
  "revision": "rev-20261015-0001",
  "policyRevision": "pol-20261015-0001",
  "fetchedAt": "2026-10-15T19:30:00+08:00",

  // ── ② 资产授权：能不能用（五类齐全：prompt / skill / agent-pack / connector / operation）──
  "assets": [
    { "assetId": "contract-review-v3",   "kind": "prompt",     "name": "合同审查提示词", "effect": "allow", "origin": "official",         "subject": { "kind": "department", "id": "dept-sales" } },
    { "assetId": "third-party-crm-sync", "kind": "skill",      "name": "第三方 CRM 同步", "effect": "allow", "origin": "market",           "installState": "installed", "highRisk": true },
    { "assetId": "pack:sales-assistant", "kind": "agent-pack", "name": "销售助手包",     "effect": "allow", "includes": ["contract-review-v3", "third-party-crm-sync"] },
    { "assetId": "yonyou-erp-prod",      "kind": "connector",  "name": "用友 ERP（生产）", "effect": "allow", "origin": "cloud-aggregated", "installState": "installed" },

    // ★ operation：逐工具授权（= 逐 MCP 工具）
    { "assetId": "yonyou-erp-prod.order.list",    "kind": "operation", "name": "查看订单列表", "effect": "allow", "dataScope": { "kind": "dept" } },
    { "assetId": "yonyou-erp-prod.order.detail",  "kind": "operation", "name": "订单详情",     "effect": "allow", "dataScope": { "kind": "dept" } },
    { "assetId": "yonyou-erp-prod.order.update",  "kind": "operation", "name": "修改订单",     "effect": "allow", "dataScope": { "kind": "dept" }, "highRisk": true },
    { "assetId": "yonyou-erp-prod.order.export",  "kind": "operation", "name": "导出订单",     "effect": "allow", "dataScope": { "kind": "named", "tag": "region:cn-east" }, "highRisk": true, "expiresAt": "2026-12-31T23:59:59+08:00" },
    { "assetId": "yonyou-erp-prod.order.approve", "kind": "operation", "name": "审批订单",     "effect": "allow", "dataScope": { "kind": "self" }, "highRisk": true },

    // ★ 无 module / view 条目 —— 二者是目录不是授权对象（§6.2 裁决）。
    //   「只准用总账」由下面这批 gl.* operation 表达（其余 deny），或在云侧求值期展开。

    // ★ 表单能力对应的 MCP 工具（§6.3.4 的 bindings）—— 决定全域数映树里哪些表单可见、哪些按钮亮
    { "assetId": "yonyou-erp-prod.gl.voucher.list",   "kind": "operation", "name": "凭证列表", "effect": "allow", "dataScope": { "kind": "dept" } },
    { "assetId": "yonyou-erp-prod.gl.voucher.create", "kind": "operation", "name": "新建凭证", "effect": "allow", "dataScope": { "kind": "dept" }, "highRisk": true },
    { "assetId": "yonyou-erp-prod.gl.voucher.export", "kind": "operation", "name": "导出凭证", "effect": "allow", "dataScope": { "kind": "dept" }, "highRisk": true },
    // 反例：凭证管理「删除」被显式拒绝（mandatory）⇒ 按钮不亮，且**不是靠前端隐藏**，是授权侧拒绝
    { "assetId": "yonyou-erp-prod.gl.voucher.delete", "kind": "operation", "name": "删除凭证", "effect": "deny", "subject": { "kind": "merchant", "id": "local" }, "mandatory": true },
    { "assetId": "yonyou-erp-prod.gl.balance.list",   "kind": "operation", "name": "余额表列表", "effect": "allow", "dataScope": { "kind": "dept" } },
    { "assetId": "yonyou-erp-prod.gl.balance.export", "kind": "operation", "name": "导出余额表", "effect": "allow", "dataScope": { "kind": "dept" } },

    // 反例：明确被禁（deny 优先 + mandatory 不可解）
    { "assetId": "yonyou-erp-prod.order.delete",  "kind": "operation", "name": "删除订单", "effect": "deny", "subject": { "kind": "merchant", "id": "local" }, "mandatory": true }
  ],

  // ── ③ 资产目录 · 连接器（★ 业务系统名称的唯一真源，含模块清单）────
  "connectors": [
    { "connectorId": "yonyou-erp-prod", "systemCode": "yonyou-u8", "systemName": "用友 U8",
      "instanceName": "用友 ERP（生产）", "displayPath": "用友 U8 · 用友 ERP（生产）",
      "modules": [
        { "moduleId": "so", "name": "销售管理" },
        { "moduleId": "gl", "name": "总账" },
        { "moduleId": "ar", "name": "应收管理" }
      ] },
    { "connectorId": "feishu-prod", "systemCode": "feishu", "systemName": "飞书",
      "instanceName": "飞书（企业）", "displayPath": "飞书",
      "modules": [ { "moduleId": "im", "name": "消息" }, { "moduleId": "doc", "name": "云文档" } ] },
    { "connectorId": "oa-weaver-prod", "systemCode": "oa-weaver", "systemName": "泛微 OA",
      "instanceName": "OA（生产）", "displayPath": "泛微 OA",
      "modules": [ { "moduleId": "flow", "name": "流程审批" } ] }
  ],

  // ── ③ 资产目录 · 表单（★ 全域数映左树的叶子；能力 → MCP 工具的绑定在 bindings）──
  "views": [
    { "viewId": "openapi:yonyou-gl-1/vouchers", "connectorId": "yonyou-erp-prod", "moduleId": "gl",
      "title": "凭证管理", "source": "openapi",
      "capabilities": ["list", "get", "create", "update", "delete", "export"],
      "bindings": [
        { "capability": "list",   "toolId": "yonyou-erp-prod.gl.voucher.list",   "target": "tool" },
        { "capability": "get",    "toolId": "yonyou-erp-prod.gl.voucher.detail", "target": "tool" },
        { "capability": "create", "toolId": "yonyou-erp-prod.gl.voucher.create", "target": "tool" },
        { "capability": "update", "toolId": "yonyou-erp-prod.gl.voucher.update", "target": "tool" },
        { "capability": "delete", "toolId": "yonyou-erp-prod.gl.voucher.delete", "target": "tool" },
        { "capability": "export", "toolId": "yonyou-erp-prod.gl.voucher.export", "target": "tool" }
      ] },
    { "viewId": "openapi:yonyou-gl-2/balance", "connectorId": "yonyou-erp-prod", "moduleId": "gl",
      "title": "科目余额表", "source": "openapi",
      "capabilities": ["list", "export"],
      "bindings": [
        { "capability": "list",   "toolId": "yonyou-erp-prod.gl.balance.list",   "target": "tool" },
        { "capability": "export", "toolId": "yonyou-erp-prod.gl.balance.export", "target": "tool" }
      ] }
  ],

  // ── ③ 资产目录 · 操作（片段：只列被授权的那几个）────────────────
  "operations": [
    { "toolId": "yonyou-erp-prod.order.list", "connectorId": "yonyou-erp-prod", "moduleId": "so", "action": "order.list",
      "displayName": "查看订单列表", "business": { "type": "order", "entity": "订单" },
      "verb": "query", "writeLike": false, "risk": "low", "defaultDataScope": { "kind": "dept" },
      "params": [ { "name": "rows", "type": "number", "patternable": true } ],
      "upstreamScopeSupport": "yes" },
    { "toolId": "yonyou-erp-prod.order.detail", "connectorId": "yonyou-erp-prod", "moduleId": "so", "action": "order.detail",
      "displayName": "订单详情", "business": { "type": "order", "idParam": "orderId" },
      "verb": "query", "writeLike": false, "risk": "low", "defaultDataScope": { "kind": "dept" },
      "upstreamScopeSupport": "yes" },
    { "toolId": "yonyou-erp-prod.order.update", "connectorId": "yonyou-erp-prod", "moduleId": "so", "action": "order.update",
      "displayName": "修改订单", "business": { "type": "order", "idParam": "orderId", "amountParam": "amount" },
      "verb": "update", "writeLike": true, "risk": "medium", "defaultDataScope": { "kind": "dept" },
      "upstreamScopeSupport": "yes" },
    { "toolId": "yonyou-erp-prod.order.export", "connectorId": "yonyou-erp-prod", "moduleId": "so", "action": "order.export",
      "displayName": "导出订单", "business": { "type": "order" },
      "verb": "export", "writeLike": true, "risk": "high", "defaultDataScope": { "kind": "named", "tag": "region:cn-east" },
      "params": [ { "name": "rows", "type": "number", "patternable": true } ],
      "upstreamScopeSupport": "unknown" },
    { "toolId": "yonyou-erp-prod.order.approve", "connectorId": "yonyou-erp-prod", "moduleId": "so", "action": "order.approve",
      "displayName": "审批订单", "business": { "type": "order", "idParam": "orderId" },
      "verb": "approve", "writeLike": true, "risk": "high", "defaultDataScope": { "kind": "self" },
      "upstreamScopeSupport": "yes" }
  ],

  // ── ④ 审批策略：要不要批、谁来批 ───────────────────────────────
  "rules": [
    { "ruleId": "r-export-approve", "level": "tenant",
      "match": { "layer": "L2", "asset": { "kind": "connector", "id": "yonyou-erp-prod" }, "action": "order.export" },
      "action": "approve", "reason": "导出订单属数据出境，需主管审批",
      "approver": { "resolve": "department-manager", "fallback": "tenant-approver",
                    "escalate": { "after": "2h", "to": "role:sales-director" }, "timeout": "24h", "onTimeout": "reject" } },
    { "ruleId": "r-writelike-approve", "level": "platform",
      "match": { "layer": "L4", "verb": ["update", "delete", "export", "approve"] },
      "action": "approve", "reason": "写类操作需审批",
      "approver": { "resolve": "department-manager", "timeout": "24h", "onTimeout": "reject" } },
    { "ruleId": "r-sensitive-redact", "level": "platform",
      "match": { "layer": "L4", "sensitiveFields": ["idCard", "phone", "bankAccount"] },
      "action": "redact", "options": { "mask": "partial", "keepFields": ["name"] } },
    { "ruleId": "r-rows-limit", "level": "tenant",
      "match": { "layer": "L3", "action": "order.list", "params": { "rows|gte": 1000 } },
      "action": "limit", "options": { "limitRows": 100 } }
  ],
  "defaultAction": "pass",
  "notify": { "channels": ["desktop"], "remindAfter": "1h" }
}
```

**用它跑出来的四条端到端判定（mock 存在的意义就是验这几条）**：

| 场景 | 求值结果 | 依据 |
|---|---|---|
| 模型调 `yonyou-erp-prod.order.list`（`rows = 50`） | **`pass`**（直接返回数据） | 授权 ✅ + 无规则命中 ⇒ `defaultAction` |
| 模型调 `yonyou-erp-prod.order.export` | **`approve`** ⇒ 建单 ⇒ 弹审核卡「导出订单 · 需主管审批」 | 授权 ✅（含 `named:region:cn-east`）+ L2 命中 |
| 模型调 `yonyou-erp-prod.order.delete` | **`block`**（不是 `ask`） | `mandatory: true` 的 `deny` ⇒ 授权侧就不通过，**根本到不了审批** |
| 模型调 `skill`，`args.name = 'third-party-crm-sync'` | **`approve`** | 授权 ✅ + L4 `writeLike`（技能声明高危）命中 |
| **打开全域数映** | 左树出现「**用友 U8 › 总账 › 凭证管理 + 科目余额表**」 | 两者的 `bindings` 各 ≥1 条 `allow`（§6.9.1） |
| ↳ 选「凭证管理」 | 右侧按钮：**导出 / 刷新 / 新建**亮；**删除不亮**（且无「删除」这个按钮） | `delete` 是 `mandatory` 的 `deny` ⇒ 能力闸门为 false |
| ↳ **飞书 / 泛微 OA 不出现** | 树里没有它们 | 两个连接器**没有可用的表单** ⇒ 空系统不展示（§6.9.1） |

> 最后一行正是「**技能审核零 mock 就能跑通**」的验证点：`skill` 是内核自带工具，**不需要造任何业务连接器**。

**这三段目录怎么一处都用上**：审核卡标题 = `connectors[].instanceName` + `modules[].name` + `operations[].displayName`
（三处 join，见 §6.3.3）；策略 L2 可按 `connectorId` 或 `systemCode` 命中（「所有用友系统的导出都要批」）；
授权台按 `systemName → instanceName → module` 分组展示。**全部靠引用寻址，没有一处需要把名称冗余进操作条目。**

---

### 6.8 与现有契约的差异总表（补形不换形）

| 现有 | 本章新增 | 落点 |
|---|---|---|
| `AuthorizationEntry`（7 字段） | `subject` / `effect` / `mandatory` / `dataScope` / `origin` / `installState` / `highRisk` | `dasep-common/src/types/authorization.types.ts`（**扩展**） |
| `AuthorizedAssetKind`（4 种） | **`'operation'`** —— ★ **只加 1 种 ⇒ 共 5 种**；`module` / `view` **不落授权**，只作目录（§6.2 裁决） | 同上 |
| `AuthorizedAssetsDto`（三 id + `revision` + `fetchedAt` + `assets`） | 抽出共用 `PermissionScope` + `RevisionStamp`（`departmentPath` / `roles` / `teamIds` / `policyRevision`） | 同上 + `dtos/authorization.dto.ts` |
| — | `ConnectorDescriptor` / `ConnectorModule` / `ViewDescriptor` / `OperationDescriptor`（资产目录四类） | **新建** `types/asset-catalog.types.ts`（原拟 `operation-catalog.types.ts`，合并为一个文件） |
| — | `ApprovalAction` / `ApprovalMatch` / `ApprovalRule` / `ApproverSpec` / `ApprovalPolicyDto` | **新建** `types/approval-policy.types.ts` + `dtos/approval-policy.dto.ts` |
| — | `ViewDescriptor`（表单目录 = `ResourceSpec` 投影）+ `bindings`（表单能力 → MCP 工具） | 并入 `types/asset-catalog.types.ts` |
| — | `ReflectTreeDto`（全域数映授权树 —— **派生视图**） | **新建** `dtos/reflect-tree.dto.ts` |
| — | `OperationDescriptor.capability`（← `CapabilityKind`）+ `AuthorizationEntry.fieldPolicy`（← `MaskKind`） | 同上 |
| `OperationTarget{kind:'tool'}`（`schema/resource.types.ts`） | ★ **既有，本章只复用** —— 「表单 ← MCP」的绑定不新造 | 不改 |
| `CapabilityKind`（7 个：`list/get/create/update/delete/export/import`） | `OperationDescriptor.verb`（7 个：`query/create/update/delete/export/approve/exec`）与之**多对多**（读只有 `query`；`import` 归 `create`） | 见 §6.9.2：**两个维度，都保留** —— 归一表 + 读继承在 §6.9.2 ①② |
| — | `ApprovalSubject` / `ApprovalTask` | **新建** `types/approval-task.types.ts` |
| `GetPermissionsDto`（系统权限 + `pages`） | 纳入 `PermissionScope` 头部（字段名不变） | `dtos/permission.dto.ts`（微调） |
| `GrantRule` / `resolve()`（RB1 / RB2，尚未落地） | **本章不重复定义**，字段与之对齐 | `types/authorization.types.ts` |
| — | **`PermissionScope` + `RevisionStamp`**（共用信封，§6.1） | **新建** `types/permission-scope.types.ts` —— ★ 落地裁决：**不并进 `authorization.types.ts`**；它被资产授权 / 系统权限 / 审批策略 / 全域数映树**四个 DTO 共用**，塞进授权文件会让另外两处去 import「授权」，语义倒挂 |

#### 6.8.1 落地状态（2026-10-15）

**上表「新建 / 扩展」已全部落地** `dasep-common`（**6 个新文件 + 3 处扩展**），并配契约自检
[`tests/permission-object-model.test.ts`](../../tests/permission-object-model.test.ts)（20 条）：
它把 §6.7.2 那段 mock 载荷按本节类型**原样装下**（显式类型标注 ⇒ 装不下就编译失败），
再断言目录引用自洽 / 五类 kind 齐全 / `approve` 必带 `approver` / 树节点不含授权字段 / 树与 assets 同 `revision`。

**三条落点裁决**（实现时定的，解释为什么和「直觉」不同）：

| 裁决 | 理由 |
|---|---|
| **全部落 `types/` + `dtos/` 平铺**，不新建 `src/rbac/` | `types/` 平铺是本仓范式（`authorization.types.ts` / `permission.types.ts` / `approval-store.ts` 全在此），新文件与它们**同类**；等引擎（策略求值 / 树派生 / 单据状态机）落地时再考虑建目录 |
| **`src/permission/` 一个字不改** | 它是**本地沙箱三档矩阵**（`PermissionMatrix` / `PermissionDecisionKind`）的专属目录，语义是「agent 能力边界」（能不能写文件 / 跑命令 / 联网），**不随云端信封下发**；它有目录是因为有**加载器 + 引擎**，本章**只有类型**。混进去会让人误以为「矩阵也归云端下发」 |
| **审批不另开目录** | `approval-policy.types.ts`（规则）+ `approval-task.types.ts`（单据）与既有 `approval-store.ts`（**回合内** pending）**并列紧邻**，靠文件名区分两类「审批」—— 比散到另一个目录更好找 |

> ⚠️ **待拍板（本节暴露的缺口）**：**资产目录三类（`connectors` / `views` / `operations`）没有端点 DTO**。
> §6.0 只说「物理上平包四个端点」，本节也只定义了**领域类型** —— 目录的 wire 形态未定：
> ① 随某个端点下发（如挂进 assets 响应）？② 还是**纯本地现算**（`connector_instance` + `adapter_profile` + MCP `tools/list`，不经网络）？
> 契约自检里因此**回避了完整引用完整性断言**（`operations[]` 在 §6.7.2 明说是「片段：只列被授权的那几个」）。

> ⚠️ **`ApprovalTask` 与 `ApprovalAskView` 是两个东西，别合并**：
> `ApprovalAskView` 是**回合内、内存、120s** 的授权条（系统权限场景）；
> `ApprovalTask` 是**跨天、落盘、一次性**的业务审核单。
> **共用 UI 与 respond RPC**（§3.3 的结论），但**模型不合并** —— 前者随进程消失，后者必须活得比进程久。

---

### 6.9 全域数映（reflect）：授权业务树

「全域数映」是**已落地**的页面（见 [reflect.zh.md](./reflect.zh.md)）：左树 **业务系统 → 模块 → 表单** 三级，
选到叶子后右侧渲染该表单（`ResolvedView` → `DataListView`）。
**但它现在的树是写死的 mock**（`dasep-desktop/data/reflect.ts` 的 `REFLECT_SYSTEMS`，六个系统硬编码）—— 本节把它接上授权。

#### 6.9.1 树就是「授权的投影」

> ★★ **一句话口径：一张表单之所以出现在树里，是因为它的某个 MCP 工具被授权了。**
> —— 这正是「**表单本质就是授权的 MCP**」在模型上的意思（§6.3.4 的 `bindings`）。

```ts
/** 全域数映左树。★ **派生视图**（§6.0 的 assets × 目录），**不引入新事实**。 */
interface ReflectTreeDto {
  revision: string
  /** 只含「下面还有可见表单」的系统 */
  systems: readonly ReflectSystemNode[]
}
interface ReflectSystemNode {
  connectorId: string
  systemCode: string                      // 'yonyou-u8'
  systemName: string                      // '用友 U8'
  instanceName: string                    // '用友 ERP（生产）'
  modules: readonly ReflectModuleNode[]   // ★ 空数组 = 该系统没有模块层（reflect §2）
  views?: readonly ReflectViewNode[]      // ★ 无模块层的系统：叶子直挂这里（与 modules 恰一非空，补于 2026-10-15）
}
interface ReflectModuleNode {
  moduleId: string
  name: string                            // '总账'
  views: readonly ReflectViewNode[]
}
interface ReflectViewNode {
  viewId: string                          // 'openapi:yonyou-gl-1/vouchers'
  title: string                           // '凭证管理'（reflect：右侧标题取它）
  kind: 'form'                            // `ResolvedView` 形态（本轮只有 'form'）
  /** ★ 该用户在这份表单上可用的能力闸门 = 右侧按钮的可见性 */
  capabilities: readonly CapabilityKind[]
}
```

**可见性规则（三条，全是「派生」不是「新事实」）**：

| 层级 | 出现条件 |
|---|---|
| **表单** | 其 `capabilities` **含 `list`**（= `list` 的 `toolId` 被 `allow`、且未被 `deny` 压过）—— ★ **没有 `list` 的表单不进树**：右侧渲染的就是列表页，进得去也出不来。<br>★ **这就是「有 `query`（查看 / 查询）权限 ⇒ 出现菜单 + 能查列表 + 能看数据」** —— 业务语义上**一个 `query`**，落到闸门展开为 `list` + `get`（§6.9.2 ① 归一表 + ② 读继承） |
| **模块** | 其下 **≥1 个表单出现** —— **空模块不展示** |
| **系统** | 其下 **≥1 个模块出现**；无模块层的系统 ⇒ 其下 ≥1 个表单出现 |

> ★ **不展示「被拒」的东西**：树只表达「我能用什么」，不表达「谁被拒了什么」—— 与 §3.2 G3 一致
> （客户端不持有授权规则集）。**这与「控制台能看到 deny 清单」不矛盾**：那是管理面，这是员工面。

#### 6.9.2 两份数据怎么合流（右侧按钮是怎么亮起来的）

| 层 | 谁提供 | 产物 |
|---|---|---|
| **契约声明** | `ResourceSpec.ops`（机械推导，零 IO） | 「这个表单**可能**有哪些能力」 |
| **授权求值** | `assets`（§6.2） | 「**这个人**能用哪些动作」 |
| **合流** | `compose()`（`dasep-common/src/schema`） | `ResolvedView.capabilities: Record<CapabilityKind, boolean>` |
| **渲染** | `DataListView` | 按钮 / 列 / 字段的可见性 |

⇒ **reflect §4 里那份硬编码 `fixture.permissions.ops`，将来就是「契约声明 ∩ 用户授权」的产物** ——
**不需要另造一套「表单权限」模型**，复用 `CapabilityKind` + `AuthorizationEntry{kind:'operation'}` 即可。

**三处必须对齐（否则按钮与树对不上）**：

**① ★ `verb` ⇄ `capability` 归一表**

两张词表**各自固定**，靠 `OperationDescriptor` 的**单条记录**把它们连起来：

| `CapabilityKind`（表单闸门，7 个固定） | ← 由哪些 `verb` 归一 | 说明 |
|---|---|---|
| `list` | **`query`** | 列表 / 检索 |
| `get` | **`query`** | 详情（同一个 `query`；授权侧通常**只需写 `list`**，`get` 由**读继承**补齐 —— 见 ②） |
| `create` | `create` | 新建 |
| `update` | `update` | 修改 |
| `delete` | `delete` | 删除 |
| `export` | `export` | 导出 / **下载** |
| `import` | **`create`**（归入） | 批量导入 ≡ 批量新建（`writeLike: true`） |
| ——（无对应） | `approve` | **审批动作**：不是表单按钮，只有**审批闸门** |
| ——（无对应） | `exec` | **其它执行**（如触发流程）：同上，**不产生表单闸门** |

> **两张表为什么都要留**（而不是合成一张）：
> - `query` → **两个** capability（`list` / `get`）；`create` ← **两个** verb（`create` / `import`）⇒ **不是双射**；
> - `capability` 是**既有契约**（`resource.types.ts` L93；`compose.ts#buildCapabilities()` 已消费；
>   `page-model.ts#opIntent(op: OpKind)` 直接吃 `OpKind`）⇒ **不改**；
> - `verb` 承载 `approve` / `exec` 这两个**没有表单闸门**的业务动作，`capability` 表达不了。
> ⇒ **`verb` 管「审批策略怎么写」**（§6.4 的 `match.verb`，`[]` = 任意）；**`capability` 管「按钮亮不亮」。**
> ❗ 因为**多对多**，归一**不能反推** —— `OperationDescriptor.capability` **必须显式写**。

**② ★ 读继承（让「有 `query` 就能一路看下去」在数据上成立）**

> 口径：**求解 `get` 时，若同一 `viewId` 的授权清单里没有任何 `get` 条目，则 `get` 继承 `list` 的判定。**

- **理由**：列表本身就是「入口」—— **能看列表却点不开详情，在业务上几乎总是事故**；
  而「只准看列表、不准点开」这种需求的稀有度，远低于它的实现与解释成本。
- **可覆盖**：想要严格分离，在下发清单里**显式给一条 `get`**（`allow` / `deny` 都行）——
  **继承只在「缺席」时生效，绝不覆盖显式条目**（§6.7.2 的 mock 就显式给了 `order.detail`，可直接对照）。
- **不破 L-7**：这是**求值期的一条规则**，不是第二份数据（清单里始终只有 `list` 那一条）。
- **范围**：只作用于**同一份表单内**的 `list` → `get`；**不跨表单、不跨 connector**（跨系统继承没有语义）。
- **前提**：表单**契约上得先有 `get`**（`ResourceSpec.ops.get` / `bindings` 里有它）——
  读继承解决的是「**授权缺席**」，**不创造能力**。契约没有 `get` ⇒ 授权写什么都不会出现详情按钮。

**③ 字段级可见性**（与上面无关，并列的一条）

| 事项 | 口径 |
|---|---|
| 字段级可见性 | `AuthorizationEntry.fieldPolicy`（列级）→ `ResolvedField.readOnly` / `ResolvedColumn.hidden` / `ResolvedDetail.mask`。**契约侧声明「哪些字段敏感」，授权侧定「这个人看不看得到」** |

#### 6.9.3 端点与落点

- **建议端点**：`GET /api/v1/authorization/business-tree`（与 assets **共用同一 `revision`**）。
  它是**视图**、不是新事实源 —— 若客户端已持有 `assets` + 目录，**本地派生亦可**（两条路都通、不互斥）。
- **本地落点**：`dasep-desktop/data/reflect.ts` 的 `REFLECT_SYSTEMS` 从常量改为**取数**；
  类型从 `RfSystem` / `RfModule` / `RfBusiness` 收敛到本节的 `Reflect*Node`
  （**保留旧名不改**：`RfBusiness.id` 即 `viewId` —— 改名是纯 churn）。
- **mock 位置**：同 §6.7.2 —— 只换 `fetchAuthorizedAssets()` / `fetchApprovalPolicy()` 的返回值，
  **树由真逻辑派生**。⚠️ **别把树写死成第二份 mock**（那就是第二个真源）。

#### 6.9.4 树与右侧：权限怎么读（★ 分开读，但**不是两套权限对象**）

> 用户口径：**树这一层「只拿数据、有个查看列表的全局就可以返回」**；而右侧列表上的操作权限
> （查看详情 / 修改 / 下载）**才是前面那套权限模型管的事**。

**裁决：分开读 —— 但"分开"的是同一份授权的两个「投影」，不是两份事实。**

| 面 | 读什么 | 从哪读 | 粒度 |
|---|---|---|---|
| **左树**（导航） | `capabilities`（7 个闸门的**已求值结果**，如 `["list","export"]`） | `ReflectTreeDto`（§6.9.1） | **粗** —— 只够判「**出不出现**」+「**有哪些按钮**」 |
| **右侧**（工作区） | `ResolvedView`（含 `capabilities` / `ResolvedColumn.hidden` / `ResolvedField.readOnly` / `ResolvedDetail.mask`） | **本地 `compose(ResourceSpec, ViewConfig)`** —— 授权来自 `assets`，展示意图来自本地 `ViewConfig` | **细** —— 动作级 + 字段级 |

**★ 为什么不在树节点上嵌一个「权限对象」**：

| 判据 | 结论 |
|---|---|
| 树这一层 UI **读得到**它吗？ | 只读三件事：**出不出**、**标题**、**有哪些按钮** ⇒ 只用到 `capabilities` |
| 嵌完整 `AuthorizationEntry` 会怎样？ | `effect` / `subject` / `mandatory` / `dataScope` / `fieldPolicy` / `trace` 全量进树 ⇒ **与 `assets` 构成第二真源**（违反 L-7），**同一份授权存两处、必然漂移** |
| `fieldPolicy`（字段级）嵌不嵌？ | ❌ **绝不嵌**。一张表单几十个字段 × N 张表单 ⇒ 树体积爆炸；字段级是「**选中之后**」的事 |
| 那让前端自己算行不行？ | 行，但要跑 join；而 **「这张表单出不出」这个判断本身就需要它**（要有 `list`）⇒ 既然非算不可，顺手把 7 个布尔一起给，**成本 ≈ 0** |

⇒ **树节点带的是「投影」（`capabilities: CapabilityKind[]`），不是「对象」。** 这是刻意的，不是图省事。

**★ 一条硬约束（否则会出现鬼故事）**：
树的 `capabilities` 与 `assets` 必须**同一次求值、同一 `revision`** 产生 ——
否则会出现「树里有『导出』按钮，点进去却没有」的漂移。⇒ **tree / assets 两个端点共用 `revision`**（§6.0 已定）。

**术语对齐（先钉死，免得起分歧）**：

| 用户口语 | `CapabilityKind` | reflect / schema-form 里叫 |
|---|---|---|
| 查看列表 | `list` | 列表页（`ResolvedList`） |
| 查看详情 | `get` | 详情视图（`ResolvedDetail`） |
| 修改 | `update` | 表单视图（`ResolvedForm`） |
| **下载** | **`export`** | 工具栏「导出」 |
| 新建 / 删除 | `create` / `delete` | 工具栏「新建」/ 行操作「删除」 |

> ★ **「查看列表」与「查看详情」在业务语义上是同一个动词 `query`** ——
> 表里的 `list` / `get` 是它落到**表单闸门**时展开的两个键（§6.9.2 ① 归一表 + ② 读继承）。
> **授权侧写一条 `list` 即可**（`get` 缺席时自动继承）。

**★ reflect 现有 mock 怎么归位**（口径：那份 mock「**没经过详细设计**」，**别拿它当真源**）：
`data/reflect-forms/*` 的四块按本模型重新归位，**只有一块要被替换**：

| fixture 块 | 归位 | 动作 |
|---|---|---|
| `openapi` | `ResourceSpec`（契约，机械推导） | 保留 |
| **`permissions`**（`ops` / `readOnlyFields` / `hiddenFields` / `maskedFields`） | ★ **本模型接管**：`ops` = `capabilities`（**契约声明 ∩ 授权求值**）；字段三件套 = `AuthorizationEntry.fieldPolicy` | **删掉硬编码**，改由 `assets` + `compose()` 求值 |
| `layout`（列 / 筛选 / 文案） | `ViewConfig` —— **本地展示意图** | 保留（**不下发、不进授权模型**） |
| `rows`（内存假数据） | 取数桥占位 | 保留（将来换真数据） |

> ⇒ **一句话**：`permissions` 那份硬编码是「**将来由授权模型算出来的东西**」，**不是「要下发的东西」** ——
> 这正是 §6.9.2 说「**不需要另造一套表单权限模型**」的原因。

---

## 七、与五源合流的接口（本文与 §7 的接缝）

### 7.1 一次三方业务系统调用的完整旅程

```
模型想调 erp.querySalesOrder({ region: 'east' })
  │
  ├─[B 装配期] filterVisible：erp.querySalesOrder 是否在授权清单？
  │           否 ⇒ 工具压根不在模型可见清单（模型不知道它存在）
  │           是 ⇒ 注入 schema（含 dataScope 提示，供模型构造参数）
  │
  ├─[A 运行期] tools/pre-execute → 五源 meet
  │   ① 系统权限  (skill-guard)         : allow
  │   ② rbac      (dasep-rbac)          : ★ resolve() 求值 → allow/deny（带 trace）
  │   ③ entitlement                     : allow（额度够）
  │   ④ approval   (dasep-approval)     : 写类 ⇒ ask（单条，去重）
  │   ⑤ guardrail                       : allow（出网白名单内含网关）
  │   ⇒ meet: ask（最严）→ 一条弹窗「erp.updateCustomer 需审批，理由：写操作」
  │
  ├─[用户批准] → 调用发出（带会话身份头）
  │
  ├─[C 云端] 网关：会话身份 × 工具 × dataScope 重新求值
  │      ① 工具级：这个身份能不能调 erp.querySalesOrder？否 ⇒ 403
  │      ② 参数级：客户端声明 region:'east'，规则只给 dept ⇒ **静默收窄**
  │      ❌ 越权 ⇒ 403（客户端应 fail-fast，不该发出）
  │
  ├─[C 上游] 网关把 (会话身份 + dataScope 标签) 透传给上游对接层
  │      ★ 行级过滤的真正落点在这里，不在网关（§5.2 约束 4）
  │      上游不支持细粒度过滤 ⇒ 只能靠"受限上游账号"，否则 dataScope 是纸面的
  │
  └─[审计] 记录：谁 / 何时 / 哪个工具 / 判定来源(rbac:dept-grant#42) / 成功与否
          ⚠️ 不记参数值与返回体（L-5 / 零存储）；trace 上报前降级为不透明 id（§2.3 口径 B）
```

### 7.2 本文新增的东西**不构成第六个决策源**

**层级求解发生在 `rbac` 源内部**（`resolve()` 是 rbac 的纯函数），对 meet 算子而言仍是「一个源、一个决策」。
这是刻意的 —— `permission-model.zh.md` §7.2 的教训是「多决策源 + 无合并步 ⇒ 弹窗数按源数放大」，
**绝不能在 rbac 内部再裂出 4 个（商户/部门/团队/个人）各自 ask 的源**。

**合并后的 `ask` 必须只有一条**，理由文本要把各源的理由**拼在一起**（§7.2 规则 3）。

---

## 八、落地清单（RB 系列）

> 承接 `permission-model.zh.md` 的 E 系列（E0–E6）。本文编号 **RB**，避免与 E/P 系列混。

| # | 做什么 | 层 | 优先级 | 依赖 |
|---|---|---|---|---|
| **RB1** | **契约升级**：`AuthorizationEntry` 增 `subject` / `effect` / `mandatory` / `dataScope` / `origin`；`AuthorizedAssetKind` 增 `operation`；新增 `GrantRule` 类型。**字段级全貌见 §六** | `dasep-common` | **P0** | 需拍板 kind 命名（§3.4 / §十一 C6） |
| **RB2** | **纯函数求解器** `resolve(ctx, assetId, rules)`（§2.3 **修正版**伪码）+ `trace` + `subjectMatches`（部门祖先链） | `dasep-common` | **P0** | RB1 |
| **RB3** | `dasep-rbac` 接求解器：`canUse` 增主体上下文入参（默认取当前会话身份）；**分三个阶段接**（`resolve` → `createAuthorizationAccess` → `canUse`，§3.3） | 插件 | **P0** | RB1/RB2 |
| **RB4** | **云端下发扩展**：DTO 保持「已求值扁平清单」，**另加** `trace` 与 `origin`/`dataScope` 字段；**`revision` 与角色/团队变更同源**（§3.5 / §十一 C2） | `dasep-common` + 云端 | **P0** | RB1 |
| **RB5** | **安装闸门**（§4.4）：来源分档 + 六态生命周期 + 未授权不注册（`skill-registry`） | 插件 | **P0** | 无 |
| **RB6** | **B 层 `filterVisible`**：装配期裁提示词 / 技能 / 连接器 schema / 工具清单 | 插件 | **P0** | RB3 |
| **RB7** | **A 层兜底**：`pre-execute` 接 `rbac` 判定（E1 的具体化） | 插件 | **P0** | RB3 |
| **RB8** | **审批合流**：安装审批 + 首次使用确认 + 写类审批 → **同一条** `dasep-approval` 通道 | 插件 | **P1** | `business-approval.zh.md` B 系列 |
| **RB9** | **数据范围注入**：`dataScope` 传给连接器实现侧（不拼过滤条件，只传标签）；**含「上游是否支持细粒度过滤」的接入检查项**（§5.2 约束 4） | 插件 + 连接器 | **P1** | RB1 |
| **RB10** | **云端 MCP 聚合网关**：逐工具暴露 + 会话身份二次校验（**工具级 + 参数级**，§5.2 约束 4）+ 元数据审计（**零存储**）；**优先复用 `connector-hub` 的 WS 通道** | 云端 | **P1** | RB4 |
| **RB10b** | **（新增）** `dataScope` 透传协议：网关 → 上游连接器对接层的标签契约 + 上游能力标注 | 云端 + 连接器 | **P1** | RB10 |
| **RB11** | **管理员授权台**：逐工具授权 / 部门默认 / 个人覆盖 / 离职回收 / 变更审计 | 云端 | **P1** | RB10 |
| **RB12** | **策略模板**（只读包 / 审批包 / 全量包） | 云端 | **P2** | RB11 |
| **RB13** | **团队（角色组）管理界面**：团队的创建、成员、角色绑定 | 云端 | **P2** | RB11 |
| **RB14** | **授权变更事件** `dasep/grant/*` → `dasep-audit` | 插件 | **P2** | RB3 |
| **RB15** | **（新增）权限未就绪的三态文案**（§3.3 表）：未登录 / 有快照 / 无快照 —— **决策 fail-closed，文案不要 fail-silent** | 插件 | **P1** | RB3 |
| **RB16** | **（新增）会话级授权版本戳**：装配记 `revision`；收窄时下一次 `pre-execute` 按新清单求值 + 重装配/提示（§3.5） | 插件 | **P1** | RB4/RB3 |
| **RB17** | **（新增）`trace` 上报降级**：本地留全量，上报前降为不透明 id/哈希（§2.3 口径 B） | `dasep-common` + 插件 | **P2** | RB14 |

**建议实施顺序**：
`RB1 + RB2`（契约与纯函数，零依赖可先做）→ `RB5 + RB6 + RB7 + RB15`（客户端闸门与文案，纯客户端可验证）
→ `RB4 + RB16`（清单版本闭环）→ `RB10 + RB10b + RB11`（云端闭环，**全新工程**）
→ `RB8 + RB9` → 其余。

> ⚠️ **顺序上的一个提醒（复核新增）**：`RB10/RB11` 看起来是 P1，但**它们是全新服务**
> （`dasep-mcp-server` 目前只有骨架），工作量与"补接口"不是一个量级。
> 若近期目标是**让客户端权限体系跑起来**，`RB1–RB9 + RB15/RB16`（全部在客户端侧与契约层）**已构成可交付闭环**
> —— 代价是 `dataScope` 只做"意图校验"，真正的数据边界要等 `RB10b`。**建议按这个批次切**（§十一 C7）。

---

## 九、风险与坑

1. **⚠️ 不要把「已求值清单」与「规则集」混成一个东西**（§3.2 G3）。
   客户端要的是**扁平结果**（零 IO 判定）；云端要的是**规则矩阵**（管理 + 审计）。
   混在一起 ⇒ 要么客户端判定变慢（要遍历规则），要么管理员看不到全貌。
2. **⚠️ 团队绝不能做成层级实体**（§2.1）。一旦成为实体，就要回答"资源属于哪个团队、隔离范围怎么算"，
   而团队天然跨部门 ⇒ 组织树无法自洽。**标签集合是唯一正确形态**。
3. **⚠️ 层级求解不得裂出多个 ask**（§7.2）。四层是**求解顺序**，不是四个决策源。
   每条 grant 各自 ask ⇒ 一次调用四个弹窗，正是 §7.2 修掉的病。
4. **个人级能覆盖部门级，但不能解上层的 `mandatory`**（§2.2 规则 2）。
   没有 `mandatory` 这个口子，平台/部门级合规限制会被任意下层绕过。
   ⚠️ 但记住 `mandatory` 是**策略语言不是安全边界**（§2.3 口径 A）—— 真正的边界是云端二次校验。
5. **无规则 = deny，别改**（§2.3）。fail-closed 是 `authorization.types.ts` 的既有口径。
6. **数据范围只传标签、云端重新求值**（§4.3）。客户端拼过滤条件 = 越权入口。
   云端收窄时**静默**处理，不返回"你没权限看 all"，避免暴露规则。
7. **零存储与审计的冲突**（§5.2 约束 2）。审计要记"调了什么"，零存储禁止记"返回了什么"。
   **口径：记元数据 + 参数名，不记值**。这条要在网关设计时**先定死**，否则后期加审计会破 L-5。
8. **`operation` kind 一旦定名就难改**。它会出现在 DTO、云端、客户端、审计日志里。
   命名裁决已给（§3.4），要**先拍板再动手**。
9. **`allow_tools`（技能声明）与用户授权是交集，不是替代**（§4.2）。
   技能说"我能调 A/B"，用户只授权 A ⇒ 只能用 A；用户授权 A/C ⇒ 还是只能用 A。
10. **离职回收要全覆盖**：个人直接授权 + 团队授权（间接）+ 临时授权（自然失效）+ 安装态（禁用）。
    漏一条就会出现"人走了技能还能用"。
11. **安装审批不能只拦"安装动作"**（§4.4）。本地导入的技能文件**已经在磁盘上**；
    真正的闸门是**注册期 + 装配期 + 调用期**三层。只拦安装 = 纸面安全。
12. **云端 MCP 网关的定位必须是"协议转换 + 授权"，不是"数据通道"**。
    一旦开始缓存业务数据，就破了 SaaS 零存储（`plugin.zh.md` §1.2）与 L-5。

**以下 #13–#19 为复核（2026-10-14）新增：**

13. **⚠️⚠️ 网关拦不住"工具内部的数据范围"**（§5.2 约束 4，**最容易被误判为"已解决"的一条**）。
    网关只知道"谁调了哪个工具、传了什么参数"，**不知道上游 ERP 里那张单属于谁**。
    ⇒ 若上游系统不支持按组织/标签过滤，**`dataScope` 全是纸面的**。
    接入每个三方系统时**必须**回答："它支不支持细粒度数据过滤？不支持的话隔离靠什么（受限上游账号？）"
    —— 建议写进 `dasep-connector-*` 接入清单 + 在授权台**显式标注**（否则管理员以为配了标签就隔离了）。
14. **⚠️ 清单版本与角色变更必须同源**（§3.5 / C2）。
    若 `revision` 只随"资产目录"变、不随"张三被移出团队"变，**热更新静默失效**：撤销了但还在用。
15. **⚠️ 撤销权限不能只改内存**（§3.5）。上下文是**装配时**快照的：清了内存清单，
    当前会话里已注入的提示词 / schema **不会自动消失**。⇒ 必须在 A 层按新清单重新求值 + 必要时重装配。
16. **⚠️「权限未就绪」不能静默 deny**（§3.3 / RB15）。用户会以为"技能坏了/功能没了"。
    **决策可以 fail-closed，文案不许 fail-silent** —— 三种原因要给三种文案。
17. **⚠️ `trace` 会泄露授权拓扑**（§2.3 口径 B）。它是给**本地 UI 解释**用的；
    上报云端审计前必须降级为不透明 id/哈希，否则遥测回流"谁被拒了 + 商户规则全貌"。
18. **⚠️ 云端那一半是全新工程，别按"补接口"估工作量**（§5.2 约束 4 末段）。
    `dasep-mcp-server` 仅骨架（README 为空、`src/index.ts` 为 0 字节）、`deploy/` 全空、`marketplace/` 为空目录。
    ⇒ 要把 RB10/RB11 当**独立服务立项**，并**优先复用 `connector-hub` 已有的 WS 通道**（别重造长连接）。
19. **⚠️ 复核时注意「文档已写」≠「代码已有」**。本次逐条核验发现：
    §1.2 那条"建议"**已写进 `plugin.zh.md` §0.2**（文档层已落地）；
    而 §4.4 描述的资产市场 / 目录 / 注册 / 审计**全是 29–36 行骨架**（`dasep-asset-market`/`hub`/`skill-registry`/
    `prompt-library`/`approval`/`audit`），`rbac` 是**唯一**有真实现的。
    ⇒ 排期时**以代码为准**，不要被文档完整度误导；也**不要**把这些骨架算成"已有能力"。

---

## 十、待决问题

> 前 10 条为初稿；**#11–#15 为复核新增**。

1. **`operation` kind 的命名**（§3.4）：新增 `'operation'` / `'tool'` / `'rpc'`，还是归入 `connector`？
   ← 与 `permission-model.zh.md` §7.8 #1 是**同一个问题**，需一并拍板。**本文已给建议：`'operation'`**（§3.4）。
2. **`mandatory` 标记谁能设**：只有我们（平台）还是商户管理员也行？（影响合规责任划分）
3. **团队（角色组）谁维护**：商户管理员自建，还是对接 OA 的组织架构（`dasep-connector-oa` 的 `OrgSourceProvider`）？
4. **`dataScope` 的标签词表谁定义**：平台统一（如 `dept-self` / `all`）还是各连接器自定义？
   —— 建议**平台定一套基础词表 + 连接器可扩展命名空间**。
5. **首次使用确认是否可"记住选择"**：记多久（本回合 / 本会话 / 永久）？
   `permission-model.zh.md` §4 P4 已有「本回合」实现（§8.7），可复用。
6. **策略模板是否一期就做**（§5.3）：不做则管理员效率低，做则要先设计模板体系。
7. **云端 MCP 网关的上游凭据模型**：统一由我们持有，还是允许客户 BYO？影响 `dasep-vault` 与 L-6。
8. **审计粒度 vs 零存储的边界**：参数名要不要记？记了会不会从参数名推测出业务数据？
9. **`filterVisible` 是否也裁 `operation` 工具清单**（§3.6）：裁则省 token 但每次装配要算；
   不裁则模型看得见调不了。**建议裁**（与 §7.3 一致）。
10. **跨部门团队的资源可见性**：团队被授权某部门资产后，团队成员（外部门）能否访问该资产的实际数据？
    —— 授权可得 ≠ 数据可见（数据范围还要过 §4.3 的第二级）。这条要在实现前讲清。
11. **（新）上游系统支不支持细粒度数据过滤**（§5.2 约束 4）。不支持时 `dataScope` 怎么落地
    （受限上游账号？只读账号池？还是不接入）？**建议做完全的接入评估模板 + 授权台标注**。
12. **（新）`dataScope` 透传协议谁定**（RB10b）：MCP 网关 → 上游对接层之间用什么形态传
    `{identity, dataScope}`？放在 MCP 请求头、工具参数，还是网关侧会话上下文？**影响 RB10 的实现形态**。
13. **（新）`revision` 的取值范围**（§3.5 / C2）：是「全局单调号」还是「每用户清单的哈希」？
    前者便于比较先后，后者便于命中缓存。**建议：每用户清单哈希 + 一个全局 `policyRevision` 并列**。
14. **（新）会话级重装配的激进度**（§3.5）：清单收窄时，是「下次用户输入前重装配」还是「只提示、等用户手动刷新」？
    重装配更安全但会打断；只提示更平滑但留窗口。**建议：收窄（deny 增量）⇒ 立即在 A 层生效 + 提示；放宽 ⇒ 下次装配**。
15. **（新）本机三档角色与商户级权限的关系**（`plugin.zh.md` §0.2 末）：本机管理员在**商户权限**面前是"最大"还是"也是普通用户"？
    —— 单机无租户时是本机管理员说了算；一旦接入云端租户，**本机角色不能放宽商户级 `mandatory`**（否则绕过了合规）。

---

## 十一、复核结论（2026-10-14，逐条读源码）

> 本节记录**对初稿的核验结果**，供后续评审时快速对齐"哪些已确认、哪些要改"。

### 11.1 核验通过（初稿结论成立）

| 初稿结论 | 核验方式 | 结果 |
|---|---|---|
| §3.2 **G1–G6 六个契约缺口** | 逐字段比对 `authorization.types.ts` + `authorization.dto.ts` | ✅ **全部属实**（证据见 §3.2 表） |
| §1.1「`rbac` 是唯一有真实现的插件」 | 统计各插件 `src/index.ts` 行数 | ✅ 属实：`rbac` 有 `service/authorization.ts` 真实现；`asset-market`(31)/`asset-hub`(29)/`skill-registry`(31)/`prompt-library`(29)/`approval`(36)/`audit`(33)/`entitlement`(29)/`guardrail`(35)/`vault`(29) **全是骨架** |
| §4.4「`dasep-installation` 不是资产管理插件」 | 读其职责描述（实例身份 / Profile / 心跳 / 本机角色） | ✅ 属实（§4.4 的归属建议成立：**推荐方案 A**，挂在 `asset-hub`/`asset-market`） |
| §7.2「不构成第六个决策源」 | 对照 `permission-model.zh.md` §7.2 | ✅ 与铁律一致，**必须坚持** |
| §4.2「`allow_tools` 与用户授权取交集」 | 对照 `plugin.zh.md` §14 第 7 项（"市场安装权限 = 声明 ∩ 租户授权"） | ✅ 一致 |

### 11.2 需要更正 / 补充（C1–C7）

| # | 位置 | 问题 | 处置 |
|---|---|---|---|
| **C1** ⭐ | §5.1 图 / §5.2 | 图上「Agg → 服务端二次校验」的虚线**误导**：网关**看不到上游业务数据模型**，做不到行级过滤；`dataScope` 的落点在**上游连接器侧** | ✅ 已新增 **§5.2 约束 4**（含"三段执行"与接入反问），并改写 §7.1 旅程 |
| **C2** ⭐ | §3.2 G3 / §3.5 | `revision` 语义未定，**若不含"角色/团队变更"则热更新静默失效** | ✅ 新增 **§3.5 清单版本与失效**（四条建议）+ 风险 #14/#15 |
| **C3** | §2.3 伪码 | 初稿伪码有**两处放宽权限**的漏洞：① `mandatory` 只看 merchant 层（部门层设的被忽略）② 多条 `allow` 任取一条而不取交集；另**漏了 asset 匹配**与**部门祖先链匹配** | ✅ 伪码已重写并标注「修正 1 / 修正 2」 |
| **C4** | §1.2 | 该"建议"**已被采纳**（`plugin.zh.md` §0.2 已写入），初稿仍写"请确认"，会让人重复决策 | ✅ §1.2 改为「✅ 已被采纳」+ 记录改动点在 `plugin.zh.md` |
| **C5** | §3.3（新增） | 初稿没说清**现有 `AuthorizationAccess` 读面与新 `GrantRule` 求值面的分层关系**，也没区分「未就绪」的三种原因 | ✅ 新增 **§3.3**（两阶段流水线 + 三态文案表）+ RB15 |
| **C6** | §3.4 / §5.4 | kind 命名建议散在 §5.4 且给了两个候选（`operation`/`tool`），未论证 | ✅ 前移为 **§3.4 命名裁决**，明确选 `'operation'` 并给出否掉 `tool`/`rpc` 的理由；§5.4 改为指针 |
| **C7** | §八 落地清单 | 把云端 RB10/RB11 与客户端 RB1–RB9 并列成"P1"，**低估了工作量**（云端是全新服务，`mcp-server` 仅骨架） | ✅ 新增 **RB10b/RB15/RB16/RB17** + 顺序提醒（客户端批次**已构成可交付闭环**） |

### 11.3 与另两份文档的一致性核对

| 文档 | 交叉点 | 核对结果 |
|---|---|---|
| `permission-model.zh.md` | §7.6 #4 / §7.8 #1（kind 缺失）、#3（未就绪语义）、§7.2（五源铁律）、§7.3（三层）、§7.4（客户端不可信） | ✅ 全部对齐；本文对 #4 给了**收敛结论**（`module` / `view` / `operation`），对 #3 给了**三态文案**（§3.3 / RB15） |
| `business-approval.zh.md` | §1.6（O1–O4 四类审批对象、资产三态）、§3.13（单据持久化）、§3.14（租户多级 + 覆盖规则） | ✅ 对齐，且**两处覆盖规则方向不同是有意的**：rbac/授权 = 下层可放宽（除 `mandatory`）；审批 = **更严者胜**、只有**显式例外**可放宽（§3.14(b)）。⚠️ **两套规则不能共用一段代码**（§3.14(b) 已注明） |
| `plugin.zh.md` | §0.2（团队=角色组 ✅ 已采纳）、§4 第 8/11/12/14 项、§1.8 HITL | ✅ 对齐；§1.2 的建议已在 §0.2 生效 |

> **唯一需要在实现时特别注意的"文档间张力"**：`mandatory` 这个机制（本文）与审批的「更严者胜」（`business-approval.zh.md`）
> 描述的是**两条不同的链**（授权 vs 审批），但两者都叫"不可被下层放宽"。
> 实现时**别把 `mandatory` 当作审批策略的字段** —— 授权侧用 `mandatory`，审批侧用"更严者胜 + 显式例外"。

---

## 附录 A：现有实现坐标

| 主题 | 路径 |
|---|---|
| 授权契约（kind / entry / 判定读面 + 纯函数） | `dasep-common/src/types/authorization.types.ts` |
| 授权 wire DTO | `dasep-common/src/dtos/authorization.dto.ts` |
| rbac 实现（拉取 + 快照兜底 + `canUse`） | `dasep-plugins/control-security/dasep-rbac/src/service/authorization.ts` |
| rbac 装配 | 同上 `src/index.ts`、`src/sections/{config,service}.ts` |
| 系统权限闸门（三档） | `dasep-plugins/asset-authorization/dasep-skill-guard/src/sections/guards.ts` |
| 连接器契约（action 调用面） | `dasep-common/src/types/connectors-types.ts` |
| MCP 双向桥（命名空间 / 权限映射） | `dasep-plugins/connectors/dasep-connector-mcp/README.md` |
| 商户全局配置 | `dasep-common/src/types/merchant-config.types.ts` |
| 审批存储与 pending | `dasep-common/src/types/approval-store.ts` |
| 审计插件 | `dasep-plugins/observability/dasep-audit/`（**骨架 33 行**） |
| 安装/实例身份插件 | `dasep-plugins/control-security/dasep-installation/`（**职责是实例身份与 Profile，不是资产管理** —— 见 §4.4 归属说明） |
| 权限决策矩阵（系统权限真源） | `config/permission-matrix.json` + 代码侧 `dasep-common/src/permission/permission-matrix.ts` |
| **资产市场 / 目录（安装态候选归属）** | `dasep-plugins/asset-authorization/dasep-asset-market/`（31 行骨架）、`.../dasep-asset-hub/`（29 行骨架） |
| **技能注册表 / 提示词库 / 审批（与授权联动，均为骨架）** | `.../dasep-skill-registry/`、`.../dasep-prompt-library/`、`dasep-plugins/execution-collaboration/dasep-approval/` |
| **云端 SaaS 服务（复核新增）** | `dasep-saas/api/{dasep-mcp-server, dasep-console-api, dasep-connector-hub, dasep-desktop-api}/` |
| ↳ **MCP 聚合网关的落点** | `dasep-saas/api/dasep-mcp-server/`（**仅骨架**：controller/module/service + `/health`，README 空、`src/index.ts` 0 字节） |
| ↳ **可复用通道** | `dasep-saas/api/dasep-connector-hub/`（**已有 WS 长连接网关 + 通用定时器**，"三方业务系统上下行通道"） |
| ↳ **管理员授权台的落点** | `dasep-saas/api/dasep-console-api/`（**仅骨架**，README 说明"为若依 SaaS 前端提供扩展接口"） |
| ↳ **运维基线（尚无）** | `deploy/docker-compose.prod.yml`（0 字节）、`deploy/k8s/README.md`（0 字节） |
| 外部 MCP 资产市场 | `marketplace/`（**当前为空目录**） |
| 权限决策矩阵（系统权限真源） | `config/permission-matrix.json` + 代码侧 `dasep-common/src/permission/permission-matrix.ts` |

## 附录 B：相关文档

| 文档 | 管什么 |
|---|---|
| [`permission-model.zh.md`](./permission-model.zh.md) | 系统权限（三档 + 沙箱围栏）+ **§7 五源合流铁律**（本文继承）+ **§7.6 #4 / §7.8 #1（kind 待决，本文给结论）/ #3（未就绪语义）** |
| [`plugin.zh.md`](./plugin.zh.md) | §0.2 权限模型两维度（**团队=角色组已生效**）、§1.5 四条正交决策链、§1.8 HITL 四层×五动作、§4 第 8/11/12/14 项、§2.6 36 插件清单 |
| [`business-approval.zh.md`](./business-approval.zh.md) | 业务审核 HITL 实现（审核单、注册式回答器、双轨、callId 透传）；**§1.6 四类审批对象 + 资产三态**、**§3.13 单据持久化**、**§3.14 租户多级 + 覆盖规则（更严者胜）** |
| [`concurrency-and-tasks.zh.md`](./concurrency-and-tasks.zh.md) | 多任务后台并发、守卫、容错（长任务与审批交汇处互引） |
| [`config.zh.md`](./config.zh.md) | §6.5 A 类数据禁止落本地文件 |
| [`dasep-api.zh.md`](./dasep-api.zh.md) | 云端 API 约定 |

**本文接收/发出的交叉引用**（复核后应存在的双向关系）：

| 方向 | 对端 | 内容 |
|---|---|---|
| ← 被引 | `plugin.zh.md` §0.2 | 团队定位"完整主体模型见本文 §2" |
| ← 被引 | `permission-model.zh.md` §7.6 #4 / §7.8 #1 | 同一条 kind 待决（本文 §3.4 给结论） |
| → 引出 | `permission-model.zh.md` §7.2/§7.3/§7.4 | 五源铁律 / 三层 / 客户端不可信 |
| → 引出 | `business-approval.zh.md` §1.6 / §3.13 / §3.14 | 资产三态 / 单据持久化 / 租户多级（§4.4 RB8 依赖） |
| → 引出 | `plugin.zh.md` §4 第 11/12/14 项 | 资产目录 / 市场 / `skill-guard` 的上限语义（§4.4 归属候选） |

---

> **状态**：设计稿。本文所有「建议/需拍板」项**尚未落地**；§十 的 15 个待决问题需产品/架构确认后方可开工。
> 契约层（RB1/RB2）**零依赖可先行**，建议作为下一步。
>
> **新增（2026-10-15）**：**§六「云端下发的当前用户权限对象模型」** —— 补上「云端到底发什么」这一层**字段级契约**
> （资产授权 5 类 kind / 操作目录 / 审批策略四层五动作 / 审核单与三类被审对象）。
> 该章**不新增任何实现要求**，只把既有口径落成可照抄的字段名；**mock 依 §6.7.2 的载荷构造**；落地顺序仍以 §八（RB 系列）为准。
>
> **复核状态（2026-10-14）**：初稿已**逐条读源码核验**（见 §十一）。
> - **契约缺口 G1–G6 全部属实**（可直接开工补契约）；
> - **7 处需更正/补充（C1–C7）已全部写入本文**，其中 **C1（网关拦不住行级数据范围）与 C2（清单版本与角色变更同源）
>   影响架构与选型，开工前必须先看**；
> - 一个容易被文档完整度误导的事实：**除 `dasep-rbac` 外，本文涉及的所有插件都是 29–36 行骨架**，
>   云端 `dasep-mcp-server` / `dasep-console-api` 同样是骨架，`deploy/` 与 `marketplace/` 为空。
>   ⇒ **排期以代码为准**。
