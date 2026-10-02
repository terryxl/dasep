/**
 * cordis.yml ↔ 插件 TS 配置声明的**防漂移**测试。
 *
 * ## 为什么需要这道防线
 *
 * 每个插件的配置被声明了**两遍**：
 *  1. `plugins/{layer}/{pluginId}/cordis.yml` 的 `config:` 段 —— type / default / description
 *  2. `plugins/{layer}/{pluginId}/src/index.ts` 的 `export interface <X>Config` —— 给
 *     `apply(ctx, config)` 第二个参数定型
 *
 * 两份都是人手维护、无编译期关联。改了一边忘了另一边，不会有任何报错，只会等到
 * 「配置项改了没生效」或「类型对不上」时才暴露。插件越多漂移越大，所以要在
 * **插件代码尚未开始写**（此刻两份恰好一致）的时刻把基线锁住。
 *
 * 运行时接线（宿主启动时解析 yml → 注册 IPluginConfigSchema）刻意**不在**本轮：
 * 插件代码还没写、宿主 bootstrap 还不存在，现在造一个没人调用的加载器是负债。
 * 本测试只保证「两份声明一致」，不负责产生配置值。
 *
 * ## 为什么不引入 schemastery
 *
 * dasep 已有零依赖且有测试的配置层（`IConfigFieldSchema` / `mergePluginConfig` /
 * `validatePatch`）。schemastery 的用途是「用 schema 校验值」，而这里要校验的是
 * **schema 本身是否与代码一致**，用不上它；引入只会给 dasep-common 加运行时依赖并
 * 重复一份已测逻辑。YAML 解析用 js-yaml（仅 devDependency，且正是 DSH loader 自身
 * 使用的库，语义与将来的真实加载一致）。
 */

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
// js-yaml 5 是纯 ESM 且无 default 导出，只能用具名导入
import { load as loadYaml } from 'js-yaml'
import ts from 'typescript'

const PLUGINS_DIR = 'dasep-plugins'
const LAYERS = readdirSync(PLUGINS_DIR).filter(d => statSync(join(PLUGINS_DIR, d)).isDirectory())

/** yml config 段允许的 type 取值。与 DSH schemastery 的基础标量类型对齐。 */
const YML_TYPES = ['boolean', 'number', 'string', 'array', 'object'] as const
type YmlType = (typeof YML_TYPES)[number]

/**
 * yml type → 允许的 TS 类型文本。
 *
 * 刻意用「一组」而非「一个」：array 对应 `unknown[]` / `string[]` / `Array<T>` 都合理，
 * 硬卡成单一写法只会逼着人写无谓的 as 断言。收敛的是**类型族**，不是具体语法。
 */
const TS_TYPES: Record<YmlType, RegExp> = {
    boolean: /^boolean$/,
    number: /^number$/,
    string: /^string$/,
    array: /^(unknown|any|string|number|boolean)\[\]$|^Array<.*>$/,
    object: /^Record<string,\s*(unknown|any)>$|^object$|^\{$/,
}

/** yml 顶层允许的键。 */
const TOP_KEYS = ['id', 'name', 'description', 'config']

interface Plugin {
    /** 形如 ai-capability/dasep-guardrail */
    rel: string
    dir: string
    ymlPath: string
    srcPath: string
}

/** 枚举全部插件（以含 cordis.yml 的目录为准）。 */
function discoverPlugins(): Plugin[] {
    const out: Plugin[] = []
    for (const layer of LAYERS) {
        for (const id of readdirSync(join(PLUGINS_DIR, layer))) {
            const dir = join(PLUGINS_DIR, layer, id)
            if (!statSync(dir).isDirectory()) continue
            out.push({
                rel: `${layer}/${id}`,
                dir,
                ymlPath: join(dir, 'cordis.yml'),
                srcPath: join(dir, 'src', 'index.ts'),
            })
        }
    }
    return out
}

const PLUGINS = discoverPlugins()

/** yml 的 default 值是否与声明的 type 自洽。 */
function defaultMatchesType(value: unknown, type: YmlType): boolean {
    switch (type) {
        case 'boolean': return typeof value === 'boolean'
        case 'number': return typeof value === 'number' && Number.isFinite(value)
        case 'string': return typeof value === 'string'
        case 'array': return Array.isArray(value)
        case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value)
    }
}

/** 从单个文件提取 `interface <X>Config` 的 { 属性名: 类型文本 }（内联声明形态）。 */
function collectConfigInterfaces(filePath: string): Map<string, string> {
    const sf = ts.createSourceFile(filePath, readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true)
    const props = new Map<string, string>()
    sf.forEachChild(node => {
        if (!ts.isInterfaceDeclaration(node)) return
        if (!ts.isIdentifier(node.name) || !/Config$/.test(node.name.text)) return
        for (const m of node.members) {
            if (!m.name || !ts.isIdentifier(m.name)) continue
            props.set(m.name.text, m.type ? m.type.getText(sf) : '<未标注类型>')
        }
    })
    return props
}

/** 收集 index.ts 里对 `<X>Config` 具名符号的 re-export / import 引用（跟随到契约文件，§3.1.1 拆分形态）。 */
function collectConfigSymbolRefs(srcPath: string): Array<{ name: string; target: string }> {
    const sf = ts.createSourceFile(srcPath, readFileSync(srcPath, 'utf8'), ts.ScriptTarget.Latest, true)
    const refs: Array<{ name: string; target: string }> = []
    sf.forEachChild(node => {
        const withSpec = (spec: string | undefined, name: string): void => {
            if (spec && /Config$/.test(name)) refs.push({ name, target: spec })
        }
        if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
            && node.exportClause && ts.isNamedExports(node.exportClause)) {
            for (const el of node.exportClause.elements) withSpec(node.moduleSpecifier.text, el.name.text)
        }
        if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)
            && node.importClause && node.importClause.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
            for (const el of node.importClause.namedBindings.elements) withSpec(node.moduleSpecifier.text, el.name.text)
        }
    })
    return refs
}

/** 解析相对模块说明符为绝对路径；未带 .ts 后缀自动补。非相对说明符返回 undefined。 */
function resolveTsModule(srcPath: string, spec: string): string | undefined {
    if (!spec.startsWith('./') && !spec.startsWith('../')) return undefined
    const p = join(dirname(srcPath), spec)
    if (existsSync(p)) return p
    if (existsSync(`${p}.ts`)) return `${p}.ts`
    return undefined
}

/** 契约文件里 `type <name> = Record<string, unknown>`（自由形态配置）判定。 */
function isFreeFormAlias(filePath: string, name: string): boolean {
    const sf = ts.createSourceFile(filePath, readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true)
    let free = false
    sf.forEachChild(node => {
        if (!ts.isTypeAliasDeclaration(node) || !ts.isIdentifier(node.name) || node.name.text !== name) return
        free = (node.type && TS_TYPES.object.test(node.type.getText(sf))) || false
    })
    return free
}

/**
 * 从 src/index.ts 提取插件配置形态：
 *  - 内联 `export interface <X>Config`（骨架插件，契约仍内联在 index）；
 *  - 或跟随 re-export / import 到 `sections/config.ts` 的契约接口（§3.1.1 拆分形态）；
 *  - 契约是 `Record<string, unknown>` 类型别名（自由形态，如 ProviderConfig）时 freeForm=true——
 *    TS 侧不枚举键，键级防漂移由 provider 级接口承担，键集比对跳过。
 */
function readTsConfigShape(srcPath: string): { props: Map<string, string>; freeForm: boolean } {
    const props = collectConfigInterfaces(srcPath)
    if (props.size > 0) return { props, freeForm: false }

    let freeForm = false
    for (const ref of collectConfigSymbolRefs(srcPath)) {
        const target = resolveTsModule(srcPath, ref.target)
        if (!target) continue
        const targetProps = collectConfigInterfaces(target)
        if (targetProps.size > 0) {
            for (const [k, v] of targetProps) props.set(k, v)
            return { props, freeForm: false }
        }
        if (isFreeFormAlias(target, ref.name)) freeForm = true
    }
    return { props, freeForm }
}

/** 从 src/index.ts 提取 `export const name = '...'`。 */
function readTsExportedName(srcPath: string): string | undefined {
    const sf = ts.createSourceFile(srcPath, readFileSync(srcPath, 'utf8'), ts.ScriptTarget.Latest, true)
    let found: string | undefined
    sf.forEachChild(node => {
        if (!ts.isVariableStatement(node)) return
        for (const d of node.declarationList.declarations) {
            if (ts.isIdentifier(d.name) && d.name.text === 'name' && d.initializer && ts.isStringLiteral(d.initializer)) {
                found = d.initializer.text
            }
        }
    })
    return found
}

describe('cordis.yml ↔ TS 配置声明一致性', () => {
    it('插件目录与 cordis.yml 一一对应（新增插件不得漏写 cordis.yml）', () => {
        const missing = PLUGINS.filter(p => !existsSync(p.ymlPath)).map(p => p.rel)
        assert.deepEqual(missing, [], `以下插件缺少 cordis.yml：${missing.join(', ')}`)
        assert.ok(PLUGINS.length > 0, '应至少发现一个插件')
    })

    for (const p of PLUGINS) {
        describe(p.rel, () => {
            // 先把解析放在最外层：坏文件在这里就报出来，不会伪装成后续的比对失败
            const ymlRaw = readFileSync(p.ymlPath, 'utf8')
            let doc: Record<string, any> | undefined
            let parseErr: string | undefined
            try {
                doc = loadYaml(ymlRaw) as Record<string, any>
            } catch (e) {
                const err = e as { mark?: { line: number }; reason?: string; message: string }
                parseErr = `第 ${(err.mark?.line ?? 0) + 1} 行: ${err.reason ?? err.message}`
            }

            it('cordis.yml 是合法 YAML', () => {
                assert.equal(parseErr, undefined,
                    `${p.rel}/cordis.yml YAML 解析失败 —— ${parseErr}\n` +
                    `提示：值内含英文双引号时必须整体加引号或改用「」，否则引号提前闭合会导致整行不可解析。`)
            })

            it('cordis.yml 顶层键合法且 id 与 TS 导出的 name 一致', () => {
                if (!doc) return
                assert.ok(doc && typeof doc === 'object' && !Array.isArray(doc), 'cordis.yml 顶层应为映射')
                for (const k of Object.keys(doc!)) {
                    assert.ok(TOP_KEYS.includes(k), `${p.rel}: 出现未知顶层键 "${k}"，允许的：${TOP_KEYS.join('/')}`)
                }
                assert.equal(typeof doc!.id, 'string', `${p.rel}: id 必须是字符串`)
                assert.equal(doc!.id, readTsExportedName(p.srcPath),
                    `${p.rel}: cordis.yml 的 id="${doc!.id}" 与 src/index.ts 的 export const name 不一致`)
            })

            it('config 段每项的 type 合法且 default 与 type 自洽', () => {
                if (!doc) return
                const cfg = doc!.config
                if (cfg === undefined) return   // 无配置项的插件合法
                assert.ok(cfg && typeof cfg === 'object' && !Array.isArray(cfg),
                    `${p.rel}: config 段应为映射`)

                for (const [key, raw] of Object.entries<any>(cfg)) {
                    const where = `${p.rel}: config.${key}`
                    assert.ok(raw && typeof raw === 'object' && !Array.isArray(raw),
                        `${where} 应为 {type, default, description} 映射`)

                    const type = raw.type as YmlType
                    assert.ok(YML_TYPES.includes(type),
                        `${where}.type="${type}" 非法，允许的：${YML_TYPES.join('/')}`)

                    assert.ok('default' in raw, `${where} 缺少 default —— ` +
                        `默认值是配置声明的一部分，缺了就无法在无覆盖文件时给出确定行为`)

                    assert.ok(defaultMatchesType(raw.default, type),
                        `${where}.default=${JSON.stringify(raw.default)} 与声明的 type="${type}" 不符`)

                    assert.equal(typeof raw.description, 'string',
                        `${where}.description 必须是字符串（供 UI 表单投影与文档使用）`)
                }
            })

            it('config key 集合与 TS interface 完全一致（无遗漏、无多余）', () => {
                if (!doc) return
                const ymlKeys = new Set(Object.keys(doc!.config ?? {}))
                const { props, freeForm } = readTsConfigShape(p.srcPath)

                assert.ok(props.size > 0 || freeForm,
                    `${p.rel}/src/index.ts 缺少 export interface <X>Config（或 ` +
                    `sections/config.ts 的 <X>Config 契约 / Record<string, unknown> 自由形态）—— ` +
                    `没有它 apply() 的 config 参数无类型，且本测试无法比对`)
                if (freeForm) return   // 自由形态配置：TS 侧不枚举键，键级防漂移由 provider 级接口承担

                const tsKeys = new Set(props.keys())
                const onlyYml = [...ymlKeys].filter(k => !tsKeys.has(k))
                const onlyTs = [...tsKeys].filter(k => !ymlKeys.has(k))

                assert.deepEqual(onlyYml, [],
                    `${p.rel}: cordis.yml 有、TS interface 没有：${onlyYml.join(', ')}`)
                assert.deepEqual(onlyTs, [],
                    `${p.rel}: TS interface 有、cordis.yml 没有：${onlyTs.join(', ')}`)
            })

            it('同名配置项的 yml type 与 TS 类型同族', () => {
                if (!doc) return
                const { props } = readTsConfigShape(p.srcPath)
                for (const [key, raw] of Object.entries<any>(doc!.config ?? {})) {
                    const type = raw.type as YmlType
                    const tsText = props.get(key)
                    if (!tsText) continue   // key 集合差异已由上一条断言报出
                    assert.match(tsText, TS_TYPES[type],
                        `${p.rel}: config.${key} 声明 type="${type}"，但 TS 里是 "${tsText}"`)
                }
            })
        })
    }
})
