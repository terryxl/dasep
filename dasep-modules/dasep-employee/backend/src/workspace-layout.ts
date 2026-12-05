/**
 * 团队工作区「目录布局」——全行业通用、软约束（2026-12-04）。
 *
 * ## 三条铁律
 * 1. **平台只给机制，不给任何行业清单**。内置骨架走「流程阶段轴」——
 *    收到的材料 → 过程稿 → 定稿交付 → 归档——任何行业（软件、律所、市场、
 *    制造、医疗、教育…）都成立。绝不预置 `src/ docs/ design/ qa/` 这类
 *    软件行业形态目录：换一个行业它们全不适用，等于把软件交付的行话焊进平台。
 * 2. **团队自生成扩展** = 每个团队按自己真实的业务词，自行在工作区下建归类目录，
 *    并把「目录 → 放什么」维护进根目录的 `WORKSPACE.md`。平台不枚举、不猜测、
 *    不按行业惯例补目录；新增行业零改动。
 * 3. **软约束** = 只写进系统提示词引导，**绝不改写落盘路径、不拦截任何工具调用**。
 *    模型不遵守不报错；能直接运行的工程/项目自带结构（入口文件、配置、源码目录）
 *    保持原样，别为了归类把它拆散，也不要搬动已有文件。
 *
 * ## 为什么不放 `domain/`
 * 本模块直接 import `node:fs`；`domain/index.ts` 是导出给前端复用的桶，
 * 放进去会把 fs 依赖牵进前端 tsc。它只被后端装配/建团队链路引用，与
 * `workspace-defaults.ts` 同级即可。
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getDefaultLogger } from '@dasep-ai/common'

const log = () => getDefaultLogger('dasep-employee.workspace-layout')

/** 布局约定文件名（真人与模型都可编辑；团队自生成扩展的唯一真源）。 */
export const WORKSPACE_LAYOUT_FILE = 'WORKSPACE.md'

/** 一级目录名的安全上限与字符白名单（防模型吐出路径穿越 / 超长目录）。 */
const MAX_DIR_NAME_CHARS = 40
const SAFE_DIR_NAME_RE = /^[\p{L}\p{N}_-]+$/u

export interface WorkspaceSkeletonDir {
    /** 一级目录名（ASCII，稳定、跨平台）。 */
    name: string
    /** 这个阶段放什么（人话，进提示词与 WORKSPACE.md）。 */
    purpose: string
}

/**
 * 平台内置的**极小通用骨架**：只走流程阶段轴，不含任何行业语义。
 * 与既有 `tasks/`（任务会话）、`shared/`（协作共享区）并存，互不抢职责。
 *
 * 别往这里加 `code/ docs/ assets/` —— 那是形态轴，是全行业通用性破功的入口。
 */
export const WORKSPACE_SKELETON: readonly WorkspaceSkeletonDir[] = [
    { name: 'inbox', purpose: '收到的原始材料、外部输入、待整理的资料' },
    { name: 'work', purpose: '过程稿、还没定稿的中间产物' },
    { name: 'deliverables', purpose: '已定稿、可交付 / 可对外使用的成果' },
    { name: 'archive', purpose: '归档留痕：历史版本、已结束的批次、备查记录' },
]

/** 目录名安全判定（导出供测试与将来可能的扩展目录校验复用）。 */
export function isSafeDirName(name: unknown): name is string {
    return typeof name === 'string'
        && name.length > 0
        && name.length <= MAX_DIR_NAME_CHARS
        && SAFE_DIR_NAME_RE.test(name)
        && name !== '.' && name !== '..'
}

/**
 * 系统提示词里的布局软约束段（**静态文本**，不读盘、不查库）。
 * `buildCollabProtocolSection` 每次装配都会重新拼，所以对存量团队下一轮即生效。
 *
 * 措辞刻意留足余地：先给建议，再明确「不强制 / 别拆工程 / 别搬旧文件」，
 * 最后把「团队自生成扩展」的授权与维护方式说清（写进 WORKSPACE.md）。
 */
export function renderWorkspaceLayoutHint(): string {
    const skeleton = WORKSPACE_SKELETON.map((d) => `${d.name}/（${d.purpose}）`).join('、')
    return (
        '【工作区目录约定 · 建议，不强制】本群工作区按「流程阶段」预置了 4 个目录：' +
        `${skeleton}；既有 tasks/、shared/ 保持原用途。写新的工作产物时优先挑合适的目录放，` +
        '别全都堆在根目录。' +
        '这仅是归类建议，不是硬要求：能直接运行的工程或项目自带的结构（入口文件、配置、源码目录）保持原样，' +
        '不要为了归类把它拆散，也不要去搬动已经存在的文件。' +
        `每个团队业务不同：你可以按本团队真实的业务词，在这些目录之下或根目录自建归类子目录` +
        `（用你们行业自己的叫法，不要套通用模板），并把「目录 → 放什么」补进工作区根目录的 ${WORKSPACE_LAYOUT_FILE}；` +
        `不确定该放哪时，先看一眼这个文件，没有就自己建一份。`
    )
}

/** `WORKSPACE.md` 初稿：只有骨架说明 + 空白扩展表，绝不带任何行业示例目录。 */
export function renderWorkspaceLayoutFile(): string {
    const rows = WORKSPACE_SKELETON.map((d) => `| ${d.name}/ | ${d.purpose} |`).join('\n')
    return [
        '# 本团队工作区目录约定',
        '',
        '这份文件由**本团队自己**维护：按你们真实的业务往下补目录，平台不会替你预设任何行业分类。',
        '下面是平台按「流程阶段」预置的通用骨架，任何行业都适用：',
        '',
        '| 目录 | 放什么 |',
        '| --- | --- |',
        rows,
        '',
        '## 本团队扩展目录',
        '',
        '（暂无。需要时按本团队业务自建子目录，并在这里补一行说明；用什么词由你们自己定。）',
        '',
        '> 目录只是归类建议，不是强制约束。能直接运行的工程/项目结构保持原样，别为了归类拆散或搬动已有文件。',
        '',
    ].join('\n')
}

export interface ScaffoldResult {
    /** 本次真正新建的骨架目录名（已存在的不会重复报）。 */
    created: string[]
    /** 是否新建了 WORKSPACE.md（已存在则不动，绝不覆盖真人/模型写的内容）。 */
    layoutFileCreated: boolean
    /** 建不出来的目录（权限/磁盘问题）；调用方 fail-open，不因目录问题把建团队搞挂。 */
    failed: string[]
}

/**
 * 幂等 scaffold：建骨架目录 + 首次写一份 `WORKSPACE.md` 初稿。
 *
 * - 只在**团队工作区**调用；个人空间（`employee-<uuid>/`）不建骨架。
 * - 已存在的目录/文件一律不动，可安全地在每次建团队、每次会话装配时重跑。
 * - 任何 IO 失败都只记日志并返回，绝不 throw（与 `ensureDir` 的 fail-open 口径一致）。
 */
export function scaffoldTeamWorkspace(teamRoot: string): ScaffoldResult {
    const out: ScaffoldResult = { created: [], layoutFileCreated: false, failed: [] }
    if (typeof teamRoot !== 'string' || teamRoot.trim() === '') return out
    for (const dir of WORKSPACE_SKELETON) {
        const full = join(teamRoot, dir.name)
        try {
            if (existsSync(full)) continue
            mkdirSync(full, { recursive: true })
            out.created.push(dir.name)
        } catch (err) {
            out.failed.push(dir.name)
            log().warn('工作区骨架目录创建失败（已跳过，不阻断建团队）', {
                where: 'backend/src/workspace-layout.ts#scaffoldTeamWorkspace',
                dir: full, error: String(err),
            })
        }
    }
    const layoutPath = join(teamRoot, WORKSPACE_LAYOUT_FILE)
    try {
        if (!existsSync(layoutPath)) {
            writeFileSync(layoutPath, renderWorkspaceLayoutFile(), 'utf8')
            out.layoutFileCreated = true
        }
    } catch (err) {
        log().warn('WORKSPACE.md 初稿写入失败（已跳过，不阻断建团队）', {
            where: 'backend/src/workspace-layout.ts#scaffoldTeamWorkspace',
            file: layoutPath, error: String(err),
        })
    }
    return out
}

/**
 * 进程内一次性 scaffold：装配钩子每轮模型调用都会跑，不该每轮都做 5 次 existsSync。
 * 同一路径每个进程只跑一次；DSH 重启后重跑一次（幂等，无害）。
 * 存量团队（建团队时还没有这套骨架）靠这个在**下一轮会话**自动补齐，不需要改历史数据。
 */
const scaffoldedOnce = new Set<string>()
export function scaffoldTeamWorkspaceOnce(teamRoot: string): ScaffoldResult | undefined {
    if (typeof teamRoot !== 'string' || teamRoot.trim() === '') return undefined
    if (scaffoldedOnce.has(teamRoot)) return undefined
    const result = scaffoldTeamWorkspace(teamRoot)
    scaffoldedOnce.add(teamRoot)
    return result
}
