// 【聊天卡片·暂时注释】首页下方的聊天输入卡片（Composer）整体下线。
// 恢复方式：搜索「聊天卡片·暂时注释」，把带该标记的行取消注释即可。
// import { useRef, useState } from "react";
import home from "../styles/home.module.scss";
import shell from "dasep-component/src/styles/layout.module.scss"
import Overview from "../components/Overview";
import ApprovalCenter from "../components/ApprovalCenter";
// 【聊天卡片·暂时注释】import Composer from "../components/chat/Composer";
import { useWorkspace } from "dasep-component"

/** 首页页面：概览 + 审批中心（聊天卡片当前已注释下线） */
export default function Home({ onOpenSettings }: { onOpenSettings: (page?: string) => void }) {
  // 首页标签显示「默认工作空间」（设置·通用指定），首次进入即反映，不必等点击「新建会话」。
  const { defaultLabel } = useWorkspace();

  // 【聊天卡片·暂时注释】卡片下线后 onOpenSettings 暂无使用方（noUnusedParameters 会报错），恢复时删掉下一行。
  void onOpenSettings;

  // 【聊天卡片·暂时注释 start】
  // const [text, setText] = useState("");
  // const inputRef = useRef<HTMLTextAreaElement>(null);
  //
  // const pickQuick = (value: string) => {
  //   setText(value);
  //   inputRef.current?.focus();
  // };
  // 【聊天卡片·暂时注释 end】

  return (
    <div className={shell.page}>
      <Overview wsName={defaultLabel} />
      <ApprovalCenter />
      {/* 【聊天卡片·暂时注释 start】
      <div className={`${home.homeMid} ${home.anim} ${home.anim3}`}>
        <Composer
          text={text}
          onText={setText}
          inputRef={inputRef}
          onPickQuick={pickQuick}
          onOpenSettings={onOpenSettings}
        />
      </div>
      【聊天卡片·暂时注释 end】 */}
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
