/**
 * 工单问询（Ask）的纯逻辑：**渲染给人看、解析人回的话、把答复变成新事件**。
 *
 * ## 这一层为什么独立
 *
 * 第 5 步的 `ticket-assessor.ts` 判定「这件事要不要做、该谁做」时有第三种结果：**问人**
 * （低分 / 并列 / 无人可派）。它只负责「决定要问」，不负责「怎么问」—— 因为「怎么问」是
 * 一个**双向**问题：往外要投递（谁看得到），往里要把人的答复变成引擎能吃的 `Trigger`。
 * 两端的形状都在这里定死，装配层（`ticket-assessor-ports.ts` 之外的 `ticket-ask-ports.ts`）
 * 只做 I/O 编排。
 *
 * ## 三条不能想当然的地方
 *
 * 1. **「不用处理」不产生 Trigger**。人的答复有三种：指派人、跳过、补充说明。
 *    跳过意味着「这件事到此为止」—— 若也造一条 Trigger 喂回引擎，判定层会在 explicit 分支
 *    上（人说的话不受规则与分数约束）**反过来建一张单**，正好是「人说了不用做，系统照样做了」。
 *    所以 `buildAnswerTrigger` 对 skip 返回 `undefined`，由装配层直接收尾。
 * 2. **指派要写进 `meta.employeeId`**。第 5 步的判定层读到它就跳过打分直接派 —— 人已经点了名，
 *    再拿分数去猜一遍等于把已知答案当未知。
 * 3. **问询消息本身是可解析的**。正文给人读，`<ticket-ask>{json}</ticket-ask>` 给机器认
 *    （群聊卡片、答复入口都靠它拿 askId）。渲染与解析必须成对，测试里 round-trip 钉住。
 */

import { isoTime, threadKey, type Trigger } from './ticket-core/index.ts'

/** 问询状态机：`pending`（待投递）→ `delivered`（已投递等答复）→ 终态三选一。 */
export type AskStatus = 'pending' | 'delivered' | 'answered' | 'expired' | 'superseded'

/** 供人选择的员工（歧义时有值；「没人可派」时为空数组）。 */
export interface AskCandidateView {
    id: string
    name: string
    /** 打分明细里的总分（0~1）；没有打分（如「没人可派」）时为 undefined。 */
    score?: number
}

/** 人的答复。`employee`=指派 / `skip`=不用做 / `text`=只给了说明（没说派谁）。 */
export interface AskAnswer {
    kind: 'employee' | 'skip' | 'text'
    employeeId?: string
    employeeName?: string
    /** 人的原话（employee 时也保留：既指派又交代了注意事项，别丢）。 */
    text?: string
}

/** 落库的答复（比 `AskAnswer` 多两个审计字段）。 */
export interface AskAnswerRecord extends AskAnswer {
    /** 答复人（`user:<uuid>`；RPC 缺省时是 `user:local`）。 */
    by?: string
    at: string
}

/** 一条问询（表 `dasep_ticket_ask` 的行）。 */
export interface AskRecord {
    id: string
    /** 'source:id' */
    threadKey: string
    /** 触发本次问询的事件（答复不复用它，另起一条 Trigger）。 */
    triggerId: string
    source: string
    question: string
    candidates: AskCandidateView[]
    status: AskStatus
    answer?: AskAnswerRecord
    /** 投递出去的群聊消息 id。 */
    messageId?: string
    /** 投递说明：noChannel / deliverFailed:… / budgetExhausted（都算「已落库但人可能没看到」）。 */
    note?: string
    createdAt: string
    expiresAt: string
    answeredAt?: string
}

/** 问询有效期：1 小时。太短会把正常上班节奏切成「问了又过期」，太长则过期问询堆在面板里。 */
export const ASK_TTL_MS = 60 * 60 * 1000

/** 同一话题最多问几次（含已答）。超了就不再骚扰，只记 Decision（事件本身不会丢）。 */
export const ASK_MAX_PER_THREAD = 3

/** 机器可读块的标签（正文里的 `<ticket-ask>{json}</ticket-ask>`）。 */
const MARK_RE = /<ticket-ask>([\s\S]*?)<\/ticket-ask>/

/** 机器可读块的载荷（正文里那一小段 JSON）。 */
export interface AskPayload {
    askId: string
    threadKey: string
    question: string
    candidates: AskCandidateView[]
    expiresAt: string
}

/** 跳过词表（归一化后**整串**命中才算）。 */
const SKIP_WORDS = new Set([
    '跳过', '忽略', '不用', '不用了', '不需要', '取消', '算了', '别管', '不处理', '先不管',
    'skip', 'ignore', 'no', 'dismiss', 'cancel', 'none',
])

/**
 * emoji 与符号装饰（`好的👌` 的 👌、`收到✅` 的 ✅、肤色修饰符、ZWJ）。
 *
 * 必须在归一化里去掉：`不用了👌` 是群里最常见的回法，留着 emoji 就匹配不上跳过词表，
 * 会被当成「一句说明」——于是既不跳过也不指派，事情原地踏步。
 */
const EMOJI_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{200D}\u{20E3}]/gu

/**
 * 答复文本归一化：全角转半角、去 emoji、小写、去空白与常见标点。
 *
 * 只用于**判定**（是不是跳过词 / 是不是序号 / 命中了谁），原文另存 ——
 * 人的措辞是审计证据，不能被归一化改掉。
 */
export function normalizeAnswer(text: string): string {
    let out = ''
    for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0
        // 全角 ASCII（！-～）与全角空格转半角；全角数字/字母同此区间。
        if (code === 0x3000) out += ' '
        else if (code >= 0xff01 && code <= 0xff5e) out += String.fromCodePoint(code - 0xfee0)
        else out += ch
    }
    return out
        .replace(EMOJI_RE, '')
        .toLowerCase()
        .replace(/[\s]+/g, '')
        .replace(/[，。！？、；：""''（）【】《》,.!?;:'"()\[\]{}<>~`|\\/+=*&^%$#@_-]/g, '')
}

/** 'source:id' → `ThreadRef`（首次出现冒号处切分；`source` 本身可以含冒号，如 `webhook:mes`）。 */
export function threadRefOf(key: string): { source: string; id: string } {
    const at = key.indexOf(':')
    if (at < 0) return { source: key, id: '' }
    return { source: key.slice(0, at), id: key.slice(at + 1) }
}

/**
 * 渲染问询消息正文（**人可读在前，机器块在后**）。
 *
 * 顺序是刻意的：任何不支持卡片渲染的客户端（IM、旧版前端）看到的仍然是一句能读懂的话，
 * 而不是一坨 JSON；支持卡片的前端把末尾的块剥掉再画按钮。
 */
export function buildAskContent(input: {
    askId: string
    threadKey: string
    question: string
    candidates: readonly AskCandidateView[]
    expiresAt: string
    /** 有效期提示里的分钟数（默认按 expiresAt 算不出来，显式给）。 */
    ttlMinutes?: number
}): string {
    const lines: string[] = []
    lines.push('【待确认】这条消息需要你定一下：')
    lines.push('')
    lines.push(input.question.trim())
    lines.push('')
    if (input.candidates.length > 0) {
        const list = input.candidates
            .map((item, index) => `${index + 1}. ${item.name}${item.score === undefined ? '' : `（匹配度 ${formatScore(item.score)}）`}`)
            .join('　')
        lines.push(`候选：${list}`)
        lines.push('回复序号或姓名指派；回复「跳过」不处理；也可以直接补充说明。')
    } else {
        lines.push('当前没有可派的员工。回复姓名可指定一位；回复「跳过」不处理；也可以直接补充说明。')
    }
    if (input.ttlMinutes !== undefined && input.ttlMinutes > 0) {
        lines.push(`（问询 ${input.ttlMinutes} 分钟内有效，过期需重新触发）`)
    }
    const payload: AskPayload = {
        askId: input.askId,
        threadKey: input.threadKey,
        question: input.question,
        candidates: [...input.candidates],
        expiresAt: input.expiresAt,
    }
    return `${lines.join('\n')}\n\n<ticket-ask>${JSON.stringify(payload)}</ticket-ask>`
}

/** 从消息正文里取机器块（非问询消息 / 块损坏 → undefined，绝不抛）。 */
export function parseAskContent(content: string): AskPayload | undefined {
    const matched = MARK_RE.exec(content)
    if (matched === null) return undefined
    try {
        const raw = JSON.parse(matched[1] ?? '') as Partial<AskPayload>
        if (typeof raw.askId !== 'string' || raw.askId === '') return undefined
        if (typeof raw.question !== 'string') return undefined
        return {
            askId: raw.askId,
            threadKey: typeof raw.threadKey === 'string' ? raw.threadKey : '',
            question: raw.question,
            candidates: Array.isArray(raw.candidates) ? raw.candidates.filter(isCandidate) : [],
            expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : '',
        }
    } catch {
        return undefined
    }
}

/** 去掉机器块，只留给人读的部分（前端渲染卡片时用）。 */
export function stripAskMark(content: string): string {
    return content.replace(MARK_RE, '').trimEnd()
}

/**
 * 解析人的答复。
 *
 * 判定顺序是**从具体到笼统**，每一条都有明确理由：
 * 1. 空 → 无效（不猜）。
 * 2. 整串是跳过词 → 跳过。「不用了」「跳过👌」都落这里。
 * 3. 整串是序号（1~9）→ 取对应候选。「1」是最常见的回法。
 * 4. 整串等于某个候选 id → 指派（前端按钮回传的就是 id）。
 * 5. 文本里含**唯一**一个候选名 → 指派，并把人原话留作补充说明。
 *    「张三说先别动，等我确认」→ 派给张三 + 带上这句话，比只认「跳过」更贴近真实意图。
 * 6. 其余 → 只当说明（`text`）。人不按格式说话是常态，不能因此丢掉这次答复。
 */
export function parseAnswer(raw: string, candidates: readonly AskCandidateView[] = []): AskAnswer | undefined {
    const original = typeof raw === 'string' ? raw.trim() : ''
    if (original === '') return undefined
    const normalized = normalizeAnswer(original)
    if (normalized === '') return undefined

    if (SKIP_WORDS.has(normalized)) return { kind: 'skip', text: original }

    // 序号：只认一位数（候选默认最多 3 个，两位数的「10」更可能是别的意思）。
    if (/^[1-9]$/.test(normalized)) {
        const picked = candidates[Number(normalized) - 1]
        if (picked !== undefined) return { kind: 'employee', employeeId: picked.id, employeeName: picked.name, text: original }
        // 序号越界不算「无法识别」，而是「按序号回但没这一项」——落到 text 让人再说一次。
    }

    const byId = candidates.find((item) => item.id === original)
    if (byId !== undefined) return { kind: 'employee', employeeId: byId.id, employeeName: byId.name, text: original }

    // 名字匹配取**最长命中**：候选里有「张三」和「张三丰」时，「张三丰」优先。
    const hits = candidates
        .map((item) => ({ item, key: normalizeAnswer(item.name) }))
        .filter((entry) => entry.key !== '' && normalized.includes(entry.key))
        .sort((a, b) => b.key.length - a.key.length)
    if (hits.length > 0) {
        const best = hits[0]!
        // 同一长度下命中**多个不同的人** → 不猜。「不用问张三了，让李四写」里两个名字都在，
        // 取先出现的会派给张三（正好反了）；取后出现的会派给李四（这次对、下次不一定）。
        // 这种句子交回给人再明确一次，比赌一个词序可靠。
        const distinct = new Set(hits.filter((entry) => entry.key.length === best.key.length).map((entry) => entry.item.id))
        if (distinct.size === 1) {
            return { kind: 'employee', employeeId: best.item.id, employeeName: best.item.name, text: original }
        }
    }

    return { kind: 'text', text: original }
}

/**
 * 现在还能不能答。终态一律拒绝（并给出人话原因）。
 *
 * `pending` 也允许答：投递失败（noChannel）时人从面板看到的就是 pending —— 不能因为
 * 「没发到群里」就否掉一个已经落库的问询。
 */
export function answerRejection(
    ask: Pick<AskRecord, 'status' | 'expiresAt'>,
    now: string,
): { reason: 'answered' | 'expired' | 'superseded'; message: string } | undefined {
    if (ask.status === 'answered') return { reason: 'answered', message: '这条问询已经答复过了' }
    if (ask.status === 'superseded') return { reason: 'superseded', message: '这个话题已经有了更新的问询' }
    if (ask.status === 'expired') return { reason: 'expired', message: '问询已过期，请重新触发这件事' }
    if (ask.expiresAt !== '' && isoTime(now) > isoTime(ask.expiresAt)) {
        return { reason: 'expired', message: '问询已过期，请重新触发这件事' }
    }
    return undefined
}

/**
 * 把答复变成喂回引擎的新事件。**skip 返回 undefined**（见文件头第 1 条）。
 *
 * `id` 用 `ask-answer:<askId>` —— 上游 `receive` 按 id 幂等去重，所以「同一问询答复两次」
 * 即使都到了这里也只会进一次引擎（前端重复点击不会派两次工）。
 *
 * ## 为什么 `source` 默认是 `ui` 而不是 `ask.source`
 *
 * 答复这件事的**发出者是人，不是原来那个系统**。若沿用 `ask.source`（比如 `webhook:mes`），
 * Policy 会按「MES 机器人来源」判强度 —— 那条通道规定机器人永远拿不到 explicit，于是
 * 人的明确指派被降级成 inferred，还要再过一个接单模式闸门（默认 `observe` 直接不接）。
 * 事件本身仍然落在**原话题**上（`threads` 用 ask 的 threadKey），所以上下文不丢。
 */
export function buildAnswerTrigger(input: {
    ask: AskRecord
    answer: AskAnswer
    /** 答复人（`user:<uuid>`）；缺省 `user:local`。 */
    by?: string
    at: string
    /** 答复所在的来源（缺省 `ui`）；来源决定 Policy 的准入格。 */
    source?: string
}): Trigger | undefined {
    const { ask, answer } = input
    if (answer.kind === 'skip') return undefined

    const ref = threadRefOf(ask.threadKey)
    const at = isoTime(input.at)
    const by = input.by ?? 'user:local'
    const source = input.source ?? 'ui'
    const head = `【工单问询答复】原问题：${ask.question}`
    let text: string
    if (answer.kind === 'employee') {
        const who = answer.employeeName ?? answer.employeeId ?? '该员工'
        const extra = answer.text !== undefined && normalizeAnswer(answer.text) !== normalizeAnswer(who)
            ? `\n补充：${answer.text}`
            : ''
        text = `${head}\n决定：交由 ${who} 处理${extra}`
    } else {
        text = `${head}\n人的说明：${answer.text ?? ''}`
    }

    return {
        id: `ask-answer:${ask.id}`,
        source,
        threads: [ref],
        actor: { source, id: by },
        human: true,
        // 人对着问询直接作答 = 直接对话。Policy 据此给 explicit（人已决定，不再受规则与分数约束）。
        addressed: 'direct',
        at,
        text,
        meta: {
            answeredAsk: ask.id,
            askThreadKey: threadKey(ref),
            askQuestion: ask.question,
            askSource: ask.source,
            // 指派目标写在这里：判定层读到就跳过打分直接派（第 5 步 targetEmployeeOf）。
            ...(answer.kind === 'employee' && answer.employeeId !== undefined ? { employeeId: answer.employeeId } : {}),
            ...(answer.text === undefined ? {} : { answerText: answer.text }),
        },
    }
}

/** 分数展示：0.62 / 0.5（两位以内，去掉无意义的尾零）。 */
function formatScore(score: number): string {
    return Number.isInteger(score) ? String(score) : score.toFixed(2)
}

function isCandidate(value: unknown): value is AskCandidateView {
    if (typeof value !== 'object' || value === null) return false
    const row = value as Record<string, unknown>
    return typeof row.id === 'string' && row.id !== '' && typeof row.name === 'string'
}
