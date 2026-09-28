/**
 * 数据库工厂（dasep-storage / db）
 */
import { type IAppDb } from 'dasep-common';
export type { IAppDb };
/** 创建核心业务数据库实例（默认 ~/.dasep\storage\dasep.db）。 */
export declare function createAppDb(dbFileName?: string): IAppDb;
//# sourceMappingURL=factory.d.ts.map