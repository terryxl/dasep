/**
 * 审批中心 —— 首页桌面块（模块注入，壳按注册顺序渲染）。
 * 原 dasep-desktop/src/components/ApprovalCenter.tsx 迁入；数据/mock 随块归位。
 */
import { useState } from "react";
import { approvalIn, approvalOut, type ApprovalItem } from "./approval.data";
import { ICONS } from "@dasep-ai/component"
import home from "./approval-center.module.scss";
import shell from "@dasep-ai/component/src/styles/layout.module.scss"

const STATUS_LABEL: Record<NonNullable<ApprovalItem["status"]>, string> = {
  wait: "待审批",
  doing: "审批中",
};

/** 审批中心：待我审批 / 我发起的 双 tab + 同意/驳回（本地演示交互） */
export default function ApprovalCenter() {
  const [tab, setTab] = useState<"in" | "out">("in");
  const [doneIds, setDoneIds] = useState<Set<string>>(() => new Set());
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(() => new Set());

  const decide = (id: string) => {
    if (doneIds.has(id)) return;
    setDoneIds((s) => new Set(s).add(id));
    window.setTimeout(() => setHiddenIds((s) => new Set(s).add(id)), 450);
  };

  const renderItem = (item: ApprovalItem) => {
    // 我发起的：状态胶囊（无操作按钮）
    if (item.status !== undefined) {
      return (
        <div className={home.todo} key={item.key}>
          <div className={home.tIc}>{ICONS[item.icon]}</div>
          <div className={home.tBody}>
            <div className={home.tTitle}>{item.title}</div>
            <div className={home.tSub}>
              <span className={home.who}>{item.who}</span>
              {item.tag !== undefined && (
                <span className={`${shell.aTag} ${shell[item.tag.type]}`}>{item.tag.text}</span>
              )}
            </div>
          </div>
          <span className={`${home.tStatus} ${home[item.status]}`}>{STATUS_LABEL[item.status]}</span>
        </div>
      );
    }

    // 待我审批：hover 显示 同意 / 驳回
    return (
      <div
        className={`${home.todo}${doneIds.has(item.key) ? ` ${home.done}` : ""}`}
        key={item.key}
        style={hiddenIds.has(item.key) ? { display: "none" } : undefined}
      >
        <div className={home.tIc}>{ICONS[item.icon]}</div>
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
          <button className={`${home.btn} ${home.ok}`} onClick={() => decide(item.key)}>
            同意
          </button>
          <button className={`${home.btn} ${home.no}`} onClick={() => decide(item.key)}>
            驳回
          </button>
        </div>
      </div>
    );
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
            待我审批<span className={home.cnt}>{approvalIn.length}</span>
          </span>
          <span className={tab === "out" ? `${home.atTab} ${home.on}` : home.atTab} onClick={() => setTab("out")}>
            我发起的<span className={`${home.cnt} ${home.cyan}`}>{approvalOut.length}</span>
          </span>
        </div>
        <div className={home.secMore}>打开审批中心 →</div>
      </div>
      <div className={home.todoList} style={{ display: tab === "in" ? "flex" : "none" }}>
        {approvalIn.map(renderItem)}
      </div>
      <div className={home.todoList} style={{ display: tab === "out" ? "flex" : "none" }}>
        {approvalOut.map(renderItem)}
      </div>
    </div>
  );
}
