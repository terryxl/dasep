import { useEffect, useState } from 'react'
import { getChatTags } from '../data/chatTagsStore'
import type { ChatTag } from '../data/chatTags'

/**
 * 加载聊天标签（真实数据）：config 桥 → `~/.dasep/dasep-desktop/config.yml` 的
 * `chatTags`；缺失回落内置默认（见 src/data/chatTagsStore.ts）。
 * 挂载时拉一次；组件卸载后不再 setState。
 */
export function useChatTags(): ChatTag[] {
  const [tags, setTags] = useState<ChatTag[]>([])
  useEffect(() => {
    let alive = true
    getChatTags().then(
      (list) => {
        if (alive) setTags(list)
      },
      () => {},
    )
    return () => {
      alive = false
    }
  }, [])
  return tags
}
