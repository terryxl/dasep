/**
 * 素材库共享数据模型与格式化工具（素材库主页 / 分析记录页共用）。
 * 纯 TS 工具，无 JSX；展示组件见 DetailView.tsx。
 */

export interface DataDict {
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

/** 历史记录类型的中文标签（与后端 kind 对齐）。 */
export const KIND_LABEL: Record<string, string> = { extract: '下载', meta: '信息', local: '本地视频', image: '图片' }

/** 平台英文键 → 中文名（后端 helper 的 platform 键）。 */
export const PLATFORM_LABEL: Record<string, string> = {
  douyin: '抖音',
  xiaohongshu: '小红书',
  bilibili: '哔哩哔哩',
  kuaishou: '快手',
  weibo: '微博',
  haokan: '好看视频',
  local: '本地视频',
  image: '图片',
}

/** meta 字段英文键 → 中文名（已是中文的键原样保留）。 */
const META_LABEL: Record<string, string> = {
  good_count: '点赞',
  digg_count: '点赞',
  like_count: '点赞',
  comment_count: '评论',
  collect_count: '收藏',
  share_count: '转发',
  forward_count: '转发',
  play_count: '播放',
  view_count: '播放',
  create_time: '发布时间',
  create_time_milli: '发布时间',
  video_duration_ms: '时长',
  duration_ms: '时长',
  video_width: '宽度',
  video_height: '高度',
  desc: '文案',
  aweme_id: '视频ID',
  id: 'ID',
  author: '作者',
  nickname: '昵称',
  follower_count: '粉丝数',
  favoriting_count: '获赞数',
  signature: '签名',
  url: '链接',
  gmv: 'GMV',
  sales: '销量',
  点赞: '点赞',
  评论: '评论',
  收藏: '收藏',
  转发: '转发',
  分享: '分享',
  播放: '播放',
  互动率: '互动率',
}

/** 不进互动卡片的技术字段（长 URL、内部 ID、空配置等）。 */
const SKIP_META_KEYS = new Set([
  'avatar_larger',
  'avatar_url',
  'dynamic_cover',
  'origin_cover',
  'play_url',
  'play_265_url',
  'share_url',
  'sec_uid',
  'short_id',
  'uid',
  'mix_info',
  'anchor_info',
  'poi_info',
  'promotion_info',
  'commerce_info',
  'geofencing',
  'skus',
  'is_related_ec',
  'is_with_goods',
  'last_update_time',
  'ranking',
  'ranking_increment',
  'recent_good_grow',
  'range_gmv',
  'range_sales',
  'show_type',
  'video_ratio',
  'create_time_milli',
])

/** 互动卡片可读性字段：值格式化（时间戳→日期、时长→mm:ss、数字→千分位；URL/内部ID 返回空）。 */
function fmtMetaValue(key: string, value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    if (key === 'author' && value) {
      const a = value as Record<string, unknown>
      const nick = String(a.nickname ?? '').trim()
      const fans = String(a.follower_count ?? '').trim()
      return [nick, fans ? `粉丝 ${Number(fans).toLocaleString('zh-CN')}` : ''].filter(Boolean).join(' · ')
    }
    return ''
  }
  const s = String(value).trim()
  if (!s) return ''
  if (/^https?:\/\//i.test(s)) return ''
  if (/^[\w-]{32,}$/.test(s)) return ''
  if (key === 'create_time' || key === 'create_time_milli') {
    const n = Number(s)
    if (!n) return ''
    const ms = key.endsWith('_milli') || s.length > 11 ? n : n * 1000
    return new Date(ms).toLocaleString('zh-CN', { hour12: false })
  }
  if (key === 'video_duration_ms' || key === 'duration_ms') {
    const sec = Math.floor((Number(s) || 0) / 1000)
    if (!sec) return ''
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
  }
  if (/count$/i.test(key)) return Number(s).toLocaleString('zh-CN')
  return s
}

/** 互动数据卡片条目：meta 中可读字段 → [{ label, value }]，作者排最前。 */
export function pickMetaEntries(meta: Record<string, unknown>): { label: string; value: string }[] {
  const out: { label: string; value: string }[] = []
  for (const [k, v] of Object.entries(meta)) {
    if (SKIP_META_KEYS.has(k)) continue
    const label = META_LABEL[k] ?? k
    const value = fmtMetaValue(k, v)
    if (!value) continue
    out.push({ label, value })
  }
  return out.sort((a, b) => (a.label === '作者' ? -1 : b.label === '作者' ? 1 : 0))
}

/** 详情展示的图片标识：dataURL（浏览器拖拽内容）太长，截断为简短提示。 */
export function shortPath(p: string): string {
  if (p.startsWith('data:')) return '（浏览器拖拽的图片内容）'
  return p
}

export function fmtTime(ms: number): string {
  if (!ms) return ''
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

export function fmtSeg(s: unknown): string {
  const n = Number(s) || 0
  const m = Math.floor(n / 60)
  const sec = Math.floor(n % 60)
  return `${m}:${String(sec).padStart(2, '0')}`
}

/** 把详情数据拼成可复用的摘要提示词文本（本地模板，不依赖模型）。 */
export function buildSummaryPrompt(data: DataDict): string {
  const lines: string[] = []
  lines.push('【可复用摘要提示词】')
  if (data.title) lines.push(`主题：${String(data.title)}`)
  const meta = data.meta as Record<string, unknown> | undefined
  if (meta) {
    const hotLabels = ['播放', '点赞', '评论', '收藏', '转发', '分享', '互动率']
    const parts = Object.entries(meta)
      .map(([k, v]) => ({ label: META_LABEL[k] ?? k, value: fmtMetaValue(k, v) }))
      .filter((x) => hotLabels.includes(x.label) && x.value)
      .map((x) => `${x.label}=${x.value}`)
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
