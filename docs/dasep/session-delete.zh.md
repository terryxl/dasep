# 会话（对话）删除实现方案

> 目标：为 DASEP 实现「对话删除」能力。
>
> **原则：尽量不修改 DSH 源码**
>
> （
>
> `vendor/deepseek-harness`
>
> ）。
> 本文为调研结论 + 实现方案 + 改动点清单，供开发落地与评审使用。
> 关联代码路径：
>
> `dasep-desktop/src/services/`
>
> 、
>
> `dasep-desktop/host/`
>
> 、
>
> `vendor/deepseek-harness/packages/`
>
> 。



***

## 1. 调研结论：DSH 没有会话硬删除能力

已逐层核实（未修改的 `vendor/deepseek-harness`）：



| 层      | 现状                                                                                                | 证据                                                                      |
| ------ | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 存储 API | `SessionPersistence` 只有 `create / open / flush / stat / list`，**无 delete**                        | `packages/session/session-persistence/src/index.ts`                     |
| 会话命令   | `session-controller` 只有 `create / rename / fork / prompt / cancel…`，**无删除端点**                     | `packages/api/session-controller/src/commands.ts`                       |
| 工作区命令  | `workspace-controller` 的 `delete` 只删 workspace；会话级只有 `archiveSession / unarchiveSession / pin`    | `packages/api/workspace-controller/src/commands.ts`                     |
| 磁盘数据   | 会话为追加式 JSONL 落盘：`~/.dasep/dsh/sessions/<projectKey>/session-<uuid>/session.v4.jsonl.zstd`，删掉即不可恢复 | 实测磁盘结构 + `session-persistence-jsonl/src/{storage,format,generation}.ts` |
| 归档语义   | 归档 = 把 id 写入 `archivedSessionIds`（存于 DSH storage-domain KV），**只隐藏不删除**，可撤销                        | `packages/workspace/workspace/src/index.ts`                             |

### 关键现状

DASEP 现在所谓的「删除」就是 DSH 归档：



* `dasep-desktop/src/components/AiSidebarWorkspaces.tsx` 的 `doRemoveSession`

  调 `rpc.archiveSession(id, { stopActivity: true })` → 本地移除 → toast「已归档对话，你可以撤销」。

* 磁盘数据一直在，可经 `unarchiveSession` 恢复。

## 2. 数据落点（\~/.dasep/dsh/）



| 路径                                                           | 内容                                                                                                     |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `sessions/<projectKey>/session-<uuid>/session.v4.jsonl.zstd` | 会话正文（v4 格式 + zstd 压缩），追加式、不可变 generation                                                               |
| `storages/sqlite/main.db`                                    | DSH registry KV（workspaceIds /archivedSessionIds/pinnedSessionIds 等）+ DASEP `dasep_` 前缀元数据表（共存，互不碰对方表） |
| `storages/<…>/session_projcache/sessions/<sessionId>.json`   | 会话投影缓存（如启用时存在）                                                                                         |
| `attachments/`                                               | 会话附件（可选清理）                                                                                             |

## 3. 推荐方案（不改 DSH 源码）：DASEP 插件实现真删除

DSH 运行时可被 DASEP 插件（`host/dasep-*.ts`，经 profile patch 挂载、走独立 `dasep-*` RPC channel，模板见 `dasep-meta.ts`）扩展。

新增一个删除通道，编排「停活 → 归档 → 删文件 → 清缓存 / 元数据」：



1. **停活 + 归档**：复用 DSH 既有 `workspace/archiveSession(id, { stopActivity: true })`（停止运行中的 turn /job/subagent /schedule，并把会话移出列表）。

2. **删会话文件**：定位并删除 `sessions/*/session-<uuid>/` 目录（按 id 匹配即可，无需复刻 projectKey 编码规则）。

3. **清投影缓存**（幂等，不存在则跳过）：**sqlite 后端**（现行）经 `sessionProjectionCache` 已打开的 `sessions` 表（storage-domain KvTable）`delete('session-<id>')` —— 走 DSH 自己的写链，主库行（`u_session_projcache_sessions`）与内存 records 一起收敛；json 后端的历史残留文档 `session_projcache/sessions/session-<id>.json` 一并删除。**不直连 main.db 改表**：绕过域层会让 DSH 的内存 records 与磁盘失同步，同 key 的后续 put 还会把旧行写回来。

4. **清 DASEP 元数据**：复用 `deleteSessionMeta`（`dasep_session_meta` + `dasep_message_meta` 两条 DAO 路径）。

5. **可选**：清理 `attachments/` 中的会话附件；清理 registry KV 中的归档残留（`KvTable.delete(key)` 可用，不清理则重启后由索引重建自然消除）。

### 流程图



```
<div style="width:100%;box-sizing:border-box;font-family:'Segoe UI',system-ui,'Microsoft YaHei',sans-serif;background:#f7f8fa;padding:16px;color:#1f2329;">
  <div style="font-size:15px;font-weight:600;margin-bottom:4px;">对话删除：不改 DSH 源码的实现链路与改动点</div>
  <div style="font-size:12px;color:#646a73;margin-bottom:12px;">绿=复用已有能力　红=本次新增/修改（全部在 DASEP 侧）　灰=DSH 源码（不动）　虚线=可选</div>
  <svg viewBox="0 0 960 560" width="100%" xmlns="http://www.w3.org/2000/svg" style="background:#fff;border:1px solid #e5e6eb;border-radius:8px;">
    <rect x="20" y="40" width="290" height="420" rx="6" fill="#f5f7fa" stroke="#dfe2e7"/>
    <rect x="330" y="40" width="180" height="420" rx="6" fill="#f5f7fa" stroke="#dfe2e7"/>
    <rect x="530" y="40" width="410" height="420" rx="6" fill="#f5f7fa" stroke="#dfe2e7"/>
    <text x="32" y="30" font-size="13" font-weight="700" fill="#1f2329">DASEP Desktop 前端</text>
    <text x="342" y="30" font-size="13" font-weight="700" fill="#1f2329">RPC 通道</text>
    <text x="542" y="30" font-size="13" font-weight="700" fill="#1f2329">Host 插件层（DASEP 侧新增）</text>

    <rect x="36" y="52" width="258" height="58" rx="6" fill="#fff" stroke="#f5222d" stroke-width="1.6"/>
    <text x="46" y="72" font-size="12.5" font-weight="600" fill="#1f2329">AiSidebarWorkspaces.tsx</text>
    <text x="46" y="90" font-size="11" fill="#646a73">会话行「删除」→ 确认弹窗 → 真删</text>
    <rect x="36" y="122" width="258" height="58" rx="6" fill="#fff" stroke="#f5222d" stroke-width="1.6"/>
    <text x="46" y="142" font-size="12.5" font-weight="600" fill="#1f2329">sessionListStore.ts</text>
    <text x="46" y="160" font-size="11" fill="#646a73">删除后本地移除 / deletedIds 标记</text>
    <rect x="36" y="192" width="258" height="58" rx="6" fill="#fff" stroke="#f5222d" stroke-width="1.6"/>
    <text x="46" y="212" font-size="12.5" font-weight="600" fill="#1f2329">dsh/client.ts + types.ts</text>
    <text x="46" y="230" font-size="11" fill="#646a73">新增 deleteSession(sessionId)</text>
    <rect x="36" y="262" width="258" height="44" rx="6" fill="#fff" stroke="#52c41a" stroke-width="1.4"/>
    <text x="46" y="280" font-size="12.5" font-weight="600" fill="#1f2329">archiveSession / deleteSessionMeta</text>
    <text x="46" y="295" font-size="11" fill="#646a73">已有封装，删除流程直接复用</text>

    <rect x="346" y="52" width="148" height="58" rx="6" fill="#fff" stroke="#52c41a" stroke-width="1.4"/>
    <text x="356" y="72" font-size="12.5" font-weight="600" fill="#1f2329">dasep-session/delete</text>
    <text x="356" y="90" font-size="11" fill="#646a73">新 channel（仿 dasep-meta 模式）</text>
    <rect x="346" y="122" width="148" height="44" rx="6" fill="#fff" stroke="#52c41a" stroke-width="1.4"/>
    <text x="356" y="140" font-size="12" font-weight="600" fill="#1f2329">workspace/archiveSession</text>
    <text x="356" y="155" font-size="11" fill="#646a73">DSH 既有端点（停活+归档）</text>

    <rect x="546" y="52" width="378" height="58" rx="6" fill="#fff" stroke="#f5222d" stroke-width="1.6"/>
    <text x="558" y="70" font-size="12.5" font-weight="600" fill="#1f2329">host/dasep-session-delete.ts（新增插件）</text>
    <text x="558" y="87" font-size="11" fill="#646a73">cordis 插件：apply + webServer.register，挂载进 DSH 运行时</text>
    <text x="558" y="102" font-size="11" fill="#646a73">config/plugins 清单注册</text>

    <rect x="546" y="124" width="378" height="70" rx="6" fill="#fff" stroke="#52c41a" stroke-width="1.4"/>
    <text x="558" y="144" font-size="12.5" font-weight="600" fill="#1f2329">① 停活 + 归档</text>
    <text x="558" y="162" font-size="11" fill="#646a73">workspace/archiveSession(id, stopActivity:true)</text>
    <text x="558" y="177" font-size="11" fill="#646a73">停止 turn/job/subagent/schedule，移出侧栏</text>

    <rect x="546" y="206" width="378" height="70" rx="6" fill="#fff" stroke="#f5222d" stroke-width="1.6"/>
    <text x="558" y="226" font-size="12.5" font-weight="600" fill="#1f2329">② 删除会话磁盘文件</text>
    <text x="558" y="244" font-size="11" fill="#646a73">rm sessions/&lt;projectKey&gt;/session-&lt;uuid&gt;/</text>
    <text x="558" y="259" font-size="11" fill="#646a73">含 session.v4.jsonl.zstd（追加式存储，删即消失）</text>

    <rect x="546" y="288" width="378" height="58" rx="6" fill="#fff" stroke="#52c41a" stroke-width="1.4"/>
    <text x="558" y="308" font-size="12.5" font-weight="600" fill="#1f2329">③ 清 DASEP 元数据</text>
    <text x="558" y="326" font-size="11" fill="#646a73">dasep_session_meta + dasep_message_meta（复用 DAO）</text>

    <rect x="546" y="358" width="378" height="44" rx="6" fill="#fff" stroke="#646a73" stroke-width="1.2" stroke-dasharray="5,4"/>
    <text x="558" y="377" font-size="12" fill="#1f2329">④ 可选：清理 attachments/ + registry 归档残留</text>
    <text x="558" y="393" font-size="11" fill="#646a73">重启后 registry 重建索引，残留无害</text>

    <rect x="20" y="472" width="920" height="72" rx="6" fill="#f0f5ff" stroke="#c9d8f5"/>
    <text x="32" y="492" font-size="13" font-weight="700" fill="#1f2329">数据落点（~/.dasep/dsh/，删除后磁盘即释放）</text>
    <text x="32" y="512" font-size="11.5" fill="#333">sessions/&lt;projectKey&gt;/session-&lt;uuid&gt;/session.v4.jsonl.zstd（会话正文）</text>
    <text x="32" y="530" font-size="11.5" fill="#333">storages/sqlite/main.db（DSH registry KV + dasep 元数据表共存）　attachments/（可选）</text>

    <defs><marker id="arw" markerWidth="9" markerHeight="9" refX="7" refY="3" orient="auto"><path d="M0,0 L8,3 L0,6 z" fill="#1f2329"/></marker></defs>
    <line x1="294" y1="81" x2="344" y2="81" stroke="#1f2329" stroke-width="1.5" marker-end="url(#arw)"/>
    <line x1="420" y1="110" x2="420" y2="120" stroke="#1f2329" stroke-width="1.5" marker-end="url(#arw)"/>
    <line x1="494" y1="81" x2="544" y2="81" stroke="#1f2329" stroke-width="1.5" marker-end="url(#arw)"/>
    <line x1="735" y1="122" x2="735" y2="194" stroke="#1f2329" stroke-width="1.5" marker-end="url(#arw)"/>
    <line x1="735" y1="276" x2="735" y2="286" stroke="#1f2329" stroke-width="1.5" marker-end="url(#arw)"/>
    <line x1="735" y1="346" x2="735" y2="356" stroke="#1f2329" stroke-width="1.5" marker-end="url(#arw)"/>
    <line x1="735" y1="402" x2="735" y2="470" stroke="#646a73" stroke-width="1.5" marker-end="url(#arw)"/>
    <line x1="165" y1="306" x2="165" y2="470" stroke="#646a73" stroke-width="1.5" stroke-dasharray="5,4" marker-end="url(#arw)"/>
  </svg>
</div>
```

## 4. 改动文件清单



| # | 文件                                                             | 改动                                                                                                      | 性质          |
| - | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ----------- |
| 1 | `dasep-desktop/host/dasep-session-delete.ts`                   | **新增**插件：`dasep-session/delete` 端点，编排 ①→⑥ 各步（参照 `dasep-meta.ts` 的 `apply/effect/webServer.register` 模板）；另提供 `listDeleted` / `clearDeleted`（全局删除墓碑读写，见 §5.4） | 新增（DASEP 侧） |
| 2 | `dasep-desktop/host/dasep-frontend.patch.yml`                  | 在 overlay insert 块注册新插件行（`dasep-session-delete`，本地 URL 加载，无需 web-pkgs 清单）                           | 修改（DASEP 侧） |
| 3 | `dasep-desktop/src/services/client.ts`                              | `DasepClient` 加 `deleteSession(sessionId)` / `listDeletedSessions()` / `clearDeletedSessions(ids)`（返回内联，无需改 types.ts）                  | 修改（DASEP 侧） |
| 4 | `dasep-desktop/src/components/AiSidebarWorkspaces.tsx`         | 会话行新增「删除」确认弹窗（复用 `ConfirmDialog`）→ `deleteSession` → 本地移除；删除当前打开的会话后**跳回首页**（不再自动新建会话）；**归档 / 撤销归档流程原样保留**                    | 修改（DASEP 侧） |
| 5 | `dasep-desktop/src/components/SessionRow.tsx` / `workspace/WorkspaceExplorer.tsx` | 会话行菜单新增「删除」（danger + 垃圾桶图标，二次确认）；「归档」「撤销归档」菜单项保留                                  | 修改（DASEP 侧） |
| 6 | `dasep-storage/src/db/meta-store.ts`                          | `ISessionMetaStore.remove` 从「兼容空操作」改为真删行（`DELETE FROM dasep_session_meta`）；归档流程不调用它，行保留供撤销恢复       | 修改（DASEP 侧） |
| 7 | `dasep-common/src/types/storage.types.ts`                     | `ISessionMetaStore.remove` 注释同步为「真删、幂等」语义                                                                  | 修改（DASEP 侧） |
| — | `vendor/deepseek-harness/**`                                   | **不改动**（前端 `sessionListStore.ts` 复用现有 `markSessionLocallyDeleted`，无需改动）                             | 不动          |

> **2026-10-14 增补（两轮）**：
> ① `sessionListStore.ts` 真删除路径新增 `markSessionDeleted`（墓碑，localStorage 持久化），原因见 §5.2 第 1 条的实测修正（`session/list` 的 live 分支会让已删会话在 DSH 重启前一直被返回）。归档路径仍用 `markSessionLocallyDeleted` 不变。
> ② 墓碑**升级为宿主侧全局落盘**（`host/dasep-session-delete.ts` 写 `<dasep home>/session-tombstones.json`，新增 `dasep-session/listDeleted` / `clearDeleted` 端点），前端 localStorage 那份降级为**并集的一层**。原因：墓碑只在 localStorage 里时，`1420`（dev）、`18818`（DSH 入口）、Tauri 壳是**三个 origin，各存一份**，换入口 / 清缓存即失效；且"过期清理"曾把判据写错（传过滤后的列表 ⇒ 僵尸必然不在里面 ⇒ 墓碑当场被清）导致删完刷新又回来。详见 §5.4。

## 5. DSH 的会话缓存与对删除的影响

### 5.1 DSH 有哪些会话缓存



| 缓存                                                                            | 存储位置                                                                         | 性质                                                                                                                                                               |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 持久化投影缓存 `sessionProjectionCache`（`packages/session/session-projection-cache`） | storage 根下 `session_projcache/sessions/<sessionId>.json`（per-record，每会话一个文档） | 会话标题 / 统计 / 目标等投影的折叠检查点。**非权威**（"fold shortcut, never an authority"），记录绑定 log identity（formatVersion /createdAt/cwd /isSeeded），读时校验不匹配即丢弃；坏记录走 `backup-and-skip` |
| 内存态：live sessions、projection registry、脏标记                                     | 进程内存                                                                         | 进程重启即消失                                                                                                                                                          |

> `storageDomain`
>
>  KV（存 
>
> `archivedSessionIds`
>
> 、workspace 索引）是
>
> **权威状态**
>
> ，不是缓存，见第 2、3 节。

### 5.2 对删除的影响



1. **不会让被删会话「复活」**：列表 / 工作空间索引从 `sessionPersistence`（扫描 session log 文件）重建，缓存不是权威；log 文件删除后，缓存记录读时 identity 对不上 → 视为未缓存 → 无害。

   **⚠️ 2026-10-14 实测修正：这条只对持久化分支成立，`session/list` 还有 live 分支，且 live 会话删文件后不会消失。** `session/list` 的真实取数路径是 `session-controller/src/list.ts#ApiSessionList.list()` → `session-query/src/corpus.ts#SessionCorpus.listSessions()`，取数 = **持久化扫描 ∪ live 会话**：

   * 持久化分支：`session-persistence-jsonl#list()` 每次扫盘 + `pendingEntries()`（本进程「已创建未落盘」会话）——文件删了确实就没了；
   * **live 分支：`ctx.sessions.list()` 对本进程 attach 过的会话对象无条件收录**。`archiveSession` 只停活动 + 把会话移出分组界面（registry 归档集合），**不把 live 对象从 `ctx.sessions` 驱逐**（`core/session/src/index.ts` 的 `detachEntered` 是私有方法，无公开 API，见 §7 方案 C 注）。

   于是：**只要会话在本 DSH 进程内被打开过一次，删掉文件后 `session/list` 在 DSH 重启前仍会返回它**（僵尸记录），前端一刷新列表它就「复活」，点击还会把会话重新 attach（重开 → 回到 live 集合 → 彻底复活）。2026-10-14 实测：两个会话的目录 / 投影缓存行 / 元数据全部删除成功，`session/list` 仍返回两条，20:21 被浮层重新打开了一次。

   **缓解（已在 DASEP 侧落地，见 §5.4）**：真删除落**两层墓碑**——宿主侧全局落盘（`<dasep home>/session-tombstones.json`，跨 origin / 清缓存都在）+ 本 origin localStorage；`fetchAll` 取两者**并集**过滤 `session/list` 结果。归档路径（可撤销）继续走 `markSessionLocallyDeleted`，**不**记墓碑，否则浮层「已归档」行与撤销归档会失效。彻底清除僵尸仍需重启 DSH 进程（registry 从磁盘重建，且此时会话目录已删 ⇒ 持久化分支也不再返回它）。

2. **孤儿缓存会残留**（已处理）：删除流程第 ③ 步「清投影缓存」同时清 sqlite 域行（`u_session_projcache_sessions`，经 `sessionProjectionCache` 的 KvTable.delete）与 json 后端历史残留文档；服务未就绪/单步失败不阻断删除（非权威缓存，读时 identity 校验自失效），但会落日志。

   **会话键必须用「全键」形态，且只规范化一次**（2026-10-14 实测踩过双前缀坑）：前端传来的 `sessionId` 本身就是全键 `session-<uuid>`（与目录名、域 key、workspace `sessionIds` 同形态）。删除桥的 handler 入口用 `canonicalSessionKey()` 统一规范化（裸 uuid 自动拼前缀、全键原样），后续目录名 / json 文件名 / KvTable.delete **直接用规范键**。此前三处写成 `session-${sessionId}` 对全键输入叠出 `session-session-…`，目录与域行**全部静默不命中**，而 `clearMeta`（用原样键）却删成功——表现恰是「我们的 `dasep_*` 表清了、DSH 的目录和 `u_session_projcache_sessions` 行都在」且全程无报错日志。回归用例见 `.workbuddy/scratch/probe-session-delete-e2e.mjs`（场景 B = 全键入参）。

   **取服务只能走安全读**（否则整桥挂掉，实测踩过）：cordis 的 `ctx` 是惰性代理，`sessionProjectionCache` **没写进本插件 `export const inject`**，直读 `ctx.sessionProjectionCache` 会抛 `Error: cannot get property "sessionProjectionCache" without inject`（`vendor/cordis/src/reflect.ts:144`）；`apply` 里任何一处未捕获的抛出都会让**整个插件装配失败**——表现是 `dsh: warning: N entries did not activate` + 删除通道整条不注册（前端 delete 变成 400/404）。正确写法：四条递进策略 `ctx.get?.(name)` → `ctx.get?.(name, false)` → `ctx.root?.get?.(name)` → `ctx.name`（会抛，兜底），每条单独 try/catch、失败记 debug；取不到再 `ctx.inject([name], cb)` 排队等，并额外留一个「请求期再解析一次」的兜底（inject 回调可能永不触发 → 静默永久失效）。同理**不要**为了「安全」把非核心依赖写进模块级 `inject`：服务缺席时整桥 pending（`preset-dasep` 就是这种 pending 态），连删除都做不了。

3. **内存态由 stopActivity 兜底**：删除前 `archiveSession(stopActivity:true)` 已把 live session 停掉，避免删文件撞上正在写 / 读的会话。

4. **registry KV 残留可彻底清理**：`KvTable.delete(key)`（`packages/storage/storage-domain/src/domain.ts`）可用；不清理则重启后 registry 从文件重建索引，残留 id 自然消失，无害。

5. **全文搜索索引不需要清、也不该清**：会话搜索索引是 `session-query-sqlite` 的**独立派生库**（配置项 `path`），不在 `storages/sqlite/main.db`。它每次查询前都用 `persistence.list()` 对账（`SqliteSessionQueryEngine._reconcile()`），索引里有、会话日志文件里没有的条目会被自动删除并推进 `search_state.global_generation` —— 删掉会话目录后索引即自行收敛。绕过服务直接连库改还会漏掉 generation 递增（游标有效性靠它），反而制造不一致。另外本项目 profile 里搜索是**关闭**的：base 与 web-app 两层都是 `path: ':memory:'` + `openAt: 'never'`，一个 `persisted_*` 表都不会建。

### 5.3 实况提示

开发机 `~/.dasep/dsh/storages/` 现已由 storage-sqlite 后端建库（`storages/sqlite/main.db`，含 `u_workspace_workspaces` / `u_session_projcache_sessions` 等域表 + `dasep_*` 元数据表）；`storages/session_projcache/sessions/*.json` 是早期 json 后端留下的**历史残留**（键名 = `session-<uuid>`）。同理 `sessions/` 下会话目录名也是 `session-<uuid>`（DSH 会话键统一带 `session-` 前缀）。

因此新插件的缓存 / 元数据清理逻辑**必须容错**（文件 / 目录不存在直接跳过），不能成为删除的硬前置。

### 5.4 「已删除」全局墓碑（真删除的唯一可靠标记）

删除是**绕过 DSH 删磁盘文件**，而 `session/list` 会并入 DSH 进程内的 live 会话（§5.2 第 1 条），
DSH 又没有驱逐会话的远端 API ⇒ 「删过」这件事**只能由 DASEP 自己记住**，并在列表侧过滤掉。

| 层  | 位置                                                                    | 生效范围                                       |
| -- | --------------------------------------------------------------------- | ------------------------------------------ |
| 全局 | `<dasep home>/session-tombstones.json`（`host/dasep-session-delete.ts` 读写） | 宿主落盘：跨 origin、跨浏览器、清缓存都在；侧栏与工作空间浮层共用同一份结果   |
| 本机 | `localStorage["dasep.sessionList.deletedTombstones"]`                  | 只在本 origin 有效（dev `1420` / DSH `18818` / Tauri 壳是三个 origin，各一份） |

* **写**：删除桥在返回成功**之前**登记全局墓碑（步骤 6）；前端 `markSessionDeleted` 同时写 localStorage。
* **读**：前端 `fetchAll()` 并行取 `session/list` + `dasep_session_meta` + `dasep-session/listDeleted`，
  用两层墓碑的**并集**过滤。取墓碑失败返回 `null` ⇒ 保留内存里那份、本轮不做清理（避免一次网络抖动让僵尸全回来）。
* **过期清理（prune）**：判据只有一条 —— **「DSH 是否还返回该 id」**，而只有前端看得见 `session/list`，
  所以由前端把过期 id 报给宿主（`dasep-session/clearDeleted`），宿主只按 id 删自己文件里的记录。
  DSH 重启后僵尸消失即触发，墓碑不会永久累积。
* **踩坑（务必保持现状）**：`pruneTombstones()` 的入参必须是**未过滤的服务端原始结果**。
  曾经传的是过滤后的 `visible` —— 僵尸被墓碑滤掉后必然不在 `visible` 里 ⇒ 被误判「已过期」当场清掉 ⇒
  墓碑等于没记，下一次刷新（或换 origin 打开）僵尸就回来，且**全程无报错**。「过期」= 服务端不返回，≠ 界面不显示。
* **手工补录**：某条会话「文件 / 元数据都删干净了但界面还在」时，直接往该文件里加一条
  `"session-<uuid>": <毫秒时间戳>`，刷新页面即生效（宿主桥重启一次后其读接口才可用）。

## 6. 风险与注意事项



* **并发写**：删除前必须已归档且无运行活动（`archiveSession` 的 `stopActivity` 已兜底），避免删除正在追加的文件。

* **一致性**：删文件后 live follow 流 / 投影缓存可能短暂持有该会话；删除后让前端断开 follow 并刷新列表；重启后 DSH registry 自动重建索引，不会复活。**⚠️ 2026-10-14 修正：「刷新列表」本身不会让 `session/list` 停止返回已删会话 —— 它的 live 分支在 DSH 重启前一直收录本进程 attach 过的会话（见 §5.2 第 1 条修正）。刷新前必须先有前端墓碑过滤（`markSessionDeleted`），否则刷新 = 把僵尸拉回界面。**

* **撤销语义**：如需「可撤销删除」，走「归档 + 30 秒内撤销」两段式，撤销仅调 `unarchiveSession`；超时后后台真删。

* **幂等**：所有清理步骤对「会话不存在 / 文件不存在」均需幂等返回成功。

## 7. 备选方案



| 方案       | 做法                                                                | 代价                     |
| -------- | ----------------------------------------------------------------- | ---------------------- |
| A（快速上线）  | 只改前端：删除 = 归档 + `deleteSessionMeta`，文案改「删除」、去掉撤销                   | 磁盘不释放，仍是软删除            |
| B（推荐，本文） | DASEP 插件真删：归档 → 删文件 → 清缓存 / 元数据 → 可选清附件 / KV                      | 需新增 1 个插件 + 前端 4 处小改   |
| C（保底）    | 改 DSH 源码加原生 `session/delete` 端点（stop → registry 移除 → 存储层删文件 → 广播） | 最干净，但违反「尽量不改 DSH 源码」原则 |