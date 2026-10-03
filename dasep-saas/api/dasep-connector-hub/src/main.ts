import { NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { Logger } from '@nestjs/common'
import { DASEP_SAAS_VERSION, loadSecurityOptions, applyBaseSecurity } from '@dasep/saas-common'
import { AppModule } from './app.module.ts'

async function bootstrap(): Promise<void> {
    const security = loadSecurityOptions()

    const app = await NestFactory.create<NestFastifyApplication>(
        AppModule,
        new FastifyAdapter({
            logger: true,
            bodyLimit: security.bodyLimitBytes,
        }),
    )

    // 基础安全（helmet / CORS 白名单 / 限流）统一装配，实现收于 @dasep/saas-common
    await applyBaseSecurity(app, security)

    // 全局路由前缀（版本号等）统一走环境变量；/health 健康检查排除在版本前缀之外
    const apiPrefix = (process.env.API_PREFIX ?? 'api/v1').replace(/^\/+|\/+$/g, '')
    app.setGlobalPrefix(apiPrefix, { exclude: ['health'] })

    const port = Number(process.env.PORT ?? 3001)
    await app.listen({ port, host: '0.0.0.0' })
    Logger.log(
        `dasep-connector-hub v${DASEP_SAAS_VERSION} listening on :${port}`,
        'Bootstrap',
    )
}

void bootstrap()
