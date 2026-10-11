import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import chat from "../../styles/chat.module.scss";
import { useAutoScrollbar } from "../../hooks/useAutoScrollbar";
import { ICONS, IconCaret, IconDots } from "../icons";
import MoreMenu, { type MoreMenuItem } from "../MoreMenu";
import TagPicker from "./TagPicker";
import { chatMessages, type ChatMessage } from "../../../data/chat";

/** 聊天对话历史（mock，数据见 data/chat.ts）：
 *  用户消息 = 悬停后在气泡下方靠右显示 时间 + 复制；
 *  AI 消息 = 恒显，头行显示「Dasep」，气泡下方靠左显示
 *    复制/点赞/点踩/导出/「…」更多（重新生成/收藏/引用回复/翻译/新会话中继续/分享/删除，图标+文字）/时间；
 *    图标按钮悬浮时在其上方显示 tip。
 *  session 为空（新建会话窗口）时展示 data/chat.ts 的默认演示历史。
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
  const [messages, setMessages] = useState<ChatMessage[]>(() => chatMessages(session));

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
    setMessages(chatMessages(session));
  }, [session]);

  const toBottom = () => {
    const el = boxRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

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
  msg: ChatMessage;
  onQuote?: (text: string) => void;
  onNewSession?: () => void;
  onDelete: (id: number) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [vote, setVote] = useState<"up" | "down" | null>(null);
  const [faved, setFaved] = useState(false);
  // 标签：已选集合 + 弹出层开关 + 触发按钮（作为弹出层定位锚点）
  const [tags, setTags] = useState<string[]>([]);
  const [tagOpen, setTagOpen] = useState(false);
  const tagBtnRef = useRef<HTMLButtonElement | null>(null);
  // 是否在模型上下文中（默认加入；点击可移除/加入）
  const [inContext, setInContext] = useState(true);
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

  // 标签多选：点已选则取消，未选则加入
  const toggleTag = (t: string) =>
    setTags((cur) => (cur.includes(t) ? cur.filter((x) => x !== t) : [...cur, t]));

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
          {tags.length > 0 && (
            <div className={chat.tags}>
              {tags.map((t) => (
                <button
                  key={t}
                  type="button"
                  className={`${chat.tag} ${chat[tagCls(t)]}`}
                  onClick={() => toggleTag(t)}
                >
                  {t}
                </button>
              ))}
            </div>
          )}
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
            <button
              className={inContext ? chat.act : `${chat.act} ${chat.removed}`}
              data-tip={inContext ? "从模型上下文中移除" : "加入模型上下文"}
              aria-label={inContext ? "从模型上下文中移除" : "加入模型上下文"}
              onClick={() => setInContext((v) => !v)}
            >
              {ICONS["link"]}
            </button>
            <button
              ref={tagBtnRef}
              className={tags.length ? `${chat.act} ${chat.on}` : chat.act}
              data-tip="标签"
              aria-label="标签"
              onClick={() => setTagOpen((o) => !o)}
            >
              {ICONS["tag"]}
            </button>
          </div>
          {tagOpen && (
            <TagPicker
              anchor={tagBtnRef.current}
              value={tags}
              onChange={toggleTag}
              onClose={() => setTagOpen(false)}
            />
          )}
        </div>
      </div>
    );
  }

  const menuItems: MoreMenuItem[] = [
    {
      key: "summarize",
      label: "摘要",
      icon: ICONS["summary"],
      onClick: () => {
        setAnchor(null);
        summarize();
      },
    },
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
        {tags.length > 0 && (
          <div className={chat.tags}>
            {tags.map((t) => (
              <button
                key={t}
                type="button"
                className={`${chat.tag} ${chat[tagCls(t)]}`}
                onClick={() => toggleTag(t)}
              >
                {t}
              </button>
            ))}
          </div>
        )}
        <div className={chat.meta}>
          <button
            ref={tagBtnRef}
            className={tags.length ? `${chat.act} ${chat.on}` : chat.act}
            data-tip="标签"
            aria-label="标签"
            onClick={() => setTagOpen((o) => !o)}
          >
            {ICONS["tag"]}
          </button>
          <button
            className={inContext ? chat.act : `${chat.act} ${chat.removed}`}
            data-tip={inContext ? "从模型上下文中移除" : "加入模型上下文"}
            aria-label={inContext ? "从模型上下文中移除" : "加入模型上下文"}
            onClick={() => setInContext((v) => !v)}
          >
            {ICONS["link"]}
          </button>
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
        {tagOpen && (
          <TagPicker
            anchor={tagBtnRef.current}
            value={tags}
            onChange={toggleTag}
            onClose={() => setTagOpen(false)}
          />
        )}
      </div>
    </div>
  );
}

const summarize = () => {};
const regenerate = () => {};
const share = () => {};
const translate = () => {};

// 标签 → 颜色类：原始材料=绿 / 待复核=黄 / 重点条款=红（对应 chat.module.scss 的 tagGreen/tagYellow/tagRed）
const tagCls = (t: string) =>
  t === "原始材料" ? "tagGreen" : t === "待复核" ? "tagYellow" : "tagRed";

const fmtTime = (d: Date) =>
  `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes(),
  ).padStart(2, "0")}`;

const renderText = (text: string): ReactNode[] =>
  text.split("\n").map((seg, i) => <span key={i}>{seg}</span>);

