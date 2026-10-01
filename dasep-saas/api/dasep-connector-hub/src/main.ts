import { NestFactory } from '@nestjs/core'
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify'
import { Logger } from '@nestjs/common'
import { AppModule } from './app.module'
import { DASEP_SAAS_VERSION } from '@dasep/saas-common'

async function bootstrap(): Promise<void> {
    const app = await NestFactory.create<NestFastifyApplication>(
        AppModule,
        new FastifyAdapter({ logger: true }),
    )
    app.enableCors()
    const port = Number(process.env.PORT ?? 3001)
    await app.listen({ port, host: '0.0.0.0' })
    Logger.log(
        `dasep-connector-hub v${DASEP_SAAS_VERSION} listening on :${port}`,
        'Bootstrap',
    )
}

void bootstrap()
