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
| **前端 RPC 方法** | `listResource` / `getResource` / `invokeOp` / `describeResource` | `dasep-desktop/src/services/client.ts`（挂 `DasepClient`） | 相对路径，走 18818 |
| **ViewConfig 持久化** | `~/.dasep/dasep-desktop/views/<resourceId>.json` | 走 `dasep-config` 桥（同桌面偏好，避开 dev-all 重写） | 不落 DSH profile patch |
| **页面挂载** | `pages/Resource.tsx`（列表/详情/表单三态） | `dasep-desktop/src/pages/` | 加进 `App.tsx` 的 page 联合类型 |

### 1.1 契约层目录结构（已建）

命名跟随 `dasep-common` 既有约定：子域一个目录、`xxx.types.ts` 放纯类型、`xxx-yyy.ts` 放纯函数
（对照 `config/config.types.ts` + `config/config-merge.ts`）。

```
dasep-common/src/schema/
├── index.ts                # barrel（已建）
├── resource.types.ts       # ResourceSpec / FieldSpec / OperationSpec / FieldType …（已建）
├── view.types.ts           # ViewConfig / ListConfig / ColumnConfig / WidgetKind …（已建）
├── resolved.types.ts       # ResolvedView / ResolvedColumn / ResolvedField …（已建）
├── widget-map.ts           # FieldType + format → WidgetKind / ColumnRenderer 默认映射（已建）
├── openapi.types.ts        # OpenApiDocument / DeriveOptions 等输入类型（已建）
├── inline-refs.ts          # 内部 $ref 消解 + allOf 展平（已建）
├── derive-openapi.ts       # OpenAPI 3.x → ResourceSpec[]（已建）
├── compose.ts              # ResourceSpec + ViewConfig → ResolvedView（已建）
├── page-model.types.ts     # PageModel / UiActionModel / UiIntent / ListUiState …（已建，见 §3.2）
├── page-model.ts           # buildListView / buildDetailView / buildFormView + 归一化/脱敏/可见性求值（已建）
└── derive-mcp.ts           # MCP tool schema → ResourceSpec（待建）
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
  | { kind: 'list'; page?: number; size?: number; sort?: SortSpec; filters?: Readonly<Record<string, unknown>>; search?: string }
  | { kind: 'detail'; id?: string | number }
  | { kind: 'create' }
  | { kind: 'update'; id?: string | number }
  | { kind: 'delete'; id?: string | number }
  | { kind: 'batch-delete'; ids?: readonly (string | number)[] }
  | { kind: 'cancel' }
  | { kind: 'custom'; actionId: string; id?: string | number }
  | { kind: 'navigate'; to: string }

// 注：id / ids **缺省 = 由渲染器按上下文补齐** —— 行内动作取当前行的 rowKey，
// 批量动作取当前 selection，表单提交取 recordId。行内动作另带 bind: 'record' 标记。
// 这样「行内动作表」才能一份形状喂给所有行，不必按行展开成 N 份。

export interface UiActionModel {
  id: string
  label: string
  /** ← 不是 onClick。渲染器据此查表 */
  intent: UiIntent
  variant: 'primary' | 'default' | 'danger'
  /** 行内动作：`intent.id` 由渲染器用当前行主键补齐 */
  bind?: 'record'
  icon?: string
  disabled: boolean
  disabledReason?: string
  /** 简易可见性表达式；行内动作留给渲染器按行求值（`evaluateVisibleWhen`） */
  visibleWhen?: string
}

/** 字段 + 这一帧的值与校验态（渲染器不再自己管 value） */
export interface ResolvedFieldModel extends ResolvedField {
  value?: unknown
  /** 值已脱敏（详情页 mask） */
  masked?: boolean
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

构建器是纯函数，落在契约层（**已建** `page-model.ts`；完整类型定义见 `page-model.types.ts`）：

```ts
buildListView(view: ResolvedView, data?: unknown, state?: ListUiState): ListPageModel
buildDetailView(view: ResolvedView, record: unknown, state?: { loading?: boolean; error?: string }): DetailPageModel
buildFormView(view: ResolvedView, mode: 'create' | 'edit', values?: Record<string, unknown>, state?: FormUiState): FormPageModel
```

四个附带导出的纯函数，渲染层直接复用（免得再实现一遍）：

```ts
normalizeListData(data: unknown): { rows: Record<string, unknown>[]; total?: number }  // 认顶层数组 / items / data.items / { total }
normalizeRecord(data: unknown): Record<string, unknown>                                // unwrap { data }
maskValue(value: unknown, kind: MaskKind): unknown                                     // email / phone / id / secret
evaluateVisibleWhen(expression: string | undefined, row: Record<string, unknown>): boolean
```

三条实现约定：

- **零函数** —— 按钮只带 `intent`，模型可 `JSON.stringify` 往返（有测试断言）；
- **不猜深层语义** —— `resultPath` 的取数归执行器，构建器只管「已经拿到手的东西怎么摆」；
  归一化只认常见包裹，认不出就是空行数组，不硬猜；
- **高频零成本** —— 翻页 / 排序 / 输入只调本文件纯函数，不往返 Node。

几个细节口径：

- `buildListView` 的 `columns` **已剔除 `hidden`**（要列显隐菜单请读 `ResolvedView.list.columns`）；
- 排序**三级回落**：`state.sort`（显式） > `state.sort = null`（用户清空，回落到「无排序」） > `ViewConfig.defaultSort`；
- `batchActions` 无选中时 `disabled: true`（理由「未选中任何行」）；工具栏按 `capabilities` 裁剪，刷新恒在；
- 提交按钮在**表单只读**或**调用方要了当前资源没有的能力**（如 `mode: 'edit'` 但没有 `ops.update`）时 `disabled`；
- `evaluateVisibleWhen` 语法不认识时 **fail-open** —— 真正的权限闸门是 `capabilities`，那一关在 `compose` 已经过完了，不该因为一段配置看不懂就把按钮藏掉。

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

## 3.4 「OpenAPI → JSON」这一步放 core 还是 common？

**编译（纯函数）放 `dasep-common`；拉取与解析（IO）放 `dasep-core` 或 host 插件。** 分界线就是「有没有 IO」。

```ts
// dasep-common/src/schema/openapi.types.ts —— 只声明编译真正用到的字段，其余 unknown / 索引签名
export interface OpenApiDocument {
  openapi?: string
  info?: { title?: string; version?: string }
  servers?: readonly { url?: string }[]
  paths: Readonly<Record<string, OpenApiPathItem>>
  components?: { schemas?: Readonly<Record<string, OpenApiSchema>> }
}
export interface DeriveOptions {
  serverId?: string
  include?: readonly string[]
  methodFilter?: readonly string[]
  maxDepth?: number
}

// dasep-common/src/schema/derive-openapi.ts —— 纯函数，吃「已经解析好的 JS 对象」，不接 URL / 字符串
export function deriveFromOpenApiDocument(doc: OpenApiDocument, opts?: DeriveOptions): ResourceSpec[]
/** 同上，另返回非致命问题（未解析 ref / 循环 / 空 schema / 被跳过的路径） */
export function deriveFromOpenApiDocumentDetailed(doc: OpenApiDocument, opts?: DeriveOptions): {
  specs: ResourceSpec[]
  warnings: DeriveWarning[]
}
```

```ts
// dasep-core/src/views/openapi-loader.ts（或直接写在 host/dasep-views.ts）—— 有 IO
export async function loadOpenApiDocument(
  src: { kind: 'url'; url: string } | { kind: 'file'; path: string } | { kind: 'text'; text: string },
): Promise<OpenApiDocument>
// url → fetch；file → fs.readFile；text → 以 { 开头按 JSON 解析，否则走 YAML 库
```

| 步骤 | 有 IO？ | 落点 |
|---|---|---|
| fetch URL / 读文件 / YAML → JS 对象 | ✅ | `dasep-core` 或 host 插件 |
| `$ref` 内联 | ❌ 纯 | `dasep-common` |
| `paths` → `ResourceSpec[]`（类型 + format 收敛、enum 提取、required 归集、body/query 拆解） | ❌ 纯 | `dasep-common` |
| `ResourceSpec` + `ViewConfig` → `ResolvedView` → `PageModel` | ❌ 纯 | `dasep-common` |
| 调 tool / HTTP 真正取数 | ✅ | `dasep-core/src/views/` 或 host 插件 |

三条理由 + 一条硬约束：

1. **前端也要编译** —— 用户在设置里粘一段 OpenAPI 想立刻预览、或从本地文件导入，编译必须在浏览器里跑得动。
2. **`dasep-common` 的 `dependencies` 是空对象**（「零 runtime 依赖」是它的定位，见 `dasep-common/package.json`）。编译函数若直接引 `yaml` 或 `@apidevtools/swagger-parser` 就破了这个定位 ——
   **所以签名只吃 JS 对象**：YAML 解析留在调用方（host 侧已有 `js-yaml`）。
3. **前端不能依赖 `dasep-core`**（它带 `ws`，Vite 打包会炸）→ 编译一旦落在 core，前端就断供。
4. **`$ref` 内联自己写**：只支持内部 ref（`#/components/schemas/X`）+ 循环检测，纯 TS、零依赖；跨文件 / 远程 ref 由 loader 先拉平再喂进来。这一档覆盖绝大多数 OpenAPI 文档，暂不引第三方解析器。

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

---

## 8. 附：第三方渲染器生态（2026-10 选型参考）

| 库 | 范式 | 覆盖范围 | 状态（2026-10） | 对我们的适配度 |
|---|---|---|---|---|
| **react-jsonschema-form (RJSF)** | JSON Schema + 可选 uiSchema | 只有表单 | 活跃（~15.9k★，提交在几天内） | 表单够用，**无列表 / 详情** |
| **JSON Forms** | **数据 Schema + UI Schema 两份文档** | 只有表单 | 活跃，MIT，React/Angular/Vue | **架构跟咱们最像**（数据 / 展示分离） |
| **SurveyJS** | 自有 JSON（问卷导向） | 表单 / 问卷 | 活跃（第三方评分最高） | 语义偏问卷；商业版收费 |
| **Form.io**（formio.js） | 自有 JSON | 表单 + 表单后端（权限 / 版本 / 工作流 / Webhook / 审计） | 活跃 | 功能最全，但绑它的平台 |
| **Formily** | JSON Schema / JSX 双写 + observable 字段模型 | 只有表单 | ⚠️ **2025 年起停更**（最后提交 2025-06，PR 无人审） | 不引入 |
| **Formly** | 字段配置数组 | 表单（Angular 一等公民） | 活跃 | React 侧非一等 |
| **react-hook-form / TanStack Form** | **不是渲染器**，是表单状态库 | — | 活跃 | 可当底层，widget 自己配 |
| **TanStack Table** | headless 表格 | **列表**（排序 / 分页 / filter / 列宽 / 分组） | 活跃 | **列表侧最该看的** |
| **json-render**（Vercel） | Zod Catalog + JSON spec + 多端 Renderer | 通用 UI 树 | 新：2026-01 发布，v0.19.0，13–15k★，Apache-2.0 | 架构同源，能当 renderer，但**无表格 / 分页语义** |

### 三条结论

1. **表单渲染器很多，但没人给你「列表 + 详情 + CRUD 闭环」。**
   咱们要的三件套里第三方只帮得上 1/3（表单）；列表要么上 TanStack Table、要么自己写；详情基本自己写。
   → 所以 `SchemaTable` / `SchemaDetail` 别指望现成件，**自己写反而更快**。

2. **`json-render`（Vercel）看似最对口，但有三个坑：**
   - 它的 spec 是**通用 UI 树**（`{root, elements:{type,props,children,visible}}`），**没有表格 / 分页 / 行选择 / 排序**这些概念 —— 得自己往 catalog 注册 `Table`/`Pagination` 并自己算 rows/pages，**页面语义层省不掉**。
   - 它官方那 36 个组件是 **shadcn/ui（Radix + Tailwind）**，而咱们前端是**手写 scss module、零 UI 库**（`dasep-desktop/package.json` 只有 react / react-dom / @tauri-apps/api / dasep-common），接它等于把 Tailwind + Radix 搬进来、视觉全部重做。
   - **v0.19.0，2026-01 才发布**，pre-1.0；放在渲染主链路上要认这个版本风险。

3. **策略：借协议，不借实现。**
   咱们的 `ResolvedView` + `PageModel` **已经就是这个架构**（受约束目录 + JSON spec + renderer），只是没有 AI 那半 —— **不需要为了架构去接它**。值得借的是它的三个设计：
   - `Zod Catalog` 定义「允许的组件 / 动作」当护栏 ⟶ 对应咱们的 `widget-map.ts` + `WidgetKind`；
   - `$bindState` / `VisibilityProvider` / `ValidationProvider` 三个概念 ⟶ 正好对应咱们的 `value` / `visibleWhen` / `error`；
   - 扁平 element map（按 id 索引的元素表，天然支持流式增量）⟶ 将来若做流式渲染可借鉴。

   **后门留好**：`PageModel` → json-render spec 是一次**纯投影**（跟 `ResolvedView` → `PageModel` 同一个套路）。等哪天真要 TUI / PDF / AI 代写视图，再写这个 adaptor，现在不绑。

---

## 9. 已落地：契约层 + 编译链 + 页面模型（纯函数，零依赖）

`dasep-common/src/schema/` 四个类型文件 + 六个纯函数文件已全部建好，`tsc` 通过，
`tests/schema-form.test.ts` + `tests/page-model.test.ts` 共 **48/48** 通过。

### 9.1 导出清单

| 文件 | 导出 | 干什么 |
|---|---|---|
| `widget-map.ts` | `defaultWidgetFor` / `defaultRendererFor` / `resolveWidget` / `resolveRenderer` / `hasEnum` / `isLongText` / `isNarrowRange` / `isObjectArray` / `defaultSortable` / `isListableField` / `defaultColumnFields` | 类型 → 控件 / 单元格渲染器的**唯一**判据；`SLIDER_MAX_STEPS=20`、`TEXTAREA_MAX_LENGTH=255`、`DEFAULT_MAX_COLUMNS=8` |
| `openapi.types.ts` | `OpenApiDocument` / `OpenApiSchema` / `OpenApiOperation` / `OpenApiParameter` / `DeriveOptions` / `DeriveWarning` | 输入类型。只声明用到的字段，其余 `unknown`，厂商扩展 `x-*` 也能喂进来 |
| `inline-refs.ts` | `inlineRefs(document, node?, { onWarn, maxDepth })` | 内部 `$ref` 就地展开（循环检测）+ `allOf` 展平成单节点；**不改动入参** |
| `derive-openapi.ts` | `deriveFromOpenApiDocument` / `deriveFromOpenApiDocumentDetailed` / `fingerprint` / `sanitizeIdPart` / `resourceIdOf` | OpenAPI 文档 → `ResourceSpec[]` |
| `compose.ts` | `compose` / `composeWithDiagnostics` / `DEFAULT_PAGE_SIZE` / `DEFAULT_PAGE_SIZE_OPTIONS` / `DEFAULT_EMPTY_TEXT` | spec + 附加数据 → `ResolvedView` |
| `page-model.ts` | `buildListView` / `buildDetailView` / `buildFormView` / `normalizeListData` / `normalizeRecord` / `maskValue` / `evaluateVisibleWhen` / `DEFAULT_PAGE` | `ResolvedView` + 数据 + 交互状态 → `PageModel`（见 §3.2） |

### 9.2 编译约定（都写进了实现，别处不用再猜）

1. **路径族归并**：`familyOf()` 剥掉尾部参数段，`/pets` 与 `/pets/{petId}` 归成同一族 → **一族一个 CRUD 资源**。
   否则 list/create 与 get/update/delete 会散成两个资源，凑不成一张表。
2. **op 判定**：`method` + 「末段是不是 `{param}`」两件事决定 ——
   `GET` 集合→`list`、`GET` 单条→`get`、`POST`→`create`、`PUT|PATCH`→`update`、`DELETE`→`delete`。
   同 op 多候选时：`create` 偏好非 item 路径，其余偏好 item 路径（`POST /x/{id}/activate` 不会抢走 `create`）。
3. **字段双面**：字段集优先取**读模型**（`get` 单条响应 → `list` 列表项），再用**写模型**（请求体）补齐
   `writeOnly` 字段。`$ref` 已展开、`allOf` 已合并，所以 `PetCreate = allOf[Pet, {secret}]` 能拿到完整字段。
4. **`resultPath` 语义**：`'data.items'` 表示「响应体取 `.data.items`」；**空串 `''` 表示「响应根就是数组」**（与「未设置 = 缺省 `data`」区分开）。
5. **`idField`**：优先 `id` → item 路径参数名 → 匹配 `/(^|_)id$/i` 的字段 → 兜底 `DEFAULT_ID_FIELD`。
6. **分页只认事实**：从 query 参数名推断（`page`+`pageSize` → `style:'page'`；`offset`+`limit` → `'offset'`；`cursor` → `'cursor'`）；**猜不出就不写**，不编造。
7. **指纹**：`fingerprint()` 是键序无关的 djb2，落在 `spec.source.hash` —— 上游 schema 一变指纹就变，可据此提示复核 `ViewConfig`。
8. **id 文件名安全**：`resourceIdOf('openapi', 'petstore', '/pets/{petId}')` → `openapi:petstore_pets_petId`，
   直接把 `views/<id>.json` 当文件名用（Windows 也安全）。
9. **不崩**：未解析 / 外部 `$ref` → 空对象 + 告警；循环引用 → 就地截断 + 告警；
   无字段的路径（如纯 `/health`）与 `deprecated` 操作 → 跳过 + 告警。**告警走返回值，不进 `throw`。**
10. **`compose` 三不变量**：不崩（未知字段引用只记 `warnings`）、填满（无 `undefined` 空洞）、可序列化（`JSON.stringify` 往返无损）。
11. **能力闸门**：`capabilities.op` 缺省由 `spec.ops` 有无推导，`export`/`import` 缺省 `false`；
    显式给 `false` 可关掉后端确实提供的能力。视图有无：`list` 需 `ops.list`，`form` 需 `ops.create|update`，
    `detail` 需 `ops.get` **或** 显式配了 `detail`（后者支持「复用列表行数据」不取详情接口）。
12. **`writeOnly` 去列表、`readOnly` 去必填**：`writeOnly` 字段不进默认列与详情，但进表单且默认给密码框；
    `readOnly` 字段在表单里 `required` 强制为 `false`（只读又必填是矛盾态）。

### 9.3 已知偏差 / 待办

- **列表侧的 `array<string>` 默认渲染器是 `json` 而不是「tag 组」**（§4 表里写的 tag 组），
  因为 `ColumnRenderer` 目前没有 tag 组类型。P1 加 `'tags'` 渲染器时同步改 `defaultRendererFor`。
- `derive-mcp.ts`（MCP tool schema → spec）尚未落地；前端 React 渲染层（`SchemaTable` 等）未开工。
- `OperationSpec.resultPath` / `bind` / `paramIn` 已能编译出来，但**还没有执行器去用**（属 P1 的 `dasep-views` 桥）。
- 未做：`exclusiveMinimum/Maximum` 的数值化、`oneOf/anyOf` 的联合类型建模（目前落 `unknown` → JSON 编辑器）、
  跨文件 / 远程 `$ref` 拉平（留给 loader）。
- 用户级偏好（拖过的列宽、切过的列显隐）**故意没进 `PageModel`**，它是读 `ResolvedView` 之后叠加的一层
  运行时 delta（落桌面 `config.yml`），本层不参与。

### 9.4 跑法

```bash
pnpm test:schema                                     # 48 个用例（编译链 28 + 页面模型 20）
node .workbuddy/probe-view-compile.mjs               # 内置样例跑通全链：spec → ResolvedView → 三种 PageModel
node .workbuddy/probe-view-compile.mjs --json        # 额外打印完整 ResolvedView / PageModel JSON
node .workbuddy/probe-view-compile.mjs api.json      # 喂真实 OpenAPI 文档
```

### 9.5 页面模型层落地（`page-model.types.ts` + `page-model.ts`）

细节见 §3.2。三点值得单独记：

- **`ResolvedView` 补了 `primaryKey`**（此前只有 `ResolvedList.rowKey`）—— `buildDetailView` / `buildFormView`
  要拿记录主键去填 `intent.id`，而详情/表单页未必有 list 视图。
- **`ResolvedList.filters` 从 `FilterConfig[]` 变成 `ResolvedFilter[]`**（带 `spec` / `label` / `widget`）——
  与 `searchable: FieldSpec[]` 同一口径：渲染层不做 schema 判断。筛选字段不在列里也要能解析出来。
- **`build*View` 缺视图时 `throw`**（与 `compose` 的「只告警不崩」相反）。理由是故障性质不同：
  `compose` 吃的是**用户配置**（可以错），`build*View` 吃的是**代码接线**（错了就该炸，别默默渲染个空页）。

---

## 10. 已落地：React 渲染层（`dasep-desktop/src/schema-form/`）

### 10.1 落点

| 文件 | 职责 |
|---|---|
| `types.ts` | 对外契约：`SchemaViewProps` / `IntentHandler` / `ViewActionContext` / `CellProps` / `WidgetProps` |
| `intent.ts` | 意图补齐（`bind: 'record'` 用当前行主键填 `intent.id`）、可见性、勾选集合运算 |
| `display.ts` | 值 → 文本口径（空值占位 / 千分位 / 货币 / 日期令牌 / JSON 截断） |
| `texts.ts` | 三态文案兜底（宿主传 `ResolvedView.texts` 覆盖） |
| `cells.tsx` | `ColumnRenderer` → 组件注册表（12 个渲染器） |
| `widgets/` | `WidgetKind` → 控件注册表 + 5 个「族」实现 + `readonly.ts`（控件 → 只读文本） |
| `FieldShell.tsx` | 标签 / 必填 / 只读角标 / 说明 / 错误的排版外壳 |
| `SchemaTable.tsx` | 列表：工具栏 / 搜索（250ms 防抖）/ 筛选 / 排序 / 分页 / 勾选 / 批量 / 行内动作 |
| `SchemaDetail.tsx` | 详情：分组字段（只读）+ 脱敏角标 + 动作条 |
| `SchemaForm.tsx` | 表单：分组栅格（`data-columns`）+ 控件分派 + 提交/取消 |
| `SchemaView.tsx` | 按 `model.kind` 分发 |
| `styles/schema-view.module.scss` | 全部走设计令牌，深浅色通吃 |

### 10.2 对外契约：只吃 `PageModel`，只吐 `UiIntent`

```tsx
<SchemaView
  model={pageModel}                       // buildListView / buildDetailView / buildFormView 的产物
  onIntent={(intent, ctx) => { … }}       // 唯一出口：翻页 / 排序 / 增删改 / 导航全在这里落地
  onSearchChange={…} onFilterChange={…} onSelectionChange={…} onFieldChange={…}
  texts={view.texts}                      // 文案覆盖（可选）
  cellRenderers={{…}} widgets={{…}}       // 换掉单个单元格渲染器 / 控件
/>
```

四条硬约束（都写进了 `types.ts` 的头注释）：

1. **不认 schema** —— 组件只见已解析产物，不做任何 `FieldType` / `format` 判断。
2. **不取数据** —— 本层零请求；数据由宿主取好后 `build*View` 成 `PageModel` 传进来。
3. **输出只有意图** —— 按钮不带 `onClick`，统一走 `onIntent`；`PageModel` 因此可 `JSON.stringify` 往返。
4. **文案可覆盖** —— 三态文案默认由渲染层兜底。

**`list` 意图是完整快照，不是增量补丁**：每次翻页/排序/筛选都把当前 `page`/`size`/`sort`/`filters`/`search`
一并带上，宿主整份覆盖 `ListUiState` 即可，不存在「只改了 page 就把排序丢了」的模糊地带。

**行内动作的 id 由渲染器补**：`UiActionModel.bind === 'record'` 时，执行前用当前行的 `rowKey` 填 `intent.id`；
取不到就原样派出去（不抛错）。补齐来源统一成一句话：行内取当前行主键、批量取 `selection`、表单提交取 `recordId`。

### 10.3 表单完全受控

`SchemaForm` 的值来自 `field.value`，改动经 `onFieldChange(name, value)` 交回宿主重建 `PageModel`。
组件内只有两处必要的本地状态，都是输入体验所需、不构成第二份数据源：

- 搜索框输入缓冲（250ms 防抖后才 `onSearchChange`）
- `tags` 的草稿文本、`json` 的原始文本（JSON 只在解析成功时才递出去，避免半截 JSON 把宿主状态污染成字符串）

### 10.4 两张注册表都是 `Record<Union, …>`

`CELL_RENDERERS: Record<ColumnRenderer, …>` 与 `WIDGETS: Record<WidgetKind, …>` —— 联合类型新增取值时
**编译期就报缺键**，不会静默少一个实现。宿主用 `cellRenderers` / `widgets` 覆盖单个键。

### 10.5 为此补的三处 `PageModel` 缺口

| 缺口 | 为什么必须补 |
|---|---|
| `FilterModel.spec: FieldSpec` | 筛选控件要拿 `enum` 建下拉；只给字段名的话渲染层得回头查 schema，破了「不认 schema」 |
| `ListPageModel.selectable: boolean` | 决定要不要渲染勾选列；用 `batchActions.length > 0` 推断不可靠 |
| `FormPageModel.columns` / `readOnly` | 栅格列数无法从 `span` 反推（2 列 + 全 span1 会退化成 1 列）；整表只读此前只能靠读按钮的 `disabledReason` |

另：`UiIntent` 的 `list.sort` 允许 `null`（= 清空排序，与 `ListUiState.sort` 同口径），表头第三次点击即可取消排序。

### 10.6 前端只能用 `dasep-common/schema` 子路径

`dasep-common` 的**根 barrel 会把 `node:*` 依赖一起拽进浏览器包**，所以前端此前一律只用 `import type`。
但渲染层运行时**必须**用 `evaluateVisibleWhen`（行内可见性按行求值）、预览台还要用
`deriveFromOpenApiDocument` / `compose` / `build*View` —— 这些纯函数正是设计上「前端本地零往返」的那半边。

因此给 `dasep-common/package.json` 加了 `"./schema"` 子路径导出（与既有的 `"./dsh-tools"` 同一套路）。
`schema/` 按设计零依赖、零 IO、零 DOM，可以安全进浏览器包。

### 10.7 预览台与验收

预览台 `pages/schema-preview/SchemaPreview.tsx` 在一个页面里跑完整条链
（OpenAPI 文档 → `ResourceSpec` → `ResolvedView` → 三种 `PageModel` → `SchemaView`），
数据是内存假数据，交互全在本地 `setState` 兑现。两个入口：

- **dev**：`http://localhost:1420/#/schema-preview`（刻意不进产品导航，避免给正式菜单加调试入口）
- **离线单文件**：`node .workbuddy/build-schema-preview.mjs` → `.workbuddy/schema-preview.html`（JS/CSS 全内联）

```bash
pnpm test:view                                    # 36 个纯函数用例（display + intent）
node .workbuddy/build-schema-preview.mjs          # 打自包含预览页
node .workbuddy/verify-schema-render.mjs          # 无头 Chrome 真机跑：35 项断言 + 零运行时异常
```

`verify-schema-render.mjs` **不需要 DSH / Tauri / dev-all** —— 预览页是单文件，`file://` 直接开。
这正是「渲染层不取数」的直接好处：离开后端也能单独验。

### 10.8 已知偏差（没藏）

- **嵌套结构（`table` / `subform`）P0 退化为 JSON 编辑**。逐字段嵌套编辑需要「未解析的 `FieldSpec` →
  `ResolvedField`」这一步，属 P1；与其假装能编辑，不如让用户明确按 JSON 改并给一行提示。
- **`tags` 的 `multiselect` 与 `tags` 共用「数组」语义**，但 `array<string>` 在列表侧的默认渲染器仍是 `json`
  （`ColumnRenderer` 暂无 `tags` 类型），§4 表里写的「tag 组」待 P1 补。
- **`tree-select` 退化为扁平 `select`** —— `FieldSpec` 里没有 children 概念，没有层级数据来源。
- **`file` 只录入地址**，真上传要宿主提供。
- **`daterange` 输出两个原生日期串**（`[start, end]`），不做时区规整。
- 用户级偏好（列宽 / 显隐 / 排序 delta）仍未落地 —— 它读 `ResolvedView` 后叠加，不属于 `PageModel`。

### 10.9 列表页已拆成独立构件（`dasep-desktop/src/components/data-view/`）

`SchemaTable` 原先是把「查询 / 按钮 / 列表 / 翻页」揉在一起的大组件。现已拆成互不依赖的小件，
落在 **`dasep-desktop/src/components/data-view/`**：

| 构件 | 职责 |
|---|---|
| `DataListView` | **组合器**：列表页的唯一装配点；所有交互在这里换算成 `UiIntent` |
| `ViewQuery` | 查询区：搜索（防抖）+ 常驻筛选（+ 可选「查询 / 重置」） |
| `ViewHeader` / `ViewActions` / `ViewBatchBar` | 按钮：头部（标题 + 工具栏）/ 通用按钮组 / 批量条 |
| `ViewTable` | 列表区：**数据区（可横 / 纵滚）+ 独立操作栏**；表头排序 / 行勾选 / 单元格 / 行内动作 / 三态 |
| `ViewPager` | 翻页区：每页条数 + 上/下页（完全受控） |

- **`schema-form/SchemaTable.tsx` 退化为薄壳**：`<DataListView {...props} />`。既有引用
  （`SchemaView`、预览台）一行不用改，DOM 与行为完全一致（旧 35 项断言原样通过）。
- **子件不拼意图**：`ViewTable` 只上报「点了哪一列 / 点了哪一行 / 勾了哪几行」，三击排序循环、
  翻页、改页大小都在 `DataListView` 里做 —— 子件因此可单独渲染、单独测。
- **查询区两种模式**（`ViewQuery.props.onApply` 有无）：
  **即时** = 搜索防抖 250ms + 筛选一改就上报（旧行为，预览台用）；
  **手动** = 搜索/筛选先在本地草稿里攒着，点「查询」才整份提交（凭证簿这类 ERP 习惯，全域数映用）。
- 单元格渲染（`cells.tsx`）与表单控件（`widgets/`）仍留在 `schema-form/`；本层只做**编排**。
- 纯展示辅助（`listIntent` / `sortMark` / `columnStyle` / `pageCountOf` …）集中在
  `data-view/helpers.ts`，无状态、可单测。
- **跨件版式约定**（都在 `styles/schema-view.module.scss`，全域数映按此定稿）：
  - **不画计数**：`ViewHeader` / `ViewPager` 都没有「共 N 条」（`--page-total` 类已删）。
  - **列表视口固定 10 行**（`ViewTable` 的 `VISIBLE_ROWS` + `VIEWPORT_SLACK_PX=30`）：
    渲染后用 ref 实测「表头 + 前 10 行」高度写 `max-height`，切 20 / 50 条时**容器内部纵滚**，
    不再把整页撑长；行数不足 10 行或三态占位时清空 `max-height`（自然收拢）。
  - **末列「操作」吸右**：`.th-actions/.td-actions { position: sticky; right: 0 }`；
    其余列整表 `width: max-content` → 超出即横向滚动。
  - **数据区去底色**：`.scroll` 透明、`.th/.th-actions/.td-actions` 取 `--work-bg`（与工作区同底），
    保证吸顶表头 / 吸右操作列仍能盖住穿过的单元格。
  - **筛选不另起标题**：`ViewQuery` 把字段名塞进 `ResolvedFieldModel.placeholder`，
    下拉把它当**首项**默认显示、文本框当输入提示 —— 少一行、不另起 `filter-label`。
  - **查询 / 重置靠左**（`.filters` 内联，`.query-actions` 无 `margin-left:auto`）；**翻页靠右**
    （`.pagination { justify-content: flex-end }`）。

**验收**：`verify-schema-render.mjs` 37 项全过（证明薄壳未回归）；
新增 `verify-reflect-render.mjs`（全域数映列表页，44 项）—— 见 [reflect.zh.md](./reflect.zh.md)。
