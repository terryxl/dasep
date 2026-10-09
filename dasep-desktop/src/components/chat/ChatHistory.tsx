import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import chat from "../../styles/chat.module.scss";
import { useAutoScrollbar } from "../../hooks/useAutoScrollbar";
import { ICONS, IconCaret, IconDots } from "../icons";
import MoreMenu, { type MoreMenuItem } from "../MoreMenu";

/** 聊天对话历史（mock）：
 *  用户消息 = 悬停后在气泡下方靠右显示 时间 + 复制；
 *  AI 消息 = 恒显，头行显示「Dasep」，气泡下方靠左显示
 *    复制/点赞/点踩/导出/「…」更多（重新生成/收藏/引用回复/翻译/新会话中继续/分享/删除，图标+文字）/时间；
 *    图标按钮悬浮时在其上方显示 tip。
 *  根节点带 data-selectable：全局仅此区域（与输入框）允许选中/全选；
 *  未到底部时在历史区下部居中显示「回到底部」箭头。 */
export default function ChatHistory({
  session,
  onQuote,
  onNewSession,
}: {
  session: string | null;
  onQuote?: (text: string) => void;
  onNewSession?: () => void;
}) {
  const sbRef = useAutoScrollbar<HTMLDivElement>();
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [showDown, setShowDown] = useState(false);
  const [messages, setMessages] = useState<Message[]>(() =>
    session ? buildMessages(session) : [],
  );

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

  // 切换会话后重建消息列表
  useEffect(() => {
    setMessages(session ? buildMessages(session) : []);
  }, [session]);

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

  return (
    <div className={chat.zone}>
      <div ref={setBox} className={chat.history} data-selectable>
        <div className={chat.msgList}>
          {messages.map((m) => (
            <MessageRow
              key={m.id}
              msg={m}
              onQuote={onQuote}
              onNewSession={onNewSession}
              onDelete={(id) => setMessages((ms) => ms.filter((x) => x.id !== id))}
            />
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

function MessageRow({
  msg,
  onQuote,
  onNewSession,
  onDelete,
}: {
  msg: Message;
  onQuote?: (text: string) => void;
  onNewSession?: () => void;
  onDelete: (id: number) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [vote, setVote] = useState<"up" | "down" | null>(null);
  const [faved, setFaved] = useState(false);
  // 「…」菜单：anchor = 鼠标点击位置（菜单显示在其右下），pos = 越界修正后的最终位置
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const wrapRef = useRef<HTMLSpanElement | null>(null);

  // 点击弹层外 / Esc 关闭「…」菜单
  useEffect(() => {
    if (!anchor) return;
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setAnchor(null);
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setAnchor(null);
    };
    document.addEventListener("click", onDoc);
    document.addEventListener("keydown", onEsc);
    return () => {
      document.removeEventListener("click", onDoc);
      document.removeEventListener("keydown", onEsc);
    };
  }, [anchor]);

  // 菜单出现在鼠标右下；贴边越界时翻到鼠标的另一侧
  useEffect(() => {
    if (!anchor) {
      setPos(null);
      return;
    }
    const menu = wrapRef.current?.querySelector("[data-more-menu]");
    if (!menu) return;
    const r = menu.getBoundingClientRect();
    const gap = 10;
    let left = anchor.x + gap;
    let top = anchor.y + gap;
    if (left + r.width > window.innerWidth - 8) left = Math.max(8, anchor.x - r.width - gap);
    if (top + r.height > window.innerHeight - 8) top = Math.max(8, anchor.y - r.height - gap);
    setPos({ x: left, y: top });
  }, [anchor]);

  const copy = () => {
    navigator.clipboard?.writeText(msg.text).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1400);
      },
      () => {},
    );
  };

  const onVote = (v: "up" | "down") => setVote((cur) => (cur === v ? null : v));

  const exportMsg = () => {
    const blob = new Blob([msg.text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `dasep-${msg.id}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const iconBtn = (key: string, tip: string, onClick: () => void, on = false) => (
    <button
      key={key}
      className={on ? `${chat.act} ${chat.on}` : chat.act}
      data-tip={tip}
      aria-label={tip}
      onClick={onClick}
    >
      {ICONS[key]}
    </button>
  );

  if (msg.role === "user") {
    return (
      <div className={chat.me}>
        <div className={chat.col}>
          <div className={chat.bubble}>{renderText(msg.text)}</div>
          <div className={`${chat.meta} ${chat.meMeta}`}>
            <span className={chat.time}>{fmtTime(msg.at)}</span>
            <button
              className={chat.act}
              data-tip={copied ? "已复制" : "复制"}
              aria-label="复制"
              onClick={copy}
            >
              {ICONS["copy"]}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const menuItems: MoreMenuItem[] = [
    {
      key: "regenerate",
      label: "重新生成",
      icon: ICONS["refresh"],
      onClick: () => {
        setAnchor(null);
        regenerate();
      },
    },
    {
      key: "favorite",
      label: "收藏",
      icon: ICONS["bookmark"],
      active: faved,
      onClick: () => {
        setAnchor(null);
        setFaved((v) => !v);
      },
    },
    {
      key: "quote",
      label: "引用回复",
      icon: ICONS["reply"],
      onClick: () => {
        setAnchor(null);
        onQuote?.(msg.text);
      },
    },
    {
      key: "translate",
      label: "翻译",
      icon: ICONS["translate"],
      onClick: () => {
        setAnchor(null);
        translate();
      },
    },
    {
      key: "newSession",
      label: "新会话中继续",
      icon: ICONS["chat"],
      tip: "在新会话中继续",
      onClick: () => {
        setAnchor(null);
        onNewSession?.();
      },
    },
    {
      key: "share",
      label: "分享",
      icon: ICONS["share"],
      onClick: () => {
        setAnchor(null);
        share();
      },
    },
    {
      key: "delete",
      label: "删除",
      icon: ICONS["trash"],
      danger: true,
      onClick: () => {
        setAnchor(null);
        onDelete(msg.id);
      },
    },
  ];

  return (
    <div className={chat.he}>
      <span className={chat.avatar}>D</span>
      <div className={chat.col}>
        <div className={chat.name}>Dasep</div>
        <div className={chat.bubble}>{renderText(msg.text)}</div>
        <div className={chat.meta}>
          {iconBtn("copy", copied ? "已复制" : "复制", copy)}
          {iconBtn("like", vote === "up" ? "取消点赞" : "点赞", () => onVote("up"), vote === "up")}
          {iconBtn(
            "dislike",
            vote === "down" ? "取消点踩" : "点踩",
            () => onVote("down"),
            vote === "down",
          )}
          {iconBtn("download", "导出", exportMsg)}
          <span className={chat.moreWrap} ref={wrapRef}>
            <button
              className={chat.act}
              data-tip="更多操作"
              aria-label="更多操作"
              onClick={(e) =>
                anchor ? setAnchor(null) : setAnchor({ x: e.clientX, y: e.clientY })
              }
            >
              <IconDots />
            </button>
            {anchor && (
              <MoreMenu
                items={menuItems}
                style={{
                  position: "fixed",
                  right: "auto",
                  bottom: "auto",
                  width: "max-content",
                  left: pos ? pos.x : anchor.x + 10,
                  top: pos ? pos.y : anchor.y + 10,
                }}
              />
            )}
          </span>
          <span className={chat.time}>{fmtTime(msg.at)}</span>
        </div>
      </div>
    </div>
  );
}

const regenerate = () => {};
const share = () => {};
const translate = () => {};

const fmtTime = (d: Date) =>
  `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes(),
  ).padStart(2, "0")}`;

const renderText = (text: string): ReactNode[] =>
  text.split("\n").map((seg, i) => <span key={i}>{seg}</span>);

interface Message {
  id: number;
  role: "user" | "ai";
  text: string;
  at: Date;
}

function buildMessages(session: string): Message[] {
  const list: Omit<Message, "id">[] = [
    { role: "user", text: session, at: new Date(2026, 9, 5, 22, 39) },
    {
      role: "ai",
      text: `好的，已收到任务“${session}”。\n我先核对数据范围与权限，随后会自动完成并汇报结果。`,
      at: new Date(2026, 9, 5, 22, 39),
    },
    {
      role: "ai",
      text: "已读取相关数据源并完成校验：\n• 涉及 3 个表、共 4,216 条记录\n• 风险项 1 条，待你确认后处理\n\n需要我继续执行吗？",
      at: new Date(2026, 9, 5, 22, 41),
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
    },
    { role: "user", text: "授权通过了，继续。", at: new Date(2026, 9, 5, 23, 1) },
    {
      role: "ai",
      text: "已同步 4 条结果到企业微信「财务审批群」，并附上导出文件链接。",
      at: new Date(2026, 9, 5, 23, 2),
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
    },
  ];
  return list.map((m, i) => ({ ...m, id: i }));
}
