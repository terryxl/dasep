/** 缓存目录（消费方：cache/factory.ts） */
import { dirOf } from "./root.js";
/** 缓存目录：~/.dasep\cache */
export function getCacheRoot() {
    return dirOf('cache');
}
//# sourceMappingURL=cache.js.map