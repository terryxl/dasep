import { useEffect, useState } from 'react'
import { getDefaultLogger } from '@dasep-ai/common'
import { errorFields } from '../services/log.ts'
import { getChatTags } from '../store/chatTagsStore'
import type { ChatTag } from '../store/chatTags'

const log = getDefaultLogger('dasep-ui.useChatTags')

/**
 * 加载聊天标签（真实数据）：config 桥 → `~/.dasep/dasep-desktop/config.yml` 的
 * `chatTags`；缺失回落内置默认（见 src/store/chatTagsStore.ts）。
 * 挂载时拉一次；组件卸载后不再 setState。
 */
export function useChatTags(): ChatTag[] {
  const [tags, setTags] = useState<ChatTag[]>([])
  useEffect(() => {
    let alive = true
    getChatTags().then(
      (list) => {
        if (alive) {
          setTags(list)
          log.debug("聊天标签已加载", {
            op: "read",
            where: "hooks/useChatTags.ts#useChatTags",
            fields: { count: list.length },
          })
        }
      },
      (err) => {
        if (alive) {
          log.warn("加载聊天标签失败", {
            op: "read",
            where: "hooks/useChatTags.ts#useChatTags",
            fields: errorFields(err),
          })
        }
      },
    )
    return () => {
      alive = false
    }
  }, [])
  return tags
}
