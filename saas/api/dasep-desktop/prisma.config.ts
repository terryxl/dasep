// Prisma 7 CLI 配置（generate / migrate / studio 共用）
// 说明：Prisma 7 将 datasource 的 url 移出 schema.prisma，连接 URL 在此提供；
//       运行时数据库连接由 PrismaClient 的 driver adapter（@prisma/adapter-mariadb）承担。
import { defineConfig } from 'prisma/config';

// Node 20.12+：加载项目根 .env（DATABASE_URL）
process.loadEnvFile();

export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: {
    url: process.env.DATABASE_URL,
  },
});
