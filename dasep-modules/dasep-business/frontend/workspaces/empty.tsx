/**
 * 空菜单占位页：子业务（业务审批 / 业务辅助填报 / 交叉风控 / 单据预审 / 流程治理）
 * 尚未实现时，registerWorkspace 的 load 指向本占位，保证 workspace 有可渲染出口，
 * 侧栏「企业业务」只打开已实现的 biz.overview（全域数映）。
 */
import styles from './empty.module.scss'

export default function EmptyWorkspace() {
  return (
    <div className={styles.empty}>
      该业务模块建设中，敬请期待。
    </div>
  );
}
