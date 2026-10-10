import { useRef, useState } from "react";
import shell from "../styles/layout.module.scss";
import chat from "../styles/chat.module.scss";
import Composer from "../components/chat/Composer";
import ChatHistory from "../components/chat/ChatHistory";

/** 聊天页面：上方为聊天历史（ChatHistory 组件，仅聊天历史与输入框可选全选/滑动选择），下方为 Composer 输入窗 + AI 免责声明 */
export default function Chat({
  session,
  onOpenSettings,
}: {
  session: string | null;
  onOpenSettings: (page?: string) => void;
}) {
  const [text, setText] = useState("");
  const [quote, setQuote] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const pickQuick = (value: string) => {
    setText(value);
    inputRef.current?.focus();
  };

  // 引用回复：把该条消息作为上下文，显示在聊天窗口上边框的引用条里，开启新一轮对话
  const onQuote = (value: string) => {
    setQuote(value);
    inputRef.current?.focus();
  };

  return (
    <div className={`${shell.page} ${chat.page}`}>
      <ChatHistory session={session} onQuote={onQuote} />
      <div className={chat.composerWrap}>
        <Composer
          text={text}
          onText={setText}
          inputRef={inputRef}
          onPickQuick={pickQuick}
          hideQuickbar
          onOpenSettings={onOpenSettings}
          quote={quote ? { text: quote, onClose: () => setQuote(null) } : undefined}
        />
      </div>
      <div className={chat.disclaimer}>内容由 AI 生成，请核实重要信息</div>
    </div>
  );
}
