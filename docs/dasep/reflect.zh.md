# 全域数映（reflect）

> 「全域数映」是 dasep-desktop 的一个页面：把**各个业务系统的表单**收在一处，用户按
> 「业务系统 → 业务模块 → 业务」三级树选到一个业务，右侧就渲染出这个业务的表单页。
>
> 本文登记：页面落点、mock 件的数据模型、编译链、权限元数据的落地口径，以及本轮范围与待办。
> 渲染层本身的契约见 [schema-form.zh.md](./schema-form.zh.md)（§10 是渲染层、§10.9 是列表页拆件）。

---

## 1. 命名

英文代号 **`reflect`**（数据「映照」），与既有路径保持一致，不另起名：

| 面 | 位置 |
|---|---|
| 页面 | `dasep-desktop/src/pages/reflect/Reflect.tsx` |
| 页面组件 | `dasep-desktop/src/components/reflect/` |
| 树与计数数据 | `dasep-desktop/data/reflect.ts` |
| 表单 mock 件 | `dasep-desktop/data/reflect-forms/` |

> 别与 `reflect-metadata` 之类的包名混淆；本仓的 `reflect` 一律指这个页面。

---

## 2. 三级树与选区

`data/reflect.ts` 是纯数据（无 React）：`RfSystem → RfModule → RfBusiness`，
**部分系统没有「模块」这一层**（业务直接挂在系统下）。

- `REFLECT_SYSTEMS`：业务系统列表（用友 ERP / 泛微 OA / 飞书 / 钉钉 / 金蝶 ERP / 企业微信）。
- `RfActive`：当前选区 `{ systemId?, moduleId?, businessId? }`。
- `reflectRows()` / `reflectTitle()` / `REFLECT_COUNTS`：拍平成表行 / 取标题 / 头部计数。

左树 `ReflectSidebar` 默认展开第一级（系统），模块与叶子默认收起；只有**业务（叶子）**可选中，
系统 / 模块只提供展开箭头。每个叶子右侧有一个「引用提问」按钮（本轮只有壳，见 §6 的 `/f`）。

---

## 3. 右侧：按选区渲染

`components/reflect/ReflectMain.tsx` 是右侧工作区（顶部长条 + 内容）：

- 选中的业务**备了 mock 件** → `ReflectFormView` 渲染该业务的列表页；
- 其余选区 → 占位提示（「这个业务还没准备契约」/「选一个业务，看它的表单」）。

**顶部长条归谁画**有讲究：业务备了 mock 件时，长条由 **`ReflectFormView` 自带**
（标题靠左、工具栏「导出 / 刷新 / 新建」靠右长在**同一行**）；`ReflectMain` 此时不再重复渲染长条。
理由：工具栏是 `ListPageModel.toolbar`（编译态才知道），要长在最上面那一行、靠右，就不能由外层空手画。
于是 `DataListView` 走 `showHeader={false}` —— 头部（标题 + 工具栏）已上提到长条，不再重复一个标题行。

`ReflectFormView` 以 `key={businessId}` 挂载，切换业务时本地状态自然重建。

---

## 4. mock 件的数据模型（`data/reflect-forms/`）

一个「业务」= 一份 `RfFormFixture`，刻意把三块分开：

| 块 | 内容 | 落点 |
|---|---|---|
| `openapi` | mock OpenAPI 3.0 文档（**已解析的 JS 对象**，非字符串 / 非 URL） | `deriveFromOpenApiDocument` → `ResourceSpec` |
| `permissions` | 权限元数据：`ops` / `readOnlyFields` / `hiddenFields` / `maskedFields` | `ViewConfig.capabilities` / `.fieldAccess` / `.detail.mask` |
| `layout` | 展示布局：列 / 筛选 / 分组 / 排序 / 分页 / 文案 | `ViewConfig.list` / `.form` / `.detail` / `.texts` |
| `rows` | 内存假数据行（P1 由取数桥替换） | `buildListView` 的 `data` |

两条硬约束：

1. **`businessId` 同时是 `serverId`** —— 编译出的 `ResourceSpec.id` 形如
   `openapi:yonyou-gl-1/vouchers`，来源可读（哪个系统 / 模块的哪份契约）。
2. **列表页标题取 `ResourceSpec.title`**，而 `derive-openapi` 对**单一 tag**直接用 tag 名当标题
   （`derive-openapi.ts:503`）。所以 mock OpenAPI 的 tag 要写中文业务名（`tags: ['凭证管理']`），
   否则右侧标题会变成接口里的英文标签、与左树名对不上。

已备两个业务，且**刻意做成两种权限形态**：

| 业务 | `businessId` | 形态 |
|---|---|---|
| 凭证管理 | `yonyou-gl-1` | 增删改查齐全 + 导出；`会计期间` 字段只读（系统归期） |
| 科目余额表 | `yonyou-gl-2` | **只读报表**：OpenAPI 只有 `GET`，权限只开 `list` + `export`；`org` 字段不可见 |

于是「科目余额表」的工具栏里**没有**「新建 / 编辑 / 删除」，行多选与批量条也为空 ——
权限元数据是真的在起作用（见 `verify-reflect-render.mjs` 的断言）。

---

## 5. 编译链与交互

```
fixture.openapi ──derive(serverId=businessId)──▶ ResourceSpec
                                                     │
fixture.permissions + fixture.layout ──fixtureToViewConfig──▶ ViewConfig
                                                     │
                                                  compose ─▶ ResolvedView
                                                     │
                        fixture.rows（内存假数据） ──buildListView──▶ ListPageModel
                                                     │
                                            components/data-view/DataListView
```

- 整条链**全纯函数、零 IO**（`dasep-common/schema` 子路径）。
- 渲染层**不取数**：`ReflectFormView` 用一份内存 `localQuery`（搜索 / 筛选 / 排序 / 分页）
  顶替远端，交互在本地 `setState` 上兑现；意图流转写 `dasep-ui.reflect` 日志便于观察。
- 查询区走**手动模式**（`onApply` / `onReset`）—— 出「查询 / 重置」按钮，符合凭证簿习惯。
- 生效范围：**翻页 / 排序 / 搜索 / 筛选 / 删除**都已接上；
  **详情 / 表单**视图未接（点了只写一条 `intent.unhandled` 日志，不静默）。

### 5.1 版式口径（本轮定稿）

| 位置 | 口径 | 落点 |
|---|---|---|
| 顶部工具栏 | 长在「凭证管理」那一行、**靠右**；顺序 **导出 → 刷新 → 新建** | `page-model.ts#buildToolbar` + `ReflectFormView` 的顶部长条 |
| 新建按钮文案 | 一律「新建」（不写「新建凭证」） | `layout.texts.createTitle`（fixture） |
| 查询区 | 按钮**靠左紧挨筛选条件**（顺序 查询 → 重置）；与上方边框**留 12px 间隔** | `.filters` flex + `.query-actions`（无 `margin-left:auto`）+ `.filters { padding: 12px 20px }` |
| 筛选下拉 | **不另起标题**：字段名当下拉首项默认显示（文本框则当 placeholder）；箭头**自绘**（右侧留白，不贴边框） | `ViewQuery` 传 `placeholder: filter.label` + `.widget-select`（`appearance:none` + SVG chevron） |
| 行多选 | **不要**（随之也没有批量条 / 批量删除） | `layout.selectable: false` |
| 末列「操作」 | **独立成栏、在横向滚动容器之外** → 横向滚动条只铺数据区下方，不伸到「操作」列底下；表头**居中** | `.list-wrap`（flex）+ `.scroll` + `.actions-pane/.actions-head` |
| 计数 | **不显示「共 N 条」** | `ViewHeader` / `ViewPager` 都不画计数 |
| 列表视口 | 固定 **10 行**高（+30px 余量），切 20 / 50 条时**容器内部纵滚**；外框 / 数据区 / 操作栏**三者同高**，不撑出空底 | `ViewTable` 实测表头 + 10 行 → `--sf-vp-h`（`.list-wrap` 与子件同用） |
| 数据区底色 | **透明**，与工作区同底（`--work-bg`） | `.scroll` 透明 + `.th/.actions-pane` 取 `--work-bg` |
| 翻页 | **靠右** | `.pagination { justify-content: flex-end }` |

---

## 6. 验收

预览页是自包含单文件，`file://` 直接开，**不需要 DSH / Tauri / dev-all**：

```bash
node .workbuddy/build-schema-preview.mjs          # 打预览页（含 #/reflect 分支）
node .workbuddy/verify-reflect-render.mjs         # 无头 Chrome 真机：48 项断言 + 零运行时异常
```

入口（dev）：`http://localhost:1420/#/reflect`。

探针覆盖：左树渲染 → 选「用友 ERP / 总账 / 凭证管理」→ 顶部工具栏（顺序 / 靠右）/ 查询区（顺序靠左 + 与上方留 12px）/
「操作」列独立成栏（表头居中、在横向滚动容器之外）/ 横向滚动 / 外框与数据区同高（收在 10 行）/
筛选下拉（首项即字段名 + 自绘箭头）/ 无「共 N 条」/ 无勾选行与批量条 / 视口固定 10 行（切 20 条时内部纵滚）/
排序 / 手动查询（打字不动、点「查询」才动）/ 重置 / 下拉筛选 / 翻页靠右 → 切「科目余额表」验证
只读形态（无新建删除、无勾选、无「操作」栏）。截图落在 `.workbuddy/preview/reflect-*.png`。

---

## 7. 本轮范围与待办

**已落地**：三级树页面 + 两个业务的 mock 件 + 列表页（查询 / 按钮 / 列表 / 翻页全部拆成独立构件，
见 [schema-form.zh.md](./schema-form.zh.md) §10.9）。

**待办**：

- **详情 / 表单视图**：`buildDetailView` / `buildFormView` 已就绪，只差在 `ReflectFormView`
  里接一个形态切换（列表 / 详情 / 表单）。
- **真实取数**：宿主取数桥 `host/dasep-views.ts`（用 `OperationSpec.resultPath/bind/paramIn`），
  `fixture.rows` 与内存 `localQuery` 只是它的占位。
- **`/f` 命令**：列出系统内所有表单、供用户选择引用问答 —— 见
  [command.zh.md](./command.zh.md) §2.2（规划中，未实现）。
- **补齐其它业务**：现在只有 `yonyou-gl-1` / `yonyou-gl-2` 备了 mock 件。
