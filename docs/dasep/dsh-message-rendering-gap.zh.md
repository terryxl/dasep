# 消息渲染能力对照与补齐方向

> 目标：把 DSH 原生聊天页面中「模型回复 / 用户消息的文本处理（Markdown、附件、下载、表格、图片）」对齐到 DASEP 聊天窗口。
> 本文为
> **调研结论**
>：列出 DSH 已具备而我们缺失的能力，供后续实现取舍。
> `vendor/deepseek-harness/apps/web/node_modules/@deepseek-ai/dsh-client-ui-*`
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
