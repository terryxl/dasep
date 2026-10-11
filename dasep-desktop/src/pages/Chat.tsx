import { useRef, useState } from "react";
import shell from "../styles/layout.module.scss";
import chat from "../styles/chat.module.scss";
import Composer from "../components/chat/Composer";
import ChatHistory from "../components/chat/ChatHistory";
import { useChatSession } from "../components/chat/useChatSession";
import { ICONS } from "../components/icons";

/** 聊天页面：上方为聊天历史（ChatHistory，数据来自 DSH 实时流），下方为 Composer 输入窗 + AI 免责声明 */
export default function Chat({
  sessionId,
  onOpenSettings,
}: {
  sessionId: string | null;
  onOpenSettings: (page?: string) => void;
}) {
  const [text, setText] = useState("");
  const [quote, setQuote] = useState<string | null>(null);
  // 右侧覆盖层开关：打开时小球消失、显示覆盖层（右上角关闭图标可收起）
  const [panelOpen, setPanelOpen] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const session = useChatSession(sessionId);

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
      <ChatHistory
        messages={session.messages}
        sessionId={session.sessionId}
        hasMore={session.hasMore}
        loadingMore={session.loadingMore}
        onLoadMore={() => {
          void session.loadMore();
        }}
        onDelete={(id) => session.removeMessage(id)}
        onQuote={onQuote}
        onNewSession={() => session.createNewSession()}
      />
      <div className={chat.composerWrap}>
        <Composer
          text={text}
          onText={setText}
          inputRef={inputRef}
          onPickQuick={pickQuick}
          hideQuickbar
          onOpenSettings={onOpenSettings}
          sessionId={session.sessionId}
          onSend={(t) => {
            void session.submit(t);
          }}
          quote={quote ? { text: quote, onClose: () => setQuote(null) } : undefined}
        />
      </div>
      <div className={chat.disclaimer}>内容由 AI 生成，请核实重要信息</div>
      {panelOpen ? (
        <aside className={chat.sidePanel}>
          <header className={chat.sideHead}>
            <span className={chat.sideTitle}>快捷助手</span>
            <button
              className={chat.sideClose}
              data-tip="关闭"
              aria-label="关闭"
              onClick={() => setPanelOpen(false)}
            >
              {ICONS["x"]}
            </button>
          </header>
          <div className={chat.sideBody} />
        </aside>
      ) : (
        <button
          className={chat.floatBall}
          title="快捷助手"
          aria-label="快捷助手"
          onClick={() => setPanelOpen(true)}
        >
          {ICONS["sparkles"]}
        </button>
      )}
    </div>
  );
}
