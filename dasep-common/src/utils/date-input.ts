/**
 * 日期输入解析（纯函数，dasep-common）。
 *
 * 用途：日志归档上传等按「日期」定位目录的场景——
 * 传入 `2026-10-07` / `2026-10-7` / `2026/10/07` / `2026.10.7` 等，
 * 归一化为 `YYYY-MM-DD`（dateKey），对应 `~/.dasep/logs/<dateKey>`。
 * 纯本地解析（不依赖 Date 之外的库），并做真实日期校验（如 2026-02-30 → 失败）。
 */

export type DateInputParseResult =
    | { ok: true; date: Date; dateKey: string }
    | { ok: false; error: string }

/** 支持的分隔符：- / . 与 1~2 位月/日。 */
const DATE_INPUT_RE = /^\s*(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\s*$/

/**
 * 解析用户传入的日期并归一化。
 * @returns ok=true 时含 date（本地时区零点）与 dateKey（YYYY-MM-DD）。
 */
export function parseDateInput(input: string): DateInputParseResult {
    const m = DATE_INPUT_RE.exec(input)
    if (m === null) {
        return {
            ok: false,
            error: `无法识别的日期格式：${input}（支持 2026-10-07 / 2026-10-7 / 2026/10/7 / 2026.10.7）`,
        }
    }
    const year = Number(m[1])
    const month = Number(m[2])
    const day = Number(m[3])
    if (month < 1 || month > 12 || day < 1 || day > 31) {
        return { ok: false, error: `日期越界：${input}（月 1-12、日 1-31）` }
    }
    const date = new Date(year, month - 1, day)
    // 真实日期校验：new Date 会自动进位（如 2026-02-30 → 03-02），必须回查。
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
        return { ok: false, error: `日期不存在：${input}` }
    }
    const dateKey = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    return { ok: true, date, dateKey }
}
