/**
 * 素材库工作区（主页 + 详情视图）。
 * 主页：三 tab（上传视频 / 视频链接 / 图片分析）上传型 UI。
 * 历史记录与详情查看沿用现有链路（RPC list/get，本地模板生成提示词）；
 * 详情渲染与共享工具位于 workspaces/shared（素材库主页 / 分析记录页共用）。
 */
import { useCallback, useState, type DragEvent } from 'react'
import { useVideoRpc } from '../shared/video.rpc'
import { DetailView, Icon } from '../shared/DetailView'
import { buildSummaryPrompt, type DataDict } from '../shared/video-model'
import styles from './Materials.module.scss'

type Mode = 'home' | 'detail'
type Tab = 'video' | 'link' | 'image'

/** 浏览器环境拖拽拿不到本地路径时，读取文件内容为 dataURL（供后端临时处理）。 */
function readFileDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result ?? ''))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(file)
  })
}

export default function Materials() {
  const rpc = useVideoRpc()
  const [mode, setMode] = useState<Mode>('home')
  const [tab, setTab] = useState<Tab>('video')
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  const [selectedDir, setSelectedDir] = useState('')
  const [detail, setDetail] = useState<DataDict | null>(null)
  const [copyText, setCopyText] = useState('')
  const [copyMsg, setCopyMsg] = useState('')
  const [localPath, setLocalPath] = useState('')
  const [parsing, setParsing] = useState(false)
  const [imgPaths, setImgPaths] = useState('')
  const [parsingImg, setParsingImg] = useState(false)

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
  }, [localPath, rpc])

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
  }, [url, rpc])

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
  }, [imgPaths, rpc])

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

  if (mode === 'detail') {
    return (
      <DetailView
        detail={detail}
        copyText={copyText}
        setCopyText={setCopyText}
        copyMsg={copyMsg}
        backLabel="← 返回素材库"
        onBack={() => setMode('home')}
        onCopy={doCopy}
      />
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
    </div>
  )
}
