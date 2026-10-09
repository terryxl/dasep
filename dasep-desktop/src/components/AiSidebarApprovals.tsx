import { approvalSideCount, sidebarApprovals } from "../../data/home";
import { useAutoScrollbar } from "../hooks/useAutoScrollbar";
import { ICONS } from "./icons";
import shell from "../styles/layout.module.scss";

/** 左侧菜单第二卡片：业务审批模块（写操作/连接器/导出 胶囊） */
export default function AiSidebarApprovals() {
  const wrapRef = useAutoScrollbar<HTMLDivElement>();

  return (
    <>
      <div className={shell.cardT1}>
        {ICONS["filecheck"]}
        <span className={shell.cardT1Name}>业务审批</span>
        <span className={`${shell.navBadge} ${shell.red}`}>{approvalSideCount}</span>
      </div>
      <div ref={wrapRef} className={shell.apprWrap}>
        {sidebarApprovals.map((a) => (
          <div className={shell.appr} key={a.title}>
            <span className={shell.aTitle}>{a.title}</span>
            <span className={`${shell.aTag} ${shell[a.type]}`}>{a.tag}</span>
          </div>
        ))}
      </div>
    </>
  );
}