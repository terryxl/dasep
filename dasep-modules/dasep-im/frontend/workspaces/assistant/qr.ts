/**
 * 二维码渲染助手：用 `qrcode` 库的浏览器构建生成 SVG 字符串（纯文本、无 canvas 依赖）。
 * 助理页把扫码目标串（微信 iLink 令牌 / QQ 控制台 URL）渲染成真实可扫的二维码。
 *
 * qrcode 的 core 在浏览器端依赖全局 `Buffer`（Vite 不为浏览器自动 polyfill），故在模块顶部
 * 注入 `buffer` polyfill，保证该模块自包含、不依赖宿主是否提供 Buffer。
 */
import { Buffer as SafeBuffer } from 'buffer'
import QRCode from 'qrcode'

// 注入全局 Buffer（仅当宿主未提供时），供 qrcode core 使用。
const g = globalThis as unknown as { Buffer?: unknown }
if (!g.Buffer) g.Buffer = SafeBuffer

/** 把文本渲染为 SVG 字符串（含 xmlns，可直接 dangerouslySetInnerHTML 或当 img src）。 */
export function qrToSvg(text: string, size = 180): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    QRCode.toString(text, { type: 'svg', margin: 1, width: size }, (err, svg) => {
      if (err) reject(err)
      else resolve(svg as string)
    })
  })
}
