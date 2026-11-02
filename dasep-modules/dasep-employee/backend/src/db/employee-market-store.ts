/**
 * 数字员工市场 DAO（S27）：dasep_employee_market 商品表读写。
 *
 * 商品 ≠ 员工：商品是「模板」，客户从市场采纳后复制模板字段创建自己的数字员工
 * （dasep_employee 记录 market_template_id 溯源；商品表本身不存员工）。
 * - listMarket：全部商品 + adopted（是否已被采纳过 ≥1 次）/ adoptedCount；
 * - seedTemplates：内置模板差异插入（name 已存在跳过，幂等；config json → bundled）；
 * - adopt：由模块 RPC 层调用（本 DAO 只提供采纳态计数与商品读取，建员工走 employee-store）。
 */
import { type IAppDb, type MarketItemRecord, getDefaultLogger } from '@dasep-ai/common'
import { randomUUID } from 'node:crypto'

const log = () => getDefaultLogger('dasep-employee.store')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/db/employee-market-store.ts' }

export interface MarketSeedItem {
    name: string
    role: string
    persona: string
    model?: string
    capabilityAllowlist?: string[]
    /** P4(S32)：语义技能标签（选人匹配用；采纳时复制到员工 capability_tags）。 */
    capabilityTags?: string[]
    description?: string
}

export interface IEmployeeMarketStore {
    listMarket(): Promise<MarketItemRecord[]>
    getMarket(id: string): Promise<MarketItemRecord | undefined>
    /** 内置模板差异插入：name 已存在跳过（幂等）；返回新增条数。 */
    seedTemplates(items: readonly MarketSeedItem[]): Promise<number>
    /** 该模板被采纳次数（dasep_employee.market_template_id 计数）。 */
    adoptedCount(marketId: string): Promise<number>
}

interface RawMarketRow {
    id: string
    name: string
    role: string | null
    persona: string | null
    model: string
    capability_allowlist: string
    /** P4(S32)：语义技能标签 JSON（老库缺列 → undefined，parse 回落 []）。 */
    capability_tags?: string
    description: string | null
    source: string
}

function parseCaps(raw: string): string[] {
    try {
        const v = JSON.parse(raw)
        return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
    } catch (err) {
        log().warn('市场商品 caps 列 JSON 解析失败，按无能力清单处理（脏数据）', { where: `${WHERE.file}#parseCaps`, fields: { error: String(err) } })
        return []
    }
}

export function createEmployeeMarketStore(db: IAppDb): IEmployeeMarketStore {
    const toRecord = (r: RawMarketRow, adopted: number): MarketItemRecord => ({
        id: r.id,
        name: r.name,
        role: r.role ?? '',
        persona: r.persona ?? '',
        model: r.model,
        capabilityAllowlist: parseCaps(r.capability_allowlist),
        capabilityTags: parseCaps(r.capability_tags ?? '[]'),
        source: r.source === 'cloud' ? 'cloud' : 'bundled',
        adopted: adopted > 0,
        description: r.description ?? undefined,
        adoptedCount: adopted,
    })

    return {
        async listMarket(): Promise<MarketItemRecord[]> {
            const rows = await db.query<RawMarketRow>(
                `SELECT id, name, role, persona, model, capability_allowlist, capability_tags, description, source
                 FROM dasep_employee_market ORDER BY source, name`,
            )
            if (rows.length === 0) return []
            const counts = new Map<string, number>()
            const byId = rows.map((r) => r.id)
            const adoptRows = await db.query<{ market_template_id: string; c: number }>(
                `SELECT market_template_id, COUNT(*) AS c FROM dasep_employee
                 WHERE market_template_id IN (${byId.map(() => '?').join(',')})
                 GROUP BY market_template_id`,
                byId,
            )
            for (const a of adoptRows) counts.set(a.market_template_id, Number(a.c))
            return rows.map((r) => toRecord(r, counts.get(r.id) ?? 0))
        },

        async getMarket(id: string): Promise<MarketItemRecord | undefined> {
            const rows = await db.query<RawMarketRow>(
                `SELECT id, name, role, persona, model, capability_allowlist, capability_tags, description, source
                 FROM dasep_employee_market WHERE id = ?`,
                [id],
            )
            const r = rows[0]
            if (r === undefined) return undefined
            return toRecord(r, await this.adoptedCount(id))
        },

        async seedTemplates(items: readonly MarketSeedItem[]): Promise<number> {
            let inserted = 0
            for (const item of items) {
                const name = item.name.trim()
                if (name === '') continue
                const exists = await db.query<{ name: string }>(
                    'SELECT name FROM dasep_employee_market WHERE name = ?',
                    [name],
                )
                if (exists.length > 0) continue
                await db.exec(
                    `INSERT INTO dasep_employee_market
                       (id, name, role, persona, model, capability_allowlist, capability_tags, description, source)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'bundled')`,
                    [
                        randomUUID(),
                        name,
                        item.role ?? null,
                        item.persona ?? null,
                        item.model ?? '',
                        JSON.stringify(item.capabilityAllowlist ?? []),
                        JSON.stringify(item.capabilityTags ?? []),
                        item.description ?? null,
                    ],
                )
                inserted += 1
            }
            return inserted
        },

        async adoptedCount(marketId: string): Promise<number> {
            const rows = await db.query<{ c: number }>(
                'SELECT COUNT(*) AS c FROM dasep_employee WHERE market_template_id = ?',
                [marketId],
            )
            return Number(rows[0]?.c ?? 0)
        },
    }
}
