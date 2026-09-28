/** 数据库目录（消费方：db/factory.ts） */
import { dirOf } from "./root.js";
/** 业务库目录：~/.dasep\storage */
export function getDbRoot() {
    return dirOf('db');
}
//# sourceMappingURL=db.js.map