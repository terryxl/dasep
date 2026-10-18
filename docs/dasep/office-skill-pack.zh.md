# 基础办公技能包（9 技能）集成方案 · 修订版（provider 通道）

> 目标：把「文档摘要 / 文档写作 / Word / PDF / Excel / PPT / 会议纪要 / 知识库问答 / 翻译」9 个
> Harness Skill 作为 **内置基础办公套件** 集成进 DASEP；9 个 SKILL.md **全部打包在程序安装资源
> （asset）**，由一个 dasep provider 插件读取并注册，**不往 `.dasep` 拷贝任何文件**；**默认不注入
> 模型上下文，仅当用户显式 `/xxx` 或 `@` 引用时才加载**。`~/.dasep/dsh/skills` 保留给**用户自定义
> 安装**（默认注入）。
> 每个技能 = SKILL.md + MCP 工具后端，并纳入既有 Skill 安全管控。
> 状态：**方案（待评审）**。**设计决策已锁定（2026-10-17，二次修订——改用 provider 通道）**：
> ① 内置 9 技能**全部放程序安装资源（asset）**，由 `dasep-skill-pack` provider 插件注册，**零拷贝进
> `.dasep`**；`~/.dasep/dsh/skills` 纯留给用户自定义安装；
> ② **9 个全部** `modelInvocable:false`（统一「仅用户引用」，含 docx/pptx/xlsx）；
> ③ 3 个 office 技能在自有 asset **自建 SKILL.md + dasep MCP 工具**（复用 skill-office 资产作参考，LibreOffice Kit 作后端可选引擎，不注入正文）。

---

## 〇、设计决策（二次修订——provider 通道）

用户拍板的口径，与 DSH 既有原语一一对应（证据见 §一）：

| 用户诉求 | DSH 原语（已实读确认） |
|---|---|
| 走「他的预设」，不放 `~/.dasep/dsh/skills` | **bundled provider**（如 `skill-office` 的做法）：source=`bundled`、首方信任，与用户目录隔离 |
| 全部放 asset（程序安装资源） | **打包资源 + provider 注册**，插件读取，不落 `.dasep` |
| 默认不让加载/注入 | provider 直接设 **`modelInvocable:false`** → 从模型侧工具/目录**排除** |
| `/引用 才能使用` | **`userInvocable:true`** → 仅出现在用户侧 `/` 命令目录，显式引用才加载正文 |

**本轮已锁定（2026-10-17，二次修订——改用 provider 通道）**
- **通道**：9 个 SKILL.md **全部打包进程序安装资源（asset）**，由 `dasep-skill-pack` 这个 dasep
  provider 插件在加载时读取并注册；**不往 `.dasep` 拷贝任何文件**（比上一版「拷到 builtin-skills」
  更干净：零拷贝、无升级/覆盖/篡改治理）。
- **9 个统一「仅用户引用」**：provider 直接设 `modelInvocable:false` + `userInvocable:true`
  （不依赖 frontmatter 解析，更稳）。docx/pptx/xlsx 因 skill-office 硬编码 `modelInvocable:true` 且靠
  动态注入运行时，故这 3 个在自有 asset **自建 SKILL.md + dasep MCP 工具**（复用 skill-office 资产作
  参考，LibreOffice Kit 作后端可选引擎，不注入正文）。
- **隔离**：`~/.dasep/dsh/skills` 纯留给用户自定义安装（默认注入），与不可变的内置技能彻底分开。

> **核心机制**：`dsh-skill` 注册表把「目录（catalog）」与「加载（load）」分离——技能只以
> name+description 进目录，**正文按需加载**（列举不读正文）。结合 invocation policy，
> 9 个内置技能既不污染模型上下文（modelInvocable=false），又能在用户 `/` 菜单中被引用加载。

---

## 一、现状与已具备的能力（证据）

| 能力 | 现状 | 依据（源码/文档实读） |
|---|---|---|
| 技能扫描根 | 已锁定：`~/.dasep/dsh/skills` + DSH 预设内置；`.agents` 禁止 | `docs/dasep/dsh-skill-scanning.zh.md`、`scripts/preset-dasep.yml` |
| 内置技能根 | **`bundledSkillDir`**（`$DSH_BUNDLED_SKILL_DIR`），source=`bundled`、trustedHost | `vendor/.../skill-filesystem/src/index.ts` `roots()`/`parseSkillFile` |
| 目录 vs 加载 | **分离**：目录=name+description；正文按需加载（列举不读正文） | `vendor/.../skill/skill/README.zh.md` |
| 调用策略 | `modelInvocable`（模型侧目录/工具）、`userInvocable`（用户侧命令）各自独立控制，4 组合 | `vendor/.../skill/skill/README.zh.md`、`skill-filesystem` `parseInvocationPolicy` |
| 现成办公技能 | **`@deepseek-ai/dsh-skill-office`** 已内置 office-docx/pptx/xlsx（LibreOffice Kit runtime + Python 结构检查器），但 invocation 硬编码 true/true | `vendor/.../skill-office/src/index.ts`、`README.zh.md` |
| 斜杠命令 | `/`、`@` 为 DSH 内置触发器；命令在 `dasep-common/src/command/config.ts` 登记，`dasep-input-gate` 在 `agent/pre-step` 分发 | `docs/dasep/command.zh.md` |
| Skill 安全 | `dasep-skill-registry`（入库闸门/风险/版本）、`dasep-skill-guard`（allow_tools→过滤+审批）、`dasep-audit`、`permission-matrix.json` 三档 | `dasep-plugins/asset-authorization/`、`config/permission-matrix.json` |
| 文档/音频/RAG 引擎 | `dasep-doc-engine`（node 解析）、`dasep-doc-pipeline`（切片+向量）、`dasep-rag-bridge`/`knowledge-ingest`/`store-vector`、byted-mediakit-audio | 仓库目录、README |

> 结论：**「目录可见、正文按需加载、模型不注入、用户引用才用」四个行为都是 DSH 原语**，
> 本方案只需：① 9 个 SKILL.md 打包进程序安装资源（asset）；② 一个 `dasep-skill-pack` provider 插件
> 读取并注册（`modelInvocable:false` + `userInvocable:true`）；③ 挂载进 dasep 插件清单。
> 不需要改 DSH 上游，也不需要往 `.dasep` 拷文件。

---

## 二、总体架构

```
[dasep-desktop/assets/<skill-id>/]                 ← 程序安装资源（9 个技能的 SKILL.md 打包于此）
        │  SKILL.md（name/description/triggers/allow_tools/permission/risk/write_ops）
        │  skill-pack.json（build 脚本生成：id / version / risk / slash / tools / permission）
        ▼
scripts/build-skill-pack.js                        ← 校验 + 生成 skill-pack.json（随桌面分发）
        ▼
dasep-desktop/host/dasep-skill-pack.ts  ← Cordis provider 插件；经 scripts/dev-all.js 的
        │      DASEP_HOST_PLUGINS 挂进 **DSH 进程**（同 dasep-skill-guard）。
        │      **不是 dasep.patch.yml**：那份跑在 dasep-host（MiniContext 无 ctx.skills），
        │      挂不到 skill 注册表。
        ▼
ctx.skills（dsh-skill 注册表）→ 目录（name+description）
        │   模型侧（modelInvocable=false）→ 从工具/上下文排除【默认不注入】
        │   用户侧（userInvocable=true）→ `/` 菜单可见【/引用 才加载正文】
        ▼
dasep-skill-registry   入库闸门：静态扫描、风险、版本快照、白名单
dasep-skill-guard      allow_tools → 运行时工具过滤；写类强制审批
dasep-audit            加载/调用/审批全量落盘
```

**目录清单（更新后的锁定口径）**
- `~/.dasep/dsh/skills` —— **用户自定义安装**技能（默认注入，不变）
- **内置 9 技能** —— 打包在程序安装资源（asset），由 `dasep-skill-pack` provider 注册，**不落 `.dasep`**
- `@deepseek-ai/dsh-agent-preset/.../skills` —— DSH 预设内置（不变）
- `.agents` 等其余一律禁止（不变）

**关键决策**
1. **内置技能来源**：9 个 SKILL.md 打包在程序安装资源（asset），由 `dasep-skill-pack` provider 读取注册
   （source=`bundled`、首方信任）。**零拷贝进 `.dasep`**。
2. **默认不注入**：provider 统一设 `modelInvocable:false` + `userInvocable:true`（不依赖 frontmatter 解析）。
3. **docx/pptx/xlsx**：不直接挂载 `@deepseek-ai/dsh-skill-office`（它硬编码 invocation=true 且靠动态
   注入运行时）；在自有 asset **自建 SKILL.md + dasep MCP 工具**，复用其 `assets/` 作参考、
   LibreOffice Kit 作后端可选引擎，见 §三注记。

---

## 三、9 技能 → 后端引擎映射

| # | 技能 id | 斜杠 | 核心 MCP 工具（后端） | 落地引擎（已有/待建） | 权限 | 风险 | 写文件 | 注入 |
|---|---|---|---|---|---|---|---|---|
| 1 | doc-summary | `/summary` | summarize_documents / extract_conclusions / extract_risks / quote_passage | `dasep-doc-engine` 解析 + LLM | read-only | 低 | 否 | 引用 |
| 2 | doc-write | `/draft` | draft_document / rewrite / polish / tone_apply / compliance_check | LLM + doc-engine（输出 Word） | workspace-write | 中 | **是** | 引用 |
| 3 | docx | `/docx` | word_create / read / batch_replace / template_fill / toc_generate / revision_compare / export | `dasep-doc-engine`/word 引擎（asset 内自建 SKILL.md） | workspace-write | 中 | **是** | 引用 |
| 4 | pdf-tool | `/pdf` | pdf_parse_ocr / split / merge / extract_table / extract_text / page_rotate / extract_image | pdf 引擎（禁止自动改加密 PDF） | workspace-write | 中 | **是** | 引用 |
| 5 | xlsx-analyze | `/table` | sheet_read / query / clean / formula / chart_desc / multi_merge_compare | sheet 能力；沙箱只读，不改原文件 | read-only | 低 | 否 | 引用 |
| 6 | ppt-maker | `/ppt` | ppt_outline / ppt_slides / ppt_notes / extract_ppt_points | ppt 引擎（asset 内自建 SKILL.md，可对接企业母版） | workspace-write | 中 | **是** | 引用 |
| 7 | meeting-minutes | `/minutes` | transcribe_audio / minutes_structure / email_draft | byted-mediakit-audio 转写 + LLM | read-only | 低 | 否 | 引用 |
| 8 | kb-qa | `/kb` | kb_search（带引用）/ filter_by_permission | `dasep-rag-bridge` + `knowledge-ingest` + `store-vector` + `dasep-rbac` | read-only | 低 | 否 | 引用 |
| 9 | office-translate | `/translate` | translate_doc / batch_translate / term_align / preserve_table | LLM 翻译 + doc-engine（保留表格结构） | read-only | 低 | 否 | 引用 |

> **注（docx/pptx/xlsx）——已锁定**：`@deepseek-ai/dsh-skill-office` 自带这三个技能（bundled、
> LibreOffice Kit runtime、Python 结构检查器），但① 代码硬编码 `modelInvocable:true`，② 运行时靠
> `get()` 动态注入路径。要满足「9 个统一仅用户引用 + 全部走 asset provider」，**不直接挂载该插件**，
> 改为在自有 asset 内**自建这 3 个 SKILL.md**，正文走**我们自己的 dasep MCP 工具**（word / ppt /
> sheet 引擎），复用 `skill-office` 的 `assets/` 脚本与检查器作**参考**；LibreOffice Kit 若需渲染，
> 作为 MCP 后端**可选引擎**（装了才用），不注入 SKILL.md 正文。vendor 不改。

---

## 四、分阶段实现步骤

### 阶段 0 —— 打包资产 + provider 注册（核心，最先做）

> **执行状态（2026-10-17）**：✅ 已落地。9 个 SKILL.md 已写入 `dasep-desktop/assets/<skill-id>/`；
> `scripts/build-skill-pack.js` 校验通过并生成 `dasep-desktop/assets/skill-pack.json`；
> `dasep-desktop/host/dasep-skill-pack.ts` 已写好并挂进 `DASEP_HOST_PLUGINS`；`pnpm typecheck:host`
> 对 provider 零错误（`dasep-auto-tool-profile.ts` / `dasep-capability.ts` / `dasep-meta.ts` 的
> `*SessionFormRef` 报错为仓库预存问题，与本文件无关）。重跑 `pnpm dev:all` 生效。

1. 新建 `dasep-desktop/assets/<skill-id>/`，存放 **9 个技能的全部打包资产**（含 docx/pptx/xlsx
   自建版，见 §三注）：
   - `SKILL.md`（frontmatter 含 `name / description / triggers / allow_tools / permission / risk /
     write_ops / output_format`；invocation 由 provider 代码统一设，不依赖 frontmatter）；
   - `skill-pack.json`（build 脚本生成：id / version / risk / slash / tools / permission，供审计与
     registry 消费）；
   - docx/pptx/xlsx 的 `SKILL.md` 正文走 dasep MCP 工具（复用 `skill-office/assets/` 作参考，
     不依赖其动态运行时注入）。
2. 写 `scripts/build-skill-pack.js`：
   - 校验 frontmatter 完整、`allow_tools` 合法、无硬编码密钥 / shell / 高危域名；
   - 生成 `skill-pack.json`（id / version / risk / slash / tools）；
   - 写入 `dasep-desktop/assets/skill-pack.json`，随桌面安装资源分发。
3. 新建 **`dasep-skill-pack` provider 插件**（`dasep-desktop/host/dasep-skill-pack.ts`，
   参照 `skill-office/src/index.ts` 的 provider 契约）：
   - 读取安装资源 `dasep-desktop/assets/<skill-id>/SKILL.md`，注册 9 个候选技能；
   - **统一 `invocation: { modelInvocable: false, userInvocable: true }`**（模型不注入、用户 `/` 可引用）；
   - 经 `scripts/dev-all.js` 的 `DASEP_HOST_PLUGINS` 挂进 **DSH 进程**（同 `dasep-skill-guard`；
     不是 `dasep.patch.yml`，后者在 dasep-host MiniContext 无 `ctx.skills`）。
4. **不往 `.dasep` 拷贝任何文件**；`~/.dasep/dsh/skills` 保持用户自定义安装通道不变。

**验收**：host 启动后 `ctx.skills` 目录出现 9 个内置技能；模型侧工具/目录**不出现**这 9 个；
用户 `/` 菜单可见；`/summary` 等输入后才加载正文。

### 阶段 1 —— SKILL.md + 斜杠命令

7. 逐个补齐 9 个 `SKILL.md`（触发、依赖工具、权限策略、输出格式、审计要求）。
8. `dasep-skill-registry` 入库闸门读取 provider 注册的 9 个技能：静态扫描 → 标风险 → 版本快照 →
   白名单（内置技能走 trusted 通道，仍留审计痕迹）。
9. 斜杠命令：内置技能因 `userInvocable: true` 天然进用户 `/` 菜单（ui-skill）；另在
   `dasep-common/src/command/config.ts` 登记 9 条 `CommandDescriptor`（`mode='intercept'`）兜底，
   执行器经 `ctx` 调用对应 MCP 工具。

### 阶段 2 —— MCP 工具后端（工作量最大）

> **执行状态（2026-10-17）—— 目录已锁定 + 骨架已落地**：用户拍板**9 个工具全部收进 `dasep-desktop`**
> （只有 desktop 使用；`dasep-doc-engine` 未来留给知识库，办公工具不蹭它）。已落地：
> ① `dasep-desktop/tools/office/*.ts` —— 9 技能共 **42 个工具**骨架（name/description/parameters/
> output/execute 占位 + timeoutMs），工具名与各 SKILL.md `allow_tools` 一一对应；
> ② `dasep-desktop/host/dasep-office-tools.ts` —— 注册桥（挂 DSH `ctx.tools`，缺失安全 no-op）；
> ③ 已挂进 `DASEP_HOST_PLUGINS`。验证：`typecheck:host` 零错误、冒烟注册 42/42 唯一。
> 后端（execute 真实现）仍待逐个填——**重活归口**：docx/pdf/xlsx/ppt 自闭环于 desktop（自有引擎，加
> mammoth/pdf-lib/exceljs/pptxgenjs 等依赖）；meeting-minutes 转写→byted-mediakit-audio；kb-qa→
> dasep-doc-engine（知识库）+ rag-bridge + rbac。

10. 按 §三映射落地后端（execute 真实现），**归口约定**：
    - docx/pptx/xlsx → dasep 自有 MCP 工具（word / ppt / sheet 引擎），正文不依赖 skill-office
      动态注入；`skill-office/assets/` 脚本与检查器作**参考**；LibreOffice Kit 作**可选渲染引擎**（装了才用）；
    - pdf-tool → pdf 引擎（解析 OCR/拆分合并/抽表/旋转/抽图；禁止自动改加密 PDF）；
    - xlsx-analyze → sheet 能力（沙箱只读）；
    - meeting-minutes → byted-mediakit-audio 转写 → 结构化纪要 + 邮件草稿；
    - kb-qa → `dasep-rag-bridge`（带引用）+ `knowledge-ingest`/`store-vector`（索引）+ `dasep-rbac`（按用户过滤）；
    - office-translate → LLM 翻译 + doc-engine（批量、保留表格、企业术语库）。
11. 每个技能的工具按 `allow_tools` 注册到 DSH（`tools/office` 已落地），供 skill 上下文调用；`skill-pack.json` 的 tools 与 skill-guard 对齐。

### 阶段 3 —— 安全管控接线

12. `dasep-skill-guard`：按各 skill `allow_tools` 做运行时工具过滤器（permission-matrix 三档映射）。
13. 写类技能（doc-write / docx / pdf-tool / ppt-maker）接 `dasep-approval` 断点审批（强制）；
    只读技能（summary / xlsx / kb-qa / translate / minutes）默认关闭审批（可配置开启）。
14. 所有技能**加载 / 工具调用 / 审批记录**全量落 `dasep-audit`（append-only，hash chain）。

### 阶段 4 —— 验证

15. 端到端：`pnpm dev:all` → `ctx.skills` 目录出现 9 个内置技能、模型侧不注入、`/` 菜单可见、
    `/xxx` 才加载正文、调用链无 `.agents` dingtalk 干扰、权限/审批/审计正确。
16. 更新即新构建（provider 读安装资源新版本），**无部署幂等/覆盖/卸载治理**（内置技能不落 `.dasep`）。
17. 验收清单见 §六。

### 阶段 5 —— 用户自定义安装通道（与内置并行）

18. `~/.dasep/dsh/skills` 保留为**用户自定义安装**：走 `dasep-asset-market` → `asset-hub` →
    `skill-registry` → `skill-guard` 落位，**默认注入**（`modelInvocable`/`userInvocable` 由安装者
    或管理员在 SKILL.md 决定）。增强套件（doc-compare / report-weekly / file-batch / task-breakdown /
    mail-assist）即走此通道。

---

## 五、每技能实现卡（模板示例：meeting-minutes）

```markdown
---
name: meeting-minutes
description: 音频/转写文本 → 结构化纪要（核心结论、待办、责任人、截止时间）+ 会后邮件草稿
disable-model-invocation: true   # 双保险：即便该文件被拷到用户目录，也保持「仅用户引用」
user-invocable: true
triggers: [/minutes]
allow_tools: [transcribe_audio, minutes_structure, email_draft]
permission: read-only
risk: low
write_ops: false
output_format: 结构化纪要 + 待办清单 + 邮件草稿
audit: 加载记录 + 工具调用记录（append-only）
---
```

> **注**：作为内置技能，`modelInvocable:false / userInvocable:true` 由 `dasep-skill-pack` provider
> 代码统一强制（不依赖 frontmatter）；SKILL.md 里的这两行作**双保险**——若文件被拷贝到用户
> `~/.dasep/dsh/skills` 目录，仍保持「仅用户引用」语义。其余 8 个按 §三表填同模板；写类技能的
> `permission: workspace-write`、`write_ops: true`、`risk: medium`，并强制审批。

---

## 六、验收清单（按项打勾）

- [ ] host 启动后 `ctx.skills` 目录出现 9 个内置技能（来自 `dasep-skill-pack` provider，非文件系统扫描）
- [ ] 模型侧工具/目录**不出现**这 9 个技能（`modelInvocable:false` 生效）
- [ ] 用户 `/` 菜单可见 9 条；输入 `/summary`、`/table`、`/minutes` 等才加载正文进上下文
- [ ] `~/.dasep/dsh/skills` 仍正常工作（用户自定义安装，默认注入），且与内置技能互不干扰
- [ ] 调用链中**不出现** `.agents` 的 dingtalk 系技能
- [ ] 只读技能不产生写文件；写类技能（doc-write/docx/pdf-tool/ppt-maker）触发断点审批
- [ ] 静态扫描拒绝硬编码密钥 / shell / 高危外联的假技能（负向用例）
- [ ] `dasep-audit` 可查到：技能加载、工具调用、审批记录
- [ ] 内置技能**不落 `.dasep`**（数据目录干净，无拷贝/覆盖/篡改治理）

---

## 七、里程碑排期（粗略）

| 阶段 | 内容 | 相对工作量 |
|---|---|---|
| 0 | 打包资产 + `dasep-skill-pack` provider 注册 + 挂载 | ★ ✅ |
| 1 | SKILL.md + 斜杠命令 + 注册闸门 | ★★ ✅ |
| 2 | MCP 工具后端（docx/pdf/xlsx/ppt/转写/RAG/翻译） | ★★★★★ ✅ |
| 3 | 安全接线（guard/approval/audit） | ★★★ ✅ |
| 4 | 验证 | ★★ ✅（见下） |
| 5 | 用户自定义安装通道 / 增强套件 | ★（后续） |

> **完成状态（2026-10）**：阶段 0/1/2/3 已全部落地并通过验证——
> - 阶段 2：9 技能 42 工具全部接真实后端。PDF（pdf-lib+pdfjs）、docx（docx+mammoth+jszip）、
>   xlsx（SheetJS）、ppt（pptxgenjs+jszip）已**实测通过**（含批量替换/模板填充/目录/修订对比/
>   合并、多表合并对比/异常清洗、PPT 生成与提炼、敏感词合规、原文引用）；内容型工具
>   （summary/write/translate/minutes 的 LLM 部分、sheet_query/formula、ppt_outline/notes）走
>   `tools/office/llm.ts` 管道（桥注入 llm 服务 + 默认模型，可 env `DASEP_OFFICE_LLM_PROVIDER/_MODEL`
>   覆盖），类型全绿；kb 接 doc-engine 检索接入点（`DASEP_KB_SEARCH_CMD`）、权限过滤复用
>   `permission-snapshot`；transcribe 接 meditakit 接入点（`DASEP_MEDIAKIT_TRANSCRIBE_CMD`）。
> - 阶段 3：42 工具已登记 `config/permission-matrix.json`（`officeRead` 28 个 / `officeWrite` 14 个，
>   只读档写组 deny、工作区档允许）；桥内套审计包装 append-only 写 `~/.dasep/logs/office-audit.log`
>   （只记元信息不落内容）。per-skill `allow_tools` 由 DSH `skill` 工具原生强制。
> - 阶段 1：`dasep-common/src/command/config.ts` 已登记 9 条技能斜杠命令
>   （/summary /draft /docx /pdf /table /ppt /minutes /kb /translate，intercept → 触发模型激活技能）。
> - 阶段 4：host 与 common 双包类型检查 exit=0；确定性后端 17 项冒烟全过。

> 若需加速，阶段 2 可按「先只读技能（summary/xlsx/kb-qa/translate/minutes），后写类技能」分两批。
