// 目录整理后快速闭环验证（临时脚本，跑完即删）
import { WebSocket } from 'ws'

const BASE = 'http://127.0.0.1:3101'
async function getEndpoint(accessToken) {
    const res = await fetch(`${BASE}/api/v1/ws/endpoint`, {
        headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {},
    })
    const json = await res.json().catch(() => null)
    return { status: res.status, json }
}
function openAndClose(url, timeoutMs = 3000) {
    return new Promise(resolve => {
        const ws = new WebSocket(url)
        const t = setTimeout(() => { ws.terminate(); resolve('timeout') }, timeoutMs)
        ws.on('open', () => ws.close(1000))
        ws.on('close', code => { clearTimeout(t); resolve(`close-${code}`) })
        ws.on('error', () => {})
    })
}

const ok = await getEndpoint('at-1001')
const valid = ok.json?.endpoint ? await openAndClose(`${ok.json.endpoint.wsUrl}?token=${ok.json.endpoint.token}`) : 'skip'
const forged = await openAndClose(`ws://127.0.0.1:3102/ws?token=bad.value`)

const res = {
    endpointStatus: ok.status,
    hasToken: typeof ok.json?.endpoint?.token === 'string' && ok.json?.endpoint?.token.length > 0,
    validConnect: valid,
    forgedConnect: forged,
}
console.log(JSON.stringify(res, null, 2))
const pass = res.endpointStatus === 200 && res.hasToken && res.validConnect === 'close-1000' && res.forgedConnect === 'close-4401'
console.log(pass ? 'PASS' : 'FAIL')
process.exit(pass ? 0 : 1)
