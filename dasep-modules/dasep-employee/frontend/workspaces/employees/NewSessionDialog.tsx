/**
 * 「新建会话」二次确认弹窗（2026-11-01，用户要求：点「新建」必须先讲清归档的用途）。
 *
 * 为什么要挡一道：单聊默认语义是**接着聊**，用户只有在主动想「换话题 / 清上下文」时才会点
 * 「新建」；而这一步会把当前主线归档掉（上下文清零），是不可逆的。原来的按钮只靠 `title`
 * 提示一句「归档当前主线（不删，可在「会话」切回查阅）」，鼠标没停够根本看不到 —— 一旦误点
 * 就只能看着员工「失忆」。所以做成显式确认，并把三件事分别说清：
 *   ① 会丢什么（当前主线的对话上下文）；
 *   ② 不会丢什么（人设 / 模型 / 技能 / 长期记忆 / 已产出文件与任务记录）；
 *   ③ 旧对话的下场（不删除，但归档后不再出现在「会话」列表、也不能继续）。
 *
 * ⚠️ 第 ③ 条的措辞与 `createEmployeeSessionStore.record()` 的**覆盖式 UPSERT** 绑定：
 * `dasep_employee_session` 唯一键是 (employee_id, chat_kind, session_key)，归档（status=closed）
 * 后下一次 record 会把同一行的 session_id 顶掉，旧会话在库里不留行 ⇒ `employee/sessionList`
 * 只剩最新一条主线，历史**切不回去**。若将来把映射改成「同槽位多行 / 另建历史表」，
 * 这句要同步改成「可在「会话」里切回只读查阅」。
 *
 * 复用 `employees.module.scss` 的 `.dialog*` 骨架（与重命名 / 建群聊同一套观感），
 * 不引入任何跨包值导入，避免 `keepExportsAtRuntime` 那条铁律的额外成本。
 */
import styles from './employees.module.scss'

export default function NewSessionDialog({ employeeName, onCancel, onConfirm }: {
  /** 员工名字（标题里带上，避免多开窗口时点错人）。 */
  employeeName?: string
  onCancel: () => void
  /** 确认：由父级关弹窗并真正执行「归档 + 新建」。 */
  onConfirm: () => void
}) {
  return (
    <div className={styles.dialogOverlay} role="presentation" onClick={onCancel}>
      {/* 点遮罩关闭（取消是安全方向）；点面板本身不冒泡，避免误关 */}
      <div
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-label="新建会话"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.dialogTitle}>
          <span className={styles.dlgDot} />
          <span className={styles.dlgTitleText}>
            新建会话{employeeName !== undefined && employeeName !== '' ? ` · ${employeeName}` : ''}
          </span>
          <button type="button" className={styles.dlgClose} aria-label="关闭" onClick={onCancel}>
            ✕
          </button>
        </div>

        <p className={styles.dlgLead}>
          「新建」和「归档当前主线」是同一件事的两面：会<strong>结束现在这条对话</strong>，
          另开一条空白会话。下面三条决定了它到底影响什么。
        </p>

        <ul className={styles.dlgList}>
          <li className={styles.dlgItem}>
            <span className={styles.dlgItemKey}>会丢</span>
            <span>
              <strong>当前主线的对话上下文。</strong>
              新会话从零开始 —— 不记得刚才聊过什么，也不继承你之前给它的临时约束、
              口头约定和上下文里贴过的资料。要重新交代一遍。
            </span>
          </li>
          <li className={styles.dlgItem}>
            <span className={styles.dlgItemKey}>不会丢</span>
            <span>
              <strong>员工的「底子」全部照常。</strong>
              人格设定、职责、模型与技能、你和他共享的长期记忆与知识库、已产出的文件、
              任务记录与执行历史 —— 都跟着员工走，不跟着会话走。
            </span>
          </li>
          <li className={styles.dlgItem}>
            <span className={styles.dlgItemKey}>旧对话</span>
            <span>
              <strong>文件不会被删，但对话接不上了。</strong>
              归档后它不再出现在「会话」列表里，也无法继续对话 ——
              当前每个员工只保留最新一条主线，被归档的那条会被新会话顶掉。
            </span>
          </li>
        </ul>

        <p className={styles.dlgNote}>
          只是想接着聊？点「取消」直接发消息就行 —— 默认行为就是接着聊，不需要新建。
          <br />
          想让员工按群聊**新的工作空间**重建会话、同时把任务上下文带过去，
          请用漂移提示条上的「重开会话」，别用「新建」。
        </p>

        <div className={styles.dialogActions}>
          <button className={styles.btnGhost} type="button" onClick={onCancel}>
            取消，接着聊
          </button>
          <button className={styles.btnPrimary} type="button" onClick={onConfirm}>
            归档并新建
          </button>
        </div>
      </div>
    </div>
  )
}
