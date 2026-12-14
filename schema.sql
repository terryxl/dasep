-- DASEP 官网“联系我们”留言表（Cloudflare D1）
-- 建立方式：D1 控制台 Console 里逐条执行，或
--   npx wrangler d1 execute dasepdb --remote --file=./schema.sql

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT '问题反馈',
  contact TEXT NOT NULL,
  body TEXT,
  ua TEXT,
  ip TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_ip ON messages (ip, created_at);
