/** 数据库目录（消费方：db/factory.ts） */
import { dirOf } from './root.ts'

/** 业务库目录：~/.dasep\storage */
export function getDbRoot(): string {
    return dirOf('db')
}
