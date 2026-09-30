/** 图片 / 扫描件 OCR：tesseract.js（wasm 零依赖）识别文字 → markdown。
 *  首次运行会下载语言数据（eng 默认）。慢但可用；复杂版面质量有限。 */

import { createWorker } from 'tesseract.js'

export async function parseImage(filePath: string): Promise<string> {
    const worker = await createWorker('eng')
    try {
        const { data } = await worker.recognize(filePath)
        return data.text.trim()
    } finally {
        await worker.terminate()
    }
}
