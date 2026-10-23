/**
 * 素材库工作区（主页 + 详情视图）。
 * 主页：粘贴视频 URL → 视频下载 / 视频信息（RPC 直调 python sidecar，不依赖大模型）→ 历史列表。
 * 详情：展示标题/互动数据/转写/产物路径 + 生成可拷贝的摘要提示词与分镜。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useVideoRpc, type VideoHistoryEntry, type VideoResult } from '../shared/video.rpc'
import styles from './Materials.module.scss'

type Mode = 'home' | 'detail'

interface DataDict {
  title?: unknown
  video?: unknown
  audio?: unknown
  cover?: unknown
  transcript?: unknown
  meta?: Record<string, unknown>
  comments?: unknown
  ocr?: unknown
  shots?: unknown
  _meta?: Record<string, unknown>
  [key: string]: unknown
}

const KIND_LABEL: Record<string, string> = { extract: '下载', meta: '信息' }

function fmtTime(ms: number): string {
  if (!ms) return ''
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

/** 把详情数据拼成可复用的摘要提示词文本（本地模板，不依赖模型）。 */
function buildSummaryPrompt(data: DataDict): string {
  const lines: string[] = []
  lines.push('【可复用摘要提示词】')
  if (data.title) lines.push(`主题：${String(data.title)}`)
  const meta = data.meta as Record<string, unknown> | undefined
  if (meta) {
    const pick = ['播放', '点赞', '评论', '收藏', '转发', '分享', '互动率']
    const parts = Object.entries(meta)
      .filter(([k]) => pick.some((p) => String(k).includes(p)))
      .map(([k, v]) => `${k}=${v}`)
    if (parts.length) lines.push(`热度：${parts.join('，')}`)
  }
  const tr = Array.isArray(data.transcript)
    ? (data.transcript as unknown[]).map((s) => String(s)).join('')
    : String(data.transcript ?? '')
  if (tr) lines.push(`内容：${tr.slice(0, 300)}`)
  lines.push('')
  lines.push('【分镜建议】')
  lines.push('1. 钩子开场（前3秒制造悬念/反差）')
  lines.push('2. 痛点放大（用户具体困境）')
  lines.push('3. 卖点拆解（方法/数据/对比）')
  lines.push('4. 结果展示（前后对比或成果）')
  lines.push('5. 结尾CTA（引导关注/收藏/评论）')
  lines.push('')
  lines.push('【可替换变量】')
  lines.push('{{城市}} {{门店名称}} {{套餐}} {{产品名}}')
  return lines.join('\n')
}

export default function Materials() {
  const rpc = useVideoRpc()
  const [mode, setMode] = useState<Mode>('home')
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState<'extract' | 'meta' | null>(null)
  const [history, setHistory] = useState<VideoHistoryEntry[]>([])
  const [error, setError] = useState('')
  const [selectedDir, setSelectedDir] = useState('')
  const [detail, setDetail] = useState<DataDict | null>(null)
  const [copyText, setCopyText] = useState('')
  const [copyMsg, setCopyMsg] = useState('')

  const refresh = useCallback(async () => {
    try {
      const [a, b] = await Promise.all([rpc.list('extract'), rpc.list('meta')])
      setHistory([...(a ?? []), ...(b ?? [])].sort((x, y) => y.createdAt - x.createdAt))
      setError('')
    } catch (e) {
      setError(`加载历史失败：${(e as Error).message}`)
    }
  }, [rpc])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const run = useCallback(
    async (kind: 'extract' | 'meta') => {
      const u = url.trim()
      if (!u) {
        setError('请先粘贴视频地址')
        return
      }
      setBusy(kind)
      setError('')
      try {
        const res = kind === 'extract' ? await rpc.extract(u) : await rpc.meta(u)
        if (!res?.ok) {
          setError(res?.error?.message ?? `${kind} 处理失败`)
        } else {
          await refresh()
        }
      } catch (e) {
        setError(`${kind} 处理失败：${(e as Error).message}`)
      } finally {
        setBusy(null)
      }
    },
    [url, rpc, refresh],
  )

  const openDetail = useCallback(
    async (dir: string) => {
      setSelectedDir(dir)
      setDetail(null)
      setCopyText('')
      setCopyMsg('')
      try {
        const res = await rpc.get(dir)
        if (res?.ok) {
          setDetail((res.value as DataDict) ?? {})
          setCopyText(buildSummaryPrompt((res.value as DataDict) ?? {}))
        } else {
          setDetail(null)
          setError(res?.error?.message ?? '读取详情失败')
        }
      } catch (e) {
        setError(`读取详情失败：${(e as Error).message}`)
      }
      setMode('detail')
    },
    [rpc],
  )

  const doCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(copyText)
      setCopyMsg('已拷贝到剪贴板')
    } catch {
      setCopyMsg('拷贝失败，请手动选择复制')
    }
  }, [copyText])

  const detailMeta = useMemo(() => detail?.meta as Record<string, unknown> | undefined, [detail])
  const transcriptText = useMemo(() => {
    const tr = detail?.transcript
    if (Array.isArray(tr)) return tr.map((s) => String(s)).join('\n')
    return String(tr ?? '')
  }, [detail])

  if (mode === 'detail') {
    return (
      <div className={styles.root}>
        <button className={styles.back} onClick={() => setMode('home')}>← 返回素材库</button>
        <div className={styles.detail}>
          <section className={styles.detailSection}>
            <h3>详情</h3>
            <dl className={styles.kv}>
              <dt>标题</dt><dd>{String(detail?.title ?? '')}</dd>
              <dt>平台</dt><dd>{String(detail?._meta?.platform ?? '')}</dd>
              <dt>来源</dt><dd>{String(detail?._meta?.url ?? '')}</dd>
              <dt>类型</dt><dd>{String(detail?._meta?.kind ?? '')}</dd>
              <dt>时间</dt><dd>{fmtTime(Number(detail?._meta?.createdAt ?? 0))}</dd>
              <dt>目录</dt><dd>{String(detail?._meta?.outDir ?? '')}</dd>
            </dl>
          </section>

          {detailMeta && Object.keys(detailMeta).length > 0 && (
            <section className={styles.detailSection}>
              <h3>互动数据</h3>
              <dl className={styles.kv}>
                {Object.entries(detailMeta).map(([k, v]) => (
                  <span key={k} style={{ display: 'contents' }}>
                    <dt>{k}</dt><dd>{String(v)}</dd>
                  </span>
                ))}
              </dl>
            </section>
          )}

          {(detail?.video || detail?.audio || detail?.cover) && (
            <section className={styles.detailSection}>
              <h3>产物</h3>
              <div className={styles.media}>
                {detail?.video && <span>视频：<a href="#" onClick={(e) => e.preventDefault()}>{String(detail.video)}</a></span>}
                {detail?.audio && <span>音频：<a href="#" onClick={(e) => e.preventDefault()}>{String(detail.audio)}</a></span>}
                {detail?.cover && <span>封面：<a href="#" onClick={(e) => e.preventDefault()}>{String(detail.cover)}</a></span>}
              </div>
            </section>
          )}

          {transcriptText && (
            <section className={styles.detailSection}>
              <h3>转写文字</h3>
              <pre className={styles.transcript}>{transcriptText}</pre>
            </section>
          )}

          <section className={styles.detailSection}>
            <h3>可复用摘要提示词</h3>
            <div className={styles.copyArea}>
              <textarea
                className={styles.copyText}
                value={copyText}
                onChange={(e) => setCopyText(e.target.value)}
              />
            </div>
            <div className={styles.toolbar}>
              <button className={styles.btn} onClick={doCopy}>拷贝</button>
              {copyMsg && <span className={styles.hint}>{copyMsg}</span>}
            </div>
          </section>
        </div>
      </div>
    )
  }

  return (
    <div className={styles.root}>
      <div className={styles.head}>
        <h2>内容素材库</h2>
        <p>粘贴视频地址，自动下载视频 / 提取互动数据，生成可复用摘要提示词与分镜。</p>
      </div>

      <div className={styles.entry}>
        <input
          className={styles.input}
          value={url}
          placeholder="粘贴视频地址 URL（抖音 / 小红书 / B站 / 快手…）"
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') void run('extract') }}
        />
        <button className={styles.btn} disabled={busy !== null} onClick={() => void run('extract')}>
          {busy === 'extract' ? '下载中…' : '视频下载'}
        </button>
        <button className={`${styles.btn} ${styles.btnGhost}`} disabled={busy !== null} onClick={() => void run('meta')}>
          {busy === 'meta' ? '提取中…' : '视频信息'}
        </button>
      </div>

      {error && <div className={styles.err}>{error}</div>}

      <div className={styles.list}>
        <p className={styles.sectionTitle}>历史</p>
        {history.length === 0 ? (
          <div className={styles.empty}>暂无素材，先在顶部粘贴链接提取。</div>
        ) : (
          history.map((h) => (
            <div key={h.dir} className={styles.row} onClick={() => void openDetail(h.dir)}>
              <span className={styles.kind}>{KIND_LABEL[h.kind] ?? h.kind}</span>
              <div className={styles.rowMain}>
                <span className={styles.rowTitle}>{h.title || h.url}</span>
                <span className={styles.rowSub}>{h.url} · {h.platform}</span>
              </div>
              <span className={styles.rowTime}>{fmtTime(h.createdAt)}</span>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
