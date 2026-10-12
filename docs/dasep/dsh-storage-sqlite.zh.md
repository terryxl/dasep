# DSH 持久化存储切换 SQLite（配置方案）

> 主题：让 DSH（deepseek-harness，`vendor/deepseek-harness`）的**持久化 KV 存储层**改用 SQLite，并开启 WAL；
> 覆盖本地开发（`dev:all`）与生产客户安装两套形态。
> 状态：**已实施（2026-10-11）** —— `~/.dasep/dsh/storages/sqlite/main.db` 已启用并开启 WAL，
> 会话投影等 domain 数据已落库。下方 §一~§六为当初的方案依据（仍适用）；实施落地与
> DASEP 自有的会话/消息元数据表（`dasep_session_meta` / `dasep_message_meta`）见
> [`dasep-metadata-storage.zh.md`](./dasep-metadata-storage.zh.md)。

---

## 一、背景与目标

DSH 是 DASEP Desktop 的会话/Agent 底座（`pnpm dsh --profile dasep --patch …` 启动）。
本次目标：

1. 把 DSH 的**持久化 KV 存储层**（storage hub，承载会话投影缓存、上下文等）从默认的 JSON 切换为 SQLite；
2. 开启 SQLite **WAL** 模式；
3. 明确本地开发与生产客户安装**两套配置都生效**的方式。

用户已确认的边界（2026-10-11）：

- **仅持久化 KV 层**切 SQLite；**会话日志（对话历史）保持 JSONL**——DSH 无 SQLite 会话日志后端，切换需自研，本轮不做。
- **不改 vendor**；SQLite 优化 PRAGMA 只取 DSH 现成的 `WAL` + 默认值，不追加 `busy_timeout`/`synchronous` 等（要追加需改 `storage-sqlite` 源码，另议）。

---

## 二、DSH 会话存储现状（已读源码确认）

DSH 的"会话存储"分三层，分布在 `vendor/deepseek-harness/packages/`：

| 层 | DSH 服务 | 默认实现 | 默认落点 | 能否切 SQLite |
|---|---|---|---|---|
| **会话日志**（对话历史，事件日志） | `sessionPersistence`（`session-persistence` 抽象） | `session-persistence-jsonl`（JSONL 文件） | `~/.dasep/dsh/sessions` | 否——DSH 只有 JSONL 后端，**无 `session-persistence-sqlite`** |
| **持久化 KV 层**（storage hub，会话投影缓存等） | `storage` + `storage-domain` | `storage-json`（JSON 文件） + `storage-domain.backend: json` | `~/.dasep/dsh/storages` | **是**——已有 `storage-sqlite` 后端，默认 `journal_mode=wal` |
| **会话全文搜索**（FTS） | `session-query-sqlite` | SQLite，但默认 `:memory:` + `openAt: never`（不落盘、不启用） | 内存 | 是（需改 `path` 为文件 + `openAt: first-search`；本轮不启用，属可选增强） |

依据（只读 vendor，不改动）：

- `packages/bundle/base/cordis.patch.yml`：
  - `session-persistence-jsonl` → `root: !!js dshHomePath('sessions')`
  - `storage-json` → `root: !!js dshHomePath('storages')`
  - `storage-domain` → `config: { backend: json }`
  - `session-query-sqlite` → `config: { path: ':memory:', openAt: never }`
  - **没有** `storage-sqlite` 行（后端存在但默认未启用）。
- `packages/storage/storage-sqlite/src/index.ts`：后端注册名 `sqlite`；`Config` 有 `path`（必填）与 `journalMode`（默认 `wal`）。
- `packages/storage/storage-sqlite/src/schema.ts`：`configureDatabase` 只执行两项 PRAGMA——`PRAGMA foreign_keys = ON`、`PRAGMA journal_mode = <WAL|delete|truncate|persist>`；**未设置** `busy_timeout`/`synchronous`/`cache_size`/`wal_autocheckpoint` 等。
- `packages/storage/storage-domain/src/index.ts`：`backend` 是 `z.string()`，路由到 storage hub 上注册的后端名；`backend: 'sqlite'` 即切到 SQLite 后端。
- `packages/bundle/base/package.json`：依赖 `dsh-session-persistence-jsonl`、`dsh-storage`、`dsh-storage-domain`、`dsh-storage-json`，**未依赖** `dsh-storage-sqlite`。

---

## 三、装配链（本地开发 == 生产安装）

DASEP 通过 `scripts/dev-all.js` 装配 DSH，**本地与生产共用同一套 profile + overlay**：

```
pnpm dsh --profile dasep --patch <dasep-desktop/host/dasep-frontend.patch.yml>
```

- **profile "dasep"**：位于 `~/.dasep/dsh/profiles/dasep/cordis.patch.yml`，`bundles: ['@deepseek-ai/dsh-base']`，由 `dev-all` 自动生成（`active-packages` 决定其 insert 行；它只重写"agent-default-model"与"insert"两块，其余顶层行保留）。
- **overlay**：`dasep-desktop/host/dasep-frontend.patch.yml`（仓库文件），以 `--patch` 传入，可 **insert 新行** 与 **覆盖 base 行**。
- **DSH 数据目录**：`~/.dasep/dsh`（`DASEP_DSH_HOME` 可覆盖）。生产安装复用同一插件与 profile 目录，故改动对两种形态**同时生效**。

依赖 link 机制：`dev-all` 把 `config/dsh-web-pkgs.json` 里 `active-packages` / `all-packages` 的包 link 到 `apps/cli/node_modules/@deepseek-ai`，DSH loader 从这里解析 include/insert 行的包。`active-packages` 里的包会写入 profile 的 insert 行（`id+name`，**不能带 config**，且须存在于官方行 id 映射）；`all-packages` 只 link、不写行。

---

## 四、改动点清单（待实施）

> 以下为实施该方案需要改动的 3 个文件 + 1 条装配命令。逐项核对后再执行。

### 1. `config/dsh-web-pkgs.json` —— 让 `storage-sqlite` 可被 DSH 解析

在 **`all-packages`** 数组追加：

```json
"@deepseek-ai/dsh-storage-sqlite"
```

**不要**加进 `active-packages`：`dev-all` 会把 active 包写成 profile 的 insert 行，而 `storage-sqlite` 不在官方 web-app 行 id 映射中，会触发 `modError`（"未在官方 insert 映射中找到行 id"），且 profile 的 insert 行无法携带 config。

### 2. `dasep-desktop/host/dasep-frontend.patch.yml` —— 启用 SQLite 后端 + 切 storage-domain

（a）在 insert 块新增 `storage-sqlite` 行（定义 + 配置，WAL）：

```yaml
- insert:
    # 持久化 KV 层切 SQLite（默认 WAL；会话日志仍是 JSONL，见 dsh-storage-sqlite.zh.md §二）
    - id: storage-sqlite
      name: '@deepseek-ai/dsh-storage-sqlite'
      config:
        path: !!js dshHomePath('storages/sqlite/main.db')
        journalMode: wal
```

（b）在文件顶层（insert 块之外）**覆盖** base 的 `storage-domain` 行，把默认后端切到 `sqlite`：

```yaml
# 覆盖 base：storage-domain.backend json → sqlite（所有 domain 走 SQLite 后端）
- id: storage-domain
  config:
    backend: sqlite
```

> 说明：
> - `path` 建议放在 `dshHomePath('storages')` 之下，与既有 JSON storage 数据同目录聚合；`storage-sqlite` 的 `openDatabase` 会自动 `mkdir` 父目录。
> - `storage-json` 行保留即可（不再路由，无副作用）。
> - **覆盖 base 行**的语法遵循 DSH patch 语义（`web-app/cordis.patch.yml` 同款：按 id 替换整行 config，需 restate 该行拥有的全部 key——`storage-domain` 只有 `backend` 一个 key）。

### 3. 重新装配并验证

```bash
node scripts/dev-all.js --ensure-dsh-env   # link storage-sqlite + 重写 profile（保留非托管行）
# 或直接 pnpm dev:all
```

- 确认 `~/.dasep/dsh/storages/sqlite/main.db` 在 DSH 启动后生成；
- 用 `sqlite3` 查 `PRAGMA journal_mode;` → 期望 `wal`；
- 打开一个会话（触发 projection 写入）后，确认该 db 增长、`session_projcache` 等 domain 表已建。

---

## 五、WAL 与优化（当前结论）

- **WAL**：`storage-sqlite` 的 `journalMode` 默认 `wal`，本方案显式写 `journalMode: wal`，已开启。
- **其余优化 PRAGMA**（`busy_timeout`、`synchronous=NORMAL`、`cache_size`、`wal_autocheckpoint`、`mmap_size` 等）：DSH 的 `storage-sqlite` **当前未设置**，且本轮**不改 vendor**，故保持 SQLite 默认值。
  - 若后续需要追加：改 `vendor/deepseek-harness/packages/storage/storage-sqlite/src/schema.ts` 的 `configureDatabase`（追加 PRAGMA）。此为 vendor 改动，须单独确认，且升级 vendor 时有冲突风险。
  - 候选追加项（参考）：`PRAGMA busy_timeout = 5000`（本地单写者并发小，防锁）、`PRAGMA synchronous = NORMAL`（WAL 下均衡吞吐与持久性）、`PRAGMA cache_size = -16000`（约 16 MiB 页缓存）、`PRAGMA wal_autocheckpoint = 1000`。

---

## 六、风险与注意

1. **JSON 既有数据不迁移**：`storage-domain.backend` 从 `json` 切到 `sqlite` 后，`storage-json` 下已写的数据**不再被读取**（新后端是空库）。本地有历史 projection 数据时，切库等于"丢弃旧投影、从新开始"（派生数据可重建，非用户输入）；如需保留，需自行迁移或接受重算。
2. **`storage-sqlite` 包依赖**：不依赖 dsh-base，必须通过 `all-packages` link；否则 overlay 的 insert 行 import 失败 → 后端不注册 → `storage-domain.backend: sqlite` 打开 domain 时报 `backend-not-found`。
3. **会话日志不受影响**：仍是 JSONL（`~/.dasep/dsh/sessions`）。"会话存储切 SQLite"仅指 KV/投影层，勿误解为对话历史入库。
4. **FTS 全文搜索**默认仍关闭（`session-query-sqlite` 为 `:memory:` + `openAt: never`）。如需启用内容搜索，另配 `path` 为文件 + `openAt: first-search`（本方案未含，属可选增强）。
5. **overlay 覆盖是"按 id 替换整行 config"**：若未来 base 的 `storage-domain` 增加其它 key，覆盖行需同步 restate，否则被替换掉。
