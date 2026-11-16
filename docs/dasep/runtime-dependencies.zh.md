# dasep 运行时依赖统一管理（最终落地方案）

> 状态：**P0–P4 已落地（2026-11-15），真实虚拟机干净机验收未做；DSH 独立启动仍 gated**。适用范围：所有非 Node 语言的运行时/库、原生二进制、模型、技能资源，以及 DSH 主运行时本身。
>
> P4 = 内置 node/python/pnpm 发行包物料 + 离线 wheel 装配（见 §11）。`verify-clean-machine.mjs` 在**隔离 PATH**（系统 Python 不可达）下对构建产物跑过 14/14，但这不等于「装完 exe 断网首启」已被真机验证。
> 总原则沿用项目铁律：**vendor 只读，适配只落自有侧**。本文对齐 vendor 已有的 `tool-workspace-dependencies` / `prepare-runtime` 契约，不自造第二套概念。

---

## 0. 先回答两个问题

**Q1：本地首次启动要自动安装依赖吗？**
要，但**分两种模式**，且都不碰系统 Python / 全局 PATH：

| 模式 | 依赖从哪来 | 联网 | 落点 |
|---|---|---|---|
| dev（`dev-all.js`） | 构建机没有随包 payload → 按声明联网装 | 首次需要，装完零请求 | `~/.dasep/runtime/<platform>-<arch>/<digest>/` |
| release（安装包） | **随 exe 打进来的 payload 复制到用户数据根** | 完全不需要 | 同上 |

**Q2：这些库应该自动打包到执行包里面吧？**
**必需且体积可控的要，大模型/可选能力不要无脑塞。** 决策依据有三条：
1. 用户机器默认没有 Python / Node / pnpm，企业环境常禁网、禁 pip → 主能力必须离线可用；
2. `Program Files` 是只读的，venv 不能原地写 → payload 必须**复制**到用户可写根再用（这正是 vendor `root` 字段的语义）；
3. OCR / ASR 模型动辄数百 MB～GB，塞进主包会让每个用户都为用不到的能力付体积代价 → 按需下载并缓存。

因此分三级：`core`（进主包）、`on-demand`（首次用到时下载到用户根，带 sha256 与重试）、`never`（运行时生成的数据/登录态）。

---

## 1. 现状盘点（本方案要收敛的东西）

| 类别 | 现状 | 问题 |
|---|---|---|
| Python sidecar | `dasep-business/backend/src/openapi-forge/recorder/main.py`（playwright）；`video-hub/backend/main.py` + `helper/`（playwright、cv2、numpy、PIL、av、faster_whisper、rapidocr_onnxruntime、paddleocr） | 无 requirements/pyproject，依赖只在 README 里 |
| 解释器解析 | `openapi-forge/session.ts#resolvePython()` = env → `recorder/.venv` → `python3/python/py`；`video-hub/src/sidecar.ts#pythonExecutable()` = `backend/.venv` → `VIDEO_HUB_PYTHON` → `python` | 两份实现、两套 env、语义不一致（一个真跑 `--version`，一个不校验） |
| 运行时自举 | 全仓零 `pip install` / `python -m venv` 执行代码；`dev-all.js` 不 bootstrap；设计文档 §18.7 把「本机已装 playwright」当环境前提 | 换台机器就跑不起来 |
| 资源分发 | `tauri.conf.json#bundle` 无 `resources`；NSIS/WiX 只 `File` 一个 exe；Rust `main.rs` 6 行转 `lib.rs::run()`，`setup` 不拉起 DSH/host | **目前没有真正的用户安装链路**，靠整仓源码目录 + `dev-all.js` 起 3 进程 |
| 模块/技能资源 | `dasep.modules.yml` + 各 `plugin.manifest.yml`（已有 `backend.sidecar.runtime: python` 声明，video-hub）；技能全是 `.md`，`skill-pack.json` 由 `build-skill-pack.js` 构建期生成 | 声明格式不统一、资源收集散落在 3 个脚本 |
| 已有可复用范式 | `dev-all.js#ensureRuntimeConfig()`（config 播种/深合并）、`build-module-backends.mjs#copyStaticAssets()`（静态资源同步进 dist）、`dasep-skill-pack.ts` 的 `DASEP_ASSETS_DIR` 覆盖、`video-hub/plugin.manifest.yml#backend.sidecar` | 都是「单点方案」，缺统一编排 |
| vendor 参考 | `apps/desktop/scripts/prepare-runtime.ts` 生成 `runtime.json` + `dependencies/`；`packages/skill/tool-workspace-dependencies` 用 `source`（随包 payload）+ `root`（首次复制到 Harness home）、`payloadDigest`、`pythonPackages` 版本表、`load_workspace_dependencies` 返回绝对路径 | dasep profile **未挂载**该插件，且 Tauri 没有对应打包流程 → 需要自有侧实现同契约的轻量版 |

---

## 2. 设计原则

1. **单一真源**：一份仓库根目录 `runtime-dependencies.yml` 声明全部依赖；模块 manifest 只引用能力 id，不复制版本。
2. **一份解析器**：所有 sidecar / 技能脚本只认 `resolveRuntime()`，禁止再出现 `resolvePython()` / `pythonExecutable()` 这类私有实现。
3. **构建期固化、安装期复制、运行期只读**：版本锁 + 哈希在构建期算好，安装期只做复制与校验，运行期不改依赖。
4. **不污染用户机器**：不改 PATH、不装全局 Python、不写系统目录；全部落 `~/.dasep/runtime/`。
5. **失败隔离与不阻塞首屏**：依赖没就绪只禁对应能力并给结构化提示，不阻断聊天首屏（沿用 `session/projections` 非关键路径的既有结论）。
6. **可降级但不可静默**：`allowSystemFallback` 仅 dev 允许，release 一律禁止回落到系统解释器。

---

## 3. 单一真源：`runtime-dependencies.yml`（仓库根目录）

### 位置约定（2026-11-15 用户明确要求）

放在**仓库根目录**，与 `dasep.modules.yml` / `dasep.patch.yml` / `dasep.command.yml` 同层。

> **`config/` 不要乱加东西。** `config/` 的既有语义是「运行时用户配置的唯一真源」：
> `scripts/dev-all.js#ensureRuntimeConfig()` 把它**全量播种 / 深合并**到 `~/.dasep/config/`，
> 装机时也由安装器原样拷贝到用户家目录（见 `config/README.md`）。
> 只有「需要出现在 `~/.dasep/config/` 下、且允许用户改」的文件才放 `config/`。
>
> 依赖清单是**构建期输入**：由 `prepare-runtime.mjs` 读，产出 `runtime.json` / payload，
> 运行期读的是产物而不是这份 yml；它不需要、也不应该被拷进用户数据目录。
> 放进 `config/` 会带来两个实际危害：① 用户改了 `~/.dasep/config/` 里的副本后，
> 构建期读的仍是仓库版本 → 真源分裂；② 会把构建期字段混进用户配置合并逻辑
> （非 JSON 文件还会被 `seed()` 静默跳过）。
>
> 同理，`resources` 列表里的 `config` 条目指的是**配置模板目录本身**（照旧进包），
> 与本清单文件的位置无关。

真源示例（当前真实依赖）：

```yaml
version: 1

policy:
  allowSystemFallback: dev-only     # release 禁止回落系统解释器
  targetPlatforms: [win32-x64]      # 先只做 Windows x64
  runtimeRootEnv: DASEP_RUNTIME_ROOT
  bundleRootEnv: DASEP_BUNDLED_RUNTIME
  resourceDirEnv: DASEP_RESOURCE_DIR

# 运行时本体（DSH 是 Node 程序，安装包必须自带 Node/pnpm）
# ★ node / pnpm 版本来自 vendor 声明，不是本机 `node -v` / `pnpm -v`；
#   source 指向具体键，tests/runtime-dependencies.test.mjs 逐项比对，vendor 升级不改这里会红。
runtimes:
  node:
    version: ">=24.9.0"
    source: "vendor/deepseek-harness/package.json#engines.node"
    required: true
    bundle: core
    probe: [node, --version]
  pnpm:
    version: "11.28.5"
    source: "vendor/deepseek-harness/package.json#packageManager"
    required: true
    bundle: core
    needsRuntime: node
  python:
    version: "3.12.x"           # 3.12 而非 3.13：paddle / onnxruntime 等 wheel 对 3.13 常滞后
    required: true
    bundle: core
    probe: [python, --version]

# 能力组：模块按 id 引用，不各自写版本
capabilities:
  browser-capture:
    owners: [dasep-business/openapi-forge, video-hub]
    bundle: core                      # 进主包
    runtime: python
    pythonPackages:
      - { name: playwright, version: "1.55.0", postInstall: none }  # 不跑 install chromium
    # playwright 无 __version__ 属性，必须用 importlib.metadata.version
    probe: { command: [python, -c, "from importlib.metadata import version;print(version('playwright'))"], expect: "1.55.0" }
  vision-ocr:
    owners: [video-hub/helper]
    bundle: on-demand                 # 首次用到时下载
    runtime: python
    pythonPackages: [opencv-python, numpy, Pillow, av, rapidocr_onnxruntime, paddleocr]
    probe: { command: [python, -c, "import cv2,numpy,PIL"] }
  asr:
    owners: [video-hub/helper]
    bundle: on-demand
    runtime: python
    pythonPackages: [faster-whisper]
    models:
      - { id: whisper-small, sha256: "<pin>", url: "<internal-or-official-mirror>" }
  browser:
    owners: [dasep-business/openapi-forge, video-hub/helper]
    bundle: never                     # 复用系统 Chrome/Edge（既有决策，不改）

# 静态资源：技能、sidecar 脚本、模块产物、配置模板
resources:
  - { id: modules,      from: "dasep-modules/",  to: "dasep-modules/", seed: build-only }
  - { id: skills,       from: "dasep-modules/<module>/skills/", to: "skills/", seed: preserve-user-edits }
  - { id: config,       from: "config/",         to: "config/", seed: merge-defaults }
  - { id: host,         from: "dasep-desktop/host/", to: "host/", seed: build-only }
  - { id: recorder,     from: "dasep-modules/dasep-business/backend/src/openapi-forge/recorder/",
      to: "dasep-modules/dasep-business/backend/dist/openapi-forge/recorder/", seed: build-only }
  - { id: skill-pack,   from: "dasep-desktop/assets/skill-pack.json", to: "assets/", seed: build-only }
```

模块侧只加一段引用（`video-hub/plugin.manifest.yml` 已有 `backend.sidecar` 可原地扩）：

```yaml
backend:
  sidecar:
    runtime: python           # 不再写解释器路径
    entry: backend/main.py
    service: video-hub
    capabilities: [browser-capture, vision-ocr, asr]
```

> 技能如果以后带 `.py`/`.sh`/模型，脚本仍走 `capabilities` 声明，资源本身走 `resources.skills`。技能 `SKILL.md` 里**禁止**写死 `pip install`，统一由 bootstrap 负责。

---

## 4. 统一目录布局

```
安装包（Program Files，只读）
└─ resources/
   ├─ runtime.json                    # 锁版本 + payloadDigest
   ├─ dependencies/
   │  ├─ node/bin/node(.exe)
   │  ├─ pnpm/bin/pnpm.mjs + node_modules/
   │  └─ python/python.exe | bin/python3 + Lib/site-packages/   # 预装 core 包
   ├─ dasep-modules/                 # skills/、backend/dist/、frontend/dist/、manifest、command.yml
   ├─ config/                        # 模板（照旧全量拷贝）
   ├─ host/                          # DSH host 插件编译产物
   └─ bundle.manifest.json           # 全量清单 + 每个文件的 sha256（安装后校验）

用户数据根（可写，跨版本复用）
└─ ~/.dasep/runtime/<platform>-<arch>/<digest>/
   ├─ dependencies/                  # release: 从 payload 复制；dev: 联网生成
   ├─ capabilities/<id>/             # on-demand 下载的库与模型
   ├─ runtime-status.json            # 每个能力 ready/missing/lastError
   └─ .staging-<ts>/                 # 原子安装，完成才 rename
```

`dasep-common/src/constants/dir-names.ts` 增加 `runtime: 'runtime'`，`ensureAppDirectories()` 自动建；`~/.dasep/skills/` 保持 `dasep-skill-installer.ts` 的既有语义（纯播种，用户改过不覆盖）。

---

## 5. 统一解析器（唯一入口）

新增 `dasep-common/src/runtime/`（走 `@dasep-ai/common/runtime` **子路径导出**，不进 `index.ts` 的 `export *` —— 它需要 `node:fs`/`node:child_process`，加进根入口会污染 `index.browser.ts` 的浏览器包）：

```ts
export interface RuntimeResolution {
  kind: RuntimeKind
  executable: string
  packagesDir?: string
  source: 'override' | 'user' | 'bundle' | 'system'
  digest: string
  ready: boolean
  missing?: string[]
  hint?: string            // 给 UI 的可执行指引
}
export function resolveRuntime(kind: RuntimeKind, opts: ResolveOptions): RuntimeResolution
export function resolveCapability(id: string, opts: ResolveOptions): { state: 'ready'|'missing'|'available-not-installed'; missing: string[]; hint?: string }
```

**解析顺序（固定，不许各模块另写）**：
1. `DASEP_<KIND>_EXECUTABLE` 显式覆盖（排障 / 企业自带运行时）；
2. `DASEP_RUNTIME_ROOT` 或 `~/.dasep/runtime/<platform>-<arch>/<digest>/`，且 `runtime-status.json` 标记 ready；
3. `DASEP_BUNDLED_RUNTIME`（壳注入的 `resourceDir/runtime`）——只读容器可直接原地用，桌面版必须复制后用；
4. 系统 PATH：**仅当 dev 且声明 `allowSystemFallback`，且通过 probe**；release 直接判失败；
5. 全失败 → `ready:false` + 结构化 `missing`/`hint`，由调用方转成 `ok:false` 信封，不再出现「请手动 pip install」这类散落文案。

`resolveCapability()` 在 `resolveRuntime('python')` 之上再跑该能力的 `probe`（结果带 TTL 缓存），缺包时给「安装依赖」按钮的目标能力 id。

所有 IO（`exists` / `probe` / `env` / `platform`）通过 `RuntimeIO` 注入，默认实现在 `node-io.ts`；`resolve.ts` 本身是纯逻辑，便于写不依赖真实机器的守卫测试。

---

## 6. 四个阶段（实施顺序即依赖顺序）

### 阶段 A · 构建期固化：`scripts/prepare-runtime.mjs`（新增）

```
node scripts/prepare-runtime.mjs --target win32-x64 [--offline] [--verify]
```
- 读**仓库根目录** `runtime-dependencies.yml` → 生成 `requirements.core.lock`（带 `--require-hashes`、平台 wheel）。
- 按固定版本取 Node / Python / pnpm 发行包，逐项 sha256 校验，缓存到 `~/.cache/dasep-runtime/`（CI 可复用；`--offline` 用预置物料目录，保证断网可构建）。
- 在临时目录建 venv → 只装 `bundle: core` 的 Python 包（playwright **不**执行 `install chromium`）→ 收集实际装到的发行版版本写进 `pythonPackages`。
- 生成 `runtime.json`：`{ desktopVersion, platform, arch, payloadDigest, components, pythonPackages }`（字段名对齐 vendor，便于以后直接挂 `tool-workspace-dependencies`）。
- 产出 `.build/runtime-payload/resources/`（**不入 git**），并生成 `bundle.manifest.json`。
- `--verify`：在清空 PATH 的隔离环境里跑一遍所有 `probe`，确保 payload 不依赖系统 Python/Node。

### 阶段 B · 打包期进包

`dasep-desktop/src-tauri/tauri.conf.json`:

```json
{
  "build": { "beforeBuildCommand": "node ../scripts/package-desktop.mjs" },
  "bundle": {
    "resources": { "../../.build/runtime-payload/resources/": "" }
  }
}
```

> **为什么用 map 而不是 glob 数组**：Tauri v2 的 `config.schema.json` 明确写了
> 「map + glob 时原始目录结构不保留，全部打平到目标目录」；实测 `cargo check`
> 还会在**编译期**就校验 resources 路径存在（`resource path ... doesn't exist`）。
> 所以：① 只映射一个目录到 `""`，保住 `dasep-modules/` / `config/` / `host/` 层级；
> ② `prepare-runtime.mjs --emit` **无条件**保证 `.build/runtime-payload/resources/runtime.json`
> 存在（只写一个文件、不复制资源），dev 下壳也能编过；③ 真正收集 888 个资源只在
> `--payload` 时做。`tests/runtime-packaging.test.mjs` 断言不得出现 `**` glob。
>
> `scripts/package-desktop.mjs` 是打包唯一编排入口，按序执行：validate 真源 →
> `build-module-backends.mjs` → `build-module-frontends.mjs` → `prepare-runtime.mjs --payload`
> → `build:web` → 生成 `bundle.manifest.json`（逐文件 sha256）→ 验收断言
> （runtime.json digest 一致、`main.py` / `SKILL.md` / host 源码都在、层级没被打平）。
> 任一步失败立即中止。实测输出：`888 个静态资源、6 个技能、清单 887 项、验收通过`。

Rust 侧 `desktop/runtime.rs`（新增）：`inject_bundled_env()` 在 setup 里检查
`resourceDir/runtime.json` —— **dev 下不存在就立即返回**，不改 env、不 spawn，
避免与 `dev-all.js` 拉起的 host / DSH 抢端口；release 注入
`DASEP_RESOURCE_DIR` / `DASEP_BUNDLED_RUNTIME`（指向 resourceDir 本身，与 payload 布局一致）、
`DASEP_MODULES_ROOT` / `DASEP_HOST_ROOT` / `DASEP_ENV=production`。
`try_start_backend()` 是 **gated** 的：只有 payload 真的带了内置 node 与 DSH 入口才拉起，
否则保持「由外部启动器负责」，不静默 spawn 一个跑不起来的进程；子进程句柄放 Tauri state，
`RunEvent::Exit` 时 kill + wait 回收，不留孤儿。`cargo check` 已通过。

安装器（NSIS）不执行 pip/npm；只做文件落盘 + `bundle.manifest.json` 校验。**所有联网动作都在应用首次启动时、在用户可写目录里完成。**

### 阶段 C · 首启 bootstrap：`host/dasep-runtime-bootstrap.ts`（新增 host 插件）

- 登记进 `scripts/dev-all.js` 的 `DASEP_HOST_PLUGINS`（改 host 插件需完整重启 DSH）。
- 启动流程（**非阻塞**，与聊天首屏解耦）：
  1. 读 bundled `runtime.json` + 用户根 `runtime-status.json`；
  2. digest 相同且 ready → 零操作返回；
  3. release：把 payload 复制到 `.staging-<ts>/` → 校验清单 → 原子 rename 成 `<digest>/`（首次约 1–3 秒，进度写 status）；
  4. dev：payload 不存在 → 按声明联网建 venv / 装 core 包（设置页可开关「首次启动自动安装」，默认开，首次弹一次确认）；
  5. 逐能力跑 probe，写 `runtime-status.json`；`on-demand` 能力标记 `available-not-installed`，被首次调用时才下载。
- 挂 RPC：`dasep-runtime/status`、`dasep-runtime/install`（按 capability id）、`dasep-runtime/verify`；设置页显示每个能力的状态、版本、来源、体积与「重新安装/下载」按钮。
- 幂等与升级：digest 变化 → 新建目录，旧目录**保留**待下次回收（禁止递归删用户目录，沿用删除铁律）；用户显式 `DASEP_RUNTIME_ROOT` 时完全跳过复制。
- 失败分级：`required` 运行时缺失 → 只把对应能力置为不可用并给 UI 提示；主程序、聊天、历史渲染照常。

### 阶段 D · 运行期消费

| 文件 | 改动 |
|---|---|
| `dasep-modules/dasep-business/backend/src/openapi-forge/session.ts` | 删 `resolvePython()`，改 `resolveRuntime('python')`；`recorderCandidates()` 保留但改从 `DASEP_RESOURCE_DIR` 起算 |
| `dasep-modules/video-hub/backend/src/sidecar.ts` | 删 `pythonExecutable()`，同上；`VIDEO_HUB_PYTHON` 收敛为 `DASEP_PYTHON_EXECUTABLE` |
| `dasep-desktop/host/dasep-module-skills.ts` | 技能根：`DASEP_RESOURCE_DIR` 优先，源码树兜底（dev） |
| `dasep-desktop/host/dasep-skill-pack.ts` | 复用 `DASEP_ASSETS_DIR` 语义，指向 resourceDir |
| `scripts/build-module-backends.mjs#copyStaticAssets()` | 并入阶段 A 的 `resources` 收集，避免两份白名单漂移 |
| `scripts/dev-all.js#main()` | 在 1094 行 `build-module-backends` 之后、1115 行 `ensureRuntimeConfig()` 之前插 `prepareDeps()`（dev 模式） |
| 所有报错文案 | 统一输出 `resolveCapability()` 的 `hint`，不再各自写 `pip install` |

---

## 7. 体积与分组策略

| 组 | 内容 | 进主包 | 估算（win-x64） |
|---|---|---|---|
| core runtimes | node + pnpm + python 3.12 | ✅ | 60–90 MB（NSIS 压缩后约 40–60 MB） |
| core packages | playwright（含 driver，不装浏览器） | ✅ | 40–50 MB |
| 资源 | 模块树、skills、config、host、skill-pack | ✅ | < 10 MB |
| on-demand | cv2 / numpy / Pillow / av / rapidocr / paddleocr / faster-whisper | ❌ | 200–400 MB |
| models | whisper / OCR 权重 | ❌ | 100 MB–1 GB |
| browser | Chrome/Edge | ❌ | 0（复用系统） |
| 用户数据 | profile、登录态、语料 | ❌ | 运行时生成 |

主包增量目标 **≤ 120 MB**。`on-demand` 下载到 `~/.dasep/runtime/<...>/capabilities/<id>/`，带 sha256、断点续传、失败重试与「离线导入包」入口（企业内网可预置）。

---

## 8. 验收标准（全部做成 CI 守卫）

1. **干净机**：无 Python / Node / pnpm / Chrome（仅 Edge）的虚拟机装完 exe，断网，首次启动 → `dasep-runtime/status` 全部 `ready`，`openapi_probe_source` + `openapi_record_start` 能跑通 `health.playwright=true`。
2. **不依赖系统**：`PATH` 清空后 `--verify` 全绿（阶段 A 的隔离 probe）。
3. **幂等**：第二次启动零网络请求、零复制；改一个包版本 → 只重建新 digest 目录，旧目录保留。
4. **解析器唯一**：静态扫描守卫断言 `dasep-modules/**` 里不再出现 `spawn(python`、`python3`、`VIDEO_HUB_PYTHON`、`pip install` 字面量（测试与文档除外）。
5. **清单一致**：`bundle.manifest.json` 与安装包实际文件逐项 sha256 比对；技能 `SKILL.md` 全部能在 `resourceDir` 下找到。
6. **降级**：拔网 + 删掉 core payload 时，主程序可启动、历史可渲染、录制能力给明确「安装依赖」入口而不是崩溃。
7. **真源位置**：`runtime-dependencies.yml` 必须在仓库根目录，`config/` 下不得出现同名文件（防回归，见 §3）。
8. 保留既有守卫：`tests/openapi-forge-tool-contract.test.mjs`、`tests/openapi-forge-recorder-path.test.mjs` 继续通过。

---

## 9. 风险与取舍

- **Python 版本钉 3.12**：3.13 下 paddle / onnxruntime wheel 常滞后；`main.py` 只用 3.9+ 语法，兼容无压力。
- **平台矩阵**：先只做 `win32-x64`，`runtime.json` 的 platform/arch 不匹配直接拒绝（对齐 vendor）；mac/linux 后续加构建目标。
- **许可证**：随包分发 Python / Node / pnpm / 各 wheel 需生成 `THIRD_PARTY_NOTICES.txt`，由阶段 A 从 lock 自动生成。
- **只读安装目录**：这是必须「复制而非原地使用」的根本原因，别为了省 1 次复制把 venv 放 `Program Files`。
- **签名**：内置 node/python.exe 需随主 exe 一起签名，否则企业策略可能拦截；阶段 B 打包后加一步签名校验。
- **不复用 vendor 插件**：当前 dasep profile 未挂 `tool-workspace-dependencies`，且它是 Electron 打包链。自有侧实现同契约的轻量 resolver，等以后要挂该插件时只需提供同格式 payload，不用返工。
- **config.yml 新键**：若把「首次启动自动安装」做成设置项，必须登记 `DESKTOP_CONFIG_SCHEMA` + `DesktopConfig`（未知 key 整体拒绝），并完整重启 DSH。

---

## 10. 分阶段实施计划

| 阶段 | 交付 | 前置 |
|---|---|---|
| **P0 立真源** | 根目录 `runtime-dependencies.yml` + `dasep-common/src/runtime/`（`@dasep-ai/common/runtime`）+ manifest 校验守卫 + 真编 dist | 无 |
| **P1 收敛消费端** | 两个 sidecar 改用统一解析器、报错文案统一、`dir-names.ts` 加 `runtime` | P0；改模块后端要真编 dist + 重启 DSH |
| **P2 本地自举** | `prepare-runtime.mjs`（dev 分支）+ `host/dasep-runtime-bootstrap.ts` + `dev-all.js` 插桩 + 设置页状态 | P0/P1；本机可完整验证「删掉系统 playwright 也能自动装好」 |
| **P3 安装形态** | `tauri.conf.json#bundle.resources`、`beforeBuildCommand`、Rust `start_backend` + env 注入、NSIS 校验、干净机验收 | P2；这是把「目前只有一个 exe」补成完整产品的关键一步 |

> P0–P2 与现有开发形态完全兼容，随时可上；**P3 之前不要向用户承诺「装完即用」**。

### 版本真源（2026-11-15 用户纠正）

`node` / `pnpm` 的版本必须锚定 vendor，不能填本机版本：

| 项 | 真源 | 值 | 曾误写 |
|---|---|---|---|
| node | `vendor/deepseek-harness/package.json#engines.node` | `>=24.9.0` | 本机 managed node `22.22.2` |
| pnpm | `vendor/deepseek-harness/package.json#packageManager` | `11.28.5` | 本机全局 pnpm `11.7.0` |
| python | dasep 自有选择（wheel 兼容性） | `3.12.x` | — |

- vendor `devDependencies.pnpm` 与 `pnpm-workspace.yaml` 也 pin `11.28.5`；DSH profile 的 `packageManager` 由 `scripts/dsh-profile-pnpm.mjs#readDshPnpmVersion()` 跟随 vendor 写入（本机全局 pnpm 版本不一致靠 `packageManager` 自动切版本解决）。
- `scripts/dev-all.js#ensureNodeEngine()` 的 `REQUIRED_NODE = { major: 24, minor: 9 }` 与 `engines.node` 同源，守卫会比对。
- 低于 24.9.0 时 DSH **不报错但静默挂死**：带异步 `Service.init` 的服务永久停在 LOADING（`WorkspaceRegistry` → `SessionController` 全 PENDING），前端表现为会话/模型/工作空间全空，极易误判成数据损坏。
- 真源里 `source` 字段是**机器可校验的锚点**：`validateManifest()` 要求 node/pnpm 必须声明且指向 `vendor/deepseek-harness/`，守卫测试再逐项读值比对。

### 实测记录（2026-11-15，win32-x64）

| 项 | 结果 |
|---|---|
| `prepare-runtime.mjs --emit` | digest `b073a20cbe20cdf2`，`~/.dasep/runtime/runtime.json` + `runtime-status.json`，缺 0 项 |
| `--emit --install` 首次 | 建 venv → `pip install playwright==1.55.0` → 按 `postInstall:none` 跳过 chromium 下载，约 2m39s（主要在网络） |
| 二次 `--install` | 「core 能力已就绪，跳过安装」，零联网，幂等 |
| 解析器切换 | `python source=system` → 安装后 `source=user`（`~/.dasep/runtime/win32-x64/<digest>/dependencies/python/Scripts/python.exe`），`browser-capture=ready` |
| 打包编排 `--skip-web` | 888 个静态资源、6 个 `SKILL.md`、`bundle.manifest.json` 887 项、层级验收通过 |
| 守卫 | `tests/runtime-dependencies.test.mjs` + `tests/runtime-packaging.test.mjs` + 两组 forge 既有守卫：**28/28 通过** |
| 类型/Rust | common tsc 0 错；host 插件 tsc 0 错；5 个模块后端真编通过；`cargo check` 零警告 |
| 未做 | 干净机断网装 exe 验收、`tauri build` 真实产物、内置 node/python 发行包物料下载、签名与 THIRD_PARTY_NOTICES |

**实施中修掉的 4 个真实问题**（都已加守卫防回归）：
1. `playwright` Python 包没有 `__version__` 属性 → probe 改 `importlib.metadata.version`；
2. `manifestDigest` 曾对整个清单取哈希，改一行 probe/注释就换目录、白装一次 venv → 收敛为 `digestInput()`（只含影响安装结果的字段）；
3. Tauri 在**编译期**校验 `resources` 路径存在 → `--emit` 无条件保证 payload 目录有 `runtime.json`；
4. `collectResources` 白名单漏 `.ts` → host 插件是 `.ts` 源码，release 会找不到（现含 `.ts/.tsx/.svg/.png`）。

---

## 11. P4：内置运行时物料与离线装配（2026-11-15）

### 11.1 为什么必须补这一层

P3 的 payload 只有 **888 个静态资源**：模块树、技能 `SKILL.md`、`host/*.ts`、`config/`、`runtime.json`。
`dependencies/` 完全不存在，于是 release 干净机上：

- `resolveRuntime('node')` 找不到 `dependencies/node/node.exe` → Rust `try_start_backend()` 永远跳过；
- `resolveRuntime('python')` 找不到随包解释器，且 `policy.allowSystemFallback=dev-only` 禁止回落 → `browser-capture=missing`；
- `installCore()` 会去 `systemPython()` 建 venv + **联网 pip**（企业禁网环境直接失败）。

即 P3 只解决了「资源找得到」，没解决「解释器与库找得到」。P4 补的正是后者。

### 11.2 两个真源，职责分离（都在仓库根目录）

| 文件 | 回答 | 谁消费 |
|---|---|---|
| `runtime-dependencies.yml` | **要什么**：运行时版本约束、能力分级、包版本、probe | `@dasep-ai/common/runtime`、`prepare-runtime.mjs` |
| `runtime-artifacts.lock.json` | **从哪拿**：下载 URL/镜像、sha256、size、装配布局 | `scripts/fetch-runtime-artifacts.mjs` |

两者都不进 `config/`（那会被 `ensureRuntimeConfig()` 全量播种到 `~/.dasep/config/`）。版本一致性由
`tests/runtime-artifacts.test.mjs` 逐项比对：内置 Node 必须满足 vendor `engines.node`、pnpm 必须等于
`packageManager`、内置 Python 必须是 3.12.x 且 greenlet wheel 必须是 `cp312`、playwright wheel 版本必须等于
`capabilities.browser-capture` 的声明。

### 11.3 离线装配：不用 pip、不用 venv、不联网

关键决策：Python 采用 **3.12.10 embeddable 发行包**，wheel **直接解压**进它的 `Lib/site-packages`，
而不是在用户机器上跑 `pip install`。理由：

1. embed 版**没有 pip / ensurepip / venv**，任何 `-m pip` 方案都要先联网装 pip；
2. wheel 本身就是 zip，`bsdtar -xf x.whl -C site-packages` 即可完成安装，纯本地、确定性；
3. 传递依赖（`greenlet` / `pyee` / `typing_extensions`）一并解压，无解析、无版本求解、无网络；
4. `importlib.metadata.version('playwright')` 依赖的 `*.dist-info` 也在 wheel 里，probe 直接通过。

⚠️ embed 版默认的 `python312._pth` 只有 `python312.zip` + `.`，且注释掉 `import site`，
**不开 site 的话 wheel 解了也 import 不到**。`postExtract=enable-site-packages` 把 `_pth` 改写成：

```
python312.zip
.
Lib\site-packages
import site
```

物料锁里 `python` 必须排在 4 个 wheel **之前**（装配顺序即数组顺序），否则解压目标目录还不存在。

### 11.4 payload 布局与 resolver 对齐

```
$RESOURCES/
  runtime.json
  artifacts.manifest.json          # 7 项物料 sha256 + 离线 probe 结果
  bundle.manifest.json             # 全量文件逐项 sha256（含内置二进制）
  dependencies/
    node/node.exe                  # 90 MB，只取 node.exe + LICENSE
    python/python.exe              # 3.12.10 embed
    python/python312._pth          # 已打开 site-packages
    python/Lib/site-packages/      # playwright + greenlet + pyee + typing_extensions
    pnpm/bin/pnpm.cjs              # 由内置 node 执行
  dasep-modules/  config/  host/  skills/  assets/
```

`resolveRuntime` 的候选路径（`runtimeExecutableCandidates`）与 `runtimePackagesDir` 正好命中这套布局，
无需改解析器。首启 `copyBundledPayload()` 把 `dependencies/` 复制到
`~/.dasep/runtime/<slot>/<digest>/`（Program Files 只读）。

### 11.5 修掉的 3 个真实隐患

1. **`installCore` 硬编码 `dev: true`** → release 下放行系统解释器回落，把「干净机缺依赖」误判成
   ready（假成功）。改为 `dev: isDev()`，且 `systemPython()` 在 release 直接返回 `null`，明确报错
   「缺少随包内置 Python，禁止回落系统解释器或联网 pip」。
2. **bootstrap 幂等只看 `dependencies/` 目录存在** → dev 装过 venv 的机器、或旧版 payload 会留下这个
   目录，但 `manifestDigest` 没变（物料不进 `digestInput`，改物料不该白装 venv），旧判断直接跳过复制，
   干净机拿不到内置解释器。改为按 `node/node.exe` / `python/python.exe` / `pnpm/bin/pnpm.cjs`
   三个关键文件判齐备；缺则 **增量补齐**（`cpSync(force:true)` 覆盖同名，绝不递归删旧目录）。
3. **镜像不能降低校验强度**：`cdn.npmmirror.com` 只用于加速下载，sha256 永远以 lock 为准（Node 校验值
   锚定官方 `SHASUMS256.txt`）。实测官方源 5 分钟只下到 19 MB，镜像 38 秒下完且 sha256 与官方一致。
   下载到 302 HTML 会被 size + sha256 双重拦下。

### 11.6 实测记录（2026-11-15，win32-x64）

| 项 | 结果 |
|---|---|
| 物料下载 | 7 项全命中：Node `24.22.3`（37 MB）、Python embed `3.12.10`（11 MB）、pnpm `11.28.5`（5.5 MB）、4 个 wheel（35.9 MB） |
| sha256 校验 | 7/7 匹配；Node 与官方 `SHASUMS256.txt` 的 `e612af99…` 一致，镜像未改变内容 |
| 离线装配 | `dependencies/` 齐备，内置 python 跑 `importlib.metadata.version('playwright')` → `1.55.0` |
| 录制 health | 装配后的内置 python 跑 `recorder/main.py health` → `playwright: true`、`python: 3.12.10`、复用系统 Chrome |
| pnpm | 内置 `node.exe` 执行 `bin/pnpm.cjs` → `11.28.5` |
| 打包编排 `--offline --skip-web` | payload **1907 文件**（原 888 + 内置运行时）、6 个 `SKILL.md`、`bundle.manifest.json` 全量收录，验收通过 |
| `verify-clean-machine.mjs` | **14/14 通过**，含隔离 PATH 后系统 python 不可达、`bundle.manifest.json` 1907 文件逐项 sha256 匹配 |
| 守卫 | `tests/runtime-artifacts.test.mjs` 12/12；既有 28/28 全绿 → 合计 **40/40** |
| 体积 | `dependencies/` 解压后 **230 MB**（node.exe 90 MB + playwright driver 内的 node.exe 82 MB + embed 11 MB + 其余），**超过 §7 的 ≤120 MB 目标**，见下方取舍 |

**体积取舍**：两个 `node.exe` 分别属于 DSH 运行时与 playwright driver，删任一个都会破坏对应链路；
压缩后的安装包增量会显著低于 230 MB（zip/tar 对二进制约 40–50%）。若需压回 120 MB，可选：
① 让 playwright driver 复用内置 node（需改 `driver` 启动逻辑，风险高）；
② 把 `on-demand` 能力拆成首次使用下载；
③ 用 7z/LZMA 自解压替代 NSIS 默认压缩。**尚未实施**，不承诺当前主包达标。

### 11.7 仍未打通（别承诺「装完即用」）

- **DSH 独立启动**：payload 里没有 `dsh/bin/dsh.mjs`（vendor CLI 的 `apps/cli/lib/bin.js` 依赖整套
  vendor `node_modules` 与运行时生成的 profile），Rust `try_start_backend()` 继续保持 gated，
  不会静默 spawn 一个跑不起来的进程。真正让 exe 自带 DSH 需要单独的分发阶段。
- **真实虚拟机验收**：`verify-clean-machine.mjs` 验的是构建产物（隔离 PATH 模拟干净机），不是
  「装完 exe、断网、首次启动」的全链路。这项必须在无 Python/Node/Chrome 的 VM 上人工跑。
- **签名 / `THIRD_PARTY_NOTICES.txt`**：内置 `node.exe` / `python.exe` 需随主 exe 一起签名，并按
  lock 里的 `license` 字段生成许可证清单。两项都未做。
- **`config/` 播种**：release 下 `ensureRuntimeConfig()` 由 `dev-all.js` 驱动，不会执行；payload 的
  `config/` 是否落到 `~/.dasep/config/` 尚未在真机验证。

### 11.8 干净机验收脚本

```bash
# 构建产物自检（隔离 PATH，模拟无系统解释器）
node scripts/verify-clean-machine.mjs

# 装完 exe 后，指向安装目录的 resources
node scripts/verify-clean-machine.mjs --resource-dir "C:\Program Files\dasep\resources"

# CI 机器可读
node scripts/verify-clean-machine.mjs --json
```

脚本逐项检查：`runtime.json` / `artifacts.manifest.json`、`bundle.manifest.json` 全量 sha256、
内置 python/node/pnpm 版本（用绝对路径执行）、隔离后系统 python 不可达、playwright probe 与
imports、`postInstall=none` 未夹带 chromium、录制 sidecar `health.playwright=true`、6 个技能与
模块树层级。任何一项失败返回非零退出码。

