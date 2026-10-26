/**
 * video-hub RPC 客户端（前端服务层）—— 与 backend/src/video-rpc.ts 的 channel/方法同契约。
 * 走 dasepRPC：createDshRpc().call('<channel>/<ns>/<method>', { args }) 命中 DSH 进程侧
 * registerModuleChannel 挂的 /api/dasep-video-hub/* 路由（信封解析 + 鉴权 + 分发）。
 * 能力①②（下载/信息）直调 python sidecar，返回 sidecar 信封 {ok,value/error}。
 */
import { useMemo } from 'react'
import { createDshRpc } from '@dasep-ai/common'

export const VIDEO_CHANNEL = 'dasep-video-hub' as const
const M = {
  extract: `${VIDEO_CHANNEL}/video/extract`,
  meta: `${VIDEO_CHANNEL}/video/meta`,
  local: `${VIDEO_CHANNEL}/video/local`,
  image: `${VIDEO_CHANNEL}/video/image`,
  list: `${VIDEO_CHANNEL}/video/list`,
  get: `${VIDEO_CHANNEL}/video/get`,
  cover: `${VIDEO_CHANNEL}/video/cover`,
  del: `${VIDEO_CHANNEL}/video/delete`,
} as const

/** sidecar 结果信封（与 backend SidecarResult 对齐）。 */
export interface VideoResult {
  ok: boolean
  value?: unknown
  error?: { code?: string; message?: string; details?: unknown }
}

/** 历史列表轻量条目（backend HistoryEntry 对齐）。 */
export interface VideoHistoryEntry {
  dir: string
  kind: 'extract' | 'meta' | 'local' | 'image'
  url: string
  title: string
  platform: string
  createdAt: number
  /** 是否有封面/截图（cover.png 或 shot.png）。 */
  cover: boolean
  /** 视频时长（ms），0 表示未知。 */
  duration: number
}

/** video-hub RPC hook：singleton 调用器，暴露方法组。 */
export function useVideoRpc() {
  const rpc = useMemo(() => createDshRpc(), [])
  return useMemo(
    () => ({
      extract: (url: string) => rpc.call<VideoResult>(M.extract, { args: { url } }),
      meta: (url: string) => rpc.call<VideoResult>(M.meta, { args: { url } }),
      local: (path: string, opts?: { model?: string; language?: string }) =>
        rpc.call<VideoResult>(M.local, { args: { path, ...(opts ?? {}) } }),
      image: (paths: string[]) => rpc.call<VideoResult>(M.image, { args: { paths } }),
      list: (kind: 'all' | 'extract' | 'meta' | 'local' | 'image') => rpc.call<VideoHistoryEntry[]>(M.list, { args: { kind } }),
      get: (dir: string) => rpc.call<VideoResult>(M.get, { args: { dir } }),
      cover: (dir: string) => rpc.call<VideoResult>(M.cover, { args: { dir } }),
      del: (dir: string) => rpc.call<VideoResult>(M.del, { args: { dir } }),
    }),
    [rpc],
  )
}
