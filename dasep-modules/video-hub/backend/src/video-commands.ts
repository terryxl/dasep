/**
 * video-hub 三个 slash 命令（经 ctx.dasepCommands 注册，agent/pre-step 解析 `/` 触发）。
 *
 *  - video-download（/视频下载 <URL>）  mode=action：调 python extract_media，返回标题/视频/音频/转写，不触发模型
 *  - video-info     （/视频信息 <URL>）  mode=action：调 python extract_meta，返回互动数据，不触发模型
 *  - video-summary  （/视频摘要 <URL>）  mode=intercept：放行大模型，由模型调 video.metrics 工具 +
 *    summarize-from-video 技能，生成可复用摘要提示词与分镜
 */
import type { CommandDescriptor, CommandResult } from '@dasep-ai/common'
import { callSidecar, type SidecarResult } from './sidecar.js'
import { workDirFor } from './workdir.js'

const GROUP = 'DASEP'
const PLUGIN = 'video-hub'

function actionResult(res: SidecarResult): CommandResult {
  if (res.ok) {
    return { ok: true, message: '视频处理完成，详见「内容素材库」列表/详情页。', data: res.value }
  }
  return { ok: false, message: res.error?.message ?? '视频处理失败', data: res.error }
}

/** 构造三个命令定义（执行器走 python sidecar）。 */
export function videoCommands(): CommandDescriptor[] {
  return [
    {
      name: 'video-download',
      label: '视频下载',
      group: GROUP,
      pluginId: PLUGIN,
      description: '把视频下载下来，并展示标题/内容/音频/音频转写文字',
      placeholder: '<视频地址 URL>',
      mode: 'action',
      execute: async (_ctx, args) => {
        if (!args) return { ok: false, message: '缺少视频地址，用法：/视频下载 <视频地址 URL>' }
        // outDir 走公共工作目录四级链（设置·默认工作空间 → manifest workplace → 安装根），
        // 与 RPC 路径一致，避免产物落到程序目录。
        return actionResult(await callSidecar('extract', { url: args.trim(), outDir: workDirFor('extract') }))
      },
    },
    {
      name: 'video-info',
      label: '视频信息',
      group: GROUP,
      pluginId: PLUGIN,
      description: '提取视频的点赞/访问量/评论等互动信息',
      placeholder: '<视频地址 URL>',
      mode: 'action',
      execute: async (_ctx, args) => {
        if (!args) return { ok: false, message: '缺少视频地址，用法：/视频信息 <视频地址 URL>' }
        return actionResult(await callSidecar('meta', { url: args.trim(), outDir: workDirFor('meta') }))
      },
    },
    {
      name: 'video-summary',
      label: '视频摘要',
      group: GROUP,
      pluginId: PLUGIN,
      description: '根据视频内容生成原片分镜/创作剧本/深度拆解三份提示词，供拷贝去生成视频或学习复用',
      placeholder: '<视频地址 URL>',
      mode: 'intercept',
      execute: async (_ctx, args) => {
        if (!args) return { ok: false, message: '缺少视频地址，用法：/视频摘要 <视频地址 URL>' }
        // intercept：命令参数随用户输入放行给大模型，由模型调 video.metrics + summarize-from-video 生成三份提示词
        return { ok: true, message: `正在为「${args.trim()}」生成原片分镜/创作剧本/深度拆解三份提示词…` }
      },
    },
  ]
}
