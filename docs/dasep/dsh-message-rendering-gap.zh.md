# DSH 消息渲染能力 vs DASEP 差距清单

> 目标：把 DSH 原生聊天页面中「模型回复 / 用户消息的文本处理（Markdown、附件、下载、表格、图片）」对齐到 DASEP 聊天窗口。
> 本文为
>
> **调研结论**
>
> ：列出 DSH 已具备而我们缺失的能力，供后续实现取舍。
> 调研对象：
>
> `vendor/deepseek-harness/apps/web/node_modules/@deepseek-ai/dsh-client-ui-*`
>
> （DSH 桌面 / 网页聊天 UI 源码）。



***

## 一、DSH 具备、我们缺失的能力（缺失清单）

### 1. Markdown 渲染（最大缺口）



* **DSH**：`dsh-client-ui-primitives/src/markdown/` 下的 `MarkdownText.tsx` —— 自研 **mdast 管线**的完整 GFM 渲染器（非 react-markdown）。


  * `parse.ts` GFM 解析、`render.tsx` mdast→React 渲染、`incremental.ts` 流式增量解析。

  * **流式优化**：消息流式输出时，已完成块冻结为缓存 React 元素，只重解析尾部 chunk（`StreamingRenderer` 用 `frozenElements` 缓存 + 源 offset key，React reconcile 不重挂）。

  * **KaTeX 数学**：`katex.tsx` 渲染 TeX；流式中 TeX 保持字面直到收尾（避免公式闪烁报错）。

  * **安全**：raw HTML 渲染为字面文本（不入 DOM）、URL 协议白名单（http/https/mailto）、KaTeX 无信任命令、引用 / 脚注（`renderFootnoteSection`）。

* **我们**：`dasep-desktop/src/components/chat/ChatHistory.tsx` 的 `renderText` **只有&#x20;**`text.split("\n")`**&#x20;拆成&#x20;**`<span>`，无任何 Markdown、无标题 / 加粗 / 列表 / 链接 / 表格 / 引用。

* **结论**：渲染层从零开始，是本次工作主体。

### 2. 代码块（CodeBlock / CodeToolbar）



* **DSH**：`markdown/CodeBlock.tsx`


  * **shiki 语法高亮**（语言 grammar 懒加载，`code-highlighting.ts`；未知语言回退纯文本）。

  * **流式增量高亮**（`StreamingHighlightSession` 只对追加行重 tokenize，行组缓存保持 DOM 稳定）。

  * 可选**行号**（`lineNumbers`，复制不带行号）。

  * 头部**语言标签 + 复制按钮 + 换行 / 不换行切换**（`CodeToolbar`），复制带 `copied` 确认态（1s 恢复）。

* **我们**：无。代码块原样显示为纯文本。

### 3. 图片（ImagePreview / ImageLightbox）



* **DSH**：`ImagePreview.tsx`（Markdown 图片链接的被动预览）


  * `loading="lazy"`、`decoding="async"`、`referrerPolicy="no-referrer"`。

  * **loading /ready/failed 三态**（加载中图标、失败文案），`onLoad/onError` 驱动。

  * `ImageLightbox`：点击放大。

  * 本地路径图片：`pathImages` vocabulary 把本地路径改写为可显示 URL（`render.tsx#vocabularyImageUrl`，支持 http/https/blob/data/`dsh-app://app/api/file`）；协议白名单。

* **我们**：无。`![alt](url)` 原样文本。

### 4. 附件 / 产物（下载 / 打开）



* **DSH**：`dsh-client-ui-deliverables/src/client/PresentedFileCard.tsx`


  * **文件类型图标**（`FileTypeIcon` 按扩展名）。

  * 文件名 + 描述 / 状态（`opened` / `reveal` / `error` / `nativeUnavailable` 等阶段文案，成功有高亮动画）。

  * **点击卡片预览打开**（`onPreview`），`title` 显示解析后的工作区绝对路径。

  * 原生动作（打开 / 下载 / 定位）经 Session 事件坐标授权（`file-actions.ts` 的 slots `deliverables.file.actions`）。

* **我们**：消息模型无附件字段，无卡片、无下载 / 打开。

### 5. 其它块类型



* **DSH**（GFM 全量 + 扩展）：


  * 表格、任务列表、删除线、自动链接、脚注 / 定义、引用块、有序 / 无序列表、嵌套列表。

  * **DiffBlock / FileDiff**：代码差异渲染；**JsonTree**：JSON 树形展示。

  * **链接分类图标**（`LinkIcon.tsx` 的 `classifyLinkPath`）：区分外部链接 / 本地文件 / 代码片段。

  * **本地文件链接**：`openFile`（含 `#L24` / `#L24-L30` 行号定位）；内联代码中的文件引用（`fileMentions`）。

* **我们**：无。

### 6. 消息模型（数据层）



* **DSH**：消息 `content` 为 `ContentBlock[]`，含 `text` / `reasoning` / `image` / `attachment` / `file` 等多种块类型。

* **我们**：`useChatSession.ts` 的 `ChatMessage` 只有 `{ id, role, text, reasoning, at }`；`textOfContent` 只取 `text` 块 `join('\n')`，**丢弃 image/attachment/file 等块**。

* **结论**：需扩展消息契约以承载附件 / 图片块。



***

## 二、我们已有的（保留项）



* 思考过程（reasoning）折叠展示（`details.thinking`，✦ 图标 + 灰斜体）。

* 消息级操作按钮（标签 / 收藏 / 模型上下文 / 摘要 / 复制 / 删除 / 更多）—— 渲染外衣，与内容渲染解耦。

* 流式消息按 text 增量拼接（DSH 的块冻结优化我们未做，纯文本无性能压力）。



***

## 三、实现建议（优先级）



1. **P0 Markdown 渲染器**：引入自研轻量 GFM 渲染（或复用现成 mdast 管线，但需支持流式冻结）。至少支持：标题 / 加粗 / 斜体 / 列表 / 链接 / 引用 / 代码块 / 表格 / 图片 / 删除线。

2. **P0 代码块**：语法高亮 + 语言标签 + 复制 + 行号（流式时增量）。

3. **P1 图片**：Markdown 图片懒加载 + loading/failed 态 + 点击放大。

4. **P1 附件 / 产物卡片**：扩展消息模型增加 `attachment/image/file` 块，渲染文件卡片（图标 + 文件名 + 打开 / 下载）。

5. **P1 本地文件链接**：工作区内链接 → 打开文件（含行定位）。

6. **P2**：表格 / 任务列表 / 数学（KaTeX）/diff/ JSON 树。

7. **安全基线**：raw HTML 不入 DOM、URL 协议白名单（http/https/mailto）。



***

## 四、关键源码参考（DSH）



* Markdown 入口：`.../dsh-client-ui-primitives/src/markdown/MarkdownText.tsx`

* 渲染器：`.../markdown/render.tsx`（块映射、安全、图片 / 链接白名单）

* 代码块：`.../markdown/CodeBlock.tsx` + `.../CodeToolbar.tsx`

* 图片：`.../ImagePreview.tsx` + `.../ImageLightbox.tsx`

* 附件 / 产物：`.../dsh-client-ui-deliverables/src/client/PresentedFileCard.tsx` + `file-actions.ts`

***

## 五、实现进度

### 已完成（P0 主体 + P1 图片）

落地位置：`dasep-desktop/src/components/chat/markdown/`

* `MarkdownText.tsx` —— 自研轻量 GFM 渲染器：标题 / 段落 / 有序无序列表 / 引用 / 代码块(fence) / 表格 / 分割线 / 行内(粗体 / 斜体 / 删除线 / 行内代码 / 链接 / 图片)，`useMemo` 缓存、协议白名单(仅 http/https)、raw HTML 不入 DOM。
* `CodeBlock.tsx` —— 语言标签 + 复制(带确认态) + 行号开关 + 换行切换 + 基础着色(字符串 / 注释 / 关键字 / 数字 / 函数)。
* `ImageBlock.tsx` —— 懒加载 + loading/failed 三态 + 点击放大 lightbox。
* `markdown.module.scss` —— 深色主题样式。
* `ChatHistory.tsx`：`renderText` 由纯文本拆行改为 `MarkdownText`（消息正文与思考正文均启用）。

验证：`tsc --noEmit`（exit 0）+ `vite build`（built in 7.73s，exit 0）；顺带清理 `Chat.tsx` 未使用的 `ICONS` import。

### 已完成（P2 增量：附件 / 本地文件链接）

* `FileTypeIcon.tsx` —— 文件类型图标（按扩展名着色：图片 / 代码 / PDF / 文档 / 表格 / 压缩 / 通用）。
* `FileLink.tsx` —— **本地文件链接**：识别 markdown 里的本地/相对路径链接，按当前工作空间 cwd resolve 为绝对路径，点击 `session/openWorkspacePath` 用默认应用打开 / 预览（含日志）。
* `AttachmentCard.tsx` —— **附件 / 产物卡片（展示层）**：渲染消息 content 的 `file` / `image` 块为文件卡片（图标 + 名 + 大小 + 类型）。
* 消息模型扩展：`useChatSession.ts` 的 `ChatMessage` / `Entry` 新增 `attachments: MessageAttachment[]`；`attachmentsOfContent` 提取 file/image 块；`flush` 统一 `toMessage` 带附件。
* `MarkdownText.tsx`：链接分类——外链(http/https/mailto)新窗口，本地路径 → `FileLink`。
* `ChatHistory.tsx`：user 与 assistant 气泡下方渲染 `AttachmentCard`。

验证：`tsc --noEmit`（exit 0）+ `vite build`（built in 7.49s，exit 0）。

> 说明：DSH 附件块 `{type:'file'|'image', attachment:{attachmentId,name,bytes,...}}` 的 `attachmentId` 是附件存储引用键，渲染侧不直接用、无真实路径；取真实文件 / 预览 / 下载需后端 resolve DSH 附件（turn 级 deliverables 的 `file.path`），**本轮未接**，附件卡片暂为展示层。

### 已完成（P2 剩余：任务列表 / 数学 / diff / JSON 树）

* `MathBlock.tsx` —— KaTeX 数学渲染（`$$` 块级 + `$` 行内；解析失败三级降级）。新增 `katex@^0.19.0` 依赖（自带类型）。
* 任务列表 —— 列表项 `- [ ]` / `- [x]` 渲染只读 checkbox。
* diff —— ````diff ` 代码块行首着色（`+` 绿 / `-` 红 / `@@` 高亮），复用 CodeBlock。
* `JsonTree.tsx` —— ````json ` 可解析代码块渲染为可折叠 JSON 树（标量着色、深度上限 6）。

验证：`tsc --noEmit`（exit 0）+ `vite build`（built in 8.83s，exit 0）。

> 依赖注意：新增 `katex`（数学排版必需，无自研替代）。安装需 `pnpm add katex --store-dir "E:\.pnpm-store"`——C 盘 pnpm store 无法跨盘硬链接到 E: 项目，且 node_modules/.pnpm 存在损坏链接。

### 已完成（附件真实读取 / 预览）

* 后端 RPC `dasep/fs/readAttachment`：`dasep-common` 加 `DASEP_TOOLS_METHODS.readAttachment` + `ReadAttachmentArgs/Result`；`dasep-core/tools/attachment-read.ts` 把 `sha256:<hex>` 附件引用 resolve 到 `~/.dasep/dsh/attachments/v1/objects/<前2位>/<hex>`，读内容（base64，≤25MB）+ 元数据（size / mtime / mime）；controller 注册；前端 `client.ts` 暴露 `readAttachment`。
* 前端 `AttachmentCard.tsx` 重构为**完整预览组件**（独立）：上=名字；中=按类型预览（图片→dataURL 可点击放大、文本/代码→截断 pre、PDF/其他→图标占位 + 大小）；下=左侧「创建时间：YYYY.MM.DD HH:mm」（取文件 mtime）+ 右侧文件夹图标（悬停 title 显示全路径、点击 `fs/revealPath` 打开所在目录）。

验证：`tsc --noEmit`（exit 0）+ `vite build`（built in 11.34s，exit 0）。**需重启 DSH 进程**加载新 dasep-core dist 后生效。

### 已完成（本地文件链接行定位 + 完整语法高亮）

* **完整语法高亮（shiki）**：新增 `dasep-desktop/src/components/chat/markdown/highlight.ts`——`shiki/core` 同步核心 + `engine/javascript`（JS 正则引擎，无 oniguruma WASM）+ CSS 变量主题（`--shiki-*`，深色配色集中在 `markdown.module.scss` 的 `.codeBlock` 内）。boot 常用语言集（typescript/shellscript/json/python/go/rust/yaml/html/css/sql/markdown/diff/java/cpp/c），TS 一族统一走 typescript grammar（同 DSH）。`CodeBlock.tsx` 接入：逐行 HTML（`dangerouslySetInnerHTML`，内容已转义），未知语言 / shiki 失败 → 纯文本兜底；diff 也走 shiki（失败退行首着色）。**新增依赖** `shiki @shikijs/langs @shikijs/engine-javascript@4.5.0`。
* **本地文件链接行定位**：`FileLink.tsx` 新增 `parseLine` 解析 `#L24` / `#L24-L30`（对齐 DSH `file-link.ts`）；后端新增 RPC `dasep/fs/openFileAtLine`（common 契约 + `dasep-core/tools/open-file-at-line.ts` + controller 注册 + `client.ts` 暴露）：优先 VS Code CLI `code --goto <path>:<line>` 精确定位，未装编辑器则 fallback 默认应用打开（结果 `viaEditor:false` + error 说明无法定位行）。按钮文案按行号显示「跳转 L24」，tip 显示 `path:line`。

> 依赖安装注意：pnpm 跨盘（C 盘 store → E 盘 node_modules）无法硬链接，需在项目 `.npmrc` 固化
> `store-dir=E:\.pnpm-store` + `package-import-method=copy`（本次已写入），安装命令去掉 `--store-dir` 参数即可。

### 待办（P2）

* DSH 式流式冻结优化（现 `useMemo` 全量重渲，纯文本无压力；流式长文本可后续加）。