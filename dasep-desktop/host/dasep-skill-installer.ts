/**
 * dasep-skill-installer —— 技能安装/管理桥（DSH 进程侧，cordis 插件）。
 *
 * 职责：打开**应用业务库**（`~/.dasep/storage/dasep.db`，与 dasep_approval_task 同库，
 * `getDbRoot()` 随「全局数据根目录」移动），建 `dasep_skill` 表 + 技能管理 DAO，
 * 并挂 RPC channel `dasep-skills`：
 *
 * - `install`：本地安装包（.zip / .dsh=zip 变体）→ 安全解压 → frontmatter 校验 →
 *   落盘**用户技能根**（`<DSH_HOME>/skills/<name>/`，DSH skill-filesystem 自动 watch 发现）→
 *   写 DB（管理真相源；执行面仍是文件系统）。
 * - `list`：查 DB 全量技能（含内置 seed），供市场页 / 我的技能页展示、检索、查重。
 * - 内置 9 技能 seed：扫描 dasep-skill-pack 的资产目录，登记为 source=bundled（幂等 upsert）。
 *
 * 校验失败一律返回结构化 `{ ok:false, error:{ code, message } }`，**不静默跳过**；
 * 落盘失败自动回滚本次新建目录，不产生"DB 有记录 / 磁盘没有"的漂移。
 *
 * ⚠️ 装配：本插件必须与 DSH 同进程（webServer / connection），挂法与 dasep-meta 同款。
 * 安装动作由宿主进程执行，**不经过模型工具权限矩阵**（区别于聊天窗口模型自主安装）。
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, statSync, readdirSync } from 'node:fs'
import { join, dirname, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { IncomingMessage, ServerResponse } from 'node:http'
import { getDbRoot, getDefaultLogger, logCatch } from '@dasep-ai/common'
import type { ISkillStore, SkillRecord, IAppDb } from '@dasep-ai/common'
import { createAppDbAt, ensureSkillSchema, createSkillStore } from '@dasep-ai/storage'
import {
    extractZipEntries,
    locateSkillLayout,
    parseFrontmatter,
    isValidSkillName,
    flatSkillName,
    sha256Hex,
    ensureModelNotInvocable,
    relativeToLayoutRoot,
    SkillPackageError,
    type ZipEntry,
} from '../src/lib/skill-package.ts'
import { submitForReview } from './asset-auth-store.ts'
import { MOCK_APPROVAL_EXEMPT } from '../data/asset-auth.mock.ts'

export const name = 'dasep-skill-installer'

/** 注入 DSH 服务：webServer（挂路由）+ connection（鉴权裁决）—— 与 dasep-meta 同款。 */
export const inject = ['webServer', 'connection']

const WHERE = { file: 'dasep-desktop/host/dasep-skill-installer.ts', fn: 'apply' }
const log = () => getDefaultLogger('dasep-skill-installer')

/** RPC channel（前端 createDshRpc().call('dasep-skills/…')）。 */
const CHANNEL = 'dasep-skills'

/** HTTP body 上限（安装包走本地路径为主；bytesB64 兜底不能超过此值）。 */
const MAX_BODY = 32 * 1024 * 1024

/** 安装包（.zip / .dsh）允许的扩展名。 */
const PACKAGE_EXTS = new Set(['.zip', '.dsh'])

/** 技能详情读 SKILL.md 的正文上限（防超大文档拖垮弹窗）。 */
const MAX_DOC_BYTES = 2 * 1024 * 1024

// ---------------------------------------------------------------------------
// 路径解析
// ---------------------------------------------------------------------------

/** 应用业务库路径：`~/.dasep/storage/dasep.db`（getDbRoot()，与 dasep_approval_task 同库）。 */
function resolveDbPath(): string {
    return join(getDbRoot(), 'dasep.db')
}

/** 用户技能根：`<DSH_HOME>/skills`（DSH skill-filesystem 的 user-dsh root，rank 400）。 */
function resolveSkillsRoot(): string {
    const home = process.env.DSH_HOME?.trim() || process.env.DASEP_DSH_HOME?.trim() || join(homedir(), '.dasep', 'dsh')
    return join(home, 'skills')
}

/** 内置技能资产目录（同 dasep-skill-pack：dasep-desktop/assets，可用 DASEP_SKILL_PACK_DIR 覆盖）。 */
function resolveAssetRoot(): string {
    const fromEnv = process.env.DASEP_SKILL_PACK_DIR
    if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
    const here = import.meta.url
    if (typeof here === 'string' && here.startsWith('file:')) {
        return join(dirname(fileURLToPath(here)), '..', 'assets')
    }
    return join(process.cwd(), 'dasep-desktop', 'assets')
}

// ---------------------------------------------------------------------------
// RPC 信封（与 dasep-meta 同款：client-request / server-response）
// ---------------------------------------------------------------------------

interface RequestEnvelope {
    type: 'client-request'
    rpcId: string
    method: string
    args: Record<string, unknown>
}

interface ResponseEnvelope {
    type: 'server-response'
    rpcId: string
    result: { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }
}

function readBody(req: IncomingMessage): Promise<string | null> {
    return new Promise((resolvePromise) => {
        let size = 0
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > MAX_BODY) {
                req.destroy()
                resolvePromise(null)
                return
            }
            chunks.push(chunk)
        })
        req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')))
        req.on('error', () => resolvePromise(null))
    })
}

function parseEnvelope(raw: string): RequestEnvelope | null {
    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch {
        return null
    }
    if (parsed === null || typeof parsed !== 'object') return null
    const m = parsed as Record<string, unknown>
    if (m.type !== 'client-request' || typeof m.method !== 'string' || typeof m.rpcId !== 'string') return null
    const payload = m.payload === null || typeof m.payload !== 'object' ? {} : (m.payload as Record<string, unknown>)
    return {
        type: 'client-request',
        rpcId: m.rpcId,
        method: m.method,
        args: payload.args === null || typeof payload.args !== 'object' ? {} : (payload.args as Record<string, unknown>),
    }
}

function argString(args: Record<string, unknown>, key: string): string {
    const v = args[key]
    if (typeof v !== 'string') throw new Error(`${key} 必须是字符串`)
    return v
}

function argOptionalString(args: Record<string, unknown>, key: string): string | undefined {
    const v = args[key]
    if (v === undefined || v === null) return undefined
    if (typeof v !== 'string') throw new Error(`${key} 必须是字符串`)
    return v
}

function argBoolean(args: Record<string, unknown>, key: string): boolean {
    const v = args[key]
    if (typeof v !== 'boolean') throw new Error(`${key} 必须是布尔值`)
    return v
}

// ---------------------------------------------------------------------------
// 模块级 DAO 单例（连接由 IAppDb 维持）
// ---------------------------------------------------------------------------

let skillStore: ISkillStore | null = null

/** 取技能管理 DAO（未初始化返回 null —— 调用方惰性处理，不抛）。 */
export function getSkillStore(): ISkillStore | null {
    return skillStore
}

// ---------------------------------------------------------------------------
// 安装编排
// ---------------------------------------------------------------------------

/** 安装结果（RPC 成功负载）。 */
export interface InstallSkillResult {
    skill: SkillRecord
    path: string
}

/** 把安装包 Buffer 解析成技能目录条目（含主文件 frontmatter 校验与名称归一）。 */
async function resolvePackage(buffer: Buffer, nameHint: string | undefined): Promise<{ name: string; layoutRoot: string; entries: ZipEntry[]; mainText: string; mainFile: string }> {
    const entries = await extractZipEntries(buffer)
    const layout = locateSkillLayout(entries)
    if (layout === undefined) {
        throw new SkillPackageError('no-skill-file', '安装包里未找到 SKILL.md 或平铺 .md 技能文件')
    }
    const parsed = parseFrontmatter(layout.mainText)
    const fmName = typeof parsed?.data.name === 'string' ? parsed.data.name : ''
    const description = typeof parsed?.data.description === 'string' ? parsed.data.description : ''

    // 名称判定：frontmatter.name → 目录名 → nameHint（平铺 .md 去掉后缀）；任一合法即用。
    const candidates = [fmName, layout.root, layout.mainFile.includes('/') ? '' : flatSkillName(layout.mainFile), nameHint ?? '']
    const name = candidates.find((c) => isValidSkillName(c))
    if (name === undefined) {
        throw new SkillPackageError('bad-frontmatter', '无法确定技能名（frontmatter.name / 目录名 / 文件名均不是合法 kebab-case）')
    }
    if (description === '') {
        throw new SkillPackageError('bad-frontmatter', `技能 ${name} 缺少 description（frontmatter 必填字段）`)
    }
    return { name, layoutRoot: layout.root, entries, mainText: layout.mainText, mainFile: layout.mainFile }
}

/** 安装（落盘 + 写 DB；失败回滚，不产生 DB/磁盘漂移）。allowUpdate=true 时同名技能执行
 * 「覆盖更新」（详情 ⋯ 菜单「编辑」= 重新上传；只允许 user 来源，bundled 由调用方隐藏）。 */
async function performInstall(buffer: Buffer, nameHint: string | undefined, allowUpdate = false): Promise<InstallSkillResult> {
    const store = skillStore
    if (store === null) throw new Error('[installer_unavailable] 技能存储未就绪')

    const { name, layoutRoot, entries, mainText, mainFile } = await resolvePackage(buffer, nameHint)
    const parsed = parseFrontmatter(mainText)
    const skillsRoot = resolveSkillsRoot()
    const skillDir = join(skillsRoot, name)
    const fileHash = sha256Hex(mainText)

    // 查重：同名 → duplicate-name；同内容（同 hash + 同 install_path 已存在）→ already-installed
    // update=true（编辑覆盖）时：同名允许覆盖，但 bundled 内置技能一律拒绝（assets 目录只读）。
    const existing = await store.getByName(name)
    if (existing !== undefined) {
        if (allowUpdate && existing.source === 'bundled') {
            throw new SkillPackageError('bundled-not-editable', `系统内置技能不允许编辑：${name}`)
        }
        if (existing.fileHash === fileHash && existing.installPath === skillDir && existsSync(skillDir)) {
            if (allowUpdate) {
                // 同内容覆盖 = 幂等，走下方落盘（覆盖写）+ upsert 即可
            } else {
                throw new SkillPackageError('already-installed', `技能 ${name} 已安装且内容一致`)
            }
        } else if (allowUpdate) {
            // 覆盖更新：先删旧目录（仅限用户技能根内），再落新
            const dir = resolve(skillDir)
            if (dir !== resolve(skillsRoot) && !dir.startsWith(resolve(skillsRoot) + sep)) {
                throw new SkillPackageError('unsafe-path', `技能目录越界，拒绝覆盖：${skillDir}`)
            }
            if (existsSync(dir)) {
                rmSync(dir, { recursive: true, force: true })
            }
            log().info(`技能覆盖更新：${name}（旧目录已清理）`)
        } else {
            throw new SkillPackageError('duplicate-name', `技能名 ${name} 已存在（如需更新请先卸载）`)
        }
    }

    // 落盘前对主文件做「模型不可自动调用」改写（强制 disable-model-invocation: true，
    // 见 ensureModelNotInvocable）；其余伴生文件原样。
    const modelSafeText = ensureModelNotInvocable(mainText)

    // 落盘（先全部写内存条目，失败回滚新建目录）。路径剥离 zip 顶层 bundle 目录：
    // 包内 `skill-creator/SKILL.md` → 技能目录内 `SKILL.md`（否则 skills/<name>/<顶层>/… 双层
    // 嵌套，DSH 技能发现只认一层 SKILL.md，技能会"装上了却检索不到"）。
    mkdirSync(skillDir, { recursive: true })
    try {
        for (const e of entries) {
            const rel = relativeToLayoutRoot(e.path, layoutRoot)
            const dest = resolve(skillDir, rel)
            // 纵深防御：落盘路径必须仍在技能目录内（safeZipPath 已拦穿越，这里二次确认）
            if (dest !== skillDir && !dest.startsWith(skillDir + sep)) {
                throw new SkillPackageError('unsafe-path', `落盘路径越界: ${e.path}`)
            }
            const parent = dirname(dest)
            if (!existsSync(parent)) mkdirSync(parent, { recursive: true })
            const data = e.path === mainFile ? Buffer.from(modelSafeText, 'utf8') : e.data
            writeFileSync(dest, data)
        }
    } catch (error) {
        rmSync(skillDir, { recursive: true, force: true })
        if (error instanceof SkillPackageError) throw error
        throw new Error(`技能落盘失败（已回滚）: ${error instanceof Error ? error.message : String(error)}`)
    }

    // 写 DB（state=installed；source=user；scope=user；风险默认 low，后续审核按 state 流转）。
    // invocation 强制 modelInvocable=false（用户安装技能一律不允许自动加入模型 prompt，
    // 仅 /xxx 用户主动引用；与落盘后的 SKILL.md 语义一致）。
    const skill = await store.upsert({
        name,
        description: (parsed?.data.description ?? '').toString(),
        whenToUse: optionalString(parsed?.data.whenToUse),
        invocation: { modelInvocable: false, userInvocable: parseInvocation(parsed).userInvocable },
        source: 'user',
        scope: 'user',
        state: 'installed',
        version: optionalString(parsed?.data.version) ?? '0.1.0',
        installPath: skillDir,
        fileHash,
        risk: 'low',
    })
    log().info(`技能已安装：${name} → ${skillDir}（模型不可自动调用，用户 /${name} 引用可用）`)
    // 企业态需审：mock 闸门开 + 用户级 skill 不豁免 + 用户自装 → 自动建 pending 单。
    // 单机态（env 未设）或免审用户 → 直接可用，不建单。
    const envOn = process.env.DASEP_ASSET_AUTH_MOCK === '1'
    const exempt = MOCK_APPROVAL_EXEMPT.skillsApprovalExempt
    const needReview = envOn && exempt === false && skill.source === 'user'
    console.log(`[asset-auth-install] skill=${name} env=${envOn} exempt=${exempt} source=${skill.source} needReview=${needReview}`)
    if (needReview) {
        const view = submitForReview('skill', name)
        console.log(`[asset-auth-install] 已建 pending 单：${name} state=${view.state}`)
    }
    return { skill, path: skillDir }
}

function optionalString(value: unknown): string | undefined {
    return typeof value === 'string' && value !== '' ? value : undefined
}

/** 解析 frontmatter 的调用策略（对齐 DSH：disable-model-invocation / user-invocable）。 */
function parseInvocation(parsed: { data: Record<string, unknown>; body: string } | undefined): { modelInvocable: boolean; userInvocable: boolean } {
    const data = parsed?.data ?? {}
    return {
        modelInvocable: data['disable-model-invocation'] !== true,
        userInvocable: data['user-invocable'] !== false,
    }
}

// ---------------------------------------------------------------------------
// 内置技能 seed（幂等；source=bundled，install_path 指向 assets 目录）
// ---------------------------------------------------------------------------

interface PackSkillMeta {
    id: string
    version: string
    risk: string
}

function readPackMeta(assetRoot: string): Map<string, PackSkillMeta> {
    const out = new Map<string, PackSkillMeta>()
    try {
        const pack = JSON.parse(readFileSync(join(assetRoot, 'skill-pack.json'), 'utf8')) as {
            skills?: Array<{ id: string; version?: string; risk?: string }>
        }
        for (const s of pack.skills ?? []) {
            out.set(s.id, { id: s.id, version: s.version ?? '0.1.0', risk: s.risk ?? 'low' })
        }
    } catch {
        // 无 skill-pack.json 不阻断（仅内置 9 技能已知包有）
    }
    return out
}

/** 扫描内置资产目录，把每个含 SKILL.md 的技能登记进 DB（幂等 upsert）。 */
async function seedBuiltins(store: ISkillStore, assetRoot: string): Promise<number> {
    if (!existsSync(assetRoot)) return 0
    const packMeta = readPackMeta(assetRoot)
    let seeded = 0
    for (const entry of readdirSyncSafe(assetRoot)) {
        const skillDir = join(assetRoot, entry)
        const skillFile = join(skillDir, 'SKILL.md')
        if (!existsSync(skillFile) || !statSync(skillFile).isFile()) continue
        const raw = readFileSync(skillFile, 'utf8')
        const parsed = parseFrontmatter(raw)
        const name = parsed?.data.name
        const description = parsed?.data.description
        if (typeof name !== 'string' || typeof description !== 'string' || name === '' || description === '') continue
        const meta = packMeta.get(name)
        await store.upsert({
            name,
            description,
            whenToUse: optionalString(parsed?.data.whenToUse),
            invocation: parseInvocation(parsed),
            source: 'bundled',
            scope: 'user',
            state: 'installed',
            version: meta?.version ?? '0.1.0',
            installPath: skillDir,
            fileHash: sha256Hex(raw),
            risk: (meta?.risk as 'low' | 'medium' | 'high' | undefined) ?? 'low',
        })
        seeded += 1
    }
    return seeded
}

function readdirSyncSafe(dir: string): string[] {
    try {
        return readdirSync(dir)
    } catch {
        return []
    }
}

/**
 * 存量迁移：把已安装（source=user）技能的磁盘 SKILL.md frontmatter 补上
 * `disable-model-invocation: true`（历史版本安装时未强制，模型会默认自动注入）。
 * 幂等：已带该字段的技能不动；只处理 install_path 在用户技能根内的记录（DB 路径被
 * 篡改时跳过）。改写的文件内容 = ensureModelNotInvocable 输出；DB 的 fileHash 保持
 * 安装时包原文指纹（查重语义不变）。
 * @returns 实际改写条数。
 */
async function migrateUserSkills(store: ISkillStore, skillsRoot: string): Promise<number> {
    const rootBase = resolve(skillsRoot) + sep
    const list = await store.list()
    let fixed = 0
    for (const rec of list) {
        if (rec.source !== 'user' || rec.installPath === '') continue
        const dir = resolve(rec.installPath)
        if (dir !== resolve(skillsRoot) && !dir.startsWith(rootBase)) continue
        const docFile = join(dir, 'SKILL.md')
        if (!existsSync(docFile) || !statSync(docFile).isFile()) continue
        const raw = readFileSync(docFile, 'utf8')
        const next = ensureModelNotInvocable(raw)
        if (next === raw) continue
        try {
            writeFileSync(docFile, next, 'utf8')
            fixed += 1
        } catch (error) {
            log().warn(`技能存量修复失败：${rec.name}（${error instanceof Error ? error.message : String(error)}）`, { where: `${WHERE.file}#migrateUserSkills` })
        }
    }
    return fixed
}

// ---------------------------------------------------------------------------
// RPC 分发
// ---------------------------------------------------------------------------

async function dispatch(envelope: RequestEnvelope): Promise<unknown> {
    const key = envelope.method.startsWith(`${CHANNEL}/`) ? envelope.method.slice(`${CHANNEL}/`.length) : envelope.method
    if (key === 'install') {
        const args = envelope.args
        const packagePath = argOptionalString(args, 'packagePath')
        const bytesB64 = argOptionalString(args, 'bytesB64')
        const nameHint = argOptionalString(args, 'name')
        if (packagePath === undefined && bytesB64 === undefined) throw new Error('缺少安装包：packagePath 或 bytesB64 必填')
        let buffer: Buffer
        if (packagePath !== undefined) {
            const ext = packagePath.slice(packagePath.lastIndexOf('.')).toLowerCase()
            if (!PACKAGE_EXTS.has(ext)) throw new Error(`不支持的安装包格式：${ext}（仅支持 .zip / .dsh）`)
            buffer = readFileSync(packagePath)
        } else {
            const b64 = bytesB64 as string
            if (b64 === undefined || b64 === '') throw new Error('bytesB64 为空')
            buffer = Buffer.from(b64, 'base64')
        }
        return await performInstall(buffer, nameHint, args.update === true)
    }
    if (key === 'list') {
        const store = skillStore
        if (store === null) throw new Error('[installer_unavailable] 技能存储未就绪')
        return await store.list()
    }
    if (key === 'readSkillDoc') {
        const store = skillStore
        if (store === null) throw new Error('[installer_unavailable] 技能存储未就绪')
        // 只按 name 查 DB 的 install_path 读，不接受任意路径参数（防路径注入）。
        const name = argString(envelope.args, 'name')
        const rec = await store.getByName(name)
        if (rec === undefined) throw new Error(`技能不存在：${name}`)
        const docFile = join(rec.installPath, 'SKILL.md')
        if (!existsSync(docFile) || !statSync(docFile).isFile()) return { name, markdown: '' }
        const markdown = readFileSync(docFile, 'utf8').slice(0, MAX_DOC_BYTES)
        return { name, markdown }
    }
    if (key === 'setEnabled') {
        const store = skillStore
        if (store === null) throw new Error('[installer_unavailable] 技能存储未就绪')
        const name = argString(envelope.args, 'name')
        const enabled = argBoolean(envelope.args, 'enabled')
        const rec = await store.getByName(name)
        if (rec === undefined) throw new SkillPackageError('not-found', `技能不存在：${name}`)
        const next = await store.upsert({ ...rec, enabled })
        log().info(`技能启用状态已更新：${name} → ${enabled ? '启用' : '禁用'}（模型仍不可自动调用，仅 / 目录可见性变化）`)
        return next
    }
    if (key === 'remove') {
        const store = skillStore
        if (store === null) throw new Error('[installer_unavailable] 技能存储未就绪')
        const name = argString(envelope.args, 'name')
        const rec = await store.getByName(name)
        if (rec === undefined) return false
        // 系统内置技能（source=bundled，install_path 指向 assets 资产目录）不允许卸载。
        if (rec.source === 'bundled') {
            throw new SkillPackageError('bundled-not-removable', `系统内置技能不允许卸载：${name}`)
        }
        // 卸载 = 删除：先删磁盘技能目录（DSH skill-filesystem watch 感知后自动移除），再删 DB 记录。
        // 只删落在用户技能根内的目录（防 install_path 被篡改后误删 assets / 其他路径）。
        const skillsRoot = resolveSkillsRoot()
        const dir = resolve(rec.installPath)
        if (dir !== resolve(skillsRoot) && !dir.startsWith(resolve(skillsRoot) + sep)) {
            throw new SkillPackageError('unsafe-path', `技能目录越界，拒绝卸载：${rec.installPath}`)
        }
        if (existsSync(dir)) {
            rmSync(dir, { recursive: true, force: true })
        }
        const removed = await store.remove(name)
        log().info(`技能已卸载：${name}（磁盘目录 + DB 记录已删除）`)
        return removed
    }
    throw new Error(`未知方法：${CHANNEL}/${key}`)
}

// ---------------------------------------------------------------------------
// 插件装配
// ---------------------------------------------------------------------------

/** 装配：开库 → 建表 + DAO → seed 内置技能 → 挂 RPC。 */
export async function apply(ctx: unknown): Promise<void> {
    const c = ctx as {
        webServer?: {
            register(route: { kind: 'prefix'; path: string; handler: (req: unknown, res: unknown) => void | Promise<void> }): () => void
        }
        connection?: { requestRejection(request: unknown): 401 | 403 | undefined }
    }
    try {
        const dbPath = resolveDbPath()
        mkdirSync(dirname(dbPath), { recursive: true })
        const db = createAppDbAt(dbPath)
        await db.open()
        const created = await ensureSkillSchema(db)
        skillStore = createSkillStore(db)
        const seeded = await seedBuiltins(skillStore, resolveAssetRoot())
        // 存量修复：历史已装技能补「模型不可自动调用」frontmatter（幂等）
        const migrated = await migrateUserSkills(skillStore, resolveSkillsRoot())
        log().info(`技能存储就绪：${dbPath}（${created ? '已建表' : '表已存在'}；seed 内置 ${seeded} 个；模型注入修复 ${migrated} 个；channel=${CHANNEL}）`)

        const webServer = c.webServer
        const connection = c.connection
        if (webServer === undefined) {
            log().warn('webServer 不可用，技能 RPC 未挂载（不影响 DSH 其他能力）', { where: `${WHERE.file}#apply` })
            return
        }
        webServer.register({
            kind: 'prefix',
            path: `/api/${CHANNEL}`,
            handler: async (req: unknown, res: unknown) => {
                const r = req as IncomingMessage
                const s = res as ServerResponse
                if (connection !== undefined) {
                    const rejected = connection.requestRejection(r)
                    if (rejected !== undefined) {
                        s.statusCode = rejected
                        s.end()
                        return
                    }
                }
                const raw = await readBody(r)
                if (raw === null) {
                    s.statusCode = 400
                    s.end()
                    return
                }
                const envelope = parseEnvelope(raw)
                if (envelope === null) {
                    s.statusCode = 400
                    s.end()
                    return
                }
                let result: ResponseEnvelope['result']
                try {
                    result = { ok: true, value: await dispatch(envelope) }
                } catch (error) {
                    const code = error instanceof SkillPackageError ? error.code : 'rpc'
                    result = {
                        ok: false,
                        error: {
                            code,
                            message: error instanceof Error ? error.message : String(error),
                            details: {},
                        },
                    }
                    logCatch(log(), { ...WHERE, fn: `apply.handler.${envelope.method}` }, error, {
                        channel: CHANNEL,
                        code,
                    })
                }
                const body = JSON.stringify({ type: 'server-response', rpcId: envelope.rpcId, result } satisfies ResponseEnvelope)
                s.setHeader('Content-Type', 'application/json; charset=utf-8')
                s.end(body)
            },
        })
        log().debug('技能安装/管理 RPC 已挂载', { where: `${WHERE.file}#apply`, channel: CHANNEL })
    } catch (error) {
        logCatch(log(), WHERE, error, { channel: CHANNEL })
    }
}
