# DASEP 本地编译运行调试
> 前置依赖：Node.js >=20.x、pnpm，`npm install -g pnpm`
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