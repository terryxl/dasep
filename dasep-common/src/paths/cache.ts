/** 缓存目录（消费方：cache/factory.ts） */
import { dirOf } from './root.ts'

/** 缓存目录：~/.dasep\cache */
export function getCacheRoot(): string {
    return dirOf('cache')
}
