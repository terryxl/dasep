# openapi-forge 录制 sidecar

Headful Chromium + 旁观抓包，产出语料（NDJSON）。node 侧由 `../session.ts` 按需 spawn，
**长驻**直到 `record_stop` / stdin 关闭才回收（浏览器要一直开着等用户登录）。

## 资源位置（安装/排障看这里）

- 真源：`dasep-modules/dasep-business/backend/src/openapi-forge/recorder/`，随模块源码树分发（与 `skills/*/SKILL.md` 同形态），**不是 tsc 产物**。
- `backend/dist/openapi-forge/recorder/` 是构建脚本 `scripts/build-module-backends.mjs` 同步的副本，供「只装产物」的形态使用。
- node 侧 `session.ts#recorderCandidates()` 依次找：`DASEP_OPENAPI_FORGE_RECORDER_DIR` → JS 同级 `recorder/` → `../../src/openapi-forge/recorder`。改目录布局时改这里，别改工具调用方。

## 协议

与 `dasep-modules/video-hub/backend/main.py` 同款信封，但**生命周期不同**：录制要让浏览器长时间开着等用户登录，所以本进程是**长驻**的——
stdin 循环读多行请求，直到 `record_stop` 成功或 stdin 关闭才退出。

```
node → python: {"type":"client-request","rpcId":"<uuid>","method":"health|record_start|record_stop","payload":{"args":{...}}}
python → node: {"type":"server-response","rpcId":"<same>","result":{"ok":true,"value":...}|{"ok":false,"error":{"code","message"}}}
python → node: {"type":"forge-event","event":"capture|page","counts":{"exchanges","pages","bypassed"}}   ← 进度通知，node 侧更新滚动计数
```

## 现状

| method | 状态 |
|---|---|
| `health` | ✅ 可用（python 版本 + playwright 是否就绪） |
| `record_start` | ✅ 可用（headful Chromium + XHR/Fetch 旁观抓包） |
| `record_stop` | ✅ 可用（flush 语料 → 关浏览器 → 返回计数） |

## 依赖

**主路径不需要下载任何浏览器**：默认启动用户自己的 Chrome / Edge（CDP 附加）。
只有系统里找不到浏览器时才需要 playwright 自带 chromium：

```bash
pip install playwright                      # 必装（包本身很小）
python -m playwright install chromium       # 仅兜底，约 118MB
```

`health` 会回报 `nativeBrowser`（探测到的 Chrome/Edge 路径）与 `profileDir`，node 侧据此决定走哪条路径。

**为什么优先复用系统浏览器**：① Windows 预装 Edge，等于零前置；② 企业 SSO / 客户端证书 / 密码管理器都在原生浏览器里，换干净 chromium 会让用户重登一遍、且容易被风控识别成未知浏览器；③ 抓的是用户日常浏览器的真实请求，更接近"这系统实际怎么被调用"。
代价：浏览器版本由系统决定（我们不背版本债）。**profile 默认不持久化**：`getForgeConfig().keepLogin=false` 时每次用临时目录、停止即删（不替用户存登录态）；用户在「设置 · 契约生成」打开「保留登录态」后才用 `~/.dasep/openapi-forge/browser-profile`，那份本身就是敏感数据。

⚠️ `pip install playwright` 是**硬依赖**：`health` 回报 `playwright=false` 时 node 侧直接拒绝开始录制（哪怕系统里有 Chrome/Edge）——因为连接 CDP 也要用这个包。只需装 Python 包，不必执行 118MB 的 `install chromium`。

解释器解析顺序（node 侧 `resolvePython`）：`DASEP_OPENAPI_FORGE_PYTHON` → `recorder/.venv` → `python3` / `python` / `py`，
逐个用 `--version` 真跑一次确认，不是靠 `existsSync`。

## 采集口径

- 只抓 **XHR / Fetch**；静态资源、埋点、心跳只累加 `bypassed` 计数，**不在这里丢**
  （噪声判定要用全局频率，交给 `../corpus.ts`）。
- 每条记录：`ts / method / url / status / resourceType / page / requestHeaders / requestBody / responseHeaders / responseBody`。
- **凭证类 header 在采集时就脱敏**（`authorization`、`cookie`、`csrf`、`sign` 等值写成 `<redacted>`）。
  语料要留在工作区，不能把 token 落进磁盘；契约里的 `x-auth-source` 由 `normalize.ts` 补。
- 响应体按 `maxBodyBytes`（默认 32KB）截断；能解析成 JSON 就存对象，否则存字符串。
- `pages.ndjson` 记页面访问 + 该页 `<a href>` 集合，是覆盖报告的分母来源。
- **一律追加写**：进程被强杀也不丢已采集部分；`record_stop` 只做 flush 与统计。

## 何时该迁走

当录制链出现以下任一情况，应整体迁到 `dasep-modules/<module>/backend/helper/`（对齐 video-hub）：

- 需要多浏览器内核 / 非 Chromium
- 需要独立生命周期（后台常驻、定时重录）
- 需要独立打包与版本管理
