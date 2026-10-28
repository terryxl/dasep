# dasep-im —— IM 通道助理模块

> 把微信 / QQ 以「模块插件」方式注入桌面壳左侧菜单「助理」：卡片 → 扫码即聊。
> 架构与落地口径见 `docs/dasep/im-gateway.zh.md`。

## 定位

- **前端**（`frontend/`）：左侧菜单「助理」view + 助理 workspace。助理页展示微信 / QQ 两张连接卡片，点「连接」弹二维码弹层，轮询后端拿扫码状态。
- **后端**（`backend/`）：DSH 进程侧 cordis 插件，注册 RPC channel `dasep-im`（`/api/dasep-im/*`），持有二维码会话内存表，挂接微信 / QQ 适配器。
- **共用契约**（`@dasep-ai/common/im`）：通道无关传输契约（`ImChannelId` / `DASEP_IM_CHANNEL` / `IM_METHODS` / `ImQrPayload` / `IM_CHANNELS`），前后端同源，不在模块内重复定义。

## 目录

```
dasep-modules/dasep-im/
├─ plugin.manifest.yml   模块声明（frontend + backend 块；views: 助理 left）
├─ README.md
├─ frontend/
│  ├─ index.ts           defineBundle → registerView(助理,left) + registerWorkspace(im.assistant)
│  ├─ vite.config.ts      library mode（产物名取自本模块 manifest）
│  └─ workspaces/assistant/
│     ├─ index.ts         页面入口 + 导出 RPC 契约
│     ├─ Assistant.tsx     助理页（卡片 + 扫码弹层 / 凭证表单 + 连接列表）
│     ├─ assistant.module.scss
│     ├─ qr.ts             qrcode 浏览器构建渲染 SVG（含 Buffer polyfill）
│     └─ services/im.rpc.ts  useImRpc hook（createDshRpc 调 dasep-im/im/*）
└─ backend/
   ├─ index.ts           cordis apply → registerModuleChannel(DASEP_IM_CHANNEL, imChannelMethods)
   └─ src/
      ├─ im-rpc.ts        方法表：channels / qrStart / qrPoll / qrCancel / connect / connections / disconnect
      └─ adapters/
         ├─ wechat.ts      微信 iLink Bot API（真实：get_bot_qrcode 登录 + getupdates 长轮询 + sendmessage + AES-128-ECB 媒体）
         └─ qq.ts          QQ Bot 官方 API v2（真实：client_credentials 换 token + WebSocket gateway + REST 发消息）
```

> **前端依赖说明**：`qrcode` + `buffer` 因 pnpm 工作区符号链接问题未走 `pnpm add`，而是直接从 npm 拷入 `frontend/node_modules/`（见 `.tmp/qrinstall` 安装缓存）。已写进 `frontend/package.json` 的 `dependencies`，后续若重跑 `pnpm install` 成功，可改为正规安装。

## 启用

在仓库根 `dasep.modules.yml` 的 `- insert:` 分组下加一条生效项：

```yaml
- insert:
    - id: dasep.im
```

前后端加载器（`dasep-desktop/vite.config.ts` 的 `resolveModules` 与 `dasep-module-backend.ts` 的 `readEnabledIds`）都只认该清单，没配则不注入。

## 构建

```bash
# 共用契约（改了 dasep-common/src 必须重编）
pnpm --filter @dasep-ai/common build
# 模块前端产物（产出 frontend/dist/{index.js,index.css}）
pnpm --filter @dasep/im-frontend build
# 模块后端（产出 backend/dist/index.js，由 dasep-module-backend 装配器 import）
pnpm --filter @dasep/im-backend exec tsc -p tsconfig.json
```

`scripts/build-module-frontends.mjs` 会批量构建各模块前端并校验产物名与 manifest 一致。

## 阶段

- **G0（已完成）**：链路骨架。后端二维码为占位载荷，前端为占位方块，验证「菜单 → 卡片 → 扫码弹层 → 状态轮询」全链路。
- **G2（已完成，待真机校准）**：
  - 微信：`adapters/wechat.ts` 移植 Hermes `plugins/platforms/weixin/adapter.py` 真实 iLink 协议 —— `get_bot_qrcode` 登录（pending→scanned→confirmed）、`getupdates` 长轮询收消息、`sendmessage` 回显 `context_token`、AES-128-ECB 媒体加解密 + CDN。`im-rpc.ts` 的 qr 会话内部轮询推进状态机，确认后建 `WechatConnection` 长连接。
  - QQ：`adapters/qq.ts` 对接**官方 Bot API v2**（Hermes 的 `/lite` 扫码绑定是其自家代理，不可移植，改走 appId/secret 直连）：`client_credentials` 换 app access token → WebSocket gateway（identify/heartbeat/resume/重连退避）→ REST 发消息（私聊自动开 DM 频道）。前端 QQ 卡片改为凭证表单。
  - 前端：用 `qrcode` 浏览器构建渲染真实可扫 SVG；新增 `connect` / `connections` / `disconnect` RPC 与「已连接」列表。
  - 入站消息经 `setInboundHandler` 暴露给宿主（后续接入 dasep 会话 / 数字员工）。
  - **待校准**：iLink 的 `ILINK_APP_ID`/`ILINK_APP_CLIENT_VERSION` 常量、QQ 的 intents 位掩码与事件名随版本迭代可能变动，真机联调时以官方文档为准。
