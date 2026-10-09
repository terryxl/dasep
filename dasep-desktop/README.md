# DASEP Desktop（Tauri‑Rust 桌面壳）

> Tauri 仅仅作为桌面 GUI 外壳，**业务内核仍然是 deepseek‑harness，不迁移业务逻辑进 Rust**

## 架构说明

1. Rust（src‑tauri）：窗口管理、系统托盘、快捷键、自动更新、管控 DSH 子进程生命周期（启动、停止、异常重启）
2. 技术栈：

| 类别 | 选型 | 说明 |
| --- | --- | --- |
| React | **React 19** | 最新稳定版本，`useActionState`、表单原生增强；**纯客户端 SPA，不使用 RSC** |
| 构建工具 | **Vite** | 代替 CRA，热更新快；Tauri 官方推荐前端构建工具 |
| 类型系统 | **TypeScript** | 开启 strict 严格模式，强类型约束 |
| 包管理器 | **pnpm** | 速度快、磁盘占用低；已纳入仓库根 workspace |
| 桌面框架 | **Tauri v2** | Rust 后端、IPC 通信、系统能力调用；新版用 `capabilities` 权限体系，废弃旧版 allowlist |

> UI：TailwindCSS v4 + shadcn‑ui；状态管理：Zustand；路由：React‑Router v7；表单：React‑Hook‑Form + Zod（空壳阶段未引入，后续按需添加）

## 目录结构

```
dasep-desktop                     # 项目根目录
├── icons/                        # 【自定义】应用图标资源（打包用的各种尺寸 png/ico/icns）
├── scripts/                      # 【自定义】node 脚本：打包前置、版本更新、图标生成等
├── src/                          # ✅ React 前端（Vite+TS）业务代码，网页 UI 层
│   ├── assets/                   # 静态资源（图片、字体）
│   ├── hooks/                    # react hooks
│   ├── pages/                    # 页面
│   ├── services/                 # 前端调用 tauri api 封装 invoke
│   ├── store/                    # 状态管理（zustand 等）
│   ├── types/                    # ts 类型定义
│   ├── utils/                    # 工具函数
│   ├── App.tsx                   # 根组件（空壳首页，含 greet 示例）
│   ├── main.tsx                  # vite 入口
│   ├── index.html
│   ├── styles.css                # 全局样式
│   └── vite-env.d.ts
├── src-tauri/                    # ✅ Tauri Rust 后端层
│   ├── capabilities/             # tauri v2 权限声明（替代旧版 allowlist）
│   │   └── default.json
│   ├── icons/                    # tauri 打包图标（由 `tauri icon` 从 app-icon.png 生成）
│   ├── src/                      # rust 源代码
│   │   ├── main.rs               # rust 入口
│   │   └── lib.rs                # 构建器与自定义 command（如 greet）
│   ├── build.rs
│   ├── Cargo.toml                # rust 依赖清单
│   ├── app-icon.png              # 图标源图（2048×2048）
│   └── tauri.conf.json           # tauri 主配置：窗口、identifier、frontendDist、图标等
├── .gitignore
├── package.json                  # npm 脚本：dev/build/dev:web，前端依赖，@tauri-apps/cli
├── pnpm-lock.yaml
├── tsconfig.json                 # typescript 配置（前端 react）
├── vite.config.ts                # vite 配置（root=src，端口 1420，排除 src-tauri 监听）
└── README.md
```

## 环境准备（前置依赖）

| 依赖 | 说明 | 安装 |
| --- | --- | --- |
| Node.js ≥ 20 | 前端运行时 | 官网或 nvm 安装 |
| pnpm ≥ 9 | 包管理器 | `npm install -g pnpm` |
| **Rust 工具链** | Tauri 后端编译必需 | `winget install Rustlang.Rustup`，装完重启终端 |
| **Visual Studio Build Tools** | Rust 编译链接 MSVC 需要 | Visual Studio Installer 勾选「使用 C++ 的桌面开发」工作负载 |
| WebView2 Runtime | 桌面窗口渲染 | Win10/11 自带，无需手动安装 |

> ✅ 当前开发机状态（2026‑10）：Rust 已通过 MSI 安装完成（cargo 1.99.0，
> 位于 `C:\Program Files\Rust stable MSVC 1.99\bin`，已写入系统 PATH）；
> Visual Studio Build Tools 2022（MSVC 14.44 + Windows SDK）也已装好。
> 已实测 `cargo build` 完整编译链接通过，`pnpm dev` 可直接运行（新开终端生效）。

## 一键安装命令

### 前端依赖（只需 Node.js + pnpm）

```bash
# 执行目录：dasep-desktop 项目根目录
pnpm install
```

### Rust 工具链 + MSVC 链接器（Windows）

```powershell
# 【执行目录：任意】
# ① 安装 rustup（含 stable-msvc 工具链）
winget install --id Rustlang.Rustup -e --accept-source-agreements --accept-package-agreements

# ② 安装 Visual Studio Build Tools 的「使用 C++ 的桌面开发」工作负载（链接器必需，约 2~6GB）
winget install --id Microsoft.VisualStudio.2022.BuildTools -e --accept-source-agreements --accept-package-agreements --override "--quiet --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"

# ③ 装完重启终端，验证
cargo --version && rustc --version
```

> ⚠️ rustup 在本机曾因符号链接代理被环境拦截而安装失败
> （`could not create link ... (os error 183)`）；若遇到同样报错，改用官方 MSI（不依赖符号链接）：
> 下载 `https://static.rust-lang.org/dist/rust-1.99.0-x86_64-pc-windows-msvc.msi` 双击安装，
> 装后 cargo 位于 `C:\Program Files\Rust stable MSVC 1.99\bin`。

## 编译与运行

### 1. 安装依赖

```bash
# 执行目录：dasep-desktop 项目根目录（仓库根下执行 cd dasep-desktop 进入）
pnpm install
```

> dasep-desktop 已加入仓库根 `pnpm-workspace.yaml`，此命令会连带安装整个 workspace 的依赖；仅本目录也可单独执行。

### 2. 前端单独预览（不需要 Rust）

```bash
# 执行目录：dasep-desktop 项目根目录
pnpm dev:web
# 浏览器访问 http://localhost:1420
```

> 此时 `greet` 调用会显示「未检测到 Tauri 运行时」，属预期（前端预览模式没有 Rust 后端应答）。

### 3. 桌面应用开发模式（需要 Rust）

```bash
# 执行目录：dasep-desktop 项目根目录
pnpm dev
# 等价于 pnpm tauri dev：自动先启动 Vite(:1420)，再编译 Rust 并弹出桌面窗口，热更新生效
```

### 4. 类型检查与前端构建

```bash
# 执行目录：dasep-desktop 项目根目录
pnpm exec tsc --noEmit   # TypeScript 类型检查
pnpm build:web           # 前端产物输出到 dist/
```

### 5. 打包安装程序（需要 Rust）

```bash
# 执行目录：dasep-desktop 项目根目录
pnpm build
# 等价于 pnpm build:web && tauri build
# 安装包产物位于 src-tauri/target/release/bundle/
```

## 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| `cargo` 不是内部或外部命令 | 未安装 Rust：`winget install Rustlang.Rustup`，装完重启终端 |
| 编译报 `LNK1104: cannot open file 'link.exe'` 等链接错误 | 缺 Visual Studio Build Tools，安装时勾选「使用 C++ 的桌面开发」 |
| 窗口白屏 / WebView2 相关报错 | Win10/11 自带 WebView2 Runtime；确认系统已更新 |
| 改了 Rust 代码不生效 | 前端热更新只管 Vite 层，Rust 改动需重新编译（`pnpm dev` 会自动重编译） |
| `pnpm dev:web` 显示 greet 未连接 | 纯前端预览模式无 Rust 后端，属预期；用 `pnpm dev` 启动完整应用 |
| Vite 端口被占用 | 端口固定 1420（strictPort），占用时先关闭占用进程再启动 |
