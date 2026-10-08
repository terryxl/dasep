# DASEP 知识库与向量检索体系（STORE-VECTOR）

> **文档定位**：双库并存模型的**落地口径**。回答四件事：云端库与本地库各是什么、增量扫描怎么做、外部知识库怎么接、检索怎么融合。
>
> **上位文档**：[`plugin.zh.md`](./plugin.zh.md) 是架构权威文档（插件划分、数据边界、本地库定位）。本文**不重新划分职责**，只在其框架内细化向量/知识这条链路。若冲突，以 [`plugin.zh.md`](./plugin.zh.md) 为准。
>
> **相关文档**：[`crypto.zh.md`](./crypto.zh.md)（密钥与存储处置）、[`config.zh.md`](./config.zh.md)（配置归属）、[`dasep.zh.md`](./dasep.zh.md) §7（入库流程）。
>
> **实现状态**：本文是**设计稿**，但**底层已落地一部分**：向量**存储层**（`dasep-storage/src/vector` 的 sqlite/qdrant/cloud/inactive store + `createDasepVectors` 工厂）与**装配层**（`host/bootstrap` 的 `ctx.dasepVectors` 注入，含 embedding 源决策）**已实现**；摄取链（`doc-pipeline` / `knowledge-ingest` / `rag-bridge` 插件）**仍只有配置 schema 与生命周期占位**，没有 embedding 调用、切片、检索编排。文中「已实现 / 未实现」已逐处标注。

---

## ⚠️ 0. 先说编号：本文引用的 `L-x` 是哪一套

`L-` 前缀在本仓库**被复用了 5 套**，含义互不相同。读本文（以及任何引用本文的代码注释）时必须认准出处：

| 出处 | 范围 | 含义 |
|---|---|---|
| **[`plugin.zh.md`](./plugin.zh.md) §0.1** | `L-1` ~ `L-8` | **架构铁律**（本文只引用这一套） |
| [`plugin.zh.md`](./plugin.zh.md) §1.9.1 | `L0` ~ `L3` | 检索降级级（**无连字符**） |
| [`plugin.zh.md`](./plugin.zh.md) §2.2 | `L0` ~ `L7` | 插件分层 |
| [`plugin.zh.md`](./plugin.zh.md) §1.8 | `L1` ~ `L4` | HITL 审核粒度 |
| [`log.zh.md`](./log.zh.md) §9 | `L-1` ~ `L-12` | **日志层决策，与架构无关** |

代码注释里的引用惯例（见 `dasep-storage/src/log/factory.ts:31`）：引用日志层时写 [`log.zh.md §6.6 / L-11`](./log.zh.md)。**本文一律写全 [`plugin.zh.md §0.1 L-3`](./plugin.zh.md) 这样的形式**，不写裸 `L-3`。

---

## 1. 对你提的方案的判定

| # | 你的描述 | 判定 | 说明 |
|---|---|---|---|
| 1 | 本地向量库与云端向量库并存 | ✅ **合理** | 与 [`plugin.zh.md`](./plugin.zh.md) §1.4.0 的 A/B 类划分自洽：企业库 = A 类云端权威 + 本地缓存（C 类），私人库 = B 类本机私有权威 |
| 2 | 云端库作商户级知识库，全体员工共享 | ✅ **合理**，但要补 ACL | "全体可见"只是最粗的一种。`§1.6` 要求按 **租户/部门/知识库/文档** 四级分区，部门级隔离是硬要求（`rag-bridge` 的 `enforce_permission_filter`） |
| 3 | 本地库作员工本机私人知识库，单机私有 | ✅ **合理** | B 类。`DB-5`：永不上云、用户可随时查看/导出/清空 |
| 4 | 本地与云端同时检索，合并后重排召回 | ✅ **方向对**，但**融合算法、去重键、重排输入约束**三处必须先定（§5） | 直接加权求和是错的——两库相似度分数不可比 |
| 5 | 本地知识目录定时扫描增量入库 | ⚠️ **概念对，实现要求被严重低估** | 缺增量判定两级化、扫描预算、崩溃恢复、隐私默认、watch 的定位。详见 §3 |
| 6 | 外部知识库如何对接 | ⚠️ **SPI 在代码里根本不存在** | `SourceProvider` 只存在于 [`plugin.zh.md`](./plugin.zh.md) §2.5 裁决表第 4 条的措辞里。代码中只有 `IExternalAdapter`（`dasep-common/src/types/connectors-types.ts`），那是**业务系统调用**适配器，不是知识源。**第一步是定义这个 SPI**。详见 §4 |

**总评**：六条里 4 条可直接采纳，2 条（#5 #6）从"一句话需求"到"生产级实现"之间缺一大段。下面补齐。

---

## 2. 双库模型：两个库**不是对称的**

这是整个设计里最容易搞错、也最贵的一点。

```
                    ┌──────────────────────────────────────────────┐
                    │  企业知识库（商户级共享）                      │
                    │  权威性：云端权威，本机仅缓存                   │
                    │  类别：  权威 A · 本机副本 C                   │
                    │  ACL：   租户 / 部门 / 知识库 / 文档 四级        │
                    │  生命周期：可整体清空并重建（DB-3）              │
                    └──────────────────────────────────────────────┘
                                      ▲
                                      │  二者**无关**：
                                      │  故障不互相影响
                                      │  配额不互相挤占
                                      │  可用性不互相拖累
                                      ▼
                    ┌──────────────────────────────────────────────┐
                    │  私人知识库（员工本机）                        │
                    │  权威性：**本机即权威**                        │
                    │  类别：  B（永不上云，永不参与跨实例同步）       │
                    │  ACL：   仅本机当前用户                        │
                    │  生命周期：用户资产，系统**不得自动清空**        │
                    └──────────────────────────────────────────────┘
```

### 2.1 ⚠️ 关键陷阱：「本地副本」≠「私人库」

[`plugin.zh.md`](./plugin.zh.md) §1.6 里的 `local_replica`（本地副本双写）和 §2.2 的"私人库"是**两个完全不同的东西**，但名字相近，实现时极易混淆：

| | 企业库的**本地副本** | **私人知识库** |
|---|---|---|
| 内容 | 企业知识的 chunk + 向量 | 用户自建文档的 chunk + 向量 |
| 权威性 | **非权威**，C 类，可重建 | **权威**，B 类，丢了就没了 |
| 谁写的 | 系统自动双写 | 用户显式指定目录 / 上传 |
| 淘汰 | **LRU 自动淘汰**（`eviction: lru`）+ 磁盘水位 | **不自动淘汰**，只有用户能删 |
| ACL | 继承企业 ACL | 仅本机用户 |
| 丢了会怎样 | 自动重建，短暂走降级 L1 | **永久丢失，无处可重建** |
| 能否被"清空并重建" | 能（`DB-3`） | 不能（是用户资产） |

**由此推出一条硬规则：**

> **降级级 L1「仅本地副本」绝对不能用私人库来顶替。**

[`plugin.zh.md`](./plugin.zh.md) §1.9.1 的 L1 语义是"企业查询降级到缓存副本，结果标 `stale: true`"。如果实现时拿私人库去填这个坑，会同时造成两件事：
1. **语义错误**——`stale: true` 意味着"这是企业知识的旧版本"，而私人库返回的是**另一个集合**的内容；
2. **数据边界事故**——把用户私人内容当企业知识返回，轻则答案错误，重则用户误以为系统"从公司知识库里找到了"，实际是系统读了他的私人笔记。

> **个人建议**：在代码与 UI 上把两者彻底改名区分。副本用 `replica` / `企业副本` / "加速缓存"，私人库用 `personal` / `私人库` / "我的资料"。**不要让任何一个地方同时出现 "local" 指代两者。**

### 2.2 企业库的三态（[`plugin.zh.md`](./plugin.zh.md) §1.6）

企业库落点不是"云端/本地"二选一，而是三态：

| 态 | 落点 | 我方服务器是否持有企业数据 | 适用 |
|---|---|---|---|
| **A · 零存储（BYO）** | 客户自有（pgvector / Milvus / Qdrant / 混合云 RDS） | ❌ **架构上不可达** | 高保密、涉密、法务医疗 |
| **B · 平台托管** | 我方云端权威向量库 | ✅ 仅**切片 + 向量**，**不存原文** | 绝大多数中小企业 |
| **C · 纯本地** | 本机 | ❌ 不出本机 | 断网要求、单机版（§1.10：单机版恒为 C） |

> **A 与 B 的差别不是"暂不存储 vs 存储"，而是"存的是原始文件还是切片"**：
> - **A**：切片与向量都不在我方（术语表原文：「❌ 不是"暂不存储"，是**架构上不可达**」）
> - **B**：**切片文本会存在我方**。切片是原文的复制品，只是不含原始文件（`L-3` 的准确含义）。
>
> 这个区别必须在销售话术与 UI 上说准。把模式 B 说成"我们不存企业数据"是**误导**，内审过不了。

### 2.3 ⚠️ 待澄清：`§3.5`「客户端不做多驱动选择」与 BYO 的张力

[`plugin.zh.md`](./plugin.zh.md) §3.5 有一条铁律：

> ❌ **客户端不做多驱动选择**。云端用 MySQL 属于 `dasep-saas/api` 自己的持久化，与客户端插件**完全无关**；客户端直连云端数据库就是数据面上云，违背铁律 L-1。

但 §1.6 模式 A 要求客户端直连**客户自有的** pgvector / Milvus / Qdrant，并列出 4 种后端。这里存在**两处张力**，本文的处置建议：

1. **语境澄清**：`§3.5` 那条针对的是「我方 SaaS 业务库」。BYO 端点是**客户自有基础设施**，且已在 `§1.9.3` 出网白名单中被显式豁免。二者不是一回事。建议在 [`plugin.zh.md §3.5`](./plugin.zh.md) 补一句澄清，避免后人按字面把 BYO 也禁掉。
2. **驱动数量收敛**：即便语义澄清，「客户端要实现 4 种向量库驱动」仍然违反该铁律的**精神**（多驱动 = 多份升级负担 + 4 倍缺陷面）。**建议 BYO 只支持 1 个协议**（推荐 Qdrant REST：单 HTTP 端点、SDK 干净、跨语言）；需要第二种时走「网关」而非「再写一个驱动」。

> **需你确认**：BYO 是否收敛到单协议（Qdrant）？还是坚持 pgvector 优先（客户现有 DB 复用率更高）？

### 2.4 数据分类声明（`DB-1` 要求，未声明的表不允许存在）

| 表 | 类别 | 权威源 | 备注 |
|---|---|---|---|
| `vector_source` | A | 管控面 | 已有 |
| `ingest_state` | A | 管控面 | 已有 |
| `vector_collection` | A | 管控面 | 集合元数据 |
| `kb_binding` | A | 管控面 | 知识库 × 部门 |
| `wiki_space_map` | A | 管控面 | 已有 |
| `enterprise_replica` | **C** | 可重建 | 企业库本机副本，**非权威**，可整体清空 |
| `personal_source` | **B** | **本机** | 私人知识源目录，**永不上云** |
| `personal_doc` | **B** | **本机** | 私人文档元数据 |
| `doc_acl` | **A** | 管控面（源站 + rbac 求交后落库） | ⚠️ 见 §4.3，**ACL 必须随文档入库** |
| `rag_stat` | C | 本机 | 已有 |

---

## 3. 统一入库管道

### 3.1 分层与「只 sink 分流，不做两套」

管道只有一条，**sink 端分流**。绝不为企业库和私人库各写一套解析/切片/embedding：

```
数据源 → doc-pipeline(解析/OCR/切片/Embedding/BM25) → knowledge-ingest(编排/断言/配额) → store-vector(分流)
                                                                    ├─ 企业 sink → 云端/客户 endpoint
                                                                    └─ 私人 sink → 本机
```

对应 [`plugin.zh.md §2.3`](./plugin.zh.md) 的强制校验「派生产物要落库 → `doc-pipeline → store-vector`：管线只**产出**数据，`knowledge-ingest` 统一**编排落库**」。

**为什么不能做两套**：切片策略、embedding 模型、chunk 边界一旦两套漂移，跨库去重、融合排序、embedding 一致性断言全部失效，而且没有任何测试会报错——这与 `config/README.md` 里「两份同内容文件必然漂移」是同一个失败模式。

### 3.2 不可协商的边界

| 边界 | 依据 | 落地 |
|---|---|---|
| 原始文档永不上云 | [`plugin.zh.md §0.1 L-3`](./plugin.zh.md) | 模式 B 只上传 chunk 文本 + 向量；原始文件不出本机 |
| 数据面流量不经我方中转 | `§0.1 L-1` | 模型调用由 `model-router` 解析后**客户端直连**三方 |
| 模型 API Key 走 vault | `§0.1 L-6` + [`crypto.zh.md`](./crypto.zh.md) | 云端只存密文，客户端在内存中解密使用 |
| BYO 写出网白名单 | `§1.9.3` | `guardrail.egressCheck()` 唯一出网判定点，越界拒绝 + `dasep/egress/assertion` |

### 3.3 ⚠️ Embedding 位置：可在本机，也可三方云 API

`doc-pipeline` README 写的是"本地 Embedding：本机算力生成向量"，但 `dasep-common/src/types/model.types.ts` 的 `DasepModelProfile.api` 明确包含 `openai-embeddings` 这类**云端 API**。`model-router`（§2.6 第 16 项）的定位是"三类模型纳管 + 直连三方 API，**无任何流量中转层**"。

所以准确表述是：

> **Embedding 由 `model-router` 解析的模型产出。可以是本地模型，也可以是三方云端 API。**
> - 本地模型 → 切片文本不出网。
> - 三方 API → **切片文本会出网到模型厂商**。这在 `L-1` 允许范围内（直连三方），但属于**产品与隐私决策**，必须：① 出网白名单显式登记；② 用户知情；③ 可关闭并回落本地模型。

**对检索的影响**：rerank 与 embedding 同理（见 §6.5）。这是双库架构里**私人内容是否出网**的总闸门。

### 3.3.1 ✅ 装配层 embedding 源决策（已实现）

存储层**不做向量化**（store 只管存向量/检索），embedding 由摄取链消费。装配层只判断**本地库启不启用**，用一个 `DasepEmbeddingSource` 表达（`dasep-common/src/types/vector-store.types.ts`）：

| kind | 含义 | 何时可用 | 本地库 |
|---|---|---|---|
| `external` | 本地外置接口（OpenAI 兼容，用户自配 `baseUrl/apiKey/model`） | 配了就可用（静态，单机版 RAG 靠它） | 真建 active |
| `cloud` | 云端企业 embedding（登录后 `ctx.dasepModels` registry 提供） | 接入 SaaS 后动态；装配期按「预期可用」 | 真建 active |
| 无 / `'none'` | 没有可用 embedding 源 | — | `InactiveVectorStore`（active:false，写入不生效、检索恒空） |

**装配决策规则**（`host/bootstrap` 的 `detectEmbeddingSource`，读 `config/app.json`，**本机优先**）：
1. `embedding.external` 配了非空 `baseUrl` → `external`（**本机优先**：SaaS 用户也可在本机配外置接口，优先于云端企业 embedding）；
2. 否则 `saas.baseUrl` 非空（接入云端）→ `cloud`（本地库启用，向量化等登录后 registry）；
3. 否则无 embedding 源 → 本地库**不启用**。

**单机缺省**（未配外置接口、`saas.baseUrl` 空）即第 3 条：本地库是 `InactiveVectorStore`——安静降级但**显式声明**（`capabilities.active:false`，`describeBackends()` 可展示 reason「未配置 embedding 源」），调用方不判空、看 active 即可，绝不静默。**单机用户要 RAG：在 `config/app.json` 配外置 embedding 接口，本地库即启用。**

> 云端 embedding 属登录态/企业设置，**不进 app.json**；`external` 属用户本机配置，进 app.json 的 `embedding.external` 段。`createDasepVectors` 的 `embedding` 参数允许调用方在装配时显式覆盖（测试/宿主）。

### 3.3.2 接入 SaaS 后的完整语义与 embedding 配置形态

**向量库——客户端一律走 SaaS API，无感**

| 场景 | 走哪个向量库 | 客户端行为 |
|---|---|---|
| 开通 SaaS，默认 | 云端**托管**向量库（会员基础存储配额） | 走 SaaS 向量接口 |
| 开通 SaaS，租户在 SaaS 配置**自建**向量库 | 租户自建的向量库 | 仍走 SaaS API——SaaS 后端把请求跳转到租户库，客户端**无感**、拿不到库地址（云端不直连是硬边界） |
| 私人知识库（SaaS 用户 / 单机版） | **本地**私人向量库（Qdrant 优先 / sqlite 降级） | 本地直连 |

本地私人库接入 SaaS 后**原样不动**，只是**多一个**云端商户库（不存在"切换"，只有"用哪一侧"）；对话召回 = 云端 + 本地**合并召回**（`ctx.dasepVectors.query`）。

**embedding 配置形态（`config/app.json`）**

- `embedding.external`：**本地外置接口**（单机版 RAG 靠它）。`null` = **未配置**（默认），未配则本地库不启用（`InactiveVectorStore`）。启用判定只看 `baseUrl` 非空；其余字段可选。**完整形态**：

```json
"embedding": {
    "external": {
        "baseUrl": "http://127.0.0.1:9999",
        "apiKey": "",
        "model": "text-embedding-3-small",
        "dimensions": 1024
    }
}
```

  - `baseUrl`：OpenAI 兼容 embedding 服务地址（必填，非空即启用本地库）
  - `apiKey`：服务鉴权 key（本地外置常为空串；三方购买的服务填 key）
  - `model`：模型名（如 `text-embedding-3-small`）
  - `dimensions`：维度，须与 `vector.dimensions` 一致
  - > 注意：这四字段（尤其 `apiKey/model/dimensions`）目前由摄取链（`doc-pipeline`）消费；**当前摄取链还是空壳**，装配层只取 `baseUrl` 判断本地库启停，其余为摄取链预留。

- SaaS 用户的 embedding 由**企业设置**下发（登录后 `ctx.dasepModels` registry），**不进本机 app.json**；`detectEmbeddingSource` 以 `saas.baseUrl` 非空判 `cloud`。

### 3.4 幂等与 Embedding 一致性

| 项 | 规则 |
|---|---|
| **chunk 主键** | `hash(collectionId + docId + contentHash + chunkIndex)`，天然幂等——重复扫描不产生重复向量 |
| **Embedding 一致性** | 每个集合记录 `embeddingModelId + dimension + embedVersion`。检索前断言与查询向量一致，不一致**显式报错并提示重建**（`dim_lock: true` 已有） |
| **换模型** | 禁止混写（`dim_lock`）。必须全量重建，UI 显式提示 |
| **双库一致性** | 私人库与企业库**允许用不同 embedding 模型**（用户自选），但此时**加权归一化融合不可用**，只能用 RRF（§6.3） |

### 3.5 实现选型：Node + 可复用依赖（含 deepseek-harness 内部盘点）

**语言**：Node/TS（全栈统一）。扫描是 I/O 轻任务，**不引入第二运行时**；CPU 重的解析 / OCR / embedding 用 `worker_threads` 隔离，不换语言。

**扫描与定时**（MIT / ISC 现成库）：

| 能力 | 选型 | 说明 |
|---|---|---|
| 目录遍历 / 匹配 | `fast-glob` / `fdir` / `picomatch` | 流式；大目录勿一次全量入内存 |
| 实时监听 | `chokidar` | 只作加速（§4.2），权威仍是定时 diff |
| 定时调度 | `toad-scheduler` / `node-cron` | **cron 语义由本层提供**；harness 的 timer 插件无 cron 表达式 |
| 内容哈希 | 内置 `crypto`(sha256) / `@noble/hashes` / `xxhash-wasm` | 两级增量第二级（§4.1） |

**文档解析**（`doc-pipeline`）：PDF `pdfjs-dist`；Excel `exceljs` / `xlsx`；CSV `papaparse`；XML `fast-xml-parser`；Markdown `mdast-util-from-markdown` + gfm；yaml / toml `yaml` / `smol-toml`；Office→PDF 复用 `@deepseek-ai/libreoffice-kit` + `dsh-office-to-pdf`。**OCR：harness 无**（`sherpa-onnx-node` 是 ASR 非 OCR）→ 自建（tesseract）。

**deepseek-harness 内部可直接复用**（patch 进 dsh 同进程时，经 `ctx` / `inject` 直接拿，零拷贝）：

| 能力 | harness 包 | 说明 |
|---|---|---|
| 轻量定时 | `cordis-plugin-timer` → `ctx.dasepTimer.interval/throttle/debounce`（官方注册名 timer 经 service-bridge 桥接） | 无 cron 语法 |
| 文件监听 | `chokidar`（harness 依赖） | |
| 结构化存储 | `dsh-storage`(+`storage-sqlite`) → `ctx.storage/storageDomain` | 与自建 `dasep-storage` 并存或替代 |
| 文件搜索 | `dsh-tool-fs-search` → 底层 ripgrep（`@vscode/ripgrep`） | glob / grep **正则**搜索，非语义；是 Agent tool，编程用走 `runRipgrep` / `resolveRgPath` |
| Office→PDF | `libreoffice-kit` + `dsh-office-to-pdf` | Agent skill 之外可编程调其 CLI |
| 解析 / 哈希 / 日期 / 配置 | `pdfjs-dist` / `exceljs` / `@noble/hashes` / `dayjs` / `yaml` | harness 现成依赖 |

**harness 没有、必须自建**：向量库 / embedding / RAG / 语义检索（无 milvus / qdrant / lance / hnsw / transformers 依赖）→ 落 `doc-pipeline`(embedding) + `store-vector`；cron 表达式调度 → 自供；本地 OCR → 自建。

#### 3.5.1 ★ 向量库选型定论：**LanceDB 主 + sqlite-vec 降级**（2026-09 定）

> 选型原则：**桌面端、一键安装、用户零参与**。不接受"用户要自己装 Docker / 起服务 / 调分片参数"。

**平台预编译矩阵（2026-09 实测 registry，非文档转述）**：

| 实现 | 版本 | darwin-x64 | darwin-arm64 | win-x64 | win-arm64 | linux-x64 | linux-arm64 |
|---|---|---|---|---|---|---|---|
| **`@lancedb/lancedb`（主）** | 0.39.0 | ❌ | ✅ | ✅ | ✅ | ✅ | ✅ |
| **`sqlite-vec`（降级）** | 0.1.9 | ✅ | ✅ | ✅ | ❌ | ✅ | ✅ |

- **两者都是原生二进制**（LanceDB 走 napi-rs 预编译包，sqlite-vec 走 C 扩展预编译包）。因此 §3.5 上面 `node:sqlite` 那句"无原生编译/预编译二进制"的优势**对向量库不成立**，不要拿它当选型依据。
- **`@lancedb/lancedb-darwin-x64` 这个包存在但停在 0.22.3**，与主线 0.39.0 差 17 个 minor，已不再随主线发布 → **Intel Mac 装 0.39.0 拿不到二进制，源码编译需要 Rust 工具链 + protoc**，这与"一键安装"直接冲突。
- **Windows on ARM 两个实现都没有预编译包** → 见 §11 待定项。
- LanceDB 发布节奏为月更级 pre-1.0（0.37.1 → 0.39.0 一个月，0.40.0 已到 beta）→ **必须锁版本 + 每次升级跑回归**。

**选 LanceDB 作主实现的理由**：Node 是一等公民（对比：Qdrant 的进程内路线 Qdrant Edge 官方只给 Python 绑定和 Rust crate）；**向量 + 全文 + SQL 同一引擎**（DataFusion），不必为 RAG 混合检索再引第三套东西；单文件、无分片、无需调 HNSW 参数。

**BM25 / 全文能力（`FULL-TEXT`，已核实 0.39.0 API 面）**：`Index.fts(options)` 建索引 + `query.fullTextSearch(...)` 检索；`FullTextQueryType` 支持 `Match` / `MatchPhrase` / `Boost` / `MultiMatch` / `Boolean`，带 `fuzziness` / `prefixLength` 模糊与 `slop` 短语；`withRowId()` 专为 hybrid 排序。
> ⚠️ **中文分词是 LanceDB 的独有优势**：`BaseTokenizer` 内置 `jieba/${string}` 与 `lindera/${string}`，中文 BM25 开箱可用。
> ⚠️ **勿碰 `blockSize: 256`**：源码标注走「experimental FTS V3 format and may introduce breaking changes」，用默认 128。
> ⚠️ 上游 API 有破坏性变更史（`table.tag()`/`versions()` → `tags.create()`/`list_versions()`；`create_fts_index(..., use_tantivy=True)` 已移除）——**锁版本是硬要求，不是建议**。

**降级路径的能力真相（⚠️ 必读，不要假设两实现等价）**：

`sqlite-vec` 只做向量，**没有全文检索**。理论上可用 `node:sqlite` 自带的 **FTS5**（实测 Node 26 可用，零新依赖）补 BM25，但**中文实测不可用**：

| 分词器 | 查询 | 命中 |
|---|---|---|
| `unicode61` | 任意中文 | ❌ 0 条（CJK 不切分，整句成单 token） |
| `trigram` | `向量检索`（4 字） | ✅ 1 条 |
| `trigram` | `数据库`（3 字） | ✅ 1 条 |
| `trigram` | `向量库`（3 字） | ❌ 0 条（**同为 3 字，行为不一致**） |
| `trigram` | `向量` / `企业`（2 字） | ❌ 0 条（trigram 最小 3 字符） |

中文用户搜「报销」「合同」这类 **2 字词，在降级路径上 BM25 返回 0 条**。这不是调参能补的。

> ⚠️ **未决**：降级路径是（a）自接中文分词器补齐 parity（多一个依赖，且索引侧与查询侧两套分词逻辑要保持一致），还是（b）**明确接受降级路径只有语义召回、无关键词召回**。倾向 (b) 并把它作为**显式的产品差异**告知用户，因为主路径已覆盖绝大多数场景，而 (a) 会让两套分词逻辑长期分叉。**此项需拍板后回填本节。**

#### 3.5.2 ★ 向量库接缝必须带**能力声明**（否则降级会散落成业务代码里的 if）

```
VectorStore
  ├─ capabilities: { annIndex: boolean, keywordRecall: boolean, fusion: 'native' | 'app' }
  └─ search(q, { limit, filter }) → hits
```

检索链按能力走两条路，**差异收敛到 capability 上的一个 bool，而不是散落在调用点**：

| 实现 | 召回 | BM25 段 | 融合位置 |
|---|---|---|---|
| LanceDB | 向量（ANN） | 引擎内 FTS | **引擎内**（native） |
| sqlite-vec | 向量 | **整段跳过** | 无（仅向量排序） |

「跳过 BM25 段」与「Rerank 缺省跳过重排段"（§6.5）是**同一种处理**：可选阶段缺省即跳过，**不是报错**，且**必须显式标注**（§7 绝不静默降级）。


**集成方式**：同进程 patch → 插件 `inject: ['timer','storage','subprocess',...]` 或 `ctx.get(...)` 直接复用 harness 服务；`@deepseek-ai/*` 包需在 DASEP pnpm-workspace **link 到 `vendor/deepseek-harness`**（或等 npm 发布）方可 import。`dsh-tool-fs-search` / `dsh-skill-office` 是给模型调用的 Agent 工具 / Skill，编程化复用走其底层，**勿硬套 Agent 接口**。

---

---

## 4. 本地知识目录增量扫描

> 对应你的第 5 条。`knowledge-ingest` 已有 `scan_interval_minutes: 60` / `trigger_on_idle: true` / `max_file_size_mb: 50` / `allowed_extensions` / `soft_delete_days: 7`，但**这些不足以支撑生产**。

### 4.1 两级增量判定（省 IO 的关键）

单靠 `mtime + size` 判增量是不够的：

- 编辑器保存后 mtime 变但内容可能没变（格式化、touch）→ 触发无用的全量重算 embedding
- 网络盘/容器 bind mount 的 mtime 语义不可靠（本地缓存时间戳）
- 程序改文档只改元数据 → size 不变 mtime 变

**生产级两级判定**：

```
第一级（廉价，不读文件内容）：
  mtime 未变 && size 未变  →  跳过，零 IO
第二级（仅对变化文件，流式分块读，不整文件入内存）：
  contentHash = sha256(stream)  →  与上次比对
  变了 → 重新解析/切片/embedding
```

这样稳态下第一级就能挡掉绝大多数文件，第二级只跑真变更的。

> **注意 chunk 粒度的 hash 要与 `mtime` 解耦**：单个大文件内容变了，理论上可以只重算变动的 chunk（按 chunkIndex 边界比对），但复杂度高。**建议 v1 直接整文件重算**，把优化留到 profile 显示出来之后。

### 4.2 `fs.watch` 只能做加速，不能做权威

这是最常见的实现错误。定时全量 diff 是**唯一权威**的变更检测手段，原因：

| 场景 | watch 行为 |
|---|---|
| 应用未运行时文件被改 | **事件全丢** |
| SMB / NFS 共享盘 | 事件不可靠甚至不触发 |
| Windows 服务重启 / 网络盘重连 | 事件丢 |
| 大量文件短时间变动 | 事件风暴、去抖困难、耗内存 |
| Docker bind mount（macOS/Windows） | 事件不触发 |

**正确形态**：watch 存在 → 触发一次"提前扫描"（用户体验好，保存后秒级可见）；watch 不存在/丢事件 → 下一次定时 diff 兜底（最长 `scan_interval_minutes` 内收敛）。**两个路径走同一套 diff 逻辑**，不是两套。

### 4.3 扫描预算（桌面端必做，否则会烧用户笔记本）

一个 `C:\Users\<user>` 或 `~/Documents` 目录可能有几万个文件。没有预算的扫描会：占满磁盘 IO、吃光内存、把风扇转成直升机、让 DSH 主界面卡死。

| 预算项 | 建议默认 | 说明 |
|---|---|---|
| `max_files_per_run` | 2000 | 单轮文件数上限，超出则记录并下轮继续 |
| `max_bytes_per_run` | 512 MB | 单轮解析字节预算 |
| `max_file_size_mb` | 50 | 已有 |
| `max_file_count_per_source` | 50000 | 单源总量上限 |
| `max_concurrency` | `max(1, cpus/2)` | 解析/embedding 并发度 |
| `max_duration_per_run` | 5 min | 单轮墙钟上限，超时保存 checkpoint 后退出 |
| `embedding_rate_limit` | 按模型配额 | 每秒请求数，防打爆模型 API |
| `yield_to_event_loop` | 强制 | **定时任务禁止在 UI 线程跑**，每 N 个文件让出一次 |

预算耗尽时**不是失败**：记 `deferred: N`，下轮继续，发 `dasep/knowledge/indexed` 带 `partial: true`。

### 4.4 崩溃恢复与 checkpoint

用户笔记本合盖、休眠、断电、系统更新重启是常态。

- **每个文件处理完立即落盘 `ingest_state`**，绝不攒批。否则崩溃后要重扫全量。
- checkpoint 记录 `{ sourceId, lastCompletedPath, pendingCount, runStartedAt, partial }`
- 中断恢复时**从 checkpoint 继续**，且因为 §4.1 的两级判定，已完成的文件会被第一级直接跳过
- 单个文件解析失败**不中断整轮**：记 `failed: { path, reason }`，继续下一个。失败清单要能在 UI 看到并支持重试

> **临时文件治理**：`doc-pipeline` 已有 `temp_retention_hours: 6`。解析中间产物（PDF 拆页图、OCR 层）必须落 `temp/` 并即用即清，崩溃残留由 `dasep-janitor` 兜底（[`plugin.zh.md §4 第 17 项 ⑨`](./plugin.zh.md)）。否则一次崩溃能留下几个 GB 的中间图。

### 4.5 隐私默认（这一条最重要）

**默认不扫全盘。** 扫描 `~`（用户主目录）必须**显式 opt-in**，不能因为用户配了一个目录就默认包含它。这是产品底线，不是可配置项。

| 默认 | 理由 |
|---|---|
| **必须显式选目录**，不提供"扫描我的整个用户目录"按钮 | 主目录里有日记、身份证扫描件、聊天记录、财务文件 |
| **首次扫描前出预览**：列出将入库的文件清单 + 数量 + 总量，用户确认后才开始 | 让用户看见"到底什么会进知识库" |
| **默认排除**：`~$*`（Office 锁文件）、`.git/`、`node_modules/`、`.dasep/`、`*.tmp`、隐藏文件 | 噪音与自指 |
| **可配排除 glob** | 用户自己的规则 |
| **跳过并记录**而非中断：加密文件（BitLocker/EFS 目录）、无权限文件、超大文件 | 一整轮扫描不能因为一个文件挂掉 |
| **私人库永不上云**（`DB-5`），且**内容永不出网**——除非用户显式开启了云端 embedding/rerank（§3.3、§5.5） | |

### 4.6 关于"私人库要不要加密落盘"

**结论：默认不加密，这是正确的。**

私人库的**源文件本来就以明文躺在用户自己的磁盘上**。给副本加密，制造的是**虚假的安全感**——真正的保护是"不出本机"，而这一点靠的是网络出口管控，不是磁盘加密。加密反而带来：用户自助排障能力下降、忘记密钥导致数据不可恢复、性能损耗。

**但企业库的本地副本（`enterprise_replica`）必须考虑加密**——这是一个**新增的暴露面**：源在企业，副本却落到了员工机器上。笔记本被拷走时，里面是公司知识。

> ⚠️ **这里有个跨文档的密钥体系问题需要你定**：
> 副本加密需要一个**本机数据密钥**，但 [`crypto.zh.md §6`](./crypto.zh.md) 定的租户 DEK 是**零落盘**的（每次启动从云端取、放内存、退出即消失）。
> - 用 DEK 加密副本 → DEK 必须落盘 → **直接违反 [`crypto.zh.md`](./crypto.zh.md) 的零落盘设计**；
> - 用独立本机密钥 → 走 [`crypto.zh.md §6 存储代码`](./crypto.zh.md) 里已实现的 `KeychainRefreshTokenStore` 那套机制（keychain / DPAPI）包一把 per-collection 本机数据密钥。
>
> **建议后者**。需要你确认是否纳入本轮范围。

### 4.7 删除与软删除

| 场景 | 行为 |
|---|---|
| 源文件删除 | chunk 级清理（按 `docId` 删），非软删除——用户删了就是不要了 |
| 扫描中临时读不到（网络盘抖动、移动硬盘拔了） | **不删**。连续 N 轮不可见才判定删除。**误删不可逆** |
| 权限变更导致不可见 | 走 ACL 收敛（§4.4），不靠扫描 |
| 软删除（入库失败/待确认） | 已有 `soft_delete_days: 7` |

> **默认必须偏保守**：宁可多留（浪费磁盘），不可误删（用户资产丢失，无法重建）。

### 4.8 网络盘 / NAS / SMB 特殊处理

- mtime 不可靠 → 周期性（如每周）做一次**全量 contentHash 校验**，不只信 mtime
- 大量小文件 → 按目录分片扫描，避免单目录卡死
- SMB 断连要能自动熔断（限流见 [`plugin.zh.md §1.9.2`](./plugin.zh.md)），别把整个扫描拖住
- 凭证走 vault（[`plugin.zh.md §0.1 L-6`](./plugin.zh.md)），不进配置文件

### 4.9 建议补充的配置项

现有配置不够，建议 `knowledge-ingest` 增补：

```yaml
  # —— 预算（桌面端必做）——
  max_files_per_run:        { type: number, default: 2000,     description: 单轮文件数上限，超出下轮继续 }
  max_bytes_per_run_mb:     { type: number, default: 512,      description: 单轮解析字节预算 }
  max_duration_per_run_min: { type: number, default: 5,        description: 单轮墙钟上限，超时保存 checkpoint }
  max_concurrency:          { type: number, default: 0,        description: 并发度，0=自动取 max(1, cpus/2) }
  # —— 隐私默认 ——
  require_scan_preview:     { type: boolean, default: true,    description: 首次扫描前列预览待确认（不可关闭） }
  exclude_globs:            { type: array, default: ["**/~$*","**/.git/**","**/node_modules/**"], description: 排除规则 }
  # —— 增量 ——
  full_hash_verify_days:    { type: number, default: 7,        description: 周期性全量哈希校验周期（应对 mtime 不可靠的网络盘） }
  miss_count_before_delete: { type: number, default: 3,        description: 连续 N 轮不可见才判定删除（防网络盘抖动误删） }
  # —— watch ——
  enable_fs_watch:          { type: boolean, default: true,    description: 事件监听仅作加速，关闭不影响正确性 }
```

---

## 5. 外部知识库对接（SourceProvider）

> 对应你的第 6 条，也是**当前最大的空白**。

### 5.1 现状：SPI 不存在，先定义它

| 事实 | 依据 |
|---|---|
| `SourceProvider` 只存在于设计措辞 | [`plugin.zh.md §2.5`](./plugin.zh.md) 裁决表第 4 条：「知识源怎么枚举 → 连接器/目录 → **只实现 `SourceProvider`**；连接器只做"列举 + 取回 + 增量游标"，不切片、不落库」 |
| 代码中**没有**这个接口 | 全仓搜索 `SourceProvider` 只命中两处**注释**（`connector-oa`、`control-plane` 的配置项描述） |
| 现有 `IExternalAdapter` 不是它 | `dasep-common/src/types/connectors-types.ts` 的 `IExternalAdapter` 是 `invoke(action, params)`——**业务系统调用**（查订单、提审批），与知识源无关。两者不要混 |
| `connector-wiki` 已有壳 | `platforms: [yuque, feishu, dingtalk, confluence]`，`enable_intersection_permission: true`，`sync_interval_minutes: 120`，`max_docs_per_space: 5000`——全是设计态 |

### 5.2 SPI 定义草案

契约放 `dasep-common/src/types/source-provider.types.ts`（**不在插件里**，跨插件只经服务与事件，`§3.2 R2`）。三个能力，不多不少：

```ts
/** 知识源类型 */
export type SourceProviderKind = 'localDir' | 'nasSmb' | 'wiki' | 'oa' | 'web' | 'generic'

/** 单个文档的身份与权限（⚠️ acl 必须随文档回传，见 §5.4） */
export interface ISourceDocument {
    /** 源站内唯一且**稳定**的 ID（不能用标题/路径，会被重命名） */
    readonly sourceDocId: string
    readonly title: string
    /** 正文（纯文本 / Markdown）。二进制附件不进这里 */
    readonly content: string
    /** 附件引用（不下载正文，只存引用；是否解析见 §5.6） */
    readonly attachments?: ISourceAttachment[]
    /** 增量判定依据：源站的 etag / version / updatedAt */
    readonly revision: string
    /** 源站侧可访问主体。**必须回传**，否则检索期无法做权限过滤 */
    readonly sourcePrincipals?: string[]
    /** 软删除墓碑：源站已删 → true，ingest 负责清理向量 */
    readonly deleted?: boolean
}

export interface ISourceProvider {
    readonly kind: SourceProviderKind
    /** 平台标识，如 'feishu' / 'confluence' / 'nas' */
    readonly vendor: string

    /** 列举文档 + 增量游标。**必须能返回墓碑** */
    list(opts: { cursor?: string; limit?: number; since?: string }): Promise<{
        documents: ISourceDocument[]
        /** 增量游标，下次带上。webhook 可主动更新它 */
        nextCursor?: string
    }>

    /** 按需取回正文/附件（list 可只给元数据以省带宽） */
    fetch(sourceDocId: string): Promise<ISourceDocument | undefined>

    /** 平台限流声明。ingest 侧统一节流，不让连接器各自实现 */
    readonly rateLimit?: { qps: number; burst?: number; dailyQuota?: number }

    /** 凭证引用，走 vault，**不落明文**（L-6） */
    readonly credentialRef?: string
}
```

**三条关键设计决定**：

1. **必须支持墓碑（`deleted: true`）**。只做 upsert 不做 tombstone → 源站删了的文档永远留在云端库 → **合规事故**（飞书离职员工文档残留、GDPR 删除权、源站撤权但 DASEP 仍可检索）。这是最容易被漏掉、代价最大的一条。
2. **`sourcePrincipals` 随文档回传并在检索期过滤**（§5.4）。不能只在首次入库时取一次。
3. **`rateLimit` 声明式**。飞书开放平台、Confluence Cloud 的配额差异巨大且各不相同，让每个连接器自己 sleep 是必然的 bug 温床。节流逻辑只有一份，在 `knowledge-ingest` 侧。

### 5.3 增量同步：webhook + 轮询 diff 双通道

| 通道 | 用途 | 约束 |
|---|---|---|
| **webhook / 事件订阅** | 降低延迟（文档改动后分钟级可见） | 平台各异（飞书事件订阅、Confluence webhook）；只作**加速**信号，**收到事件后仍走同一套 `list(since=cursor)` 拉取**，不直接信任事件负载 |
| **轮询 diff** | **权威**通道 | `sync_interval_minutes` 兜底；webhook 挂了、漏了、重装客户端，diff 都能收敛 |

> 与 §4.2 是同一个原则：**push 只做加速，pull 才是权威**。不要因为实现了 webhook 就把轮询关掉——漏事件是静默的，用户不会发现，直到某天搜出了一份三年前已撤销的文档。

### 5.4 ⚠️ 权限求交：方向对，但必须落库才能生效

`connector-wiki` 的 `enable_intersection_permission`（源站权限 ∩ DASEP 权限）方向正确。求交规则：

| 源站 | DASEP | 结果 |
|---|---|---|
| 有权 | 有权 | ✅ 可见 |
| 无权 | 有权 | ❌ 不可见（源站没有就是没有，DASEP 无权凭空造权限） |
| 有权 | 无权 | ❌ 不可见（**DASEP 不会因为源站给了权限就放行**） |
| 无权 | 无权 | ❌ 不可见 |

**但求交必须能落地，否则等于没做。** 检索期 `rag-bridge` 要按主体过滤向量结果，前提是**ACL 与文档一起入库**（本文 §2.4 的 `doc_acl` 表）。

```
入库时：  源站 principals ∩ rbac 部门授权  →  归一化为主体集合  →  落 doc_acl
检索时：  filter(subject ∈ doc_acl.allowedPrincipals)   ← 必须在向量检索的 filter 里
ACL 变化：周期性重刷（不只是首次）
```

**只做"全租户可见"的等效于没有部门隔离**，而 [`plugin.zh.md §1.6`](./plugin.zh.md) 明确要求按部门分区、`rag-bridge` 的 `enforce_permission_filter` 标注"不可关闭"。

**主体归一化**：不同平台的账号体系不同（飞书 open_id、Confluence account_id、内部系统工号）。需要一个统一的 `principal` 表示（建议 `type:id`，如 `user:u_123` / `group:g_dept_sales`），并在入库时把**用户展开为组**（否则离职员工从部门移出后，若文档 ACL 记的是"部门可见"而组没刷新，权限不会收敛）。

> **ACL 刷新是硬需求，不是优化项**：员工离职 / 调岗 → 源站权限收回 → DASEP 云端库必须同步收敛。跳过这一步 = 已离职人员能看到自己的旧文档。

### 5.5 附件策略

飞书/Confluence 文档里的附件（xlsx / pdf / 音视频）是个陷阱：

| 类型 | 建议 |
|---|---|
| 可解析的文档类（pdf/docx/pptx/xlsx/md） | **默认入库**，走 `doc-pipeline` 正常解析 |
| 二进制/大文件（zip / 视频 / 音轨 / 设计稿源文件） | **只存引用不解析**。把"去源站下载原件"作为溯源链接返回 |
| 体积上限 | 复用 `max_file_size_mb`，超大附件跳过并记录 |
| 附件的 ACL | **必须独立继承**。常见事故：正文公开但附件含薪酬表——ACL 记在文档级，附件就漏出去了 |

### 5.6 源站自带搜索的正确位置

飞书搜索、Confluence CQL 都能全文检索。**不要把它们当向量检索参与融合排序**：

- 它们返回的是**未切片、未统一归一化**的原文片段，无法与向量切片对齐做重排
- 它们的分数与向量相似度不可比

**正确用法**（三个位置）：
1. **溯源引导**：向量命中后，用命中关键词回源站定位原文位置（页码、锚点）
2. **降级兜底**：向量库全不可用时的最后一级（比 BM25 更远）
3. **入库加速**：用源站搜索预先定位相关文档，减少全量抓取

### 5.7 无 API 的内部系统：低信任降级连接器

不是所有内部系统都有开放 API。建议提供一种**配置化降级连接器**（`vendor: 'web'`，无代码接入）：

```
静态 HTTP 拉取 → 登录态（表单/Cookie/OAuth 复用） → CSS/XPath 选择器抽取
→ 分页规则 → 增量规则（URL 指纹 / 内容 hash）
```

**必须标注信任等级为低**，并强制走 `guardrail`：
- 内容视为**不可信输入**，强制过提示注入检测（`§2.6 第 20 项 ①`）
- 出网目标必须过白名单
- 全程审计（谁、何时、抓了什么页面）

> 这条对 IT 部门价值很高（不用改一行代码就能接内部 Wiki），但**不能与官方连接器同等对待**——页面结构一变就失效，且无法保证权限求交的准确性。UI 上要显式标注"低信任 · 结构易变"。

### 5.8 平台清单与要点

| 平台 | 接入方式 | 要点 |
|---|---|---|
| **飞书** | 开放平台 API + 事件订阅 | `docx` 内容需单独取；wiki 节点与 docx 是两层对象；应用权限范围是 admin 一次性授予的，注意范围最小化；QPS 限制严，`rateLimit` 要配小 |
| **语雀** | OpenAPI | 团队/知识库两层；文档导出需额外调用 |
| **钉钉** | 钉钉开放平台 | 文档 API 权限需逐个申请 |
| **Confluence** | REST + CQL | Cloud 有严格速率限制（429 + `Retry-After`，**必须读这个头**）；`ancestor` 遍历空间树 |
| **NAS / SMB** | `SourceProvider` 的 `nasSmb` 实现 | 走 §4.8 网络盘特殊处理 |
| **内部系统** | `web` 降级连接器（§5.7） | 低信任 |

### 5.9 连接器通用规范

| 项 | 要求 | 依据 |
|---|---|---|
| 跨插件通信 | 只经服务 `ctx.get()` 与事件，**禁止 import 兄弟插件** | `§3.2 R2` |
| 服务可选 | 一律声明为可选，读取判空并降级 | `§3.2 R4` |
| 凭证 | 走 `dasep-vault`，不落明文 | `§0.1 L-6` |
| 熔断 | 连续失败率超阈值 → 熔断 → 半开探测 → 恢复；**不让 Agent 陷入重试风暴** | `§1.9.2` |
| 独立启停 | 任一连接器禁用系统仍能启动 | `C-6` |
| 可商品化 | 商业逻辑不硬编码进平台，连接器是独立 TS 包 | `C-7` |
| 内容落盘 | **不长期存文档正文**；中间产物落 `temp/` 即用即清 | `connector-wiki` README |
| 日志 | SaaS 端日志**不得出现切片内容** | `§1.6` 硬约束 |

---

## 6. 统一检索

### 6.1 ⚠️ 权限过滤必须是 pre-filter，不能是后置

图里"权限预过滤"方向对，但要写死实现约束：

> **ACL 过滤必须作为向量库的 `filter` 参数在检索时下发（pre-filter），不能"先召回 top-k 再在内存里过滤"。**

后置过滤是经典错误：如果 top-8 里有 5 条是无权文档，过滤后只剩 3 条，**且剩下的 3 条是全集里最差的前 3 条**（因为真正相关的都被无权文档挤出去了）。无权文档越多，召回质量越差——而无权文档最多的恰恰是权限最严的部门。

**推论**：ACL 必须与向量同库同分区可过滤（这正是 §1.6 要求"按 租户/部门/知识库/文档 分区"的技术原因），否则做不到 pre-filter。

### 6.2 并行双路 + 独立超时

```
              ┌─ 企业路 ─→ [replica?] → [中继?] → 权威库 ─┐  各自独立超时
query ────────┤                                              ├─→ 汇合
              └─ 私人路 ─→ 本机私人库 ─────────────────────┘
```

- 两路**并行**，各自超时，**云端超时绝不阻塞本地**（私人库是本机的，本来就不该被网络拖累）
- 私人库**永远不发网络请求**，纯本地
- 任何一路降级 → 发 `dasep/rag/degraded`（`{ level, reason }`）
- 命中 `per_user_qps: 5` 上限 → 排队；`queue_timeout_ms: 2000` 超时转降级（已有配置）

**三级检索顺序**（[`plugin.zh.md §2.6 第 19 行`](./plugin.zh.md)）：本机缓存副本 →（开中继）内网中继副本 → 权威向量库；**弱一致，缓存缺失自动降级**。

> ⚠️ 注意这条**顺序**指的是**企业库**的三个落点，与"企业 vs 私人"是**两个正交的轴**。完整矩阵见 §7。

### 6.3 ⚠️ 融合算法：默认 RRF，不要加权归一化

图里写"RRF / 归一化"，二者**只能选一个**作为默认：

| 方案 | 原理 | 评估 |
|---|---|---|
| **RRF**（Reciprocal Rank Fusion） | `score = Σ 1/(k + rank_i)`，**只用排名不用分数** | ✅ **推荐作默认**。两库分数天然不可比（不同模型、不同维度、不同库的实现细节），RRF 完全绕开归一化问题；无超参敏感；跨库鲁棒 |
| min-max 归一化加权 | 先把各库分数映射到 [0,1] 再加权 | ❌ **不推荐**。min-max 依赖当次结果的极值 → 同一查询两次跑权重就变了；不同库的分数分布形状不同，归一化后仍不可比；难调参、难解释 |
| 原始分数直接相加 | — | ❌ **错**。量纲不同，相加无意义 |

**推荐**：默认 RRF，`k = 60`（文献常用值，效果对 `k` 不敏感）。归一化加权作为**高级选项**开放给需要精细控制的用户，并注明只适用于两库 embedding 模型一致的情况。

**RRF 的额外好处**：它天然容忍**一路为空**（企业库不可达时只用私人库的排名），不需要特殊分支。

### 6.4 ⚠️ 去重：内容哈希优先，不是 docId

图里写"按 docId 去重"，**不够**。常见情况：员工把公司发的 PDF 存到了自己的私人目录 → 同一份文件同时存在于企业库和私人库 → `docId` 不同 → 去不掉 → 同一段内容在结果里出现两次。

**去重键（优先级从高到低）**：

1. `contentHash`（chunk 级 sha256）—— 跨库能对上
2. `(sourceVendor, sourceDocId)` —— 同源同文档的跨分区重复
3. `docId` —— 仅作兜底

**去重时的来源标注**：内容相同则合并，来源标为 `企业 + 私人`（让用户知道这份内容他也存过），**不要静默只留一条**——静默去重会丢失"这条是企业知识库命中的"这个有用信号。

### 6.5 Rerank：三个约束

`top_k: 8` → `rerank_top_n: 5` → 输出 5 条（已有配置）。

| 约束 | 说明 |
|---|---|
| **输入必须已过权限过滤** | 重排只处理融合后的 `rerank_top_n` 条，而这些条已经在 §6.1 预过滤过。**顺序不可颠倒** |
| **出网约束** | rerank 模型由 `model-router` 解析（`§2.6 第 16 行`）。若解析到**云端 rerank API**，则**私人库的切片文本会出网到模型厂商** |
| **可关闭且要降级** | `enable_rerank: false` 时退化为融合分数排序，**并显式提示"未启用重排"**（不静默） |

> ⚠️ **私人内容是否出网是一个必须让用户决定的产品问题**。参照 §3.3 的处理：`guardrail` 出网白名单 + 用户知情 + 可关闭。**绝不能默认把员工私人笔记发给第三方模型。**

### 6.6 溯源返回

每条结果必须带：

| 字段 | 说明 |
|---|---|
| `sourceType` | `enterprise` / `personal` / `relay` —— **前端必须显示**，用户要能区分公司知识和自己的资料 |
| `sourceLabel` | 文档标题 / 空间名 / 文件名 |
| `location` | 页码 / 坐标 / 章节 / 锚点（`doc-pipeline` 保留的溯源元数据） |
| `score` + `fusionMethod` | RRF 分数；归一化加权时附归一化明细 |
| `stale` | 是否来自副本缓存（企业路 L1 时为 `true`） |
| `degradedLevel` | 当前降级级（`L0`~`L3`），**任何降级都必须显式标注** |
| `aclScope` | 命中的权限范围（便于审计"为什么我能看到这条"） |

---

## 7. 降级链（双库版）

图里"云端不可达 → 仅本地 + `stale: true` → BM25 → 无检索"**在双库语境下是错的**：它把"企业库降级"和"私人库"混成一条链，会诱导实现者用私人库去顶企业库的坑（§2.1）。

**正确的模型是两个正交轴**：

**轴 1 · 企业库健康度**（[`plugin.zh.md §1.9.1`](./plugin.zh.md)，无连字符的 `L0`~`L3`）：

| 级 | 状态 | 触发 | 企业路行为 |
|---|---|---|---|
| `L0` | 正常 | 权威库可达 | 权威库检索 + rerank + 副本加速 |
| `L1` | 仅本地副本 | 远端不可达/超时 | 只查**企业副本**（若已配 `local_replica`），标 `stale: true` |
| `L2` | 关键词 | 副本未命中 & BM25 可用 | 退化为 BM25，**明确告知"当前为关键词匹配，语义检索不可用"** |
| `L3` | 无检索 | 索引完全不可用 | 直接回答 + **明确声明"知识库暂不可用，未引用企业文档"** |

**轴 2 · 私人库健康度**（**独立**）：

| 状态 | 私人路行为 |
|---|---|
| 正常 | 照常返回，**标 `sourceType: personal`，不标 `stale`** |
| 索引损坏/不可用 | 该路返回空，**不影响企业路** |

**关键性质**：

> **私人库的可用性不受企业库故障影响，反之亦然。** 私人库是本机的、纯离线的，凭什么要等网络？

这直接对应架构不变量 **`A-3`（本地模式断网全功能）**：断网时企业路全程走 `L2`/`L3`，私人路**必须完好**。

**跨轴汇总标注**（前端展示用）：

| 企业路 | 私人路 | 汇总标注 |
|---|---|---|
| `L0` | 正常 | 正常 |
| `L1`/`L2` | 正常 | ⚠️「企业知识库语义检索不可用，当前为副本/关键词匹配」 |
| `L3` | 正常 | ⚠️「企业知识库暂不可用，以下仅引用你的私人资料」 |
| `L0` | 不可用 | ⚠️「私人知识库不可用」 |
| `L3` | 不可用 | 「知识库完全不可用，未引用任何文档」 |

> **绝不静默降级**（`§1.9.1` 原话）：任何降级都要在回答中显式标注，并向 `dasep-notify` 发告警（事件 `dasep/rag/degraded`，载荷 `{ level, reason }`）。

---

## 8. 修正后的架构图

> 相对初版，改动集中在：私人库与副本的区分、Embedding 本地化表述、降级链双轴化、BYO 三态、ACL 预过滤的约束、融合算法指定。

<html style="margin:0;padding:0;">
<title>DASEP 双库并存知识检索架构 v2（示意）</title>
<div style="width:100%;box-sizing:border-box;background:#f7f8fa;color:#222;padding:18px;font-family:-apple-system,'Segoe UI','Microsoft YaHei',sans-serif;font-size:14px;line-height:1.5;">
  <div style="text-align:center;font-size:17px;font-weight:700;margin-bottom:2px;">DASEP 知识库：双库并存 · 统一入库管道 · 双轴降级检索</div>
  <div style="text-align:center;color:#8a8f98;font-size:12px;margin-bottom:14px;">v2 · 对照 plugin.zh.md §1.4 / §1.6 / §1.9.1 / §2.5 · 实现态全部为空壳</div>

  <div style="display:flex;gap:10px;flex-wrap:wrap;justify-content:center;margin-bottom:14px;font-size:12px;color:#333;">
    <span style="background:#eaf1fb;border:1px solid #b7cde8;padding:2px 8px;border-radius:4px;">企业侧（A 类云端权威 / C 类本机副本）</span>
    <span style="background:#e8f7ee;border:1px solid #b2dcc0;padding:2px 8px;border-radius:4px;">私人侧（B 类本机私有权威）</span>
    <span style="background:#f4f4f6;border:1px solid #cfd2d8;padding:2px 8px;border-radius:4px;">共享管道 / 统一收口</span>
  </div>

  <!-- ① 数据源 -->
  <div style="display:flex;gap:12px;flex-wrap:wrap;">
    <div style="flex:1 1 300px;background:#eaf1fb;border:1px solid #b7cde8;border-radius:8px;padding:10px 12px;">
      <div style="font-weight:700;color:#2456a6;">企业数据源（管理员授权）</div>
      <div style="margin-top:4px;font-size:12.5px;color:#333;">
        · 管理员上传 / 企业共享盘 / NAS / SMB<br>
        · <strong>SourceProvider SPI</strong>（<u>待定义</u>）：飞书 · 语雀 · 钉钉 · Confluence · 内部系统（web 降级连接器）<br>
        · <strong>webhook 只做加速，轮询 diff 才是权威</strong>；<strong>必须回传墓碑</strong>，源站删除才能收敛<br>
        · 权限：源站主体 ∩ rbac → <strong>随文档落库</strong>，周期重刷（离职/撤权即收敛）
      </div>
      <div style="margin-top:6px;font-size:12px;color:#c0392b;">✕ 不用"员工私人目录扫描"当企业库数据源　✕ 源站搜索不参与融合排序（只做溯源引导 / 兜底）</div>
    </div>
    <div style="flex:1 1 300px;background:#e8f7ee;border:1px solid #b2dcc0;border-radius:8px;padding:10px 12px;">
      <div style="font-weight:700;color:#1f7a43;">私人数据源（本机）</div>
      <div style="margin-top:4px;font-size:12.5px;color:#333;">
        · <strong>必须显式选目录，默认不扫全盘</strong>；首次扫描出预览待确认<br>
        · 增量两级判定：<strong>mtime+size 廉价跳过 → 变化才流式算 contentHash</strong><br>
        · <strong>fs.watch 只做加速，定时 diff 才是权威</strong>（防漏事件）<br>
        · 预算：文件数/字节/时长/并发上限 + checkpoint 断点续扫
      </div>
      <div style="margin-top:6px;font-size:12px;color:#7a4b00;">只喂<strong>私人库</strong>，原文永不上云；源文件本就明文躺在本机，故副本<strong>默认不加密</strong>（避免虚假安全感）</div>
    </div>
  </div>

  <div style="text-align:center;margin:6px 0;color:#2456a6;">↓ 汇入统一入库管道（同一套，仅 sink 分流）↓</div>

  <!-- ② 管道 -->
  <div style="background:#f4f4f6;border:1px solid #cfd2d8;border-radius:8px;padding:10px 12px;">
    <div style="font-weight:700;color:#444;">统一入库管道</div>
    <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:6px;">
      <span style="background:#fff;border:1px solid #d0d3d8;border-radius:6px;padding:4px 10px;">doc-pipeline<br><span style="font-size:12px;color:#666;">解析 / OCR / 切片 / Embedding / 同源 BM25</span></span>
      <span style="color:#666;">→</span>
      <span style="background:#fff;border:1px solid #d0d3d8;border-radius:6px;padding:4px 10px;">knowledge-ingest<br><span style="font-size:12px;color:#666;">编排 / 预算 / 断点 / 配额 / 写前断言</span></span>
      <span style="color:#666;">→</span>
      <span style="background:#fff;border:1px solid #d0d3d8;border-radius:6px;padding:4px 10px;">store-vector（分流）<br><span style="font-size:12px;color:#666;">私人→本机 · 企业→按三态</span></span>
    </div>
    <div style="margin-top:6px;font-size:12px;color:#7a4b00;">⚠️ Embedding <u>不一定</u>在本机：model-router 可能解析到三方云 API，此时切片文本出网（需白名单 + 用户知情 + 可关闭）。原文永不上云（L-3）。幂等键 = hash(collection+docId+contentHash+chunkIndex)。</div>
  </div>

  <div style="text-align:center;margin:6px 0;color:#2456a6;">↓ 分流 ↓</div>

  <!-- ③ 双库 -->
  <div style="display:flex;gap:12px;flex-wrap:wrap;">
    <div style="flex:1 1 300px;background:#eaf1fb;border:1px solid #b7cde8;border-radius:8px;padding:10px 12px;">
      <div style="font-weight:700;color:#2456a6;">企业知识库（云端权威）</div>
      <div style="margin-top:4px;font-size:12.5px;color:#333;">
        · 商户级共享，<strong>四级 ACL：租户/部门/知识库/文档</strong><br>
        · 三态：A 零存储 BYO（切片向量都不在我方，架构上不可达）· B 平台托管（<u>切片+向量在云端，不含原文</u>）· C 纯本地<br>
        · 本机<strong>副本</strong>：C 类、非权威、LRU 可淘汰、丢了能重建
      </div>
    </div>
    <div style="flex:1 1 300px;background:#e8f7ee;border:1px solid #b2dcc0;border-radius:8px;padding:10px 12px;">
      <div style="font-weight:700;color:#1f7a43;">私人知识库（本地向量库）</div>
      <div style="margin-top:4px;font-size:12.5px;color:#333;">
        · 单机唯一用户 · 纯离线 · 不发任何网络请求<br>
        · B 类本机私有<strong>权威</strong> · 系统<strong>不自动清空</strong><br>
        · 用户可随时查看 / 导出 / 清空（DB-5）
      </div>
    </div>
  </div>
  <div style="background:#fdecea;border:1px solid #f0b8ae;border-radius:8px;padding:8px 12px;margin:8px 0;font-size:12.5px;color:#8a2c1c;">
    🚨 <strong>副本 ≠ 私人库。</strong>降级 L1「仅本地副本」<u>绝不可用私人库顶替</u>——否则把私人内容当企业知识返回（stale 语义错 + 数据边界事故）。代码与 UI 上禁止用同一个 "local" 指代两者。
  </div>

  <div style="text-align:center;margin:6px 0;color:#2456a6;">↓ 双路并行检索 → 预过滤 → 融合 → 重排 ↓</div>

  <!-- ④ 检索 -->
  <div style="background:#f0edfa;border:1px solid #c9bce8;border-radius:8px;padding:10px 12px;">
    <div style="font-weight:700;color:#4a2f91;">统一检索：rag-bridge（唯一的门）</div>
    <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:6px;">
      <span style="background:#fff;border:1px solid #cfc4e6;border-radius:6px;padding:4px 10px;">双路并行<br><span style="font-size:12px;color:#666;">企业路 [副本→中继→权威] ‖ 私人路 [本机]<br>各自独立超时，云端不阻塞本地</span></span>
      <span style="color:#666;">→</span>
      <span style="background:#fff;border:1px solid #cfc4e6;border-radius:6px;padding:4px 10px;">ACL <strong>预过滤</strong><br><span style="font-size:12px;color:#666;">作为 filter 下发，<u>不可后置</u>（后置会因无权文档挤占 top-k 而崩）</span></span>
      <span style="color:#666;">→</span>
      <span style="background:#fff;border:1px solid #cfc4e6;border-radius:6px;padding:4px 10px;">融合 + 去重<br><span style="font-size:12px;color:#666;"><strong>默认 RRF</strong>（k=60，只用排名，绕开分数不可比）<br>去重键：contentHash 优先 → (vendor,sourceDocId) → docId</span></span>
      <span style="color:#666;">→</span>
      <span style="background:#fff;border:1px solid #cfc4e6;border-radius:6px;padding:4px 10px;">Rerank<br><span style="font-size:12px;color:#666;">输入已过滤 · 走 model-router · <u>云端 rerank 会使私人文本出网</u> · 可关闭并提示</span></span>
      <span style="color:#666;">→</span>
      <span style="background:#fff;border:1px solid #cfc4e6;border-radius:6px;padding:4px 10px;">溯源返回<br><span style="font-size:12px;color:#666;">必带 sourceType（企业/私人）+ stale + 降级级</span></span>
    </div>
    <div style="margin-top:6px;font-size:12px;color:#6b5b8a;">
      <strong>降级链是两条正交轴：</strong>企业路 L0 正常 → L1 仅<strong>企业副本</strong>(stale) → L2 BM25 → L3 显式声明不可用；私人路独立，<strong>永远纯本地、不受网络影响</strong>（对应 A-3 断网全功能）。绝不静默降级，一律发 <code>dasep/rag/degraded</code>。
    </div>
  </div>
</div>
</html>

---

## 9. 建议新增配置项汇总

`store-vector`（补充向量库路径、配额、加密开关）：

```yaml
  db_path:          { type: string,  default: '',    description: 本地向量库文件路径（空=从 dasep-common 取，R5） }
  byo_protocol:     { type: string,  default: 'qdrant', description: BYO 支持的协议（待定，见 §2.3） }
  quota_max_vectors:{ type: number,  default: 2000000, description: 单集合向量数上限 }
  encrypt_replica:  { type: boolean, default: true,  description: 本地企业副本是否加密（需本机数据密钥，见 §4.6） }
```

`rag-bridge`（补充融合与标注）：

```yaml
  fusion_method:        { type: string,  default: 'rrf',  description: rrf | normalized_weighted（后者仅两库 embedding 一致时可用） }
  rrf_k:                { type: number,  default: 60,    description: RRF 平滑常数，对 k 不敏感 }
  dedup_by:             { type: string,  default: 'contentHash', description: contentHash | sourceDocId }
  require_source_label: { type: boolean, default: true,  description: 结果必须标注企业/私人来源（不可关闭） }
  allow_cloud_rerank_for_personal: { type: boolean, default: false, description: 是否允许私人库切片发往云端 rerank（默认否） }
```

> `allow_cloud_rerank_for_personal` 默认 **false** —— 私人笔记默认不出网。这是隐私默认值，要放开需要用户显式操作。

---

## 10. 架构不变量核对（[`plugin.zh.md §9`](./plugin.zh.md)）

| # | 不变量 | 本设计是否满足 | 备注 |
|---|---|---|---|
| `A-1` | 数据面零出网 | ✅ 依赖 `guardrail` 白名单 + `§2.2` 三态 | BYO 端点须显式登记 |
| `A-2` | SaaS 模式本地库可整体清空重建 | ✅ 企业副本 C 类可重建（`DB-3`） | 私人库 B 类**不可**整体清空（是用户资产） |
| `A-3` | 本地模式断网全功能 | ✅ 私人路纯离线独立（§7） | 企业路走 L2/L3 |
| `A-4` | 每个决策只有一个 owner | ✅ 写去哪=ingest / 读什么=rag / 怎么存=store-vector / 切片算法=doc-pipeline | §2.5 裁决表第 4/5/6 条 |
| `A-5` | 依赖图无环 | ✅ `doc-pipeline → store-vector`、`ingest → {pipeline, store}`、`rag → {store, rbac, router}` | |
| `A-6` | 插件可独立启停 | ✅ 全部服务声明可选（R4） | rerank/连接器/副本均可关 |
| `A-7` | 内容零载荷 | ✅ 遥测仅发 `{ level, reason }` | |
| `A-8` | 零存储可验证 | ✅ 模式 A 出网白名单 + 一键自检（`§1.9.3`） | 仅模式 A 成立 |
| `A-9` | 未审核数据不进模型上下文 | ✅ 检索结果经权限过滤后才组装（§6.1） | |
| `A-11` | 所有表已声明类别与权威源 | ✅ §2.4 | |

---

## 11. 待定 / 风险

| # | 事项 | 状态 |
|---|---|---|
| 1 | **`SourceProvider` SPI 契约**未定义（代码中不存在） | **最高优先**，是 §4/§5 的前置 |
| 2 | BYO 是否收敛到单协议（§2.3）——`§3.5`「不做多驱动选择」与 §1.6 四后端的张力 | 需你定 |
| 3 | 企业副本是否加密、用哪把本机密钥（§4.6）——与 [`crypto.zh.md`](./crypto.zh.md) 零落盘设计交互 | 需你定 |
| 4 | 私人库内容是否允许发往云端 embedding/rerank（§3.3、§6.5） | 需你定，默认已设 false |
| 5 | 两库 embedding 模型是否强制统一 | 建议**不强制**（用户有选择权），靠 RRF 容忍差异 |
| 6 | 平台 API 配额需实测（飞书/Confluence 限流严格程度） | 待实测 |
| 7 | 切片策略具体算法（语义边界如何判定） | `doc-pipeline` 已有配置（800/120 token），算法未实现 |
| 8 | ACL 主体归一化映射表（各平台 open_id → 统一 principal） | 需与 `rbac` 协同设计 |
| 9 | SaaS 端无源码（`dasep-saas/api` 只有 Dockerfile） | 云端 API 契约无法在本仓库落地 |
| 10 | 全链路均为空壳 | 上述所有设计**尚无一行实现**，需排期 |
| 11 | **Windows on ARM 无向量库预编译包**（§3.5.1）——LanceDB 与 sqlite-vec 均缺 | **需你定**：列为不支持 / 源码编译（与"一键安装"冲突）/ 引入第三个实现 |
| 12 | **降级路径的中文 BM25 处置**（§3.5.1）——自接分词器补 parity，还是接受"仅语义召回"并显式告知 | **需你定**，倾向接受降级 |
| 13 | **内存型 `CredentialProvider` 的挂载方式**（[`dsh-capability.zh.md §2.8.1`](./dsh-capability.zh.md)）——`credentials` 服务名已被 `credentials-local` 占用 | **需你定**，倾向"包一层，不改 vendored DSH" |


---

## 附录 A · 关键编号速查（引用本文时勿混用）

| 编号 | 出处 | 含义 |
|---|---|---|
| [`plugin.zh.md §0.1 L-1`](./plugin.zh.md) | 架构铁律 | 数据面流量永不上云 |
| [`plugin.zh.md §0.1 L-3`](./plugin.zh.md) | 架构铁律 | **原始文档**永不上云（只上切片+向量） |
| [`plugin.zh.md §0.1 L-6`](./plugin.zh.md) | 架构铁律 | 凭证明文只在本机凭据管理器 |
| [`plugin.zh.md §1.9.1 L0~L3`](./plugin.zh.md) | 降级级（无连字符） | 检索降级四态 |
| [`plugin.zh.md §1.4.3 DB-1~DB-6`](./plugin.zh.md) | 本地库纪律 | 表类别声明、原子性、可清空重建 |
| [`plugin.zh.md §2.1 C-1~C-7`](./plugin.zh.md) | 划分准则 | 单一决策归属、单一数据所有权等 |
| [`plugin.zh.md §3.2 R1~R7`](./plugin.zh.md) | 生命周期 | 禁 import 兄弟插件、服务可选、路径只从 common 取 |
| [`plugin.zh.md §9 A-1~A-12`](./plugin.zh.md) | 架构不变量 | 每期必须逐条核对 |
| [`log.zh.md §9 L-1~L-12`](./log.zh.md) | **日志层** | 与本文无关，勿混 |
