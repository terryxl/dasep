/**
 * video-hub 产物工作目录解析：复用 @dasep-ai/common 的公共四级链
 * （①聊天工作空间 → ②默认工作空间 → ③manifest workplace → ④安装根）。
 * 本文件仅组装 moduleName / manifestPath / installRoot，解析逻辑在公共库 paths/workspace。
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  readDefaultWorkspacePath as readDefaultWs,
  readManifestWorkplace as readManifestWs,
  resolveWorkDir as resolveWorkDirCommon,
} from '@dasep-ai/common'

// backend/dist → video-hub/（模块根）；模块根上级 → dasep-modules/；再上级 → 程序安装根
const HERE = dirname(fileURLToPath(import.meta.url))
export const MODULE_ROOT = join(HERE, '..', '..')
export const INSTALL_ROOT = join(MODULE_ROOT, '..', '..')

/** 模块名（目录名），用作默认子文件夹名。 */
export const MODULE_NAME = 'video-hub'

const MANIFEST_PATH = join(MODULE_ROOT, 'plugin.manifest.yml')

/** 兼容旧导出：读「设置·默认工作空间」（逻辑在公共库）。 */
export function readDefaultWorkspacePath(): string {
  return readDefaultWs()
}

/** 兼容旧导出：读 plugin.manifest.yml 顶层 workplace（逻辑在公共库）。 */
export function readManifestWorkplace(): string {
  return readManifestWs(MANIFEST_PATH)
}

/**
 * 解析产物工作目录根（四级优先级，逻辑在 @dasep-ai/common）。
 * @param args - 可带 `workDir`（会话级工作空间，前端传入的聊天窗口选择的工作空间 = 优先级①）。
 */
export function resolveWorkDir(args?: { workDir?: string }): string {
  return resolveWorkDirCommon({
    workDir: args?.workDir,
    moduleName: MODULE_NAME,
    manifestPath: MANIFEST_PATH,
    installRoot: INSTALL_ROOT,
  })
}

/** kind 目录名（与 main.py _METHOD_DIR 一致）。 */
export const KIND_DIRS: Record<string, string> = {
  extract: 'video-download',
  meta: 'video-info',
  local: 'video-local',
  image: 'video-image',
}

/** 某 kind 的产物根目录：<工作目录>/<kind 目录>。 */
export function workDirFor(kind: string, args?: { workDir?: string }): string {
  return join(resolveWorkDir(args), KIND_DIRS[kind] ?? kind)
}
