// 临时只读：看最近单据状态与过期时间（用完即删）
import { createAppDbAt } from '@dasep-ai/storage'
const db = createAppDbAt('C:\\Users\\Administrator\\.dasep\\storage\\dasep.db')
await db.open()
const rows = await db.query(
  `SELECT ticket_code, tool_name, status, session_id, created_at, expires_at, decision_source
   FROM dasep_approval_task ORDER BY created_at DESC LIMIT 12`,
)
for (const r of rows) {
  const t = new Date(Number(r.created_at)).toLocaleString('zh-CN', { hour12: false })
  const e = new Date(Number(r.expires_at)).toLocaleString('zh-CN', { hour12: false })
  console.log(`${r.ticket_code} | ${String(r.status).padEnd(8)} | ${String(r.tool_name).slice(-32)} | ${r.session_id} | created=${t} | expires=${e}`)
}
const byStatus = await db.query('SELECT status, COUNT(*) AS n FROM dasep_approval_task GROUP BY status')
console.log('byStatus', JSON.stringify(byStatus))
await db.close()
