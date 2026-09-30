# DASE Desktop (Tauri‑Rust外壳)
> Tauri仅仅作为桌面GUI外壳，**业务内核仍然是 deepseek‑harness，不迁移业务逻辑进Rust**

## 架构说明
1. Rust(src‑tauri)：窗口管理、系统托盘、快捷键、自动更新、管控DSH子进程生命周期（启动、停止、异常重启）
2. **技术栈：**

| 类别 | 选型 | 说明 |
| --- | --- | --- |
| React | **React 19** | 最新稳定版本，新的`useActionState`、表单原生增强，**纯客户端 SPA，不使用 RSC** |
| 构建工具 | **Vite** | 代替 cra，热更新快；Tauri 官方推荐前端构建工具Tauri |
| 类型系统 | **TypeScript** | 开启 strict 严格模式，强类型约束 |
| 包管理器 | **pnpm** | 你的截图项目使用 pnpm‑lock.yaml，速度快、磁盘占用低 |
| 桌面框架 | **Tauri v2** | Rust 后端，IPC 通信、系统能力调用；新版用`capabilities`权限体系，废弃 allowlistTauri |

UI：TailwindCSS v4 + shadcn‑ui；
状态管理：Zustand；
路由：React‑Router v7；
表单：React‑Hook‑Form + Zod


## 初始目录结构
```
dasep‑desktop                     # 项目根目录
├── icons/                        # 【自定义】应用图标资源，打包用的各种尺寸png/ico/icns（你截图自带）
├── scripts/                      # 【自定义】node脚本：打包前置、版本更新、图标生成、辅助脚本（截图自带）
├── src/                          # ✅ React前端(Vite+TS)业务代码，网页UI层
│   ├── assets/                   # 静态资源图片字体
│   ├── components/               # 公共组件
│   ├── hooks/                    # react hooks
│   ├── pages/                    # 页面
│   ├── services/                 # 前端调用tauri api封装invoke
│   ├── store/                    # 状态管理(zustand等)
│   ├── types/                    # ts类型定义
│   ├── utils/                    # 工具函数
│   ├── App.tsx
│   ├── main.tsx                  # vite入口
│   ├── index.html
│   └── vite‑env.d.ts
├── src‑tauri/                    # ✅ Tauri Rust后端层，tauri init生成，桌面核心层
│   ├── capabilities/             # tauri2权限声明（重要！替代旧版allowlist）
│   │   └── default.json
│   ├── icons/                    # tauri打包图标（也可以指向外层icons）
│   ├── src/                      # rust源代码
│   │   └── main.rs               # rust入口，自定义命令command写在这里
│   ├── build.rs
│   ├── Cargo.toml                # rust依赖清单
│   ├── Cargo.lock
│   └── tauri.conf.json           # tauri主配置：窗口、appId、frontendDist、权限配置等
├── .gitignore
├── package.json                  # npm脚本：dev/build，前端依赖，@tauri‑apps/cli
├── pnpm‑lock.yaml
├── tsconfig.json                 # typescript配置（前端react）
├── vite.config.ts                # vite配置，注意排除src‑tauri监听
└── README.md
```



## 开发命令
```bash
# 安装依赖
pnpm install
# tauri开发模式
pnpm tauri dev
# 构建安装包
pnpm tauri build