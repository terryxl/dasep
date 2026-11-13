import { ICONS, useAutoScrollbar, type QuoteAskPayload } from '@dasep-ai/component'
import styles from "../styles/library.module.scss";
import rf from "../styles/reflect-view.module.scss";
import { findView, realFormOf, reflectFormOf, type RfActive } from "../data/reflect";
import ReflectFormView from "./ReflectFormView.tsx";

/**
 * 全域数映 · 右侧工作区（独立组件，视觉与「知识库」右栏一致）。
 *
 * ★ 标题与归属**全部从 `ReflectTreeDto` 查**（`findView(viewId)`）—— 不再读 fixture 里那份
 * 冗余的系统 / 模块 / 标题（那三个字段已删，它们曾是第二份真源且已经漂移过）。
 *
 * 主体按选区渲染：
 *  - 选中的表单**备了契约件** → `ReflectFormView` 渲染该表单的列表页；
 *    此时**顶部长条由 `ReflectFormView` 自带**（因为工具栏按钮要长在那一行、靠右），本件不重复渲染；
 *  - 其余情况 → 顶部长条 + 占位提示。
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
  const located = findView(active.viewId);
  const title = located?.view.title ?? "全域数映";
  const ic = located === undefined ? "book" : "filetext";
  const sbRef = useAutoScrollbar<HTMLElement>();
  // mock 件优先（开发期三条演示数据）；真实目录（P3）用契约 spec 出页面、行数据由 reflectQuery 拉。
  const fixture = reflectFormOf(active.viewId) ?? realFormOf(active.viewId);

  return (
    <section className={`${styles.lbMain} ${styles.lbMainAuto}`} ref={sbRef}>
      {fixture ? (
        // 列表页：顶部标题长条 + 工具栏（导出 / 新建）由 ReflectFormView 自带
        <ReflectFormView
          key={active.viewId ?? fixture.businessId}
          fixture={fixture}
          /* ★ 授权求值的键（= ViewDescriptor.viewId），右侧按钮 / 字段策略都按它算 */
          viewId={active.viewId ?? ""}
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
              {active.viewId ? "这个业务还没准备契约" : "选一个业务，看它的表单"}
            </span>
            <span className={rf.emptyHint}>
              {active.viewId
                ? "左树只列「已提交契约」的表单（树 = 授权的投影）。到「设置 → 业务系统 → 系统接入」登记系统并提交契约、点「生成工具」后，这里才会出真实列表页。"
                : "在左侧三级树里点开「业务系统 → 业务模块 → 业务」，右侧会渲染该业务的表单列表页。"}
            </span>
          </div>
        </>
      )}
    </section>
  );
}
