# dasep-doc-pipeline

> **解析 / OCR / 切片 / Embedding**
>
> - 职责分层：L3 AI 能力　目录 `dasep-plugins/ai-capability/`
> - 架构依据：[plugin.zh.md](../../../docs/dasep/plugin.zh.md) §2.6 第 17 行、§4 第 17 项、§6 依赖图

## 职责

纯产出层：把任意文档变成"切片 + 向量 + 全文索引 + 溯源元数据"四件套，不关心存哪

## 功能清单

- 多格式解析：PDF / Word / Excel / PPT / 图片 / Markdown / HTML / TXT
- 版式与表格还原：表格结构、合并单元格、多栏排版、页眉页脚剔除
- 本地 OCR：票据 / 表单 / 扫描件 / 合同 → 结构化字段提取
- 语义清洗：断词连字符、编码修复、页码噪声
- 文本切片：按语义边界分块，保留溯源元数据（文件、页码、坐标、章节）
- 本地 Embedding：本机算力生成向量，原始文档永不上传（L-3）
- ★ 全文/BM25 索引：与向量同源产出，供 1.9.1 的 L2 关键词降级使用
- 输出契约：切片 + 向量 + 全文索引 + 溯源元数据 四件套
- 临时文件治理：中间产物落 temp/，用后即清（dasep-janitor 兜底）
- 作为工具暴露：Agent 直调仅暴露 extractFields / ocr 等提取类子能力；全套切片 / 向量 / 索引产出只经 knowledge-ingest 编排落库

## 数据所有权

无（不落库）

## 依赖

硬依赖：dasep-model-router（Embedding）

> 跨插件通信只经服务与事件，禁止 import 兄弟插件（§3.2 R2）；所有 dasep 服务一律可选，读取时判空并降级（§3.2 R4）。

## 明确不做

- 不管知识库生命周期（→ knowledge-ingest）
- 不做检索（→ rag-bridge）
- 不落库（落库由 ingest 统一编排，见 2.3）
- 不把原始文件传出内网

## 配置

见 [cordis.yml](./cordis.yml)，所有配置项均带类型、默认值与说明。
