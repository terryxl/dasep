# DASEP 全局配置存储规划（CONFIG）

> **文档定位**：定义 DASEP 全部配置项的**归属分类**、**权威定义位置**与**运行时存储位置**，建立"什么配置放在哪、谁覆盖谁、什么格式"的唯一口径。
>
> **适用范围**：本机全局配置、插件私有配置、云端管控策略、公共模块参数。所有新增配置项都按本文归位。
>
> **与其它文档的关系**：插件划分与数据所有权以 `plugin.zh.md` 为准。**凡涉及"配置放在哪、什么格式、谁覆盖谁"，一律以本文为准**；本文与其它文档冲突时以本文为准。
>
> **业务敏感数据不在本文范围**：模型 API Key 的加密、密钥生命周期与存储表结构见 [`crypto.zh.md`](crypto.zh.md)。
>
> **现状声明**：已落地代码为 `dasep-storage` 的 `JsonConfigStore`（`configDir/<section>.json`）、`FileConfigService`（稀疏合并 + schema 校验 + 插件自助句柄 `forPlugin`）、`dasep-common` 的 `mergePluginConfig` / `validatePatch` / `normalizeLogConfig`。
>
> **两处代码落后于本文**（详见 CHECKLIST.md D、E）：
> 1. §4 规定默认值以 `cordis.yml` 的 `config.*.default` 为准，**当前未实现**——运行时吃的是插件在 `forPlugin()` 里手写的 TS schema。
> 2. §5「并发写需临时文件 + rename」未实现，实际是直接覆写。

---

## 0. 前提约束

1. `dasep-plugins/{layer}/{pluginId}/cordis.yml`：**每插件独立文件，禁止合并**；构建期 Git 托管、运行时只读。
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
| 插件 schema | `dasep-plugins/{layer}/{pluginId}/cordis.yml` | 仓库内，Git 托管，运行时只读 |
| 插件运行时覆盖 | `~/.dasep\config\plugins\{pluginId}.json` | 运行期本机，稀疏 |
| 本机全局配置（app.json） | `~/.dasep\config\app.json` | 运行期本机，**系统只读** |
| 权限能力边界矩阵 | `<repo>/config/permission-matrix.json` → `~/.dasep\config/permission-matrix.json` | 仓库内为真源（全量默认值，同 `app.json` 款）；运行期本机只读 |
| 个人偏好（PREFERENCE.md） | `~/.dasep\storage\PREFERENCE.md` | 运行期本机，**用户可手改**，每行一条纯文本（不进 config 目录，见 §1.3） |
| DSH（DeepSeek Harness）数据 | `~/.dasep\dsh` | dasep-desktop 壳以 `$DSH_HOME` 环境变量注入（见下） |
| 桌面端偏好（config.yml） | `~/.dasep\dasep-desktop\config.yml` | 运行期本机，**可读写**；桌面端自己的设置（默认工作空间、模型设置页三个下拉等），**独立于 `IConfigService`**（见 §8） |
| 数据根目录推导 | `dasep-common` 的 `getDataRoot()` / `getConfigRoot()` | 代码 |

**DSH 数据统一（`$DSH_HOME`）**：DeepSeek Harness 的数据根由 `$DSH_HOME` 环境变量决定
（DSH `packages/util/home-paths` 的 `resolveDshHome`：`$DSH_HOME` 非空白 > 默认 `~/.dsh`，
所有 DSH 用户数据——profiles / credentials.yaml / cache / logs 等——都在这一单根下）。
dasep-desktop（Tauri 壳）在拉起 DSH 前注入 `DSH_HOME=<homedir>/.dasep/dsh`（dev 的
`cli.js web` 与 release 的 sidecar 两个分支都设），DSH 全部数据即统一收进 `~/.dasep/dsh`，
与 dasep 自身数据（storage / config / log）**同根、子目录隔离**。不改 DSH 源码，不迁移旧数据。

**实现（`dasep-desktop/src-tauri/src/main.rs` 的 `dsh_home_path()`）**：按
`USERPROFILE`（Windows）→ `HOME`（其它平台）→ `temp_dir`（兜底）的顺序取用户主目录，
`join(".dasep").join("dsh")` 得到 `~/.dasep/dsh`；`start_backend` 对 dev 与 release 两个
`Command` 都 `.env("DSH_HOME", …)` 注入，DSH 子进程从父进程继承该环境变量，启动时解析
`resolveDshHome()` 即落到统一目录。

**仓库内 `config/` 与运行时目录的关系**：仓库 `config/` 是**配置的唯一真源**，
装到用户机上的就是这一份的拷贝。

| 环境 | 配置目录 | 用途 |
|---|---|---|
| dev | `<repo>/config` | 直接改仓库里的文件，改完即生效，不碰用户家目录 |
| prod | `~/.dasep/config` | 客户实际使用；安装时由安装器从仓库 `config/` 拷贝而来 |

判定由 `resolveDasEnv()` / `resolveConfigDir()` 负责：**只认环境变量**（`DASEP_ENV=dev` 或
`NODE_ENV=development`）切 dev，**不做「目录存在即 dev」的自动推断**，默认一律 prod。

`config/app.json` 入库且内容为全量默认值，dev 与安装共用同一份，不另存 `app.example.json`。
`config/plugins/*.example.json` 是**稀疏覆盖样例**，只作文档，**安装时不拷**。
详见 [`../../config/README.md`](../../config/README.md) 与 CHECKLIST.md A、B。

**dev 下的运行时拷贝（dev-all）**：除安装器在 prod 拷贝外，`dev-all` 启动时会把仓库 `config/`
（`app.json` 与 `plugins/*.json`，排除 `*.example.json`）**合并覆盖**到 `~/.dasep/config/`：
目标不存在则播种；已存在则用 `mergeConfigDefaults` **深合并**（用户/运行期已有值优先、模板新增
默认键补入），内容无变化则不重写。这样重装 / 升级既能把新配置项补进既有文件，又不会吃掉用户
改动（`scripts/dev-all.js` 的 `ensureRuntimeConfig()`）。拷贝后 `resolveConfigDir()` 的 dev 分支
**优先读 `~/.dasep/config`**（不存在时回落仓库 `config/`），`DASEP_CONFIG_DIR` 同步指向
`~/.dasep/config`。因此 **dev 与 prod 的运行时配置目录统一为 `~/.dasep/config`**，仓库 `config/`
仅作真源与开发期直读。**库侧 `FileConfigService.ensureConfigFiles()` 对 `app.json` 采用同一合并
语义**（prod 安装/升级路径，避免"已存在就跳过 → 升级新增字段永远看不到"）。注意
`dsh-web-pkgs.json` 是 dev 构建清单、不属运行时配置，不进 `~/.dasep/config`。

### 1.2 分类与归属

| 配置分类 | 配置项示例 | 权威定义位置（构建期，schema + 默认值） | 运行时用户覆盖位置 | 备注 |
| --- | --- | --- | --- | --- |
| **插件私有配置**（各业务插件） | 插件自身业务参数：扫描周期、请求超时、模型参数等 | `dasep-plugins/{layer}/{pluginId}/cordis.yml`（每插件独立文件，禁止合并） | `~/.dasep/config/plugins/{pluginId}.json`（稀疏，只存变更 key） | ① `cordis.yml` 运行时只读，不改写；<br>② 生效值 = `cordis.yml` 默认值 merge 用户稀疏 json；<br>③ 插件不得自行拼配置路径（R5） |
| **本机 B 类全局配置**（宿主框架横切，不属于任何插件） | 本机通用设置、网络代理、界面语言、启动行为等 | 无独立 schema 文件；**默认值写在宿主框架源码常量** | `~/.dasep/config/app.json` | 属于宿主，不归任何插件；只放本地可篡改 B 类；**禁止放 A 类云端策略** |
| **平台策略 · 权限能力边界**（三档权限矩阵，被多个 DSH 侧插件共同消费） | 三档（`read-only` / `workspace-write` / `danger-full-access`）× 工具 / 命令 / 路径的决策表；工具名分组、命令分类表、保护路径 | `<repo>/config/permission-matrix.json`（**入库即全量默认值**，与 `app.json` 同款；不分 schema/覆盖两份） | `~/.dasep/config/permission-matrix.json`（用户可手改；系统无写入 API） | 消费方是 `dasep-skill-guard` + `dasep-prompt`（均在 DSH 进程）→ 按 §6.9 **不得挂靠某个插件**，故独立成文件；读取路径经 `getConfigRoot()` 拼出 |
| **A 类云端管控策略** | feature-flag、硬性业务限额、安全护栏开关 | 管控面后台定义 | **不落地本地文件**，`control-plane` 内存缓存 | 参考 `dasep-manager` 现有 `app_config` 实现；不要写入 `app.json`、不要写入插件配置；云端为唯一权威源 |
| **公共模块参数**（非插件、非全局的底层组件） | http 客户端默认超时、底层缓存策略、序列化策略等 | **优先：公共模块自身源码常量**；确需对外可配置则进 `~/.dasep/config/app.json` 对应节点 | `~/.dasep/config/app.json` 下对应公共模块子节点 | 若为框架横切能力，可配置项归 `app.json`；若为组件内部固化行为，直接用源码常量、不开放配置；**禁止散落到各插件 `cordis.yml`** |
| **未来新增 · 插件新增配置项** | 业务插件新增自己的业务参数 | `dasep-plugins/{layer}/{pluginId}/cordis.yml`（插件自己加，不改其它文件） | `~/.dasep/config/plugins/{pluginId}.json`（稀疏） | 遵循一插件一文件；新增插件只新增文件，不修改已有插件文件；**不要往 `app.json` 塞插件业务参数** |
| **未来新增 · 本机 B 类新增项** | 新的本机横切设置 | 宿主框架源码常量 | `~/.dasep/config/app.json` 新增子节点 | 不属于任何插件，不要写到任意插件 `cordis.yml` |
| **未来新增 · A 类云端管控策略** | 新增 feature-flag、限额、护栏 | 管控面后台定义 | **不落地本地**，`control-plane` 内存缓存 | 即使新增，也禁止落到本地任何配置文件 |
| **未来新增 · 公共模块可配置项** | 底层公共组件新增对外暴露参数 | 宿主框架源码常量 | `~/.dasep/config/app.json` 下对应模块子节点 | 区分：组件固化行为用源码常量不开放配置；需用户可修改才进 `app.json` |
| **个人偏好** | 「以后用中文回答」等**一句句自然语言偏好** | 无 schema（用户自己写） | `~/.dasep/storage/PREFERENCE.md`（用户直接手改文件） | 只有**长度上限**这一项参数进 `app.json` 的 `preference.maxChars`；内容本身不进 JSON |
| **桌面端偏好** | 桌面端自己的设置：默认工作空间、模型设置页「个人自定义模型」三个下拉的当前选择等 | 无独立 schema 文件，默认值来自宿主桥 `dasep-config.ts` 代码常量 | `~/.dasep/dasep-desktop/config.yml`（宿主 `dasep-config` 桥读写，YAML） | 见 §8；**不属于 `IConfigService`**，独立于 `app.json` 与插件 json |

### 1.3 PREFERENCE.md 为什么不放在 config 目录

`PREFERENCE.md` 落在 `~/.dasep/storage/`（与业务库同层）而非 `config/`，理由是**读写方完全不同**：

|  | config 目录 | PREFERENCE.md |
| --- | --- | --- |
| 内容 | 程序参数（开关、数值、枚举） | 用户自己的话（自然语言、无 schema） |
| 谁写 | 系统只读 / 插件自助写 | **用户手改**，系统只是搬运 |
| 格式 | JSON（机器读，人改易踩转义坑） | 每行一条纯文本（人读人写） |
| 体积约束 | 无 | 有上限，因为要塞进 system prompt |

放进 `app.json` 会逼用户在 JSON 里写长句（转义、逗号、引号全是坑），
放进插件配置又会让程序去解析自然语言。**两者不合并**。

相关的唯一参数 `preference.maxChars`（默认 **1375**，渲染后文本的字符上限）
按「公共模块可配置项」的规矩落在 `app.json`。上限语义：

- 只对**渲染后文本**生效，磁盘上的 `PREFERENCE.md` **永远完整**；
- 超限默认**抛错**而不是静默截断（写入路径不能静默丢数据），
  只有显式传 `truncate: true` 才裁剪；
- 字符按 **Unicode 码点**计（emoji 不算两个），截断不会切出半个代理对。

### 1.4 公共模块可配置项（app.json 节点清单）

| 节点 | 默认 | 说明 |
|---|---|---|
| `preference.enabled` | `true` | 个人偏好启动级总开关；`false` 不装配偏好存储、不注入 |
| `preference.injectPrompt` | `true` | 是否注入系统提示词 |
| `preference.promptOrder` | `100` | 提示词段注入顺序 |
| `preference.maxChars` | `1375` | 渲染后文本字符上限 |
| `ui.localWsPort` | `3188` | 本地 UI ws server **首选**端口（UI 上抛通道，见 `ui.zh.md`）；被占用自动顺延探测 |
| `errorReport.enabled` | `true` | 运行时错误**云端上报**总开关；`false` 只做本地上抛 UI + 落盘，不上报（见 `error-report.zh.md`） |
| `errorReport.maxBatch` | `10` | 错误缓冲**满 N 条触发一次批量上传**（上传成功后清空缓冲） |
| `errorReport.intervalMs` | `300000` | 距上次上传 ≥ N ms 触发一次批量上传（5 分钟） |
| `errorReport.clientVersion` | 无 | 上报附带的客户端版本标识 |

---

## 2. 文件格式：为什么是 JSON，不是 YAML

**结论：本机全局配置用 `~/.dasep/config/app.json`，插件覆盖用 `~/.dasep/config/plugins/{pluginId}.json`，都是 JSON。构建期 schema 用 `cordis.yml`，是 YAML。**

分工依据是**读写方不同**：`cordis.yml` 是人写、机器只读（Git 托管、运行时只读），YAML 适合；运行时配置是机器读写（设置页 `set()`、CLI 改参），需要序列化往返安全。此外 `IAppConfigStore` 已是 section → JSON 的实现，改 YAML 是破坏性变更。

**配套约定**：

- JSON **不带注释**、不带尾逗号（`JSON.parse` 不支持）。手工编辑不是支持场景。
- 需要注释时写在本文档或对应 schema 文件里。
- 禁止 YAML 的隐式类型转换（`yes`/`no` → bool、`1.0` → string）、锚点别名、重复 key 静默覆盖。
- 若未来确实需要人编配置，正确做法是引入 `.jsonc` + 对应解析分支，**而不是**整体切换 YAML。

---

## 3. 单一文件还是多个 section

`IAppConfigStore` 的接口是 `read(section)` / `get("ui.theme")`，天然对应**一个文件内多点分 key**。

**结论：本机全局配置合并为单一 `~/.dasep/config/app.json`**，内部按子节点分域（`ui` / `network` / `startup` / …）。这样一次原子写即可保证跨域一致（如"代理"与"端点"必须同时生效），且设置页无需跨文件协调。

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

> **必须稀疏**：一旦把默认值落盘，`cordis.yml` 里改默认值就不会生效（本机存了旧值），配置系统会静默失去升级能力。

---

## 5.5 写入权限：谁能改哪个文件

dasep **只安装在用户自己的电脑上，单机单用户**，没有「设备」这一层概念，也没有设备间同步。

| | `~/.dasep/config/app.json` | `~/.dasep/config/plugins/{pluginId}.json` |
|---|---|---|
| 系统写入 API | ❌ 无。`IConfigService` 上只有 `readGlobal`，**刻意不提供** `writeGlobal` | ✅ 有。`IConfigService.forPlugin(id, schema)` 返回自助句柄 |
| 用户手改文件 | ✅ 允许，下次启动生效 | ✅ 允许 |
| 首次落盘 | 安装时从仓库 `config/app.json` 拷贝；`ensureConfigFiles()` 兜底 | 插件**首次 `set()` 时自动创建**（含 `dasep-plugins/` 目录） |

**「app.json 只读」指「系统不提供修改入口」，不是文件被写保护。** 用户可以手工编辑，`readGlobal()` 下次启动就会读到。不给程序写入口是因为全局配置影响所有插件（`logging.enabled` 一关全站无日志），不该被任一插件悄悄改掉。

### 插件配置文件何时被创建

| 时机 | 是否建 `{pluginId}.json` |
|---|---|
| `forPlugin(id, schema)` 注册 schema | ❌ 不建 |
| `get()` 只读 | ❌ 不建（读到的是 schema 默认值） |
| **`set()` 首次写入** | ✅ **建**，且只含本次改的 key |
| `set()` 删到空对象 | 删文件，不留 `{}` |

> **只读不建文件**：凭空生成 `{}` 会让「用户改过」与「从没改过」无法区分，设置页无法显示哪些项是用户主动配的。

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
3. ❌ **禁止把模型 API Key 写进 `app.json`**——该文件是明文且用户可手改。模型 Key 的加密与存储见 [`crypto.zh.md`](crypto.zh.md)。
4. ❌ **禁止把本机全局 / 横切配置写进任意插件 `cordis.yml`**。
5. ❌ **禁止 A 类云端策略落地任何本地配置文件**（含 `app.json` 与插件 json）。
6. ❌ **禁止在配置文件里内置默认值**——默认值只在 `cordis.yml` 或源码常量里。
7. ❌ **禁止插件运行时改写 `cordis.yml`**（只读）。
8. ❌ **禁止把默认值抄进稀疏 json**。
9. ❌ **禁止把横切配置的默认值挂靠到任何插件**——横切配置的生效不能依赖某个插件加载成功。
10. ❌ **禁止混用格式**（`app.json` 不写 YAML、不带注释）。

---

## 7. 待定问题

1. **schema 的统一读取入口**：`cordis.yml` 未被任何代码读取，插件默认值实际来自 `forPlugin()` 手写的 TS schema，等于默认值手抄两份。待定是 build 期生成、还是运行时读 yml。
2. **`app.json` 缺少 schema 文件**：插件侧有 `cordis.yml` 声明 schema，`app.json` 的字段约束只能靠宿主代码校验，两侧不对称。是补一份独立 schema，还是维持"代码校验"现状？
3. **A 类对 B 类的约束语义**：云端策略能否强制抬高某项本地设置的下限、或远程禁用某插件？语义一旦确定，§4 优先级链需补"约束层"。
4. **插件 json 的并发写强度**：插件进程 + 设置页 + CLI 可能同时写同一文件，是否强制走串行化通道（临时文件 + rename）还是接受 last-write-wins。
5. **boot 阶段的分阶段加载**：`configStore` 未就绪时的读取方需要源码常量兜底（§0 约束 5）。哪些模块属于"必须能在无配置文件时工作"？需逐个点名，否则兜底范围会随迭代漂移。

---

## 8. 桌面端偏好（dasep-config 桥）

### 8.1 定位与动机

「桌面端自己的设置」——当前含**默认工作空间**（`~/.dasep/dasep-desktop/config.yml` 的
`defaultWorkspace`）与**模型设置页「个人自定义模型」三个下拉的当前选择**（`defaultModels`，
键为 `llm` / `embedding` / `rerank`，值为 `{ id, source: 'cloud'|'local', cap }`；**键缺省
= 跟随企业默认**）——**是桌面端自身偏好，不归 DSH、不归任何业务插件**。

> **为什么不复用 DSH settings**：早期「默认工作空间」误走 DSH settings 命名空间
> `dasep-models.defaultWorkspace`，而 DSH 把用户段回写进 profile 的 `cordis.patch.yml`，
> 该文件当时**每次 `dev-all` 重启被整体重写** → 设置重启即丢。决策：**不绕道 DSH**，改用宿主桥
> 直接读写**独立 YAML**（桌面端偏好本就与 DSH 无关，独立存放边界更清）。
>
> **注（2026-10-09 修复）**：`dev-all` 已改为只重写它管理的两块（`agent-default-model` 行 +
> `insert` 行），**其余顶层行一律原样保留**。于是经 DSH settings 正常写的模型档案
> （`- id: llm-pi-ai` / `- id: dasep-models` 带 `config`）不再重启即丢，与 DSH 原生行为一致。
> 详见 §8.8。

### 8.2 落点与格式

| 项 | 值 |
| --- | --- |
| 落点 | `~/.dasep/dasep-desktop/config.yml` |
| 覆盖 | 环境变量 `DASEP_DESKTOP_CONFIG` 可重定向整文件路径 |
| 格式 | **YAML**（见 §8.5 格式例外说明） |
| 生命周期 | 宿主进程启动即加载；设置页改动**即时 `setDesktopConfig`**，无需重启 |

刻意**避开 DSH 的 `profiles/` 目录**（`dev-all` 不重写 `dasep-desktop/` 子树），故重启不丢。

### 8.3 机制

`dasep-desktop/host/dasep-config.ts`：一个宿主桥，**与 `dasep-workspaces` 同款**——逻辑直接
放宿主插件内、channel 字符串镜像（`channel = 'dasep-config'`）、**不引任何 DSH 运行时服务**
（只依赖 node 标准库 + `js-yaml`）。前端经 `src/services/client.ts` 的
`getDesktopConfig()` / `setDesktopConfig()` 调用（信封风格与 `dasep-tools` 一致）：

- `get` → 返回整份配置对象（缺文件 / 损坏回落 `{}`）；
- `set` → **浅合并顶层键**后原子落盘（`tmp` 写再 `rename`），返回合并后整份；
- 非法 `patch`（非对象）整体拒绝，不静默丢数据。

overlay 注册在 `dasep-desktop/host/dasep-frontend.patch.yml` 的 `insert`（与 `dasep-tools` /
`dasep-workspaces` 同位置，`dev-all` 启动期 `--patch` 应用）。

### 8.4 与 `app.json`（IConfigService）的区别

| 维度 | `app.json`（`~/.dasep/config/app.json`） | `config.yml`（`~/.dasep/dasep-desktop/config.yml`） |
| --- | --- | --- |
| 归属 | 平台全局、系统只读（无 `writeGlobal`） | 桌面端偏好、**可读写** |
| 管理者 | `dasep-storage` 的 `FileConfigService` | 宿主 `dasep-config` 桥 |
| 格式 | JSON（§2 约束） | YAML（§8.5 例外） |
| 内容 | `logging` / `ui` / `vector` / `embedding` / `rerank` / `saas` / `docPipeline` 等 | `defaultWorkspace` / `defaultModels` 等桌面端自身偏好 |
| 调用入口 | `resolveConfigDir()` / `DASEP_CONFIG_DIR` | 仅 `dasep-config` 桥自身路径 |

**两者目录不同**（`config/` vs `dasep-desktop/`）、**格式不同**、**owner 不同**，**不冲突**。

### 8.5 格式例外说明

§2 规定 `IAppConfigStore` 体系（`app.json` / 插件 json）用 JSON、不用 YAML。本桥**不受 §2 约束**——
它是 `IConfigService` 之外的**独立偏好存储**，不经过 `IAppConfigStore`；且 YAML 对人偶尔手改
（如改 `defaultWorkspace`）更友好（允许注释、无转义坑）。这条例外仅限 `config.yml` 一个文件。

### 8.6 当前存储的键

| 键 | 类型 | 说明 |
| --- | --- | --- |
| `defaultWorkspace` | `{ path, name?, workspaceId? }` | 默认 / 当前工作空间指针（`src/store/workspaceStore.ts`） |
| `defaultModels` | `{ llm?, embedding?, rerank? }`，每项 `{ id, source: 'cloud'|'local', cap }` | 三个模型下拉的当前选择；**键缺省 = 跟随企业默认**（`src/store/modelPicksStore.ts`）。`source` 供打开设置页时云端对齐：cloud 以企业默认覆盖、local 保留 |
| `reasoningEffortByModel` | `{ "<provider>:<model>": "auto"\|<档位id> }` | **推理档位 per-model 策略**（2026-10-16 规划，见 `auto-reasoning-effort.zh.md` §4.3）：值 `auto`=该模型走自动判定；具体档位 id（`off/low/high/max`）=手动；**没写 = 目录 defaultEffort 不干预**。2026-10-17 从全局 `reasoningEffortMode`+`reasoningEffortManualByModel` 简化而来（全局开关会让「给 A 设 auto → 全部被覆盖」）。读写方 = host `dasep-effort-router`（按模型查表干预）与前端 ModelPicker（per-model 档位选择器；UI 显示中文名、config/下发值保持英文 id） |

### 8.7 调用点（目录指向自检）

- `src/store/workspaceStore.ts`：默认工作空间读写（真源 = `getDesktopConfig().defaultWorkspace`，
  localStorage 仅作镜像 / 兜底）。
- `src/store/modelPicksStore.ts` + `src/pages/setting/ModelSettings.tsx`：三个模型下拉，
  `onChange` **即时 `setDesktopConfig({ defaultModels })`**，落盘即生效、重启不丢。

> 本桥不读 `app.json`、与 `resolveConfigDir()` 无耦合；它只认自身 `config.yml` 路径。所有
> 平台全局配置仍按 §1.1 / §1.2 走 `app.json`，调用点指向 `~/.dasep/config`（dev 经 §1.1 的
> dev-all 拷贝、prod 经安装器拷贝）。

### 8.8 与 profile patch（`cordis.patch.yml`）的边界 —— 为什么 `dev-all` 不再整体重写

**存入位置**：DSH 原生「设置 → 模型」页与我们前端（`src/services/modelProfile.ts`，原生逻辑逐条移植）
写的是**同一处** —— settings 服务 → `configEditor` → `profileContext.patchPath`，即
`~/.dasep/dsh/profiles/dasep/cordis.patch.yml`。**我们与 DSH 原生完全一致，没有另存一份。**

**曾经的故障**：该文件同时是 `dev-all` 生成的 profile patch。`dev-all` 每次启动用模板
`writeFileSync` **整文件覆盖**它（模板只含 `agent-default-model` + `insert` 两块），于是 settings
写入的模型档案（作为额外顶层行 `- id: llm-pi-ai` / `- id: dasep-models`，各带 `config:`）被删 →
「模型添加完、重启就没了」。**根因不在存储位置，而在启动脚本整文件重写。**

> DSH 自身**从不重写**这个文件（`app-boot/profile.ts`：`if (!existsSync(patchPath)) writeFileSync(...)`，
> 仅文件缺失时按模板建一次）。所以原生 DSH 的模型能存住，是我们的 `dev-all` 把它覆盖了。

**修复**：`dev-all` 现在只重写它**管理的两块**，其余顶层行原样保留：

| 顶层行 | 归属 | 重写时 |
| --- | --- | --- |
| `- id: agent-default-model …` | dev-all | 已有则**原样保留**（保留用户改的默认模型），缺失才用默认模板 |
| `- insert: …` | dev-all | 按 `config/dsh-web-pkgs.json` 的 active-packages 重生成 |
| 其余任意顶层行（如 `- id: llm-pi-ai` / `- id: dasep-models`） | settings / 用户 | **原样保留** |

实现见 `scripts/dev-all.js` 的 `readUnmanagedRows()` / `splitProfileRows()`：**按列 0 的 `- ` 文本
分块**（刻意不做 YAML 解析 —— settings 可能写出 `!<tag:yaml.org,2002:js>` 这类自定义 tag，js-yaml
会抛错），摘出非托管块后再与原生成内容拼接。回归探针：`.workbuddy/verify-devall-patch-preserve.mjs`。

> 与 §8.1 决策不矛盾：**桌面端偏好**（默认工作空间、三模型下拉选择）仍刻意走独立 `config.yml`，
> 不塞进 DSH settings；而**模型档案本身**（LLM/embedding/rerank 的定义与 Key 引用）属于 DSH 的
> 领域，本就该由 settings 写在 profile patch 里 —— 现在 `dev-all` 不再破坏它。
