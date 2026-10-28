import { overview } from "@dasep-ai/component/src/data/home.ts";
import home from "@dasep-ai/component/src/chat-view/styles/home.module.scss";

/** 今日概览：您好，张三 + 工作空间标签 + 日期 */
export default function Overview({ wsName }: { wsName: string }) {
  return (
    <div className={`${home.overview} ${home.anim} ${home.anim1}`}>
      <div className={home.ovMain}>
        <h1>
          您好，{overview.greeting}
          <span className={home.workspaceTag}>{wsName}</span>
        </h1>
        <p>{overview.date}</p>
      </div>
    </div>
  );
}