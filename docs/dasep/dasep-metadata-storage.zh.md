# DASEP 会话 / 消息元数据存储（SQLite）

> 主题：为「会话改标题、置顶，消息打标签、收藏、加入/移出模型上下文」等交互提供本地元数据，
> 与 DSH **共用同一个 SQLite**（`~/.dasep/dsh/storages/sqlite/main.db`），通过 `dasep_session_meta`
> / `dasep_message_meta` 两张表落地。配套 DAO（`dasep-storage`）与 RPC（`/api/dasep-meta/*`）。
> 状态：**已实施（2026-10-11）**。

---

## 一、背景与目标

聊天窗口需要对**会话**与**每一条消息**做个性化标记与整理：

- 会话：改标题、置顶/取消置顶、软删除（左侧工作空间/会话列表）。
- 消息：打标签（原始材料 / 待复核 / 重点条款）、收藏、加入/移出「模型上下文」、摘要。

这些是 DASEP 自己的偏好，不属于 DSH 的会话事件/投影；且必须落到**本地持久化**（重启不丢）。
因此新增两张元数据表，与 DSH 会话存储共库。

关键前提（已与用户确认）：

- **会话/消息 Id 由 DSH 提供**：会话 Id = DSH sessionId；消息 Id = DSH MessageId（`assistant/message` / `user/message` 事件的 `data.message.id`）。前端消息条目在未定稿时用乐观/流式 Id（`rpc:*` / `stream:*`），定稿后 `messageId` 即 DSH MessageId，可落库。
- **与 DSH 共用一个 SQLite**：复用 DSH `storage-sqlite` 已打开的 `main.db`，不另开库。用 `dasep_` 前缀避开 DSH 的 `units` / `u_*` 表，不碰其 `user_version`。
- **数据库读写方法单独暴露、可复用**：连接/事务/建表/查询收在 `dasep-storage`（`SqliteAppDb` / `IAppDb`），两套元数据表共用，未来 DASEP 自己的本地 SQLite 也复用同一套能力。

---

## 二、表结构（真实 schema，`dasep-storage/src/db/meta-schema.ts`）

```sql
CREATE TABLE IF NOT EXISTS dasep_session_meta (
    session_id  TEXT    NOT NULL,          -- DSH 会话 Id
    user_title  TEXT,                      -- 用户重命名标题；NULL=未命名
    pinned      INTEGER NOT NULL DEFAULT 0, -- 1=置顶
    deleted     INTEGER NOT NULL DEFAULT 0, -- 1=软删除（会话删除治理）
    extra       TEXT    NOT NULL DEFAULT '{}',
    version     INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (session_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS dasep_message_meta (
    session_id  TEXT    NOT NULL,          -- DSH 会话 Id
    message_id  TEXT    NOT NULL,          -- DSH MessageId
    tags        TEXT    NOT NULL DEFAULT '[]', -- 标签 id 数组（JSON 字符串）
    favorite    INTEGER NOT NULL DEFAULT 0,     -- 1=收藏
    in_context  INTEGER NOT NULL DEFAULT 1,     -- 1=加入模型上下文（默认加入）
    summary     TEXT,                            -- 摘要
    extra       TEXT    NOT NULL DEFAULT '{}',
    version     INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    updated_at  INTEGER NOT NULL DEFAULT (strftime('%s','now') * 1000),
    PRIMARY KEY (session_id, message_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_dasep_msg_favorite ON dasep_message_meta (session_id, favorite);
CREATE INDEX IF NOT EXISTS idx_dasep_msg_session   ON dasep_message_meta (session_id);
```

> 说明：`pinned` 就是「是否置顶」的简单布尔（1/0），不存时间戳；`tags` 存 JSON 数组字符串
> （`['raw','review']`），DAO 层读写时归一为 TS 数组；`deleted` 用于会话软删（删除治理，见
> [`desktop.zh.md`](./desktop.zh.md) 的会话删除一节）。

---

## 三、初始化（幂等建表，与 DSH 建库联动）

`dasep-storage/src/db/meta-schema.ts` 的 `ensureMetaSchema(db)`：

1. **首次启动**：宿主先确保 DSH `storage-sqlite` 的 `main.db` 存在并已打开（复用其连接，见 §四），
   再执行本 DDL 建两张表。
2. **判表是否存在**：查 `sqlite_master`，两张表**都在则跳过**（`CREATE TABLE IF NOT EXISTS` 天然幂等）；
   只有一张或缺表才执行建表 DDL。
3. **列迁移**：表已存在时核对 `PRAGMA table_info`，缺 `deleted` 列（历史表）则 `ALTER TABLE … ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0`。

> 用户明确要求：**首次启动先触发 DSH 把库创建出来，再执行我们的 SQL；务必判断表是否存在，存在就不创建。**

---

## 四、数据库连接复用（dasep-storage）

- `dasep-storage/src/db/sqlite-app-db.ts` —— `SqliteAppDb`（`IAppDb`）：持有与 DSH 共用库的**持久连接**，
  打开时做连接级 PRAGMA；`exec` / `query` / 事务统一从这里走。
- `dasep-storage/src/db/meta-store.ts` —— `MetaStore`：会话/消息元数据的 DAO，只通过 `IAppDb` 读写，
  **不直接操作 `node:sqlite`**。
- 目标：DSH 存储层与 DASEP 元数据表共用同一进程内的 SQLite 连接能力；未来 DASEP 自己的本地 SQLite
  也复用 `IAppDb`，两套不重复实现。

DAO 能力（`MetaStore`）：
- **会话**：`get(sessionId)` / `setTitle` / `setPinned` / `list`（置顶组 + 全部）/ `remove`（软删）。
- **消息**：`get(sessionId, messageId)` / `listBySession` / `setTags` / `setFavorite` / `setInContext` / `setSummary` / `remove` / `removeBySession`。

---

## 五、RPC 暴露（/api/dasep-meta/*）

宿主 `dasep-desktop/host/dasep-meta.ts` 注册 prefix 路由 `/api/dasep-meta`（与 `/api/dasep`、
`/api/dasep-workspaces`、`/api/dasep-config` 并列；最长前缀优先，官方 `/api` 永不命中它，故自己调
`connection.requestRejection` 鉴权，见 `ctx-injections.zh.md` / `tools-api.zh.md` 同款机制）。

方法 = `dasep-meta/<store>/<fn>`：

| store | 方法 | 说明 |
|---|---|---|
| `session` | `get` / `setTitle` / `setPinned` / `list` / `remove` | 会话标题 / 置顶 / 软删 / 列表（含置顶组） |
| `message` | `get` / `listBySession` / `setTags` / `setFavorite` / `setInContext` / `setSummary` / `remove` / `removeBySession` | 消息标签 / 收藏 / 上下文 / 摘要 |

前端经 `createDasepClient()`（`dasep-desktop/src/services/client.ts`）封装信封调用，方法挂进客户端对象，
业务层（左侧会话列表、聊天消息操作行）直接 `client.session.setTitle(...)` / `client.message.setTags(...)`。

---

## 六、前端接入（已落地）

- **左侧会话列表**（`AiSidebarWorkspaces` / `SessionRow`）：重命名 → `session.setTitle`；置顶/取消 → `session.setPinned`；
  显示用重命名后的标题（有则优先）；「置顶组」在前。
- **聊天消息操作行**（`ChatHistory`）：标签 → `message.setTags`（多选，最多 6 字）；收藏 → `message.setFavorite`；
  加入/移出模型上下文 → `message.setInContext`；摘要按钮 → `message.setSummary`。
- **会话软删**：`session.remove` 落 `deleted=1`，与 DSH 会话删除联动（删除治理见 `desktop.zh.md`）。
- 删除会话时同步删该会话下 `dasep_message_meta` 全部行（`removeBySession`）。

---

## 七、相关文档

- DSH 存储层切 SQLite 的配置方案与 WAL：`dsh-storage-sqlite.zh.md`
- RPC 信封 / 鉴权 / 前缀机制：`tools-api.zh.md`、`ctx-injections.zh.md`
- 会话/消息删除治理、会话列表：`desktop.zh.md`
