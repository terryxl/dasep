import { useRef, useState } from "react";
import { wsCycle } from "../../data/home";
import home from "../styles/home.module.scss";
import shell from "../styles/layout.module.scss";
import Overview from "../components/Overview";
import ApprovalCenter from "../components/ApprovalCenter";
import Composer from "../components/Composer";

/** 首页页面：概览 + 审批中心 + 聊天窗口（页面内容，壳由 Layout 提供） */
export default function Home() {
  const [wsName, setWsName] = useState(wsCycle[0]);
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const cycleWs = () =>
    setWsName((cur) => wsCycle[(wsCycle.indexOf(cur) + 1) % wsCycle.length]);

  const pickQuick = (value: string) => {
    setText(value);
    inputRef.current?.focus();
  };

  return (
    <div className={shell.page}>
      <Overview wsName={wsName} />
      <ApprovalCenter />
      <div className={`${home.homeMid} ${home.anim} ${home.anim3}`}>
        <Composer
          text={text}
          onText={setText}
          inputRef={inputRef}
          wsName={wsName}
          onCycleWs={cycleWs}
          onPickQuick={pickQuick}
        />
      </div>
      <footer className={home.pageFoot}>
        <span>
          <a onClick={(e) => e.preventDefault()}>操作手册</a>{" "}
          <span className={home.sep}>·</span>{" "}
          <a onClick={(e) => e.preventDefault()}>快捷键说明</a>{" "}
          <span className={home.sep}>·</span>{" "}
          <a onClick={(e) => e.preventDefault()}>数据安全白皮书</a>
        </span>
        <span>DASEP 数字AI智能执行中枢 · v2.4 · 本地执行</span>
      </footer>
    </div>
  );
}