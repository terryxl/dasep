/**
 * 审批中心 —— 首页桌面块（模块注入，壳按注册顺序渲染）。
 *
 * ## 数据
 *
 * 全部来自真实审批单（`dasep_approval_task`），不再有 mock：
 * - 清单：`business/approvalList`（`pending` = 待我审批；`recent` = 我发起的 / 最近处理）；
 * - 裁决：`dasep.business.approval/ticket/respond`（同意 → effect-runner 自动执行被拦动作）。
 *
 * ## 本地也要显示真单
 *
 * 2026-11-19 起本地写操作同样建单（策略来自 `config/business-approval.json`，审核人是本人）；
 * 本块因此两种部署形态都读同一份 RPC，本地就是"自己批自己"。
 *
 * 失败策略：取数失败 **不报错弹窗**（首页块不该打断用户），退化为空列表 + 一句提示；
 * 裁决失败把原因写回块内一行，用户可重试。
 */
import { useCallback, useEffect, useState } from "react";
import { createDshRpc } from "@dasep-ai/common";
import type { HomeBlockProps } from "@dasep-ai/common";
import {
  toPendingItem,
  toOutItem,
  type ApprovalItem,
  type ApprovalTicket,
} from "./approval.data";
import { ICONS, shell } from "@dasep-ai/component";
import home from "./approval-center.module.scss";

/** 与 backend `business-rpc.ts` / `approval-channel.ts` 同源（模块内约定）。 */
const RPC = {
  list: "dasep-business/business/approvalList",
  respond: "dasep.business.approval/ticket/respond",
} as const;

/** 首页块轮询间隔：对话里新建的单能在半分钟内浮出来，又不至于频繁打库。 */
const POLL_MS = 30_000;

export default function ApprovalCenter({ onOpenPage }: HomeBlockProps) {
  const [tab, setTab] = useState<"in" | "out">("in");
  const [pending, setPending] = useState<ApprovalTicket[]>([]);
  const [out, setOut] = useState<ApprovalTicket[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");

  const load = useCallback(() => {
    const rpc = createDshRpc();
    void Promise.all([
      rpc.call<{ tickets?: ApprovalTicket[] }>(RPC.list, { scope: "pending" }),
      rpc.call<{ tickets?: ApprovalTicket[] }>(RPC.list, { scope: "recent", limit: 8 }),
    ])
      .then(([p, r]) => {
        setPending(p?.tickets ?? []);
        // 「我发起的」取最近 8 条（不区分状态）；与上一条去重由 status 自行表达
        setOut(r?.tickets ?? []);
        setNote("");
      })
      .catch(() => {
        // 首页块不打弹窗：RPC 不通（模块未装 / 进程未起）就当没有单
        setPending([]);
        setOut([]);
        setNote("审批数据暂不可用（业务模块未就绪）");
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
    const timer = window.setInterval(load, POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const decide = async (taskId: string, approve: boolean) => {
    if (busy !== "") return;
    setBusy(taskId);
    try {
      const res = await createDshRpc().call<{ ok: boolean; error?: string }>(RPC.respond, {
        taskId,
        approve,
      });
      if (res?.ok !== true) setNote(res?.error ?? "裁决失败，请稍后重试");
      else load();
    } catch (e) {
      setNote(String((e as Error)?.message ?? e));
    } finally {
      setBusy("");
    }
  };

  const renderItem = (item: ApprovalItem, actionable: boolean) => {
    // 我发起的：状态胶囊（无操作按钮）
    if (!actionable) {
      return (
        <div className={home.todo} key={item.key}>
          <div className={home.tIc}>{ICONS[item.icon] ?? ICONS["db"]}</div>
          <div className={home.tBody}>
            <div className={home.tTitle}>{item.title}</div>
            <div className={home.tSub}>
              <span className={home.who}>{item.who}</span>
              {item.tag !== undefined && (
                <span className={`${shell.aTag} ${shell[item.tag.type]}`}>{item.tag.text}</span>
              )}
            </div>
          </div>
          <span className={`${home.tStatus} ${home[item.status ?? "doing"]}`}>{item.statusText}</span>
        </div>
      );
    }

    // 待我审批：hover 显示 同意 / 驳回
    return (
      <div className={home.todo} key={item.key}>
        <div className={home.tIc}>{ICONS[item.icon] ?? ICONS["db"]}</div>
        <div className={home.tBody}>
          <div className={home.tTitle}>{item.title}</div>
          <div className={home.tSub}>
            <span className={home.who}>{item.who}</span>
            {item.time !== undefined && <span>{item.time}</span>}
            {item.tag !== undefined && (
              <span className={`${shell.aTag} ${shell[item.tag.type]}`}>{item.tag.text}</span>
            )}
          </div>
        </div>
        <div className={home.tOps}>
          <button
            type="button"
            className={`${home.btn} ${home.ok}`}
            disabled={busy !== ""}
            onClick={() => void decide(item.key, true)}
          >
            {busy === item.key ? "处理中…" : "同意"}
          </button>
          <button
            type="button"
            className={`${home.btn} ${home.no}`}
            disabled={busy !== ""}
            onClick={() => void decide(item.key, false)}
          >
            驳回
          </button>
        </div>
      </div>
    );
  };

  /** 空态 / 提示行：同一行位置复用，避免块高度跳动。 */
  const hint = (text: string) => (
    <div className={home.todo} key={`hint-${text}`}>
      <div className={home.tBody}>
        <div className={home.tSub}>{text}</div>
      </div>
    </div>
  );

  const inItems = pending.map(toPendingItem);
  const outItems = out.map(toOutItem);

  const listOf = (meta: { items: ApprovalItem[]; actionable: boolean; empty: string }) => {
    if (loading && meta.items.length === 0) return [hint("加载中…")];
    if (meta.items.length === 0) return [hint(note !== "" ? note : meta.empty)];
    return meta.items.map((item) => renderItem(item, meta.actionable));
  };

  return (
    <div className={`${home.section} ${home.anim} ${home.anim2}`}>
      <div className={home.secHead}>
        <div className={home.secTitle}>
          {ICONS["bell"]}
          <span>审批中心</span>
        </div>
        <div className={home.apvTabs}>
          <span className={tab === "in" ? `${home.atTab} ${home.on}` : home.atTab} onClick={() => setTab("in")}>
            待我审批<span className={home.cnt}>{pending.length}</span>
          </span>
          <span className={tab === "out" ? `${home.atTab} ${home.on}` : home.atTab} onClick={() => setTab("out")}>
            我发起的<span className={`${home.cnt} ${home.cyan}`}>{out.length}</span>
          </span>
        </div>
        {/* 跳到顶栏「审批中心」独立页（全量工作台）；壳没注入导航时（非桌面宿主）降级为不可点 */}
        {onOpenPage !== undefined ? (
          <div
            className={home.secMore}
            role="button"
            tabIndex={0}
            onClick={() => onOpenPage("approvals")}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") onOpenPage("approvals");
            }}
          >
            打开审批中心 →
          </div>
        ) : (
          <div className={home.secMore} style={{ cursor: "default" }}>
            打开审批中心 →
          </div>
        )}
      </div>
      <div className={home.todoList} style={{ display: tab === "in" ? "flex" : "none" }}>
        {listOf({ items: inItems, actionable: true, empty: "暂无待审批事项" })}
      </div>
      <div className={home.todoList} style={{ display: tab === "out" ? "flex" : "none" }}>
        {listOf({ items: outItems, actionable: false, empty: "暂无发起的审批" })}
      </div>
    </div>
  );
}
