/**
 * 向量运算与校验（本模块内共享的纯函数）。
 *
 * 放 `dasep-storage/vector/` 而非 `dasep-common`：目前只有这三个实现消费它，
 * 还没有跨包的生产消费方，按「无消费方不进 common」不外扩。
 */

import assert from 'node:assert/strict'
import type { VectorValue } from '@dasep-ai/common'

/**
 * 余弦相似度，归一到 0–1 且**越大越像**。
 *
 * 归一是必需的而非锦上添花：三个后端的原始输出本来就不一致
 * （Qdrant 给余弦、sqlite-vec 给 L2 距离、朴素实现给点积），
 * 若任一实现把原始值直接吐给上层，跨后端的 `minScore` 阈值会静默失效——
 * 同一个 `minScore` 在 Qdrant 上筛掉 90%，在 sqlite-vec 上一条都不过。
 *
 * 零向量与维度不匹配都抛错，不返回 0：零向量的余弦无定义，
 * 返回 0 会被上层误读成「完全不相似」而静默淘汰一条本该入库的数据。
 */
export function cosineSimilarity(a: VectorValue, b: VectorValue): number {
    assert.equal(a.length, b.length, `向量维度不匹配: ${a.length} vs ${b.length}`)
    let dot = 0
    let normA = 0
    let normB = 0
    for (let i = 0; i < a.length; i++) {
        const x = a[i]!
        const y = b[i]!
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
            throw new Error(`向量含非有限数: [${i}]=${x} / ${y}`)
        }
        dot += x * y
        normA += x * x
        normB += y * y
    }
    if (normA === 0 || normB === 0) {
        throw new Error('零向量无余弦相似度，请检查 embedding 输出')
    }
    // 余弦落在 [-1,1]；夹一次以消掉浮点误差越界（否则过滤比较会偶发失效）
    return Math.min(1, Math.max(0, dot / (Math.sqrt(normA) * Math.sqrt(normB))))
}

/** 校验维度，不符即抛——写入期拦下比检索期报错早得多。 */
export function assertDims(vector: VectorValue, dims: number, id: string): void {
    assert.equal(vector.length, dims, `id=${id} 向量维度 ${vector.length}，期望 ${dims}`)
}

/** 元数据过滤求值。数组值语义为「IN」。三个后端都按这套语义映射。 */
export function matchFilter(
    metadata: Record<string, string | number | boolean> | undefined,
    filter: Record<string, string | number | boolean | readonly (string | number | boolean)[]> | undefined,
): boolean {
    if (!filter) return true
    if (!metadata) return false
    for (const [key, want] of Object.entries(filter)) {
        const got = metadata[key]
        if (Array.isArray(want)) {
            if (!got || !want.includes(got as never)) return false
        } else if (got !== want) {
            return false
        }
    }
    return true
}
