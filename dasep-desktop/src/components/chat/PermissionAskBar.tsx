/**
 * PermissionAskBar —— 权限授权弹出层（输入框上方，独立组件）。
 *
 * 链路：模型工具调用被判为需审批（skill-guard 的 `ask`，或围栏提权）→ DSH approval 通道
 * → dasep-approval answerer 挂 pending → 本组件轮询 `approval/pending` 取到 →
 * 在**输入框上方**弹一个条（工具名 + 原因 + 两个按钮），
 * **不写入消息列表、不污染上下文**。
 *
 * ## 按钮文案按作用域区分（`ask.scope`）
 *
 * 同一个弹条服务两条来源，语义不同 —— 文案必须跟着变，否则会骗用户：
 *
 * | scope | 来源 | 按钮 | 说明行 |
 * |---|---|---|---|
 * | `'turn'` | 策略询问（矩阵 `ask` 格） | **本回合允许** | 本回合内同类操作不再询问 |
 * | `'once'` | 沙箱越界写提权（vendor 只认一次） | **仅本次允许** | 仅本次调用生效 |
 *
 * - 「本回合允许」→ `approval/respond(id, true)` → 本次放行，且 `approval-store` 记下
 *   (会话, 矩阵格子)，**本回合内同格**的后续询问由 skill-guard 直接放行（不再弹条）；
 *   用户下一条消息 = 新回合 → 记忆清空，重新开始询问。
 * - 「禁止操作」→ `approval/respond(id, false)` → 本次拒绝；**不写任何回合记忆**
 *   （拒绝只否掉那一次，同类操作再次发起仍会问）。
 * - 120s 未操作 → 宿主按「禁止」处理（fail-closed），条自然消失。
 *
 * 会话切走（sessionId 为 null）停止轮询并清空；respond 挂起期间不重复拉取/不重复弹。
 *
 * ## 日志口径（info）
 *
 * 授权链路此前只有 skill-guard 侧的「发起授权询问」一条 info，用户点击之后的
 * 全链路不可见（`approval/respond` 的 debug 在 level=info 下被丢弃）。这里补三条
 * info，与 `dasep-tools`（后端 respond）和 `dasep-approval`（answerer settle）对齐：
 *   - 弹出授权条：id 变化时记一次（同一 id 轮询不重复）；
 *   - 用户点击允许/禁止：`respond` 入口；
 *   - 回应结果：`ok` / `consumed`（consumed=false 即静默失败，是「点了没反应」的判据）。
 */
import { useEffect, useRef, useState } from "react";
import chat from "../../styles/chat.module.scss";
import { requestFocusTool } from "../../store/toolFocusStore";
import { errorFields } from "../../services/log"
import { getDefaultLogger } from "dasep-common"
import type { ApprovalAskView } from "dasep-common";import type { RpcClient } from "../../services/client";
import { toast } from "../../store/toastStore";
import {
  setPendingAsks,
  respondApproval,
  hasRespondedApproval,
} from "../../store/approvalPendingStore";

const log = getDefaultLogger("dasep-ui.permission-ask");

/**
 * 授权问答超时（ms）——**同步源：dasep-common/src/types/approval-store.ts 的
 * APPROVAL_ASK_TIMEOUT_MS（120_000）**。⚠️ 前端**不能**值导入 dasep-common：
 * 其 dist 含 node:path/node:os 等 Node 内置模块，会拉进 Vite 打包报
 * `"join" is not exported by "__vite-browser-external"`（2026-10-16 已踩）。
 * 故本地镜像常量，改动 dasep-common 该值时需同步这里。
 */
const APPROVAL_ASK_TIMEOUT_MS = 120_000;

/** 轮询间隔（ms）：授权条挂起时模型回合在等，及时拿到用户决定。 */
const POLL_MS = 800;
/** 倒计时刷新间隔（ms）：条上「剩余 Ns」每秒更新。 */
const TICK_MS = 1_000;

/** 说明行文案（按作用域）。 */
const HINT_TURN = "本回合内同类操作将不再询问";
const HINT_ONCE = "仅本次调用生效";

interface PermissionAskBarProps {
  /** 组合 RPC 客户端（页面层传入，与 metaRpc 同源）。 */
  rpc: RpcClient;
  /** 当前会话 id（null=不在会话/切走，停止轮询并清空）。 */
  sessionId: string | null;
}

export default function PermissionAskBar({ rpc, sessionId }: PermissionAskBarProps) {
  // 轮询到的 pending 列表（本地副本；同时写入共享 store 供卡片/其它消费方读取）。
  const [list, setList] = useState<readonly ApprovalAskView[]>([]);
  // ⚠️ 2026-10-16 用户诉求：授权提示统一放在「输入框上方紧挨着的条」——显示本会话**全部**
  // ask（含 callId 的），ToolCard 不再内嵌审批按钮（避免双显与「消息区中间出条」）。
  const fallback = list.filter((a) => a.sessionId === sessionId);
  const ask = fallback[0] ?? null;
  const pendingCount = fallback.length;
  // 回应挂起中：期间不轮询拉新、不重复弹（连点防抖）。
  const answeringRef = useRef(false);
  // 已记过「弹出授权条」的 id：同一 id 反复轮询只记一条；
  // id 变化（含同回合第二次 ask，如沙箱提权）会再记一条 —— 正是排查「两次 ask」的线索。
  const loggedAskIdRef = useRef<string | null>(null);
  // 上一轮轮询到的 ask id 集合：对比当前轮 → 识别「从 pending 消失」的 ask（被回应/超时）。
  const prevIdsRef = useRef<ReadonlySet<string>>(new Set());
  // 倒计时驱动：条上「剩余 Ns」每秒重渲染（轮询本身不保证每秒触发）。
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    const t = window.setInterval(() => setNowTick(Date.now()), TICK_MS);
    return () => window.clearInterval(t);
  }, []);

  useEffect(() => {
    if (!sessionId) {
      // 会话切走：清空本地兜底列表（共享 store 保留 —— ToolCard 按 callId 锚定的存量 ask
      // 不随条卸载消失；若此处也 setPendingAsks([])，选择模式/切走会连带清掉卡片审批按钮，
      // 见 2026-10-16 清单 A 洞 3）。
      setList([]);
      return;
    }
    let alive = true;
    let timer: number | undefined;
    const poll = async () => {
      if (!alive || answeringRef.current) return;
      try {
        const fetched = await rpc.approvalPending(sessionId);
        if (!alive) return;
        // C / 超时反馈：识别「从 pending 消失」的 ask —— 未被本进程回应过、且已超时，
        // 说明是后端 120s 超时 settle（按禁止处理）→ 用户无感等待后会静默失败，必须 toast。
        // 已回应消失（本条/卡片点过）由 respondedIds 排除，不误报。
        const curIds = new Set(fetched.map((a) => a.id));
        const nowMs = Date.now();
        for (const gone of list.filter((a) => !curIds.has(a.id))) {
          if (
            hasRespondedApproval(gone.id) === false &&
            nowMs - gone.askedAt >= APPROVAL_ASK_TIMEOUT_MS
          ) {
            log.warn("授权请求超时（后端已按禁止处理）", {
              op: "ask-timeout",
              where: "components/chat/PermissionAskBar.tsx#poll",
              fields: { sessionId, id: gone.id, toolName: gone.toolName, waitedMs: nowMs - gone.askedAt },
            });
            toast(`「${gone.toolName}」的授权请求已超时，已按禁止处理，请重新发起操作`, { kind: "error" });
          }
        }
        prevIdsRef.current = curIds;
        // 写入共享 store（按会话分组合并）：供 ToolCard 按 callId 锚定渲染审批按钮
        // （C / 审批锚回工具卡；多会话并发时只更新本会话分组，见 store 注释）。
        setPendingAsks(sessionId, fetched);
        setList(fetched);
        // 锚定到对应工具卡：新 ask 带 callId 时，复用任务中心同款 focus 机制（toolFocusStore）
        // 把对应 ToolCard 滚动进视口并高亮，方便用户对照目标操作；callId 缺失的旧来源 /
        // 沙箱提权（仅凭 toolName 无法精确锚定）跳过，仅靠文字提示区分。同 id 轮询不重复触发。
        const first = fetched.find((a) => a.sessionId === sessionId) ?? null;
        if (first !== null && first.callId && loggedAskIdRef.current !== first.id) {
          loggedAskIdRef.current = first.id;
          log.info("弹出授权条（兜底）", {
            op: "ask",
            where: "components/chat/PermissionAskBar.tsx#poll",
            fields: {
              sessionId,
              id: first.id,
              toolName: first.toolName,
              scope: first.scope,
              reason: first.reason,
              callId: first.callId,
              total: fetched.length,
            },
          });
          requestFocusTool(first.callId);
        }
      } catch {
        // 通道瞬断/服务未就绪：保持现状，下一轮再试（不弹错误打断用户）。
      }
    };
    void poll();
    timer = window.setInterval(() => void poll(), POLL_MS);
    return () => {
      alive = false;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [rpc, sessionId]);

  const respond = async (allow: boolean) => {
    if (!ask || answeringRef.current) return;
    answeringRef.current = true;
    // 快照当前 ask：await 期间 list 更新不影响本条日志的字段。
    const target = ask;
    log.info(allow ? "用户点击「允许」（兜底条）" : "用户点击「禁止操作」（兜底条）", {
      op: allow ? "grant" : "reject",
      where: "components/chat/PermissionAskBar.tsx#respond",
      fields: { sessionId, id: target.id, toolName: target.toolName, scope: target.scope },
    });
    try {
      // ⚠️ consumed=false / ok=false 的「已失效」提示与 toast 已下沉到 store/approvalPendingStore
      // #respondApproval 统一出口（卡片与兜底条共用，见 2026-10-16 卡片静默修复）；这里不再
      // 各自 toast，避免同一次点击双弹。只保留日志与乐观移除。
      const res = await respondApproval(target.id, allow);
      log.info("授权回应已提交（兜底条）", {
        op: "respond-done",
        where: "components/chat/PermissionAskBar.tsx#respond",
        fields: {
          sessionId,
          id: target.id,
          toolName: target.toolName,
          scope: target.scope,
          ok: res?.ok,
          consumed: res?.consumed,
          ...(res?.error !== undefined ? { error: res.error } : {}),
        },
      });
      // 乐观移除：点击后立即从兜底条消失（store 下一轮轮询也会校正）。
      setList((prev) => prev.filter((a) => a.id !== target.id));
    } catch (err) {
      log.warn("回应授权失败", {
        op: "respond",
        where: "components/chat/PermissionAskBar.tsx#respond",
        fields: errorFields(err, { sessionId, id: target.id }),
      });
    } finally {
      answeringRef.current = false;
    }
  };

  if (!ask) return null;
  const text = ask.displayReason?.zh ?? ask.reason;
  // 作用域决定按钮文案：策略询问可记整回合；围栏提权（vendor 只认本次）不能许诺。
  const turnScoped = ask.scope === "turn";
  // 排队提示：并发安全工具（如 web_fetch 同批多个调用）会同时挂多个 ask，授权条一次只显示
  // 第一条，其余在 120s 超时前依次询问 —— 显式告知剩余数量，避免用户误以为只有一条。
  const queueHint = pendingCount > 1 ? ` · 还有 ${pendingCount - 1} 个待授权，将依次询问` : "";
  return (
    <div className={chat.permissionAsk} role="alert">
      <span className={chat.permissionAskIcon} aria-hidden="true" />
      <div className={chat.permissionAskText}>
        <span className={chat.permissionAskReason}>
          工具 {ask.toolName}：{text}
          {ask.escalation && (
            <span className={chat.permissionAskEscalation}> · 提权到完全访问</span>
          )}
        </span>
        <span className={chat.permissionAskHint}>
          {turnScoped ? HINT_TURN : HINT_ONCE}
          {ask.escalation && (
            <span className={chat.permissionAskEscalationHint}>⚠️ 临时完全访问，仅本次</span>
          )}
          {/* C / 超时倒计时：剩余秒数（120s 静默超时会按禁止处理，让用户知道紧迫性）。 */}
          {(() => {
            const remain = Math.ceil((ask.askedAt + APPROVAL_ASK_TIMEOUT_MS - nowTick) / 1000);
            return remain > 0 ? ` · 剩余 ${remain}s 未回应将自动禁止` : ` · 即将超时（将自动禁止）`;
          })()}
          {queueHint}
        </span>
      </div>
      <div className={chat.permissionAskActions}>
        <button type="button" className={chat.permissionAskAllow} onClick={() => void respond(true)}>
          {ask.escalation ? "提权·仅本次允许" : turnScoped ? "本回合允许" : "仅本次允许"}
        </button>
        <button type="button" className={chat.permissionAskDeny} onClick={() => void respond(false)}>
          禁止操作
        </button>
      </div>
    </div>
  );
}
