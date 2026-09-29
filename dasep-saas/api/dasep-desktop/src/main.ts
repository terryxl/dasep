import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import pino from 'pino';
import { AppModule } from './app.module.js';

// Node 22+：启动时加载项目根 .env（DATABASE_URL / PORT / LOG_LEVEL）
process.loadEnvFile();
console.error('[diag] loadEnvFile ok, DATABASE_URL=' + process.env.DATABASE_URL);

async function bootstrap(): Promise<void> {
  console.error('[diag] create app...');
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      // 日志：pino（Fastify 原生适配）
      logger: pino({ level: process.env.LOG_LEVEL ?? 'info' }),
    }),
  );
  console.error('[diag] app created');

  // 预留：CORS（后续 Web 管理界面调用时启用，需先安装 @fastify/cors）
  // app.enableCors({ origin: true, credentials: true });

  // 接口文档：@nestjs/swagger -> OpenAPI（/api-docs）
  console.error('[diag] setup swagger...');
  const swaggerConfig = new DocumentBuilder()
    .setTitle('DASEP Desktop API')
    .setDescription(
      'DASEP 客户安装版后端 API（NestJS 12 + Fastify 5 + Prisma 7 + MySQL 8 + Zod 4）',
    )
    .setVersion('0.1.0')
    .addBearerAuth()
    .build();
  SwaggerModule.setup(
    'api-docs',
    app,
    SwaggerModule.createDocument(app, swaggerConfig),
  );
  console.error('[diag] swagger ok');

  const port = Number(process.env.PORT ?? 4300);
  console.error('[diag] listen ' + port + '...');
  await app.listen(port, '0.0.0.0');
  console.log(
    `dasep-desktop-api listening on http://0.0.0.0:${port} (docs: /api-docs)`,
  );
}

void bootstrap();
