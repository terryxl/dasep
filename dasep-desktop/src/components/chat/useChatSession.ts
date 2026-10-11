/**
 * useChatSession —— 聊天页的唯一数据源（DSH 实时会话流）。
 *
 * 替代旧的聊天 mock 数据：把消息来源换成 DSH 后端真实数据流：
 *  - `follow`：开屏 snapshot（历史 + cursor + 投影 + 进行中的 assistant 流基线），
 *    随后是有序持久事件（user/message、assistant/message、turn/…）与 assistant 流块帧；
 *  - `page`：按 cursor 向前翻更早的历史（beforeSeq 为排他上界）；
 *  - `prompt`：提交用户消息（带 requestId 做乐观对账）；`cancel` 取消当前运行。
 *
 * 视图模型只保留 UI 能渲染的两种气泡（用户 / AI）：
 *  - user/message 仅渲染 source.kind==='user' 的消息（注入上下文 / compact-checkpoint 折叠前缀不渲染）；
 *  - assistant/message 仅取 content 里的 text 块 join('\n')（reasoning 本轮不展示）；
 *  - turn/step/tool/system/developer 等事件全部忽略。
 *
 * 消息 id 命名空间：定稿 `m:${seq}`、乐观 `rpc:${requestId}`、流式 `stream:${attemptId}`。
 * DSH 聊天契约没有删除端点，removeMessage 只是本地视图过滤（removedIds Set）。
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { DshFollowFrame, DshJsonValue } from "dasep-common";
import { createRpcClient, type RpcClient } from "../../dsh/client.ts";
import { errorFields, uiLogger } from "../../dsh/log.ts";
import { useWorkspace } from "../../hooks/useWorkspace";

const log = uiLogger("dasep-ui.chat-session");
const client: RpcClient = createRpcClient();

/** 一条渲染视图模型消息（与 ChatHistory 渲染层解耦）。 */
export interface ChatMessage {
  id: string;
  /** DSH 消息 ID（`dasep_message_meta` 的复合键之一）；乐观 `rpc:*`/流式 `stream:*` 未定稿为 null。 */
  messageId: string | null;
  role: "user" | "ai";
  text: string;
  at: Date;
}

/** hook 返回面（冻结接口，勿改）。 */
export interface ChatSession {
  messages: ChatMessage[];
  sessionId: string | null;
  status: "idle" | "loading" | "ready" | "error";
  error: string | null;
  streaming: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  submit(text: string): Promise<boolean>;
  cancel(): void;
  loadMore(): Promise<void>;
  createNewSession(): void;
  removeMessage(id: string): void;
}

/* ── 线协议局部精确类型（传输层是 DshJsonValue，这里在 hook 内窄化） ──
 * vendor SessionWireEvent 包络形状：{ type:string, seq:number, time:number(epoch ms),
 *   data: JsonValue, ignorable?:true, surfaceOp?: 'append' | {op:'replace',startSeq,endSeq} }。
 * 传输层只把 data 当通用 JSON，这里全部经 asRecord/asStr/asNum 窄化读取。 */

/** 内部渲染条目（比 ChatMessage 多带 seq，便于按 seq 增补与排序）。 */
interface Entry {
  id: string;
  messageId: string | null;
  role: "user" | "ai";
  text: string;
  at: number;
  seq: number | null;
}

/* ── DshJsonValue 窄化助手 ── */

function asRecord(v: DshJsonValue | undefined | null): Record<string, DshJsonValue> | null {
  if (typeof v === "object" && v !== null && !Array.isArray(v)) {
    return v as Record<string, DshJsonValue>;
  }
  return null;
}
function asStr(v: DshJsonValue | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}
function asNum(v: DshJsonValue | undefined): number | undefined {
  return typeof v === "number" ? v : undefined;
}
function asArr(v: DshJsonValue | undefined): readonly DshJsonValue[] | null {
  return Array.isArray(v) ? v : null;
}

/** ContentBlock[] → 展示文本：仅 text 块按序 join '\n'（reasoning / 图片 / 工具块不展示）。 */
function textOfContent(content: readonly DshJsonValue[]): string {
  const out: string[] = [];
  for (const block of content) {
    const b = asRecord(block);
    if (b && asStr(b.type) === "text" && typeof b.text === "string") out.push(b.text);
  }
  return out.join("\n");
}

/**
 * assistant 流块聚合（对齐官方 assistant.ts 的 updateChunk）：
 * 按 attemptId 维护 blocks: (string|null)[]，text-delta 拼接、reasoning 忽略、
 * block-end 定稿文本；文本 = 非空块按序 join '\n'。
 */
class StreamAggregator {
  private blocks: (string | null)[] = [];

  private ensure(index: number): void {
    while (this.blocks.length <= index) this.blocks.push(null);
  }

  apply(chunk: DshJsonValue): void {
    const c = asRecord(chunk);
    if (!c) return;
    const index = asNum(c.index);
    if (index === undefined) return;
    switch (asStr(c.type)) {
      case "block-start":
        this.ensure(index);
        this.blocks[index] = "";
        break;
      case "text-delta": {
        this.ensure(index);
        this.blocks[index] = (this.blocks[index] ?? "") + (asStr(c.text) ?? "");
        break;
      }
      case "reasoning-delta":
        // 思考过程本轮不展示
        break;
      case "block-end": {
        this.ensure(index);
        const block = asRecord(c.block);
        if (block && asStr(block.type) === "text") this.blocks[index] = asStr(block.text) ?? "";
        else this.blocks[index] = null;
        break;
      }
      default:
        // usage / finish 等忽略
        break;
    }
  }

  text(): string {
    return this.blocks.filter((b): b is string => b !== null && b.length > 0).join("\n");
  }
}

/** WireEvent（窄化为 Record）→ 可渲染的定稿条目（不渲染的事件返回 null）。 */
function eventToEntry(rec: Record<string, DshJsonValue>): Entry | null {
  if (rec.ignorable === true) return null;
  const type = asStr(rec.type);
  const seq = asNum(rec.seq);
  const time = asNum(rec.time);
  if (seq === undefined || time === undefined) return null;
  const data = asRecord(rec.data);
  if (!data) return null;
  if (type === "user/message") {
    const source = asRecord(data.source);
    // 仅浏览器提交的用户消息（source.kind==='user'）渲染；注入上下文 / 折叠前缀忽略。
    if (asStr(source?.kind) !== "user") return null;
    const content = asArr(data.content) ?? [];
    const text = textOfContent(content);
    if (!text) return null;
    // user/message 的 data 本身即 message 对象（含 id=MessageId，见 payload-validation messageValue(data)）。
    return { id: `m:${seq}`, messageId: asStr(data.id) ?? null, role: "user", text, at: time, seq };
  }
  if (type === "assistant/message") {
    const msg = asRecord(data.message);
    const content = (msg && asArr(msg.content)) ?? [];
    const text = textOfContent(content);
    if (!text) return null;
    // assistant/message 的 data.message 即 message 对象，id=MessageId。
    return { id: `m:${seq}`, messageId: asStr(msg?.id) ?? null, role: "ai", text, at: time, seq };
  }
  return null;
}

export function useChatSession(sessionId: string | null): ChatSession {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // 当前真正 follow 的 sessionId（侧栏选中 / 本地新建统一收敛到这一个）。
  const [activeId, setActiveId] = useState<string | null>(sessionId);

  // 内部可变状态放 ref，避免高频流帧触发额外渲染；flush() 一次性推到 React。
  const durableRef = useRef<Entry[]>([]);
  const streamRef = useRef<Entry | null>(null);
  const aggRef = useRef<StreamAggregator>(new StreamAggregator());
  const optimisticRef = useRef<Entry[]>([]);
  const removedRef = useRef<Set<string>>(new Set());
  const cursorRef = useRef<number>(-1);
  const pendingSeqRef = useRef<number | null>(null);
  const followCloseRef = useRef<(() => void) | null>(null);
  const createPromiseRef = useRef<Promise<string | null> | null>(null);
  const aliveRef = useRef(true);

  const { currentPath } = useWorkspace();
  const currentPathRef = useRef(currentPath);
  currentPathRef.current = currentPath;

  /** 把内部 ref 状态拍平为渲染用 ChatMessage[]（durable 按 seq 升序，再挂流式 / 乐观）。 */
  const flush = useCallback(() => {
    const out: ChatMessage[] = [];
    const removed = removedRef.current;
    const durable = [...durableRef.current].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    for (const e of durable) {
      if (removed.has(e.id)) continue;
      out.push({ id: e.id, messageId: e.messageId, role: e.role, text: e.text, at: new Date(e.at) });
    }
    const s = streamRef.current;
    if (s && !removed.has(s.id)) {
      out.push({ id: s.id, messageId: null, role: s.role, text: s.text, at: new Date(s.at) });
    }
    for (const e of optimisticRef.current) {
      if (removed.has(e.id)) continue;
      out.push({ id: e.id, messageId: null, role: e.role, text: e.text, at: new Date(e.at) });
    }
    setMessages(out);
  }, []);

  /** 订阅一个 session 的实时流（开流前先关旧流、清空视图）。 */
  const startFollow = useCallback(
    (sid: string) => {
      followCloseRef.current?.();
      followCloseRef.current = null;
      durableRef.current = [];
      streamRef.current = null;
      aggRef.current = new StreamAggregator();
      optimisticRef.current = [];
      removedRef.current = new Set();
      pendingSeqRef.current = null;
      cursorRef.current = -1;
      setStreaming(false);
      setHasMore(false);
      setStatus("loading");
      setError(null);
      flush();

      const handle = client.follow(
        { address: { kind: "session", sessionId: sid }, assistantStream: true, maxMessages: 50 },
        {
          onFrame: (frame) => handleFrame(frame),
          onError: (err) => {
            if (!aliveRef.current) return;
            setError(err && typeof err === "object" && "message" in err ? String((err as { message?: unknown }).message) : "实时流连接失败");
            setStatus("error");
          },
        },
      );
      followCloseRef.current = handle.close;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [flush],
  );

  /** 应用一条持久事件（增量）。 */
  const applyEvent = useCallback(
    (rec: Record<string, DshJsonValue>) => {
      if (rec.ignorable === true) return;
      const type = asStr(rec.type);
      const seq = asNum(rec.seq);
      // surfaceOp=replace：移除视图中 seq ∈ [startSeq,endSeq] 的已渲染消息（compact 折叠前缀）。
      const op = asRecord(rec.surfaceOp);
      if (op && asStr(op.op) === "replace") {
        const start = asNum(op.startSeq);
        const end = asNum(op.endSeq);
        if (start !== undefined && end !== undefined) {
          durableRef.current = durableRef.current.filter((e) => e.seq === null || e.seq < start || e.seq > end);
        }
      }
      // 乐观用户消息对账：到达的 user/message 带 rpcId → 撤掉对应乐观消息。
      if (type === "user/message") {
        const source = asRecord(asRecord(rec.data)?.source);
        const rpcId = asStr(source?.rpcId);
        if (rpcId) {
          optimisticRef.current = optimisticRef.current.filter((e) => e.id !== `rpc:${rpcId}`);
        }
      }
      // assistant/message 到达：若正是流式块等待的定稿 seq → 删流式块；否则有流式块也先删。
      if (type === "assistant/message") {
        if (seq !== undefined && pendingSeqRef.current === seq) {
          pendingSeqRef.current = null;
          streamRef.current = null;
          setStreaming(false);
        } else if (streamRef.current) {
          streamRef.current = null;
          setStreaming(false);
        }
      }
      const entry = eventToEntry(rec);
      if (!entry) return;
      const list = durableRef.current;
      const i = list.findIndex((e) => e.seq === entry.seq);
      if (i >= 0) list[i] = entry;
      else list.push(entry);
    },
    [],
  );

  /** 应用一个 assistant 流块帧（start/chunk/end）。 */
  const applyStreamFrame = useCallback(
    (frame: DshJsonValue) => {
      const f = asRecord(frame);
      if (!f) return;
      const type = asStr(f.type);
      const attemptId = asStr(f.attemptId);
      if (type === "start") {
        // 新的 start 替换旧的尝试（只认当前 attemptId）。
        streamRef.current = attemptId
          ? { id: `stream:${attemptId}`, messageId: null, role: "ai", text: "", at: Date.now(), seq: null }
          : null;
        aggRef.current = new StreamAggregator();
        pendingSeqRef.current = null;
        setStreaming(streamRef.current !== null);
        return;
      }
      const s = streamRef.current;
      if (!s || !attemptId || s.id !== `stream:${attemptId}`) return;
      if (type === "chunk") {
        aggRef.current.apply(f.chunk as DshJsonValue);
        s.text = aggRef.current.text();
        s.at = Date.now();
        return;
      }
      if (type === "end") {
        const outcome = asRecord(f.outcome);
        const kind = asStr(outcome?.kind);
        if (kind === "committed" && asStr(outcome?.eventType) === "assistant/message") {
          // 等对应的 assistant/message 持久事件到达后再删流式块、渲染定稿。
          pendingSeqRef.current = asNum(outcome?.seq) ?? null;
        } else {
          // assistant/attempt 定稿（无可见文本）/ abandoned → 直接删流式块。
          streamRef.current = null;
          setStreaming(false);
        }
      }
    },
    [],
  );

  /** follow 帧分发。 */
  const handleFrame = useCallback(
    (frame: DshFollowFrame) => {
      if (frame.type === "snapshot") {
        cursorRef.current = frame.cursor;
        setHasMore(frame.hasMore);
        const durable: Entry[] = [];
        for (const recJson of frame.records) {
          const ev = asRecord(asRecord(recJson)?.event);
          if (!ev) continue;
          const entry = eventToEntry(ev);
          if (entry) durable.push(entry);
        }
        durableRef.current = durable;
        streamRef.current = null;
        setStreaming(false);
        // 重连 / 首屏开屏时，进行中的 assistant 流基线 → 重建为流式消息。
        const baseline = asRecord(frame.assistantStream);
        const opening = asRecord(baseline?.activeAttempt);
        const openingId = asStr(opening?.attemptId);
        if (openingId) {
          const agg = new StreamAggregator();
          for (const member of asArr(opening?.stream) ?? []) {
            const m = asRecord(member);
            if (m && m.chunk !== undefined) agg.apply(m.chunk as DshJsonValue);
          }
          const text = agg.text();
          if (text) {
            streamRef.current = { id: `stream:${openingId}`, messageId: null, role: "ai", text, at: Date.now(), seq: null };
            aggRef.current = agg;
            setStreaming(true);
          }
        }
        setStatus("ready");
        flush();
        return;
      }
      if (frame.type === "event") {
        const ev = asRecord(frame.event);
        if (ev) applyEvent(ev);
        flush();
        return;
      }
      if (frame.type === "assistant-stream") {
        applyStreamFrame(frame.frame);
        flush();
      }
    },
    [applyEvent, applyStreamFrame, flush],
  );

  /* ── 生命周期 ── */

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      followCloseRef.current?.();
      followCloseRef.current = null;
    };
  }, []);

  // 侧栏选中会话（prop sessionId）→ 采纳为 activeId（prop 优先）。
  useEffect(() => {
    if (sessionId) setActiveId(sessionId);
  }, [sessionId]);

  // 本地新建会话（幂等，单飞）。cwd 取当前工作空间指针，会话才会归到对应工作空间下。
  const createSessionOnce = useCallback(async (): Promise<string | null> => {
    if (createPromiseRef.current) return createPromiseRef.current;
    createPromiseRef.current = (async () => {
      try {
        const cwd = currentPathRef.current;
        const v = await client.createSession(cwd ? { cwd } : {});
        if (!aliveRef.current) return null;
        return v.sessionId;
      } catch (e) {
        if (aliveRef.current) {
          setError(e instanceof Error ? e.message : String(e));
          setStatus("error");
        }
        return null;
      } finally {
        createPromiseRef.current = null;
      }
    })();
    return createPromiseRef.current;
  }, []);

  // 新会话窗口（无 activeId）→ 首次进入立即建真实会话，沿用整个窗口生命周期。
  useEffect(() => {
    if (activeId) return;
    let cancelled = false;
    void createSessionOnce().then((sid) => {
      if (!cancelled && sid) setActiveId(sid);
    });
    return () => {
      cancelled = true;
    };
  }, [activeId, createSessionOnce]);

  // activeId 确定后开流。
  useEffect(() => {
    if (!activeId) return;
    startFollow(activeId);
    return () => {
      followCloseRef.current?.();
      followCloseRef.current = null;
    };
  }, [activeId, startFollow]);

  /* ── 动作 ── */

  const submit = useCallback(
    async (text: string): Promise<boolean> => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      let sid = activeId;
      if (!sid) {
        sid = await createSessionOnce();
        if (!sid) return false;
        setActiveId(sid);
      }
      const requestId = crypto.randomUUID();
      const optimistic: Entry = { id: `rpc:${requestId}`, messageId: null, role: "user", text: trimmed, at: Date.now(), seq: null };
      optimisticRef.current = [...optimisticRef.current, optimistic];
      flush();
      try {
        await client.prompt({
          requestId,
          sessionId: sid,
          mode: "queue",
          content: [{ type: "text", text: trimmed }],
        });
        return true;
      } catch (e) {
        optimisticRef.current = optimisticRef.current.filter((x) => x.id !== optimistic.id);
        setError(e instanceof Error ? e.message : String(e));
        flush();
        return false;
      }
    },
    [activeId, createSessionOnce, flush],
  );

  const cancel = useCallback(() => {
    const sid = activeId;
    if (!sid) return;
    void client.cancel({ sessionId: sid }).catch((e: unknown) => {
      log.warn("取消运行失败", { op: "cancel", where: "useChatSession#cancel", fields: errorFields(e) });
    });
  }, [activeId]);

  const loadMore = useCallback(async () => {
    const sid = activeId;
    if (!sid || loadingMore || !hasMore) return;
    const oldest = durableRef.current.reduce<number | null>(
      (min, e) => (e.seq !== null && (min === null || e.seq < min) ? e.seq : min),
      null,
    );
    setLoadingMore(true);
    try {
      const page = await client.page({
        address: { kind: "session", sessionId: sid },
        throughSeq: cursorRef.current,
        ...(oldest !== null ? { beforeSeq: oldest } : {}),
        maxMessages: 50,
      });
      const existing = new Set(durableRef.current.map((e) => e.seq));
      for (const rec of page.records) {
        const ev = asRecord(rec.event);
        if (!ev) continue;
        const entry = eventToEntry(ev);
        if (entry && entry.seq !== null && !existing.has(entry.seq)) {
          durableRef.current.push(entry);
          existing.add(entry.seq);
        }
      }
      setHasMore(page.hasMore);
      flush();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingMore(false);
    }
  }, [activeId, hasMore, loadingMore, flush]);

  /** 新建真实会话并切换（「新会话中继续」）。 */
  const createNewSession = useCallback(() => {
    followCloseRef.current?.();
    followCloseRef.current = null;
    durableRef.current = [];
    streamRef.current = null;
    optimisticRef.current = [];
    removedRef.current = new Set();
    pendingSeqRef.current = null;
    cursorRef.current = -1;
    setStreaming(false);
    setHasMore(false);
    setStatus("loading");
    setError(null);
    flush();
    void (async () => {
      const cwd = currentPathRef.current;
      try {
        const v = await client.createSession(cwd ? { cwd } : {});
        if (!aliveRef.current) return;
        setActiveId(v.sessionId);
      } catch (e) {
        if (aliveRef.current) setError(e instanceof Error ? e.message : String(e));
      }
    })();
  }, [flush]);

  /** 本地删除（DSH 聊天契约无删除端点，仅视图层 removedIds 过滤）。 */
  const removeMessage = useCallback(
    (id: string) => {
      removedRef.current = new Set(removedRef.current).add(id);
      flush();
    },
    [flush],
  );

  return {
    messages,
    sessionId: activeId,
    status,
    error,
    streaming,
    hasMore,
    loadingMore,
    submit,
    cancel,
    loadMore,
    createNewSession,
    removeMessage,
  };
}
