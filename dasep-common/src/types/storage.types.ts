/**
 * dasep 存储抽象接口（契约层，只写类型，无实现）。
 *
 * 具体实现位于独立顶层包 `dasep-storage`；本包（dasep-common）只定义契约。
 * 插件/业务代码仅依赖这里的类型，运行时由宿主（dasep-desktop/cli）注入实现实例，
 * 插件禁止直接 import `dasep-storage` 或自己 new sqlite。
 */

/** 核心业务数据库抽象。SqliteAppDb 实现；封装打开、迁移、事务、查询、关闭。 */
export interface IAppDb {
    /** sqlite 文件绝对路径 */
    readonly dbPath: string
    /** 打开数据库（幂等）；必要时自动建表/迁移 */
    open(): Promise<void>
    /** 执行版本化迁移（DDL/初始化数据） */
    migrate(): Promise<void>
    /** 事务包装：函数内抛错则回滚 */
    transaction<T>(fn: () => Promise<T>): Promise<T>
    /** 执行写 SQL（INSERT/UPDATE/DELETE/DDL），params 为 `?` 占位参数 */
    exec(sql: string, params?: unknown[]): Promise<void>
    /** 执行查询，返回行数组 */
    query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
    /** 关闭数据库连接 */
    close(): Promise<void>
}

/** 文件缓存抽象。LruFileCache 实现；支持 TTL、LRU 淘汰、可被安全清空。 */
export interface IFileCache {
    /** 缓存根目录绝对路径 */
    readonly cacheDir: string
    /** 按 key 取缓存内容；未命中返回 undefined */
    get(key: string): Promise<Buffer | undefined>
    /** 写入缓存；ttlMs 可选，过期后可被 prune 清理 */
    set(key: string, data: Buffer | string, ttlMs?: number): Promise<void>
    /** key 是否存在（含未过期校验） */
    has(key: string): Promise<boolean>
    /** 删除单个 key；返回是否删除成功 */
    delete(key: string): Promise<boolean>
    /** 清空整个缓存目录 */
    clear(): Promise<void>
    /** 按 LRU 策略淘汰，直到占用不超过 maxBytes 且无超过 maxAgeMs 的条目；返回清理条目数 */
    prune(maxBytes?: number, maxAgeMs?: number): Promise<number>
}

/** 配置存储抽象。JsonConfigStore 实现；json/yaml 读写、section 化。 */
export interface IAppConfigStore {
    /** 配置根目录绝对路径 */
    readonly configDir: string
    /** 读取某个 section（一个配置文件）整体 */
    read<T = Record<string, unknown>>(section: string): Promise<T | undefined>
    /** 读取某个 key（点分路径，如 "ui.theme"），无则返回 fallback */
    get<T>(key: string, fallback?: T): Promise<T>
    /** 合并写某个 key 到所属 section */
    set<T>(key: string, value: T): Promise<void>
    /** 覆盖写某个 section（整个文件） */
    write(section: string, value: unknown): Promise<void>
    /** 删除某个 key */
    remove(key: string): Promise<void>
}

// ============================================================================
// 会话 / 消息元数据（与 DSH 共用 SQLite，dasep_ 表）
// ----------------------------------------------------------------------------
// 用途：会话级改标题 / 置顶，消息级标签 / 收藏 / 模型上下文 / 摘要。
// 键：会话 = SessionId；消息 = MessageId（= DSH 消息事件 data.message.id）。
// 表由 dasep-storage 创建（dasep_session_meta / dasep_message_meta）；
// 本文件只定义类型契约，DAO 实现（复用 IAppDb/SqliteAppDb）在 dasep-storage 注入。
// ============================================================================

/** dasep_session_meta 行（会话元数据） */
export interface SessionMetaRow {
    session_id: string
    /** 用户自定义标题（覆盖 DSH 默认标题）；null=未改 */
    user_title: string | null
    /** 是否置顶：0 否 / 1 是 */
    pinned: number
    /**
     * 会话模式：`chat` 仅聊天 / `task` 任务模式（见 `chat-mode-store.ts`）。
     * 存量行由 DB 默认值补 `task`；DAO 归一化脏值为 `task`。
     */
    chat_mode: string
    /**
     * 对话级「工作空间」选择：CurrentWorkspace 的 JSON 序列化字符串；null=未设置（走默认）。
     * 只影响本会话，不写全局默认。
     */
    workspace: string | null
    /**
     * 对话级「权限设置」：SandboxMode 字符串（`read-only`/`workspace-write`/`danger-full-access`）；
     * null=未设置（走默认）。
     */
    permission: string | null
    /**
     * 对话级「模型设置」：ModelSelection 的 JSON 序列化字符串；null=未设置（走默认）。
     * 只影响本会话，不写全局默认。
     */
    model: string | null
    /** 扩展 JSON 字符串 */
    extra: string
    /** 乐观锁版本 */
    version: number
    /** 创建时间 epoch ms */
    created_at: number
    /** 更新时间 epoch ms */
    updated_at: number
}

/** dasep_message_meta 行（消息元数据） */
export interface MessageMetaRow {
    session_id: string
    /** DSH MessageId = 消息事件 data.message.id */
    message_id: string
    /** 多选标签（DAO 层与 DB JSON 数组互转） */
    tags: string[]
    /** 收藏：0 否 / 1 是 */
    favorite: number
    /** 是否在模型上下文：1 在 / 0 已移除（link 按钮） */
    in_context: number
    /** 点赞：0 否 / 1 是（与 disliked 互斥） */
    liked: number
    /** 点踩：0 否 / 1 是（与 liked 互斥） */
    disliked: number
    /** 摘要结果；null=未生成 */
    summary: string | null
    /**
     * 视图隐藏：1=隐藏 / 0=正常。
     * 仅供「重新生成」的**软替换**使用：被重新生成的旧轮（用户提问 + 旧回复）
     * 标记为隐藏后视图层不再渲染，DSH 侧的持久事件仍然保留（DSH 无删除接口）。
     */
    hidden: number
    /** 扩展 JSON 字符串 */
    extra: string
    /** 乐观锁版本 */
    version: number
    /** 创建时间 epoch ms */
    created_at: number
    /** 更新时间 epoch ms */
    updated_at: number
}

/** 会话元数据 DAO（改标题 / 置顶）；依赖 IAppDb 契约，实现由 dasep-storage 注入 */
export interface ISessionMetaStore {
    /** 读一个会话元数据；无记录返回 undefined */
    get(sessionId: string): Promise<SessionMetaRow | undefined>
    /** 改标题（覆盖 DSH 默认标题）；null=清除自定义标题；upsert */
    setTitle(sessionId: string, userTitle: string | null): Promise<SessionMetaRow>
    /** 置顶 / 取消置顶；upsert */
    setPinned(sessionId: string, pinned: boolean): Promise<SessionMetaRow>
    /** 设置会话模式（仅聊天 / 任务）；upsert。合法值由调用方（RPC 层）校验后传入 */
    setChatMode(sessionId: string, mode: string): Promise<SessionMetaRow>
    /** 设置对话级「工作空间」（CurrentWorkspace JSON 字符串；null=清除→走默认）；upsert */
    setWorkspace(sessionId: string, workspace: string | null): Promise<SessionMetaRow>
    /** 设置对话级「权限」（SandboxMode；null=清除→走默认）；upsert */
    setPermission(sessionId: string, permission: string | null): Promise<SessionMetaRow>
    /** 设置对话级「模型」（ModelSelection JSON 字符串；null=清除→走默认）；upsert */
    setModel(sessionId: string, model: string | null): Promise<SessionMetaRow>
    /**
     * 记录一条「本轮异常收尾原因」（30s 首帧超时 / 静默看门狗 / turn 报错 / 手动停止），
     * 落 `extra.abortReasons`，跨端（网页版 / 桌面版）、刷新、换机一致；同轮或 10s 内只留最新。
     */
    recordAbortReason(
        sessionId: string,
        entry: { reason: string; turnSeq?: number; atMs: number },
    ): Promise<SessionMetaRow>
    /**
     * 覆盖某会话「已激活技能集」（`extra.skillRefs`）。
     *
     * 为什么落库：技能激活此前只活在宿主进程内存（`skill-ref-store` 的 Map），
     * 进程一重启就空 —— 用户还在录制，下一轮「继续」没敲 `/技能`，`openapi_record_stop`
     * 直接从 wire 消失（2026-11-19 实机事故：三条「继续」写成 `activated: []`）。
     * 落进会话元数据后，宿主启动时按本表重新装载，重启不再丢激活。
     *
     * 传空数组 = 显式关闭（与 `/关闭技能` 同义）。
     */
    recordSkillRefs(sessionId: string, skills: readonly string[]): Promise<SessionMetaRow>
    /** 会话元数据列表；pinnedOnly=true 只取已置顶（按 created_at 升序） */
    list(opts?: { pinnedOnly?: boolean }): Promise<SessionMetaRow[]>
    /** 删除该会话的元数据行（会话被真删除时同步清理；删除不存在的行为空，幂等） */
    remove(sessionId: string): Promise<void>
}

/** 消息元数据 DAO（标签 / 收藏 / 模型上下文 / 摘要）；依赖 IAppDb 契约，实现由 dasep-storage 注入 */
export interface IMessageMetaStore {
    /** 读一条消息元数据；无记录返回 undefined */
    get(sessionId: string, messageId: string): Promise<MessageMetaRow | undefined>
    /** 读某会话全部消息元数据（按 message_id 排序） */
    listBySession(sessionId: string): Promise<MessageMetaRow[]>
    /** 覆盖设置标签（多选）；upsert */
    setTags(sessionId: string, messageId: string, tags: string[]): Promise<MessageMetaRow>
    /** 设置收藏；upsert */
    setFavorite(sessionId: string, messageId: string, favorite: boolean): Promise<MessageMetaRow>
    /** 设置是否在模型上下文（link 移除/加入）；upsert */
    setInContext(sessionId: string, messageId: string, inContext: boolean): Promise<MessageMetaRow>
    /** 设置点赞 / 点踩（互斥；null=两者都取消）；upsert。落库为 liked / disliked 两列 */
    setVote(sessionId: string, messageId: string, vote: 'up' | 'down' | null): Promise<MessageMetaRow>
    /** 设置摘要；null=清除；upsert */
    setSummary(sessionId: string, messageId: string, summary: string | null): Promise<MessageMetaRow>
    /** 视图隐藏（「重新生成」软替换：旧轮的 user + ai 双双置 hidden）；upsert */
    setHidden(sessionId: string, messageId: string, hidden: boolean): Promise<MessageMetaRow>
    /** 删除一条消息元数据 */
    remove(sessionId: string, messageId: string): Promise<void>
    /** 删除某会话的全部消息元数据（删除会话时同步清理） */
    removeBySession(sessionId: string): Promise<void>
}
