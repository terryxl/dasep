/**
 * 全域数映 · **单张表单的显示微调**（列顺序 / 列名），真源仍是那份契约。
 *
 * 背景（用户 2026-11-17 实报「字段显示不全」「要在列表加一个设置按钮微调」）：
 * 列表显示哪些列、列叫什么，来自契约里的 `x-i18n.display.list` + `x-i18n.fields`。录制语料
 * 只能证明「录到的那一页」长什么样 —— 页表头没录到 / 列顺序不合意 / 列名想改，都得有个
 * 人能改的地方。本模块就是那个地方：**改契约本身**（不另存一份 UI 私有配置），
 * 所以离开本页面（op 工具、导出、其它消费者）看到的是同一口径。
 *
 * 写入语义（与「只保留最全的一份正式文件」一致）：
 * - 正式文件只有一个 `contracts/<system>/contract.json`；
 * - 改之前把旧版本按版本号留档到 `history/<版本>.json`（不覆盖、不删除）；
 * - 版本号 / spec_hash / committedAt 一并前移，并同步 DB 行，界面与文件不会对不上；
 * - 列表列的证据标成 `manual`（人改的，不是 DOM 采到的），再生成契约时不会被当成「页面证据」。
 *
 * ⚠️ 只吃 `BusinessSystemStore` + 文件系统，不碰 DSH / cordis（便于 node 冒烟）。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { deriveFromOpenApiDocument, getDefaultLogger, logCatch } from '@dasep-ai/common'
import { recordChange, specDelta } from './contract-history.ts'
import { applySchemaI18n, attachOpOrigins, attachSpecTitles } from './compile.ts'
import { stableSpecHash } from './contract-import.ts'
import { mergeDerivedSpecs, readContractJsonFile } from './reflect-catalog.ts'
import type { BusinessSystemStore } from './schema.ts'
import { pickCurrentCommit } from './schema.ts'

const log = () => getDefaultLogger('dasep.business.forge')
const WHERE = { file: 'dasep-business/backend/src/openapi-forge/view-layout.ts', fn: 'readViewLayout' }

/** 一列：字段名（接口里的 key）+ 显示名（中文 / 用户改过的名字）。 */
export interface ViewColumn {
  field: string
  label: string
}

/** 一张表单当前的显示口径（给「设置」弹窗首屏）。 */
export interface ViewLayoutDto {
  viewId: string
  title: string
  /** 当前列表列（顺序即列表从左到右） */
  columns: ViewColumn[]
  /** 该接口能拿到的字段全集（给「加一列」；已包含 `columns` 里的） */
  available: ViewColumn[]
  /** 出处的证据：dom-table（页面表头）/ api-response（接口字段）/ manual（人改的） */
  evidence: string
  /** 是否在左树 / 全域数映里隐藏（隐藏后只留在「显示设置」里还能找回来） */
  hidden: boolean
  /** 契约版本号 */
  version: string
  contractPath: string
}

/** 解析结果：契约文件 + 文档 + 这张表单的 list op 位置。 */
interface ResolvedTarget {
  rowId: number
  contractPath: string
  doc: Record<string, unknown>
  version: string
  method: string
  path: string
  specId: string
  title: string
  /** 这张表单在契约里涉及的**所有** op（改表单名时全都要改，否则标题会按 op 顺序飘） */
  opTargets: { method: string; path: string }[]
  fieldNames: string[]
  fieldLabels: Record<string, string>
}

const LEADING_ENVELOPE = new Set(['status', 'message', 'data', 'total', 'list'])

/** 契约文件里的裸 spec（兼容「直接存裸 spec」的旧文件）。 */
function specOf(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  const inner = raw.spec
  if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
    const doc = inner as Record<string, unknown>
    if (doc.paths !== undefined) return doc
  }
  return raw.paths !== undefined ? raw : undefined
}

/**
 * 视图 id 的「与系统无关部分」：`openapi:<systemId|connectorId>_<api_…>` → `<api_…>`。
 *
 * ★ 为什么需要（2026-11-17 用户实报「找不到视图 openapi:oas-sys-mwin3zks-27t_api_archive_plant_getlist」）：
 *   左树的 `viewId` 前缀用的是**连接器 id / 实例名**（`oas-sys-mwin3zks-27t`），
 *   而契约编译出的 spec id 前缀用的是**系统 id**（`sys-mwin3zks-27t`）——
 *   两者只差前缀，按整串比对会永远找不到。系统内路径段唯一，所以按尾部比对即可。
 */
function viewTail(id: string): string {
  const hit = /^openapi:\S+?_(api_[\s\S]*)$/.exec(id)
  return hit === null ? id : hit[1]
}

/**
 * 文档级的「隐藏视图」清单（`x-dasep-view-hidden`，存与系统无关的尾部）。
 *
 * 为什么是文档级而不是 per-op：隐藏是**视图**的属性，一张视图可能合了好几个 op；
 * 而尾部与系统无关，跟 `x-dasep-view-order` 一个存法，左树按同一套尾部匹配。
 */
export function viewHiddenList(doc: Record<string, unknown>): string[] {
  const raw = doc['x-dasep-view-hidden']
  return Array.isArray(raw) ? raw.filter((n): n is string => typeof n === 'string' && n !== '') : []
}

/** 某张视图「页面功能按钮」里被隐藏的能力名（文档级 `x-dasep-action-hidden`，键是同款尾部）。 */
export function viewHiddenActions(doc: Record<string, unknown>, tail: string): string[] {
  const map = doc['x-dasep-action-hidden']
  if (map === null || typeof map !== 'object' || Array.isArray(map)) return []
  const list = (map as Record<string, unknown>)[tail]
  return Array.isArray(list) ? list.filter((n): n is string => typeof n === 'string' && n !== '') : []
}

/** 写回「页面功能按钮」的隐藏清单；空数组就整条删掉（不留空壳）。返回写后的清单。 */
function applyActionHidden(
  doc: Record<string, unknown>,
  tail: string,
  next: readonly string[] | undefined,
): string[] {
  if (next === undefined) return viewHiddenActions(doc, tail)
  const rawMap = doc['x-dasep-action-hidden']
  const map =
    rawMap !== null && typeof rawMap === 'object' && !Array.isArray(rawMap)
      ? ({ ...(rawMap as Record<string, unknown>) } as Record<string, unknown>)
      : {}
  const clean = [...new Set(next.map((k) => String(k).trim()).filter((k) => k !== ''))]
  if (clean.length === 0) delete map[tail]
  else map[tail] = clean
  if (Object.keys(map).length === 0) delete doc['x-dasep-action-hidden']
  else doc['x-dasep-action-hidden'] = map
  return clean
}

/** 按 viewId 找回契约里对应的 list op（`viewId` 就是目录里那份 ResourceSpec 的 id）。 */async function resolveTarget(
  store: BusinessSystemStore,
  systemId: string,
  viewId: string,
): Promise<ResolvedTarget> {
  const rows = await store.listOpenApi(systemId)
  // 多次导入会留下多条已提交行（同一份 contract.json）——一律取最新那条，避免读到旧版本号
  const row =
    pickCurrentCommit(
      rows.filter((r) => r.status === 'committed'),
      { requireFile: true, exists: existsSync },
    ) ??
    pickCurrentCommit(rows, { requireFile: true, exists: existsSync })
  if (row === undefined) throw new Error(`系统 ${systemId} 还没有已提交的契约文件，先去导入契约`)

  const raw = readContractJsonFile(row.committed_path)
  if (raw === undefined) throw new Error(`契约文件读不出来（不存在或不是合法 JSON）：${row.committed_path}`)
  const doc = specOf(raw)
  if (doc === undefined) throw new Error(`契约文件里没有 OpenAPI 文档：${row.committed_path}`)

  // 与目录同一条编译链（derive → 补 origin → 补标题 → 按标题合并），保证 viewId 与左树一致
  const derived = mergeDerivedSpecs(
    attachSpecTitles(doc, attachOpOrigins(doc, deriveFromOpenApiDocument(doc as never, { serverId: systemId }))),
  )
  const tail = viewTail(viewId)
  const rs =
    derived.find((s) => s.id === viewId) ??
    derived.find((s) => s.id.startsWith(`${viewId}~`)) ??
    derived.find((s) => viewTail(s.id) === tail) ??
    derived.find((s) => viewId.endsWith(s.id))
  if (rs === undefined) {
    throw new Error(`契约里找不到视图 ${viewId}（左树可能刚变过，刷新后重试）`)
  }
  const list = (rs.ops as Record<string, { target?: { method?: unknown; path?: unknown } } | undefined>).list
  const method = String(list?.target?.method ?? '')
  const path = String(list?.target?.path ?? '')
  if (method === '' || path === '') throw new Error(`视图 ${viewId} 没有可用的查询接口（list）`)

  const opTargets = Object.values(
    rs.ops as Record<string, { target?: { method?: unknown; path?: unknown } } | undefined>,
  )
    .map((op) => ({
      method: String(op?.target?.method ?? '').toUpperCase(),
      path: String(op?.target?.path ?? ''),
    }))
    .filter((t) => t.method !== '' && t.path !== '')

  return {
    rowId: row.id,
    contractPath: row.committed_path,
    doc,
    version: row.version,
    method: method.toUpperCase(),
    path,
    specId: rs.id,
    title: rs.title,
    opTargets,
    fieldNames: rs.fields.map((f) => f.name),
    fieldLabels: Object.fromEntries(
      rs.fields
        .map((f) => [f.name, String(f.label ?? '')] as const)
        .filter(([, label]) => label !== ''),
    ),
  }
}

/** 取该 op 的 `x-i18n`（可能不存在）。 */
function i18nOf(doc: Record<string, unknown>, path: string, method: string): Record<string, unknown> {
  const paths = doc.paths as Record<string, Record<string, Record<string, unknown> | undefined>> | undefined
  const op = paths?.[path]?.[method.toLowerCase()]
  if (op === undefined || op === null) throw new Error(`契约里没有 ${method} ${path}`)
  const i18n = op['x-i18n']
  return i18n !== null && typeof i18n === 'object' && !Array.isArray(i18n)
    ? { ...(i18n as Record<string, unknown>) }
    : {}
}

/**
 * 按 viewId 反查系统 id（前端只带 viewId 时用）。
 *
 * 视图 id 前缀可能是**系统 id**（`openapi:sys-…_api_…`）也可能是**连接器 / 实例名**
 * （`openapi:oas-sys-…_api_…`）—— 左树用的是后者，所以要按三种前缀都试一遍，
 * 全不中再逐个系统实地解析一次。
 */
export async function systemIdOfView(store: BusinessSystemStore, viewId: string): Promise<string> {
  const systems = await store.listSystems()
  const prefix = viewId.startsWith('openapi:') ? viewId.slice('openapi:'.length) : viewId
  for (const s of systems) {
    for (const known of [s.id, s.instance_name, s.system_code]) {
      if (known !== '' && (prefix === known || prefix.startsWith(`${known}_`))) return s.id
    }
  }
  for (const s of systems) {
    try {
      await resolveTarget(store, s.id, viewId)
      return s.id
    } catch {
      // 这个系统里没有这张视图，继续
    }
  }
  throw new Error(`找不到视图 ${viewId} 所属的业务系统`)
}

/** 读当前显示口径（设置弹窗首屏：现有列 + 可加入的字段）。 */
export async function readViewLayout(
  store: BusinessSystemStore,
  args: { systemId: string; viewId: string },
): Promise<ViewLayoutDto> {
  const target = await resolveTarget(store, args.systemId, args.viewId)
  const i18n = i18nOf(target.doc, target.path, target.method)
  const labels = (i18n.fields ?? {}) as Record<string, unknown>
  const display = (i18n.display ?? {}) as { list?: unknown }
  const evidence = ((i18n.displayEvidence ?? {}) as { list?: unknown }).list
  const names = Array.isArray(display.list)
    ? display.list.filter((n): n is string => typeof n === 'string' && n !== '')
    : []

  const labelOf = (name: string): string => {
    const fromI18n = labels[name]
    if (typeof fromI18n === 'string' && fromI18n !== '') return fromI18n
    return target.fieldLabels[name] ?? ''
  }
  const columns: ViewColumn[] = names
    .filter((name) => target.fieldNames.includes(name))
    .map((name) => ({ field: name, label: labelOf(name) }))
  const available: ViewColumn[] = target.fieldNames
    .filter((name) => !LEADING_ENVELOPE.has(name))
    .map((name) => ({ field: name, label: labelOf(name) }))

  return {
    viewId: target.specId,
    title: target.title,
    columns,
    available,
    evidence: typeof evidence === 'string' && evidence !== '' ? evidence : 'none',
    hidden: viewHiddenList(target.doc).includes(viewTail(target.specId)),
    version: target.version,
    contractPath: target.contractPath,
  }
}

/** 一条「设置页菜单项」：设置页要列出**全部**表单，包括被隐藏的（否则隐藏后再也捞不回来）。 */
export interface ViewEntry {
  viewId: string
  title: string
  hidden: boolean
}

/**
 * 列出该系统的全部表单（含隐藏项），顺序与左树一致（按 `x-dasep-view-order`）。
 *
 * ★ 为什么要单独一个方法：`reflectCatalog` 会把隐藏项剔掉（左树不该显示），
 *   但「显示设置」左菜单必须仍然能看到它们，才有「恢复显示」的入口。
 */
export async function listViewLayouts(
  store: BusinessSystemStore,
  args: { systemId: string },
): Promise<{ views: ViewEntry[] }> {
  const rows = await store.listOpenApi(args.systemId)
  const row =
    rows.find((r) => r.status === 'committed' && r.committed_path !== '' && existsSync(r.committed_path)) ??
    rows.find((r) => r.committed_path !== '' && existsSync(r.committed_path))
  if (row === undefined) throw new Error(`系统 ${args.systemId} 还没有已提交的契约文件，先去导入契约`)

  const raw = readContractJsonFile(row.committed_path)
  if (raw === undefined) throw new Error(`契约文件读不出来（不存在或不是合法 JSON）：${row.committed_path}`)
  const doc = specOf(raw)
  if (doc === undefined) throw new Error(`契约文件里没有 OpenAPI 文档：${row.committed_path}`)

  const specs = mergeDerivedSpecs(
    attachSpecTitles(
      doc,
      attachOpOrigins(doc, deriveFromOpenApiDocument(doc as never, { serverId: args.systemId })),
    ),
  )
  const hidden = new Set(viewHiddenList(doc))
  const orderRaw = doc['x-dasep-view-order']
  const rank = new Map<string, number>()
  if (Array.isArray(orderRaw)) {
    orderRaw.forEach((tail, i) => {
      if (typeof tail === 'string' && tail !== '') rank.set(tail, i)
    })
  }

  const views = specs
    .filter((s) => (s.ops as Record<string, unknown>).list !== undefined)
    .map((s) => ({ viewId: s.id, title: s.title, hidden: hidden.has(viewTail(s.id)) }))
    .sort((a, b) => {
      const ra = rank.get(viewTail(a.viewId))
      const rb = rank.get(viewTail(b.viewId))
      return (ra ?? Number.MAX_SAFE_INTEGER) - (rb ?? Number.MAX_SAFE_INTEGER)
    })
  return { views }
}

/** 新版本号：`v` + 时间戳 base36（与导入侧同风格，短且不撞）。 */function nextVersion(prev: string): string {
  const candidate = `v${Date.now().toString(36)}`
  return candidate === prev ? `${candidate}${Math.floor(Math.random() * 36).toString(36)}` : candidate
}

/**
 * 保存显示口径：列顺序 + 列名写回契约（`x-i18n.display.list` / `x-i18n.fields`），
 * 并把中文名同步到 schema 的 property `title`（这样 `ResourceSpec.fields[].label` 也一致）。
 *
 * 另外两项（用户 2026-11-17 要求「表单名也能改、左菜单能调顺序」）：
 * - `title`：改这张表单的**显示名**，写 `x-i18n.title`（`titleSource:'manual'`），
 *   该 spec 下所有 op 一起改 —— 否则派生出的标题会随 op 顺序变；
 * - `order`：左菜单顺序，写文档级 `x-dasep-view-order`（存**与系统无关的尾部**，
 *   因为左树 id 前缀是连接器名、契约里是系统 id，存整串会错位）。
 *
 * 只接受该接口真实存在的字段；空 `columns` 直接拒（列表不能没有列）。
 */
export async function saveViewLayout(
  store: BusinessSystemStore,
  args: {
    systemId: string
    viewId: string
    columns: readonly ViewColumn[]
    /** 表单显示名（不传 = 不改名） */
    title?: string
    /** 该系统左菜单顺序（viewId 列表，按用户拖好的顺序） */
    order?: readonly string[]
    /** 是否在左树 / 全域数映里隐藏这张视图（true 隐藏、false 显示；不传 = 不改） */
    hidden?: boolean
    /**
     * 这张表单的**页面功能按钮**里要隐藏哪些（`create`/`update`/`delete`）。
     *
     * 不传 = 不改；传空数组 = 全部恢复显示。存文档级 `x-dasep-action-hidden`
     * （键是与前缀无关的视图尾部，值是隐藏的能力名），全域数映据此决定出不出按钮。
     */
    hiddenActions?: readonly string[]
  },
): Promise<{
  ok: true
  version: string
  specHash: string
  columns: ViewColumn[]
  title: string
  hidden: boolean
  hiddenActions: string[]
}> {
  const target = await resolveTarget(store, args.systemId, args.viewId)
  const wanted = args.columns
    .map((c) => ({ field: String(c.field ?? '').trim(), label: String(c.label ?? '').trim() }))
    .filter((c) => c.field !== '')
  // 只改名 / 只排序 / 只隐藏时不必带列（前端「改完立刻保存」就是这么调的）
  const nameOnly =
    wanted.length === 0 &&
    (String(args.title ?? '').trim() !== '' ||
      (args.order?.length ?? 0) > 0 ||
      args.hidden !== undefined ||
      args.hiddenActions !== undefined)
  if (wanted.length === 0 && !nameOnly) throw new Error('至少要保留一列')
  const unknown = wanted.filter((c) => !target.fieldNames.includes(c.field))
  if (unknown.length > 0) {
    throw new Error(`这些字段不在本接口的响应里，不能作为列：${unknown.map((c) => c.field).join('、')}`)
  }

  const raw = readContractJsonFile(target.contractPath)
  if (raw === undefined) throw new Error(`契约文件读不出来（不存在或不是合法 JSON）：${target.contractPath}`)
  const doc = specOf(raw)
  if (doc === undefined) throw new Error(`契约文件里没有 OpenAPI 文档：${target.contractPath}`)
  /** 改动前的文档：用来判断"其实没改"（没改就不写盘、不占版本号、不记变更） */
  const beforeDoc = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>

  const paths = doc.paths as Record<string, Record<string, Record<string, unknown> | undefined>>
  const op = paths[target.path]?.[target.method.toLowerCase()]
  if (op === undefined) throw new Error(`契约里没有 ${target.method} ${target.path}`)

  const i18n = i18nOf(doc, target.path, target.method)
  const prevFields = (i18n.fields ?? {}) as Record<string, unknown>
  const labels: Record<string, string> = {}
  for (const c of wanted) if (c.label !== '') labels[c.field] = c.label

  // ★ 只改名 / 只排序时**不许**碰列（`wanted` 为空会把 display.list 清空）
  if (wanted.length > 0) {
    i18n.fields = { ...prevFields, ...labels }
    i18n.display = { ...((i18n.display ?? {}) as Record<string, unknown>), list: wanted.map((c) => c.field) }
    i18n.displayEvidence = {
      ...((i18n.displayEvidence ?? {}) as Record<string, unknown>),
      list: 'manual',
    }
    op['x-i18n'] = i18n

    // 中文名也要落到 schema property `title`（否则 FieldSpec.label 还是旧的），并按新顺序重排
    const responseSchema = (
      op.responses as Record<string, { content?: { 'application/json'?: { schema?: unknown } } }> | undefined
    )?.['200']?.content?.['application/json']?.schema
    applySchemaI18n(responseSchema, labels, wanted.map((c) => c.field))
  }

  // 表单显示名（用户手改，写进每个 op 的 x-i18n.title）
  const newTitle = String(args.title ?? '').trim()
  if (newTitle !== '') {
    for (const t of target.opTargets) {
      const it = i18nOf(doc, t.path, t.method)
      it.title = newTitle
      it.titleSource = 'manual'
      const opOfSpec = paths[t.path]?.[t.method.toLowerCase()]
      if (opOfSpec !== undefined) opOfSpec['x-i18n'] = it
    }
  }

  // 左菜单顺序（存尾部，前缀无关）
  if (args.order !== undefined && args.order.length > 0) {
    const tails = args.order.map((id) => viewTail(String(id))).filter((t) => t !== '')
    if (tails.length > 0) doc['x-dasep-view-order'] = tails
  }

  // 隐藏 / 显示（存文档级清单，尾部与系统无关；左树与全域数映读同一份）
  const nowHidden = viewHiddenList(doc)
  if (args.hidden !== undefined) {
    const tail = viewTail(target.specId)
    const nextList = args.hidden
      ? nowHidden.includes(tail)
        ? nowHidden
        : [...nowHidden, tail]
      : nowHidden.filter((t) => t !== tail)
    doc['x-dasep-view-hidden'] = nextList
  }
  const hiddenAfter = viewHiddenList(doc).includes(viewTail(target.specId))

  // 页面功能按钮的显隐（`x-dasep-action-hidden`：视图尾部 → 隐藏的能力名）
  const hiddenActionsAfter = applyActionHidden(doc, viewTail(target.specId), args.hiddenActions)

  // 其实没改动：不写盘、不换版本、不记变更（用户 2026-11-18「不修改，不要保存」）
  if (JSON.stringify(beforeDoc) === JSON.stringify(doc)) {
    return {
      ok: true as const,
      version: target.version,
      specHash: stableSpecHash(specOf(raw) ?? doc),
      // 没改动时前端只会用到 version / title / hidden；列原样返回调用方给的（nameOnly 时为空）
      columns: wanted,
      title: newTitle !== '' ? newTitle : target.title,
      hidden: hiddenAfter,
      hiddenActions: hiddenActionsAfter,
    }
  }

  // 换版本 + 写回；变更只追加进 history/changes.json 的「改过的节点」，不留整份副本
  const spec = specOf(raw) ?? doc
  const specHash = stableSpecHash(spec)
  const version = nextVersion(target.version)
  const merged = Array.isArray(raw.mergedVersions)
    ? [...new Set([...(raw.mergedVersions as string[]), target.version, version])]
    : [target.version, version]
  const next = {
    ...raw,
    version,
    specHash,
    committedAt: new Date().toISOString(),
    mergedVersions: merged,
    spec: doc,
  }
  writeFileSync(target.contractPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')

  try {
    recordChange(join(dirname(target.contractPath), 'history'), {
      contract: args.systemId,
      kind: 'viewLayout',
      from: target.version,
      to: version,
      delta: specDelta(beforeDoc, doc),
    })
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'saveViewLayout#history' }, error, { contractId: target.rowId })
  }

  const endpoints = Object.values(doc.paths ?? {}).reduce(
    (n, item) => n + Object.keys((item ?? {}) as Record<string, unknown>).length,
    0,
  )
  try {
    await store.updateCommittedOpenApi(target.rowId, { version, specHash, endpoints })
  } catch (error) {
    logCatch(log(), { ...WHERE, fn: 'saveViewLayout#db' }, error, { contractId: target.rowId })
  }

  log().info('显示口径已写回契约', {
    ...WHERE,
    fn: 'saveViewLayout',
    fields: { systemId: args.systemId, viewId: target.specId, columns: wanted.length, hidden: hiddenAfter, version },
  })
  return {
    ok: true as const,
    version,
    specHash,
    columns: wanted,
    title: newTitle !== '' ? newTitle : target.title,
    hidden: hiddenAfter,
    hiddenActions: hiddenActionsAfter,
  }
}
