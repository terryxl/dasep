import {
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';

/**
 * Prisma 7 生命周期托管：
 * 应用启动时 $connect、关闭时 $disconnect。
 * 运行时数据库连接经 driver adapter（@prisma/adapter-mariadb，provider=mysql）
 * 直接连 MySQL；连接串取自 .env 的 DATABASE_URL。
 */
@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    super({
      adapter: new PrismaMariaDb(
        process.env.DATABASE_URL ?? 'mysql://root:AIAgent@localhost:3306/dasep',
      ),
    });
  }

  async onModuleInit(): Promise<void> {
    await this.$connect();
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
