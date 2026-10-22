/**
 * DirectoryBrowser —— 页面内目录浏览器（模态层）。
 *
 * 为什么不用系统窗口：DSH 的 `directoryPicker/pick` 只认 native 能力，它是后端
 * 另起子进程开的 IFileOpenDialog，与我们窗口**没有属主(owner)关系 → 不是模态**，
 * 点页面就会被盖住，且页面侧无法阻止。改用 browse 能力的
 * `directoryPicker/list` + `directoryPicker/createDirectory` 自绘本层：
 * 不开任何系统窗口，背景真正锁死。
 *
 * 结构：面包屑（每档可跳 + 家目录快捷键）+ 子目录列表 + 底部
 * 「新建文件夹 / 选择此文件夹」。它是**原生选择器的回退路径**：壳里正常走 Tauri
 * dialog 插件的系统文件夹选择器，只有它不可用（浏览器开发等）时才落到本层。
 */

import { useEffect, useRef, useState } from 'react'
import { ICONS } from "dasep-component"
import { Overlay } from "dasep-component"
import type { DirectoryListing } from '../../services/client.ts'
import styles from '../../styles/directory-browser.module.scss'

interface Props {
  /** 当前浏览层；null 表示还在首次加载。 */
  listing: DirectoryListing | null
  /**
   * 打开方式：
   * - `create` = 创建项目弹窗里的「添加本地文件夹」，打开即展开「新建文件夹」，
   *   新建成功即把该目录填回弹窗；
   * - `pick` = 直接建工作空间，选完即登记。
   */
  mode: 'create' | 'pick'
  busy: boolean
  error: string | null
  /** 进入某个目录（列表行 / 面包屑 / 家目录）。 */
  onGo: (path: string) => void
  /** 在当前目录下新建子目录，返回新路径；失败返回 null。 */
  onCreateFolder: (name: string) => Promise<string | null>
  /** 把某个目录登记为当前工作空间并关闭。 */
  onConfirmPath: (path: string) => void
  /** 关闭浏览器。 */
  onClose: () => void
}

export default function DirectoryBrowser({
  listing,
  mode,
  busy,
  error,
  onGo,
  onCreateFolder,
  onConfirmPath,
  onClose,
}: Props) {
  const [newOpen, setNewOpen] = useState(mode === 'create')
  const [name, setName] = useState('')
  const nameRef = useRef<HTMLInputElement>(null)

  // Esc 关闭（跳过输入框内的 Esc，让用户能退回浏览态）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (newOpen) {
        setNewOpen(false)
        setName('')
        return
      }
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, newOpen])

  useEffect(() => {
    if (newOpen) nameRef.current?.focus()
  }, [newOpen])

  const submitNew = async () => {
    const trimmed = name.trim()
    if (!trimmed || busy) return
    const created = await onCreateFolder(trimmed)
    if (!created) return
    setName('')
    setNewOpen(false)
    // 创建项目流程：建完即用，直接把它填回创建项目弹窗（不在这里登记）。
    if (mode === 'create') onConfirmPath(created)
  }

  const crumbs = listing?.crumbs ?? []

  return (
    // 公共蒙层：压暗 + 锁死页面；点页面不会关闭（只有 ✕ / Esc）
    <Overlay>
      <div className={styles.panel}>
        <div className={styles.crumbBar}>
          <div className={styles.crumbs}>
            {listing && (
              <span className={styles.home} title={`家目录：${listing.home}`} onClick={() => onGo(listing.home)}>
                {ICONS['house']}
              </span>
            )}
            {crumbs.map((c, i) => (
              <span key={c.path} className={styles.crumbWrap}>
                {i > 0 && <span className={styles.sep}>/</span>}
                <span
                  className={i === crumbs.length - 1 ? `${styles.crumb} ${styles.crumbCur}` : styles.crumb}
                  onClick={() => onGo(c.path)}
                >
                  {c.name}
                </span>
              </span>
            ))}
            {!listing && <span className={styles.crumbCur}>读取中…</span>}
          </div>
          <button className={styles.crumbsClose} aria-label="关闭" onClick={onClose}>
            {ICONS['x']}
          </button>
        </div>

        <div className={styles.list}>
          {!listing && <div className={styles.hint}>正在读取目录…</div>}
          {listing && listing.entries.length === 0 && (
            <div className={styles.hint}>该目录下没有子文件夹</div>
          )}
          {listing?.entries.map((d) => (
            <div key={d.path} className={styles.row} onClick={() => onGo(d.path)}>
              <span className={styles.rowIcon}>{ICONS['folder']}</span>
              <span className={styles.rowName}>{d.name}</span>
            </div>
          ))}
          {listing?.truncated && <div className={styles.hint}>（子目录过多，仅显示前若干项）</div>}
        </div>

        {newOpen && (
          <div className={styles.newBar}>
            <input
              ref={nameRef}
              className={styles.input}
              value={name}
              placeholder="新文件夹名称"
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void submitNew()
                }
              }}
            />
            <button
              className={styles.ghost}
              disabled={busy || !name.trim()}
              onClick={() => void submitNew()}
            >
              创建
            </button>
            <button
              className={styles.ghost}
              onClick={() => {
                setNewOpen(false)
                setName('')
              }}
            >
              取消
            </button>
          </div>
        )}

        {error && <div className={styles.error}>{error}</div>}

        <div className={styles.footer}>
          <div className={styles.curPath} title={listing?.path}>
            {listing?.path ?? ''}
          </div>
          <button className={styles.ghost} disabled={busy} onClick={() => setNewOpen(true)}>
            新建文件夹
          </button>
          <button className={styles.primary} disabled={!listing || busy} onClick={() => listing && onConfirmPath(listing.path)}>
            选择此文件夹
          </button>
        </div>
      </div>
    </Overlay>
  )
}
