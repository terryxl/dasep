// Cloudflare Worker：静态站（design/）+ 表单接口 /api/contact
//
// 两种用法：
// 1) Dashboard「Upload and deploy」建出来的 Worker：进入 Edit code，把本文件整体粘贴进去，
//    静态资源已由该 Worker 的 ASSETS 绑定提供，无需改动。
// 2) 命令行：wrangler deploy -c deploy/cloudflare/wrangler.toml
//
// 需要绑定 D1：Settings → Bindings → D1 database，Variable name = DB，选 dasepdb

const TYPES = new Set(['问题反馈', '商务洽谈', '技术支持', '合作共建', '其他']);

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

async function handleContact(request, env) {
  if (!env || !env.DB) return json({ ok: false, error: 'db_not_bound' }, 500);

  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ ok: false, error: 'bad_json' }, 400);
  }

  // 蜜罐：真人看不见，机器人会填
  if (String(payload.website || '').trim()) return json({ ok: true });

  const name = String(payload.name || '').trim().slice(0, 60);
  const contact = String(payload.contact || '').trim().slice(0, 120);
  const type = TYPES.has(payload.type) ? payload.type : '问题反馈';
  const body = String(payload.desc || '').trim().slice(0, 2000);

  if (!name || !contact) return json({ ok: false, error: 'missing_fields' }, 400);

  const ip = request.headers.get('cf-connecting-ip') || '';
  const ua = (request.headers.get('user-agent') || '').slice(0, 300);
  const now = Date.now();

  try {
    const recent = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM messages WHERE ip = ? AND created_at > ?'
    ).bind(ip, now - 10 * 60 * 1000).first();
    if (recent && recent.n >= 5) return json({ ok: false, error: 'rate_limited' }, 429);

    await env.DB.prepare(
      'INSERT INTO messages (name, type, contact, body, ua, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(name, type, contact, body, ua, ip, now).run();

    return json({ ok: true, id: now });
  } catch (err) {
    return json({ ok: false, error: 'insert_failed', detail: String(err).slice(0, 200) }, 500);
  }
}

async function handleList(request, env) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!env.ADMIN_TOKEN || token !== env.ADMIN_TOKEN) {
    return json({ ok: false, error: 'unauthorized' }, 401);
  }
  if (!env.DB) return json({ ok: false, error: 'db_not_bound' }, 500);

  const url = new URL(request.url);
  const raw = parseInt(url.searchParams.get('limit') || '50', 10);
  const limit = Math.min(Math.max(Number.isFinite(raw) ? raw : 50, 1), 200);

  try {
    const { results } = await env.DB.prepare(
      'SELECT id, name, type, contact, body, created_at FROM messages ORDER BY created_at DESC LIMIT ?'
    ).bind(limit).all();
    return json({ ok: true, count: results.length, items: results });
  } catch (err) {
    return json({ ok: false, error: 'query_failed', detail: String(err).slice(0, 200) }, 500);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/api/contact') {
      if (request.method === 'POST') return handleContact(request, env);
      if (request.method === 'GET') return handleList(request, env);
      return json({ ok: false, error: 'method_not_allowed' }, 405);
    }
    if (url.pathname === '/api/health') {
      return json({ ok: true, hasDb: Boolean(env && env.DB) });
    }

    // 其余请求交给静态资源（design/ 目录）
    if (env && env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Not Found', { status: 404 });
  },
};
