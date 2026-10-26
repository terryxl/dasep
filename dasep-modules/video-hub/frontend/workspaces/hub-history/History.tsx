/**
 * 分析记录页：列出全部分析历史（下载 / 信息 / 本地视频 / 图片）。
 * 视频卡片式：上封面通栏（右下角时长角标），悬停右上角显示删除（二次确认），
 * 下方标题 + 相对时间 + 平台；点击卡片查看详情（共享 DetailView）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useVideoRpc, type VideoHistoryEntry, type VideoResult } from '../shared/video.rpc'
import { buildSummaryPrompt, fmtSeg, type DataDict } from '../shared/video-model'
import { DetailView, Icon } from '../shared/DetailView'
import mstyles from '../hub-materials/Materials.module.scss'
import styles from './History.module.scss'

type Mode = 'home' | 'detail'
type KindFilter = 'all' | VideoHistoryEntry['kind']

const FILTERS: { key: KindFilter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'extract', label: '下载' },
  { key: 'meta', label: '信息' },
  { key: 'local', label: '本地视频' },
  { key: 'image', label: '图片' },
]

/** 相对时间（刚刚 / N分钟前 / N小时前 / 昨天 / N天前 / 具体日期），参考卡片样式。 */
function relativeTime(ms: number): string {
  if (!ms) return ''
  const diff = Date.now() - ms
  const min = Math.floor(diff / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min}分钟前`
  const hour = Math.floor(min / 60)
  if (hour < 24) return `${hour}小时前`
  const day = Math.floor(hour / 24)
  if (day === 1) return '昨天'
  if (day < 7) return `${day}天前`
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 封面 data URL 缓存（dir → dataUrl），避免翻页/切筛选重复拉取。 */
const coverCache = new Map<string, string>()

/** 卡片封面：懒加载 video/cover；无封面或失败时显示占位图标。 */
function CardCover({ rpc, dir, has }: { rpc: ReturnType<typeof useVideoRpc>; dir: string; has: boolean }) {
  const [src, setSrc] = useState('')
  useEffect(() => {
    if (!has) return
    const cached = coverCache.get(dir)
    if (cached) {
      setSrc(cached)
      return
    }
    let alive = true
    void rpc.cover(dir)
      .then((res: VideoResult) => {
        if (!alive || !res?.ok) return
        if (typeof res.value === 'string') {
          coverCache.set(dir, res.value)
          setSrc(res.value)
        }
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [rpc, dir, has])

  if (src) return <img className={styles.cover} src={src} alt="" loading="lazy" />
  return (
    <div className={styles.coverPlaceholder}>
      <Icon d="M12 5v10m0-10 4 4m-4-4L8 9M5 18h14" size={22} />
    </div>
  )
}

export default function History() {
  const rpc = useVideoRpc()
  const [mode, setMode] = useState<Mode>('home')
  const [filter, setFilter] = useState<KindFilter>('all')
  const [history, setHistory] = useState<VideoHistoryEntry[]>([])
  const [error, setError] = useState('')
  const [detail, setDetail] = useState<DataDict | null>(null)
  const [copyText, setCopyText] = useState('')
  const [copyMsg, setCopyMsg] = useState('')
  const [confirming, setConfirming] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      // 直接读后端 meta.json 索引（kind=all），无需分四次扫描。
      const all = await rpc.list('all')
      setHistory(all ?? [])
      setError('')
    } catch (e) {
      setError(`加载历史失败：${(e as Error).message}`)
    }
  }, [rpc])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const shown = useMemo(
    () => (filter === 'all' ? history : history.filter((h) => h.kind === filter)),
    [history, filter],
  )

  const openDetail = useCallback(async (dir: string) => {
    setDetail(null)
    setCopyText('')
    setCopyMsg('')
    try {
      const res = await rpc.get(dir)
      if (res?.ok) {
        const v = (res.value as DataDict) ?? {}
        setDetail(v)
        setCopyText(buildSummaryPrompt(v))
      } else {
        setDetail(null)
        setError(res?.error?.message ?? '读取详情失败')
      }
    } catch (e) {
      setError(`读取详情失败：${(e as Error).message}`)
    }
    setMode('detail')
  }, [rpc])

  const doDelete = useCallback(async (dir: string) => {
    try {
      const res = await rpc.del(dir)
      if (res?.ok) {
        setConfirming(null)
        void refresh()
      } else {
        setConfirming(null)
        setError(res?.error?.message ?? '删除失败')
      }
    } catch (e) {
      setConfirming(null)
      setError(`删除失败：${(e as Error).message}`)
    }
  }, [rpc, refresh])

  const doCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(copyText)
      setCopyMsg('已拷贝到剪贴板')
    } catch {
      setCopyMsg('拷贝失败，请手动选择复制')
    }
  }, [copyText])

  if (mode === 'detail') {
    return (
      <DetailView
        detail={detail}
        copyText={copyText}
        setCopyText={setCopyText}
        copyMsg={copyMsg}
        backLabel="← 返回分析记录"
        onBack={() => {
          setMode('home')
          void refresh()
        }}
        onCopy={doCopy}
      />
    )
  }

  return (
    <div className={mstyles.root}>
      <div className={mstyles.hero}>
        <span className={mstyles.badge}>分析记录</span>
        <h2 className={mstyles.title}>内容素材库 · 分析历史</h2>
        <p className={mstyles.desc}>所有下载 / 信息 / 本地视频 / 图片分析的记录，点击卡片查看详情。</p>
      </div>

      <div className={mstyles.tabs}>
        {FILTERS.map((f) => (
          <button
            key={f.key}
            className={filter === f.key ? `${mstyles.tab} ${mstyles.tabActive}` : mstyles.tab}
            onClick={() => setFilter(f.key)}
          >
            {f.label}
          </button>
        ))}
      </div>

      {error && <div className={mstyles.err}>{error}</div>}

      <div className={mstyles.list}>
        <p className={mstyles.sectionTitle}>共 {shown.length} 条记录</p>
        {shown.length === 0 ? (
          <div className={mstyles.empty}>
            {filter === 'all' ? '暂无分析记录，去「内容素材库」主页提取素材。' : '该类型暂无记录。'}
          </div>
        ) : (
          <div className={styles.grid}>
            {shown.map((h) => (
              <div key={h.dir} className={styles.card} onClick={() => void openDetail(h.dir)}>
                <div className={styles.coverWrap}>
                  <CardCover rpc={rpc} dir={h.dir} has={h.cover} />
                  {h.duration > 0 && <span className={styles.duration}>{fmtSeg(h.duration / 1000)}</span>}
                  {confirming === h.dir ? (
                    <div className={styles.confirm} onClick={(e) => e.stopPropagation()}>
                      <span>确认删除该记录？</span>
                      <div className={styles.confirmBtns}>
                        <button className={styles.confirmYes} onClick={() => void doDelete(h.dir)}>删除</button>
                        <button className={styles.confirmNo} onClick={() => setConfirming(null)}>取消</button>
                      </div>
                    </div>
                  ) : (
                    <button
                      className={styles.delete}
                      title="删除记录"
                      onClick={(e) => {
                        e.stopPropagation()
                        setConfirming(h.dir)
                      }}
                    >
                      <Icon d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6m5 5v6m4-6v6" size={13} />
                      删除
                    </button>
                  )}
                </div>
                <div className={styles.cardBody}>
                  <span className={styles.cardTitle}>{h.title || h.url || '未命名素材'}</span>
                  <div className={styles.cardMeta}>
                    {relativeTime(h.createdAt) && <span className={styles.metaItem}>{relativeTime(h.createdAt)}</span>}
                    {h.platform && <span className={styles.metaItem}>{h.platform}</span>}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
