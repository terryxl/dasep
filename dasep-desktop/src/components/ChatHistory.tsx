import type { ReactNode } from "react";
import chat from "../styles/chat.module.scss";

/** 聊天对话历史（mock）：用户指令 + AI 回复气泡。
 *  根节点带 data-selectable：全局仅此区域（与输入框）允许选中/全选 */
export default function ChatHistory({ session }: { session: string | null }) {
  if (!session) {
    return (
      <div className={chat.history} data-selectable>
        <div className={chat.empty}>请从左侧选择一条会话，开始对话</div>
      </div>
    );
  }

  const messages = buildMessages(session);

  return (
    <div className={chat.history} data-selectable>
      <div className={chat.msgList}>
        {messages.map((m, i) => (
          <MessageRow key={i} msg={m} />
        ))}
      </div>
    </div>
  );
}

function MessageRow({ msg }: { msg: Message }) {
  const isAi = msg.role === "ai";
  return (
    <div className={isAi ? chat.he : chat.me}>
      <span className={chat.avatar}>{isAi ? "智" : "张"}</span>
      <div className={chat.bubble}>{renderText(msg.text)}</div>
    </div>
  );
}

const renderText = (text: string): ReactNode[] =>
  text.split("\n").map((seg, i) => <span key={i}>{seg}</span>);

interface Message {
  role: "user" | "ai";
  text: string;
}

function buildMessages(session: string): Message[] {
  return [
    { role: "user", text: session },
    {
      role: "ai",
      text: `好的，已收到任务“${session}”。\n我先核对数据范围与权限，随后会自动完成并汇报结果。`,
    },
    {
      role: "ai",
      text: "已读取相关数据源并完成校验：\n• 涉及 3 个表、共 4,216 条记录\n• 风险项 1 条，待你确认后处理\n\n需要我继续执行吗？",
    },
    { role: "user", text: "继续，风险项按默认规则处理。" },
    {
      role: "ai",
      text: "已按默认规则处理完成，结果与导出文件已整理到本会话中，随时可复核。",
    },
  ];
}