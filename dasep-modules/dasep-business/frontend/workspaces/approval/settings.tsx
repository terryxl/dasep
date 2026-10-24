/**
 * 业务审批模块设置页（插件化）。
 * 由 dasep-business/frontend/index.ts 经 registerSetting 贡献，插入壳设置弹窗。
 * 样式**复用公共** `settingsStyles`（`@dasep-ai/component` 主入口导出的 model-settings 样式）
 * （与「模型与智能」/「知识库」设置页同源），不自写样式。
 */
import { settingsStyles as styles } from "@dasep-ai/component";

export default function ApprovalSettings() {
  return (
    <div className={styles.wmHead}>
      <div>
        <div className={styles.wmTitle}>业务审批</div>
        <div className={styles.wmSub}>业务审批 · 待我审批与我发起的审批</div>
      </div>
    </div>
  );
}
