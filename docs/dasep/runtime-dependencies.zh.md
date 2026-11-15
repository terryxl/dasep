# dasep 运行时依赖统一管理（最终落地方案）

> 状态：**方案已定，待实施**。适用范围：所有非 Node 语言的运行时/库、原生二进制、模型、技能资源，以及 DSH 主运行时本身。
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
| 模块/技能资源 | `dasep-modules.yml` + 各 `plugin.manifest.yml`（已有 `backend.sidecar.runtime: python` 声明，video-hub）；技能全是 `.md`，`skill-pack.json` 由 `build-skill-pack.js` 构建期生成 | 声明格式不统一、资源收集散落在 3 个脚本 |
| 已有可复用范式 | `dev-all.js#ensureRuntimeConfig()`（config 播种/深合并）、`build-module-backends.mjs#copyStaticAssets()`（静态资源同步进 dist）、`dasep-skill-pack.ts` 的 `DASEP_ASSETS_DIR` 覆盖、`video-hub/plugin.manifest.yml#backend.sidecar` | 都是「单点方案」，缺统一编排 |
| vendor 参考 | `apps/desktop/scripts/prepare-runtime.ts` 生成 `runtime.json` + `dependencies/`；`packages/skill/tool-workspace-dependencies` 用 `source`（随包 payload）+ `root`（首次复制到 Harness home）、`payloadDigest`、`pythonPackages` 版本表、`load_workspace_dependencies` 返回绝对路径 | dasep profile **未挂载**该插件，且 Tauri 没有对应打包流程 → 需要自有侧实现同契约的轻量版 |

---

## 2. 设计原则

1. **单一真源**：一份 `config/runtime-dependencies.yml` 声明全部依赖；模块 manifest 只引用能力 id，不复制版本。
2. **一份解析器**：所有 sidecar / 技能脚本只认 `resolveRuntime()`，禁止再出现 `resolvePython()` / `pythonExecutable()` 这类私有实现。
3. **构建期固化、安装期复制、运行期只读**：版本锁 + 哈希在构建期算好，安装期只做复制与校验，运行期不改依赖。
4. **不污染用户机器**：不改 PATH、不装全局 Python、不写系统目录；全部落 `~/.dasep/runtime/`。
5. **失败隔离与不阻塞首屏**：依赖没就绪只禁对应能力并给结构化提示，不阻断聊天首屏（沿用 `session/projections` 非关键路径的既有结论）。
6. **可降级但不可静默**：`allowSystemFallback` 仅 dev 允许，release 一律禁止回落到系统解释器。

---

## 3. 单一真源：`config/runtime-dependencies.yml`

放在仓库 `config/`（与 `app.json`、`permission-matrix.json` 同层，已有 `ensureRuntimeConfig()` 播种机制）。示例覆盖当前真实依赖：

```yaml
version: 1

# 运行时本体（DSH 是 Node 程序，安装包必须自带 Node/pnpm）
runtimes:
  node:   { version: "22.22.2", required: true,  bundle: core, probe: ["node", "--version"] }
  pnpm:   { version: "11.x",    required: true,  bundle: core, needsRuntime: node }
  python: { version: "3.12.x",  required: true,  bundle: core,
            # 3.12 而非 3.13：paddle/onnxruntime 等 wheel 对 3.13 常滞后
            win: "python-build-standalone | embeddable", probe: ["python", "--version"] }

# 能力组：模块按 id 引用，不各自写版本
capabilities:
  browser-capture:
    owners: [dasep-business/openapi-forge, video-hub]
    bundle: core                      # 进主包
    pythonPackages:
      - { name: playwright, version: "1.55.0", postInstall: none }  # 不跑 install chromium
    probe: { command: ["python", "-c", "import playwright;print(playwright.__version__)"], expect: "1.55.0" }
  vision-ocr:
    owners: [video-hub/helper]
    bundle: on-demand                 # 首次用到时下载
    pythonPackages: [cv2, numpy, Pillow, av, rapidocr_onnxruntime, paddleocr]
    probe: { command: ["python", "-c", "import cv2,numpy,PIL"] }
  asr:
    owners: [video-hub/helper]
    bundle: on-demand
    pythonPackages: [faster-whisper]
    models:
      - { id: whisper-small, sha256: "<pin>", url: "<internal-or-official-mirror>" }
  browser:
    owners: [dasep-business/openapi-forge, video-hub/helper]
    bundle: never                     # 复用系统 Chrome/Edge（既有决策，不改）
    probe: { command: ["python", "-c", "import helper.browser;print(helper.browser.find_browser() or '')"] }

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
   ├─ config/                        # 模板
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

新增 `dasep-common/src/runtime/resolve.ts`（零 runtime 依赖，common 层；host 与模块后端都通过相对 dist 引用）：

```ts
export interface RuntimeResolution {
  kind: 'node' | 'pnpm' | 'python'
  executable: string
  packagesDir?: string
  source: 'override' | 'user' | 'bundle' | 'system'
  digest?: string
  ready: boolean
  missing?: string[]
  hint?: string            // 给 UI 的可执行指引
}
export function resolveRuntime(kind: RuntimeKind, opts?: { allowSystemFallback?: boolean }): RuntimeResolution
export function resolveCapability(id: string): { ready: boolean; missing: string[]; hint?: string }
```

**解析顺序（固定，不许各模块另写）**：
1. `DASEP_<KIND>_EXECUTABLE` 显式覆盖（排障 / 企业自带运行时）；
2. `DASEP_RUNTIME_ROOT` 或 `~/.dasep/runtime/<platform>-<arch>/<digest>/`，且 `runtime-status.json` 标记 ready；
3. `DASEP_BUNDLED_RUNTIME`（壳注入的 `resourceDir/runtime`）——只读容器可直接原地用，桌面版必须复制后用；
4. 系统 PATH：**仅当 dev 且声明 `allowSystemFallback`，且通过 probe**；release 直接判失败；
5. 全失败 → `ready:false` + 结构化 `missing`/`hint`，由调用方转成 `ok:false` 信封，不再出现「请手动 pip install」这类散落文案。

`resolveCapability()` 在 `resolveRuntime('python')` 之上再跑该能力的 `probe`（结果带 TTL 缓存），缺包时给「安装依赖」按钮的目标能力 id。

---

## 6. 四个阶段（实施顺序即依赖顺序）

### 阶段 A · 构建期固化：`scripts/prepare-runtime.mjs`（新增）

```
node scripts/prepare-runtime.mjs --target win32-x64 [--offline] [--verify]
```
- 读 `config/runtime-dependencies.yml` → 生成 `requirements.core.lock`（带 `--require-hashes`、平台 wheel）。
- 按固定版本取 Node / Python / pnpm 发行包，逐项 sha256 校验，缓存到 `~/.cache/dasep-runtime/`（CI 可复用；`--offline` 用预置物料目录，保证断网可构建）。
- 在临时目录建 venv → 只装 `bundle: core` 的 Python 包（playwright **不**执行 `install chromium`）→ 收集实际装到的发行版版本写进 `pythonPackages`。
- 生成 `runtime.json`：`{ desktopVersion, platform, arch, payloadDigest, components, pythonPackages }`（字段名对齐 vendor，便于以后直接挂 `tool-workspace-dependencies`）。
- 产出 `.build/runtime-payload/resources/`（**不入 git**），并生成 `bundle.manifest.json`。
- `--verify`：在清空 PATH 的隔离环境里跑一遍所有 `probe`，确保 payload 不依赖系统 Python/Node。

### 阶段 B · 打包期进包

`dasep-desktop/src-tauri/tauri.conf.json`：

```json
"build": {
  "beforeBuildCommand": "node ../scripts/package-desktop.mjs"
},
"bundle": {
  "resources": [
    "../../.build/runtime-payload/resources/**/*",
    "../../dasep-modules/**/*",
    "../../config/**/*",
    "../../host/**/*",
    "../../dasep-desktop/assets/skill-pack.json"
  ]
}
```
> `scripts/package-desktop.mjs`（新增）是打包唯一编排入口，按序执行 `build:modules` → `prepare-runtime.mjs --target <platform>-<arch>` → `build:web` → 生成 `bundle.manifest.json`，任一步失败立即中止（避免「编译成功但资源没进包」）。具体 glob/映射形式以 `tauri build` 后 `target/release/resources/` 的真实布局为准，验收脚本必须断言目录层级（避免被打平）。

Rust 侧补回 `start_backend`（`docs/dasep/config.zh.md` 写过但当前代码已没有）：release 用**内置 node** 拉起 DSH，并注入
`DASEP_RESOURCE_DIR=<resourceDir>`、`DASEP_BUNDLED_RUNTIME=<resourceDir>/runtime`、`DSH_HOME=~/.dasep/dsh`；dev 继续由 `dev-all.js` 拉起（不注入 bundled 路径，走系统 fallback）。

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
7. 保留既有守卫：`tests/openapi-forge-tool-contract.test.mjs`、`tests/openapi-forge-recorder-path.test.mjs` 继续通过。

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
| **P0 立真源** | `config/runtime-dependencies.yml` + `dasep-common/src/runtime/resolve.ts` + manifest 校验守卫 | 无；可先只覆盖 `browser-capture` |
| **P1 收敛消费端** | 两个 sidecar 改用统一解析器、报错文案统一、`dir-names.ts` 加 `runtime` | P0；改模块后端要真编 dist + 重启 DSH |
| **P2 本地自举** | `prepare-runtime.mjs`（dev 分支）+ `host/dasep-runtime-bootstrap.ts` + `dev-all.js` 插桩 + 设置页状态 | P0/P1；本机可完整验证「删掉系统 playwright 也能自动装好」 |
| **P3 安装形态** | `tauri.conf.json#bundle.resources`、`beforeBuildCommand`、Rust `start_backend` + env 注入、NSIS 校验、干净机验收 | P2；这是把「目前只有一个 exe」补成完整产品的关键一步 |

> P0–P2 与现有开发形态完全兼容，随时可上；**P3 之前不要向用户承诺「装完即用」**。
