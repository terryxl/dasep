// 临时冒烟测试：验证 pdf-engine 真实可用（跑完即删）。
import { PDFDocument, StandardFonts } from 'pdf-lib'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  splitPdf, mergePdf, rotatePdf, extractText, extractTable, extractImages, parseOcrText,
} from 'file:///E:/Project/dasep/dasep-desktop/tools/office/pdf-engine.ts'

const dir = 'E:/Project/dasep/.tmp-pdf-test'
mkdirSync(dir, { recursive: true })
const src = join(dir, 'src.pdf')

// 1) 生成 3 页测试 PDF
const doc = await PDFDocument.create()
const font = await doc.embedFont(StandardFonts.Helvetica)
for (let i = 1; i <= 3; i++) {
  const p = doc.addPage([300, 200])
  p.drawText(`Page ${i} - Hello PDF split`, { x: 40, y: 100, font, size: 16 })
}
const srcBytes = await doc.save()
await (await import('node:fs')).writeFileSync(src, srcBytes)
console.log('[1] 生成 src.pdf 页数 =', (await PDFDocument.load(srcBytes)).getPageCount())

// 2) 拆分页 1,3
const splitOut = join(dir, 'split.pdf')
const r1 = await splitPdf(src, [1, 3], splitOut)
console.log('[2] split:', r1.message, '| 输出页数 =', (await PDFDocument.load(await (await import('node:fs')).readFileSync(splitOut))).getPageCount())

// 3) 旋转第 2 页 90°
const rotOut = join(dir, 'rot.pdf')
const r2 = await rotatePdf(src, [2], 90, rotOut)
console.log('[3] rotate:', r2.message)

// 4) 合并 [src, split]
const mergeOut = join(dir, 'merge.pdf')
const r3 = await mergePdf([src, splitOut], mergeOut)
console.log('[4] merge:', r3.message, '| 输出页数 =', (await PDFDocument.load(await (await import('node:fs')).readFileSync(mergeOut))).getPageCount())

// 5) 抽文本
const r4 = await extractText(src)
console.log('[5] extractText:', r4.message, '| 文本=', JSON.stringify(r4.data.text))

// 6) 抽表格（文本页无表格 → 空行，验证不炸）
const r5 = await extractTable(src)
console.log('[6] extractTable: pages=', r5.data.pages.length)

// 7) 抽图（无内嵌图 → 0）
const imgDir = join(dir, 'imgs')
const r6 = await extractImages(src, imgDir)
console.log('[7] extractImages:', r6.message)

// 8) OCR 文本层（有文本 → 正常出）
const r7 = await parseOcrText(src)
console.log('[8] parseOcrText:', r7.message, '| scannedPages=', r7.data.scannedPages)

rmSync(dir, { recursive: true, force: true })
console.log('[done] 临时文件已清理')
