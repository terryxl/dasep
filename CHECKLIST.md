# CHECKLIST

开发过程中的待办、已定口径与已知缺口。**新话题先记这里，做完划掉并注明落点。**

状态：`[x]` 已完成 · `[ ]` 待做 · `[?]` 待定（等决策）· `[!]` 已知缺口（暂时不做）

---

## A. 配置目录：dev 用仓库，prod 用家目录

- [x] `config/app.json` 入库，作为 dev 唯一配置源 + 安装拷贝源（全量默认值）
- [x] 删除 `config/app.example.json`（与 `app.json` 内容重复，双份必然漂移）
- [x] `createConfigService({ configDir })` 支持单独覆盖 config 目录
- [x] `getRepoConfigDir()` 从模块位置反推仓库根，不写死绝对路径
- [x] `resolveDasEnv()` / `resolveConfigDir()`：dev → `<repo>/config`，prod → `~/.dasep/config`
- [x] 只认环境变量切 dev（`DASEP_ENV=dev` 或 `NODE_ENV=development`），**不做「目录存在即 dev」的自动推断**
- [ ] **`pnpm dev` 脚本里设 `DASEP_ENV=dev`** —— 库侧已就绪，脚本还没接
- [ ] dev 模式下 `storage/cache/logs/temp` 仍走 `~/.dasep`，确认这样符合预期（仓库保持干净 vs 想全本地隔离）

## B. 安装 / 打包时拷贝（**本轮先不做**）

> 桌面版（`desktop/`，Tauri）安装器落地时再做。库侧只需保证 `getRepoConfigDir()` 稳定可用。

- [ ] 安装器把仓库 `config/` 全量拷到 `~/.dasep/config/`
- [ ] **只拷真实文件，不拷 `*.example.json`**（`config/plugins/dasep-janitor.example.json` 永远不进用户机）
- [ ] 拷贝前判存在：**已存在的文件不覆盖**（重装 / 升级不能吃掉用户改动）
- [ ] 区分「首次安装」与「升级」：升级时新增的配置项需要能补进既有 `app.json`（否则新版本加的字段用户永远看不到）
- [ ] 首次安装后调一次 `ensureConfigFiles()` 兜底
- [ ] Windows 需确认 `~/.dasep` 落在 `C:\Users\<u>\` 下不会踩权限/杀软锁定

## C. 插件配置读取与写入

- [x] 插件**首次 `set()` 自动创建** `config/plugins/{pluginId}.json`（含 `plugins/` 目录）
- [x] 注册 schema、只读 `get()` **不建文件**（避免凭空产生空配置）
- [x] 删到空对象时**删文件**而不是留 `{}`
- [x] `undefined` 删键 → 回落默认值（无「置空」语义）
- [x] `pluginId` 文件名白名单校验：挡路径穿越（`../`）、Windows 保留设备名（`CON`/`NUL`/`COM1`…）、大写、非法字符、空格
- [x] 校验覆盖 `forPlugin` / `readPlugin` / `writePluginOverride` / `clearPluginOverride` 四条路径
- [x] `readOverride` 的 `catch` 不再吞掉 id 校验错误（校验前置到 try 之外）

## D. cordis.yml 接成 schema 来源（**待定**）

> 文档 §4 已规定默认值以 `cordis.yml` 的 `config.*.default` 为准，**当前代码未实现**：
> 运行时吃的是插件在 `forPlugin()` 里手写的 TS schema，`cordis.yml` 没有任何代码读取。
> 现状 = 默认值手抄两份（yml 一份、TS 一份），改一处忘另一处不会被任何测试发现。

- [?] 选方案：① 不接，只记待办 ② build 期生成 TS schema，运行时零依赖 ③ 运行时读 yml（需引入 YAML 解析库）
- [?] 现状盘点：125 个 `cordis.yml` 中 **37 个有 `config:` 段**；插件 TS 里 **0 个**已写 schema
- [ ] `app.json` 是否也补 schema 文件（与插件侧不对称，§7 待定问题 2）
- [ ] 合并链路的单测：`cordis.yml` 默认 → 用户稀疏 json 覆盖，未知 key / 类型不符进 `rejected`

## E. 已知缺口（暂时不做，但别忘）

- [!] **配置写入不是原子的**：`§5 稀疏存储约定` 要求「临时文件 + rename」串行化，实际是直接 `writeFileSync`。并发写（插件 + 设置页 + CLI）可能写坏文件
- [!] `IAppDb` / `createAppDb` / `SqliteAppDb` / `getDbRoot()` 名字里仍是 `db`，磁盘目录已改叫 `storage`。语义是 sqlite 实现不是目录位置，但并存易看岔
- [!] `createConfigStore()` 暴露通用 `JsonConfigStore`（含 `set`/`write`），技术上能写 `app.json`，与「系统不提供 app.json 写入口」冲突。需收紧导出面或明确仅可信宿主持有
- [!] `logging.captureConsole` 只解析了配置，`console.*` 拦截未实现
- [!] `ensureConfigFiles()` 尚未接入真实启动流程（无 desktop 宿主）
- [!] `removeSection` 用 `rmSync({ force })` 未加 `maxRetries`，Windows 上文件被占用（杀软 / 另一进程）会 EPERM

## F. 跨平台（三平台用户目录不同）

- [x] 用户目录一律 `os.homedir()`，不手拼盘符
  - Windows `C:\Users\<u>\.dasep\config`
  - macOS `/Users/<u>/.dasep/config`
  - Linux `/home/<u>/.dasep/config`
- [x] 全部路径拼接走 `node:path` 的 `join()`
- [x] 清除 `process.platform` 分支（原先的 `%LOCALAPPDATA%` / `XDG_DATA_HOME` 已删）
- [x] 测试断言「prod 路径从 `homedir()` 推导」而非「不含盘符」（Windows 上 `homedir()` 本身就是 `C:\`）
- [ ] **macOS 实机验证**：注意 macOS 文件系统默认**大小写不敏感**、且对文件名有 Unicode 归一化（NFD）差异
- [ ] **Linux 实机验证**：注意大小写**敏感**，与 macOS/Windows 行为相反
- [ ] 三平台实机跑一遍 `pnpm test`

## G. 其它

- [ ] 根 `pnpm build` 被 DSH 环境阻塞（`git rev-parse HEAD` 失败，`client-build-environment.ts:54`）；`build:common` / `build:storage` / `test` / `build:dasep`（37 插件）均正常
- [ ] 仓库根 `test-log.mjs` 之类的临时脚本已随 `dist/paths.js` 迁移失效，清理
