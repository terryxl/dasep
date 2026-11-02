/**
 * QQ 机器人「扫码接入」—— **模块自带，不依赖官方插件**。
 *
 * ## 为什么不用 `@tencent-connect/dsh-qqbot` 的扫码路由
 *
 * 那套路由是插件自己的：**插件停用 → 路由没了 → 二维码消失**，而插件启用时它又会把消息
 * 喂给它自带的 agent（与本模块**双回**）。用户口径很直接：「停用二维码就出不来了，那到底停不停？」
 * 两难的根源是「扫码能力」和「消息通道」被绑在同一个插件上。
 *
 * 这里把扫码摘出来：直接用官方 SDK `@tencent-connect/qqbot-connector`（`startQrConnect`）
 * 在**本进程**里跑扫码轮询，二维码由 `qrcode` 渲染成 SVG data URL 交给前端。
 * 授权成功后拿到的 appId/appSecret 直接落进 `employeeModule.im`，通道立刻连上。
 * → **插件可以一直停用**，二维码照样出得来。
 *
 * ## 状态机
 *
 * ```
 * idle ──start()──▶ waiting(url, qrSvg) ──扫码──▶ saving ──落配置成功──▶ bound(appId)
 *   ▲                   │ 过期                                            │
 *   └──refresh()────────┘                                                 └─ stop() 释放轮询
 * ```
 *
 * 单例：一个进程只跑一路扫码（同插件口径，宿主内唯一事实源）。
 */
import { startQrConnect, type QrConnectCredentials } from '@tencent-connect/qqbot-connector'
import QRCode from 'qrcode'
import { getDefaultLogger, logCatch } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee.im')
const WHERE = { file: 'dasep-modules/dasep-employee/backend/src/im/qq-scan-bind.ts' }

export type QqScanPhase =
  | { phase: 'idle' }
  | { phase: 'waiting'; url: string; qrSvg: string; issuedAt: number }
  | { phase: 'saving' }
  | { phase: 'failed'; reason: string }
  | { phase: 'bound'; appId: string }

export interface QqScanDeps {
  /** 授权成功 → 落配置（`employeeModule.im`）并让通道重连。抛错则状态转 failed。 */
  onBound: (creds: { appId: string; appSecret: string }) => Promise<void> | void
  log: (message: string) => void
}

let deps: QqScanDeps | null = null
let state: QqScanPhase = { phase: 'idle' }
let stopFn: (() => void) | null = null
/**
 * 轮次序号：每次 start/stop 自增，异步回调回来时对不上就丢弃。
 * 没有它会出现「上一轮的码渲染完把新一轮的 waiting 覆盖掉」这种错位。
 */
let seq = 0

export function initQqScan(d: QqScanDeps): void {
  deps = d
}

export function qqScanState(): QqScanPhase {
  return state
}

/** 停轮询（不重置状态：`bound` 之后还要给前端看结果）。 */
export function stopQqScan(): void {
  seq += 1
  if (stopFn !== null) {
    try {
      stopFn()
    } catch (err) {
      log().warn('QQ 扫码停止轮询失败（dispose 失败不影响主流程）', { where: `${WHERE.file}#stopQqScan()`, err: String(err) })
    }
    stopFn = null
  }
}

/**
 * 启动（或重启）一次扫码。
 *
 * 幂等：先停掉上一轮再开新的；前端「刷新二维码」直接再调一次即可。
 */
export function startQqScan(): QqScanPhase {
  if (deps === null) {
    state = { phase: 'failed', reason: '扫码未装配（模块未 apply）' }
    return state
  }
  stopQqScan()
  const mine = seq
  state = { phase: 'idle' }
  try {
    stopFn = startQrConnect(
      {
        onQrDisplayed: (url) => void onUrl(mine, url),
        onQrExpired: () => {
          if (mine !== seq) return
          // 过期不自动续码（与插件 2026-10-30 补丁同口径：没人看就不该一直刷）。
          // 前端轮询看到非 waiting 相位会自己再调一次 start。
          log().warn('QQ 扫码二维码已过期（等待前端刷新）', { where: `${WHERE.file}#startQrConnect()` })
          state = { phase: 'idle' }
        },
        onSuccess: (creds) => void onSuccess(mine, creds),
        onFailure: (err) => {
          if (mine !== seq) return
          log().warn('QQ 扫码失败', { where: `${WHERE.file}#startQrConnect()`, reason: err.message })
          state = { phase: 'failed', reason: err.message !== '' ? err.message : '扫码失败' }
          deps?.log(`QQ 扫码失败：${err.message}`)
        },
      },
      // 不要往 DSH 控制台打 ASCII 二维码：日志是给人排查用的，不是扫码入口。
      { displayQrCodeToConsole: false, source: 'dasep-employee' },
    )
  } catch (err) {
    logCatch(log(), { ...WHERE, fn: 'startQqScan' }, err)
    state = { phase: 'failed', reason: err instanceof Error ? err.message : String(err) }
  }
  return state
}

/** 清掉已绑定结果（前端「解绑通道」用）——只回 idle，不动配置，配置由调用方删。 */
export function resetQqScanState(): void {
  stopQqScan()
  state = { phase: 'idle' }
}

async function onUrl(mine: number, url: string): Promise<void> {
  if (mine !== seq) return
  try {
    const svg = await QRCode.toString(url, { type: 'svg', margin: 1, width: 240 })
    if (mine !== seq) return
    log().info('QQ 扫码出码成功（二维码已渲染）', { where: `${WHERE.file}#onUrl()` })
    state = {
      phase: 'waiting',
      url,
      qrSvg: `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`,
      issuedAt: Date.now(),
    }
  } catch (err) {
    if (mine !== seq) return
    logCatch(log(), { ...WHERE, fn: 'onUrl' }, err)
    state = { phase: 'failed', reason: `二维码渲染失败：${err instanceof Error ? err.message : String(err)}` }
  }
}

async function onSuccess(mine: number, creds: QrConnectCredentials[]): Promise<void> {
  if (mine !== seq) return
  const first = Array.isArray(creds) ? creds[0] : undefined
  if (
    first === undefined ||
    typeof first.appId !== 'string' ||
    first.appId === '' ||
    typeof first.appSecret !== 'string' ||
    first.appSecret === ''
  ) {
    log().warn('QQ 扫码绑定参数缺失（无 AppID / AppSecret）', { where: `${WHERE.file}#onSuccess()` })
    state = { phase: 'failed', reason: '授权结果里没有 AppID / AppSecret' }
    return
  }
  state = { phase: 'saving' }
  try {
    await deps?.onBound({ appId: first.appId, appSecret: first.appSecret })
    log().info('QQ 扫码绑定成功', { where: `${WHERE.file}#onSuccess()`, appId: first.appId, hasSecret: first.appSecret !== '' })
    state = { phase: 'bound', appId: first.appId }
    deps?.log(`QQ 扫码接入成功（appId ${first.appId}），凭据已写入 employeeModule.im`)
    stopQqScan()
  } catch (err) {
    logCatch(log(), { ...WHERE, fn: 'onSuccess' }, err, {
      appId: first?.appId ?? '',
      hasSecret: typeof first?.appSecret === 'string' && first.appSecret !== '',
    })
    state = { phase: 'failed', reason: `保存凭据失败：${err instanceof Error ? err.message : String(err)}` }
  }
}
