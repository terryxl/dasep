/** 配置目录（消费方：config/file-config-service.ts、config/factory.ts） */
import { dirOf } from './root.ts'

/** 配置目录：~/.dasep\config */
export function getConfigRoot(): string {
    return dirOf('config')
}
