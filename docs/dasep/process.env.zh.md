# DASEP 环境变量（process.env）清单

> 扫描范围：`E:\Project\dasep` 全仓 `*.{ts,js,cjs,mjs}` 中所有 `process.env.*` 读取点。
> 仅记录**运行时会被读取**的变量；测试里临时 set/restore 的不单独列。
> 命名空间约定：桌面端/Node host 侧一律 `DASEP_*`；SaaS 服务端用标准短名（`PORT` / `DATABASE_URL` 等）。

---

## 1. 路径与目录（桌面端 / Node host）

| 变量 | 默认值 | 作用 | 典型设置点 |
|---|---|---|---|
| `DASEP_DSH_HOME` | `~/.dasep/dsh` | DSH（Deepseek Harness）主目录，profile / workspace / 会话都在下面 | `scripts/dev-all.js` |
| `DSH_HOME` | — | `DASEP_DSH_HOME` 的旧名兼容别名（多处 `DASEP_DSH_HOME \|\| DSH_HOME`） | 历史脚本 |
| `DASEP_CONFIG_DIR` | 仓库 `config/` | DASEP 运行配置目录（cordis profile、DSH config、patch.yml 等） | `dev-all.js` 启动时注入 |
| `DASEP_DESKTOP_CONFIG` | （无） | 桌面端单 yml 配置文件路径（preference / input-gate / skill-auto-invoke 等读它） | 测试与自定义部署 |
| `DASEP_SKILL_PACK_DIR` | `dasep-desktop/assets/` | 技能包根目录（`.skills/` 等从这里挂） | `dev-all.js` |
| `DASEP_MODULES_ROOT` | （无） | `dasep-modules/` 根目录，模块技能从这里扫描 | 自定义模块路径 |
| `DASEP_CLOUD_LINK_FILE` | `~/.dasep/storage/cloud-link.json` | 「已连云/未连云」公告板文件路径 | `host/dasep-cloud.ts`、`host/cloud-link.ts` |
| `DASEP_CLOUD_LINK_TTL_MS` | 30000 | 连云状态新鲜度 TTL（毫秒）；超过则视为未连云 | `host/dasep-cloud.ts` |

## 2. 运行模式与开关（桌面端）

| 变量 | 取值 | 作用 |
|---|---|---|
| `DASEP_ENV` | `dev` / `prod` | 环境标识；`dev` 时 storage config 走 dev 分支 |
| `NODE_ENV` | `development` / `production` | 标准 Node 环境；`development` 等价 `DASEP_ENV=dev`（vite 也读） |
| `DASEP_ASSET_AUTH_MOCK` | `1` | **临时开启技能/连接器白名单闸门**（mock 仓 + DSH 闸门）。设了即进入 mock 审核态，不要求真实连云；不设或非 `1` 则闸门恒返回 null（单机直连现状）。测试用，勿长期开。dev-all.js 已透传该 env 给 DSH 子进程 |
| `DASEP_TRASH_PATCH` | `0` | 关闭 shell 回收站补丁（`patch-shell-trash.mjs`） |
| `DASEP_TRASH_TRACE` | `1` | 打开回收站补丁的双端诊断日志（写到 `~/.dasep/logs/trash-*.log`） |
| `DASEP_STRIP_THINKING` | `0` | 关闭 thinking 标签剥离补丁（`patch-pi-ai-replay.mjs`） |
| `DASEP_EFFORT_FALLBACK` | `0` | 关闭 effort fallback 补丁（`patch-pi-ai-effort.mjs`） |
| `DASEP_SHOW_BUILTIN_PLUGINS` | （不设=隐藏） | 插件市场是否显示 **DSH 安装包自带的内置 bundle**（`installed=false`，如 `@deepseek-ai/dsh-base` 等核心包）。默认隐藏，只列用户自己安装的插件（如 `@tencent-connect/dsh-qqbot`）；设为 `1`/`true`/`yes` 才全量显示（调试或启用内置可选 bundle 用）。在 host `host/dasep-plugins.ts` 的 `listBundles` 运行时读取，无需重编前端 |

### 代码内硬编码开关（非 process.env）

> 下列开关是写死在源码里的 `const`，**不是** env 变量，所以不会出现在运行时 `process.env` 扫描里。改动后需重新构建前端（vite 热更即可，无需重编 Rust 壳）。
> 之所以单列，是因为它们和上面的 env 开关一样承担「运行时行为开关」职责，只是切换方式从「设环境变量」变成「改源码常量」。

| 常量 | 默认值 | 所在文件:行 | 作用 |
|---|---|---|---|
| `SHOW_TASK_CENTER` | `false` | `dasep-desktop/src/components/Topbar.tsx:12` | 顶栏右端「任务中心」入口的总开关。当前 `false` = 隐藏入口，**全部逻辑、组件、弹层、excludes 判断均已保留，仅不渲染**；改为 `true` 即恢复入口（同时恢复其弹层）。用于「暂时下线入口而不删代码」。恢复方式：把该 `const` 改成 `true` 即可，无需改动其余逻辑。 |

## 3. 端口与网络（桌面端）

| 变量 | 默认 | 作用 |
|---|---|---|
| `DASEP_DSH_PORT` | `18818` | DSH 本地端口（`dev-all.js` 启动 DSH 用） |
| `TAURI_DEV_HOST` | （无） | Tauri 开发模式下 vite 监听的 host（局域网调试） |

## 4. 外部工具 / 桥接命令（桌面端）

| 变量 | 占位符 | 作用 |
|---|---|---|
| `DASEP_MEDIAKIT_TRANSCRIBE_CMD` | `{audio}` | 音频转写 CLI（byted-mediakit-audio 接入点）；会议纪要工具调用 |
| `DASEP_KB_SEARCH_CMD` | `{query}` `{topK}` | 企业知识库检索 CLI（dasep-doc-engine 桥接）；kb 工具调用 |
| `DASEP_OFFICE_LLM_PROVIDER` | — | 办公工具（minutes / kb）默认 LLM provider，覆盖 DSH config |
| `DASEP_OFFICE_LLM_MODEL` | — | 办公工具默认 LLM model |

## 5. Windows 系统路径（只读，勿手工设）

| 变量 | 来源 | 用途 |
|---|---|---|
| `LOCALAPPDATA` | 系统 | 定位 VS Code / Cursor 等编辑器可执行路径（`open-file-at-line.ts`） |
| `ProgramFiles` | 系统 | 定位 7-Zip、VS Code 等 |
| `USERPROFILE` | 系统 | 拼 `~/.dasep/logs/` 日志路径 |

## 6. SaaS 服务端（dasep-saas / dasep-modules）

| 变量 | 默认 | 作用 |
|---|---|---|
| `PORT` | desktop-api `4300` / connector-hub `3001` / mcp-server `3002` / console-api `3002` | 各 HTTP 服务监听端口 |
| `API_PREFIX` | `api/v1` | connector-hub 路由前缀 |
| `DATABASE_URL` | `mysql://root:AIAgent@localhost:3306/dasep` | MySQL 连接串（prisma） |
| `LOG_LEVEL` | `info` | pino 日志级别 |
| `WS_PORT` | — | connector-hub WebSocket 端口 |
| `WS_TOKEN_SECRET` | （无） | WS JWT 签名密钥 |
| `WS_TOKEN_TTL_MS` | `7200000`（2h） | WS token TTL |
| `WS_HEARTBEAT_MS` | `30000` | WS 心跳间隔 |
| `WS_PUBLIC_URL` | `ws://127.0.0.1:<port>/ws` | 对外宣告的 WS URL |
| `WS_TOKENS` | — | WS 静态 token 列表（逗号分隔） |
| `WS_ACCESS_TOKENS` | — | WS 访问 token 列表 |
| `VIDEO_HUB_PYTHON` | `python` | video-hub 模块的 python 解释器路径 |

---

## 常用临时调试姿势

```powershell
# 启动 dev 前在同一终端设：
$env:DASEP_ASSET_AUTH_MOCK = "1"      # 开技能/连接器审核闸门（mock）
$env:DASEP_TRASH_TRACE = "1"          # 看回收站补丁 argv 日志
node E:\Project\dasep\scripts\dev-all.js
```

测完 `Remove-Item Env:DASEP_ASSET_AUTH_MOCK` 或直接关终端即可，无需改代码。
