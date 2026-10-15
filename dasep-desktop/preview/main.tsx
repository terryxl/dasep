/**
 * 独立预览入口（一个包两种页面，按 hash 选）。
 *
 *   （无 hash）/ #/schema → `SchemaPreview`（渲染层三视图）
 *   #/reflect            → 「全域数映」页面（三级树 + 业务表单列表页）
 *
 * 只挂页面本身（不挂整个 App、不连 DSH）—— 用于把渲染层与全域数映单独打成
 * 一个可离线打开的页面，无需启动 dev-all / Tauri 壳。
 *
 *   node .workbuddy/build-schema-preview.mjs   → 产出 .workbuddy/schema-preview.html
 */

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import SchemaPreview from '../src/pages/schema-preview/SchemaPreview.tsx'
import Reflect from '../src/pages/reflect/Reflect.tsx'
import '../src/styles/variables.scss'
import '../src/styles/base.scss'

/** 全域数映页面依赖 shell 的 `.main` 提供高度，预览里补一个 100vh 的壳。 */
function PreviewSwitch() {
  // 离线产物可以注入 `__dasepPreviewRoute` 把默认页钉死（reflect-preview.html 就靠它）；
  // 否则按 hash 选：无 hash / #/schema → SchemaPreview， #/reflect → 全域数映。
  const forced = (window as Window & { __dasepPreviewRoute?: string }).__dasepPreviewRoute
  const which = forced ?? window.location.hash.replace(/^#\/?/, '')
  if (which === 'reflect') {
    return (
      <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
        <Reflect />
      </div>
    )
  }
  return <SchemaPreview />
}

const host = document.getElementById('root')
if (host) {
  createRoot(host).render(
    <StrictMode>
      <PreviewSwitch />
    </StrictMode>,
  )
}
