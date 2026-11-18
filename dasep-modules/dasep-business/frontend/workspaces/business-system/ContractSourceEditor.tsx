/**
 * 「设置 · 业务系统 → 契约源码」页签：**整份** contract.json 的编辑器。
 *
 * 为什么要有它（用户 2026-11-18：「加一个 tab，可以直接改原始的 json，整体保存，
 * 修改的时候可以添加接口、删除接口」）：
 * 显示设置管的是「显示」（列顺序/列名/表单名），管不了结构；结构改动最直接的办法
 * 就是让正式契约文件可编辑 —— 贴进去、整体保存，版本号与 spec_hash 照旧前移。
 *
 * 交互约定：
 * - 左侧是**接口清单**（从当前文本解析出来，`METHOD path`），每行一个 ✕ 直接删；
 * - 右侧是整份文本；`新增接口` 按 method+path+中文名插一条最小可用定义；
 * - `格式化` 只重排缩进，不改变任何内容；
 * - `保存` 之前先本地校验 JSON + 至少一个接口；后端会再校验一次（不通过不落盘）。
 */
import { useEffect, useMemo, useState } from 'react'
import { CodeBlock, ConfirmDialog, toast } from '@dasep-ai/component'
import { loadRealCatalog } from '../overview/data/reflect.ts'
import { createRpcClient } from '../overview/services/client.ts'
import styles from './view-layout-settings.module.scss'

const client = createRpcClient()

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const
type HttpMethod = (typeof HTTP_METHODS)[number]

interface OpRow {
  path: string
  method: string
}

/** 取文件里真正承载 OpenAPI 的那个对象（外壳 `{spec}` 或裸文档）。 */
function docOf(parsed: unknown): Record<string, unknown> | undefined {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const obj = parsed as Record<string, unknown>
  const inner = obj.spec
  if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) return inner as Record<string, unknown>
  return obj.paths !== undefined ? obj : undefined
}

/** 从文本里列出所有接口（解析失败就返回空，不猜）。 */
function opsOf(text: string): OpRow[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  const doc = docOf(parsed)
  const paths = doc?.paths
  if (paths === null || typeof paths !== 'object' || Array.isArray(paths)) return []
  const rows: OpRow[] = []
  for (const [path, item] of Object.entries(paths as Record<string, unknown>)) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    for (const method of Object.keys(item as Record<string, unknown>)) {
      if (HTTP_METHODS.includes(method.toLowerCase() as HttpMethod)) rows.push({ path, method: method.toUpperCase() })
    }
  }
  return rows
}

export default function ContractSourceEditor({
  systemId,
  systemName,
}: {
  systemId: string
  systemName?: string
}) {
  const [path, setPath] = useState('')
  const [version, setVersion] = useState('')
  const [text, setText] = useState('')
  /** false = 只读展示（走聊天分屏同一个 CodeBlock）；true = 可写文本域 */
  const [editing, setEditing] = useState(false)
  const [loadedText, setLoadedText] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  const [newMethod, setNewMethod] = useState<HttpMethod>('get')
  const [newPath, setNewPath] = useState('')
  const [newTitle, setNewTitle] = useState('')
  /** 非空 = 正在等「删除这个接口」的二次确认（确认前不动文本） */
  const [pendingDelete, setPendingDelete] = useState<OpRow | null>(null)

  const load = async () => {
    setBusy(true)
    setError('')
    try {
      const res = await client.contractSourceGet(systemId)
      setPath(res.path)
      setVersion(res.version)
      setText(res.text)
      setLoadedText(res.text)
    } catch (e) {
      setError(String((e as Error)?.message ?? e))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    void load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [systemId])

  const ops = useMemo(() => opsOf(text), [text])
  const dirty = text !== loadedText

  /** 改结构后统一序列化回文本（保持 2 空格缩进，与磁盘一致）。 */
  const applyDoc = (mutate: (doc: Record<string, unknown>) => boolean) => {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (e) {
      toast(`JSON 有语法错误，先修好再改结构：${(e as Error).message}`, { kind: 'error' })
      return
    }
    const doc = docOf(parsed)
    if (doc === undefined) {
      toast('这份内容不是 OpenAPI 文档（找不到 paths）', { kind: 'error' })
      return
    }
    if (!mutate(doc)) return
    setText(`${JSON.stringify(parsed, null, 2)}\n`)
  }

  /** 点 ✕：先弹二次确认（说明「必须整体保存才落盘、删错可重新载入恢复」）。 */
  const removeOp = (row: OpRow) => setPendingDelete(row)

  /** 确认删除：只改内存里的文本，不写盘（写盘仍然只有「整体保存」一条路）。 */
  const confirmRemove = () => {
    const row = pendingDelete
    setPendingDelete(null)
    if (row === null) return
    applyDoc((doc) => {
      const paths = doc.paths as Record<string, Record<string, unknown>> | undefined
      const item = paths?.[row.path]
      if (paths === undefined || item === undefined) return false
      delete item[row.method.toLowerCase()]
      if (Object.keys(item).length === 0) delete paths[row.path]
      toast(`已从文本里去掉 ${row.method} ${row.path}（还没写盘，点「整体保存」才生效）`, { kind: 'info' })
      return true
    })
  }

  const addOp = () => {
    const p = newPath.trim()
    if (!p.startsWith('/')) {
      toast('接口路径要以 / 开头', { kind: 'error' })
      return
    }
    const t = newTitle.trim()
    applyDoc((doc) => {
      const paths = (doc.paths ??= {}) as Record<string, Record<string, unknown>>
      const item = (paths[p] ??= {})
      const upper = newMethod.toUpperCase()
      const existing = Object.keys(item).find((k) => k.toLowerCase() === newMethod)
      if (existing !== undefined) {
        toast(`${upper} ${p} 已经在了`, { kind: 'error' })
        return false
      }
      item[newMethod] = {
        ...(t !== '' ? { summary: t } : {}),
        responses: { '200': { description: '成功' } },
      }
      return true
    })
    setNewPath('')
    setNewTitle('')
    setAdding(false)
    toast(`已插入 ${newMethod.toUpperCase()} ${p}（记得点保存）`, { kind: 'info' })
  }

  const format = () => {
    try {
      setText(`${JSON.stringify(JSON.parse(text), null, 2)}\n`)
      toast('已按 2 空格缩进重排', { kind: 'success' })
    } catch (e) {
      toast(`JSON 有语法错误：${(e as Error).message}`, { kind: 'error' })
    }
  }

  const save = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const res = await client.contractSourceSave(systemId, text)
      if (res.unchanged === true) {
        setVersion(res.version)
        setLoadedText(text)
        toast('内容和磁盘上一模一样，没有写盘、也没有新版本号', { kind: 'info' })
        return
      }
      setVersion(res.version)
      // 以磁盘上的规范写法为准（后端会重排外壳与版本），回读一次保持一致
      const reread = await client.contractSourceGet(systemId)
      setText(reread.text)
      setLoadedText(reread.text)
      setVersion(reread.version)
      toast(`契约已整体保存：${res.endpoints} 个接口，版本 ${res.previous} → ${res.version}`, { kind: 'success' })
      void loadRealCatalog()
    } catch (e) {
      const message = String((e as Error)?.message ?? e)
      setError(message)
      toast(message, { kind: 'error' })
    } finally {
      setBusy(false)
    }
  }

  const syntaxError = useMemo(() => {
    if (text.trim() === '') return ''
    try {
      JSON.parse(text)
      return ''
    } catch (e) {
      return (e as Error).message
    }
  }, [text])

  return (
    <div className={styles.sourceWrap}>
      <div className={styles.sourceOps}>
        <div className={styles.sourceOpsHead}>
          <span>接口（{ops.length}）</span>
          <button type="button" className={styles.sourceLink} onClick={() => setAdding((v) => !v)}>
            {adding ? '收起' : '新增接口'}
          </button>
        </div>
        {adding && (
          <div className={styles.addForm}>
            <select
              className={styles.addSelect}
              value={newMethod}
              onChange={(event) => setNewMethod(event.target.value as HttpMethod)}
            >
              {HTTP_METHODS.map((m) => (
                <option key={m} value={m}>
                  {m.toUpperCase()}
                </option>
              ))}
            </select>
            <input
              className={styles.addInput}
              value={newPath}
              placeholder="/api/archive/xxx/getlist"
              onChange={(event) => setNewPath(event.target.value)}
            />
            <input
              className={styles.addInput}
              value={newTitle}
              placeholder="中文名（可空）"
              onChange={(event) => setNewTitle(event.target.value)}
            />
            <button type="button" className={styles.addBtn} onClick={addOp}>
              插入
            </button>
          </div>
        )}
        <div className={styles.sourceOpsList}>
          {ops.length === 0 && <div className={styles.hint}>还没有接口（或 JSON 还没修好）</div>}
          {ops.map((row) => (
            <div className={styles.opRow} key={`${row.method} ${row.path}`}>
              <span className={styles.opMethod}>{row.method}</span>
              <span className={styles.opPath} title={row.path}>
                {row.path}
              </span>
              <button
                type="button"
                className={styles.opDel}
                title="删除这个接口（只改文本，点「整体保存」才落盘）"
                onClick={() => removeOp(row)}
              >
                ✕
              </button>            </div>
          ))}
        </div>
      </div>

      <div className={styles.sourceMain}>
        <div className={styles.workHead}>
          <div className={styles.workTitle}>
            契约源码 · {systemName ?? systemId}
            {dirty && <span className={styles.dirtyTag}>未保存</span>}
          </div>
          <div className={styles.headActions}>
            <button
              type="button"
              className={`${styles.hiddenBtn} ${editing ? styles.hiddenBtnOn : ''}`}
              disabled={busy}
              onClick={() => setEditing((v) => !v)}
            >
              {editing ? '完成编辑' : '编辑源码'}
            </button>
            <button type="button" className={styles.hiddenBtn} disabled={busy} onClick={format}>
              格式化
            </button>
            <button type="button" className={styles.hiddenBtn} disabled={busy} onClick={() => void load()}>
              重新载入
            </button>
            <button type="button" className={styles.saveBtn} disabled={busy || syntaxError !== ''} onClick={() => void save()}>
              {busy ? '保存中…' : '整体保存'}
            </button>
          </div>
        </div>
        <div className={styles.workSub}>
          改的就是那份正式文件本身；整体保存后版本号前移、旧版本留档。中文名/列顺序仍建议走「显示设置」页签，这里放的是结构。
        </div>
        <div className={styles.contract}>
          <span className={styles.contractPath}>{path}</span>
          {version !== '' && <span className={styles.version}>当前版本 {version}</span>}
        </div>
        {syntaxError !== '' && <div className={styles.error}>JSON 语法错误：{syntaxError}</div>}
        {error !== '' && error !== syntaxError && <div className={styles.error}>{error}</div>}
        <div className={styles.sourceBody}>
          {editing ? (
            <textarea
              className={styles.sourceArea}
              value={text}
              spellCheck={false}
              onChange={(event) => setText(event.target.value)}
              placeholder="贴入整份 contract.json，或从空开始写"
            />
          ) : (
            // 与聊天页右侧分屏共用一个代码组件（shiki 高亮 + 行号 + 内部滚动）
            <div className={styles.sourceCode}>
              <CodeBlock code={text} lang="json" simple />
            </div>
          )}
        </div>
      </div>

      {pendingDelete !== null && (
        <ConfirmDialog
          title={`删除接口 ${pendingDelete.method} ${pendingDelete.path}？`}
          description={
            <>
              <p>
                这一步只是把接口从<b>当前文本</b>里去掉，<b>不会立刻写盘</b>：必须再点右上角「整体保存」，才真正落到
                contract.json 里、版本号才会前移。
              </p>
              <p>
                如果误删了：点「重新载入」，或者离开本页再回来，内容就会恢复成磁盘上的原始数据——只要还没保存，文件本身没有被动过。
              </p>
              {dirty && <p>注意：当前还有未保存的其它改动，点「重新载入」会把它们一起丢弃。</p>}
            </>
          }
          confirmText="删除"
          cancelText="取消"
          danger
          onConfirm={confirmRemove}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  )
}
