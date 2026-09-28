/** 配置目录（消费方：config/file-config-service.ts、config/factory.ts） */
import { dirOf } from "./root.js";
/** 配置目录：~/.dasep\config */
export function getConfigRoot() {
    return dirOf('config');
}
//# sourceMappingURL=config.js.map