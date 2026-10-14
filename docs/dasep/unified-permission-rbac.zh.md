# DASEP 统一权限体系（RBAC + 授权 + 审批）：组织层级 · 资源分类 · 云端 MCP 聚合

> **本文与 [`permission-model.zh.md`](./permission-model.zh.md) 的分工**（避免两份文档谁权威的漂移）：
> - `permission-model.zh.md` §1–§6：**系统权限**（本机能力边界、三档、沙箱围栏）—— 本文不重复。
> - `permission-model.zh.md` §7：**五源合流铁律**（`hide > deny > ask > allow`、meet 单调、单决策单审批）—— 本文**继承**，不重写。
> - **本文负责 §7 缺的那一半**：① **组织层级（商户/部门/团队/个人）**；② **资源分类与授权面**（含三方业务系统 / MCP）；
>   ③ **资产安装生命周期与审批**（自装技能自动发起审批）；④ **云端统一 MCP 暴露与管理员接口授权**；
>   ⑤ 与之配套的**契约升级清单**与**落地顺序**。
> - 策略语义归 [`plugin.zh.md`](./plugin.zh.md) §0.2 / §1.5 / §1.7 / §1.8；HITL 实现归 [`business-approval.zh.md`](./business-approval.zh.md)。
>
> **范围口径**：本文是**设计稿（未落地）**。`permission-model.zh.md` §7 已声明「云端 E 系列本轮先不做」，
> 本文属同一批，**写设计不写代码**；但契约层缺口（§7.6 #4 的 kind 缺失等）建议**先补契约、后补实现**。
>
> **本轮复核（2026-10-14）**：对初稿做了「逐条读源码」核验，结论见 **§十**。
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
| G1 | **`AuthorizedAssetKind` 只有 4 种** | `'skill' \| 'connector' \| 'prompt' \| 'agent-pack'` | 新增可授权动作的 kind；**本文建议统一名 `'operation'`**（见 §3.4 命名裁决） |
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
- ⚠️ **名一旦定就难改**（会进 DTO / 云端 / 客户端 / 审计日志），所以**先拍板再写代码**（本文 §十 C6）。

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

## 六、与五源合流的接口（本文与 §7 的接缝）

### 6.1 一次三方业务系统调用的完整旅程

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

### 6.2 本文新增的东西**不构成第六个决策源**

**层级求解发生在 `rbac` 源内部**（`resolve()` 是 rbac 的纯函数），对 meet 算子而言仍是「一个源、一个决策」。
这是刻意的 —— `permission-model.zh.md` §7.2 的教训是「多决策源 + 无合并步 ⇒ 弹窗数按源数放大」，
**绝不能在 rbac 内部再裂出 4 个（商户/部门/团队/个人）各自 ask 的源**。

**合并后的 `ask` 必须只有一条**，理由文本要把各源的理由**拼在一起**（§7.2 规则 3）。

---

## 七、落地清单（RB 系列）

> 承接 `permission-model.zh.md` 的 E 系列（E0–E6）。本文编号 **RB**，避免与 E/P 系列混。

| # | 做什么 | 层 | 优先级 | 依赖 |
|---|---|---|---|---|
| **RB1** | **契约升级**：`AuthorizationEntry` 增 `subject` / `effect` / `mandatory` / `dataScope` / `origin`；`AuthorizedAssetKind` 增 `operation`；新增 `GrantRule` 类型 | `dasep-common` | **P0** | 需拍板 kind 命名（§3.4 / §十 C6） |
| **RB2** | **纯函数求解器** `resolve(ctx, assetId, rules)`（§2.3 **修正版**伪码）+ `trace` + `subjectMatches`（部门祖先链） | `dasep-common` | **P0** | RB1 |
| **RB3** | `dasep-rbac` 接求解器：`canUse` 增主体上下文入参（默认取当前会话身份）；**分三个阶段接**（`resolve` → `createAuthorizationAccess` → `canUse`，§3.3） | 插件 | **P0** | RB1/RB2 |
| **RB4** | **云端下发扩展**：DTO 保持「已求值扁平清单」，**另加** `trace` 与 `origin`/`dataScope` 字段；**`revision` 与角色/团队变更同源**（§3.5 / §十 C2） | `dasep-common` + 云端 | **P0** | RB1 |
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
> —— 代价是 `dataScope` 只做"意图校验"，真正的数据边界要等 `RB10b`。**建议按这个批次切**（§十 C7）。

---

## 八、风险与坑

1. **⚠️ 不要把「已求值清单」与「规则集」混成一个东西**（§3.2 G3）。
   客户端要的是**扁平结果**（零 IO 判定）；云端要的是**规则矩阵**（管理 + 审计）。
   混在一起 ⇒ 要么客户端判定变慢（要遍历规则），要么管理员看不到全貌。
2. **⚠️ 团队绝不能做成层级实体**（§2.1）。一旦成为实体，就要回答"资源属于哪个团队、隔离范围怎么算"，
   而团队天然跨部门 ⇒ 组织树无法自洽。**标签集合是唯一正确形态**。
3. **⚠️ 层级求解不得裂出多个 ask**（§6.2）。四层是**求解顺序**，不是四个决策源。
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

## 九、待决问题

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

## 十、复核结论（2026-10-14，逐条读源码）

> 本节记录**对初稿的核验结果**，供后续评审时快速对齐"哪些已确认、哪些要改"。

### 10.1 核验通过（初稿结论成立）

| 初稿结论 | 核验方式 | 结果 |
|---|---|---|
| §3.2 **G1–G6 六个契约缺口** | 逐字段比对 `authorization.types.ts` + `authorization.dto.ts` | ✅ **全部属实**（证据见 §3.2 表） |
| §1.1「`rbac` 是唯一有真实现的插件」 | 统计各插件 `src/index.ts` 行数 | ✅ 属实：`rbac` 有 `service/authorization.ts` 真实现；`asset-market`(31)/`asset-hub`(29)/`skill-registry`(31)/`prompt-library`(29)/`approval`(36)/`audit`(33)/`entitlement`(29)/`guardrail`(35)/`vault`(29) **全是骨架** |
| §4.4「`dasep-installation` 不是资产管理插件」 | 读其职责描述（实例身份 / Profile / 心跳 / 本机角色） | ✅ 属实（§4.4 的归属建议成立：**推荐方案 A**，挂在 `asset-hub`/`asset-market`） |
| §6.2「不构成第六个决策源」 | 对照 `permission-model.zh.md` §7.2 | ✅ 与铁律一致，**必须坚持** |
| §4.2「`allow_tools` 与用户授权取交集」 | 对照 `plugin.zh.md` §14 第 7 项（"市场安装权限 = 声明 ∩ 租户授权"） | ✅ 一致 |

### 10.2 需要更正 / 补充（C1–C7）

| # | 位置 | 问题 | 处置 |
|---|---|---|---|
| **C1** ⭐ | §5.1 图 / §5.2 | 图上「Agg → 服务端二次校验」的虚线**误导**：网关**看不到上游业务数据模型**，做不到行级过滤；`dataScope` 的落点在**上游连接器侧** | ✅ 已新增 **§5.2 约束 4**（含"三段执行"与接入反问），并改写 §6.1 旅程 |
| **C2** ⭐ | §3.2 G3 / §3.5 | `revision` 语义未定，**若不含"角色/团队变更"则热更新静默失效** | ✅ 新增 **§3.5 清单版本与失效**（四条建议）+ 风险 #14/#15 |
| **C3** | §2.3 伪码 | 初稿伪码有**两处放宽权限**的漏洞：① `mandatory` 只看 merchant 层（部门层设的被忽略）② 多条 `allow` 任取一条而不取交集；另**漏了 asset 匹配**与**部门祖先链匹配** | ✅ 伪码已重写并标注「修正 1 / 修正 2」 |
| **C4** | §1.2 | 该"建议"**已被采纳**（`plugin.zh.md` §0.2 已写入），初稿仍写"请确认"，会让人重复决策 | ✅ §1.2 改为「✅ 已被采纳」+ 记录改动点在 `plugin.zh.md` |
| **C5** | §3.3（新增） | 初稿没说清**现有 `AuthorizationAccess` 读面与新 `GrantRule` 求值面的分层关系**，也没区分「未就绪」的三种原因 | ✅ 新增 **§3.3**（两阶段流水线 + 三态文案表）+ RB15 |
| **C6** | §3.4 / §5.4 | kind 命名建议散在 §5.4 且给了两个候选（`operation`/`tool`），未论证 | ✅ 前移为 **§3.4 命名裁决**，明确选 `'operation'` 并给出否掉 `tool`/`rpc` 的理由；§5.4 改为指针 |
| **C7** | §七 落地清单 | 把云端 RB10/RB11 与客户端 RB1–RB9 并列成"P1"，**低估了工作量**（云端是全新服务，`mcp-server` 仅骨架） | ✅ 新增 **RB10b/RB15/RB16/RB17** + 顺序提醒（客户端批次**已构成可交付闭环**） |

### 10.3 与另两份文档的一致性核对

| 文档 | 交叉点 | 核对结果 |
|---|---|---|
| `permission-model.zh.md` | §7.6 #4 / §7.8 #1（kind 缺失）、#3（未就绪语义）、§7.2（五源铁律）、§7.3（三层）、§7.4（客户端不可信） | ✅ 全部对齐；本文对 #4 给了**收敛结论**（`operation`），对 #3 给了**三态文案**（§3.3 / RB15） |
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

> **状态**：设计稿。本文所有「建议/需拍板」项**尚未落地**；§九 的 15 个待决问题需产品/架构确认后方可开工。
> 契约层（RB1/RB2）**零依赖可先行**，建议作为下一步。
>
> **复核状态（2026-10-14）**：初稿已**逐条读源码核验**（见 §十）。
> - **契约缺口 G1–G6 全部属实**（可直接开工补契约）；
> - **7 处需更正/补充（C1–C7）已全部写入本文**，其中 **C1（网关拦不住行级数据范围）与 C2（清单版本与角色变更同源）
>   影响架构与选型，开工前必须先看**；
> - 一个容易被文档完整度误导的事实：**除 `dasep-rbac` 外，本文涉及的所有插件都是 29–36 行骨架**，
>   云端 `dasep-mcp-server` / `dasep-console-api` 同样是骨架，`deploy/` 与 `marketplace/` 为空。
>   ⇒ **排期以代码为准**。
