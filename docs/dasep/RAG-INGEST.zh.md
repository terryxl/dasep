# 单机 RAG 基本盘 · 文档摄取/解析/切片整体方案

> 范围：单机本地知识库（dasep 产品基本盘）。覆盖「用户/管理员指定目录 → 增量识别 → 文档解析 → 结构切片 → 向量化入库 → 召回」的完整链路设计与模块落位。
> 状态：**方案稿**。实现待用户确认后开工。约定：Node 核心起步 + Python 可选增强；DSH 源码一律不动。

---

## 1. 目标与边界

- 用户可在配置中指定**知识库工作目录**（不影响员工正常工作目录）；未设置时使用当前工作目录。
- 支持三类摄取触发：**定时增量扫描（基线）+ 目录监视（增强，可配置开关）+ 手动指定（兜底）**。
- 两套知识库目录，**各自独立配置、独立定时，互不影响**：
  1. **员工私人知识库目录** —— 本地扫描，向量入**本地私人向量库**（Sqlite / Qdrant）。
  2. **管理员可设置的上云部门级 / 租户级目录** —— 定时增量向量化，向量走**云端托管向量库**（SaaS API 无感跳转）。
- 解析层：**纯 Node 起步 + tesseract.js OCR（wasm 零依赖）**；所有基础方法放 **dasep-common**；对外提供**接口层**，支持 Node 原生 / Python 双实现**可配置切换**（后面可整体替换为 Python）。
- 硬约束：`vendor/deepseek-harness` 源码**绝不可动**。

---

## 2. 总体架构分层

```
┌──────────────────────────────────────────────────────────────┐
│ 摄取通道（doc-pipeline）                                        │
│   定时增量扫描（基线） · 目录监视（可配） · 手动指定（兜底）       │
│   两套目录各自独立配置 + 独立调度                                 │
└──────────────┬───────────────────────────────────────────────┘
               │ 发现变更文件（按扩展名白名单）
┌──────────────▼───────────────────────────────────────────────┐
│ 解析层（dasep-common 契约 + dasep-storage 实现）                │
│   IDocumentParser.parse(file) → DocumentParseResult(markdown)  │
│   ParserKind: 'node'（默认） | 'python'（可选）                 │
└──────────────┬───────────────────────────────────────────────┘
               │ markdown 统一中间态
┌──────────────▼───────────────────────────────────────────────┐
│ 切片层（dasep-common 契约 + 实现）                             │
│   IDocumentChunker.chunk(markdown) → Chunk[]                   │
│   结构感知（标题边界 + 表格/代码块整体保留 + overlap 10–15%）      │
└──────────────┬───────────────────────────────────────────────┘
               │ Chunk[]（临时产物走 ~/.dasep 缓存）
┌──────────────▼───────────────────────────────────────────────┐
│ 向量化入库（knowledge-ingest）                                 │
│   embedding 源：external（本机外置）/ cloud（云端企业 embedding）│
│   写入：本地私人向量库 或 云端托管向量库                          │
└──────────────┬───────────────────────────────────────────────┘
               │
┌──────────────▼───────────────────────────────────────────────┐
│ 召回编排（rag-bridge）                                         │
│   本地 + 云端向量库结果合并召回；rerank 降级处理                 │
└───────────────────────────────────────────────────────────────┘
```

---

## 3. 模块落位

| 职责 | 落位 | 说明 |
|---|---|---|
| 解析/切片**契约**（类型 + 工厂） | `dasep-common/src/doc/` | 纯类型 + 工厂，不依赖解析库 |
| 解析/切片 **Node 实现** | `dasep-storage/src/doc/`（或独立 `dasep-doc-engine`，待定） | 与向量同层，进程内零 Python |
| 解析 **Python 实现**（可选） | `dasep-common/src/doc/` 同接口注入 | 子进程调 markitdown/Docling，后接 |
| 摄取通道 + 调度 | 插件 `dasep-doc-pipeline` | 消费契约，负责目录扫描/调度 |
| 向量化入库 | 插件 `dasep-knowledge-ingest` | 已有向量库三形态底层 |
| 召回编排 | 插件 `dasep-rag-bridge` | 本地+云端合并 |
| 配置 | `config/app.json` 的 `docPipeline` 段（`parser.kind` + 两套目录各自的调度）+ 顶层 `embedding.external` | 运行时配置 |

---

## 4. 解析接口层（dasep-common）

```
dasep-common/src/doc/
  parser.types.ts    IDocumentParser / DocumentParseResult / ParserKind('node'|'python')
  chunker.types.ts   IDocumentChunker / Chunk
  factory.ts         createDocumentParser(cfg)   // 按 docParser.kind 切 node|python
```

契约要点：

- `IDocumentParser.parse(file) → Promise<DocumentParseResult>`
  - `DocumentParseResult { type, title, markdown, meta, sourcePath, mtime }`
  - 统一输出 **markdown**（为结构感知切片铺路），不同文档类型都收敛到 markdown 中间态。
- `IDocumentChunker.chunk(markdown) → Chunk[]`
  - `Chunk { id, text, headingPath, start, end, meta }`
- `createDocumentParser(config)`：`config.docParser.kind === 'node'` → Node 实现；`'python'` → Python 实现（接口对齐，后续注入）。
- `doc-pipeline` / `knowledge-ingest` **只依赖契约，不直接依赖解析库**，实现替换对上层无感。

---

## 5. 支持文档类型 + Node 引擎映射

| 级别 | 类型 | Node 实现（默认，进程内零 Python） |
|---|---|---|
| L0 纯文本 | `txt` `md` `markdown` `log` `csv` `json` | 原生 `fs` + 手写分割 |
| L0 代码 | 常见语言源码（`.ts/.js/.py/.java/...`） | 读取 + 按语法块/函数切 |
| L1 富文本 | `html` `htm` `xml` | `cheerio` 去标签 → 文本/结构 |
| L2 Office | `docx` | `mammoth`（→markdown/html） |
| L2 Office | `xlsx` | `exceljs`（不选 SheetJS——CDN 分发有供应链顾虑） |
| L2 Office | `pptx` | `jszip` 解 `ppt/slides/*.xml` → 抽取 `<a:t>` 文本 → `## 幻灯片 N` 分节 |
| L2 Office | `odt` | `jszip` 解 `content.xml` → `<text:h>` 转标题、`<text:p>` 转正文 |
| L3 PDF | 文本型 PDF | `pdfjs-dist`（Mozilla 官方，文本+图） |
| L3 PDF 扫描件 / 图片 | 图片型、含字图 | `tesseract.js`（wasm，零依赖，慢但可用） |

**首批本地支持范围（Node 实现 `dasep-doc-engine`，`node-parser.ts` 实际解析成功）**：

| 大类 | 具体扩展名 |
|---|---|
| 纯文本 | `txt` `log` `md` `markdown` `csv` `json` |
| 代码 | `ts/tsx/js/jsx/mjs/cjs` `py` `java` `c/cpp/h` `cs` `go` `rs` `rb` `php` `swift` `kt` `scala` `sh/bash` `sql` `yaml/yml` `toml` `ini/conf/properties` |
| 富文本 | `html/htm` `xml` |
| Office | `docx`（mammoth）；`xlsx`（exceljs）；`pptx` / `odt`（jszip 解 xml 抽文本） |
| PDF | 文本型 PDF（pdfjs-dist） |
| 图片/扫描件 | `png/jpg/jpeg/webp/gif/bmp/tiff`（tesseract.js OCR，lang `eng`） |

> **白名单与解析的一致性**：目录扫描的白名单是 `EXT_TO_DOC_TYPE`（`parser.types.ts`），`pptx`/`odt` 已入白名单且 **Node 解析已实现**（`dasep-doc-engine/src/parsers/pptx.ts` / `odt.ts`，纯文本抽取，不含图形/表格样式）；后续扩展类型只需同步白名单与解析实现。

> **在线知识文档后期扩展**：连接器（connectors）获取的在线知识（wiki / 网页 / SaaS 文档等）**不属于本地文件摄取路径**，经 **`dasep-connector-wiki`** 连接器接入（拉取 → 同一 `IDocumentParser` → 切片 → 向量化），不在本表本地文件白名单内。

Python 实现（可选、后接）：同一 `IDocumentParser` 接口，子进程调 `markitdown` / `Docling`，复杂 PDF 版面与扫描件高精度；未检测到 Python 环境则对该类型**安静降级**（标注"待增强"，不崩）。

---

## 6. 切片策略

在 **markdown 化之后**切片，不直接切原始文本：

1. **结构感知切（默认）**：以 markdown 标题层级为边界；表格 / 代码块 / 列表整体保留不拆；配 `overlap`（窗口重叠 **10–15%**）保证跨段语义连续。
2. **固定长度切（兜底）**：纯文本无结构时按 token 上限切。
3. **语义切（后置可选）**：embedding 相似度聚合，成本高，单机先不做。

切片参数（chunk size / overlap）默认值待定，倾向 `chunk ~800–1000 token`、`overlap 10–15%`，做成 `config/app.json` 可调。

---

## 7. 摄取机制（三通道）

| 通道 | 默认 | 说明 |
|---|---|---|
| **定时增量扫描** | 开（基线） | 周期扫目录，记录 `mtime+size+hash`，只解析新增/变更；删除同步移除；断电续跑天然 |
| **目录监视** | 关（增强） | `fs.watch` 监听，文件变化立即入队；默认关省资源，用户可开 |
| **手动指定** | 兜底 | 用户主动拖入/选择文件/目录，精确触发 |

- 扫描器只识别**支持类型扩展名白名单**，不可识别文件**静默跳过**。
- 增量指纹：`{ path → { mtime, size } }`（mtime+size 首判，变化才重解析，不读文件算 hash）。落盘经 **`ctx.dasepDocIngestState`**（宿主注入的 `IDocIngestStateStore`）；未注入时 doc-pipeline 用**内存指纹**（进程内去重、重启全扫），显式降级说明。目录监视（`watch.enabled`）默认关，用户可开。

---

## 8. 两套目录模型（各自独立配置）

| 项 | 员工私人知识库目录 | 管理员上云部门/租户级目录 |
|---|---|---|
| 设置者 | 用户本人 | 仅管理员 |
| 数据归属 | 本地私人向量库 | 云端托管向量库 |
| 向量通道 | 本地 Sqlite / Qdrant | SaaS API 无感跳转（云端托管，或云端配置的企业自带向量库） |
| embedding 源 | 复用 app.json 顶层 `embedding.external` | 云端企业 embedding（登录后 registry，不在此配置） |
| 定时 | 独立调度 | 独立调度（增量向量化） |
| 未设置目录时 | 用当前工作目录 | 未配置则不启用上云扫描 |

两套目录的**扫描周期、监视开关、向量目标**全部独立配置，互不影响；embedding 源复用现有配置（本机 `embedding.external` / 登录后 registry）。

### 8.1 知识库维护权限（单一权限 API）

一个云端 API `GET /api/v1/permissions` 拉取**当前用户全部系统级权限**（wire 报文见
`dasep-common/src/dtos/permission.dto.ts`，契约见 `types/permission.types.ts`）。当前
两个权限点；**后续新增系统级权限一律并入此 API**（扩展 `PermissionKind` 枚举 + 云端下发
加码，**结构不变**）。

| 权限码 | 意义 | 对应目录 |
|---|---|---|
| `maintain-personal-knowledge` | 维护**私人知识库**（信息性权限；执行链路**不据此拦截**，见下方口径） | `docPipeline.personal` |
| `maintain-enterprise-knowledge` | 维护**企业知识库**：可扫描 / 入库 / 召回上云部门/租户级目录（云端托管向量库），一般仅管理员授权 | `docPipeline.tenant` |

- **拉取**：登录 / 打开系统时经 `ctx.dasepPermissionSdk.fetchPermissions()`（**MAC 加密** +
  scope 头 merchantId/departmentId/userId）拉取，整包写内存权威副本
  `ctx.dasepSecrets` 的 `USER_PERMISSIONS_KEY`。
- **判定（执行口径，`scheduler.ts` 已实现）**：
  - **personal 无权限判定**：私人知识库归本人所有，配置了定时扫描即扫（单机/云上都放行），
    `maintain-personal-knowledge` 仅作信息性权限记录，不拦截；
  - **tenant 只在「创建定时器」时判定**：用 `createPermissionAccess.has('maintain-enterprise-knowledge')`
    判定，无权限**不创建扫描定时器**（fail-closed，不静默）；已建定时器扫描时不再判。
- **注入**：`ctx.dasepPermissionSdk` 由 `dasep-remote-client` 装配
  （`installPermissionSdk`），与模型 / 遥测 / 授权 SDK 同条件（有 `saas.baseUrl` + HTTP 客户端）。
- **本地单机**：无 remote-client 时不装配，无权限清单 → tenant 判定 fail-closed 不建（未配
  tenant.dir 即无影响）；personal 不受影响。

---

## 9. 定时器落位（关键结论）

**DSH 自带 `packages/schedule`（`ctx.schedule`）探查结论：不适用本场景。**

- DSH schedule 是 Host 级服务，支持 `every_seconds` / `daily` / `weekly` / `cron` 周期调度；
- 但它**绑定 Session**（`create(sessionId, ...)`），语义是**持久化提醒 + 激活 Agent 执行 prompt**（reminder）；
- 目录扫描是**纯后台运维任务**（扫目录 → 解析 → 向量化），不依赖 Agent / Session，且**不应激活会话**，语义不匹配。

因此 doc-pipeline 采用：
- **统一周期入口 `everyInterval`**（`dasep-common/src/utils/timer.ts`）：有 DSH 定时器服务（`ctx.dasepTimer`，官方注册名 timer 经 service-bridge 桥接）就用它（经 `ctx.effect` 自动清理），无则回退**自带清理的 `setInterval`**（挂 context 销毁），两条路径都不泄漏；
- **首扫立即 + 周期扫描**：`schedule.mode='interval'` 走 `schedule.intervalSeconds`（默认 3600s）；`schedule.mode='cron'` 走 `schedule.cron`（五字段表达式，`nextCronRun` 算下次触发 → setTimeout 链，表达式非法/5 年内无匹配记 error 并**改用 interval 兜底**，不静默不崩）；异常由调度层捕获并上报宿主，**不中断后续周期**（一次瞬时抖动不停扫）；
- **可选目录监视**：`watch.enabled=true` → `fs.watch(dir, {recursive})` 变更防抖（2s）触发增量扫描；watch 不可用（网络盘/权限）记 warn 降级，**不影响定时扫描**；插件 `onStop` 统一关闭 watch / 清 cron 定时链；
- **落盘 `lastScan` / 指纹**：经 `ctx.dasepDocIngestState`（宿主注入），重启后续扫；
- **调度配置放 `config/app.json`**：两套目录各自声明 `schedule.mode`（interval/cron）/ `intervalSeconds` / `cron` / `watch.enabled`。

> 说明：DSH schedule 仍可用于真正的"定时提醒模型做事"类需求（reminder），与本方案的后台扫描调度不冲突。

### 9.1 扫描承载：独立子进程（已定）

定时扫描由**独立子进程（`child_process`）**承载，与主进程完全隔离，扫描再重也不影响用户使用：

- **生命周期**：用户启用定时扫描 → 主进程 `spawn('node', [worker, scope 配置])`；禁用 / 配置变更 / 主进程退出 → 优雅 `SIGTERM` 停、超时 `SIGKILL`，确保杀净防孤儿；
- **子进程独立完成全链路**：内部自跑 `everyInterval` / cron / `fs.watch`，到点扫描 → 解析 → 切片 → embedding → 直接入库（本地向量库）；扫描状态直接落盘 `~/.dasep/storage`，不依赖主进程内存；
- **不依赖主进程 ctx 注入**：子进程自读 `config/app.json`、自连本地向量库与 embedding client（直连 `dasep-storage`；插件禁直连原则不适用于独立进程）；日志经 stdout 管道回主进程统一记录；
- **权限判定在主进程 spawn 前**：tenant scope 先判 `maintain-enterprise-knowledge`，无权限不 spawn（fail-closed），子进程不携带权限逻辑；
- **崩溃处理**：子进程异常退出（exit 事件）→ 主进程自动重启（指数退避防抖），连续失败停手记 error。

> 待确认：① 一个子进程统一管 personal + tenant 两套调度，还是各起一个（倾向一个）；② 崩溃自动重启退避参数；③ 防孤儿加父进程心跳双保险。

---

## 10. 配置（`config/app.json`，doc-pipeline 经 `loadConfig` 读取）

```jsonc
{
  "docPipeline": {
    "parser": { "kind": "node" },              // "node" | "python"（python 增强后接，同接口）
    "chunker": { "chunkTokens": 900, "overlapRatio": 0.12 },

    // 员工私人知识库目录（本地，无权限判定，配了定时即扫）
    "personal": {
      "dir": null,                              // null → 当前工作目录
      "schedule": { "mode": "interval", "intervalSeconds": 3600 }
    },

    // 管理员上云部门/租户级目录（云端；须有维护企业知识库权限才建定时器）
    "tenant": {
      "dir": null,                              // 仅管理员可设置；未配置则不启用上云扫描
      "schedule": { "mode": "interval", "intervalSeconds": 3600 }
    }
  }
}
```

- **调度模式**：`interval`（固定间隔秒）与 `cron`（五字段表达式，见 §9）均已实现；`watch.enabled`
  目录监视可选开启。首次生成的 app.json 由 `dasep-storage` seed 骨架
  （`GLOBAL_TEMPLATE`）提供与上述一致的可配置项，值全部等于内置默认，供用户手改。

embedding / rerank 复用现有配置，`docPipeline` 不重复声明：
- **本机外置 embedding**：app.json 顶层 `embedding.external`（`baseUrl`/`apiKey`/`model`/`dimensions`），私人知识库使用；
- **云端企业 embedding**：登录后由现有 registry 拉取（`detectEmbeddingSource` 已实现 `external`/`cloud`/`none` 判定），上云目录使用；
- **未配则本地库不启用**，显式降级不静默。
- **本机外置 rerank（可选精排）**：app.json 顶层 `rerank.external`（`baseUrl`/`apiKey`/`model`，走 OpenAI 兼容 `POST {baseUrl}/rerank`）；未配时 `resolveRerankClient` 回落 registry 企业 rerank，再无 → **合法跳过精排**（RRF 融合结果直接返回，不静默假装做了）。
- seed 骨架（`GLOBAL_TEMPLATE`）同步提供 `rerank.external: null` 与 `docPipeline` 默认段，值全部等于内置默认。

---

## 11. 数据流与产物归属（已落地）

```
变更文件 → [解析 IDocumentParser] → markdown（临时） → [切片 IDocumentChunker] → Chunk[]
→ [ingest(doc,{scope}) knowledge-ingest] → 向量库（personal→local / tenant→cloud）
                                         + 本地 BM25 关键词段 + 溯源映射（personal）
→ [rag-bridge query] → 语义（本地+云端合并）⊕ 关键词（本地 BM25）→ RRF 融合 → 可选 rerank → 溯源回显
```

- **ingest scope 路由**：`personal` → `ctx.dasepVectors.local`（本地个人库）+ 本地 BM25 索引；
  `tenant` → `ctx.dasepVectors.cloud`（云端商户库，BM25 关键词召回交给云端）。
- **embedding 源（摄取/检索共用，`dasep-common/src/doc/embedding.ts`）**：本机优先
  `embedding.external` 外置接口，否则 `ctx.dasepModels` registry 企业 embedding；
  两者都不可用 → 该段显式降级不静默。
- **落盘**：
  - 解析/切片**临时产物**走 dasep-storage 缓存（`~/.dasep`），**不进用户工作目录**；
  - 增量指纹/lastScan：`~/.dasep/storage/doc-ingest-state.<scope>.json`（**每 scope 一文件**，
    personal/tenant 互不影响；损坏回全扫不抛错）；
  - 本地 BM25 索引 + source→chunkIds 映射：`~/.dasep/storage/knowledge-index.json`
    （运行时派生索引，可随摄取重建）。
- **rag-bridge 召回链**：语义（向量）与关键词（BM25）两路 **RRF** 融合去重，`score` 归一 0–1；
  registry 有 rerank 模型时本应精排，但 rerank 协议未接 → **显式跳过**并记日志（不静默）。
- **remove scope**：personal 按本地 source→ids 映射删向量 + 清 BM25；tenant 云端删除需
  SaaS 删除接口（按 sourcePath），本地仅记日志显式降级（待接）。

---

## 12. 待决点（开工前确认）

1. ✅ **Node 实现落位**：已定 **独立包 `dasep-doc-engine`**（dasep-common 同级顶层包，构建链已集成 `build:doc-engine`）。与 `dasep-storage/src/vector` **零重叠**（vector 只存/查向量，doc-engine 只产 markdown/切片；embedding 向量化属 knowledge-ingest）。
2. ✅ **切片默认参数**：`chunkTokens=900`、`overlapRatio=0.12`（`createMarkdownChunker` 已实现为默认）。
3. ✅ **目录监视默认开关**：默认关（省资源，`watch.enabled=false`），用户需要即时反馈再开。
4. ✅ **pptx / odt**：已实现（`dasep-doc-engine/src/parsers/pptx.ts` / `odt.ts`，jszip 解 xml 抽文本转 markdown；纯函数可单测）。
5. **Python 增强**：接口接缝已在 `dasep-common`（`ParserKind` + 解析器注册表 + `createDocumentParser`）；**待 Node 版全部落地后再补**。

---

## 13. 里程碑（实现顺序）

1. ✅ `dasep-common/src/doc/` 契约（parser.types / chunker.types / pipeline.types / 解析器注册表 `createDocumentParser`）——已实现。
2. ✅ Node 解析实现（`dasep-doc-engine`：txt/md/code/csv/json/html/xml/docx/xlsx/pptx/odt/pdf文本型/image OCR）——已实现，构建链集成。
3. ✅ 结构感知切片（`createMarkdownChunker`，标题边界 + 表格/代码块整体 + overlap 10–15%）——已实现。
4. ✅ `dasep-doc-pipeline` 插件（`dasep-plugins/ai-capability/`）：目录扫描（白名单）→ 指纹（mtime+size）→ 解析切片 → 交 `ctx.dasepKnowledgeIngest`；两套目录独立调度（`everyInterval` 首扫+周期）；tenant 创建定时器判 `maintain-enterprise-knowledge`、personal 无判定；手动指定兜底 `ingestFile`；`ctx.dasepDocIngestState` 落盘（未注入内存兜底）——已实现，构建通过。
5. ✅ `dasep-knowledge-ingest`：增量向量化入库（embedding + 向量 + 本地 BM25 + 溯源登记），装配 `ctx.dasepKnowledgeIngest`（`ingest(doc,{scope})` / `remove` / `flush`）——已实现，构建通过。
6. ✅ `dasep-rag-bridge`：装配 `ctx.dasepRag`，语义（本地+云端合并）⊕ 关键词（本地 BM25）→ RRF 融合 → 可选 rerank（协议未接显式跳过）→ 溯源回显——已实现，构建通过。
7. Python 实现（可选）按同一接口接入。
