# DASEP 本地编译运行调试
> 前置依赖：Node.js >=20.x、pnpm，`npm install -g pnpm`

## 快速开始（Quick Start）

### 1. 首次安装（唯一入口，执行目录：仓库根）

```bash
# 【执行目录：E:\Project\dasep】——pnpm workspace 的唯一安装入口
pnpm install
```

> ⚠️ 各包的 `node_modules` 全是 workspace link/junction（指向根 store），
> **禁止在子包目录单独 `pnpm install`**——会重建局部 store 弄乱依赖解析（本项目实测的坑）。
> `vendor/deepseek-harness`（DSH 上游）存在 lefthook git 钩子 postinstall 报错；
> 若需要单独装 DSH 依赖，用 `pnpm install --ignore-scripts`（见下文 §1）。
> 桌面壳还需 Rust 工具链 + MSVC 链接器（本机 2026-10 已装好；全新机器见 §5）。

### 2. 启动桌面（二选一）

**一键启动全套开发环境（推荐）**——dasep 宿主 + DSH 托管进程（带进程守卫）+ 桌面壳：

```bash
# 【执行目录：E:\Project\dasep】仓库根
pnpm dev:all
```

**只启动桌面壳**（Vite + Rust 窗口，不拉起 DSH / host）：

```powershell
# 【执行目录：E:\Project\dasep\dasep-desktop】
cd dasep-desktop
pnpm dev
```

> 详细说明：dev:all 的启动顺序 / 进程守卫 / 日志位置见 §5.2；DSH 托管调试见 §5.1。

## 前置说明
- `vendor/deepseek-harness`：DSH上游内核
- `dasep-plugins/`：自定义cordis插件
- `scripts/build-plugins.js`：跨平台插件编译脚本
- `tsconfig.base.json`：项目全局TS基础配置
- `dasep.patch.yml`：DSH patch配置文件
- `dasep-saas/`：业务后端
> Windows提示：patch配置遇到相对路径异常，请改用**绝对路径**。
> ⚠️注意：`vendor/deepseek‑harness`存在lefthook git钩子postinstall报错；安装DSH依赖建议使用 `pnpm install --ignore‑scripts` 跳过钩子脚本。

## 本地编译&调试步骤
### 1. 编译 DSH 上游内核
```bash
cd vendor/deepseek-harness
pnpm install --ignore-scripts
pnpm run build
```
>【可选校验原生内核，不加载DASEP插件】
```bash
# web网页
pnpm dsh web
# 访问 [http://127.0.0.1:3080](http://127.0.0.1:3080)，验证完成后关闭进程
# 命令行cli（可选）
pnpm dsh cli
```

### 2. 编译自定义插件
> 修改插件源码后**必须重新编译并重启DSH进程；浏览器刷新不会重载node层插件**
> 项目根目录执行：

Mac / Linux
```bash
node ./scripts/build-plugins.js
```
Windows PowerShell / CMD
```powershell
node scripts\build-plugins.js
```
> 根package.json已经封装脚本，也可以统一使用：
```bash
# 编译全部插件
pnpm build:plugins
# 完整构建：DSH内核 + 全部插件
pnpm build
```

### 3. DSH加载插件启动网页调试
Mac / Linux
```bash
cd vendor/deepseek-harness
pnpm dsh web --patch ../../dasep.patch.yml
```
Windows PowerShell（使用绝对路径）
```powershell
cd vendor\deepseek-harness
pnpm dsh web --patch C:\your-project-root\DASEP\dasep.patch.yml
```
>浏览器访问：[http://127.0.0.1:3080](http://127.0.0.1:3080)
>CLI终端调试模式（适合排错）
```bash
# Mac / Linux
pnpm dsh cli --patch ../../dasep.patch.yml
# Windows
pnpm dsh cli --patch C:\your-project-root\DASEP\dasep.patch.yml
```

### 4. 启动SAAS业务后端
```bash
cd saas
cp .env.template .env
```
修改`.env`配置数据库、端口、服务通信token，启动saas服务。
>插件配置项：
- `dasep_base_url`：后端地址，例如 `[http://127.0.0.1:8080](http://127.0.0.1:8080)`
- `dasep_service_token`：插件与后端通信token
>配置在DSH网页插件设置界面填写，修改配置后重启DSH生效。

### 5. Tauri 桌面客户端（dasep-desktop）【可选，开发后期使用】
> 优先用 web 调试插件逻辑，再调试桌面外壳。完整说明见 [dasep-desktop/README.md](dasep-desktop/README.md)。

**一键安装（首次，前端与 Rust 分开装）**

前端依赖（执行目录：`dasep-desktop`）：

```powershell
cd dasep-desktop
pnpm install
```

Rust 工具链 + MSVC 链接器（执行目录：任意，装完重启终端）：

```powershell
# ① rustup（含 stable-msvc 工具链）
winget install --id Rustlang.Rustup -e --accept-source-agreements --accept-package-agreements
# ② Visual Studio Build Tools 的 C++ 桌面工作负载（链接器必需，约 2~6GB）
winget install --id Microsoft.VisualStudio.2022.BuildTools -e --accept-source-agreements --accept-package-agreements --override "--quiet --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
# ③ 验证
cargo --version
```

> ⚠️ rustup 若报 `could not create link ... (os error 183)`（符号链接被环境拦截），改用官方 MSI：
> `https://static.rust-lang.org/dist/rust-1.99.0-x86_64-pc-windows-msvc.msi` 双击安装。
> WebView2 运行时 Win10/11 自带，无需安装。
>
> ✅ 当前开发机状态（2026‑10）：Rust 已装好（MSI 1.99.0，系统 PATH 已含
> `C:\Program Files\Rust stable MSVC 1.99\bin`，新开终端生效）；Visual Studio
> Build Tools 2022（MSVC + Windows SDK）也已装好，`pnpm dev` 已实测可完整运行。

**开发运行**

```powershell
# 【执行目录：仓库根 E:\Project\dasep】进入桌面项目
cd dasep-desktop
pnpm dev            # 开发模式：自动启动 Vite(:1420) + 编译 Rust 并弹出桌面窗口
```

只预览前端（无需 Rust）：

```powershell
# 【执行目录：dasep-desktop】从仓库根进入
cd dasep-desktop
pnpm dev:web        # 浏览器访问 http://localhost:1420
```

打包安装程序：

```powershell
# 【执行目录：dasep-desktop】从仓库根进入
cd dasep-desktop
pnpm build          # = pnpm build:web && tauri build，产物在 src-tauri/target/release/bundle/
```

### 5.1 DSH 托管调试（当前主线：设置模型功能）

> 页面由 DSH webserver 自己托管（同源，`dasep-desktop/dist`），DSH 源码一行不动。
> 实现与调用范式详解见 [`docs/dasep/ui-impl.zh.md`](docs/dasep/ui-impl.zh.md)。

**DSH 数据目录约定**：统一收进 `C:\Users\<user>\.dasep\dsh`（环境变量 `DSH_HOME` 注入；
Tauri 壳在 `src-tauri/src/main.rs` 的 `start_backend` 注入尚未落地，当前用环境变量临时注入）。

**首次初始化 profile（执行目录：`vendor/deepseek-harness`，装完 DSH 依赖后执行一次）**：

```powershell
# 【执行目录：vendor/deepseek-harness】
$env:DSH_HOME = "$HOME\.dasep\dsh"
pnpm dsh --profile dasep version-exemptions   # 初始化 profiles\dasep（bundles=['@deepseek-ai/dsh-base']），不跑 pnpm
```

**一键启动 DSH 托管（执行目录：`dasep-desktop`）**：

```powershell
# 【执行目录：dasep-desktop】= pnpm build:web 后启动 DSH 并托管 dist
pnpm dsh:host
```

手动启动（与上面等价，适合调试）：

```powershell
# 【执行目录：vendor/deepseek-harness】
$env:DSH_HOME = "$HOME\.dasep\dsh"
pnpm dsh --profile dasep --patch E:/Project/dasep/dasep-desktop/host/dasep-frontend.patch.yml
```

启动后从 DSH 进程日志取 URL：`dasep-frontend: http://127.0.0.1:18818/?token=<每次随机>`（端口由
dev-all 首选 18818，被占用会顺延；以 `~/.dasep/dsh/last-url.txt` 为准）。
浏览器打开该 URL 即自动完成 token→cookie 交换并落地我们的首页（首页即「设置模型」）。

**验证（DSH 就绪后）**：

- 浏览器打开上面的 URL（首页即「设置模型」+「日志压缩上传」）；或
- Node 探针：`POST http://127.0.0.1:18818/api/dasep/logs/uploadDay`（信封格式与
  验证示例见 `docs/dasep/tools-api.zh.md` §5）；或
- 能力验证：`node scripts/verify-log-upload.mjs [日期]`、`node scripts/verify-tools-api.mjs`（工具 API 信封全链路）。

**与 DSH 调用的标准范式（后续功能照抄）**：

```
src/dsh/types.ts   镜像 DSH @Remote 数据契约（只写字段，不 import 前端）
src/dsh/rpc.ts     标准 unary RPC 传输：POST /api/<endpoint>，信封 {type, rpcId, method, payload}
src/dsh/client.ts  语义化方法：createDshClient（官方）+ createDasepClient（工具 API），对外统一 createRpcClient；集中管理端点名与 args 包装
页面（App.tsx）只依赖 client.ts，不直接拼 RPC。
```

关键线格式（与官方 `createWebConnectionRpc` 一致）：
- 端点用**斜杠**：`session/modelCatalog`（点分会被服务端拒配）；
- payload 必须 `{ "args": { <参数名>: <值> } }`，参数名 = @Remote 方法参数名（无参 → `{ "args": {} }`）；
- 响应 `{ "type":"server-response", "rpcId", "result": { ok:true, value } | { ok:false, error } }`，rpcId 必须回显一致。

> 已落地验证（2026-10-07）：`session/modelCatalog` / `session/create` / `session/selectModel`
> 全链路 200 ok；页面托管 + token→cookie 鉴权通过。

### 5.2 一键启动全套开发环境（dev:all，带进程守卫）

> 启动「左面板所有进程」：dasep 宿主（host）+ DSH 托管进程（带守卫）+ dasep-desktop 壳。
> 进程维护逻辑在 `dasep-core/src/process/ProcessGuard.ts`（仓库公共能力，桌面壳后续复用）。

**用法（执行目录：仓库根 `E:\Project\dasep`）**：

```powershell
# 【执行目录：E:\Project\dasep】
pnpm dev:all
```

启动顺序（`scripts/dev-all.js` 自动完成，无需手工操作）：
1. 构建 `dasep-common` / `dasep-storage` / `dasep-core`（增量，保证日志与守卫代码最新）；
2. `dasep-desktop build:web` 出最新前端产物（DSH 托管的就是 dist）；
3. **DSH 环境装配（幂等，每次启动前自动执行，`~/.dasep` 无需手改）**：
   - `~/.dasep/dsh/profiles/dasep` 缺失时自动创建（bundles=dsh-base）；**cordis.patch.yml 每次按
     `config/dsh-web-pkgs.json` 的 `active-packages` 自动重写**（include 行 id 取自官方
     web-app/cordis.patch.yml 的 insert 映射，与 overlay/base 保持一致）；
   - **依赖可解析层**：`config/dsh-web-pkgs.json` 的 `all-packages`（71 个 @deepseek-ai 包：
     session / workspace / api 控制器 / tools / host 服务 / agent 等候选库）全部 link 到
     `apps/cli/node_modules/@deepseek-ai`（junction 指向 packages 源码，lib 已编译）；
     不 link 则对应 include 行 import 失败 → 控制器不激活 → 端点 404（见 `docs/dasep/ui-impl.zh.md §10.7`）。
   - **新增功能流程**：把要用到的包从 `all-packages` 拷贝进 `active-packages` →
     `pnpm dev:all`（或 `node scripts/dev-all.js --ensure-dsh-env`）自动重写 profile 并生效；
   - 独立验证入口：`node scripts/dev-all.js --ensure-dsh-env`（只装配、不启动进程）；
4. 拉起 **dasep 宿主**（`node host/bin/start-host.ts`：装配 ctx 服务 + **挂载 `dasep.patch.yml` 全部 36 个 dasep 插件** + 初始化编排，UI ws 默认 `127.0.0.1:3188`）；
5. 若 `127.0.0.1:18818`（`DASEP_DSH_PORT` 可覆盖，被占用则顺延）已被 DSH 占用则跳过守护（兼容手动实例，退出时一并清理该实例），否则拉起 DSH 托管进程；
6. **等待 DSH 就绪**（首启冷启动约 20-40s：端口监听 + token 捕获写入 `~/.dasep/dsh/last-url.txt`），**就绪后才拉起桌面壳**，避免窗口打开即 `/api` 502；
7. 拉起 `dasep-desktop` 壳（`pnpm dev`：Vite + Tauri 窗口）。

进程守卫行为：
- **宿主 / DSH**：崩溃自动重启（退避 1s、上限 8/3 次），超限 `giveup` 并在日志/控制台提示；
- **桌面壳**：不自动重启（Rust 重编译代价大）；**关闭桌面窗口（或 Ctrl+C）= 整体收尾**：
  停止 host / DSH / 桌面壳全部子进程（含启动前已占用的外部 DSH 实例），清进程树后 dev-all 退出；
- **Ctrl+C / kill**：优雅停止全部子进程，Windows 下用 `taskkill /T /F` 清整棵进程树（不留残留、端口不悬挂）。

**日志统一落盘**（dasep-common/dasep-storage 日志体系，非终端散打）：

```
~/.dasep/logs/<日期>/app.log    运行日志（scope=dev-all / dev-all.dasep-host / dev-all.dasep-dsh / dev-all.dasep-desktop；宿主内部 dasep-host 与各插件 id）
~/.dasep/logs/crash.log         异常日志（同步追加）
~/.dasep/logs/current.txt       当前日志文件指针
```

- DSH 页面 URL（`dasep-frontend: http://127.0.0.1:18818/?token=...`）在控制台与日志文件里都有；
- **所有 catch 都落日志**；错误日志带 `{"error":{name,message,stack}}`（含调用栈/代码行），
  定位用日志文件即可；
- 日志规范详见 [`docs/dasep/ui-impl.zh.md`](docs/dasep/ui-impl.zh.md) §14。

### 5.3 两个 host 的区别（重要）

| | 仓库根 `host/` | `dasep-desktop/host/` |
|---|---|---|
| 角色 | **DASEP 宿主装配层**：桌面启动路径的胶水层（bootstrap 服务 + 挂载 dasep 插件 + 初始化编排） | **DSH 托管插件**：挂到 DSH webserver 的 fallback 座位，托管我们自研前端页面 |
| 入口 | `host/bin/start-host.ts`（dev:all 第 3 步拉起；未来由 Tauri 壳拉起） | `dasep-frontend.ts` + `dasep-frontend.patch.yml`（`pnpm dsh --patch` 挂载） |
| 依赖 | 可自由 import `dasep-storage` 与各插件（胶水层豁免插件约束） | cordis 插件（DSH 运行时注入 ctx） |
| 运行环境 | 独立 node 进程 | DSH 进程内 |
| 是否合并 | **不需要**：职责、运行环境完全不同；命名相似仅因都叫 host | 同左 |



## 运行时环境：dev / prod 判定（重要）

dasep 的配置读哪个目录，由**环境变量**决定，判定逻辑在
`dasep-storage/src/config/factory.ts` 的 `resolveDasEnv()` / `resolveConfigDir()`：

| 环境 | 实际读取的配置目录 | 怎么进这个环境 |
|---|---|---|
| **dev** | 仓库内 `<repo>/config` | `DASEP_ENV=dev`（推荐）或 `NODE_ENV=development` |
| **prod** | `~/.dasep/config`<br>Windows `C:\Users\<user>\.dasep\config`<br>macOS `/Users/<user>/.dasep/config/`<br>Linux `/home/<user>/.dasep/config/` | 默认（什么都不设） |

> ⚠️ **默认是 prod。** 没设环境变量就跑，会去读 `~/.dasep/config`，
> 于是「我改了仓库里的 `config/app.json` 怎么没生效」——这是最常见的一个坑。

**只认环境变量，不做「目录存在即 dev」的自动推断。** 打包后的桌面版如果误判成 dev，
会去读安装目录旁的 `config/`，那里可能是只读的、也可能是上次安装的残留，
写进去等于改用户看不到的地方。猜错的代价不对称，所以宁可默认 prod。

### doc-pipeline 扫描开关（默认关闭）

`config/app.json` 的 `docPipeline` 段里，`personal` 与 `tenant` **各自独立**一个 `enabled`：

```json
"docPipeline": {
  "parser": { "kind": "node" },
  "chunker": { "chunkTokens": 900, "overlapRatio": 0.12 },
  "personal": { "enabled": false, "dir": null, "schedule": { "mode": "interval", "intervalSeconds": 3600 } },
  "tenant":   { "enabled": false, "dir": null, "schedule": { "mode": "interval", "intervalSeconds": 3600 } }
}
```

- 缺省 / `false` = **关闭**：不首扫、不建定时器、不 watch（避免 dev 下按 `process.cwd()` 全仓库扫描刷日志）。
- 由用户在 UI 上打开才启动：宿主暴露 `ctx.dasepDocScan.setEnabled(scope, true)`（`personal`/`tenant` 独立启停，
  幂等），`status(scope)` 回显是否在扫，`config()` 取当前生效配置。动态启停的验证脚本：
  `node scripts/verify-docscan.ts`（dev 下直接跑）。
- `dev:all` 已为 host 进程注入 `DASEP_ENV=dev`，所以开发时改的就是仓库这份 `config/app.json`；
  单独 `node host/bin/start-host.ts` 前先 `$env:DASEP_ENV='dev'`，否则回落 `~/.dasep/config`。

### 日志归档上传（按日期打包 → SaaS）

分层：**契约/类型/常量在 `dasep-common`**（`archive/archive.types.ts`、`utils/date-input.ts`、
`constants/api-paths.ts` 的 `PATH_LOG_BUNDLE_UPLOAD` / `SAAS_API_BASE`），
**实现（真实 IO）在 `dasep-core`**（`archive/tools.ts` 工具探测、`archive/compress.ts` 压缩/解压、
`logs/upload.ts` 上传编排）；`dasep-storage` 不动（日志写入已由 FileLogStore 承担）。

- **工具探测**：Windows/macOS 自动查找 7-Zip（`7z`）> bsdtar（Windows 自带 `tar.exe` / macOS `/usr/bin/tar`）
  > zip/unzip > **node-zip 内置兜底**（node zlib 实现，无外部依赖，恒可用）；
- **核心方法**：`uploadDayLogsToSaaS(dateInput, opts?)` —— 日期支持 `2026-10-07 / 2026-10-7 / 2026/10/7`，
  压缩 `~/.dasep/logs/<dateKey>/` 为 `~/.dasep/logs/archive/<dateKey>.zip` 后 POST 到
  `{baseUrl ?? SAAS_API_BASE}{PATH_LOG_BUNDLE_UPLOAD}`（body=zip，免 MAC；云端未就绪时失败不抛、
  落日志带 stack，压缩包保留本地）；
- **验证**：`node scripts/verify-log-upload.mjs [日期]`（探测→压缩→解压回读→上传错误路径）、
  `node scripts/verify-archive-nz.mjs`（node-zip 兜底分支：压缩→解压→内容比对→解析外部 tar 产物）。
- **页面入口（工具 API）**：首页「日志压缩上传」卡片（日期输入 + 按钮）→ `src/dsh/client.ts` 的
  `uploadDayLogs(date)` → `POST /api/dasep/logs/uploadDay`（channel=`dasep`，独立于官方 RPC，
  信封与 DSH 风格一致）。完整契约/分层/新增功能维护步骤见 **`docs/dasep/tools-api.zh.md`**；
  端到端信封验证：`node scripts/verify-tools-api.mjs`（fake ctx 装配 dasep-tools 插件 + 真实 HTTP 请求）。
- **ctx 注入对象清单**（全部 `ctx.dasepXxx` 的名字/类型/用途/装配点，含 DSH 官方注册名的命名规则）：
  **`docs/dasep/ctx-injections.zh.md`**（新增插件先查表再写 `ctx.dasepXxx`）。
- **代码库目录规划**（新增功能怎么落目录：契约 common → 实现 core → 装配 host → 适配页面；
  archive 域示例 + 浏览器子路径 import 规则）：**`docs/dasep/contract-layout.zh.md`**。

### 商户全局配置（启动拉取 → 内存，管控错误日志上传）

- **SaaS API 基址配置驱动**：`resolveSaasBaseUrl(configDir)` 读 `config/app.json` 的 `saas.baseUrl`
  （dev=`http://127.0.0.1:8787` 本地模拟），缺失才回落常量 `SAAS_API_BASE`；日志归档上传与商户配置
  拉取都经它取基址；
- **拉取**：host 每次启动拉一次 `GET {saasBaseUrl}/api/v1/merchant/config`（`PATH_MERCHANT_GLOBAL_CONFIG`），
  归一化后放内存（`getMerchantGlobalConfig()`）；失败不阻断启动、不覆盖旧缓存、落日志带 stack；
  已暴露 `ctx.dasepMerchantConfig`（get/refresh）给插件与 UI；
- **管控开关**：商户全局配置的 `errorUploadEnabled`（**默认 true=上传**）经 ErrorReporter 的动态
  `isUploadEnabled` 回调生效——`host/bootstrap.ts` 装配 `() => getMerchantGlobalConfig()?.errorUploadEnabled
  ?? (app.json errorReport.enabled ?? true)`；false 时错误日志只上抛 UI，**不落盘不上传**
  （`PATH_LOG_ERRORS`）；
- **验证**：`node scripts/verify-merchant-config.mjs`（baseUrl 配置驱动 → 拉取失败不覆盖缓存 →
  mock 成功进内存 → ErrorReporter 开关控制落盘）。

### PowerShell（Windows）

```powershell
# 方式一：当前会话临时设置（推荐，调试用这个）
$env:DASEP_ENV = 'dev'
```

> 🚨 **值必须加引号。** 写成 `$env:DASEP_ENV = dev` 会直接报错——
> PowerShell 会把 `dev` 当成 cmdlet 名去找，提示「无法将"dev"项识别为 cmdlet」。
> 不是 dasep 的问题，是 PowerShell 的解析规则。

> ⚠️ **必须在启动 DSH 的那个终端里设置，且要在进程启动之前。**
> 已经跑起来的 DSH 进程读不到后来才设的变量，改完变量要重启进程。
> 另外，变量只对**当前终端及其子进程**生效：新开一个终端、或者用 IDE 的
> 调试按钮启动（不继承这个交互式会话），`DASEP_ENV` 都会丢。

永久写入用户环境变量（会污染本机所有终端，一般只在专门调试机上用）：

```powershell
[Environment]::SetEnvironmentVariable('DASEP_ENV', 'dev', 'User')
# 需重开终端才生效
```

### Mac / Linux

```bash
# 方式一：当前会话
export DASEP_ENV=dev

# 方式二：只对这一条命令生效
DASEP_ENV=dev pnpm dsh web --patch ../../dasep.patch.yml
```

### CMD（Windows）

```cmd
set DASEP_ENV=dev
```

### 确认当前读到的是哪个目录

```bash
node -e "import('./dasep-storage/dist/config/factory.js').then(m=>console.log(m.resolveDasEnv(), m.resolveConfigDir()))"
```

- 设了 `DASEP_ENV=dev` → `dev E:\Project\dasep\config`
- 什么都没设 → `prod C:\Users\<user>\.dasep\config`

> dev 模式下还要求仓库 `config/app.json` **确实存在**才用仓库目录，
> 否则回落 prod——半套配置比没有配置更难查。

> `pnpm dev` 统一脚本**尚未接线**（库侧 `resolveDasEnv()` 已就绪），
> 所以目前只能手动设变量。接线后 `pnpm dev` 会自动带上 `DASEP_ENV=dev`。

> 配置目录的归属与格式口径见 [`config/README.md`](config/README.md) 与
> [`docs/dasep/config.zh.md`](docs/dasep/config.zh.md)；业务敏感数据（DEK / token）的
> 存储处置见 [`docs/dasep/crypto.zh.md`](docs/dasep/crypto.zh.md)。

## 常见问题
1. 修改插件代码行为不变：重新build插件，**重启DSH进程，网页刷新无效**
2. Windows插件加载失败：检查patch路径，优先使用绝对路径
3. 插件大量http报错：确认saas后端已启动，核对base_url与service_token
4. 看不到插件日志：查看DSH启动终端窗口
5. 执行pnpm install遇到lefthook报错：进入`vendor/deepseek‑harness`目录使用 `pnpm install --ignore‑scripts` 跳过postinstall钩子
6. **改了仓库 `config/app.json` 没生效**：多半是没设 `DASEP_ENV=dev`，默认读的是 `~/.dasep/config`。见上文「运行时环境」
7. **`$env:DASEP_ENV = dev` 报错**：`dev` 漏了引号，PowerShell 会把它当 cmdlet 去找。要写 `$env:DASEP_ENV = 'dev'`
8. **设了变量还是走 prod**：变量设在了别的终端，或 DSH 进程在设变量之前就启动了，需两边都重来
9. **IDE 调试按钮启动时环境变量丢失**：IDE 不继承交互式会话，需在该启动配置的「环境变量」里单独加 `DASEP_ENV=dev`

>补充说明：项目使用根package.json的`workspaces`管理monorepo依赖，不再使用`pnpm‑workspace.yaml`。
>插件编译说明：每个插件目录拥有独立`tsconfig.json`，通过`extends`继承项目根`tsconfig.base.json`公共TS配置。