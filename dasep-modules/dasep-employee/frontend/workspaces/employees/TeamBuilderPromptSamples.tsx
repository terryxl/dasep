/**
 * 「创建群聊」页最底部的「和管家对话建团队」示例区（2026-11-13）。
 *
 * 这是给真人的**引导 + 可复制语料**，不参与任何创建逻辑：
 * 六段业务自述默认折叠收起，点标题展开；点「复制」后粘到内置管家单聊里
 * 发送，由 `employee/teamDraft` 出草案确认卡，真人确认才写库。
 *
 * 刻意不放「一键发送」：建团队必须由真人在管家对话里确认，这里只负责把话递到剪贴板。
 * 语料数据单独放 `teamBuilderPrompts.ts`，与 `docs/dasep/team-builder-sample-prompts.zh.md`
 * 的 P1–P6 逐字一致，改一处要同步另一处。
 */
import { useState } from 'react'
import { toast } from '@dasep-ai/component'
import { TEAM_BUILDER_SAMPLE_PROMPTS } from './teamBuilderPrompts'
import styles from './employees.module.scss'

export function TeamBuilderPromptSamples() {
  /** 示例区默认折叠，点标题展开/收起；不塞进「更多配置」。 */
  const [open, setOpen] = useState(false)
  /** 只用于按钮瞬时回显（1.6s 后自动复位）。 */
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const copy = async (id: string, text: string): Promise<void> => {
    if (navigator.clipboard?.writeText === undefined) {
      toast('当前环境不能自动复制：请手动选中下面的文字复制', { kind: 'error' })
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      setCopiedId(id)
      toast('已复制，去管家单聊窗口粘贴发送即可', { kind: 'success' })
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1600)
    } catch {
      toast('复制失败：请手动选中下面的文字复制', { kind: 'error' })
    }
  }

  return (
    <section className={styles.promptSamples} aria-label="与管家对话建团队的示例描述">
      <button
        type="button"
        className={styles.promptSamplesHead}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.promptSamplesTitle}>也可以直接和管家对话创建团队</span>
        <span className={styles.promptSamplesBadge}>不用填上面的表单</span>
        <span className={open ? `${styles.promptSamplesChevron} ${styles.promptSamplesChevronOpen}` : styles.promptSamplesChevron}>▾</span>
      </button>

      {open && (
        <>
          <div className={styles.promptSamplesNote}>
            在左侧员工列表打开「管家」单聊，把下面任意一段业务描述复制过去发送就行。管家会按你的描述推导岗位、
            技能与权限，先出一张草案确认卡给你过目；点「确认创建」之后才会真正建群。
            描述里带上业务主体名、反复要做的活、要交付的东西，配出来的团队会更贴合。
          </div>

          <div className={styles.promptSampleList}>
            {TEAM_BUILDER_SAMPLE_PROMPTS.map((sample) => (
              <div key={sample.id} className={styles.promptSampleCard}>
                <div className={styles.promptSampleCardHead}>
                  <span className={styles.promptSampleTag}>{sample.industry}</span>
                  <span className={styles.promptSampleSubject}>{sample.subject}</span>
                  <button
                    type="button"
                    className={styles.promptSampleCopy}
                    onClick={() => void copy(sample.id, sample.prompt)}
                  >
                    {copiedId === sample.id ? '已复制' : '复制'}
                  </button>
                </div>
                <p className={styles.promptSampleText}>{sample.prompt}</p>
              </div>
            ))}
          </div>
        </>
      )}
    </section>
  )
}
