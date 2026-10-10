# 动态表单 / Schema 渲染器设计（草案 v0.1）

> 目标：输入 OpenAPI / MCP 契约 + 一份「附加数据」，产出 **列表 / 详情 / 创建编辑表单** 三件套。
> 本文只定「渲染器放哪」与「输入契约长什么样」。

## 0. 一句话结论

**渲染器不消费 OpenAPI，消费 `ResolvedView`。**
`ResolvedView = ResourceSpec（数据契约，由 OpenAPI/MCP 机械编译）+ ViewConfig（附加数据，人工/持久化）`，
两者由一个纯函数 `compose()` 合并。渲染器只认合并结果，**不做任何 schema 判断**。

三条铁律：

1. **推导与展示分离** —— spec 是「数据本来长什么样」，ViewConfig 是「我想怎么摆」，两者不混。
2. **渲染器无状态** —— 只吃 `ResolvedView`，给它一份 resolved 结构就能单测，不需要真 schema。
3. **契约层无 DOM** —— IR / 编译器 / compose 全是纯 TS，Node 与浏览器共用，所以能放 `dasep-common`。

---

## 1. 放哪个模块（落点决策）

| 层 | 内容 | 落点 | 硬约束 |
|---|---|---|---|
| **契约 + 编译层** | IR 类型 + `derive-openapi.ts`、`derive-mcp.ts`、`widget-map.ts`（type→widget 默认映射）、`compose.ts`（合并纯函数） | `dasep-common/src/schema/` | 零 React、零 DOM、可序列化 |
| **渲染层** | `SchemaTable` / `SchemaDetail` / `SchemaForm` / `FieldWidget` + `widgets/*` 原子控件 + `useResource` 取数 hook | `dasep-desktop/src/schema-form/` | 只读 `ResolvedView`，不发请求以外的事件 |
| **取数/执行桥** | `/api/dasep-views/*`：把 spec 落到真实 tool / http 调用 | `dasep-desktop/host/dasep-views.ts`（新 cordis 插件） | 复用 §4 鉴权（inject `connection` + `requestRejection`） |
| **前端 RPC 方法** | `listResource` / `getResource` / `invokeOp` / `describeResource` | `dasep-desktop/src/dsh/client.ts`（挂 `DasepClient`） | 相对路径，走 18818 |
| **ViewConfig 持久化** | `~/.dasep/dasep-desktop/views/<resourceId>.json` | 走 `dasep-config` 桥（同桌面偏好，避开 dev-all 重写） | 不落 DSH profile patch |
| **页面挂载** | `pages/Resource.tsx`（列表/详情/表单三态） | `dasep-desktop/src/pages/` | 加进 `App.tsx` 的 page 联合类型 |

### 1.1 契约层目录结构（已建）

命名跟随 `dasep-common` 既有约定：子域一个目录、`xxx.types.ts` 放纯类型、`xxx-yyy.ts` 放纯函数
（对照 `config/config.types.ts` + `config/config-merge.ts`）。

```
dasep-common/src/schema/
├── index.ts             # barrel（已建）
├── resource.types.ts    # ResourceSpec / FieldSpec / OperationSpec / FieldType …（已建，15 个导出）
├── view.types.ts        # ViewConfig / ListConfig / ColumnConfig / WidgetKind …（已建，18 个导出）
├── resolved.types.ts    # ResolvedView / ResolvedColumn / ResolvedField …（已建，8 个导出）
├── widget-map.ts        # FieldType + format → WidgetKind 默认映射（待建）
├── compose.ts           # ResourceSpec + ViewConfig → ResolvedView（待建，纯函数）
├── page-model.types.ts  # PageModel / UiActionModel / UiIntent …（待建，见 §3.2）
├── page-model.ts        # buildListView / buildDetailView / buildFormView（待建，纯函数）
├── derive-openapi.ts    # OpenAPI 3.x → ResourceSpec（待建）
└── derive-mcp.ts        # MCP tool schema → ResourceSpec（待建）
```

已在 `dasep-common/src/index.ts` 挂 `export * from './schema/index.ts'`，`tsc` 编译通过、产物落地。

**为什么编译层必须放 `dasep-common`**：host 侧的 `dasep-views` 插件要能
①生成默认 spec、②按 IR 做入参校验/字段裁剪，Node 端得复用同一份类型与编译器。
`dasep-common` 是「零 runtime 依赖契约层」（见 `dasep-common/package.json`），正好承载。
**为什么渲染层必须放前端**：React 19 + Vite，`dasep-common` 不允许引入 React。

> **目录名叫 `schema` 而不是 `view-schema`**：① 既有子目录全是单个小写单词、无连字符
> （archive / command / config / crypto / doc / dtos / http / log / paths / session / types / ui / vector …），
> `view-schema` 破例；② `view-schema` 语义偏窄 —— 目录里装的是 `ResourceSpec`，
> 那是列表/详情/表单**三者共用**的数据契约，不是 view 的事；③ 该目录是「声明式视图的 schema 层」，
> `schema` 正好覆盖「数据契约 + 视图配置 + 编译器」。备选 `spec/`（易与测试 spec 混淆）、`views/`（读起来像 React 组件）均否。

> 后续若有第二个消费方（移动端/TUI），再把 `schema-form` 抽成独立包 `@dasep/schema-form`。P0 不抽。

---

## 2. 输入契约

### 2.1 `ResourceSpec` —— 数据契约（机械推导，可随时重算）

```ts
export type FieldType =
  | 'string' | 'number' | 'integer' | 'boolean'
  | 'date' | 'datetime' | 'time'
  | 'enum' | 'array' | 'object' | 'file' | 'unknown';

export interface EnumOption { value: string | number; label?: string }

export interface FieldConstraints {
  minimum?: number; maximum?: number;
  minLength?: number; maxLength?: number;
  pattern?: string;
  step?: number;
  minItems?: number; maxItems?: number;
}

export interface FieldSpec {
  name: string;              // 提交/读取用的键
  label: string;             // title → description → name 兜底
  type: FieldType;
  required?: boolean;
  readOnly?: boolean;        // OpenAPI readOnly：表单禁改，但详情/列表仍展示
  writeOnly?: boolean;       // 密码类：列表/详情不出现，只在表单出现
  nullable?: boolean;
  deprecated?: boolean;
  enum?: EnumOption[];       // 有则 type='enum'
  format?: string;           // email / uri / uuid / date-time / password …
  default?: unknown;
  example?: unknown;
  description?: string;
  constraints?: FieldConstraints;
  itemType?: FieldType;      // array 的元素类型
  itemFields?: FieldSpec[];  // array<object> → 子表列
  fields?: FieldSpec[];      // object → 分组子字段
}

export type OpKind = 'list' | 'get' | 'create' | 'update' | 'delete';

export interface OperationSpec {
  target:
    | { kind: 'tool'; name: string }
    | { kind: 'http'; method: string; path: string };
  bind?: Record<string, string>;     // 表单字段名 → 目标参数名（默认同名）
  paramIn?: Record<string, 'path' | 'query' | 'body' | 'header'>; // OpenAPI 参数位置
  resultPath?: string;               // 从响应取数组/对象，JSONPath-lite：'data.items'
  idField?: string;                  // 默认 'id'
  pagination?: {
    style: 'page' | 'offset' | 'cursor';
    pageParam?: string; sizeParam?: string; cursorParam?: string;
  };
}

export interface ResourceSpec {
  id: string;                        // 'openapi:petstore/pet' | 'mcp:github/create_issue'
  title: string;
  description?: string;
  primaryKey?: string;               // 默认 'id'
  fields: FieldSpec[];
  ops: Partial<Record<OpKind, OperationSpec>>;
  source: {
    kind: 'openapi' | 'mcp' | 'manual';
    ref: string;
    version?: string;
    hash?: string;                   // schema 指纹：变了 → ViewConfig 需复核
    syncedAt?: string;
  };
}
```

### 2.2 `ViewConfig` —— 附加数据（人工 / 持久化 / 可覆盖）

**这就是你问的「附加数据」**。它**不含任何数据形状**，只有「怎么展示、让不让做」。

```ts
export type WidgetKind =
  | 'text' | 'textarea' | 'password' | 'number' | 'slider'
  | 'switch' | 'checkbox' | 'radio'
  | 'select' | 'multiselect' | 'tree-select'
  | 'date' | 'datetime' | 'time' | 'daterange'
  | 'tags' | 'table' | 'subform' | 'json' | 'file' | 'rate';

export interface ViewConfig {
  resourceId: string;

  /** ① 能力闸门：默认由 ops 有无推导；显式 false 可关掉某个操作 */
  capabilities?: Partial<Record<OpKind | 'export' | 'import', boolean>>;
  /** ① 字段级权限（按角色/条件）。P0 只做全局 readOnly/visible */
  fieldAccess?: Record<string, { visible?: boolean; readOnly?: boolean; required?: boolean }>;

  /** ② 列表页 */
  list?: ListConfig;
  /** ③ 表单页 */
  form?: FormConfig;
  /** ④ 详情页 */
  detail?: DetailConfig;

  /** ⑤ 文案 / UX */
  texts?: {
    empty?: string; loading?: string; error?: string;
    createTitle?: string; editTitle?: string; submit?: string;
  };
}

export interface ListConfig {
  columns: ColumnConfig[];            // 显示字段数组，数组顺序 = 列顺序
  rowKey?: string;                    // 默认 spec.primaryKey
  defaultSort?: { field: string; dir: 'asc' | 'desc' };
  pageSize?: number;
  pageSizeOptions?: number[];
  searchable?: string[];              // 哪些字段进搜索框
  filters?: FilterConfig[];           // 常驻筛选条
  rowActions?: ActionConfig[];        // 行内按钮：查看/编辑/删除/自定义
  batchActions?: ActionConfig[];      // 多选后的批量操作
  selectable?: boolean;               // 是否开多选
}

export interface ColumnConfig {
  field: string;
  label?: string;
  width?: number | string;            // 数字=px；'20%' 也接受；不填=auto
  minWidth?: number;
  maxWidth?: number;
  align?: 'left' | 'center' | 'right';
  fixed?: 'left' | 'right';           // 横向滚动冻结列
  sortable?: boolean;
  filterable?: boolean;               // 是否给该列挂列头筛选
  hidden?: boolean;                   // 默认隐藏（用户可切回来）
  renderer?: 'text' | 'number' | 'date' | 'tag' | 'badge' | 'boolean'
           | 'link' | 'image' | 'avatar' | 'progress' | 'json' | 'custom';
  format?: string;                    // 'currency:CNY' | 'yyyy-MM-dd HH:mm' | 'percent'
  emptyText?: string;                 // '-' 兜底
  props?: Record<string, unknown>;    // 传给 renderer（tag 色板、link 目标等）
}

export interface FilterConfig {
  field: string;
  widget?: WidgetKind;                // 默认按字段类型
  operator?: 'eq' | 'contains' | 'in' | 'range' | 'gte' | 'lte';
  label?: string;
  defaultValue?: unknown;
}

export interface ActionConfig {
  id: string;                         // 'view' | 'edit' | 'delete' | 自定义
  label: string;
  kind: 'navigate' | 'dialog-form' | 'call' | 'confirm';
  op?: OpKind;                        // 绑到哪个操作
  icon?: string;
  danger?: boolean;
  visibleWhen?: string;               // 简易表达式：'status == "draft"'
}

export interface FormConfig {
  groups?: { title?: string; fields: string[]; collapsed?: boolean }[]; // 有则忽略 order
  order?: string[];                   // 未分组时的字段顺序
  hidden?: string[];                  // 不渲染（如服务端注入的 tenant_id）
  columns?: 1 | 2 | 3;                // 栅格列数
  overrides?: Record<string, FieldOverride>;
  submitLabel?: string;
  cancelLabel?: string;
  readOnly?: boolean;                 // 整表只读（复用为「详情」）
}

export interface FieldOverride {
  widget?: WidgetKind;                // 强制指定控件
  label?: string;
  placeholder?: string;
  help?: string;                      // 字段下一行说明
  visible?: boolean;
  order?: number;
  span?: 1 | 2 | 3;                   // 跨列
  defaultValue?: unknown;
  props?: Record<string, unknown>;    // 覆盖控件 options、maxLength 等
}

export interface DetailConfig {
  sections?: { title?: string; fields: string[] }[];
  overrides?: Record<string, FieldOverride>;
  mask?: Record<string, 'email' | 'phone' | 'id' | 'secret'>; // 脱敏
}
```

### 2.3 `ResolvedView` —— 渲染器的**唯一**输入

所有默认值填好、所有覆盖已合并。渲染器拿到它只需照着画。

```ts
export interface ResolvedColumn {
  spec: FieldSpec;                    // 原始 spec（label/type/constraints 都在）
  label: string;
  width?: number | string;
  align: 'left' | 'center' | 'right';
  sortable: boolean;
  renderer: NonNullable<ColumnConfig['renderer']>;
  format?: string;
  emptyText?: string;
  props?: Record<string, unknown>;
}

export interface ResolvedField {
  spec: FieldSpec;
  widget: WidgetKind;                 // 已解析：override > format 特判 > type 默认
  label: string;
  placeholder?: string;
  help?: string;
  required: boolean;
  readOnly: boolean;
  span: 1 | 2 | 3;
  props?: Record<string, unknown>;
}

export interface ResolvedView {
  resourceId: string;
  title: string;
  capabilities: Record<OpKind | 'export' | 'import', boolean>;
  list?: {
    columns: ResolvedColumn[]; rowKey: string;
    defaultSort?: { field: string; dir: 'asc' | 'desc' };
    pageSize: number; searchable: FieldSpec[];
    filters: FilterConfig[]; rowActions: ActionConfig[]; batchActions: ActionConfig[];
    selectable: boolean;
  };
  form?: {
    groups: { title?: string; fields: ResolvedField[] }[];
    columns: 1 | 2 | 3; submitLabel: string; readOnly: boolean;
  };
  detail?: { sections: { title?: string; fields: ResolvedField[] }[] };
  texts: { empty: string; loading: string; error: string };
}
```

---

## 3. 三层流水线

```
OpenAPI 3.x ─┐
MCP tool     ├─► ① derive 编译 ──► ResourceSpec ─┐
手写 spec   ─┘                                   ├─► ② compose 合并 ──► ResolvedView ──► ③ React 渲染器
                          人工/已保存 ──► ViewConfig ─┘
```

- **① derive**：纯机械、幂等、无人工。schema 变了重跑即可，不影响展示配置。
- **② compose**：纯函数。合并规则 `override > ViewConfig 显式 > spec 推导默认 > 全局兜底`。
  校验：override 引用了不存在的字段 → 记 warn 并忽略（不能崩）。
- **③ render**：只处理布局与交互（分页、排序、校验、提交），**不认 type/format**。

---

## 3.1 产物形态：输出**可渲染 JSON**，不输出页面元素

渲染器是唯一的「JSON → 元素」转换点。不直接吐 ReactNode / DOM：

- **元素不可序列化** —— 没法 `JSON.stringify` 做快照回归、没法缓存、没法过 RPC、没法跨端。
- **JSON 可快照可 diff** —— 新增一个控件只 diff 出一处；改了 `widget-map` 能直接看出哪些字段换了控件。
- **一份 JSON 多个渲染器** —— Web / Tauri 壳 / 将来的 TUI 各自实现，共享同一份产物。
- **可测** —— 不装 jsdom、不起浏览器，纯 `assert.deepEqual` 就能测完整页逻辑。

> **硬约束：JSON 里不能出现函数。** 按钮只写「要干什么」（`intent`），**不写** `onClick`。
> 渲染器维护一张 `intent → handler` 查表负责落到具体行为。这是「可序列化」的代价，也是它最大的价值。

## 3.2 两层 JSON，不是一个

| | `ResolvedView`（静态骨架） | `PageModel`（运行时页面模型） |
|---|---|---|
| 依赖 | `ResourceSpec` + `ViewConfig` + 权限 | 骨架 + 数据行 + 交互状态 |
| 变化频率 | **低**（schema / 权限变了才变） | **高**（每次翻页 / 排序 / 输入都变） |
| 谁产出 | **Node 端**（host `dasep-views`），产一次可缓存 | **前端**（纯函数，本地零往返） |
| 关键理由 | **权限裁剪必须在服务端** —— 前端自己判 == 把权限判断交给不可信端 | **交互零延迟** —— 翻页/排序/筛选不往返 Node |
| 落点 | `dasep-common/src/schema/`（纯函数，Node/浏览器共用） | 同上（构建器是纯函数）+ 前端调用 |

`PageModel` 契约草案：

```ts
/** 交互意图。JSON 里**只带意图**，不带函数；渲染器负责 intent → handler 查表。 */
export type UiIntent =
  | { kind: 'list'; page?: number; size?: number; sort?: SortSpec; filters?: Record<string, unknown>; search?: string }
  | { kind: 'detail'; id: string | number }
  | { kind: 'create' }
  | { kind: 'update'; id: string | number }
  | { kind: 'delete'; id: string | number }
  | { kind: 'custom'; actionId: string; id?: string | number }
  | { kind: 'navigate'; to: string }

export interface UiActionModel {
  id: string
  label: string
  /** ← 不是 onClick。渲染器据此查表 */
  intent: UiIntent
  variant?: 'primary' | 'default' | 'danger'
  icon?: string
  disabled?: boolean
  disabledReason?: string
}

/** 字段 + 这一帧的值与校验态（渲染器不再自己管 value） */
export interface ResolvedFieldModel extends ResolvedField {
  value?: unknown
  error?: string
  disabled?: boolean
}

export interface ResolvedGroupModel { title?: string; fields: readonly ResolvedFieldModel[] }

export interface PaginationModel {
  page: number
  size: number
  total: number
  sizeOptions: readonly number[]
}

export interface ListPageModel {
  kind: 'list'
  resourceId: string
  title: string
  toolbar: readonly UiActionModel[]     // 已按权限裁剪
  columns: readonly ResolvedColumn[]
  rows: readonly Record<string, unknown>[]
  rowKey: string
  selection: readonly (string | number)[]
  sort?: SortSpec
  pagination: PaginationModel
  search: { value: string; placeholder?: string } | null
  filters: readonly { field: string; label: string; widget: WidgetKind; value?: unknown }[]
  rowActions: readonly UiActionModel[]
  batchActions: readonly UiActionModel[]
  state: { loading?: boolean; error?: string; empty?: boolean }
}

export interface DetailPageModel {
  kind: 'detail'
  resourceId: string
  title: string
  sections: readonly ResolvedGroupModel[]
  actions: readonly UiActionModel[]
}

export interface FormPageModel {
  kind: 'form'
  mode: 'create' | 'edit'
  resourceId: string
  title: string
  groups: readonly ResolvedGroupModel[]
  errors?: Record<string, string>
  dirty: boolean
  actions: readonly UiActionModel[]
}

export type PageModel = ListPageModel | DetailPageModel | FormPageModel
```

构建器是纯函数，落在契约层：

```ts
buildListView(resolved: ResolvedView, data: unknown, state: ListUiState): ListPageModel
buildDetailView(resolved: ResolvedView, record: unknown): DetailPageModel
buildFormView(resolved: ResolvedView, values?: Record<string, unknown>): FormPageModel
```

## 3.3 渲染引擎落点：**不放 `dasep-core`**

`dasep-core` 的定位是「**宿主核心实现层**」（`package.json` 描述原文），依赖只有
`dasep-common` + `ws`，是 **Node 端、零 DOM** 的包；消费方是 `dasep-plugins` 里的宿主插件，
**不是前端**。所以：

| 东西 | 能不能放 `dasep-core` | 应该放哪 | 为什么 |
|---|---|---|---|
| React 渲染器（`SchemaTable` 等） | ❌ 不可能 | `dasep-desktop/src/schema-form/` | `dasep-core` 没有、也不能有 React / DOM |
| 页面模型构建器（`buildListView` 等） | ⚠️ 能编译，但**不该** | `dasep-common/src/schema/` | 纯函数、零 IO。放 core → 前端被迫依赖 `dasep-core`（带着 `ws`），Vite 打包会炸 |
| 编译 / compose / widget-map | ⚠️ 能编译，但**不该** | `dasep-common/src/schema/` | 同上，且 Node 端（host 插件）也要复用 |
| **操作执行器**（调 MCP tool / HTTP、resultPath 取值、分页适配） | ✅ **这个才是 core 的料** | `dasep-core/src/views/`（可选） | 真正有 IO（网络、进程）。但只在你打算让**别的宿主进程**复用时才值；否则直接写在 host 插件 `dasep-views.ts` 里更省一层 |

一句话：**`dasep-common` 放「怎么算」，`dasep-core` 放「怎么连」，`dasep-desktop` 放「怎么画」。**

判断落点的通用口诀：**纯函数 + 前后端共用 → `dasep-common`；有 IO + 只在宿主进程跑 → `dasep-core`；碰 DOM/React → `dasep-desktop`。**

## 4. type / format → widget 默认映射

| OpenAPI 类型 / format | `FieldType` | 表单默认 widget | 列表默认 renderer |
|---|---|---|---|
| `string` | string | text | text |
| `string` + `format:uri` | string | text | link |
| `string` + `format:password` / `writeOnly` | string | password | （不出现） |
| `string` + `maxLength > 255` / `format:textarea` | string | textarea | text（截断） |
| `string` + `enum` | enum | select | tag |
| `string` + `format:date` | date | date | date |
| `string` + `format:date-time` | datetime | datetime | date |
| `string` + `format:time` | time | time | text |
| `boolean` | boolean | switch | boolean |
| `integer` / `number` | number | number | number |
| `number` + `minimum/maximum` 窄区间 + `step` | number | slider | number |
| `array` + `items:string` | array | tags | tag 组 |
| `array` + `items:object` | array | table / subform | json |
| `object` | object | subform / 分组 | json |
| 无 `type`（any） | unknown | json | json |

**控件解析顺序**：`FieldOverride.widget` → `format` / `enum` 特判 → `type` 默认 → `json` 兜底。
`readOnly` 的字段：表单里渲染为只读展示（仍提交），列表/详情正常显示。

---

## 5. 附加数据清单（ViewConfig 该装什么）

| # | 类别 | 字段 | 为什么需要 | 缺省行为 |
|---|---|---|---|---|
| 1 | **能力 / 权限** | `capabilities` | 后端没给 delete op、或当前用户无权限 → 不渲染按钮 | 按 `spec.ops` 有无推导 |
| 1 | 字段级权限 | `fieldAccess` | 同一资源不同角色看到的字段不同 | 全可见、按 spec 的 readOnly |
| 2 | **列定义** | `list.columns[]` | 显示字段数组 + 顺序 + 宽度 | 取 spec 前 N 个可读字段 |
| 2 | 列行为 | `width/minWidth/fixed/align` | 列宽、冻结、对齐 | auto / left |
| 2 | 列渲染 | `renderer/format/props/emptyText` | 状态列要 tag 不是字符串 | 按 FieldType |
| 2 | 排序 / 分页 | `defaultSort / pageSize / pageSizeOptions` | 默认按时间倒序 | 后端顺序 / 20 |
| 2 | 检索 | `searchable[] / filters[]` | 顶部搜索框 + 常驻筛选 | 无搜索、无筛选 |
| 2 | 行操作 | `rowActions[] / batchActions[] / selectable` | 查看/编辑/删除、批量删 | 按 capabilities 生成默认 |
| 3 | **表单结构** | `form.groups[] / order[] / hidden[] / columns` | 分组标题、字段顺序、栅格 | 按 spec 顺序、单列 |
| 3 | 字段覆盖 | `form.overrides[field]` | 换控件、加 placeholder/help、跨列 | 全默认 |
| 3 | 表单行为 | `submitLabel / cancelLabel / readOnly` | 文案、只读态 | 提交/取消、可写 |
| 4 | **详情页** | `detail.sections[] / overrides / mask` | 分组、脱敏 | 单组、不脱敏 |
| 5 | **数据行为** | `OperationSpec.resultPath / bind / paramIn / idField / pagination` | 响应取数路径、字段↔参数映射、分页风格 | `data` / 同名 / body / `id` |
| 6 | **文案** | `texts.empty/loading/error/...` | i18n、空态文案 | 内置中文 |
| 7 | **溯源** | `spec.source.hash / version / syncedAt` | schema 变了提示复核 ViewConfig | — |

**三层优先级**（从低到高）：

```
内置默认（compose 兜底）
  < 资源级 ViewConfig（随资源走，~/.dasep/.../views/<id>.json）
  < 用户级偏好（随人走：列宽拖拽、列显隐、排序，落桌面 config.yml）
```

用户级偏好 **不属于 ViewConfig**，是 ViewConfig 之上的运行时覆盖，只存 `{columns:{widths,hidden}, sort}` 这类极小的 delta。

---

## 6. 分期

- **P0**：`derive/openapi.ts` + `compose.ts` + `SchemaTable/SchemaForm/SchemaDetail` + 手写 spec 跑通（无网络，纯本地）。
- **P1**：MCP tool schema → spec；`dasep-views` 桥 + `invokeOp` 打通读操作。
- **P2**：写操作闭环（create/update/delete）+ 表单校验 + 用户级列偏好持久化。
- **P3**：ViewConfig 可视化编辑器（拖列、调宽）+ OpenAPI 校验。

## 7. 待拍板

1. `OperationSpec` 是否 P0 就要（还是 P0 只做纯渲染，spec 全手写）。
2. `capabilities` 由谁判：后端下发 vs 前端按 `ops` 推导。
3. ViewConfig 存**资源级**（`views/<id>.json`）就够，还是同时要**用户级**列偏好。
4. `fieldAccess` P0 只做全局 readOnly，还是要按角色（需要角色从哪来）。
