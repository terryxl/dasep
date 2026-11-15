/**
 * sessionStateStore —— **每个对话一个独立实例**的会话级状态（不是全局单例）。
 *
 * ## 存什么 / 不存什么
 *
 * 只存两类「进会话时要从服务端读、且同一行/同一份被多个组件各读一遍」的**会话级数据**：
 *  - `dasep_session_meta` 的一整行（model / chat_mode / permission / workspace / title …）；
 *  - `session/projections` 的投影快照。
 *
 * 明确**不存**：输入框草稿（`composerDraft.ts`，独立常驻、切页面不丢）、消息历史 /
 * follow 实时流 / streaming 等执行态（在 `useChatSession` 里，DSH 侧持久化）。
 * 本 store 销毁时只删自己的桶，**不触碰上述任何状态**，所以「模型正在回复」不受影响。
 *
 * ## 为什么按 scope + 对话 id 分实例
 *
 * 主程序同时存在三类聊天窗口：主任务对话（`main`）、数字员工单聊（`dm`）、
 * 数字员工群聊（`team`），且有共用组件（ComposerAttachments / UserQuestionLayer /
 * ApprovalAskLayer / useChatSession …）。做成模块级**单例**会让切窗口互相覆写 —— 串窗。
 * 所以这里按 `scope:id` 分桶：一个对话一份快照，桶与桶互不影响；id 为空表示
 * 该窗口还没落库的新会话（每类窗口各自一个空桶，也不互相覆盖）。
 *
 * ## 生命周期：挂载期租约（★ 与 composerDraft 相反）
 *
 * 用户口径（2026-11-14 定版）：**切到别的页面 / 切走 → 当前对话实例销毁；回来重新加载数据**。
 * 所以这里不是 LRU 常驻缓存：
 *  - 每个挂载着的消费者 `acquireSessionState(key, sid)` 领一份租约，卸载时调返回的 release；
 *  - 最后一个租约释放 → **删桶**（实例销毁），下次挂载重新发 `get` + `projections`；
 *  - 同桶并发只发一次（`inflight` 单飞），A 会话在取不会挡住 B 会话。
 *
 * 这样既做到「同一对话内所有组件共享一套数据、只加载一次」，又保证「每次来都是权威数据」，
 * 不会把别的窗口刚改过的权限/模型显示成旧值。
 *
 * ## 为什么 `sessionMeta/get` 每会话仍必须发一次
 *
 * `dasep-desktop/host/dasep-meta.ts` 的 `sessionMeta/get` handler 读库时**顺带**
 * `setSessionChatMode(sessionId, mode)` 喂 DSH 进程内模式镜像，宿主侧工具裁剪依赖它。
 * 这份状态不能用纯本地缓存顶掉 —— 「一次」是下限，不是可省掉的请求。
 *
 * ## 改造前的重复读
 *
 * 进一个会话曾发 4 次 `sessionMeta/get`（ModelPicker 读 model / useSessionChatMode 读
 * chat_mode / useSessionPermission 读 permission / useWorkspace 读 workspace）和 2 次
 * `session/projections`（权限对齐 / follow 快照后回填排队项），返回的是同一行、同一份投影。
 * 现在全部改读本 store 的同一个桶；follow 的 snapshot 帧自带投影，直接回写桶、零额外请求。
 */
import { useEffect, useSyncExternalStore } from "react";
import { getDefaultLogger, type DshJsonValue, type SessionMetaRow } from "@dasep-ai/common";
import { createRpcClient } from "../services/client.ts";

const log = getDefaultLogger("dasep-ui.session-state");

/** 三类聊天窗口：主任务对话 / 数字员工单聊 / 数字员工群聊。store 键的一部分，硬性隔离。 */
export type SessionScope = "main" | "dm" | "team";

/**
 * 生成对话实例键。**同一 scope 下的同一个 id = 同一个实例**；不同 scope 永不串。
 * id 为空 = 该窗口尚未落库的新会话。
 */
export function conversationKey(scope: SessionScope, id: string | null | undefined): string {
  return `${scope}:${id ?? ""}`;
}

/** 一个对话的会话级状态快照（不可变：只在真变了才换对象，供 useSyncExternalStore 比对）。 */
export interface SessionState {
  /** `dasep_session_meta` 一整行；null = 库里没有该会话的行（全走默认）。 */
  readonly meta: SessionMetaRow | null;
  /** `session/projections` 快照；null = 尚未取到。 */
  readonly projections: DshJsonValue | null;
  /**
   * 用户手选、但**还没落库**的会话级值（新会话尚无 sessionId，或写 RPC 还没回来）。
   * 读取时以 `{...meta, ...pending}` 为准；写 RPC 成功后由 {@link replaceSessionMeta}
   * 用返回的权威整行顶掉并清空。组件因此不需要自己再存一份乐观副本。
   */
  readonly pending: Partial<SessionMetaRow>;
  /**
   * 这次 `sessionMeta/get` 是否**成功返回**（无论库里有没有行）。
   * 用来区分「库里确实没值 → 走默认」与「RPC 失败 → 保持原显示 / 只做安全降级」，
   * 避免网络抖动把用户已选的模型 / 模式误清掉（改造前各 hook 是分开处理这两种情况的）。
   */
  readonly metaOk: boolean;
  readonly phase: "idle" | "loading" | "ready" | "error";
}

/** 稳定空对象 / 空快照：同一空状态必须返回同一引用，否则 useSyncExternalStore 会无限重渲染。 */
const EMPTY_PENDING: Partial<SessionMetaRow> = {};
export const EMPTY_STATE: SessionState = {
  meta: null,
  projections: null,
  pending: EMPTY_PENDING,
  metaOk: false,
  phase: "idle",
};

interface Bucket {
  state: SessionState;
  /** 真实 DSH 会话 id；新会话为 null。 */
  sessionId: string | null;
  /** 每桶独立的 in-flight：A 会话在取不会挡住 B 会话，同桶并发只发一次。 */
  inflight: Promise<void> | null;
  /** 挂载中的消费者数（引用计数）。归零即销毁实例。 */
  lease: number;
  /** 租约已清零但加载还在跑：等 inflight 收尾再删，避免结果写回一个已销毁的桶。 */
  disposeWhenIdle: boolean;
  /** 投影兜底定时器（见 {@link scheduleProjectionFallback}）。 */
  projectionsTimer: ReturnType<typeof setTimeout> | null;
}

const buckets = new Map<string, Bucket>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** 取桶快照（无桶 = 稳定空快照）。 */
export function sessionStateOf(key: string): SessionState {
  return buckets.get(key)?.state ?? EMPTY_STATE;
}

/** 稳定读：module 级单例 rpc，避免在组件体内反复建流客户端。 */
const rpc = createRpcClient();

/**
 * `sessionMeta/get` 的**跨桶单飞 + 短 TTL**（在挂载期租约之上再套一层）。
 *
 * 为什么租约不够：桶按挂载期销毁（切页面 / 切走即删），于是「切走再切回同一会话」会重发
 * 一次 get；主程序里同一个会话还可能被 `main` 与分屏两个 scope 先后读。get 本身是 SQLite
 * 单行读（很快），要避免的是同一秒里并发打两三发。
 *
 * 缓存口径：
 * - 只缓存**成功**结果（含「库里没有该行」→ `null`）；失败不入缓存，下次照常重试。
 * - TTL 必须短：get 的副作用是把 `chat_mode` 喂进 DSH 进程内镜像（宿主工具裁剪依赖它），
 *   别的窗口改过之后最多让镜像滞留一个 TTL。
 * - 写库路径（`sessionMeta/set*` → {@link replaceSessionMeta}）会用返回的权威整行
 *   **顶掉**这里，所以「刚改完马上读」拿到的仍是新值。
 */
const META_GET_TTL_MS = 3_000;

interface MetaRead {
  readonly ok: boolean;
  readonly row: SessionMetaRow | null;
  readonly error: unknown;
}

const metaReads = new Map<string, { at: number; row: SessionMetaRow | null }>();
const metaReadInflight = new Map<string, Promise<MetaRead>>();

/** 读一行会话元数据（跨桶单飞 + 3s TTL）；永不 reject，失败用 `ok:false` 表达。 */
function readSessionMeta(sessionId: string): Promise<MetaRead> {
  const cached = metaReads.get(sessionId);
  if (cached !== undefined && Date.now() - cached.at < META_GET_TTL_MS) {
    return Promise.resolve({ ok: true, row: cached.row, error: null });
  }
  const existing = metaReadInflight.get(sessionId);
  if (existing !== undefined) return existing;
  const request = rpc
    .getSessionMeta(sessionId)
    .then((row): MetaRead => {
      const value = row ?? null;
      metaReads.set(sessionId, { at: Date.now(), row: value });
      return { ok: true, row: value, error: null };
    })
    .catch((error: unknown): MetaRead => ({ ok: false, row: null, error }))
    .finally(() => {
      if (metaReadInflight.get(sessionId) === request) metaReadInflight.delete(sessionId);
    });
  metaReadInflight.set(sessionId, request);
  return request;
}

/** 丢弃某会话（或全部）的元数据缓存 —— 删除会话、或外部改了库之后用。 */
export function invalidateSessionMetaCache(sessionId?: string): void {
  if (sessionId === undefined) {
    metaReads.clear();
    return;
  }
  metaReads.delete(sessionId);
}

function ensureBucket(key: string, sessionId: string | null): Bucket {
  const existing = buckets.get(key);
  if (existing !== undefined) {
    if (sessionId !== null) existing.sessionId = sessionId;
    return existing;
  }
  const created: Bucket = {
    state: EMPTY_STATE,
    sessionId,
    inflight: null,
    lease: 0,
    disposeWhenIdle: false,
    projectionsTimer: null,
  };
  buckets.set(key, created);
  return created;
}

/** 实例销毁：只删自己的桶。草稿 / follow 流 / 执行态完全不在本 store，零影响。 */
function destroyBucket(key: string, bucket: Bucket): void {
  if (buckets.get(key) !== bucket) return; // 已被别的路径换掉了
  if (bucket.projectionsTimer !== null) {
    clearTimeout(bucket.projectionsTimer);
    bucket.projectionsTimer = null;
  }
  buckets.delete(key);
  emit();
}

/**
 * 投影兜底：**延迟、且只在窗口还开着、桶里仍没投影时**才补一次 `session/projections`。
 *
 * 为什么不立即发（2026-11-15 实测定版）：
 *  - 正常路径上 `session/follow` 的快照帧本就带 `projections`，由
 *    `adoptSessionProjections` 回写桶 → 这次请求是**纯重复**；
 *  - 冷会话的 `session/projections` 实测 2.3–3.3 s（热 0.7–1.6 s），它和在途的 follow
 *    快照抢同一次「会话物化 + 事件回放」，谁先发谁拖住对方 —— 用户看到的就是
 *    「页面内容要等 projections 返回才出来」；
 *  - 旧实现把它 `await` 在 `ensureSessionState` 的 inflight 里，`whenSessionStateReady`
 *    （工作空间 / 权限 / 模型回显）因此一起被拖 2–3 s。
 * 现在只把 meta 放进关键路径；投影走这条 5 s 兜底，正常情况一次都不会发。
 * 5 s 而不是更短：大会话的 follow 快照本身就慢（实测 347 KB / 540 条记录要 2.06 s），
 * 兜底若早于快照落地发出去，就又变成和 follow 抢同一次物化。
 */
const PROJECTION_FALLBACK_MS = 5_000;

function scheduleProjectionFallback(key: string, sessionId: string, bucket: Bucket): void {
  if (bucket.projectionsTimer !== null) return;
  bucket.projectionsTimer = setTimeout(() => {
    if (bucket.projectionsTimer === null) return; // 已被 destroyBucket 清掉
    bucket.projectionsTimer = null;
    if (buckets.get(key) !== bucket) return;
    if (bucket.state.projections !== null) return; // follow 快照已回写，无需补
    if (bucket.lease <= 0) return; // 对话窗口已卸载
    void rpc
      .projections({ sessionId })
      .then((projections) => {
        if (buckets.get(key) !== bucket || projections === null) return;
        // 不覆盖 follow 快照已写入的更权威投影；仅当仍为空时补。
        if (bucket.state.projections !== null) return;
        bucket.state = { ...bucket.state, projections };
        emit();
      })
      .catch((err: unknown) => {
        log.debug("兜底读取会话投影失败（该对话按空投影处理）", {
          op: "read",
          where: "store/sessionStateStore.ts#scheduleProjectionFallback",
          fields: { key, sessionId, error: err instanceof Error ? err.message : String(err) },
        });
      });
  }, PROJECTION_FALLBACK_MS);
}

/**
 * 确保某对话的会话状态已加载。**每个对话独立、且同桶内只发一次**：
 * 一次 `sessionMeta/get`（保留 host 的模式镜像副作用）；`session/projections` **不进关键路径**——
 * 它由 `session/follow` 快照帧自带并 `adoptSessionProjections` 回写，这里只在后台做「follow
 * 未带投影」的极少数边界兜底，绝不阻塞 `phase`（历史消息渲染只看 follow 状态，本就不依赖投影）。
 *
 * 新会话（sessionId 为空）没有可读的库行与投影，直接置 ready，不发任何请求；
 * 等 submit 建完会话、key 变成带真实 id 的新桶时再真正加载。
 */
export function ensureSessionState(key: string, sessionId: string | null): Promise<void> {
  const bucket = ensureBucket(key, sessionId);
  if (!sessionId) {
    if (bucket.state.phase !== "ready") {
      // 新会话没有库行可读，但绝不是「读失败」：保持原显示的降级不该被触发。
      bucket.state = { ...bucket.state, metaOk: true, phase: "ready" };
      emit();
    }
    return Promise.resolve();
  }
  if (bucket.state.phase === "ready" && bucket.sessionId === sessionId) return Promise.resolve();
  if (bucket.inflight !== null) return bucket.inflight;

  bucket.state = { ...bucket.state, phase: "loading" };
  emit();
  const task = (async (): Promise<void> => {
    // ★ 元数据一回来就置 ready 并回发；投影**不进关键路径**（见函数头注释）。
    const metaResult = await readSessionMeta(sessionId).then((result) => {
      if (!result.ok) {
        log.warn("读取会话元数据失败（该对话保持原显示，不按「库里没值」处理）", {
          op: "read",
          where: "store/sessionStateStore.ts#ensureSessionState",
          fields: {
            key,
            sessionId,
            error: result.error instanceof Error ? result.error.message : String(result.error),
          },
        });
      }
      return result;
    });
    // ⚠️ 只写给发起这次加载的那个桶：加载期间窗口可能已切走、桶已被销毁。
    if (buckets.get(key) !== bucket) return;
    bucket.state = {
      ...bucket.state,
      meta: metaResult.row,
      pending: EMPTY_PENDING,
      metaOk: metaResult.ok,
      phase: metaResult.ok ? "ready" : "error",
    };
    emit();
    // 投影兜底（延迟、非关键路径）：follow 快照本应自带投影并回写桶；
    // 只在「窗口还开着、3 s 后仍没投影」时才补一次，见 scheduleProjectionFallback。
    scheduleProjectionFallback(key, sessionId, bucket);
  })().finally(() => {
    const current = buckets.get(key);
    if (current !== bucket) return;
    bucket.inflight = null;
    if (bucket.lease === 0 && bucket.disposeWhenIdle) destroyBucket(key, bucket);
  });
  bucket.inflight = task;
  return task;
}

/**
 * 领一份「挂载期租约」：组件挂载时调用、卸载时调用返回的 release。
 *
 * 最后一个租约释放 = 整个对话窗口都卸载了 → **删桶销毁实例**，下次进来重新读权威数据。
 * 多个消费者（ModelPicker / 权限 / 模式 / 工作空间 / useChatSession）同时挂载同一对话时，
 * 引用计数 > 1，任意一个子组件卸载都不会提前销毁别人的数据。
 */
export function acquireSessionState(
  key: string,
  sessionId: string | null,
  load = true,
): () => void {
  const bucket = ensureBucket(key, sessionId);
  bucket.lease += 1;
  bucket.disposeWhenIdle = false;
  // load=false：只占住实例、不发任何 RPC。用于「只消费 follow 快照里自带投影」的窗口
  // （员工单聊 / 群聊没有会话级 meta UI），它们的投影由 adoptSessionProjections 填充。
  if (load) void ensureSessionState(key, sessionId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (buckets.get(key) !== bucket) return;
    bucket.lease = Math.max(0, bucket.lease - 1);
    if (bucket.lease > 0) return;
    if (bucket.inflight !== null) {
      bucket.disposeWhenIdle = true;
      return;
    }
    destroyBucket(key, bucket);
  };
}

/**
 * 等某对话的**首次加载**完成并返回快照。供「进会话读一次库回显」的 hook 使用。
 *
 * 返回 null = 加载期间该实例已被销毁（窗口切走），调用方据此直接放弃、不要 setState。
 * 它本身不领租约，租约由调用方 `acquireSessionState` 持有。
 */
export async function whenSessionStateReady(key: string, sessionId: string | null): Promise<SessionState | null> {
  const bucket = ensureBucket(key, sessionId);
  await ensureSessionState(key, sessionId);
  return buckets.get(key) === bucket ? bucket.state : null;
}

/**
 * 把 **follow 的 snapshot 帧自带的投影**写回桶（零额外请求）。
 * `session/follow` 开屏快照本来就带 `frame.projections`，权限对齐 / 排队项回填都读它即可，
 * 不必再单发一次 `session/projections`。
 */
export function adoptSessionProjections(key: string, projections: DshJsonValue | null): void {
  const bucket = buckets.get(key);
  if (bucket === undefined || projections === null) return;
  bucket.state = { ...bucket.state, projections };
  emit();
}

/**
 * 强制刷新某对话的投影（提交后回填排队项 itemId 用）。
 * 结果**写回同一个桶**，其它订阅者立刻可见；桶不存在时仍发请求并直接返回结果（降级路径）。
 */
export async function refreshSessionProjections(key: string, sessionId: string): Promise<DshJsonValue | null> {
  try {
    const projections = await rpc.projections({ sessionId });
    const target = buckets.get(key);
    if (target !== undefined) {
      target.state = { ...target.state, projections };
      emit();
    }
    return projections;
  } catch (err: unknown) {
    log.debug("刷新会话投影失败", {
      op: "read",
      where: "store/sessionStateStore.ts#refreshSessionProjections",
      fields: { key, sessionId, error: err instanceof Error ? err.message : String(err) },
    });
    return null;
  }
}

/**
 * 写 RPC 成功后用**返回的权威整行**顶掉快照并清空 pending。
 * `sessionMeta/set*` 系列都返回完整 `SessionMetaRow`，这是最不容易漂移的同步方式。
 */
export function replaceSessionMeta(key: string, row: SessionMetaRow): void {
  // 用权威整行顶掉 `sessionMeta/get` 的缓存：TTL 内再读不必回库，也不会读到改之前的旧行。
  metaReads.set(row.session_id, { at: Date.now(), row });
  const bucket = buckets.get(key);
  if (bucket === undefined) return;
  bucket.state = { ...bucket.state, meta: row, pending: EMPTY_PENDING, metaOk: true, phase: "ready" };
  emit();
}

/**
 * 用户手选但**尚未落库**的值（新会话没有 sessionId，或写 RPC 还在飞）。
 * 只影响本对话实例的显示，库里没有行时也能生效；落库成功后被 {@link replaceSessionMeta} 清空。
 */
export function setPendingSessionMeta(key: string, patch: Partial<SessionMetaRow>): void {
  const bucket = buckets.get(key);
  if (bucket === undefined) return;
  bucket.state = { ...bucket.state, pending: { ...bucket.state.pending, ...patch } };
  emit();
}

/**
 * 响应式订阅**某一个对话**的状态实例（组件不要自己缓存服务端数据时用这个）。
 * 不领租约 —— 租约由 `acquireSessionState` 在挂载 effect 里统一管理。
 */
export function useSessionState(key: string): SessionState {
  return useSyncExternalStore(
    subscribe,
    () => sessionStateOf(key),
    () => EMPTY_STATE,
  );
}

/**
 * hook 版租约：`useEffect` 挂载领、卸载还。key 变化（切会话）自动换新实例。
 *
 * @param enabled 为 false 时完全不碰 store（供设置页 / 侧栏等「无会话」的 `useWorkspace()`
 *   消费端使用：它们不读会话数据，不该凭空建一个空实例）。
 * @param load 为 false 时只占实例不加载（员工单聊 / 群聊：投影来自 follow 快照）。
 */
export function useSessionStateLease(
  key: string,
  sessionId: string | null,
  enabled = true,
  load = true,
): void {
  useEffect(() => {
    if (!enabled) return;
    return acquireSessionState(key, sessionId, load);
  }, [key, sessionId, enabled, load]);
}
