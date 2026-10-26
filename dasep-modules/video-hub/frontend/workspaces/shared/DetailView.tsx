/**
 * 素材库共享详情视图 + 内联图标（素材库主页 / 分析记录页共用）。
 * 数据与展示组件解耦：页面只负责取数（rpc.get）与文案状态，渲染统一走这里。
 */
import styles from '../hub-materials/Materials.module.scss'
import { KIND_LABEL, PLATFORM_LABEL, fmtSeg, fmtTime, pickMetaEntries, shortPath, type DataDict } from './video-model'

const ICONS = {
  info: 'M12 8h.01M12 12v4M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
  chart: 'M4 20V10M10 20V4M16 20v-7M22 20H2',
  video: 'M15 10l4.55-2.28A1 1 0 0 1 21 8.6v6.8a1 1 0 0 1-1.45.9L15 14M3 8a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  audio: 'M9 18V5l12-2v13M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM21 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  image: 'M3 5h18v14H3zM3 15l4-4 4 4 4-4 6 6',
  transcript: 'M4 6h16M4 11h16M4 16h10M4 21h7',
  segments: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  prompt: 'M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7c.6.5 1 1.3 1 2.1V17h6v-.2c0-.8.4-1.6 1-2.1A7 7 0 0 0 12 2z',
  globe: 'M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
  clock: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  copy: 'M8 8h12v12H8zM4 16V4h12',
  sparkle: 'M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM5 18l.8 2.2L8 21l-2.2.8L5 24l-.8-2.2L2 21l2.2-.8z',
  tag: 'M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82zM7 7h.01',
  link: 'M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11 4.9M14 11a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 0 0 7.07 7.07L13 19.1',
  play: 'M8 5v14l11-7z',
  heart: 'M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z',
  comment: 'M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8z',
  star: 'M12 2l3.1 6.3 6.9 1-5 4.9 1.2 6.8-6.2-3.3-6.2 3.3L7 14.2 2 9.3l6.9-1z',
  share: 'M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7M16 6l-4-4-4 4M12 2v13',
  user: 'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
}

const METRIC_ICONS: Record<string, string> = {
  播放: ICONS.play,
  点赞: ICONS.heart,
  评论: ICONS.comment,
  收藏: ICONS.star,
  转发: ICONS.share,
  分享: ICONS.share,
  作者: ICONS.user,
  粉丝数: ICONS.user,
  获赞数: ICONS.heart,
  发布时间: ICONS.clock,
  时长: ICONS.clock,
  文案: ICONS.transcript,
  宽度: ICONS.image,
  高度: ICONS.image,
}

function metricIcon(label: string): string {
  return METRIC_ICONS[label] ?? ICONS.chart
}

/* ── 内联图标（stroke 描边，跟随当前颜色）────────────────────── */
export function Icon({ d, size = 16 }: { d: string; size?: number }) {
  // 大图标（上传区）不套 .tabIcon（其固定 16px 会覆盖 SVG 尺寸），仅用属性尺寸。
  return (
    <svg className={size > 20 ? undefined : styles.tabIcon} width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d={d} />
    </svg>
  )
}

export interface DetailViewProps {
  detail: DataDict | null
  copyText: string
  setCopyText: (t: string) => void
  copyMsg?: string
  /** 返回按钮文案（缺省「← 返回」）。 */
  backLabel?: string
  onBack: () => void
  onCopy: () => void
}

/** 详情页：标题/来源/互动数据/产物/转写/分段/图片 OCR/可复用摘要提示词。 */
export function DetailView({ detail, copyText, setCopyText, copyMsg, backLabel = '← 返回', onBack, onCopy }: DetailViewProps) {
  if (!detail) {
    return (
      <div className={styles.root}>
        <button className={styles.back} onClick={onBack}>{backLabel}</button>
        <div className={styles.detailEmpty}>
          <span className={styles.detailEmptyIcon}><Icon d={ICONS.info} size={24} /></span>
          <p>暂无详情数据</p>
          <span>请返回后重新选择一条素材记录。</span>
        </div>
      </div>
    )
  }

  const meta = (detail.meta ?? {}) as Record<string, unknown>
  const interactions = pickMetaEntries(meta)
  const kind = String(detail._meta?.kind ?? '')
  const kindLabel = KIND_LABEL[kind] ?? ''
  const title = String(detail.title ?? '').trim() || String(meta.desc ?? '').trim()
  const platform = String(detail._meta?.platform ?? '').trim()
  const platformLabel = PLATFORM_LABEL[platform] ?? platform
  const url = String(detail._meta?.url ?? '').trim()
  const outDir = String(detail._meta?.outDir ?? '').trim()
  const createdAt = Number(detail._meta?.createdAt ?? 0)

  const transcriptText = (() => {
    const tr = detail.transcript
    if (Array.isArray(tr)) return tr.map((s) => String(s)).join('\n')
    return String(tr ?? '')
  })()

  const segments = Array.isArray(detail.segments) ? detail.segments : []
  const images = Array.isArray(detail.images) ? detail.images : []

  const infoCards: { label: string; value: string; icon: string; wide?: boolean; href?: boolean; mono?: boolean }[] = [
    { label: '平台', value: platformLabel, icon: ICONS.globe },
    { label: '类型', value: kindLabel || kind, icon: ICONS.tag },
    { label: '时间', value: fmtTime(createdAt), icon: ICONS.clock },
    { label: '来源', value: url, icon: ICONS.link, wide: true, href: /^https?:\/\//i.test(url) },
    { label: '目录', value: outDir, icon: ICONS.folder, mono: true },
  ].filter((card) => card.value)

  const heroIcon = kind === 'image' ? ICONS.image : kind === 'meta' ? ICONS.info : ICONS.video

  /** 产物路径：video/cover 为字符串；audio 为 {path,error} 对象时取 path，避免显示 [object Object]。 */
  const mediaPath = (v: unknown): string => {
    if (v === null || v === undefined) return ''
    if (typeof v === 'object') return String((v as { path?: unknown }).path ?? '').trim()
    return String(v).trim()
  }

  const mediaItems = ([
    { label: '视频', value: detail.video, icon: ICONS.video },
    { label: '音频', value: detail.audio, icon: ICONS.audio },
    { label: '封面', value: detail.cover, icon: ICONS.image },
  ] as { label: string; value: unknown; icon: string }[]).filter((m) => mediaPath(m.value) !== '')

  return (
    <div className={styles.root}>
      <button className={styles.back} onClick={onBack}>{backLabel}</button>

      <div className={styles.detailHero}>
        <span className={styles.detailHeroIcon}><Icon d={heroIcon} size={40} /></span>
        <div className={styles.detailHeroMain}>
          <span className={styles.badge}>{kindLabel || '素材详情'}</span>
          <h2 className={styles.detailTitle}>{title || '未命名素材'}</h2>
          <div className={styles.detailChips}>
            {platform && (
              <span className={styles.chip}>
                <span className={styles.chipIcon}><Icon d={ICONS.globe} /></span>
                <span className={styles.chipText}>{platformLabel}</span>
              </span>
            )}
            {!!createdAt && (
              <span className={styles.chip}>
                <span className={styles.chipIcon}><Icon d={ICONS.clock} /></span>
                <span className={styles.chipText}>{fmtTime(createdAt)}</span>
              </span>
            )}
            {outDir && (
              <span className={styles.chip} title={outDir}>
                <span className={styles.chipIcon}><Icon d={ICONS.folder} /></span>
                <span className={styles.chipText}>{shortPath(outDir)}</span>
              </span>
            )}
          </div>
        </div>
      </div>

      {infoCards.length > 0 && (
        <div className={styles.infoCards}>
          {infoCards.map((card) => {
            const body = (
              <>
                <span className={styles.infoCardIcon}><Icon d={card.icon} /></span>
                <div className={styles.infoCardBody}>
                  <span className={styles.infoCardLabel}>{card.label}</span>
                  <span className={card.mono ? `${styles.infoCardValue} ${styles.mono}` : styles.infoCardValue}>{card.value}</span>
                </div>
              </>
            )
            const cardClass = card.wide ? `${styles.infoCard} ${styles.infoCardWide}` : styles.infoCard
            return card.href
              ? <a key={card.label} className={`${cardClass} ${styles.infoCardLink}`} href={card.value} target="_blank" rel="noreferrer" title={card.value}>{body}</a>
              : <div key={card.label} className={cardClass} title={card.value}>{body}</div>
          })}
        </div>
      )}

      <div className={styles.detail}>
        {interactions.length > 0 && (
          <section className={styles.detailSection}>
            <div className={styles.sectionHead}>
              <span className={styles.sectionIcon}><Icon d={ICONS.chart} /></span>
              <h3>互动数据</h3>
              <span className={styles.sectionCount}>{interactions.length} 项</span>
            </div>
            <div className={styles.metrics}>
              {interactions.map((it) => (
                <div key={it.label} className={styles.metricCard}>
                  <span className={styles.metricIcon}><Icon d={metricIcon(it.label)} /></span>
                  <div className={styles.metricBody}>
                    <span className={styles.metricLabel}>{it.label}</span>
                    <span className={styles.metricValue}>{it.value}</span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {mediaItems.length > 0 && (
          <section className={styles.detailSection}>
            <div className={styles.sectionHead}>
              <span className={styles.sectionIcon}><Icon d={ICONS.folder} /></span>
              <h3>产物</h3>
              <span className={styles.sectionCount}>{mediaItems.length} 个文件</span>
            </div>
            <div className={styles.media}>
              {mediaItems.map((m) => (
                <div key={m.label} className={styles.mediaItem} title={mediaPath(m.value)}>
                  <span className={styles.mediaIcon}><Icon d={m.icon} /></span>
                  <div className={styles.mediaBody}>
                    <span className={styles.mediaLabel}>{m.label}</span>
                    <span className={styles.mediaPath}>{mediaPath(m.value)}</span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {transcriptText && (
          <section className={styles.detailSection}>
            <div className={styles.sectionHead}>
              <span className={styles.sectionIcon}><Icon d={ICONS.transcript} /></span>
              <h3>转写文字</h3>
              <span className={styles.sectionCount}>{transcriptText.length} 字</span>
            </div>
            <pre className={styles.transcript}>{transcriptText}</pre>
          </section>
        )}

        {segments.length > 0 && (
          <section className={styles.detailSection}>
            <div className={styles.sectionHead}>
              <span className={styles.sectionIcon}><Icon d={ICONS.segments} /></span>
              <h3>分段信息</h3>
              <span className={styles.sectionCount}>{segments.length} 段</span>
            </div>
            <ol className={styles.segments}>
              {segments.map((s, i) => (
                <li key={i}>
                  <span className={styles.segIndex}>{i + 1}</span>
                  <span className={styles.segTime}>{fmtSeg((s as { start?: unknown }).start)} – {fmtSeg((s as { end?: unknown }).end)}</span>
                  <span className={styles.segText}>{String((s as { text?: unknown }).text ?? '')}</span>
                </li>
              ))}
            </ol>
          </section>
        )}

        {images.length > 0 && (
          <section className={styles.detailSection}>
            <div className={styles.sectionHead}>
              <span className={styles.sectionIcon}><Icon d={ICONS.image} /></span>
              <h3>图片识别结果</h3>
              <span className={styles.sectionCount}>{images.length} 张</span>
            </div>
            <div className={styles.imgResults}>
              {images.map((img, i) => {
                const path = String((img as { path?: unknown }).path ?? '')
                return (
                  <div key={i} className={styles.imgResult}>
                    <div className={styles.imgHead}>
                      <span className={styles.imgIndex}>#{i + 1}</span>
                      <span className={styles.imgPath} title={path}>{shortPath(path)}</span>
                    </div>
                    <pre className={styles.imgText}>{String((img as { text?: unknown }).text ?? '') || String((img as { error?: unknown }).error ?? '')}</pre>
                  </div>
                )
              })}
            </div>
          </section>
        )}

        <section className={styles.detailSection}>
          <div className={styles.sectionHead}>
            <span className={styles.sectionIcon}><Icon d={ICONS.prompt} /></span>
            <h3>可复用摘要提示词</h3>
            <span className={styles.sectionCount}>{copyText.length} 字</span>
            <button className={styles.copyAction} onClick={onCopy}>
              <Icon d={ICONS.copy} />拷贝
            </button>
          </div>
          <div className={styles.copyArea}>
            <textarea
              className={styles.copyText}
              value={copyText}
              onChange={(e) => setCopyText(e.target.value)}
            />
          </div>
          {copyMsg && <div className={styles.copyHint}>{copyMsg}</div>}
        </section>
      </div>
    </div>
  )
}
