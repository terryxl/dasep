/**
 * openapi-forge 配置项落盘（dasep-storage / forge）。
 *
 * 「设置 · 契约生成」的配置（probeTimeoutMs / attributionWindowMs / keepLogin / mergeCorpus / llmEnhance）
 * 归 dasep-business 模块所有，落点 ~/.dasep/openapi-forge/config.json（与凭据库同级）。
 * 读损坏 / 缺文件 → 回落空对象，不抛错。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'
import { forgeRoot } from './forge-paths.ts'

const WHERE = { file: 'dasep-storage/src/forge/forge-config.ts', fn: 'readForgeConfig' }
const log = () => getDefaultLogger('forge-config')

function configPath(): string {
  return join(forgeRoot(), 'config.json')
}

/** 读配置（顶层键值，未类型钳制；调用方用 applyForgeConfig 钳制）。 */
export function readForgeConfig(): Record<string, unknown> {
  const path = configPath()
  if (!existsSync(path)) return {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch (error) {
    logCatch(log(), WHERE, error, { path, note: '损坏回落空对象' })
    return {}
  }
}

/** 写配置（整体覆盖）。 */
export function writeForgeConfig(patch: Record<string, unknown>): void {
  const path = configPath()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(patch, null, 2), 'utf8')
}
