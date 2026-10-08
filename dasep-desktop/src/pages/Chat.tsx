import { useRef, useState } from "react";
import { wsCycle } from "../../data/home";
import shell from "../styles/layout.module.scss";
import chat from "../styles/chat.module.scss";
import Composer from "../components/Composer";
import ChatHistory from "../components/ChatHistory";

/** 聊天页面：上方为聊天历史（ChatHistory 组件，仅聊天历史与输入框可选全选/滑动选择），下方为 Composer 输入窗 + AI 免责声明 */
export default function Chat({ session }: { session: string | null }) {
  const [wsName, setWsName] = useState(wsCycle[0]);
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const cycleWs = () =>
    setWsName((cur) => wsCycle[(wsCycle.indexOf(cur) + 1) % wsCycle.length]);

  const pickQuick = (value: string) => {
    setText(value);
    inputRef.current?.focus();
  };

  // 引用回复：把该条消息作为上下文带入输入框，开启新一轮对话
  const quote = (value: string) => {
    const quoted = value
      .split("\n")
      .map((l) => `> ${l}`)
      .join("\n");
    setText((cur) => (cur.trim() ? `${cur.trimEnd()}\n\n${quoted}` : quoted));
    inputRef.current?.focus();
  };

  return (
    <div className={`${shell.page} ${chat.page}`}>
      <ChatHistory session={session} onQuote={quote} />
      <div className={chat.composerWrap}>
        <Composer
          text={text}
          onText={setText}
          inputRef={inputRef}
          wsName={wsName}
          onCycleWs={cycleWs}
          onPickQuick={pickQuick}
          hideQuickbar
        />
      </div>
      <div className={chat.disclaimer}>内容由 AI 生成，请核实重要信息</div>
    </div>
  );
}