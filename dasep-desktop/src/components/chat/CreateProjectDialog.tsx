/**
 * CreateProjectDialog —— 「创建项目」弹窗（工作空间浮层 → 创建新项目）。
 *
 * 两项输入：**项目名称** 与**本地工作目录**（点「添加本地文件夹」弹系统文件夹选择器）。
 * 语义是「**在**所选目录**下**建出一个以项目名命名的子目录」——所以本地工作目录是
 * **父目录**，不是项目目录本身；这一点靠底部的「将创建的目录」预览说清楚。
 * 提交走 `useWorkspace.submitCreate`（真正 mkdir 落盘 + 登记工作空间）。
 *
 * 底层是公共的 `Overlay`（全局蒙层）：压暗并锁死页面，点页面不会误关——
 * 关闭只有三条路：右上角 ✕、取消、Esc。
 */

import { useEffect, useRef } from 'react'
import { ICONS } from "dasep-component"
import { Overlay } from "dasep-component"
import styles from '../../styles/create-project-dialog.module.scss'

interface Props {
  /** 项目名称（受控）。 */
  name: string
  /** 已选定的本地工作目录（**父目录**：项目目录建在它下面）；null = 还没选。 */
  path: string | null
  busy: boolean
  error: string | null
  onName: (value: string) => void
  /** 点「添加本地文件夹」：弹系统文件夹选择器（不可用时回退到页面内浏览器）。 */
  onPickFolder: () => void
  onSubmit: () => void
  onClose: () => void
}

/** 纯展示用的路径拼接：按父目录的风格挑分隔符（不参与真实 IO，仅用于预览文案）。 */
function joinDisplay(parent: string, name: string): string {
  const sep = parent.includes('\\') ? '\\' : '/'
  return parent.replace(/[\\/]+$/, '') + sep + name
}

export default function CreateProjectDialog({
  name,
  path,
  busy,
  error,
  onName,
  onPickFolder,
  onSubmit,
  onClose,
}: Props) {
  const nameRef = useRef<HTMLInputElement>(null)
  const trimmed = name.trim()
  // 目录名必须是单个路径段（DSH 后端同样校验），前端先挡一道，省一次白跑
  const nameBad = trimmed !== '' && (/[/\\]/.test(trimmed) || trimmed === '.' || trimmed === '..')
  const canSubmit = trimmed !== '' && Boolean(path) && !busy && !nameBad

  useEffect(() => {
    nameRef.current?.focus()
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // 捕获阶段拦截：弹窗在设置等其它弹层之上打开时，别连带关闭底层弹层
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  return (
    // 蒙层只挡 + 压暗，不绑关闭：点页面不会误关弹窗
    <Overlay>
      <div className={styles.panel} role="dialog" aria-label="创建项目">
        <div className={styles.head}>
          <span className={styles.title}>创建项目</span>
          <button className={styles.close} aria-label="关闭" onClick={onClose}>
            {ICONS['x']}
          </button>
        </div>

        <div className={styles.body}>
          <div className={styles.label}>项目名称</div>
          <div
            className={`${styles.field} ${styles.fieldText}`}
            onClick={(e) => {
              // 点到图标/留白处也把光标交给输入框
              if (e.target !== nameRef.current) nameRef.current?.focus()
            }}
          >
            <span className={styles.fieldIcon}>{ICONS['folder']}</span>
            <input
              ref={nameRef}
              className={styles.input}
              value={name}
              placeholder="输入项目名称"
              spellCheck={false}
              onChange={(e) => onName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && canSubmit) {
                  e.preventDefault()
                  onSubmit()
                }
              }}
            />
          </div>

          <div className={styles.label}>当前设备本地工作目录</div>
          <div
            className={path ? `${styles.field} ${styles.fieldFilled}` : styles.field}
            onClick={onPickFolder}
          >
            <span className={styles.fieldIcon}>{ICONS['folderplus']}</span>
            {path ? (
              <span className={styles.path} title={path}>
                {path}
              </span>
            ) : (
              <span className={styles.placeholder}>添加本地文件夹</span>
            )}
          </div>

          {/* 结果预览：把「实际会在哪儿建出哪个目录」直接写出来 */}
          {nameBad ? (
            <div className={`${styles.hint} ${styles.hintBad}`}>名称不能包含 / 或 \，也不能是 . / ..</div>
          ) : path && trimmed ? (
            <div className={styles.hint}>
              将创建目录 <strong>{joinDisplay(path, trimmed)}</strong>，并以它作为工作空间
            </div>
          ) : null}
        </div>

        {error && <div className={styles.error}>{error}</div>}

        <div className={styles.footer}>
          <button className={styles.ghost} disabled={busy} onClick={onClose}>
            取消
          </button>
          <button className={styles.primary} disabled={!canSubmit} onClick={onSubmit}>
            {busy ? '创建中…' : '创建项目'}
          </button>
        </div>
      </div>
    </Overlay>
  )
}
