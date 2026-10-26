/**
 * 素材库工作区（主页 + 详情视图）。
 * 主页：三 tab（上传视频 / 视频链接 / 图片分析）上传型 UI —— 仅 UI，功能待接入。
 * 历史记录与详情查看沿用现有链路（RPC list/get，本地模板生成提示词）。
 */
import { useCallback, useEffect, useMemo, useState, type DragEvent } from 'react'
import { useVideoRpc, type VideoHistoryEntry, type VideoResult } from '../shared/video.rpc'
import styles from './Materials.module.scss'

type Mode = 'home' | 'detail'
type Tab = 'video' | 'link' | 'image'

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

const KIND_LABEL: Record<string, string> = { extract: '下载', meta: '信息', local: '本地视频', image: '图片' }

/** 浏览器环境拖拽拿不到本地路径时，读取文件内容为 dataURL（供后端临时处理）。 */
function readFileDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result ?? ''))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(file)
  })
}

/** 详情展示的图片标识：dataURL（浏览器拖拽内容）太长，截断为简短提示。 */
function shortPath(p: string): string {
  if (p.startsWith('data:')) return '（浏览器拖拽的图片内容）'
  return p
}

function fmtTime(ms: number): string {
  if (!ms) return ''
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

function fmtSeg(s: unknown): string {
  const n = Number(s) || 0
  const m = Math.floor(n / 60)
  const sec = Math.floor(n % 60)
  return `${m}:${String(sec).padStart(2, '0')}`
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

/* ── 内联图标（stroke 描边，跟随当前颜色）────────────────────── */
function Icon({ d, size = 16 }: { d: string; size?: number }) {
  // 大图标（上传区）不套 .tabIcon（其固定 16px 会覆盖 SVG 尺寸），仅用属性尺寸。
  return (
    <svg className={size > 20 ? undefined : styles.tabIcon} width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  )
}

export default function Materials() {
  const rpc = useVideoRpc()
  const [mode, setMode] = useState<Mode>('home')
  const [tab, setTab] = useState<Tab>('video')
  const [url, setUrl] = useState('')
  const [history, setHistory] = useState<VideoHistoryEntry[]>([])
  const [error, setError] = useState('')
  const [selectedDir, setSelectedDir] = useState('')
  const [detail, setDetail] = useState<DataDict | null>(null)
  const [copyText, setCopyText] = useState('')
  const [copyMsg, setCopyMsg] = useState('')
  const [localPath, setLocalPath] = useState('')
  const [parsing, setParsing] = useState(false)
  const [imgPaths, setImgPaths] = useState('')
  const [parsingImg, setParsingImg] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const [a, b, c, d] = await Promise.all([rpc.list('extract'), rpc.list('meta'), rpc.list('local'), rpc.list('image')])
      setHistory([...(a ?? []), ...(b ?? []), ...(c ?? []), ...(d ?? [])].sort((x, y) => y.createdAt - x.createdAt))
      setError('')
    } catch (e) {
      setError(`加载历史失败：${(e as Error).message}`)
    }
  }, [rpc])

  useEffect(() => {
    void refresh()
  }, [refresh])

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

  const parseLocal = useCallback(async (pOverride?: string) => {
    const p = (pOverride ?? localPath).trim()
    if (!p) {
      setError('请输入本地视频路径')
      return
    }
    setParsing(true)
    setError('')
    try {
      const res = await rpc.local(p)
      if (res?.ok) {
        const v = (res.value ?? {}) as DataDict
        await refresh()
        setMode('detail')
        setDetail(v)
        setCopyText(buildSummaryPrompt(v))
        setSelectedDir(String((v._meta?.outDir as string | undefined) ?? ''))
      } else {
        setError(res?.error?.message ?? '本地视频解析失败')
      }
    } catch (e) {
      setError(`本地视频解析失败：${(e as Error).message}`)
    } finally {
      setParsing(false)
    }
  }, [localPath, rpc, refresh])

  const parseLink = useCallback(async (pOverride?: string) => {
    const u = (pOverride ?? url).trim()
    if (!u) {
      setError('请输入视频链接')
      return
    }
    setParsing(true)
    setError('')
    try {
      const res = await rpc.extract(u)
      if (res?.ok) {
        const v = (res.value ?? {}) as DataDict
        await refresh()
        setMode('detail')
        setDetail(v)
        setCopyText(buildSummaryPrompt(v))
        setSelectedDir(String((v._meta?.outDir as string | undefined) ?? ''))
      } else {
        setError(res?.error?.message ?? '视频链接处理失败')
      }
    } catch (e) {
      setError(`视频链接处理失败：${(e as Error).message}`)
    } finally {
      setParsing(false)
    }
  }, [url, rpc, refresh])

  const handleVideoDrop = useCallback((e: DragEvent) => {
    e.preventDefault()
    const f = Array.from(e.dataTransfer.files)[0]
    if (!f) return
    const p = (f as unknown as { path?: string }).path
    if (p) {
      setLocalPath(p)
      setError('')
    } else {
      setError('无法获取该文件的本地路径（当前环境不支持拖拽读取路径）')
    }
  }, [])

  const parseImages = useCallback(async (pathsOverride?: string) => {
    const list = (pathsOverride ?? imgPaths).split('\n').map((s) => s.trim()).filter(Boolean)
    if (list.length === 0) {
      setError('请先添加图片（拖拽或粘贴路径）')
      return
    }
    setParsingImg(true)
    setError('')
    try {
      const res = await rpc.image(list)
      if (res?.ok) {
        const v = (res.value ?? {}) as DataDict
        await refresh()
        setMode('detail')
        setDetail(v)
        setCopyText(buildSummaryPrompt(v))
        setSelectedDir(String((v._meta?.outDir as string | undefined) ?? ''))
      } else {
        setError(res?.error?.message ?? '图片识别失败')
      }
    } catch (e) {
      setError(`图片识别失败：${(e as Error).message}`)
    } finally {
      setParsingImg(false)
    }
  }, [imgPaths, rpc, refresh])

  const handleImagesDrop = useCallback(async (e: DragEvent) => {
    e.preventDefault()
    const files = Array.from(e.dataTransfer.files)
    const items: string[] = []
    for (const f of files) {
      const p = (f as unknown as { path?: string }).path
      items.push(p ?? (await readFileDataUrl(f)))
    }
    if (items.length > 0) {
      setImgPaths(items.join('\n'))
      setError('')
    } else {
      setError('无法读取文件')
    }
  }, [])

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

          {Array.isArray(detail?.segments) && detail.segments.length > 0 && (
            <section className={styles.detailSection}>
              <h3>分段信息</h3>
              <ul className={styles.segments}>
                {detail.segments.map((s, i) => (
                  <li key={i}>
                    <span className={styles.segTime}>{fmtSeg((s as { start?: unknown }).start)} – {fmtSeg((s as { end?: unknown }).end)}</span>
                    <span className={styles.segText}>{String((s as { text?: unknown }).text ?? '')}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {Array.isArray(detail?.images) && detail.images.length > 0 && (
            <section className={styles.detailSection}>
              <h3>图片识别结果</h3>
              <div className={styles.imgResults}>
                {detail.images.map((img, i) => (
                  <div key={i} className={styles.imgResult}>
                    <div className={styles.imgPath} title={String((img as { path?: unknown }).path ?? '')}>{shortPath(String((img as { path?: unknown }).path ?? ''))}</div>
                    <pre className={styles.imgText}>{String((img as { text?: unknown }).text ?? '') || String((img as { error?: unknown }).error ?? '')}</pre>
                  </div>
                ))}
              </div>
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
      <div className={styles.hero}>
        <span className={styles.badge}>支持抖音 / 小红书 / B站 / 快手</span>
        <h2 className={styles.title}>内容素材库</h2>
        <p className={styles.desc}>上传或粘贴素材，自动提取互动数据，生成可复用摘要提示词与分镜。</p>
      </div>

      <div className={styles.tabs}>
        <button className={tab === 'video' ? `${styles.tab} ${styles.tabActive}` : styles.tab} onClick={() => setTab('video')}>
          <Icon d="M12 5v10m0-10 4 4m-4-4L8 9M4 19h16" />上传视频
        </button>
        <button className={tab === 'link' ? `${styles.tab} ${styles.tabActive}` : styles.tab} onClick={() => setTab('link')}>
          <Icon d="M10 14a4 4 0 0 0 6.3 1.3l3-3a4 4 0 0 0-5.6-5.6l-1.5 1.5M14 10a4 4 0 0 0-6.3-1.3l-3 3a4 4 0 0 0 5.6 5.6l1.5-1.5" />视频链接
        </button>
        <button className={tab === 'image' ? `${styles.tab} ${styles.tabActive}` : styles.tab} onClick={() => setTab('image')}>
          <Icon d="M3 5h18v14H3zM3 15l4-4 4 4 4-4 6 6" />图片分析
        </button>
      </div>

      <div className={styles.panel}>
        {tab === 'video' && (
          <>
            <div
              className={styles.dropzone}
              onClick={() => document.getElementById('vh-file-video')?.click()}
              onDrop={handleVideoDrop}
              onDragOver={(e) => e.preventDefault()}
            >
              <span className={styles.dropIcon}>
                <Icon d="M12 5v10m0-10 4 4m-4-4L8 9M5 18h14" size={42} />
              </span>
              <div className={styles.dropText}>拖拽视频到这里，或点击选择</div>
              <div className={styles.dropSub}>支持 MP4 / MOV / MKV / WebM / AVI / FLV，直接读本地文件不上传</div>
            </div>
            <input
              id="vh-file-video"
              type="file"
              accept="video/*"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) {
                  const p = (f as unknown as { path?: string }).path
                  if (p) { setLocalPath(p); setError('') }
                  else setError('无法获取本地路径')
                }
              }}
            />
            {localPath ? (
              <div className={styles.linkRow}>
                <span className={styles.selectedPath} title={localPath}>{localPath}</span>
                <button className={styles.btnPrimary} disabled={parsing} onClick={() => void parseLocal(localPath)}>
                  {parsing ? '识别中…' : '开始识别'}
                </button>
              </div>
            ) : (
              <div className={styles.linkDesc}>拖拽或点击选择本地视频，读取音轨 → 转写文字 + 分段信息。若为抖音等录屏，点赞数据请用「视频链接」抓取。</div>
            )}

          </>
        )}

        {tab === 'link' && (
          <>
            <div className={styles.linkRow}>
              <input
                className={styles.input}
                value={url}
                placeholder="粘贴视频链接（抖音 / 小红书 / B站 / 快手…）"
                onChange={(e) => setUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !parsing) void parseLink() }}
              />
              <button className={styles.btnPrimary} disabled={parsing} onClick={() => void parseLink()}>
                {parsing ? '提取中…' : '提取'}
              </button>
            </div>
            <div className={styles.linkDesc}>自动下载视频 / 提取互动数据，生成可复用摘要提示词与分镜。</div>

          </>
        )}

        {tab === 'image' && (
          <>
            <div
              className={styles.dropzone}
              onClick={() => document.getElementById('vh-file-img')?.click()}
              onDrop={handleImagesDrop}
              onDragOver={(e) => e.preventDefault()}
            >
              <span className={styles.dropIcon}>
                <Icon d="M3 5h18v14H3zM3 15l4-4 4 4 4-4 6 6" size={42} />
              </span>
              <div className={styles.dropText}>拖拽多张图片到这里，或点击选择</div>
              <div className={styles.dropSub}>支持 JPG / PNG / WebP，识别图片中全部文字（OCR）</div>
            </div>
            <input
              id="vh-file-img"
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={async (e) => {
                const files = Array.from(e.target.files ?? [])
                const items: string[] = []
                for (const f of files) {
                  const p = (f as unknown as { path?: string }).path
                  items.push(p ?? (await readFileDataUrl(f)))
                }
                if (items.length) { setImgPaths(items.join('\n')); setError('') }
                else setError('无法读取文件')
              }}
            />
            {imgPaths ? (
              <div className={styles.linkRow}>
                <span className={styles.selectedPath}>已选 {imgPaths.split('\n').filter(Boolean).length} 张图片</span>
                <button className={styles.btnPrimary} disabled={parsingImg} onClick={() => void parseImages()}>
                  {parsingImg ? '识别中…' : '开始识别'}
                </button>
              </div>
            ) : (
              <div className={styles.linkDesc}>OCR 提取每张图片的所有有用信息。</div>
            )}

          </>
        )}
      </div>

      {error && <div className={styles.err}>{error}</div>}

      <div className={styles.list}>
        <p className={styles.sectionTitle}>分析记录（仅个人可见）· {history.length}</p>
        {history.length === 0 ? (
          <div className={styles.empty}>暂无素材，先在上方选择方式提取。</div>
        ) : (
          <div className={styles.historyGrid}>
            {history.map((h) => (
              <div key={h.dir} className={styles.historyCard} onClick={() => void openDetail(h.dir)}>
                <div className={styles.historyThumb}>
                  <Icon
                    d={h.kind === 'extract' || h.kind === 'local' ? 'M12 5v10m0-10 4 4m-4-4L8 9M5 18h14' : 'M3 5h18v14H3zM3 15l4-4 4 4 4-4 6 6'}
                    size={26}
                  />
                </div>
                <div className={styles.historyMain}>
                  <span className={styles.historyTitle}>{h.title || h.url}</span>
                  <span className={styles.historyMeta}>{KIND_LABEL[h.kind] ?? h.kind} · {h.platform} · {fmtTime(h.createdAt)}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
