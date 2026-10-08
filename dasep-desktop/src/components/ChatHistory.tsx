import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import chat from "../styles/chat.module.scss";
import { useAutoScrollbar } from "../hooks/useAutoScrollbar";
import { ICONS, IconCaret } from "./icons";

/** 聊天对话历史（mock）：
 *  用户消息 = 悬停后在气泡下方靠右显示 时间 + 复制；
 *  AI 消息 = 恒显，头行显示「Dasep」，气泡下方靠左显示 复制/重新生成/分享/消耗 token/时间。
 *  根节点带 data-selectable：全局仅此区域（与输入框）允许选中/全选；
 *  未到底部时在历史区下部居中显示「回到底部」箭头。 */
export default function ChatHistory({ session }: { session: string | null }) {
  const sbRef = useAutoScrollbar<HTMLDivElement>();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [showDown, setShowDown] = useState(false);

  const onScroll = useCallback(() => {
    const el = boxRef.current;
    if (!el) return;
    setShowDown(el.scrollHeight - el.scrollTop - el.clientHeight > 24);
  }, []);

  const setBox = useCallback(
    (el: HTMLDivElement | null) => {
      boxRef.current?.removeEventListener("scroll", onScroll);
      boxRef.current = el;
      if (el) {
        el.addEventListener("scroll", onScroll, { passive: true });
        onScroll();
      }
      sbRef(el);
    },
    [onScroll, sbRef],
  );

  // 切换会话后内容高度变化，重新判定是否到底部
  useEffect(() => {
    onScroll();
  }, [session, onScroll]);

  const toBottom = () => {
    const el = boxRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  if (!session) {
    return (
      <div className={chat.history} data-selectable>
        <div className={chat.empty}>请从左侧选择一条会话，开始对话</div>
      </div>
    );
  }

  const messages = buildMessages(session);

  return (
    <div className={chat.zone}>
      <div ref={setBox} className={chat.history} data-selectable>
        <div className={chat.msgList}>
          {messages.map((m, i) => (
            <MessageRow key={i} msg={m} />
          ))}
        </div>
      </div>
      {showDown && (
        <button className={chat.downBtn} title="回到底部" onClick={toBottom}>
          <IconCaret />
        </button>
      )}
    </div>
  );
}

function MessageRow({ msg }: { msg: Message }) {
  const [copied, setCopied] = useState(false);

  const copy = () => {
    navigator.clipboard?.writeText(msg.text).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      },
      () => {},
    );
  };

  const copyBtn = (
    <button className={chat.act} title={copied ? "已复制" : "复制"} onClick={copy}>
      {ICONS["copy"]}
    </button>
  );

  if (msg.role === "user") {
    return (
      <div className={chat.me}>
        <div className={chat.col}>
          <div className={chat.bubble}>{renderText(msg.text)}</div>
          <div className={`${chat.meta} ${chat.meMeta}`}>
            <span className={chat.time}>{fmtTime(msg.at)}</span>
            {copyBtn}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={chat.he}>
      <span className={chat.avatar}>D</span>
      <div className={chat.col}>
        <div className={chat.name}>Dasep</div>
        <div className={chat.bubble}>{renderText(msg.text)}</div>
        <div className={chat.meta}>
          {copyBtn}
          <button className={chat.act} title="重新生成" onClick={regenerate}>
            {ICONS["refresh"]}
          </button>
          <button className={chat.act} title="分享" onClick={share}>
            {ICONS["share"]}
          </button>
          <span className={chat.tokens}>共消耗 {msg.tokens} tokens</span>
          <span className={chat.time}>{fmtTime(msg.at)}</span>
        </div>
      </div>
    </div>
  );
}

const regenerate = () => {};
const share = () => {};

const fmtTime = (d: Date) =>
  `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes(),
  ).padStart(2, "0")}`;

const renderText = (text: string): ReactNode[] =>
  text.split("\n").map((seg, i) => <span key={i}>{seg}</span>);

interface Message {
  role: "user" | "ai";
  text: string;
  at: Date;
  tokens?: number;
}

function buildMessages(session: string): Message[] {
  return [
    { role: "user", text: session, at: new Date(2026, 9, 5, 22, 39) },
    {
      role: "ai",
      text: `好的，已收到任务“${session}”。\n我先核对数据范围与权限，随后会自动完成并汇报结果。`,
      at: new Date(2026, 9, 5, 22, 39),
      tokens: 316,
    },
    {
      role: "ai",
      text: "已读取相关数据源并完成校验：\n• 涉及 3 个表、共 4,216 条记录\n• 风险项 1 条，待你确认后处理\n\n需要我继续执行吗？",
      at: new Date(2026, 9, 5, 22, 41),
      tokens: 528,
    },
    {
      role: "user",
      text: "继续，风险项按默认规则处理。",
      at: new Date(2026, 9, 5, 22, 46),
    },
    {
      role: "ai",
      text: "已按默认规则处理完成，结果与导出文件已整理到本会话中，随时可复核。",
      at: new Date(2026, 9, 5, 22, 47),
      tokens: 214,
    },
    {
      role: "user",
      text: "风险项按哪个规则处理的？先给我看规则摘要。",
      at: new Date(2026, 9, 5, 22, 49),
    },
    {
      role: "ai",
      text: "默认规则如下：\n• 金额 ≤ 5,000 元：自动放行\n• 5,000 – 50,000 元：二级审批\n• > 50,000 元：三级审批并抄送财务负责人\n\n本次风险项金额 3,280 元，落在自动放行区间，已直接处理。",
      at: new Date(2026, 9, 5, 22, 50),
      tokens: 402,
    },
    {
      role: "user",
      text: "好，另外把结果同步到企业微信。",
      at: new Date(2026, 9, 5, 22, 53),
    },
    {
      role: "ai",
      text: "企业微信连接器需要授权后才能写入。我已发起授权申请，待你在「我的授权」中通过后会自动继续。",
      at: new Date(2026, 9, 5, 22, 54),
      tokens: 268,
    },
    { role: "user", text: "授权通过了，继续。", at: new Date(2026, 9, 5, 23, 1) },
    {
      role: "ai",
      text: "已同步 4 条结果到企业微信「财务审批群」，并附上导出文件链接。",
      at: new Date(2026, 9, 5, 23, 2),
      tokens: 231,
    },
    {
      role: "user",
      text: "把本月的对账差异也一并汇总。",
      at: new Date(2026, 9, 5, 23, 6),
    },
    {
      role: "ai",
      text: "本月对账差异共 12 笔，合计差异金额 8,432.17 元：\n• 供应商单方入账 7 笔\n• 时间性差异 4 笔（次月到账）\n• 待核销 1 笔\n\n明细已生成 CSV，可在本会话中下载。",
      at: new Date(2026, 9, 5, 23, 8),
      tokens: 611,
    },
    {
      role: "user",
      text: "待核销那笔先挂起，其他处理掉。",
      at: new Date(2026, 9, 5, 23, 10),
    },
    {
      role: "ai",
      text: "处理完成：7 笔已确认入账、4 笔标记为时间性差异，1 笔已挂起并加入下月跟踪清单。",
      at: new Date(2026, 9, 5, 23, 11),
      tokens: 288,
    },
  ];
}
