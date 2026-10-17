/**
 * xlsx-lite —— 零依赖的最小 `.xlsx` 生成器（**只做一件事：二维表 → 一个工作表**）。
 *
 * ## 为什么不用 exceljs
 *
 * `exceljs` 只装在下游子包（`dasep-doc-engine/node_modules`）里，`dasep-desktop` 解析不到；
 * 而 host 侧这个工具是**桌面端自带的**，不该为一个「写一张表」的能力往主包加依赖
 * （切云端后它也还在，长期背在身上）。xlsx 的最小可读形态其实很小：一个 stored（不压缩）
 * 的 ZIP 包 5 个 XML 部件即可，Excel / WPS / LibreOffice 都能正常打开。
 *
 * ## 刻意不做的
 *
 * - 不压缩（ZIP method 0）：省掉 deflate 依赖，代价是文件略大（几十 KB 级别，无所谓）；
 * - 不做公式 / 合并单元格 / 数字格式 / 多工作表：模型要的是"把数据存下来"，不是做报表；
 * - 不做日期序列号：日期直接写成文本（`2026-10-17`），避免 1900 闰年 bug 与时区换算。
 *
 * ## 文本安全
 *
 * 单元格一律 `inlineStr`（不走 `sharedStrings`），XML 五个特殊字符逐个转义；
 * 前导 `=` 不加任何处理 —— **写进单元格的是字符串，不是公式**（`t="inlineStr"` 决定了这点），
 * 因此不存在「数据里带 `=` 被 Excel 当公式执行」的问题。
 *
 * @module host/xlsx-lite
 */

/** 一列：`key` 取行对象的哪个键，`label` 是表头。 */
export interface XlsxColumn {
    readonly key: string
    readonly label: string
}

/** 一个工作表。 */
export interface XlsxSheet {
    /** 工作表名（非法字符会被替换，超 31 字符截断）。 */
    readonly name?: string
    readonly columns: readonly XlsxColumn[]
    readonly rows: readonly Readonly<Record<string, unknown>>[]
}

const encoder = new TextEncoder()

/** XML 文本转义（属性与文本共用同一套，`"` / `'` 一并转，避免出现在属性位时漏掉）。 */
function esc(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;')
}

/** 0 → A、25 → Z、26 → AA …（只到 3 位，702 列，够任何表格用）。 */
function columnName(index: number): string {
    let n = index
    let out = ''
    while (n >= 0) {
        out = String.fromCharCode(65 + (n % 26)) + out
        n = Math.floor(n / 26) - 1
    }
    return out
}

/** 工作表名清洗：去掉 OOXML 禁止的字符、截到 31 字符、空则兜底。 */
function sheetName(raw: string | undefined): string {
    const cleaned = (raw ?? '').replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31)
    return cleaned === '' ? 'Sheet1' : cleaned
}

/** 单元格 XML。数值 / 布尔走原生类型，其余一律 inlineStr。 */
function cell(ref: string, value: unknown, styleIndex: number): string {
    const s = styleIndex === 0 ? '' : ` s="${styleIndex}"`
    if (value === null || value === undefined) return `<c r="${ref}"${s}/>`
    if (typeof value === 'number' && Number.isFinite(value)) return `<c r="${ref}"${s}><v>${value}</v></c>`
    if (typeof value === 'boolean') return `<c r="${ref}" t="b"${s}><v>${value ? 1 : 0}</v></c>`
    // `xml:space="preserve"` 保留首尾空格（否则 Excel 会 trim）
    return `<c r="${ref}" t="inlineStr"${s}><is><t xml:space="preserve">${esc(String(value))}</t></is></c>`
}

/** `sheet1.xml` —— 第一行表头用样式 1（加粗）。 */
function sheetXml(sheet: XlsxSheet): string {
    const header = sheet.columns
        .map((col, i) => cell(`${columnName(i)}1`, col.label, 1))
        .join('')
    const body = sheet.rows
        .map((row, r) => {
            const n = r + 2
            const cells = sheet.columns.map((col, i) => cell(`${columnName(i)}${n}`, row[col.key], 0)).join('')
            return `<row r="${n}">${cells}</row>`
        })
        .join('')
    const lastCol = columnName(Math.max(sheet.columns.length - 1, 0))
    const lastRow = sheet.rows.length + 1
    return [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
        `<dimension ref="A1:${lastCol}${lastRow}"/>`,
        '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>',
        '<sheetFormatPr defaultRowHeight="15"/>',
        `<sheetData><row r="1">${header}</row>${body}</sheetData>`,
        '</worksheet>',
    ].join('')
}

const CONTENT_TYPES = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    '</Types>',
].join('')

const ROOT_RELS = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>',
    '</Relationships>',
].join('')

const WORKBOOK_RELS = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>',
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    '</Relationships>',
].join('')

/** 两个字体：0 = 常规、1 = 加粗（表头）。`cellXfs` 的索引即单元格 `s` 属性。 */
const STYLES = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>',
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>',
    '<borders count="1"><border/></borders>',
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>',
    '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>',
    '</styleSheet>',
].join('')

function workbookXml(name: string): string {
    return [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
        `<sheets><sheet name="${esc(name)}" sheetId="1" r:id="rId1"/></sheets>`,
        '</workbook>',
    ].join('')
}

/* ── ZIP（stored）───────────────────────────────────────────────────────── */

const CRC_TABLE = (() => {
    const table = new Uint32Array(256)
    for (let i = 0; i < 256; i += 1) {
        let c = i
        for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
        table[i] = c >>> 0
    }
    return table
})()

function crc32(bytes: Uint8Array): number {
    let c = 0xffffffff
    for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
}

/** 2026-01-01 12:00 的 DOS 时间戳（固定值 ⇒ 同样内容产出同样字节，便于断言/去重）。 */
const DOS_TIME = (12 << 11) | (0 << 5) | 0
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1

function concat(parts: readonly Uint8Array[]): Uint8Array {
    const total = parts.reduce((n, p) => n + p.length, 0)
    const out = new Uint8Array(total)
    let at = 0
    for (const p of parts) {
        out.set(p, at)
        at += p.length
    }
    return out
}

/** 拼一个 stored ZIP。条目顺序 = 传入顺序（[Content_Types].xml 必须在最前）。 */
function zip(files: readonly { name: string; data: Uint8Array }[]): Uint8Array {
    const locals: Uint8Array[] = []
    const centrals: Uint8Array[] = []
    let offset = 0
    for (const file of files) {
        const nameBytes = encoder.encode(file.name)
        const crc = crc32(file.data)
        const size = file.data.length

        const local = new Uint8Array(30 + nameBytes.length)
        const lv = new DataView(local.buffer)
        lv.setUint32(0, 0x04034b50, true) // 签名
        lv.setUint16(4, 20, true) // 解压所需版本 2.0
        lv.setUint16(6, 0, true) // flags
        lv.setUint16(8, 0, true) // method = stored
        lv.setUint16(10, DOS_TIME, true)
        lv.setUint16(12, DOS_DATE, true)
        lv.setUint32(14, crc, true)
        lv.setUint32(18, size, true)
        lv.setUint32(22, size, true)
        lv.setUint16(26, nameBytes.length, true)
        lv.setUint16(28, 0, true) // extra 长度
        local.set(nameBytes, 30)

        const central = new Uint8Array(46 + nameBytes.length)
        const cv = new DataView(central.buffer)
        cv.setUint32(0, 0x02014b50, true)
        cv.setUint16(4, 20, true) // 创建版本
        cv.setUint16(6, 20, true) // 解压所需版本
        cv.setUint16(8, 0, true)
        cv.setUint16(10, 0, true)
        cv.setUint16(12, DOS_TIME, true)
        cv.setUint16(14, DOS_DATE, true)
        cv.setUint32(16, crc, true)
        cv.setUint32(20, size, true)
        cv.setUint32(24, size, true)
        cv.setUint16(28, nameBytes.length, true)
        cv.setUint16(30, 0, true) // extra
        cv.setUint16(32, 0, true) // comment
        cv.setUint16(34, 0, true) // disk
        cv.setUint16(36, 0, true) // internal attrs
        cv.setUint32(38, 0, true) // external attrs
        cv.setUint32(42, offset, true)
        central.set(nameBytes, 46)

        locals.push(local, file.data)
        centrals.push(central)
        offset += local.length + size
    }
    const centralBytes = concat(centrals)
    const end = new Uint8Array(22)
    const ev = new DataView(end.buffer)
    ev.setUint32(0, 0x06054b50, true)
    ev.setUint16(8, files.length, true)
    ev.setUint16(10, files.length, true)
    ev.setUint32(12, centralBytes.length, true)
    ev.setUint32(16, offset, true)
    return concat([...locals, centralBytes, end])
}

/**
 * 生成 `.xlsx` 字节。
 *
 * @param sheet - 列定义 + 行（行里的键取 `columns[].key`；缺失的格子写空）。
 * @returns ZIP 字节；调用方负责落盘（`host/dasep-mock-connector.ts`）。
 */
export function buildXlsx(sheet: XlsxSheet): Uint8Array {
    const name = sheetName(sheet.name)
    const parts = [
        { name: '[Content_Types].xml', data: encoder.encode(CONTENT_TYPES) },
        { name: '_rels/.rels', data: encoder.encode(ROOT_RELS) },
        { name: 'xl/workbook.xml', data: encoder.encode(workbookXml(name)) },
        { name: 'xl/_rels/workbook.xml.rels', data: encoder.encode(WORKBOOK_RELS) },
        { name: 'xl/styles.xml', data: encoder.encode(STYLES) },
        { name: 'xl/worksheets/sheet1.xml', data: encoder.encode(sheetXml(sheet)) },
    ]
    return zip(parts)
}
