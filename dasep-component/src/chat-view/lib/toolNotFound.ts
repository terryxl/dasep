/**
 * 桌面侧「本地工具不存在」兜底的**前后端共用契约**（不含任何 node / DOM 依赖，host 与前端同引）。
 *
 * 背景：auto 档 light 模式下，host 会把「模型调用了当前会话不可用的本地工具」拦截为合成工具结果，
 * 并在文本前缀打上 NOT_FOUND_SENTINEL（模型可见、无害）。前端据此：
 *  1. 识别这是 auto 档的 not-found 兜底结果；
 *  2. 统计连续次数，达到上限后弹出 USER_BANNER_TEXT（顶部 Toaster，默认 5 秒关闭）；
 *  3. 展示时剥离哨兵前缀，避免把内部标记暴露给普通用户。
 *
 * ⚠️ 阈值与文案是 host / 前端唯一真源：改这里即同时生效两端，不要在各端各写一份。
 */
import { getDefaultLogger } from '@dasep-ai/common'

const log = getDefaultLogger('dasep-ui.tool-not-found')

/** 合成结果前缀哨兵：模型可见（无害），前端据此识别并剥离。 */
export const NOT_FOUND_SENTINEL = '[dasep:tool-not-found]'

/** 用户侧 banner 文案（顶部 Toaster，默认 5 秒关闭）——不指向不存在的「高级推理」控件，
 *  改指真实可操作项（权限档 / 模型）。 */
export const USER_BANNER_TEXT = '当前能力有限，无法执行此操作。可切换权限档（如可写 / 完全访问）或更换模型后重试。'

/**
 * 连续「调用不可用本地工具」**超过**该次数（即第 MAX+1 次）后弹出用户 banner（前端侧）。
 *
 * host 侧 `dasep-auto-tool-profile` 在同一阈值（> MAX）改用语气更强的合成结果要求模型直接自然语言回答；
 * 前端在超过上限时弹 banner。两者共用本常量、同一触发点（`> MAX`，两侧语义一致，2026-10-16 统一）。
 *
 * ⚠️ 与 `dasep-skill-guard` 包内 `loop-breaker` 的 `TURN_CALL_LIMIT`(=50)
 * **不是一回事、也不共用实例**：
 *  - loop-breaker 跑在 **host 进程**，对所有工具做**通用**循环断路（周期循环检测 + 单回合 50 次硬上限），
 *    是防止 token 烧穿的兜底安全网；它不弹用户 banner，只把「检测到循环，请停止」作为结果回给模型。
 *  - 本计数器跑在 **前端进程**，只盯 not-found 哨兵这一种结果，且**只驱动 banner**（不拦截——
 *    拦截已由 host 的 deny 完成）。属 UI 窄镜像，阈值刻意远小于 50，给用户更早、更温和的提示。
 *  二者进程隔离、职责正交：本计数器是「not-found 子集的 UX 早提示」，loop-breaker 是「全量循环兜底」。
 */
export const MAX_CONSECUTIVE_NOT_FOUND = 3

/** 文本是否含哨兵（即这是 auto 档 not-found 兜底结果）。 */
export function isToolNotFoundResult(text: string): boolean {
  return text.includes(NOT_FOUND_SENTINEL)
}

/** 剥离哨兵前缀（用于聊天卡片展示，避免把内部标记暴露给普通用户）。
 *  ⚠️ 不能只认「哨兵在开头」：合成结果文本可能被宿主/模型包一层前缀（实测见过
 *  「Error: [dasep:tool-not-found] …」、带「执行失败！」前缀的转述），`startsWith` 剥不掉、
 *  哨兵会泄漏进用户视野。这里定位**首次出现位置**，剥掉「哨兵之前的一切 + 哨兵 + 紧跟空白」，
 *  只保留哨兵后的正文。 */
export function stripSentinel(text: string): string {
  const idx = text.indexOf(NOT_FOUND_SENTINEL)
  if (idx === -1) return text
  return text.slice(idx + NOT_FOUND_SENTINEL.length).replace(/^\s+/, '')
}

/**
 * 单会话的连续 not-found 计数器（在 useChatSession 内 per-session 持有一个实例）。
 * 连续语义：每次 not-found 自增；成功工具调用 / 新用户轮次 → 归零。
 */
export class ToolNotFoundCounter {
  private count = 0
  private warned = false

  /** 记录一次 not-found，返回是否已**超过**上限（第 MAX+1 次起触发 banner；与 host 侧 `> MAX` 语义一致）。 */
  hit(): boolean {
    this.count += 1
    if (this.count > MAX_CONSECUTIVE_NOT_FOUND) {
      if (!this.warned) {
        this.warned = true
        log.warn('连续调用不可用本地工具已达上限，触发用户提示', {
          op: 'tool-not-found',
          where: 'lib/toolNotFound.ts#ToolNotFoundCounter.hit',
          fields: { count: this.count, max: MAX_CONSECUTIVE_NOT_FOUND },
        })
      }
      return true
    }
    return false
  }

  /** 成功工具调用 / 新用户轮次 → 归零（连续语义）。 */
  reset(): void {
    this.count = 0
    this.warned = false
  }

  /** 当前连续计数（调试用）。 */
  get value(): number {
    return this.count
  }
}
