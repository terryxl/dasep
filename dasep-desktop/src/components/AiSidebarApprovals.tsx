import { approvalSideCount, sidebarApprovals } from "../../data/home";
import shell from "../styles/layout.module.scss";

/** 左侧菜单第二卡片：业务审批模块（写操作/连接器/导出 胶囊） */
export default function AiSidebarApprovals() {
  return (
    <>
      <div className={shell.cardT1}>
        <span
          className={shell.bar}
          style={{ background: "linear-gradient(135deg,#f87171,#fbbf24)" }}
        />
        业务审批<span className={shell.navBadge}>{approvalSideCount}</span>
      </div>
      <div className={shell.apprWrap}>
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