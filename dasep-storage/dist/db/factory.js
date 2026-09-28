/**
 * 数据库工厂（dasep-storage / db）
 */
import { join } from 'node:path';
import { getDataRoot, DIR_NAMES } from 'dasep-common';
import { SqliteAppDb } from "./sqlite-app-db.js";
/** 创建核心业务数据库实例（默认 ~/.dasep\storage\dasep.db）。 */
export function createAppDb(dbFileName = 'dasep.db') {
    return new SqliteAppDb(join(getDataRoot(), DIR_NAMES.db, dbFileName));
}
//# sourceMappingURL=factory.js.map