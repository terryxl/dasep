/** XLSX 解析：exceljs 读各 sheet → markdown 表格（每个 sheet 一节）。 */

import ExcelJS from 'exceljs'

export async function parseXlsx(filePath: string): Promise<string> {
    const workbook = new ExcelJS.Workbook()
    await workbook.xlsx.readFile(filePath)
    const out: string[] = []

    workbook.eachSheet((sheet) => {
        const rows: string[][] = []
        sheet.eachRow({ includeEmpty: false }, (row) => {
            const cells = (row.values as unknown[])
                .slice(1)
                .map((v) => (v == null ? '' : String(v)).trim())
            rows.push(cells)
        })
        if (rows.length === 0) return
        const header = rows[0]
        out.push(`## ${sheet.name}`)
        out.push(`| ${header.join(' | ')} |`)
        out.push(`| ${header.map(() => '---').join(' | ')} |`)
        for (const r of rows.slice(1)) out.push(`| ${r.join(' | ')} |`)
    })

    return out.join('\n\n')
}
