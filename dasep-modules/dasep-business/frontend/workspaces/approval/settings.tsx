/**
 * 业务审批 —— 「业务系统」设置页的二级子页（插件化）。
 *
 * 由 `workspaces/business-system/BusinessSystemSettings.tsx` 作为二级导航目标懒加载，
 * **不再自带页头**：一级标题「业务系统」与二级导航由外层容器统一渲染。
 * 样式复用公共 `settingsStyles`（与「模型与智能」等设置页同源），不自写样式。
 */
import { settingsStyles as styles } from "@dasep-ai/component";

export default function ApprovalSettings() {
  return (
    <div className={styles.body}>
      <div className={styles.card}>
        <div className={styles.gt}>业务审批</div>
        <div className={styles.ds}>
          待我审批与我发起的审批。待办入口见左侧「审批中心」，本页只做审批相关配置的收口。
        </div>
      </div>
    </div>
  );
}
