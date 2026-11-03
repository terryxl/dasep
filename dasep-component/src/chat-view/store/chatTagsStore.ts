/**
 * 聊天标签配置（设置 · 参数配置 · 聊天标签）。
 *
 * 落盘位置：桌面端自身偏好配置（dasep-config 桥 → 独立 yml
 * `~/.dasep/dasep-desktop/config.yml` 的 `chatTags`，见 host/dasep-config.ts）。
 * 与「默认工作空间」(workspaceStore.ts)、「默认三模型」(modelPicksStore.ts) 同桥同文件，
 * 只是不同顶层键。
 *
 * 语义（与用户约定一致）：
 *   - 读：配置里**有**该键且解析出 ≥1 条有效项 → 用它（并按 order 升序返回）；
 *        缺失 / 空数组 / 全部脏项 → 回落内置默认 {@link DEFAULT_CHAT_TAGS}；
 *         桥读不到时再回落 localStorage 镜像。
 *   - 写：整份数组覆盖 `chatTags` 顶层键（浅合并 + 原子落盘），重启不丢。
 *
 * 存储结构：
 *   chatTags:
 *     - { id, key, name, order, color, icon }
 *
 * 日志：所有 catch 分支落 app.log（scope `dasep-ui.chat-tags`，带 op / where / stack）。
 */

import { createRpcClient } from '../services/client.ts'
import { errorFields } from '../services/log.ts'
import { getDefaultLogger } from "@dasep-ai/common"
import { DEFAULT_CHAT_TAGS, type ChatTag } from './chatTags'

const client = createRpcClient()
const log = getDefaultLogger('dasep-ui.chat-tags')
const WHERE = 'store/chatTagsStore.ts'

/** config.yml 顶层键。 */
const CONFIG_KEY = 'chatTags'
/** localStorage 镜像键（只读兜底 / 写前同步）。 */
const MIRROR_KEY = 'dasep.chatTags'

/** 一份标签数组的浅拷贝（避免调用方改动默认常量）。 */
function defaultTags(): ChatTag[] {
  return DEFAULT_CHAT_TAGS.map((t) => ({ ...t }))
}

/** 按 order 升序；order 相同保持原相对顺序。 */
function sorted(tags: ChatTag[]): ChatTag[] {
  return [...tags].sort((a, b) => a.order - b.order)
}

/** 清洗任意输入为合法 ChatTag[]（丢弃非对象 / 缺 id 的脏项）。 */
function sanitize(value: unknown): ChatTag[] {
  if (!Array.isArray(value)) return []
  const out: ChatTag[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const t = item as Record<string, unknown>
    if (typeof t.id !== 'string' || !t.id) continue
    out.push({
      id: t.id,
      key: typeof t.key === 'string' && t.key.trim() ? t.key.trim() : t.id,
      name: typeof t.name === 'string' && t.name ? t.name : '新标签',
      order: typeof t.order === 'number' && Number.isFinite(t.order) ? t.order : out.length + 1,
      color: typeof t.color === 'string' && t.color ? t.color : DEFAULT_CHAT_TAGS[0].color,
      icon: typeof t.icon === 'string' && t.icon ? t.icon : 'tag',
    })
  }
  return out
}

/** 落库用的完整对象（字段固定，避免浅合并残留）。 */
function toDocument(tags: ChatTag[]): ChatTag[] {
  return tags.map((t) => ({
    id: t.id,
    key: t.key,
    name: t.name,
    order: t.order,
    color: t.color,
    icon: t.icon,
  }))
}

function readMirror(): ChatTag[] {
  try {
    const raw = globalThis.localStorage?.getItem(MIRROR_KEY)
    const value = raw ? (JSON.parse(raw) as unknown) : null
    const clean = sanitize(value)
    return clean.length ? sorted(clean) : defaultTags()
  } catch (err) {
    log.debug('读取 localStorage 镜像失败，回退默认标签', {
      op: 'read',
      where: `${WHERE}#readMirror`,
      fields: errorFields(err),
    })
    return defaultTags()
  }
}

function writeMirror(tags: ChatTag[]): void {
  try {
    globalThis.localStorage?.setItem(MIRROR_KEY, JSON.stringify(tags))
  } catch (err) {
    // 隐私模式 / 配额限制：静默降级（写失败=标签没本地暂存，留痕）
    log.warn('写入 localStorage 镜像失败（聊天标签未本地暂存）', {
      op: 'write',
      where: `${WHERE}#writeMirror`,
      fields: errorFields(err),
    })
  }
}

/**
 * 读取聊天标签。
 * 真源 = config 桥（`~/.dasep/dasep-desktop/config.yml` 的 `chatTags`）：
 * 有配置用配置，无配置用 {@link DEFAULT_CHAT_TAGS}；桥读不到时回落 localStorage 镜像。
 */
export async function getChatTags(): Promise<ChatTag[]> {
  try {
    const config = await client.getDesktopConfig()
    const clean = sanitize((config as Record<string, unknown>)[CONFIG_KEY])
    const tags = clean.length ? sorted(clean) : defaultTags()
    log.debug("读取聊天标签成功", {
      op: "read",
      where: `${WHERE}#getChatTags`,
      fields: { count: tags.length },
    })
    return tags
  } catch (err) {
    log.warn('读取聊天标签失败，回退本地镜像', {
      op: 'read',
      where: `${WHERE}#getChatTags`,
      fields: errorFields(err),
    })
    return readMirror()
  }
}

/**
 * 保存聊天标签（「保存所有改动」调用；整份数组覆盖顶层键）。
 * 先落 localStorage 镜像（本地立即可用），再异步写 config 桥（重启不丢）；
 * 桥不可用时静默降级为仅镜像。
 */
export async function setChatTags(tags: ChatTag[]): Promise<void> {
  const doc = toDocument(tags)
  log.debug('保存聊天标签', {
    op: 'config',
    where: `${WHERE}#setChatTags`,
    fields: { count: doc.length },
  })
  writeMirror(doc)
  try {
    await client.setDesktopConfig({ [CONFIG_KEY]: doc })
  } catch (err) {
    log.warn('保存聊天标签到 config 桥失败（仅落本地镜像）', {
      op: 'config',
      where: `${WHERE}#setChatTags`,
      fields: errorFields(err, { count: doc.length }),
    })
  }
}
