/**
 * PermissionAskBar —— 只读档授权弹出层（输入框下方，独立组件）。
 *
 * 链路：模型在只读档调用写/命令类工具 → skill-guard 返回 `ask` → DSH approval 通道
 * → dasep-approval answerer 挂 pending → 本组件轮询 `approval/pending` 取到 →
 * 在**输入框下方**弹一个条（工具名 + 原因 + 「授权 / 禁止操作」两个按钮），
 * **不写入消息列表、不污染上下文**。
 *
 * - 「授权」 → `approval/respond(id, true)` → 本次操作放行，**当前模型回合**内
 *   后续写/命令调用直接放行（模型继续干活）。
 * - 「禁止操作」 → `approval/respond(id, false)` → 本次拒绝，当前回合后续写/命令
 *   调用直接拒绝、不再弹窗（模型收到固定拒绝即停，解决"不断重试/反复输出"）。
 * - 120s 未操作 → 宿主按「禁止」处理（fail-closed），条自然消失。
 *
 * 会话切走（sessionId 为 null）停止轮询并清空；respond 挂起期间不重复拉取/不重复弹。
 */
import { useEffect, useRef, useState } from "react";
import chat from "../../styles/chat.module.scss";
import { toast } from "../../data/toastStore";
import { errorFields, uiLogger } from "../../dsh/log";
import type { ApprovalAskView } from "dasep-common";
import type { RpcClient } from "../../dsh/client";

const log = uiLogger("dasep-ui.permission-ask");

/** 轮询间隔（ms）：授权条挂起时模型回合在等，及时拿到用户决定。 */
const POLL_MS = 800;

interface PermissionAskBarProps {
  /** 组合 RPC 客户端（页面层传入，与 metaRpc 同源）。 */
  rpc: RpcClient;
  /** 当前会话 id（null=不在会话/切走，停止轮询并清空）。 */
  sessionId: string | null;
}

export default function PermissionAskBar({ rpc, sessionId }: PermissionAskBarProps) {
  const [ask, setAsk] = useState<ApprovalAskView | null>(null);
  // 回应挂起中：期间不轮询拉新、不重复弹（连点防抖）。
  const answeringRef = useRef(false);

  useEffect(() => {
    if (!sessionId) {
      setAsk(null);
      return;
    }
    let alive = true;
    let timer: number | undefined;
    const poll = async () => {
      if (!alive || answeringRef.current) return;
      try {
        const list = await rpc.approvalPending(sessionId);
        if (!alive) return;
        const first = list.find((a) => a.sessionId === sessionId) ?? null;
        // 同 id 保持现状（避免每次轮询重建 DOM/闪烁）。
        setAsk((prev) => (prev?.id === first?.id ? prev : first));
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
    try {
      await rpc.approvalRespond(ask.id, allow);
      log.debug(allow ? "授权本次操作" : "禁止本次操作", {
        op: allow ? "grant" : "reject",
        where: "components/chat/PermissionAskBar.tsx#respond",
        fields: { sessionId, toolName: ask.toolName, id: ask.id },
      });
    } catch (err) {
      log.warn("回应授权失败", {
        op: "respond",
        where: "components/chat/PermissionAskBar.tsx#respond",
        fields: errorFields(err, { sessionId, id: ask.id }),
      });
      toast("操作失败，请重试", { kind: "error" });
    } finally {
      setAsk(null);
      answeringRef.current = false;
    }
  };

  if (!ask) return null;
  const text = ask.displayReason?.zh ?? ask.reason;
  return (
    <div className={chat.permissionAsk} role="alert">
      <span className={chat.permissionAskIcon} aria-hidden="true" />
      <div className={chat.permissionAskText}>{text}</div>
      <div className={chat.permissionAskActions}>
        <button type="button" className={chat.permissionAskAllow} onClick={() => void respond(true)}>
          授权
        </button>
        <button type="button" className={chat.permissionAskDeny} onClick={() => void respond(false)}>
          禁止操作
        </button>
      </div>
    </div>
  );
}
