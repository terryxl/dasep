# DASEP 全局配置存储规划（CONFIG）

> **文档定位**：定义 DASEP 全部配置项的**归属分类**、**权威定义位置**与**运行时存储位置**，建立"什么配置放在哪、谁覆盖谁、什么格式"的唯一口径。
>
> **适用范围**：本机全局配置、插件私有配置、云端管控策略、公共模块参数。所有新增配置项都按本文归位。
>
> **与其它文档的关系**：插件划分与数据所有权以 `PLUGIN.zh.md` 为准。**凡涉及"配置放在哪、什么格式、谁覆盖谁"，一律以本文为准**；本文与其它文档冲突时以本文为准。
>
> **现状声明**：本文定义**口径**。已落地的代码：`dasep-storage` 的 `JsonConfigStore`（`configDir/<section>.json`）、`FileConfigService`（稀疏合并 + schema 校验 + 插件自助句柄 `forPlugin`）、`dasep-common` 的 `mergePluginConfig` / `validatePatch` / `normalizeLogConfig`。
>
> **两处代码落后于本文**（详见 CHECKLIST.md D、E）：
> 1. §4 规定默认值以 `cordis.yml` 的 `config.*.default` 为准，**当前未实现**——运行时吃的是插件在 `forPlugin()` 里手写的 TS schema，`cordis.yml` 无任何代码读取（125 个 yml 中 37 个有 `config:` 段，插件 TS 中 0 个已写 schema）。
> 2. §5「并发写需临时文件 + rename」未实现，实际是直接覆写。

---

## 0. 前提约束

1. `plugins/{layer}/{pluginId}/cordis.yml`：**每插件独立文件，禁止合并**；构建期 Git 托管、运行时只读。
2. `~/.dasep/config/plugins/{pluginId}.json`：运行时本机，**稀疏存储，仅保存用户修改过的 key**；未修改项回落到 `cordis.yml` 默认值。
3. `~/.dasep/config/app.json`：宿主系统级全局 **B 类**本机配置。**系统只读**（无写入 API），但用户可手改文件。
4. **A 类云端管控策略**（feature-flag / 硬性限额 / 安全护栏）：**不落本地磁盘**，`control-plane` 内存缓存。
5. **boot 早期兜底常量**：源码硬编码常量，**不属于文件配置**；配置文件只做覆盖，不是第一来源。
6. 路径一律从 `dasep-common` 的 `getDataRoot()` / `getConfigRoot()` 取（R5），禁止硬编码路径。
7. 用户目录一律由 `os.homedir()` 推导，**禁止手拼盘符或分隔符**。三平台实际落点：
   Windows `C:\Users\<user>\.dasep\`、macOS `/Users/<user>/.dasep/`、Linux `/home/<user>/.dasep/`。
   路径拼接一律走 `node:path` 的 `join()`——`\` 与 `/` 的差异不该出现在业务代码里。
8. `pluginId` 会被直接用作文件名（`{pluginId}.json`），必须过白名单校验：小写字母数字开头，
   只含 `[-_.a-z0-9]`。这条同时挡住路径穿越（`../` 逃出 config 目录）、Windows 保留设备名
   （`CON`/`NUL`/`COM1`…）、Windows 非法字符、大小写歧义（macOS/Windows 不区分大小写）。

---

## 1. 存储位置总览表

### 1.1 物理位置

| 位置 | 实际路径 | 性质 |
|---|---|---|
| 插件 schema | `plugins/{layer}/{pluginId}/cordis.yml` | 仓库内，Git 托管，运行时只读 |
| 插件运行时覆盖 | `~/.dasep\config\plugins\{pluginId}.json` | 运行期本机，稀疏 |
| 本机全局配置（app.json） | `~/.dasep\config\app.json` | 运行期本机，**系统只读** |
| 数据根目录推导 | `dasep-common` 的 `getDataRoot()` / `getConfigRoot()` | 代码 |

**仓库内 `config/` 与运行时目录的关系**：仓库 `config/` 是**配置的唯一真源**，
装到用户机上的就是这一份的拷贝。

| 环境 | 配置目录 | 用途 |
|---|---|---|
| dev | `<repo>/config` | 直接改仓库里的文件，改完即生效，不碰用户家目录 |
| prod | `~/.dasep/config` | 客户实际使用；安装时由安装器从仓库 `config/` 拷贝而来 |

判定由 `resolveDasEnv()` / `resolveConfigDir()` 负责。**只认环境变量**（`DASEP_ENV=dev`
或 `NODE_ENV=development`）切 dev，**不做「目录存在即 dev」的自动推断**——打包后的桌面版
一旦误判成 dev，会去读安装目录旁那份 `config/`，那里可能是只读的，也可能是上次安装的残留。
猜错的代价不对称，所以默认一律 prod。

`config/app.json` 入库且内容为全量默认值，dev 与安装共用同一份，不再另存 `app.example.json`
（两份同内容文件必然漂移）。`config/plugins/*.example.json` 是**稀疏覆盖样例**，
只作文档，**安装时不拷**。详见 [`../../config/README.md`](../../config/README.md) 与 CHECKLIST.md A、B。

### 1.2 分类与归属

| 配置分类 | 配置项示例 | 权威定义位置（构建期，schema + 默认值） | 运行时用户覆盖位置 | 备注 |
| --- | --- | --- | --- | --- |
| **插件私有配置**（各业务插件） | 插件自身业务参数：扫描周期、请求超时、模型参数等 | `plugins/{layer}/{pluginId}/cordis.yml`（每插件独立文件，禁止合并） | `~/.dasep/config/plugins/{pluginId}.json`（稀疏，只存变更 key） | ① `cordis.yml` 运行时只读，不改写；<br>② 生效值 = `cordis.yml` 默认值 merge 用户稀疏 json；<br>③ 插件不得自行拼配置路径（R5） |
| **本机 B 类全局配置**（宿主框架横切，不属于任何插件） | 本机通用设置、网络代理、界面语言、启动行为等 | 无独立 schema 文件；**默认值写在宿主框架源码常量** | `~/.dasep/config/app.json` | 属于宿主，不归任何插件；只放本地可篡改 B 类；**禁止放 A 类云端策略** |
| **A 类云端管控策略** | feature-flag、硬性业务限额、安全护栏开关 | 管控面后台定义 | **不落地本地文件**，`control-plane` 内存缓存 | 参考 `dasep-manager` 现有 `app_config` 实现；不要写入 `app.json`、不要写入插件配置；云端为唯一权威源 |
| **公共模块参数**（非插件、非全局的底层组件） | http 客户端默认超时、底层缓存策略、序列化策略等 | **优先：公共模块自身源码常量**；确需对外可配置则进 `~/.dasep/config/app.json` 对应节点 | `~/.dasep/config/app.json` 下对应公共模块子节点 | 若为框架横切能力，可配置项归 `app.json`；若为组件内部固化行为，直接用源码常量、不开放配置；**禁止散落到各插件 `cordis.yml`** |
| **未来新增 · 插件新增配置项** | 业务插件新增自己的业务参数 | `plugins/{layer}/{pluginId}/cordis.yml`（插件自己加，不改其它文件） | `~/.dasep/config/plugins/{pluginId}.json`（稀疏） | 遵循一插件一文件；新增插件只新增文件，不修改已有插件文件；**不要往 `app.json` 塞插件业务参数** |
| **未来新增 · 本机 B 类新增项** | 新的本机横切设置 | 宿主框架源码常量 | `~/.dasep/config/app.json` 新增子节点 | 不属于任何插件，不要写到任意插件 `cordis.yml` |
| **未来新增 · A 类云端管控策略** | 新增 feature-flag、限额、护栏 | 管控面后台定义 | **不落地本地**，`control-plane` 内存缓存 | 即使新增，也禁止落到本地任何配置文件 |
| **未来新增 · 公共模块可配置项** | 底层公共组件新增对外暴露参数 | 宿主框架源码常量 | `~/.dasep/config/app.json` 下对应模块子节点 | 区分：组件固化行为用源码常量不开放配置；需用户可修改才进 `app.json` |

---

## 2. 文件格式：为什么是 JSON，不是 YAML

**结论：本机全局配置用 `~/.dasep/config/app.json`，插件覆盖用 `~/.dasep/config/plugins/{pluginId}.json`，都是 JSON。构建期 schema 用 `cordis.yml`，是 YAML。**

理由：

| 维度 | 说明 |
|---|---|
| **已有实现** | `IAppConfigStore` 已经是 section → JSON 的实现（`configDir/<section>.json`，key 走点分路径）。改 YAML 是破坏性变更，收益不抵成本 |
| **写入方不同** | YAML 适合**人写**、机器只读（`cordis.yml` 正是这种：Git 托管、人写、运行时只读）。运行时配置是**机器读写**（设置页 `set()`、CLI 改参），JSON 的序列化-反序列化往返安全，无需引入 YAML 解析依赖 |
| **YAML 的坑** | 隐式类型转换（`yes`/`no` → bool、`1.0` → string）、锚点别名、重复 key 静默覆盖、多文档——这些在"用户可改的配置"上是实打实的数据损坏来源，而收益仅是可读性 |
| **可读性已够** | 配置量级是几十到几百个 key，JSON 带缩进完全可读；且配置的主要交互方是设置页，不是人手编辑 |

**配套约定**：

- JSON **不带注释**、不带尾逗号（`JSON.parse` 不支持）。手工编辑不是支持场景。
- 需要注释时写在本文档或对应 schema 文件里，不写进配置文件。
- 若未来确实需要人编配置，正确做法是引入 `.jsonc` + 对应解析分支，**而不是**整体切换 YAML。

---

## 3. 单一文件还是多个 section

`IAppConfigStore` 的接口是 `read(section)` / `get("ui.theme")`，天然对应**一个文件内多点分 key**。

**结论：本机全局配置合并为单一 `~/.dasep/config/app.json`**，内部按子节点分域（`ui` / `network` / `startup` / …）。

| 方案 | 取舍 |
|---|---|
| **单一 `app.json`（采用）** | ✅ 一次原子写即可保证跨域一致（如"代理"与"端点"必须同时生效）；<br>✅ 与现有 `get("ui.theme")` 点分 key 接口直接对应；<br>✅ 设置页读写简单，无跨文件协调<br>❌ 体积随配置增长，写放大 |
| 多个 section 文件（`ui.json` / `network.json`…） | ✅ 按域隔离，单文件小<br>❌ 跨域一致性需额外协调；<br>❌ 出现 `read(section)` 的 section 命名规范问题（谁定义合法 section 名） |

**拆分触发条件**（满足任一再拆）：`app.json` 超过约 500 个 key；或某域需要独立的写入权限 / 独立的加密保护；或某域需要被非本机进程单独读写。

---

## 4. 生效优先级

自低到高（**低 → 高**）：

| 层 | 插件私有配置 | 本机全局 / 公共模块配置 |
|---|---|---|
| L0 | 源码内置兜底常量 | 宿主框架源码常量 |
| L1 | `cordis.yml` 的 `config.*.default` | —（`app.json` 无独立 schema，默认值只在源码常量里） |
| L2 | `~/.dasep/config/plugins/{pluginId}.json` 稀疏覆盖 | `~/.dasep/config/app.json` 对应节点（用户手改） |

- **A 类云端策略不进这条链**：它不落地、不覆盖 B 类。B 类本地值与 A 类策略的关系是"**约束**"而非"覆盖"——具体语义见 §7 待定问题 3。
- 同层只有一份来源，不存在合并歧义。单个 json 内出现重复 key 视为文件损坏，按 §5 处理。

---

## 5. 稀疏存储约定

| 约定 | 说明 |
|---|---|
| 只写差异 | `~/.dasep/config/plugins/{pluginId}.json` **只出现用户真正改过的 key**，不得把 `cordis.yml` 默认值抄写进来 |
| 删除即回落 | 删掉某个 key = 回到 `cordis.yml` 默认值。不存在"置空"语义 |
| 空对象合法 | `{}` 表示"用户未改过任何项"，等价于文件不存在 |
| 未知 key | 视为无效配置：**拒绝加载该文件并回落到默认值**，同时告警。禁止静默接受，防止手工编辑塞入脏数据 |
| 类型不符 | 同上，回落默认值 + 告警。不做自动类型转换 |
| 只读不重写 | 插件运行期**不得**把合并后的完整配置写回 `cordis.yml` 或 json |
| 并发写 | 写 `~/.dasep/config/plugins/*.json` 需串行化（临时文件 + rename），避免多进程写坏 |

> **为什么必须稀疏**：一旦把默认值落盘，`cordis.yml` 里改默认值就不会生效（本机存了旧值），配置系统会静默失去升级能力。这是配置系统最常见的失效模式。

---

## 5.5 写入权限：谁能改哪个文件

dasep **只安装在用户自己的电脑上，单机单用户**，没有「设备」这一层概念，也没有设备间同步。

| | `~/.dasep/config/app.json` | `~/.dasep/config/plugins/{pluginId}.json` |
|---|---|---|
| 系统写入 API | ❌ 无。`IConfigService` 上只有 `readGlobal`，**刻意不提供** `writeGlobal` | ✅ 有。`IConfigService.forPlugin(id, schema)` 返回自助句柄 |
| 用户手改文件 | ✅ 允许，下次启动生效 | ✅ 允许 |
| 首次落盘 | 安装时从仓库 `config/app.json` 拷贝；`ensureConfigFiles()` 兜底 | 插件**首次 `set()` 时自动创建**（含 `plugins/` 目录） |

**「app.json 只读」的确切含义是「系统不提供修改入口」，不是文件被写保护。**
用户完全可以打开 `~/.dasep/config/app.json` 手工编辑，`readGlobal()` 下次启动就会读到。

不给程序写入口的理由：全局配置影响所有插件（`logging.enabled` 一关全站无日志），
不该被任一插件悄悄改掉。

### 插件配置文件何时被创建

| 时机 | 是否建 `{pluginId}.json` |
|---|---|
| `forPlugin(id, schema)` 注册 schema | ❌ 不建 |
| `get()` 只读 | ❌ 不建（读到的是 schema 默认值） |
| **`set()` 首次写入** | ✅ **建**，且只含本次改的 key |
| `set()` 删到空对象 | 删文件，不留 `{}` |

> **为什么只读不建文件**：凭空生成 `{}` 会让「用户改过」与「从没改过」无法区分，
> 设置页也就无法显示哪些项是用户主动配的。

### 插件自助改配置

插件改自己的参数走 `forPlugin()` 返回的句柄——它把 `pluginId` 与 `schema` 绑在一起，
插件拿到的对象只能操作自己，不存在传错 id 改到别家配置的可能：

```ts
const cfg = configService.forPlugin<DasepAuditConfig>('dasep-audit', SCHEMA)

const { value, rejected } = await cfg.get()   // 读生效值（含默认值），rejected 为脏项
await cfg.set({ retentionDays: 7 })            // 改一项，其余不受影响
await cfg.set({ retentionDays: undefined })    // 删键 → 回落默认值
await cfg.reset()                              // 清空全部覆盖
cfg.schema                                     // 供设置页渲染表单
```

`set()` 内部完成 schema 注册，无需另行 `registerSchema`；非法补丁整体拒绝并抛错，
不会静默丢数据。schema 注册表是**服务实例级**的，`configureRoots()` 换根目录后不会
串到上一个实例。

---

## 6. 禁止事项

1. ❌ **禁止合并插件 `cordis.yml`** 为单一中央文件。
2. ❌ **禁止把插件业务参数写进 `app.json`**。
3. ❌ **禁止把本机全局 / 横切配置写进任意插件 `cordis.yml`**。
4. ❌ **禁止 A 类云端策略落地任何本地配置文件**（含 `app.json` 与插件 json）。
5. ❌ **禁止在配置文件里内置默认值**——默认值只在 `cordis.yml` 或源码常量里。
6. ❌ **禁止插件运行时改写 `cordis.yml`**（只读）。
7. ❌ **禁止把默认值抄进稀疏 json**。
8. ❌ **禁止把横切配置的默认值挂靠到任何插件**——横切配置的生效不能依赖某个插件加载成功。
9. ❌ **禁止混用格式**（`app.json` 不写 YAML、不带注释）。

---

## 7. 待定问题

1. **~~schema 的统一读取入口~~**：见 CHECKLIST.md D。当前 `cordis.yml` 未被任何代码读取，
   插件默认值实际来自 `forPlugin()` 手写的 TS schema，等于默认值手抄两份。
   待定是：build 期生成、还是运行时读 yml。
2. **`app.json` 缺少 schema 文件**：插件侧有 `cordis.yml` 声明 schema，`app.json` 的字段约束只能靠宿主代码校验，两侧不对称。是给 `app.json` 也补一份独立 schema，还是维持"代码校验"现状？
3. **A 类对 B 类的约束语义**：云端策略能否强制抬高某项本地设置的下限、或远程禁用某插件？语义一旦确定，§4 优先级链需补"约束层"。
4. **~~`config/plugins/*.json` 的可写主体~~（已定）**：插件自助句柄 `forPlugin()` 已开放写入，插件改自己配置走它；用户手改文件同样有效。**待定的是并发写强度**——插件进程 + 设置页 + CLI 可能同时写同一文件，是否需要强制走串行化通道（临时文件 + rename）还是接受 last-write-wins。
5. **boot 阶段的分阶段加载**：`configStore` 未就绪时的读取方需要源码常量兜底（§0 约束 5）。哪些模块属于"必须能在无配置文件时工作"？需逐个点名，否则兜底范围会随迭代漂移。
