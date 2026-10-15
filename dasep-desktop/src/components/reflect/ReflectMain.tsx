import { ICONS } from "../icons";
import styles from "../../styles/library.module.scss";
import rf from "../../styles/reflect-view.module.scss";
import { useAutoScrollbar } from "../../hooks/useAutoScrollbar";
import { reflectTitle, type RfActive } from "../../../data/reflect";
import { reflectFormOf } from "../../../data/reflect-forms/index.ts";
import type { QuoteAskPayload } from "../../store/quoteAsk";
import ReflectFormView from "./ReflectFormView.tsx";

/**
 * 全域数映 · 右侧工作区（独立组件，视觉与「资料库」右栏一致）。
 *
 * 顶部长条显示当前选区名称；主体按选区渲染：
 *  - 选中的业务**备了 mock 件** → `ReflectFormView` 渲染该业务的表单列表页
 *    （凭证管理 / 科目余额表，见 `dasep-desktop/data/reflect-forms/`）。
 *    此时**顶部长条由 `ReflectFormView` 自带**（因为工具栏按钮要长在那一行、靠右），
 *    本件不重复渲染；
 *  - 其余选区 → 顶部长条 + 占位提示。
 *
 * `onQuoteAsk` 原样透传给列表页（列表勾选后的批量「引用提问」走它），本件不参与交接。
 */
export default function ReflectMain({
  active,
  onQuoteAsk,
}: {
  active: RfActive;
  onQuoteAsk: (payload: QuoteAskPayload) => void;
}) {
  const title = reflectTitle(active);
  const ic = active.businessId ? "filetext" : active.moduleId ? "layers" : active.systemId ? "db" : "book";
  const sbRef = useAutoScrollbar<HTMLElement>();
  const fixture = reflectFormOf(active.businessId);

  return (
    <section className={`${styles.lbMain} ${styles.lbMainAuto}`} ref={sbRef}>
      {fixture ? (
        // 列表页：顶部「凭证管理」长条 + 工具栏（导出 / 刷新 / 新建）由 ReflectFormView 自带
        <ReflectFormView
          key={fixture.businessId}
          fixture={fixture}
          title={title}
          icon={ic}
          onQuoteAsk={onQuoteAsk}
        />
      ) : (
        <>
          <div className={styles.lbTopCard}>
            <div className={styles.lbNameStatic}>
              <span className={styles.lbNameBtnIc}>{ICONS[ic]}</span>
              <span className={styles.lbNameText}>{title}</span>
            </div>
          </div>

          <div className={rf.empty}>
            <span className={rf.emptyTitle}>
              {active.businessId ? "这个业务还没准备契约" : "选一个业务，看它的表单"}
            </span>
            <span className={rf.emptyHint}>
              {active.businessId
                ? "本轮只为「凭证管理」「科目余额表」备了 mock OpenAPI + 权限元数据（见 dasep-desktop/data/reflect-forms/），其它业务待补。"
                : "在左侧三级树里点开「业务系统 → 业务模块 → 业务」，右侧会渲染该业务的表单列表页。"}
            </span>
          </div>
        </>
      )}
    </section>
  );
}
